import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from './db/database.js';
import { migrate, rollback } from './db/migrations.js';
import { createRpcService } from './rpc.js';

async function fixture(run: (ctx: { call: (method: string, params?: Record<string, unknown>, key?: string, authenticated?: boolean | 'no-csrf') => Promise<any>; db: ReturnType<typeof openDatabase>; server: Server; restart: () => void }) => Promise<void>): Promise<void> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agker-tasks-')));
  const file = join(dir, 'agker.db');
  let db = openDatabase({ file }); migrate(db);
  const now = () => new Date('2026-01-01T00:00:00.000Z');
  const makeService = () => createRpcService({ db, now, host: '127.0.0.1', startedAt: now().toISOString(), version: 'test', chatAdapter: async ({ onText, text }) => {
    if (text === 'fixture failure') throw new Error('fixture failure');
    onText('fixture reply');
  } });
  let service = makeService();
  const server = createServer(async (req, res) => {
    if (req.url !== '/api/rpc') { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    await service.handle(req, res, JSON.parse(Buffer.concat(chunks).toString()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address(); if (!addr || typeof addr === 'string') throw new Error('server listen failed');
  const base = `http://127.0.0.1:${addr.port}`; let cookie = '', csrf = '';
  const call = async (method: string, params: Record<string, unknown> = {}, key: string = crypto.randomUUID(), authenticated: boolean | 'no-csrf' = true) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (authenticated && cookie) { headers.cookie = cookie; headers.origin = base; if (authenticated !== 'no-csrf') headers['x-agker-csrf'] = csrf; }
    const response = await fetch(`${base}/api/rpc`, { method: 'POST', headers, body: JSON.stringify({ id: crypto.randomUUID(), protocol: 2, method, params, idempotencyKey: key }) });
    const body = await response.json() as Record<string, any>;
    if (method === 'auth.login') { cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? ''; csrf = String(body.result?.csrfToken ?? ''); }
    return body;
  };
  try {
    const password = randomUUID();
    assert.equal((await call('auth.password.set', { password })).ok, true);
    assert.equal((await call('auth.login', { password })).ok, true);
    const now = new Date().toISOString();
    db.prepare("UPDATE agents SET cli_path='fixture-cli',install_state='installed',ready_state='ready',updated_at=? WHERE id='claude'").run(now);
    db.prepare("INSERT INTO model_providers(id,name,kind,base_url,enabled,created_at,updated_at) VALUES('fixture-provider','Fixture','openai-chat','http://127.0.0.1:1/v1',1,?,?)").run(now, now);
    db.prepare("INSERT INTO provider_secrets(provider_id,field,cipher,iv,tag,key_version,updated_at) VALUES('fixture-provider','apiKey',x'01',x'02',x'03',1,?)").run(now);
    db.prepare("INSERT INTO agent_routes(agent_id,provider_id,model_id,source,revision,updated_at) VALUES('claude','fixture-provider','fixture-model','manual',1,?)").run(now);
    await run({ call, get db() { return db; }, server, restart: () => { db.close(); db = openDatabase({ file }); migrate(db); service = makeService(); } });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve())); db.close(); rmSync(dir, { recursive: true, force: true });
  }
}

async function runChat(call: (method: string, params: Record<string, unknown>) => Promise<any>, id: string, text: string, expected = 'completed'): Promise<string> {
  const started = await call('chat.send', { id, text });
  assert.equal(started.ok, true, JSON.stringify(started));
  const runId = started.result.runId as string;
  const deadline = Date.now() + 5000;
  do {
    const snapshot = await call('chat.get', { id });
    const state = snapshot.result.runs.find((run: { id: string }) => run.id === runId)?.state;
    if (state === expected) return runId;
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  assert.fail(`Run ${runId} did not reach ${expected}`);
}

test('M4 task migration rolls back and reapplies cleanly', () => {
  const db = openDatabase({ file: ':memory:' });
  try {
    const before = migrate(db); assert.equal(before.to, 8);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_approvals'").get() !== undefined, true);
    assert.deepEqual(rollback(db, 2), { rolledBack: ['011_capabilities_workspace', '010_squads'], to: 6 });
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'").get() !== undefined, true);
    assert.deepEqual(migrate(db).applied, ['010_squads', '011_capabilities_workspace']);
  } finally { db.close(); }
});

test('tasks CRUD/status approvals/session association/idempotency/auth/audit/events form one durable contract', async () => fixture(async (ctx) => {
  const { call, restart } = ctx;
  const unauth = await call('tasks.list', {}, crypto.randomUUID(), false); assert.equal(unauth.error.code, 'AGKER_AUTH_REQUIRED');
  assert.equal((await call('tasks.create', { title: '  ', requirement: 'bad' })).error.code, 'AGKER_HTTP_BAD_REQUEST');
  const missing = await call('tasks.create', { title: 'bad', requirement: 'bad', conversationId: 'unknown-conversation' });
  assert.equal(missing.error.code, 'AGKER_RESOURCE_REQUIRED');
  const createdChat = await call('chat.create', { agent: 'claude', title: 'Task session' }); assert.equal(createdChat.ok, true, JSON.stringify(createdChat));
  const convId = createdChat.result.id;
  const key = 'task-create-idem-0001';
  const created = await call('tasks.create', { title: 'Implement task API', requirement: 'Persist task flow', conversationId: convId }, key);
  assert.equal(created.ok, true, JSON.stringify(created)); const task = created.result;
  const invalidApproval = await call('tasks.decide', { id: task.id, approvalId: 'forged', decision: 'accept' });
  assert.equal(invalidApproval.error.code, 'AGKER_STATE_CONFLICT');
  const duplicate = await call('tasks.create', { title: 'Implement task API', requirement: 'Persist task flow', conversationId: convId }, key);
  assert.deepEqual(duplicate.result, task); assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM tasks').get()?.n, 1);
  assert.deepEqual(duplicate.emitted, []);
  assert.equal((await call('tasks.create', { title: 'Different', requirement: 'Different' }, key)).error.code, 'AGKER_IDEMPOTENCY_CONFLICT');
  assert.equal((await call('tasks.create', { title: 'Blocked', requirement: 'Blocked' }, undefined, 'no-csrf')).error.code, 'AGKER_CSRF_REJECTED');
  ctx.db.prepare("UPDATE sessions SET role='viewer'").run();
  assert.equal((await call('tasks.get', { id: task.id })).error.code, 'AGKER_AUTH_FORBIDDEN');
  ctx.db.prepare("UPDATE sessions SET role='owner'").run();
  assert.equal((await call('tasks.update', { id: task.id, title: 'Changed', expectedRevision: 99 })).error.code, 'AGKER_STATE_CONFLICT');
  const updated = await call('tasks.update', { id: task.id, title: 'Changed', expectedRevision: 0 });
  assert.equal(updated.result.title, 'Changed');
  assert.equal(updated.result.revision, 1);
  await runChat(call, convId, 'Historical success');
  const started = await call('tasks.start', { id: task.id }); assert.equal(started.result.task.status, 'in_progress'); assert.equal(started.result.execution, 'not_started');
  assert.equal((await call('tasks.submit', { id: task.id })).error.code, 'AGKER_TASK_EXECUTION_REQUIRED', 'must have a completed chat run after start, not a historical run');
  assert.equal((await call('chat.delete', { id: convId })).error.code, 'AGKER_STATE_CONFLICT');
  await runChat(call, convId, 'fixture failure', 'failed');
  assert.equal((await call('tasks.submit', { id: task.id })).error.code, 'AGKER_TASK_EXECUTION_REQUIRED');
  const runId = await runChat(call, convId, 'Run the task');
  const submitKey = randomUUID();
  ctx.db.exec(`CREATE TEMP TRIGGER fail_broadcast BEFORE INSERT ON outbox
    WHEN json_extract(NEW.payload_json,'$.name')='task.state' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
  assert.equal((await call('tasks.submit', { id: task.id }, submitKey)).error.code, 'AGKER_INTERNAL');
  ctx.db.exec('DROP TRIGGER fail_broadcast');
  const afterFailure = await call('tasks.get', { id: task.id });
  assert.equal(afterFailure.result.status, 'in_progress');
  assert.deepEqual(afterFailure.result.approvals, []);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM events WHERE aggregate_id=? AND name='approval.requested'").get(task.id)?.n, 0);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE subject_id=? AND action='tasks.submit'").get(task.id)?.n, 0);
  const submitted = await call('tasks.submit', { id: task.id }, submitKey);
  assert.equal(submitted.ok, true, JSON.stringify(submitted)); assert.equal(submitted.result.task.status, 'pending_review');
  assert.ok(submitted.emitted.length > 0);
  assert.equal(submitted.result.approval.run_id, undefined); // public projection uses camelCase
  assert.equal(submitted.result.approval.runId, runId);
  const approvalId = submitted.result.approval.id;
  restart();
  const { db } = ctx;
  const replay = await call('tasks.submit', { id: task.id }, submitKey);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.deepEqual(replay.result, submitted.result);
  assert.deepEqual(replay.emitted, []);
  const recovered = await call('tasks.get', { id: task.id });
  assert.equal(recovered.result.status, 'pending_review'); assert.equal(recovered.result.approvals[0].id, submitted.result.approval.id);
  assert.equal((await call('tasks.submit', { id: task.id })).error.code, 'AGKER_STATE_CONFLICT', 'only one pending approval is allowed');
  assert.equal((await call('tasks.decide', { id: task.id, approvalId, decision: 'needs_rework' })).error.code, 'AGKER_HTTP_BAD_REQUEST', 'reason is mandatory');
  const rework = await call('tasks.decide', { id: task.id, approvalId, decision: 'needs_rework', reason: 'Add edge-case coverage' });
  assert.equal(rework.result.task.status, 'needs_rework'); assert.equal(rework.result.approval.reason, 'Add edge-case coverage');
  assert.equal((await call('tasks.complete', { id: task.id })).error.code, 'AGKER_STATE_CONFLICT');
  assert.equal((await call('tasks.start', { id: task.id })).result.task.status, 'in_progress');
  assert.equal((await call('tasks.submit', { id: task.id })).error.code, 'AGKER_TASK_EXECUTION_REQUIRED');
  const secondRun = await runChat(call, convId, 'Revise the task');
  const second = await call('tasks.submit', { id: task.id });
  assert.equal(second.result.approval.runId, secondRun);
  assert.equal((await call('tasks.decide', { id: task.id, approvalId, decision: 'accept' })).error.code, 'AGKER_STATE_CONFLICT');
  assert.equal((await call('tasks.decide', { id: task.id, approvalId: second.result.approval.id, decision: 'accept' })).result.task.status, 'accepted');
  assert.equal((await call('tasks.complete', { id: task.id })).result.status, 'completed');
  assert.equal((await call('tasks.list', { status: 'completed' })).result.items[0].id, task.id);
  assert.equal((await call('tasks.delete', { id: task.id })).result.deleted, true);
  assert.equal((await call('tasks.get', { id: task.id })).error.code, 'AGKER_RESOURCE_REQUIRED');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_approvals WHERE task_id=?').get(task.id)?.n, 2);
  const events = db.prepare("SELECT name,payload_json FROM events WHERE aggregate_kind='task' AND aggregate_id=? ORDER BY seq").all(task.id) as Array<{name:string;payload_json:string}>;
  assert.ok(events.some((event) => event.name === 'task.state'));
  assert.ok(events.some((event) => event.name === 'approval.requested'));
  assert.ok(events.some((event) => event.name === 'approval.resolved'));
  const emittedSeqs = db.prepare("SELECT json_extract(payload_json,'$.seq') AS seq FROM outbox WHERE kind='event.broadcast' AND json_extract(payload_json,'$.aggregateKind')='task' AND json_extract(payload_json,'$.aggregateId')=?").all(task.id);
  assert.ok(emittedSeqs.length >= 8, 'task/approval events are persisted to outbox');
  assert.equal(emittedSeqs.length, events.length);
  assert.ok(!JSON.stringify(events).includes('Add edge-case coverage'));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='tasks.decide' AND subject_kind='task' AND subject_id=? AND session_id IS NOT NULL").get(task.id)?.n, 2);
}));

test('tasks.list paginates equal timestamps and excludes soft-deleted drafts', async () => fixture(async ({ call }) => {
  const first = (await call('tasks.create', { title: 'First', requirement: 'Fixture' })).result;
  const second = (await call('tasks.create', { title: 'Second', requirement: 'Fixture' })).result;
  assert.equal((await call('tasks.start', { id: first.id })).error.code, 'AGKER_RESOURCE_REQUIRED');
  const page = (await call('tasks.list', { status: 'draft', limit: 1 })).result;
  const next = (await call('tasks.list', { status: 'draft', limit: 1, cursor: page.nextCursor })).result;
  assert.deepEqual([page.items[0].id, next.items[0].id], [first.id, second.id].sort().reverse());
  assert.equal(next.nextCursor, null);
  assert.equal((await call('tasks.delete', { id: first.id })).ok, true);
  assert.deepEqual((await call('tasks.list')).result.items.map((item: { id: string }) => item.id), [second.id]);
}));

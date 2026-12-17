import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { openDatabase } from './db/database.js';
import { migrate, rollback, MIGRATIONS } from './db/migrations.js';
import { createRpcService } from './rpc.js';

type Reply = { ok: boolean; result: any; emitted: number[]; error: { code: string; hint: string } };
type Call = (method: string, params?: Record<string, unknown>, key?: string, mode?: 'owner'|'anonymous'|'csrf'|'cross') => Promise<Reply>;
async function fixture(run: (ctx: { call: Call; db: ReturnType<typeof openDatabase>; home: string; restart: () => Promise<void> }) => Promise<void>): Promise<void> {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'agker-capabilities-')));
  for (const dir of ['skills', 'mcp', 'workspaces/repo']) mkdirSync(join(home, dir), { recursive: true });
  let db = openDatabase({ file: join(home, 'fixture.sqlite') }); migrate(db);
  const options = () => ({ db, home, host: '127.0.0.1', startedAt: new Date().toISOString(), version: 'test', capabilities: { mcpTimeoutMs: 500, gitTimeoutMs: 1000 } });
  let service = createRpcService(options());
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    await service.handle(req, res, JSON.parse(Buffer.concat(chunks).toString()));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address(); if (!address || typeof address === 'string') throw Error('listen failed');
  const base = `http://127.0.0.1:${address.port}`;
  let cookie = '', csrf = '';
  const call: Call = async (method, params = {}, key = randomUUID(), mode = 'owner') => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (mode !== 'anonymous' && cookie) { headers.cookie = cookie; headers.origin = mode === 'cross' ? 'http://evil.invalid' : base; if (mode !== 'csrf') headers['x-agker-csrf'] = csrf; }
    const response = await fetch(`${base}/api/rpc`, { method: 'POST', headers, body: JSON.stringify({ id: randomUUID(), protocol: 2, method, params, idempotencyKey: key }) });
    const body = await response.json() as Reply;
    if (method === 'auth.login' && body.ok) { cookie = (response.headers.get('set-cookie') ?? '').split(';')[0]!; csrf = body.result.csrfToken; }
    return body;
  };
  try {
    const password = randomUUID(); assert.equal((await call('auth.password.set', { password })).ok, true); assert.equal((await call('auth.login', { password })).ok, true);
    await run({ call, get db() { return db; }, home, restart: async () => { await service.close(); db.close(); db = openDatabase({ file: join(home, 'fixture.sqlite') }); migrate(db); service = createRpcService(options()); } });
  } finally { await service.close(); await new Promise<void>(r => server.close(() => r())); db.close(); rmSync(home, { recursive: true, force: true }); }
}
async function waitState(call: Call, id: string, state: string): Promise<any> {
  const deadline = Date.now() + 5000;
  do { const result = await call('mcp.list'); const row = result.result.find((it: any) => it.id === id); if (row?.state === state) return row; await new Promise(r => setTimeout(r, 15)); } while (Date.now() < deadline);
  assert.fail(`MCP ${id} did not reach ${state}`);
}
const fakeMcp = `const nl=String.fromCharCode(10);process.stdin.setEncoding('utf8');let input='';process.stdin.on('data',chunk=>{input+=chunk;let i;while((i=input.indexOf(nl))>=0){const line=input.slice(0,i);input=input.slice(i+1);const m=JSON.parse(line);if(m.method==='initialize')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:'2024-11-05',capabilities:{},serverInfo:{name:'fake',version:'1'}}})+nl);}});`;

test('M6 migration rollback/reapply preserves prior schema and foreign keys', () => {
  const db = openDatabase({ file: ':memory:' });
  try { assert.equal(migrate(db).to, 8); assert.deepEqual(rollback(db), { rolledBack: ['011_capabilities_workspace'], to: 7 }); assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='skills'").get(), undefined); assert.deepEqual(migrate(db).applied, ['011_capabilities_workspace']); assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []); assert.equal(rollback(db, MIGRATIONS.length).to, 0); assert.equal(migrate(db).to, 8); } finally { db.close(); }
});

test('skills scanning filters unsafe entries, persists fingerprints, conflicts and bindings, and marks missing', async () => fixture(async ({ call, home, db, restart }) => {
  for (const name of ['good', 'duplicate']) { mkdirSync(join(home, 'skills', name)); writeFileSync(join(home, 'skills', name, 'SKILL.md'), '---\nname: shared\ndescription: fixture\n---\nlocal instructions'); }
  mkdirSync(join(home, 'skills', 'invalid')); writeFileSync(join(home, 'skills', 'invalid', 'SKILL.md'), '\0not text');
  symlinkSync(join(home, 'workspaces'), join(home, 'skills', 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  let scan = await call('skills.scan'); assert.equal(scan.ok, true, JSON.stringify(scan)); assert.equal(scan.result.items.length, 2); assert.ok(scan.result.items.every((x: any) => x.state === 'conflict')); assert.ok(scan.result.skipped.length >= 2);
  rmSync(join(home, 'skills', 'duplicate'), { recursive: true }); scan = await call('skills.scan'); const skill = scan.result.items.find((x: any) => x.state === 'ready'); assert.ok(skill);
  assert.equal((await call('skills.bind', { skillId: skill.id, agent: 'nope' })).error.code, 'AGKER_RESOURCE_REQUIRED');
  const key = randomUUID(), params = { skillId: skill.id, agent: 'claude' }; assert.equal((await call('skills.bind', params, key)).ok, true); assert.deepEqual((await call('skills.bind', params, key)).emitted, []); assert.equal((await call('skills.bind', { ...params, agent: 'codex' }, key)).error.code, 'AGKER_IDEMPOTENCY_CONFLICT');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM agent_skills').get() as { n: number }).n, 1);
  await restart(); assert.deepEqual((await call('skills.list')).result.find((x: any) => x.id === skill.id).agents, ['claude']); assert.equal((await call('skills.unbind', params)).ok, true); assert.equal((await call('skills.unbind', params)).ok, true);
  rmSync(join(home, 'skills', 'good'), { recursive: true }); assert.equal((await call('skills.scan')).result.items.find((x: any) => x.id === skill.id).state, 'missing');
  for (const path of ['../', '/etc', 'C:\\Windows', 'a/../b']) assert.equal((await call('skills.scan', { path })).error.code, 'AGKER_PATH_ESCAPE');
}));

test('workspace roots/projects persist and tree/readFile reject escape, symlinks, directories and oversized/binary files', async () => fixture(async ({ call, home, restart }) => {
  writeFileSync(join(home, 'workspaces', 'repo', 'ok.txt'), 'hello'); writeFileSync(join(home, 'workspaces', 'repo', 'binary'), Buffer.from([0, 1])); writeFileSync(join(home, 'workspaces', 'repo', 'large'), 'x'.repeat(262145));
  symlinkSync(join(home, 'skills'), join(home, 'workspaces', 'repo', 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  const root = await call('workspace.roots.add', { name: 'local', path: 'repo' }); assert.equal(root.ok, true, JSON.stringify(root));
  const project = await call('workspace.projects.add', { name: 'project', rootId: root.result.id, path: '' }); assert.equal(project.ok, true, JSON.stringify(project)); const projectId = project.result.id;
  assert.equal((await call('workspace.readFile', { projectId, path: 'ok.txt' })).result.content, 'hello');
  assert.ok(!(await call('workspace.tree', { projectId })).result.items.some((x: any) => x.name === 'outside'));
  for (const path of ['../skills', '/etc/passwd', 'C:\\Windows', '..\\secret', 'outside/secret']) assert.equal((await call('workspace.readFile', { projectId, path })).error.code, 'AGKER_PATH_ESCAPE');
  for (const path of ['', '.', 'binary', 'large', 'NUL', 'CON.txt', 'missing']) { const res = await call('workspace.readFile', { projectId, path }); assert.equal(res.ok, false); assert.ok(res.error.hint); }
  assert.equal((await call('workspace.projects.add', { name: 'missing', path: 'absent' })).error.code, 'AGKER_RESOURCE_REQUIRED');
  assert.equal((await call('workspace.roots.add', { name: 'escape', path: home })).error.code, 'AGKER_PATH_ESCAPE');
  await restart(); assert.equal((await call('workspace.projects.list')).result[0].id, projectId); assert.equal((await call('workspace.roots.list')).result[0].id, root.result.id);
  assert.equal((await call('workspace.roots.remove', { id: root.result.id })).error.code, 'AGKER_STATE_CONFLICT'); assert.equal((await call('workspace.projects.remove', { id: projectId })).ok, true); assert.equal((await call('workspace.readFile', { projectId, path: 'ok.txt' })).error.code, 'AGKER_RESOURCE_REQUIRED'); assert.equal((await call('workspace.roots.remove', { id: root.result.id })).ok, true);
}));

test('MCP controlled stdio handshake, repeated start/stop, binding, failure and restart never grant tools', async () => fixture(async ({ call, home, restart }) => {
  writeFileSync(join(home, 'mcp', 'fake.cjs'), fakeMcp); writeFileSync(join(home, 'mcp', 'fail.cjs'), 'process.exit(3)'); writeFileSync(join(home, 'mcp', 'silent.cjs'), 'setInterval(()=>{},1000)');
  assert.equal((await call('mcp.create', { name: 'bad', command: 'sh', args: ['-c', 'anything'] })).error.code, 'AGKER_AUTH_FORBIDDEN');
  assert.equal((await call('mcp.create', { name: 'bad', command: 'node', args: ['../fake.cjs'] })).error.code, 'AGKER_PATH_ESCAPE');
  assert.equal((await call('mcp.create', { name: 'bad', transport: 'http', url: 'http://example.invalid' })).ok, false);
  const created = await call('mcp.create', { name: 'fixture', command: 'node', args: ['fake.cjs'] }); assert.equal(created.ok, true, JSON.stringify(created)); const id = created.result.id;
  assert.equal((await call('mcp.bind', { serverId: id, agent: 'claude' })).ok, true);
  assert.equal((await call('mcp.start', { id }, randomUUID(), 'csrf')).error.code, 'AGKER_CSRF_REJECTED');
  assert.equal((await call('mcp.start', { id }, randomUUID(), 'cross')).error.code, 'AGKER_CSRF_REJECTED');
  assert.equal((await call('mcp.start', { id })).result.state, 'starting'); assert.ok(['starting', 'running'].includes((await call('mcp.start', { id })).result.state));
  const running = await waitState(call, id, 'running'); assert.equal(running.toolsApproved, false); assert.equal(running.protocolVerified, true); assert.deepEqual(running.agents, ['claude']);
  assert.equal((await call('mcp.update', { id, name: 'renamed' })).error.code, 'AGKER_STATE_CONFLICT'); assert.equal((await call('mcp.delete', { id })).error.code, 'AGKER_STATE_CONFLICT');
  assert.equal((await call('mcp.stop', { id })).ok, true); await waitState(call, id, 'stopped'); assert.equal((await call('mcp.stop', { id })).result.state, 'stopped');
  await call('mcp.start', { id }); await waitState(call, id, 'running'); await restart(); const recovered = (await call('mcp.list')).result.find((x: any) => x.id === id); assert.equal(recovered.state, 'failed'); assert.ok(recovered.error); assert.equal(recovered.toolsApproved, false);
  assert.equal((await call('mcp.unbind', { serverId: id, agent: 'claude' })).ok, true); assert.equal((await call('mcp.update', { id, name: 'renamed', args: ['fail.cjs'] })).ok, true); await call('mcp.start', { id }); assert.ok((await waitState(call, id, 'failed')).error);
  await call('mcp.update', { id, args: ['silent.cjs'] }); await call('mcp.start', { id }); assert.ok((await waitState(call, id, 'failed')).error);
  assert.equal((await call('mcp.test', { id })).result.toolsApproved, false);
  assert.equal((await call('mcp.delete', { id })).ok, true);
}));

test('M6 RPC permissions, CSRF, receipt/audit/event/outbox atomicity and viewer boundaries', async () => fixture(async ({ call, db }) => {
  for (const method of ['skills.list', 'mcp.list', 'workspace.projects.list', 'workspace.tree']) assert.equal((await call(method, {}, randomUUID(), 'anonymous')).error.code, 'AGKER_AUTH_REQUIRED');
  db.exec("CREATE TRIGGER fixture_fail_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
  const key = randomUUID(); const failed = await call('workspace.roots.add', { name: 'atomic', path: 'repo' }, key); assert.equal(failed.ok, false);
  assert.equal(db.prepare('SELECT 1 FROM workspace_roots').get(), undefined); assert.equal(db.prepare('SELECT 1 FROM mutation_receipts WHERE idempotency_key=?').get(key), undefined); assert.equal(db.prepare("SELECT 1 FROM audit_log WHERE action='workspace.roots.add'").get(), undefined);
  db.exec('DROP TRIGGER fixture_fail_outbox'); const ok = await call('workspace.roots.add', { name: 'atomic', path: 'repo' }, key); assert.equal(ok.ok, true); assert.equal(ok.emitted.length, 1);
  assert.ok(db.prepare("SELECT session_id FROM audit_log WHERE action='workspace.roots.add'").get()?.session_id);
  const n = Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE name='workspace.changed'").get()?.n); assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE json_extract(payload_json,'$.name')='workspace.changed'").get()?.n), n);
  db.exec("UPDATE sessions SET role='viewer'"); assert.equal((await call('mcp.start', { id: 'absent' })).error.code, 'AGKER_AUTH_FORBIDDEN'); assert.equal((await call('skills.scan')).error.code, 'AGKER_AUTH_FORBIDDEN'); assert.equal((await call('skills.list')).error.code, 'AGKER_AUTH_FORBIDDEN'); assert.equal((await call('mcp.list')).error.code, 'AGKER_AUTH_FORBIDDEN');
  assert.equal((await call('workspace.projects.list')).ok, true); assert.equal((await call('workspace.roots.add', { name: 'viewer', path: 'repo' })).error.code, 'AGKER_AUTH_FORBIDDEN');
}));

test('Git status/diff are bounded read-only commands, avoid external diff/textconv and do not refresh index', async () => fixture(async ({ call, home }) => {
  const cwd = join(home, 'workspaces', 'repo');
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  git('init'); writeFileSync(join(cwd, 'file.txt'), 'before\n'); git('add', '--', 'file.txt'); git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
  const indexBefore = readFileSync(join(cwd, '.git', 'index')); writeFileSync(join(cwd, 'file.txt'), 'after\n'); git('config', 'diff.external', 'must-not-execute');
  const project = (await call('workspace.projects.add', { name: 'git', path: 'repo' })).result;
  const status = await call('workspace.git.status', { projectId: project.id }); assert.equal(status.ok, true, JSON.stringify(status)); assert.match(status.result.output, /file\.txt/);
  const diff = await call('workspace.git.diff', { projectId: project.id, path: 'file.txt' }); assert.equal(diff.ok, true, JSON.stringify(diff)); assert.match(diff.result.output, /\+after/); assert.deepEqual(readFileSync(join(cwd, '.git', 'index')), indexBefore);
  assert.equal((await call('workspace.git.diff', { projectId: project.id, path: '../outside' })).error.code, 'AGKER_PATH_ESCAPE'); assert.equal((await call('workspace.git.checkout', { projectId: project.id })).error.code, 'AGKER_AUTH_FORBIDDEN');
}));

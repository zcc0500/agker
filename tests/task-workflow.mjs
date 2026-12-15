// Run only against an already-running, isolated test instance (Node 22+).
// AGKER_TEST_URL defaults to http://127.0.0.1:14790. No app/CLI is started here.
// Default: no successful tasks.run is sent. To test execution, explicitly set
// AGKER_TEST_FIXTURE_CLI=1 ONLY when this instance's agent is a harmless local fixture.
// That opt-in is an operator assertion, not proof/detection of CLI isolation.
// Task plan approval is not approval of real CLI tool requests.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const base = new URL(process.env.AGKER_TEST_URL ?? 'http://127.0.0.1:14790');
assert.equal(base.protocol, 'http:', 'test target must be plain loopback HTTP');
assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname), 'refuse non-loopback test target');
assert.equal(base.username + base.password + base.search + base.hash, '', 'test URL must not contain credentials or query');
const prefix = `task-workflow-${randomUUID()}`;
const fixtureExecution = process.env.AGKER_TEST_FIXTURE_CLI === '1';
const tasks = [];
let socket;
let token;
let nextId = 0;
const pending = new Map();

async function connect() {
  const sessionResponse = await fetch(new URL('/session', base), { signal: AbortSignal.timeout(5000) });
  assert.equal(sessionResponse.status, 200, 'test app session endpoint is not ready');
  const session = await sessionResponse.json();
  assert.equal(typeof session.token, 'string');
  assert.ok(session.token.length > 0);
  token = session.token; // Never log or write the session token.
  const wsUrl = new URL('/rpc', base);
  wsUrl.protocol = 'ws:';
  socket = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('WebSocket open timed out')), 5000);
    socket.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('WebSocket connection failed')); }, { once: true });
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (!Object.hasOwn(message, 'id')) return; // Task/chat notifications are not RPC replies.
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timeout);
    waiter.resolve(message);
  });
  socket.addEventListener('close', () => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timeout);
      waiter.reject(new Error('WebSocket closed during RPC'));
    }
    pending.clear();
  });
}

async function rpc(method, params = {}, authenticated = true) {
  const id = ++nextId;
  const response = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method}: response timed out`));
    }, 10000);
    pending.set(id, { resolve, reject, timeout });
  });
  socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params: authenticated ? { ...params, token } : params }));
  return response;
}
async function ok(method, params = {}) {
  const reply = await rpc(method, params);
  assert.equal(reply.error, undefined, `${method} failed: ${reply.error?.message ?? 'unknown'}`);
  assert.ok(Object.hasOwn(reply, 'result'), `${method} response missing result`);
  return reply.result;
}
async function denied(method, params, code = -32602, authenticated = true) {
  const reply = await rpc(method, params, authenticated);
  assert.ok(reply.error, `${method} unexpectedly succeeded`);
  assert.equal(reply.error.code, code, `${method} returned wrong failure code`);
  return reply.error;
}
async function create(label, extra = {}) {
  const task = await ok('tasks.create', {
    title: `${prefix}-${label}`,
    description: 'Isolated integration fixture. Do not contact models or external services.',
    agent: 'claude',
    ...extra,
  });
  assert.equal(typeof task.id, 'string');
  assert.equal(task.status, 'pending');
  assert.ok(Array.isArray(task.events));
  tasks.push(task.id);
  return task;
}
async function get(id) { return ok('tasks.get', { id }); }
async function planAndApprove(id) {
  const submitted = await ok('tasks.submitPlan', { id, plan: 'Only run the configured harmless fixture; no real tools or services.' });
  assert.equal(submitted.status, 'awaiting_approval');
  const approved = await ok('tasks.approve', { id, note: 'fixture approval', actor: 'untrusted-client-actor' });
  assert.equal(approved.status, 'ready');
  assert.equal(approved.events.at(-1).actor, 'session-user', 'runtime must not trust caller-provided actor');
  return approved;
}

try {
  await connect();
  const a = await create('dependency-a');
  const b = await create('dependency-b');
  const c = await create('dependency-c');
  await ok('tasks.setDependencies', { id: a.id, dependencies: [b.id] });
  await ok('tasks.setDependencies', { id: b.id, dependencies: [c.id] });
  await denied('tasks.setDependencies', { id: c.id, dependencies: [a.id] });
  assert.deepEqual((await get(c.id)).dependencies, [], 'cycle rejection must not add an edge');
  await denied('tasks.setDependencies', { id: a.id, dependencies: [a.id] });
  await denied('tasks.setDependencies', { id: a.id, dependencies: ['missing-fixture-task'] });
  await denied('tasks.setDependencies', { id: a.id, dependencies: [b.id, b.id] });
  assert.deepEqual((await get(a.id)).dependencies, [b.id]);

  // Full snapshot + invalid edges must roll back fields and edges together.
  await denied('tasks.update', { id: a.id, title: 'must-not-stick', description: 'must-not-stick', agent: null, projectId: null, dependencies: [a.id] });
  assert.equal((await get(a.id)).title, a.title);
  assert.deepEqual((await get(a.id)).dependencies, [b.id]);
  const updated = await ok('tasks.update', { id: c.id, title: `${prefix}-updated`, description: 'persisted details', agent: 'claude', projectId: null, dependencies: [] });
  assert.equal(updated.description, 'persisted details');
  await denied('tasks.create', { title: `${prefix}-bad-parent`, agent: 'claude', parentId: 'missing-fixture-parent' });
  await denied('tasks.create', { title: `${prefix}-bad-project`, agent: 'claude', projectId: 'missing-fixture-project' });
  await denied('tasks.get', { id: 'missing-fixture-task' }, -32001);
  await denied('tasks.accept', { id: c.id });
  await denied('tasks.run', { id: c.id }, -32010, false);
  await denied('tasks.run', { id: c.id });
  for (const status of ['running', 'done', 'ready', 'made-up-state']) {
    await denied('tasks.setStatus', { id: c.id, status });
  }
  assert.equal((await get(c.id)).status, 'pending');

  await ok('tasks.submitPlan', { id: c.id, plan: 'Initial fixture plan' });
  assert.equal((await ok('tasks.reject', { id: c.id, reason: 'scope needs revision' })).status, 'rejected');
  await denied('tasks.run', { id: c.id });
  await denied('tasks.approve', { id: c.id });
  const reopened = await ok('tasks.rework', { id: c.id, reason: 'revise the fixture scope' });
  assert.equal(reopened.status, 'pending');
  assert.equal(reopened.plan, null);
  await denied('tasks.run', { id: c.id });
  await planAndApprove(c.id);
  await denied('tasks.update', { id: c.id, title: 'approved snapshot cannot change', description: 'changed', agent: 'claude' });
  await denied('tasks.setDependencies', { id: c.id, dependencies: [] });
  await denied('tasks.run', { id: c.id, prompt: 'runtime override must not execute' });
  await denied('tasks.setStatus', { id: c.id, status: 'done' });
  assert.equal((await get(c.id)).status, 'ready');

  // Approved A still cannot start because B has not been accepted.
  await planAndApprove(a.id);
  await denied('tasks.run', { id: a.id });
  assert.equal((await get(a.id)).status, 'ready');
  const beforeReconnect = await get(c.id);
  await new Promise(resolve => { socket.addEventListener('close', resolve, { once: true }); socket.close(); });
  await connect();
  const afterReconnect = await get(c.id);
  assert.deepEqual(afterReconnect, beforeReconnect, 'details/history changed across client reconnection');
  for (const kind of ['created', 'updated', 'plan_submitted', 'rejected', 'rework', 'approved']) {
    assert.ok(afterReconnect.events.some(event => event.kind === kind), `missing audit event ${kind}`);
  }

  if (fixtureExecution) {
    const accepted = await ok('tasks.run', { id: c.id });
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.taskId, c.id);
    assert.equal(typeof accepted.runId, 'string');
    assert.equal(typeof accepted.conversationId, 'string');
    await denied('tasks.run', { id: c.id });
    const deadline = Date.now() + 10000;
    let finished;
    do {
      finished = await get(c.id);
      if (finished.status !== 'running') break;
      await delay(25);
    } while (Date.now() < deadline);
    assert.equal(finished.status, 'review', 'fixture should succeed into review, never directly done');
    assert.equal(finished.conversation_id, accepted.conversationId);
    assert.equal(finished.events.filter(event => event.kind === 'started').length, 1);
    const done = await ok('tasks.accept', { id: c.id, note: 'fixture output reviewed' });
    assert.equal(done.status, 'done');
    await denied('tasks.run', { id: c.id });
    console.log('PASS optional fixture execution -> review -> human acceptance (not real CLI/provider validation)');
  } else {
    console.log('SKIP successful tasks.run/review/accept: AGKER_TEST_FIXTURE_CLI is not explicitly 1');
  }
  console.log('PASS task details, atomic edits, dependencies/cycles, approval/reject/rework, token and state bypass guards, history/reconnect');
} finally {
  // Retain this test's objects as terminal audit evidence; never delete user tasks.
  if (socket?.readyState === WebSocket.OPEN) {
    for (const id of tasks) {
      try {
        const task = await get(id);
        if (!['done', 'cancelled', 'running'].includes(task.status)) {
          await ok('tasks.cancel', { id, reason: `${prefix} fixture cleanup` });
        }
      } catch { /* Original assertion/transport failure remains the test result. */ }
    }
    socket.close();
  }
}

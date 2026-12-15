// Self-contained API contract test for settings and conversation management.
// Runs the locally built gateway against a throwaway AGKER_HOME on loopback.
//   cargo build -p agker-web && node tests/api-settings-conversations.mjs
// AGKER_BIN overrides the binary path; the script refuses non-loopback hosts
// and never touches an existing data directory or real agent CLI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const bin = resolve(process.env.AGKER_BIN ?? 'target/debug/agker');
const home = await mkdtemp(join(tmpdir(), 'agker-api-test-'));
const port = 19000 + Math.floor(Math.random() * 900);
const base = new URL(`http://127.0.0.1:${port}`);
assert.ok(['127.0.0.1', 'localhost'].includes(base.hostname), 'refuse non-loopback test target');
let child;
let socket;
let token;
let nextId = 0;
const pending = new Map();

function start() {
  child = spawn(bin, [], {
    env: { ...process.env, AGKER_HOME: home, AGKER_HOST: '127.0.0.1', AGKER_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', chunk => {
    // Startup noise only; never print the session token (only /session returns it).
    const text = String(chunk);
    if (!text.includes('token')) process.stderr.write(`[agker] ${text}`);
  });
}

async function ready() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(new URL('/health', base), { signal: AbortSignal.timeout(500) });
      if (response.ok) return;
    } catch {}
    await delay(50);
  }
  throw new Error(`gateway did not become ready at ${base}`);
}

async function connect() {
  const response = await fetch(new URL('/session', base), { signal: AbortSignal.timeout(2000) });
  assert.equal(response.status, 200, '/session must be reachable');
  token = (await response.json()).token;
  assert.equal(typeof token, 'string');
  assert.ok(token.length > 0);
  const url = new URL('/rpc', base);
  url.protocol = 'ws:';
  socket = new WebSocket(url);
  await new Promise((resolveOpen, reject) => {
    const timer = setTimeout(() => reject(new Error('websocket open timeout')), 3000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolveOpen(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('websocket failed')); }, { once: true });
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (!Object.hasOwn(message, 'id')) return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  });
}

async function call(method, params = {}, auth = true) {
  const id = ++nextId;
  const reply = new Promise((resolveReply, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout`)); }, 5000);
    pending.set(id, { resolve: resolveReply, reject, timer });
  });
  socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params: auth ? { ...params, token } : params }));
  return reply;
}
async function ok(method, params = {}) {
  const reply = await call(method, params);
  assert.equal(reply.error, undefined, `${method}: ${reply.error?.message}`);
  return reply.result;
}
async function denied(method, params, code) {
  const reply = await call(method, params);
  assert.ok(reply.error, `${method} unexpectedly succeeded`);
  if (code !== undefined) assert.equal(reply.error.code, code, `${method} code`);
  return reply.error;
}
async function waitForExit() {
  if (!child) return;
  const exited = new Promise(resolveExit => child.once('exit', resolveExit));
  socket?.close();
  socket = undefined;
  token = undefined;
  child.kill('SIGTERM');
  await Promise.race([exited, delay(5000).then(() => child.kill('SIGKILL'))]);
  child = undefined;
}

try {
  start();
  await ready();
  await connect();

  // Token gate: the six methods are not readable or writable without /session.
  for (const method of ['settings.get', 'settings.set', 'conversations.rename', 'conversations.archive', 'conversations.delete', 'conversations.search']) {
    const reply = await call(method, {}, false);
    assert.equal(reply.error?.code, -32010, `${method} must require the session token`);
  }

  // Settings: defaults, partial merge, validation, and restart persistence.
  const defaults = (await ok('settings.get')).settings;
  assert.deepEqual(defaults, { palette: 'terracotta', mode: 'system', density: 'comfortable', fontScale: 1 });
  let settings = (await ok('settings.set', { settings: { palette: 'nord' } })).settings;
  assert.equal(settings.palette, 'nord');
  assert.equal(settings.mode, 'system', 'partial update must not reset other keys');
  for (const bad of [
    { palette: 'neon' },
    { mode: 'dim' },
    { density: 'airy' },
    { fontScale: 0.5 },
    { fontScale: Number.POSITIVE_INFINITY },
    { fontScale: Number.NaN },
    { unknownKey: true },
  ]) {
    await denied('settings.set', { settings: bad }, -32602);
  }
  await denied('settings.set', {}, -32602);
  settings = (await ok('settings.set', { settings: { palette: 'indigo', density: 'compact', fontScale: 1.25 } })).settings;
  assert.deepEqual(settings, { palette: 'indigo', mode: 'system', density: 'compact', fontScale: 1.25 });

  // Conversations: rename, archive, search, delete.
  const conversation = await ok('conversations.create', { title: 'API contract', agent: 'claude' });
  const renamed = (await ok('conversations.rename', { id: conversation.id, title: '  Renamed  ' })).conversation;
  assert.equal(renamed.title, 'Renamed');
  const sameAgain = (await ok('conversations.rename', { id: conversation.id, title: 'Renamed' })).conversation;
  assert.deepEqual(sameAgain, renamed, 'renaming to the same title is idempotent');
  for (const title of ['', '   ', 'line\nbreak']) {
    await denied('conversations.rename', { id: conversation.id, title }, -32602);
  }
  await denied('conversations.rename', { id: 'missing-conversation', title: 'x' }, -32001);
  await denied('conversations.rename', { id: conversation.id }, -32602);

  const archived = (await ok('conversations.archive', { id: conversation.id, archived: true })).conversation;
  assert.equal(archived.archived, true);
  const listed = await ok('conversations.list');
  assert.equal(listed.find(item => item.id === conversation.id).archived, true, 'list exposes archived');
  await denied('conversations.archive', { id: conversation.id }, -32602);

  await ok('messages.append', { conversationId: conversation.id, role: 'user', text: 'The rollback keyword lives here' });
  const found = (await ok('conversations.search', { query: 'ROLLBACK' })).results;
  assert.equal(found.length, 1);
  assert.equal(found[0].id, conversation.id);
  assert.equal(found[0].archived, true);
  assert.ok(found[0].snippet.length <= 160);
  assert.deepEqual((await ok('conversations.search', { query: '   ' })).results, []);
  await denied('conversations.search', { query: 'x', limit: 0 }, -32602);
  await denied('conversations.search', { query: 'x'.repeat(201) }, -32602);

  // The UI sends limit:100; the server must bound it rather than fail or list everything.
  for (let index = 0; index < 55; index += 1) {
    const created = await ok('conversations.create', { title: `bulk ${index}`, agent: 'claude' });
    await ok('messages.append', { conversationId: created.id, role: 'user', text: 'bulkneedle' });
  }
  const bounded = (await ok('conversations.search', { query: 'bulkneedle', limit: 100 })).results;
  assert.equal(bounded.length, 50, 'limit is capped at 50');

  await denied('conversations.delete', { id: conversation.id }, -32602);
  assert.equal((await ok('conversations.delete', { id: conversation.id, confirm: true })).ok, true);
  assert.equal((await ok('conversations.delete', { id: conversation.id, confirm: true })).ok, true, 'repeat delete is a no-op');
  assert.equal((await ok('conversations.search', { query: 'rollback' })).results.length, 0);
  await denied('conversations.history', { conversationId: conversation.id }, -32001);

  // Restart: settings and archived state survive.
  await waitForExit();
  start();
  await ready();
  await connect();
  const afterRestart = (await ok('settings.get')).settings;
  assert.deepEqual(afterRestart, { palette: 'indigo', mode: 'system', density: 'compact', fontScale: 1.25 });
  const bulk = (await ok('conversations.list')).find(item => item.title === 'bulk 0');
  assert.ok(bulk, 'conversations survive restart');
  await ok('conversations.archive', { id: bulk.id, archived: true });
  await waitForExit();
  start();
  await ready();
  await connect();
  assert.equal((await ok('conversations.list')).find(item => item.id === bulk.id).archived, true, 'archive survives restart');

  console.log('api-settings-conversations: PASS');
} finally {
  await waitForExit();
  await rm(home, { recursive: true, force: true });
}

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { WebSocket } from 'ws';

import { AGKER_VERSION } from '../../shared/version.js';
import type { ServerConfig } from '../config.js';
import { openDatabase } from '../db/database.js';
import { MIGRATIONS, migrate } from '../db/migrations.js';
import { createLogger } from '../log.js';
import { startServer, type AgkerServer } from './server.js';
import type { ChatAdapter } from '../chat/runtime.js';

interface Harness {
  server: AgkerServer;
  config: ServerConfig;
  base: string;
  lines: string[];
  dir: string;
  db: ReturnType<typeof openDatabase>;
  restart(): Promise<{ server: AgkerServer; base: string; db: ReturnType<typeof openDatabase> }>;
}

interface HarnessOptions {
  publicDir?: 'none' | 'files';
  accessToken?: string | null;
  chatAdapter?: ChatAdapter;
}

const logLines: string[] = [];

async function withServer(options: HarnessOptions, fn: (harness: Harness) => Promise<void>): Promise<void> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agker-http-')));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  let publicDir: string | null = null;
  if (options.publicDir === 'files') {
    publicDir = join(dir, 'public');
    mkdirSync(join(publicDir, 'assets'), { recursive: true });
    writeFileSync(join(publicDir, 'index.html'), '<!doctype html><title>Agker UI</title><div id="root"></div>');
    writeFileSync(join(publicDir, 'assets', 'app-abc123.js'), 'console.log("agker");');
  }

  const config: ServerConfig = {
    version: AGKER_VERSION,
    host: '127.0.0.1',
    port: 0,
    home: dir,
    homeSource: 'env',
    dataDir,
    logDir: join(dir, 'logs'),
    dbFile: join(dataDir, 'agker.db'),
    publicDir,
    packaged: false,
    nodePath: process.execPath,
    npmPath: '',
    npmRegistry: '',
  };

  const db = openDatabase({ file: config.dbFile });
  migrate(db);
  const logger = createLogger({ level: 'debug', logDir: null, sink: (line) => logLines.push(line) });
  const start = async (connection = openDatabase({ file: config.dbFile })) => {
    migrate(connection);
    const instance = await startServer({ config, logger, db: connection, accessToken: options.accessToken ?? null, ...(options.chatAdapter ? { chatAdapter: options.chatAdapter } : {}) });
    return { server: instance, base: instance.url, db: connection };
  };
  let current = await start(db);
  try {
    await fn({ ...current, config, lines: logLines, dir, restart: async () => {
      await current.server.close();
      current.db.close();
      current = await start();
      return current;
    } });
  } finally {
    await current.server.close();
    current.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('GET /health：开放、真实反映数据库与迁移状态', async () => {
  await withServer({ publicDir: 'none' }, async ({ base }) => {
    const response = await fetch(`${base}/health`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, any>;
    assert.equal(body['status'], 'ok');
    assert.equal(body['name'], 'agker');
    assert.equal(body['version'], AGKER_VERSION);
    assert.equal(body['protocol'], 2);
    assert.equal(body['db'].journalMode, 'wal');
    assert.equal(body['db'].foreignKeys, true);
    assert.equal(body['db'].schema.current, MIGRATIONS.length, '启动时应已完成迁移');
    assert.equal(body['db'].schema.pending, 0);
    assert.equal(body['staticAssets'], 'builtin-placeholder');
    assert.ok(typeof body['uptimeMs'] === 'number');
  });
});

test('M1 RPC：首启设口令、登录、设置保存回读、幂等冲突与 CSRF 拒绝', async () => {
  await withServer({ publicDir: 'none' }, async ({ base, db, lines, restart }) => {
    const call = async (method: string, params: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, headers: Record<string,string> = {}) => {
      const response = await fetch(`${base}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', host: new URL(base).host, ...headers }, body: JSON.stringify({id: crypto.randomUUID(), protocol: 2, method, params, ...extra}) });
      return {response, body: await response.json() as Record<string, any>};
    };
    const hello = await call('system.hello');
    assert.equal(hello.body.result.firstRun, true);
    const status = await call('auth.status');
    assert.equal(status.body.result.passwordConfigured, false);
    const passwordSet = await call('auth.password.set', {password:'long-test-password'}, {idempotencyKey:'first-password-setup'}, {origin:new URL(base).origin});
    assert.equal(passwordSet.body.ok, true);
    assert.equal(passwordSet.body.result.passwordConfigured, true);
    const helloAfterSetup=await call('system.hello');
    assert.equal(helloAfterSetup.body.result.firstRun,false,'设定口令后首启标记应持久更新');
    const denied = await call('settings.get');
    assert.equal(denied.body.error.code, 'AGKER_AUTH_REQUIRED');
    const login = await call('auth.login', {password:'long-test-password', deviceLabel:'test device'}, {idempotencyKey:'first-login-key'}, {origin:new URL(base).origin});
    assert.equal(login.body.ok, true);
    const cookie = login.response.headers.get('set-cookie') ?? '';
    assert.match(cookie,/HttpOnly/); assert.match(cookie,/SameSite=Strict/);
    const token = /agker_session=([^;]+)/.exec(cookie)?.[1]; assert.ok(token);
    const csrf = login.body.result.csrfToken as string;
    const sessionHeaders={cookie:`agker_session=${token}`,origin:new URL(base).origin,'x-agker-csrf':csrf};
    const saved=await call('settings.set',{values:{'appearance.theme':'dark'},expectedRevision:{'appearance.theme':0}},{idempotencyKey:'save-theme-key'},sessionHeaders);
    assert.equal(saved.body.ok,true);
    assert.ok(saved.body.result?.items, JSON.stringify(saved.body));
    assert.equal(saved.body.result.items['appearance.theme'].value,'dark');
    assert.equal(saved.body.result.items['appearance.theme'].revision,1);
    const replay=await call('settings.set',{values:{'appearance.theme':'dark'},expectedRevision:{'appearance.theme':0}},{idempotencyKey:'save-theme-key'},sessionHeaders);
    assert.equal(replay.body.ok,true);
    const conflict=await call('settings.set',{values:{'appearance.theme':'light'},expectedRevision:{'appearance.theme':1}},{idempotencyKey:'save-theme-key'},sessionHeaders);
    assert.equal(conflict.body.error.code,'AGKER_IDEMPOTENCY_CONFLICT');
    const reread=await call('settings.get',{}, {},{cookie:`agker_session=${token}`});
    assert.equal(reread.body.result?.items?.['appearance.theme']?.value,'dark',JSON.stringify(reread.body));
    const marker='secret-never-return-this-7f9d';
    const secretAttempt=await call('settings.set',{values:{'provider.apiKey':marker}},{idempotencyKey:'secret-probe-key'},sessionHeaders);
    assert.equal(secretAttempt.body.ok,false);
    assert.doesNotMatch(JSON.stringify(secretAttempt.body),new RegExp(marker));
    assert.doesNotMatch(JSON.stringify((await call('settings.get',{}, {},{cookie:`agker_session=${token}`})).body),new RegExp(marker));
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT action,detail_json FROM audit_log').all()),new RegExp(marker));
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT payload_json FROM events').all()),new RegExp(marker));
    assert.doesNotMatch(lines.join('\n'),new RegExp(marker));
    const missingCsrf=await call('settings.set',{values:{'appearance.theme':'light'}},{idempotencyKey:'missing-csrf-key'},{cookie:`agker_session=${token}`,origin:new URL(base).origin});
    assert.equal(missingCsrf.body.error.code,'AGKER_CSRF_REJECTED');
    const csrfFailure=await call('settings.set',{values:{'appearance.theme':'light'}},{idempotencyKey:'csrf-rejected-key'},{cookie:`agker_session=${token}`,'x-agker-csrf':csrf,origin:'https://evil.invalid'});
    assert.equal(csrfFailure.body.error.code,'AGKER_CSRF_REJECTED');
    const a=call('settings.set',{values:{'appearance.fontSize':'large'},expectedRevision:{'appearance.fontSize':0}},{idempotencyKey:'concurrent-font-a'},sessionHeaders);
    const b=call('settings.set',{values:{'appearance.fontSize':'small'},expectedRevision:{'appearance.fontSize':0}},{idempotencyKey:'concurrent-font-b'},sessionHeaders);
    const [ra,rb]=await Promise.all([a,b]);
    assert.equal([ra.body.ok,rb.body.ok].filter(Boolean).length,1,`同一 revision 的并发写只能有一个成功：${JSON.stringify([ra.body,rb.body])}`);
    assert.equal([ra.body,rb.body].filter((item)=>item.error?.code==='AGKER_STATE_CONFLICT').length,1);

    const badProtocol=await fetch(`${base}/api/rpc`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'bad',protocol:1,method:'system.hello',params:{}})});
    const badProtocolBody=await badProtocol.json() as Record<string,any>;
    assert.equal(badProtocolBody.error.code,'AGKER_PROTOCOL_MISMATCH');
    const revoke=await call('auth.sessions.revoke',{sessionId:(login.body.result as Record<string,string>).sessionId},{idempotencyKey:'revoke-session-key'},sessionHeaders);
    assert.equal(revoke.body.ok,true);
    const expired=await call('settings.get',{}, {},{cookie:`agker_session=${token}`});
    assert.equal(expired.body.error.code,'AGKER_AUTH_REQUIRED');
    const restarted = await restart();
    const afterRestart = await fetch(`${restarted.base}/api/rpc`, { method:'POST', headers:{'content-type':'application/json',cookie:`agker_session=${token}`}, body:JSON.stringify({id:crypto.randomUUID(),protocol:2,method:'settings.get',params:{}}) });
    const afterRestartBody = await afterRestart.json() as Record<string,any>;
    assert.equal(afterRestartBody.error.code,'AGKER_AUTH_REQUIRED','已撤销会话在真实服务重启后不得复活');
    const freshLogin = await fetch(`${restarted.base}/api/rpc`,{method:'POST',headers:{'content-type':'application/json',origin:new URL(restarted.base).origin},body:JSON.stringify({id:crypto.randomUUID(),protocol:2,method:'auth.login',params:{password:'long-test-password',deviceLabel:'restart check'},idempotencyKey:'restart-login-key'})});
    const freshLoginBody=await freshLogin.json() as Record<string,any>;
    assert.equal(freshLoginBody.ok,true);
    const freshCookie=/agker_session=([^;]+)/.exec(freshLogin.headers.get('set-cookie') ?? '')?.[1];
    assert.ok(freshCookie);
    const persisted=await fetch(`${restarted.base}/api/rpc`,{method:'POST',headers:{'content-type':'application/json',cookie:`agker_session=${freshCookie}`},body:JSON.stringify({id:crypto.randomUUID(),protocol:2,method:'settings.get',params:{}})});
    const persistedBody=await persisted.json() as Record<string,any>;
    assert.equal(persistedBody.result.items['appearance.theme'].value,'dark','同一临时数据目录重启后设置应仍可读');
    assert.equal(persistedBody.result.items['appearance.theme'].revision,1);
  });
});

test('M3 真实 HTTP+WS：会话流式消息、队列停止状态、游标补发与重启恢复', async () => {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const adapter: ChatAdapter = async ({ text, signal, onText, onTool }) => {
    started(); onText(`部分:${text}`); onTool('fake-tool', 'running');
    await Promise.race([gate, new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))]);
    if (!signal.aborted) onText(':结束');
  };
  await withServer({ publicDir: 'none', chatAdapter: adapter }, async ({ base, db, restart }) => {
    const call = async (method: string, params: Record<string, unknown> = {}, key: string = crypto.randomUUID()) => {
      const response = await fetch(`${base}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', host: new URL(base).host, origin: new URL(base).origin }, body: JSON.stringify({ id: crypto.randomUUID(), protocol: 2, method, params, idempotencyKey: key }) });
      return await response.json() as Record<string, any>;
    };
    const password = await call('auth.password.set', { password: 'm3-chat-test-strong' }, 'm3-password-key');
    assert.equal(password.ok, true, JSON.stringify(password));
    const loginResponse = await fetch(`${base}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(base).origin }, body: JSON.stringify({ id: crypto.randomUUID(), protocol: 2, method: 'auth.login', params: { password: 'm3-chat-test-strong' }, idempotencyKey: 'm3-login-key' }) });
    const login = await loginResponse.json() as Record<string, any>;
    const cookie = (loginResponse.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const csrf = String(login.result.csrfToken);
    const authCall = async (method: string, params: Record<string, unknown> = {}, key: string = crypto.randomUUID()) => {
      const response = await fetch(`${base}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: new URL(base).origin, 'x-agker-csrf': csrf }, body: JSON.stringify({ id: crypto.randomUUID(), protocol: 2, method, params, idempotencyKey: key }) });
      return await response.json() as Record<string, any>;
    };
    const ts = new Date().toISOString(), providerId = crypto.randomUUID();
    db.prepare("INSERT INTO model_providers(id,name,kind,base_url,enabled,created_at,updated_at) VALUES(?,?,'openai-chat','http://127.0.0.1:1/v1',1,?,?)").run(providerId, 'fake-route', ts, ts);
    db.prepare("INSERT INTO provider_secrets(provider_id,field,cipher,iv,tag,key_version,updated_at) VALUES(?,'apiKey',x'00',x'00',x'00',1,?)").run(providerId, ts);
    db.prepare("INSERT INTO agent_routes(agent_id,provider_id,model_id,source,revision,updated_at) VALUES('claude',?,'fake-model','manual',7,?)").run(providerId, ts);
    db.prepare("UPDATE agents SET cli_path='fake-cli',ready_state='installed' WHERE id='claude'").run();
    const created = await authCall('chat.create', { agent: 'claude', title: 'M3 integration' }, 'm3-create-chat');
    assert.equal(created.ok, true, JSON.stringify(created));
    const id = String(created.result.id);
    const socket = new WebSocket(`${base.replace('http://', 'ws://')}/ws`, { headers: { cookie }, origin: new URL(base).origin });
    const frames: Array<Record<string, any>> = [];
    socket.on('message', (raw) => frames.push(JSON.parse(String(raw)) as Record<string, any>));
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    socket.send(JSON.stringify({ type: 'hello', protocol: 2, since: 0, topics: [`conversation:${id}`] }));
    const send = await authCall('chat.send', { id, text: 'first message' }, 'm3-send-one');
    assert.equal(send.ok, true, JSON.stringify(send));
    await entered;
    const queued = await authCall('chat.queue', { id, text: 'queued message' }, 'm3-queue-one');
    assert.equal(queued.result.state, 'queued');
    const stopping = await authCall('chat.stop', { id }, 'm3-stop-one');
    assert.equal(stopping.result.state, 'stopRequested');
    for (let i = 0; i < 100 && !frames.some((frame) => frame.name === 'chat.run.state' && frame.payload?.state === 'stopped'); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(frames.some((frame) => frame.name === 'chat.item.delta' && frame.payload.delta === '部分:first message'));
    assert.ok(frames.some((frame) => frame.name === 'chat.run.state' && frame.payload?.state === 'stopRequested'));
    assert.ok(frames.some((frame) => frame.name === 'chat.run.state' && frame.payload?.state === 'stopped'));
    assert.ok(frames.some((frame) => frame.name === 'chat.item.appended' && frame.payload?.item?.kind === 'tool'));
    const subscribed = await authCall('chat.subscribe', { id, since: 0 });
    assert.equal(subscribed.ok, true);
    assert.ok(subscribed.result.events.some((event: Record<string, any>) => event.name === 'chat.item.delta'));
    const snapshot = await authCall('chat.get', { id });
    assert.equal(snapshot.result.items.find((item: Record<string, any>) => item.kind === 'user').body.text, 'first message');
    assert.equal(snapshot.result.queue[0].state, 'queued');
    socket.close();
    db.prepare('DELETE FROM events').run();
    const resyncSocket = new WebSocket(`${base.replace('http://', 'ws://')}/ws`, { headers: { cookie }, origin: new URL(base).origin });
    const resyncFrame = await new Promise<Record<string, any>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待 WS resync 帧超时')), 10_000);
      resyncSocket.on('message', (raw) => { const frame = JSON.parse(String(raw)) as Record<string, any>; if (frame.type === 'resync-required') { clearTimeout(timer); resolve(frame); } });
      resyncSocket.once('error', reject);
      resyncSocket.once('open', () => resyncSocket.send(JSON.stringify({ type: 'hello', protocol: 2, since: 0, topics: [`conversation:${id}`] })));
    });
    assert.equal(resyncFrame.reason, 'window-exceeded');
    assert.equal(resyncFrame.snapshot, 'chat.get');
    resyncSocket.close();
    const runId = String(send.result.runId);
    db.prepare("UPDATE chat_runs SET state='running',ended_at=NULL WHERE id=?").run(runId);
    const restarted = await restart();
    const recovery = await fetch(`${restarted.base}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: crypto.randomUUID(), protocol: 2, method: 'system.hello', params: {} }) });
    assert.equal(recovery.status, 200);
    assert.equal(restarted.db.prepare('SELECT state FROM chat_runs WHERE id=?').get(runId)?.state, 'failed');
    assert.equal(restarted.db.prepare('SELECT state FROM chat_queue WHERE id=?').get(queued.result.queueId)?.state, 'held');
    assert.equal(restarted.db.prepare("SELECT COUNT(*) AS n FROM chat_items WHERE conversation_id=?").get(id)?.n, 3);
    release();
  });
});

test('GET /api/meta：首页标记与版本', async () => {
  await withServer({ publicDir: 'none' }, async ({ base }) => {
    const body = (await (await fetch(`${base}/api/meta`)).json()) as Record<string, unknown>;
    assert.equal(body['name'], 'agker');
    assert.equal(body['protocol'], 2);
    assert.equal(body['firstRun'], true, 'app_meta 没有 first_run_completed 时应引导首启');
    assert.equal(body['packaged'], false);
  });
});

test('未配置 AGKER_PUBLIC：返回内置占位页而不是空白 404', async () => {
  await withServer({ publicDir: 'none' }, async ({ base }) => {
    const response = await fetch(`${base}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/html/);
    const html = await response.text();
    assert.match(html, /Agker v3 基座运行中/);
    assert.match(html, /\/health/, '占位页要告诉用户下一步看哪里');
  });
});

test('AGKER_PUBLIC：静态资源与缓存策略', async () => {
  await withServer({ publicDir: 'files' }, async ({ base }) => {
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /Agker UI/);

    const indexExplicit = await fetch(`${base}/index.html`);
    assert.equal(indexExplicit.status, 200, '带前导斜杠的普通路径不能被误判为越界');

    const asset = await fetch(`${base}/assets/app-abc123.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') ?? '', /text\/javascript/);
    assert.match(asset.headers.get('cache-control') ?? '', /immutable/, '带内容哈希的资产才可长缓存');
    assert.equal(index.headers.get('cache-control'), 'no-cache');
    assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');

    const head = await fetch(`${base}/assets/app-abc123.js`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    const missing = await fetch(`${base}/assets/missing.js`);
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get('content-type') ?? '', /application\/json/);
  });
});

test('静态托管：编码后的目录穿越被拒绝（400 JSON），不落到 404', async () => {
  await withServer({ publicDir: 'files' }, async ({ base }) => {
    // %2f 编码的分隔符不会被 URL 解析器归一化，解码后才出现 `..`：
    // 这正是「先解码再校验」与「先拼接后解码」两种实现的差别所在。
    const traversal = await fetch(`${base}/assets%2f..%2f..%2fagker.db`);
    assert.equal(traversal.status, 400);
    const body = (await traversal.json()) as Record<string, any>;
    assert.equal(body['error'].code, 'AGKER_PATH_ESCAPE');
    assert.ok(String(body['error'].hint).length > 0);

    // 明文 %2e%2e 会被 URL 标准在进入服务端前归一化成 /agker.db，因此结果是 404，
    // 关键是不能把数据库文件内容吐出来。
    const normalized = await fetch(`${base}/%2e%2e/agker.db`);
    assert.equal(normalized.status, 404);
    assert.doesNotMatch(await normalized.text(), /SQLite format 3/);
  });
});

test('未知路径与非法方法返回明确错误', async () => {
  await withServer({ publicDir: 'none' }, async ({ base }) => {
    const notFound = await fetch(`${base}/nope`);
    assert.equal(notFound.status, 404);
    const body = (await notFound.json()) as Record<string, any>;
    assert.equal(body['error'].code, 'AGKER_HTTP_NOT_FOUND');
    assert.ok(String(body['error'].hint).length > 0, '错误必须给下一步动作');

    const put = await fetch(`${base}/`, { method: 'PUT', body: 'x' });
    assert.equal(put.status, 405);
  });
});

test('兼容环境访问 token：/health 开放，其余静态资源与 API 按 token 守卫', async () => {
  await withServer({ publicDir: 'none', accessToken: 'top-secret' }, async ({ base }) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);

    const denied = await fetch(`${base}/api/meta`);
    assert.equal(denied.status, 401);
    const body = (await denied.json()) as Record<string, any>;
    assert.equal(body['error'].code, 'AGKER_AUTH_REQUIRED');

    const allowed = await fetch(`${base}/api/meta`, { headers: { 'x-agker-token': 'top-secret' } });
    assert.equal(allowed.status, 200);
  });
});

test('WS /ws：握手推送 server.ready，ping → pong，未知帧可见地报错', async () => {
  await withServer({ publicDir: 'none' }, async ({ base }) => {
    const socket = new WebSocket(`${base.replace('http://', 'ws://')}/ws`);
    // 监听器必须在 open 之前挂上：server.ready 在连接建立后立即发出，晚挂会漏帧。
    const frames: Array<Record<string, any>> = [];
    const waiters: Array<{
      predicate: (frame: Record<string, any>) => boolean;
      resolve: (frame: Record<string, any>) => void;
      timer: NodeJS.Timeout;
    }> = [];
    socket.on('message', (raw: unknown) => {
      const frame = JSON.parse(String(raw)) as Record<string, any>;
      frames.push(frame);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(frame)) {
          clearTimeout(waiter.timer);
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(frame);
        }
      }
    });
    const waitFor = (predicate: (frame: Record<string, any>) => boolean): Promise<Record<string, any>> => {
      const seen = frames.find(predicate);
      if (seen !== undefined) {
        return Promise.resolve(seen);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待 WS 帧超时（10s）')), 10_000);
        waiters.push({ predicate, resolve, timer });
      });
    };

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS 握手超时（10s）')), 10_000);
        socket.once('open', () => {
          clearTimeout(timer);
          resolve();
        });
        socket.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });

      const ready = await waitFor((frame) => frame['type'] === 'server.ready');
      assert.equal(ready['payload'].protocol, 2);
      assert.equal(ready['payload'].version, AGKER_VERSION);

      socket.send(JSON.stringify({ type: 'ping' }));
      const pong = await waitFor((frame) => frame['type'] === 'pong');
      assert.ok(typeof pong['payload'].at === 'string');

      socket.send(JSON.stringify({ type: 'echo', payload: { marker: 'must-not-echo' } }));
      const error = await waitFor((frame) => frame['type'] === 'error');
      assert.equal(error['payload'].code, 'WS_UNKNOWN_FRAME', '未知帧不能被静默忽略');
    } finally {
      socket.terminate();
    }
  });
});

test('WS /ws：拒绝未认证连接与非同源握手', async () => {
  await withServer({ publicDir: 'none' }, async ({ base }) => {
    const password = 'ws-test-password-2026';
    const origin = new URL(base).origin;
    const call = async (method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
      const response = await fetch(`${base}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', host: new URL(base).host, ...headers }, body: JSON.stringify({ id: crypto.randomUUID(), protocol: 2, method, params, idempotencyKey: crypto.randomUUID() }) });
      return { response, body: await response.json() as Record<string, any> };
    };
    const configured = await call('auth.password.set', { password }, { origin });
    assert.equal(configured.body.ok, true, JSON.stringify(configured.body));
    const unauthenticated = new WebSocket(`${base.replace('http://', 'ws://')}/ws`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('未认证 WS 连接未被拒绝')), 10_000);
      unauthenticated.once('open', () => { clearTimeout(timer); reject(new Error('未认证 WS 连接不应成功')); });
      unauthenticated.once('error', () => { clearTimeout(timer); resolve(); });
    });
    unauthenticated.terminate();
    const badOriginLogin = await call('auth.login', { password }, { origin: 'https://evil.invalid' });
    assert.equal(badOriginLogin.body.error.code, 'AGKER_CSRF_REJECTED');
    const socket = new WebSocket(`${base.replace('http://', 'ws://')}/ws`, { origin: 'https://evil.invalid' });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('预期连接被拒绝，但 10s 内既没连上也没报错')), 10_000);
        socket.once('open', () => {
          clearTimeout(timer);
          reject(new Error('未带 token 的 WS 连接本应被拒绝'));
        });
        socket.once('error', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    } finally {
      socket.terminate();
    }
  });
});

test('关闭后不再接受连接', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agker-http-close-')));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const config: ServerConfig = {
    version: AGKER_VERSION,
    host: '127.0.0.1',
    port: 0,
    home: dir,
    homeSource: 'env',
    dataDir,
    logDir: join(dir, 'logs'),
    dbFile: join(dataDir, 'agker.db'),
    publicDir: null,
    packaged: false,
    nodePath: process.execPath,
    npmPath: '',
    npmRegistry: '',
  };
  const db = openDatabase({ file: config.dbFile });
  migrate(db);
  const server = await startServer({ config, logger: createLogger({ logDir: null, sink: () => {} }), db });
  const base = server.url;
  await server.close();
  db.close();
  try {
    await assert.rejects(async () => fetch(`${base}/health`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

import { openDatabase } from './db/database.js';
import { migrate } from './db/migrations.js';
import { createRpcService } from './rpc.js';
import { loadProviderKey } from './secrets/provider-key.js';

interface RpcFixture {
  call(method: string, params?: Record<string, unknown>): Promise<Record<string, any>>;
  callWithKey(method: string, params: Record<string, unknown>, idempotencyKey: string): Promise<Record<string, any>>;
  db: ReturnType<typeof openDatabase>;
  dir: string;
  secret: string;
  tarball(version: string): string;
}

async function fixture(
  run: (ctx: RpcFixture & { server: Server }) => Promise<void>,
  options: { npmTimeoutMs?: number } = {},
): Promise<void> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agker-rpc-agents-')));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const db = openDatabase({ file: join(dataDir, 'agker.db') });
  migrate(db);
  db.prepare("UPDATE agents SET npm_package='agker-fixture-cli' WHERE id='codex'").run();
  const key = Buffer.alloc(32, 29).toString('hex');
  const previous = process.env.AGKER_SECRET_KEY;
  process.env.AGKER_SECRET_KEY = key;
  loadProviderKey(dataDir);
  const service = createRpcService({
    db,
    host: '127.0.0.1',
    dataDir,
    home: dir,
    nodePath: process.execPath,
    ...(options.npmTimeoutMs === undefined ? {} : { npmTimeoutMs: options.npmTimeoutMs }),
    startedAt: new Date().toISOString(),
    version: 'test',
  });
  const server = createServer(async (req, res) => {
    if (req.url !== '/api/rpc') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    await service.handle(req, res, JSON.parse(Buffer.concat(chunks).toString()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('server listen failed');
  }
  const base = `http://127.0.0.1:${address.port}`;
  const secret = `never-echo-${crypto.randomUUID()}`;
  let cookie = '';
  let csrf = '';
  const send = async (method: string, params: Record<string, unknown>, idempotencyKey: string): Promise<Record<string, any>> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (cookie !== '') {
      headers['cookie'] = cookie;
      headers['origin'] = base;
      headers['x-agker-csrf'] = csrf;
    }
    const response = await fetch(`${base}/api/rpc`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: crypto.randomUUID(), protocol: 2, method, params, idempotencyKey }),
    });
    const body = (await response.json()) as Record<string, any>;
    if (method === 'auth.login' && response.headers.get('set-cookie') !== null) {
      cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    }
    if (method === 'auth.login') {
      csrf = String(body.result?.csrfToken ?? '');
    }
    return body;
  };
  const call = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, any>> => send(method, params, crypto.randomUUID());
  await call('auth.password.set', { password: 'long-rpc-agents-02' });
  await call('auth.login', { password: 'long-rpc-agents-02' });

  const tarball = (version: string): string => {
    const manifest = JSON.stringify({ name: 'agker-fixture-cli', version, bin: { 'agker-fixture-cli': 'cli.js' } });
    const cli = "#!/usr/bin/env node\nconst pkg=require('./package.json');\nconsole.log(pkg.version);\n";
    const target = join(dir, `fixture-${version}-${Math.random().toString(16).slice(2, 8)}.tgz`);
    writeFileSync(target, pack({ 'package/package.json': manifest, 'package/cli.js': cli }));
    return target;
  };

  try {
    await run({ call, callWithKey: send, db, dir, secret, tarball, server });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) {
      delete process.env.AGKER_SECRET_KEY;
    } else {
      process.env.AGKER_SECRET_KEY = previous;
    }
  }
}

function pack(files: Record<string, string>): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (const byte of header) {
      sum += byte;
    }
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    chunks.push(header, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

async function waitJob(call: RpcFixture['call'], jobId: string, timeoutMs = 90_000): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await call('agents.job', { jobId });
    if (!response['ok']) {
      throw new Error(JSON.stringify(response));
    }
    const job = response['result'] as Record<string, any>;
    if (job['state'] === 'succeeded' || job['state'] === 'failed') {
      return job;
    }
    if (Date.now() > deadline) {
      throw new Error(`job ${jobId} 超时未结束：${String(job['state'])}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('RPC agents.*：检测/安装/更新/卸载、默认模板与路由状态可读，且密钥不回显', async () => {
  await fixture(async ({ call, callWithKey, db, dir, secret, tarball }) => {
    const listed = await call('agents.list');
    assert.equal(listed['ok'], true, JSON.stringify(listed));
    const agents = listed['result'] as Array<Record<string, any>>;
    assert.deepEqual(agents.map((item) => item['id']), ['claude', 'codex', 'opencode']);
    for (const agent of agents) {
      assert.equal(agent['installState'], 'missing');
      assert.equal(agent['readyState'], 'missing');
      assert.equal(agent['version'], null);
      assert.equal(agent['cliPath'], null);
      assert.equal(agent['defaultTemplateId'], null);
      assert.deepEqual(agent['templates'], []);
      assert.equal(agent['route'], null);
      assert.equal(agent['activeJob'], null);
      assert.equal(String(agent['installPrefix']).startsWith(join(dir, 'agents')), true);
    }

    // 检测是写方法：需要 idempotencyKey；重复同键返回原结果且不重复审计。
    const detected = await callWithKey('agents.detect', { agent: 'codex' }, 'detect-codex-0001');
    assert.equal(detected['ok'], true, JSON.stringify(detected));
    assert.equal(detected['result'].installState, 'missing');
    assert.equal(detected['result'].readyState, 'missing');
    const repeated = await callWithKey('agents.detect', { agent: 'codex' }, 'detect-codex-0001');
    assert.deepEqual(repeated['result'], detected['result']);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='agents.detect'").get()?.['n']), 1);

    // 安装：本地 tarball（在 AGKER_HOME 内），异步 job 可观察。
    const install = await call('agents.install', { agent: 'codex', source: tarball('1.0.0') });
    assert.equal(install['ok'], true, JSON.stringify(install));
    assert.equal(install['result'].state, 'queued');
    const installJob = await waitJob(call, String(install['result'].jobId));
    assert.equal(installJob['state'], 'succeeded', JSON.stringify(installJob['error']));
    assert.equal(installJob['progress'].phase, 'complete');
    assert.equal(installJob['progress'].version, '1.0.0');
    assert.ok(String(installJob['outputTail']).length > 0);

    // 设置界面能读到真实状态：CLI 版本/就绪、默认模板、provider/route。
    const provider = await call('providers.create', { name: 'Local', kind: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: secret });
    assert.equal(provider['ok'], true, JSON.stringify(provider));
    const route = await call('routes.set', { agent: 'codex', providerId: provider['result'].id, modelId: 'local-model', expectedRevision: 0 });
    assert.equal(route['ok'], true, JSON.stringify(route));
    const tpl = await call('templates.create', { name: '实现 B', role: 'implementer', systemPrompt: '按工单实现', capability: 'develop', toolGroups: [] });
    assert.equal(tpl['ok'], true, JSON.stringify(tpl));
    const templateId = String(tpl['result'].id);
    // 先把内置模板设为默认，再切换成自定义模板：唯一默认约束不能被破坏。
    assert.equal((await call('agents.setDefaultTemplate', { agent: 'codex', templateId: 'builtin-implementer' })).ok, true);
    const switched = await call('agents.setDefaultTemplate', { agent: 'codex', templateId });
    assert.equal(switched['ok'], true, JSON.stringify(switched));
    assert.equal(switched['result'].defaultTemplateId, templateId);
    const defaults = db.prepare('SELECT template_id AS id FROM agent_template_bindings WHERE agent_id=? AND is_default=1').all('codex') as Array<{ id: string }>;
    assert.deepEqual(defaults.map((row) => row.id), [templateId]);
    const afterSwitch = (await call('agents.list')).result.find((item: Record<string, any>) => item.id === 'codex') as Record<string, any>;
    assert.equal(afterSwitch.installState, 'installed');
    assert.equal(afterSwitch.readyState, 'unauthenticated');
    assert.equal(afterSwitch.version, '1.0.0');
    assert.equal(afterSwitch.defaultTemplateId, templateId);
    assert.deepEqual(afterSwitch.route, { providerId: provider['result'].id, providerName: 'Local', modelId: 'local-model', revision: 1 });
    assert.equal(afterSwitch.templates.some((item: Record<string, any>) => item.id === templateId && item.isDefault === true), true);
    assert.equal(afterSwitch.activeJob.state, 'succeeded');
    assert.equal((await call('agents.setDefaultTemplate', { agent: 'codex', templateId: 'no-such-template' })).error.code, 'AGKER_HTTP_NOT_FOUND');

    // 更新 → 2.0.0。
    const update = await call('agents.update', { agent: 'codex', source: tarball('2.0.0') });
    assert.equal(update['ok'], true, JSON.stringify(update));
    const updateJob = await waitJob(call, String(update['result'].jobId));
    assert.equal(updateJob['state'], 'succeeded', JSON.stringify(updateJob['error']));
    assert.equal(updateJob['progress'].version, '2.0.0');
    const afterUpdate = (await call('agents.list')).result.find((item: Record<string, any>) => item.id === 'codex') as Record<string, any>;
    assert.equal(afterUpdate.version, '2.0.0');

    // 卸载 → 回到 missing。
    const uninstall = await call('agents.uninstall', { agent: 'codex' });
    assert.equal(uninstall['ok'], true, JSON.stringify(uninstall));
    const uninstallJob = await waitJob(call, String(uninstall['result'].jobId));
    assert.equal(uninstallJob['state'], 'succeeded', JSON.stringify(uninstallJob['error']));
    const afterUninstall = (await call('agents.list')).result.find((item: Record<string, any>) => item.id === 'codex') as Record<string, any>;
    assert.equal(afterUninstall.installState, 'missing');
    assert.equal(afterUninstall.readyState, 'missing');
    assert.equal(afterUninstall.version, null);

    // 密钥永不回显：所有 RPC 出口、事件、审计、任务输出都不含密钥明文。
    const exports = [
      JSON.stringify(await call('agents.list')),
      JSON.stringify(await call('providers.list')),
      JSON.stringify(await call('routes.get')),
      JSON.stringify(await call('templates.list')),
      JSON.stringify(db.prepare('SELECT * FROM model_providers').all()),
      JSON.stringify(db.prepare('SELECT payload_json FROM events').all()),
      JSON.stringify(db.prepare('SELECT action,detail_json FROM audit_log').all()),
      JSON.stringify(db.prepare('SELECT output_tail,error_message FROM agent_jobs').all()),
    ].join('\n');
    assert.doesNotMatch(exports, new RegExp(secret));

    // 网络边界：非 loopback 安装来源被拒。
    const badSource = await call('agents.install', { agent: 'codex', source: 'http://example.com/x.tgz' });
    assert.equal(badSource.error.code, 'AGKER_HTTP_BAD_REQUEST');
  });
});

test('RPC agents.*：安装失败在 RPC 层可读且不假成功（保留失败状态与截断输出）', async () => {
  await fixture(async ({ call, db, dir }) => {
    const corrupt = join(dir, 'corrupt.tgz');
    writeFileSync(corrupt, Buffer.from('not-a-tarball'));
    const install = await call('agents.install', { agent: 'claude', source: corrupt });
    assert.equal(install['ok'], true, JSON.stringify(install));
    const job = await waitJob(call, String(install['result'].jobId));
    assert.equal(job['state'], 'failed');
    assert.equal(job['error'].code, 'AGKER_NPM_INSTALL_FAILED');
    assert.ok(String(job['outputTail']).length > 0);
    assert.ok(Buffer.byteLength(String(job['outputTail']), 'utf8') <= 16 * 1024);
    const row = (await call('agents.list')).result.find((item: Record<string, any>) => item.id === 'claude') as Record<string, any>;
    assert.equal(row.installState, 'failed');
    assert.equal(row.readyState, 'unknown');
    assert.notEqual(row.lastError, null);
    assert.equal(row.activeJob.state, 'failed');
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='agents.install'").get()?.['n']), 1);
  });
});

test('providers.test 严格命名为模型目录探测，不声称推理已验证；外网仍失败关闭', async () => {
  await fixture(async ({ call, db, secret }) => {
    let hits = 0;
    const fake = createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'local-a' }] }));
    });
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
    const address = fake.address();
    if (address === null || typeof address === 'string') {
      throw new Error('fake provider failed');
    }
    try {
      const created = await call('providers.create', { name: 'Probe', kind: 'openai-chat', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: secret });
      const id = String(created['result'].id);
      const started = await call('providers.test', { id });
      assert.equal(started['ok'], true, JSON.stringify(started));
      let outcome: Record<string, any> | undefined;
      for (let i = 0; i < 200; i += 1) {
        outcome = await call('providers.job', { jobId: started['result'].jobId });
        if (['succeeded', 'failed'].includes(outcome['result'].state)) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(outcome?.['result'].state, 'succeeded', JSON.stringify(outcome));
      const probe = outcome?.['result'].result as Record<string, any>;
      assert.equal(probe['probe'], 'models-catalog');
      assert.equal(probe['reachable'], true);
      assert.equal(probe['inferenceVerified'], false);
      assert.equal(typeof probe['latencyMs'], 'number');
      assert.equal('ok' in probe, false, '不能再返回含义模糊的 ok:true');
      assert.equal(hits, 1);

      const listed = (await call('providers.list')).result[0] as Record<string, any>;
      assert.equal(listed.lastTestScope, 'models-catalog');
      assert.equal(listed.inferenceVerified, false);
      assert.equal(listed.lastTestOk, true);

      // 事件载荷同样必须带探测语义与 inferenceVerified=false。
      const rows = db.prepare("SELECT payload_json FROM events WHERE name='providers.test' ORDER BY seq").all() as Array<{ payload_json: string }>;
      assert.ok(rows.length >= 2, 'providers.test 应写入 queued 与 succeeded 事件');
      const succeededPayload = rows.map((row) => JSON.parse(row.payload_json) as Record<string, unknown>).find((payload) => payload['state'] === 'succeeded');
      assert.ok(succeededPayload !== undefined, '缺少 providers.test succeeded 事件');
      assert.equal(succeededPayload['probe'], 'models-catalog');
      assert.equal(succeededPayload['inferenceVerified'], false);
      assert.equal('ok' in succeededPayload, false);
    } finally {
      await new Promise<void>((resolve) => fake.close(() => resolve()));
    }
    // 外网地址：仍然失败关闭，不发起真实请求。
    const external = await call('providers.create', { name: 'External', kind: 'anthropic', baseUrl: 'https://example.invalid/v1', apiKey: secret });
    const extJob = await call('providers.test', { id: external['result'].id });
    let ext: Record<string, any> | undefined;
    for (let i = 0; i < 200; i += 1) {
      ext = await call('providers.job', { jobId: extJob['result'].jobId });
      if (['succeeded', 'failed'].includes(ext['result'].state)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(ext?.['result'].state, 'failed');
    assert.equal(ext?.['result'].error.code, 'AGKER_PROVIDER_UNAVAILABLE');
    assert.match(String(ext?.['result'].error.message), /模型目录探测|loopback|连通/);
  });
});

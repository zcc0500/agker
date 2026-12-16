import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

import { AgkerError } from '../../shared/errors.js';
import { openDatabase, type AgkerDatabase } from '../db/database.js';
import { migrate } from '../db/migrations.js';
import {
  createAgentManager,
  redactSecrets,
  resolveNpmCli,
  resolveSpec,
  safeTail,
  type AgentManager,
  type AgentJobView,
} from './manager.js';

interface Fixture {
  dir: string;
  home: string;
  db: AgkerDatabase;
  manager: AgentManager;
  events: Array<{ name: string; id: string; payload: unknown }>;
  tarball(version: string, options?: { bin?: boolean; brokenCli?: boolean; extra?: Record<string, string> }): string;
  makeManager(overrides?: { npmTimeoutMs?: number; npmPath?: string; nodePath?: string }): AgentManager;
  close(): void;
}

function openFixture(overrides: { npmTimeoutMs?: number } = {}): Fixture {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agker-agent-')));
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const db = openDatabase({ file: join(dir, 'agker.db') });
  migrate(db);
  // 测试用夹具包名：安装来源是本地 tarball，卸载按 npm_package 里的名字走。
  db.prepare("UPDATE agents SET npm_package='agker-fixture-cli' WHERE id='codex'").run();
  const events: Array<{ name: string; id: string; payload: unknown }> = [];
  const makeManager = (opts: { npmTimeoutMs?: number; npmPath?: string; nodePath?: string } = {}): AgentManager =>
    createAgentManager({
      db,
      home,
      nodePath: opts.nodePath ?? process.execPath,
      ...(opts.npmPath === undefined ? {} : { npmPath: opts.npmPath }),
      ...((opts.npmTimeoutMs ?? overrides.npmTimeoutMs) === undefined ? {} : { npmTimeoutMs: opts.npmTimeoutMs ?? overrides.npmTimeoutMs }),
      emit: (name, _kind, id, payload) => events.push({ name, id, payload }),
    });
  const manager = makeManager();
  return {
    dir,
    home,
    db,
    manager,
    events,
    makeManager,
    tarball: (version, options = {}) => {
      const manifest: Record<string, unknown> = { name: 'agker-fixture-cli', version };
      if (options.bin !== false) {
        manifest['bin'] = { 'agker-fixture-cli': 'cli.js' };
      }
      const cli = options.brokenCli
        ? "#!/usr/bin/env node\nprocess.exit(3);\n"
        : "#!/usr/bin/env node\nconst pkg=require('./package.json');\nif(process.argv.includes('--version')){console.log(pkg.version);process.exit(0);}\nconsole.log('fixture ok');\n";
      const files: Record<string, string> = {
        'package/package.json': JSON.stringify(manifest),
        'package/cli.js': cli,
        ...(options.extra ?? {}),
      };
      const target = join(home, `fixture-${version}-${Math.random().toString(16).slice(2, 8)}.tgz`);
      writeFileSync(target, makeTarball(files));
      return target;
    },
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 最小 ustar 打包器：测试不需要 npm pack，避免依赖 npm 版本行为。 */
function makeTarball(files: Record<string, string>): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    chunks.push(tarHeader(name, data.length), data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write(`0000644\0`, 100, 8, 'ascii');
  header.write(`0000000\0`, 108, 8, 'ascii');
  header.write(`0000000\0`, 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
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
  return header;
}

async function waitJob(manager: AgentManager, jobId: string, timeoutMs = 90_000): Promise<AgentJobView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = manager.job(jobId);
    if (job.state === 'succeeded' || job.state === 'failed') {
      return job;
    }
    if (Date.now() > deadline) {
      throw new Error(`job ${jobId} 超时未结束，当前 ${job.state}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function agentRowOf(manager: AgentManager, id: string): Record<string, unknown> {
  const row = manager.list().find((item) => (item as Record<string, unknown>)['id'] === id);
  assert.ok(row !== undefined, `agent ${id} 不在列表里`);
  return row as Record<string, unknown>;
}

function expectAgkerError(fn: () => unknown, code: string): AgkerError {
  try {
    fn();
  } catch (error: unknown) {
    assert.ok(error instanceof AgkerError, `期望 AgkerError，实际 ${String(error)}`);
    assert.equal(error.code, code, `${error.code}: ${error.message}`);
    return error;
  }
  throw new Error(`期望抛出 ${code}，但没有抛错`);
}

test('Agent CLI 检测：未安装/已安装/探测失败三种状态都如实上报', async () => {
  const fx = openFixture();
  try {
    const missing = fx.manager.detect('codex');
    assert.equal(missing.installState, 'missing');
    assert.equal(missing.readyState, 'missing');
    assert.equal(missing.version, null);
    assert.equal(missing.lastError, null);
    assert.equal(missing.installPrefix, join(fx.home, 'agents', 'codex'));

    // 手造一个「包装好了但 CLI 坏掉」的前缀：必须报 unknown，不能冒充 ready。
    const pkgDir = join(fx.home, 'agents', 'codex', 'lib', 'node_modules', 'agker-fixture-cli');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'agker-fixture-cli', version: '9.9.9', bin: { 'agker-fixture-cli': 'cli.js' } }));
    writeFileSync(join(pkgDir, 'cli.js'), 'process.exit(2);\n');
    const shimDir = join(fx.home, 'agents', 'codex', 'bin');
    mkdirSync(shimDir, { recursive: true });
    const shim = join(shimDir, 'agker-fixture-cli');
    writeFileSync(shim, '#!/bin/sh\nexit 2\n', { mode: 0o755 });
    const broken = fx.manager.detect('codex');
    assert.equal(broken.installState, 'installed');
    assert.equal(broken.readyState, 'unknown');
    assert.equal(broken.version, null);
    assert.match(broken.lastError ?? '', /版本探测失败/);
    assert.equal(agentRowOf(fx.manager, 'codex')['readyState'], 'unknown');
  } finally {
    fx.close();
  }
});

test('Agent 真实 npm 生命周期：tarball 安装 → 检测 → 更新 → 卸载（内置 node/npm，私有 prefix）', async () => {
  const fx = openFixture();
  try {
    const v1 = fx.tarball('1.0.0');
    const started = fx.manager.start('codex', 'install', { source: v1 });
    assert.equal(started.state, 'queued');
    const installed = await waitJob(fx.manager, started.jobId);
    assert.equal(installed.state, 'succeeded', `${installed.error?.message ?? ''}\n${installed.outputTail}`);
    assert.equal(installed.error, null);
    assert.equal(installed.progress['phase'], 'complete');
    assert.equal(installed.progress['version'], '1.0.0');
    assert.match(installed.outputTail, /added 1 package|agker-fixture-cli/);

    const row = agentRowOf(fx.manager, 'codex');
    assert.equal(row['installState'], 'installed');
    assert.equal(row['readyState'], 'unauthenticated');
    assert.equal(row['version'], '1.0.0');
    assert.equal(row['installPrefix'], join(fx.home, 'agents', 'codex'));
    assert.equal(String(row['cliPath']).startsWith(join(fx.home, 'agents', 'codex')), true);
    const moduleRoot = process.platform === 'win32' ? join('node_modules') : join('lib', 'node_modules');
    assert.equal(existsSync(join(fx.home, 'agents', 'codex', moduleRoot, 'agker-fixture-cli', 'package.json')), true);
    // 配置注入证据：私有 npmrc 与缓存都在 AGKER_HOME 内，且 prefix 指向 Agent 专属目录。
    const npmrc = readFileSync(join(fx.home, 'npm', 'codex', 'npmrc'), 'utf8');
    assert.match(npmrc, new RegExp(`prefix=${join(fx.home, 'agents', 'codex').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.equal(existsSync(join(fx.home, 'npm-cache', 'codex')), true);

    const detected = fx.manager.detect('codex');
    assert.equal(detected.installState, 'installed');
    assert.equal(detected.version, '1.0.0');

    const v2 = fx.tarball('2.0.0');
    const updateJob = await waitJob(fx.manager, fx.manager.start('codex', 'update', { source: v2 }).jobId);
    assert.equal(updateJob.state, 'succeeded', `${updateJob.error?.message ?? ''}\n${updateJob.outputTail}`);
    assert.equal(updateJob.progress['version'], '2.0.0');
    assert.equal(fx.manager.detect('codex').version, '2.0.0');

    // 卸载不带 source：按 agents.npm_package 的名字卸载；确认包与 shim 真的消失才算成功。
    const uninstallJob = await waitJob(fx.manager, fx.manager.start('codex', 'uninstall').jobId);
    assert.equal(uninstallJob.state, 'succeeded', `${uninstallJob.error?.message ?? ''}\n${uninstallJob.outputTail}`);
    const after = agentRowOf(fx.manager, 'codex');
    assert.equal(after['installState'], 'missing');
    assert.equal(after['readyState'], 'missing');
    assert.equal(after['version'], null);
    assert.equal(existsSync(join(fx.home, 'agents', 'codex', moduleRoot, 'agker-fixture-cli')), false);
    assert.equal(existsSync(join(fx.home, 'npm', 'codex')), false);
    // 事件确实广播了（queued → running → running/verifying → changed）。
    assert.ok(fx.events.some((event) => event.name === 'agents.install' && (event.payload as Record<string, unknown>)['state'] === 'queued'));
    assert.ok(fx.events.some((event) => event.name === 'agents.changed' && (event.payload as Record<string, unknown>)['state'] === 'succeeded'));
  } finally {
    fx.close();
  }
});

test('Agent npm 失败注入：缺 bin、坏 tarball、超时都保留失败状态与截断输出', async () => {
  const fx = openFixture();
  try {
    // 1) 包没有 bin：npm 成功但 CLI 不可执行 → 不能报成功。
    const noBin = fx.tarball('1.0.0', { bin: false });
    const noBinJob = await waitJob(fx.manager, fx.manager.start('codex', 'install', { source: noBin }).jobId);
    assert.equal(noBinJob.state, 'failed');
    assert.equal(noBinJob.error?.code, 'AGKER_NPM_INSTALL_FAILED');
    assert.match(noBinJob.error?.message ?? '', /CLI|shim/);
    const afterNoBin = agentRowOf(fx.manager, 'codex');
    assert.equal(afterNoBin['installState'], 'failed');
    assert.equal(afterNoBin['readyState'], 'unknown');
    assert.notEqual(afterNoBin['lastError'], null);

    // 2) 坏 tarball：npm 非零退出，输出尾部保留 npm 原始报错。
    const corrupt = join(fx.home, 'corrupt.tgz');
    writeFileSync(corrupt, Buffer.from('not a tarball at all'));
    const corruptJob = await waitJob(fx.manager, fx.manager.start('codex', 'install', { source: corrupt }).jobId);
    assert.equal(corruptJob.state, 'failed');
    assert.match(corruptJob.error?.message ?? '', /npm install 失败（退出码/);
    assert.ok(corruptJob.outputTail.length > 0, '失败时输出尾部不能为空');
    assert.ok(Buffer.byteLength(corruptJob.outputTail, 'utf8') <= 16 * 1024);
    assert.equal(agentRowOf(fx.manager, 'codex')['installState'], 'failed');

    // 3) 超时：1ms 预算必然触发终止，任务失败且 agent 保持失败状态。
    const slowManager = fx.makeManager({ npmTimeoutMs: 1 });
    const timeoutJob = await waitJob(slowManager, slowManager.start('claude', 'install', { source: fx.tarball('1.0.0') }).jobId);
    assert.equal(timeoutJob.state, 'failed');
    assert.match(timeoutJob.error?.message ?? '', /超时/);
    assert.equal(agentRowOf(slowManager, 'claude')['installState'], 'failed');

    // 4) CLI 存在但 --version 失败：安装任务失败，不报告成功。
    const brokenManager = fx.makeManager();
    const brokenJob = await waitJob(brokenManager, brokenManager.start('opencode', 'install', { source: fx.tarball('1.0.0', { brokenCli: true }) }).jobId);
    assert.equal(brokenJob.state, 'failed');
    assert.match(brokenJob.error?.message ?? '', /版本探测失败/);
  } finally {
    fx.close();
  }
});

test('Agent 安装边界：只接受包名/AGKER_HOME 内 tarball/loopback URL；不污染全局 prefix', async () => {
  const fx = openFixture();
  try {
    const outside = join(fx.dir, 'outside.tgz');
    writeFileSync(outside, 'x');
    expectAgkerError(() => fx.manager.start('codex', 'install', { source: outside }), 'AGKER_HTTP_BAD_REQUEST');
    expectAgkerError(() => fx.manager.start('codex', 'install', { source: 'http://example.com/pkg.tgz' }), 'AGKER_HTTP_BAD_REQUEST');
    expectAgkerError(() => fx.manager.start('codex', 'install', { source: 'https://registry.npmjs.org/pkg.tgz' }), 'AGKER_HTTP_BAD_REQUEST');
    expectAgkerError(() => fx.manager.start('codex', 'install', { source: '--prefix=/tmp/evil' }), 'AGKER_HTTP_BAD_REQUEST');
    expectAgkerError(() => fx.manager.start('codex', 'install', { source: 'git+ssh://git@example.com/x.git' }), 'AGKER_HTTP_BAD_REQUEST');
    expectAgkerError(() => fx.manager.start('codex', 'install', { registry: 'https://user:pass@registry.example.com' }), 'AGKER_CONFIG_INVALID');
    expectAgkerError(() => fx.manager.start('codex', 'install', { registry: 'ftp://registry.example.com' }), 'AGKER_CONFIG_INVALID');
    expectAgkerError(() => fx.manager.start('nope', 'install'), 'AGKER_HTTP_NOT_FOUND');
    // 非法来源被拒后不应留下 queued/running 任务，也不应改状态。
    assert.equal(Number(fx.db.prepare('SELECT COUNT(*) AS n FROM agent_jobs').get()?.['n'] ?? -1), 0);
    assert.equal(agentRowOf(fx.manager, 'codex')['installState'], 'missing');

    // loopback HTTP tarball：真实走 127.0.0.1，绝不访问公网。
    const tgz = readFileSync(fx.tarball('1.0.0'));
    let hits = 0;
    const server = createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(tgz);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('loopback server failed');
    }
    try {
      const job = await waitJob(fx.manager, fx.manager.start('codex', 'install', { source: `http://127.0.0.1:${address.port}/fixture.tgz` }).jobId);
      assert.equal(job.state, 'succeeded', `${job.error?.message ?? ''}\n${job.outputTail}`);
      assert.ok(hits >= 1, '应当真的向 loopback 服务取 tarball');
      assert.equal(fx.manager.detect('codex').version, '1.0.0');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // npm 解析必须来自配置注入的 node 目录；找不到就失败关闭，不回退到 PATH 上的系统 npm。
    const resolved = resolveNpmCli(process.execPath);
    assert.equal(existsSync(resolved), true);
    assert.match(resolved.replaceAll('\\', '/'), /npm-cli\.js$/);
    expectAgkerError(() => resolveNpmCli(process.execPath, join(fx.dir, 'missing-npm-cli.js')), 'AGKER_NPM_INSTALL_FAILED');
  } finally {
    fx.close();
  }
});

test('Agent 并发/持久化/重启恢复：单飞、job 落库、遗留任务标失败', async () => {
  const fx = openFixture();
  try {
    const v1 = fx.tarball('1.0.0');
    const first = fx.manager.start('codex', 'install', { source: v1 });
    // 并发防护：同一时刻只允许一个 npm 任务。
    expectAgkerError(() => fx.manager.start('claude', 'install', { source: v1 }), 'AGKER_STATE_CONFLICT');
    const job = await waitJob(fx.manager, first.jobId);
    assert.equal(job.state, 'succeeded');

    // 持久化：换一个 manager（等价于重启进程），任务与状态仍可读。
    const reopened = fx.makeManager();
    const persisted = reopened.job(first.jobId);
    assert.equal(persisted.state, 'succeeded');
    assert.equal(persisted.agent, 'codex');
    assert.equal(persisted.kind, 'install');
    assert.equal(persisted.progress['version'], '1.0.0');
    assert.equal(agentRowOf(reopened, 'codex')['installState'], 'installed');
    expectAgkerError(() => reopened.job('missing-job'), 'AGKER_HTTP_NOT_FOUND');

    // 重启恢复：库里遗留的 queued/running 任务没有活进程，reconcile 标失败并保留原因。
    const staleId = 'stale-job-1';
    fx.db.prepare("INSERT INTO agent_jobs(id,agent_id,kind,state,progress_json,created_at,updated_at) VALUES(?,?,?,'running','{}',?,?)").run(
      staleId,
      'claude',
      'install',
      new Date().toISOString(),
      new Date().toISOString(),
    );
    const restarted = fx.makeManager();
    assert.equal(restarted.reconcile(), 1);
    const reconciled = restarted.job(staleId);
    assert.equal(reconciled.state, 'failed');
    assert.match(reconciled.error?.message ?? '', /重启/);
    assert.equal(reconciled.progress['phase'], 'interrupted');
    const claude = agentRowOf(restarted, 'claude');
    assert.equal(claude['installState'], 'failed');
    assert.equal(claude['readyState'], 'unknown');
  } finally {
    fx.close();
  }
});

test('Agent 输出截断与脱敏：只留尾部、抹掉凭据样式内容', () => {
  const secret = 'super-secret-value-123456';
  const text = `Authorization: Bearer ${secret}\n//user:${secret}@registry.example.com/pkg\n_authToken=${secret}\nnpm_${'a'.repeat(36)}\n${'x'.repeat(40_000)}TAIL-MARKER`;
  const redacted = redactSecrets(text);
  assert.doesNotMatch(redacted, new RegExp(secret));
  assert.doesNotMatch(redacted, /npm_aaaa/);
  const tail = safeTail(text);
  assert.ok(Buffer.byteLength(tail, 'utf8') <= 16 * 1024);
  assert.match(tail, /TAIL-MARKER$/);
  assert.doesNotMatch(tail, new RegExp(secret));
  // 多字节字符被截断时不能产出替换字符（U+FFFD）。
  const multibyte = '中文内容'.repeat(6000);
  const clipped = safeTail(multibyte);
  assert.equal(clipped.includes('\uFFFD'), false);
  assert.ok(clipped.length > 0);
});

test('resolveSpec：包名/版本/本地 tarball 解析符合边界', () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agker-spec-')));
  try {
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const tgz = join(home, 'pkg.tgz');
    writeFileSync(tgz, makeTarball({ 'package/package.json': JSON.stringify({ name: '@scope/demo-cli', version: '1.2.3' }) }));
    assert.deepEqual(resolveSpec('install', '@scope/demo-cli@1.2.3', undefined, home), { arg: '@scope/demo-cli@1.2.3', name: '@scope/demo-cli', isLocalTarball: false });
    assert.deepEqual(resolveSpec('update', '@scope/demo-cli@1.2.3', undefined, home), { arg: '@scope/demo-cli', name: '@scope/demo-cli', isLocalTarball: false });
    assert.deepEqual(resolveSpec('uninstall', '@scope/demo-cli@1.2.3', undefined, home), { arg: '@scope/demo-cli', name: '@scope/demo-cli', isLocalTarball: false });
    assert.deepEqual(resolveSpec('install', 'other', tgz, home), { arg: tgz, name: '@scope/demo-cli', isLocalTarball: true });
    assert.throws(() => resolveSpec('install', 'other', join(dir, 'elsewhere.tgz'), home), AgkerError);
    assert.throws(() => resolveSpec('install', 'other', 'http://example.com/x.tgz', home), /loopback/);
    assert.equal(resolveSpec('install', 'other', 'http://127.0.0.1:9/x.tgz', home).arg, 'http://127.0.0.1:9/x.tgz');
    void dirname;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

#!/usr/bin/env node
/**
 * 端到端启动冒烟：用 build 产物在临时 AGKER_HOME 上真起一个服务，验证
 *   /health、/api/meta、内置占位页、优雅停止。
 *
 * 需要先执行 npm run build。退出码：0 通过 / 1 断言失败 / 2 环境失败。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(root, 'build', 'server', 'agker-server.cjs');
const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'agker-serve-')));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;

const env = {
  ...process.env,
  AGKER_HOME: home,
  AGKER_HOST: '127.0.0.1',
  AGKER_PORT: String(port),
  AGKER_LOG_LEVEL: 'info',
};

console.log(`[smoke-server] AGKER_HOME=${home} port=${port}`);
const child = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let stdout = '';
let stderr = '';
child.stdout.on('data', (chunk) => {
  stdout += String(chunk);
});
child.stderr.on('data', (chunk) => {
  stderr += String(chunk);
});
const exited = new Promise((resolveExit) => {
  child.on('exit', (code, signal) => resolveExit({ code, signal }));
});

let failure = null;
try {
  const health = await waitForHealth();
  assert(health['status'] === 'ok', `health.status=${String(health['status'])}`);
  assert(health['db'].journalMode === 'wal', `journal_mode=${String(health['db'].journalMode)}`);
  assert(health['db'].schema.current >= 1, `schema.current=${String(health['db'].schema.current)}`);
  const meta = await getJson('/api/meta');
  assert(meta['name'] === 'agker', `meta.name=${String(meta['name'])}`);
  assert(meta['firstRun'] === true, 'fresh home 应报告 firstRun=true');

  const page = await fetch(`${base}/`);
  assert(page.status === 200, `GET / 状态码 ${page.status}`);
  const html = await page.text();
  assert(html.includes('Agker v3 基座运行中'), 'GET / 应返回内置占位页');

  const missing = await fetch(`${base}/definitely-missing`);
  assert(missing.status === 404, `未知路径应 404，实际 ${missing.status}`);

  // 打包运行时启动脚本会把 stdout 重定向到同一个日志文件，因此日志只写文件一次；
  // 这里核对文件内容，顺便验证「每条日志只出现一次」。
  const logFile = join(home, 'logs', 'agker.log');
  assert(existsSync(logFile), `日志文件应存在：${logFile}`);
  const lines = readFileSync(logFile, 'utf8').trim().split('\n');
  assert(lines.length > 0, '日志文件为空');
  for (const line of lines) {
    JSON.parse(line);
  }
  assert(
    lines.some((line) => line.includes('"msg":"server.listening"')),
    '日志应包含 server.listening',
  );
  assert(new Set(lines).size === lines.length, '同一行日志不应重复写入（stdout 与文件双写会导致重复）');
  assert(health['db'].foreignKeys === true, 'foreign_keys 应为 true');

  console.log(`[smoke-server] /health /api/meta / 占位页 / 404 / 日志（${lines.length} 行）全部通过`);
} catch (error) {
  failure = error;
} finally {
  child.kill('SIGTERM');
  let stopTimer;
  const stopTimeout = new Promise((resolveTimeout) => {
    stopTimer = setTimeout(() => resolveTimeout({ code: 'timeout', signal: null }), 15_000);
  });
  const result = await Promise.race([exited, stopTimeout]);
  clearTimeout(stopTimer);
  if (result.code === 'timeout') {
    child.kill('SIGKILL');
  }
  if (process.platform === 'win32') {
    console.log(`[smoke-server] 停止结果：exit=${String(result.code)}（Windows 上 SIGTERM 映射为强制终止，不断言退出码 0）`);
  } else {
    if (result.code !== 0) {
      failure ??= new Error(`收到 SIGTERM 后应正常退出（code 0），实际 code=${String(result.code)} signal=${String(result.signal)}`);
    }
  }
  rmSync(home, { recursive: true, force: true });
}

if (failure !== null) {
  console.error(`[smoke-server] 失败：${failure.message}`);
  if (stdout.trim() !== '') console.error(`--- stdout ---\n${stdout}`);
  if (stderr.trim() !== '') console.error(`--- stderr ---\n${stderr}`);
  process.exit(1);
}
console.log('[smoke-server] ok');

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function getJson(path) {
  const response = await fetch(`${base}${path}`);
  assert(response.status === 200, `GET ${path} 状态码 ${response.status}`);
  return response.json();
}

async function waitForHealth() {
  const deadline = Date.now() + 20_000;
  let lastError = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`服务端提前退出（exit=${child.exitCode}）：${stderr.slice(-2000)}`);
    }
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) {
        return await response.json();
      }
      lastError = new Error(`/health 返回 ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  }
  throw new Error(`20s 内 /health 未就绪：${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  const chosen = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise((resolveClose) => server.close(resolveClose));
  if (chosen === 0) {
    throw new Error('无法获取空闲端口');
  }
  return chosen;
}

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { WebSocket } from 'ws';

import { AGKER_VERSION } from '../../shared/version.js';
import type { ServerConfig } from '../config.js';
import { openDatabase } from '../db/database.js';
import { migrate } from '../db/migrations.js';
import { createLogger } from '../log.js';
import { startServer, type AgkerServer } from './server.js';

interface Harness {
  server: AgkerServer;
  config: ServerConfig;
  base: string;
  lines: string[];
  dir: string;
}

interface HarnessOptions {
  publicDir?: 'none' | 'files';
  accessToken?: string | null;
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
  };

  const db = openDatabase({ file: config.dbFile });
  migrate(db);
  const logger = createLogger({ level: 'debug', logDir: null, sink: (line) => logLines.push(line) });
  const server = await startServer({ config, logger, db, accessToken: options.accessToken ?? null });
  try {
    await fn({ server, config, base: server.url, lines: logLines, dir });
  } finally {
    await server.close();
    db.close();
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
    assert.equal(body['protocol'], 1);
    assert.equal(body['db'].journalMode, 'wal');
    assert.equal(body['db'].foreignKeys, true);
    assert.equal(body['db'].schema.current, 1, '启动时应已完成迁移');
    assert.equal(body['db'].schema.pending, 0);
    assert.equal(body['staticAssets'], 'builtin-placeholder');
    assert.ok(typeof body['uptimeMs'] === 'number');
  });
});

test('GET /api/meta：首页标记与版本', async () => {
  await withServer({ publicDir: 'none' }, async ({ base }) => {
    const body = (await (await fetch(`${base}/api/meta`)).json()) as Record<string, unknown>;
    assert.equal(body['name'], 'agker');
    assert.equal(body['protocol'], 1);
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

test('配置了 AGKER_ACCESS_TOKEN：/health 开放，其余要求 token', async () => {
  await withServer({ publicDir: 'none', accessToken: 'top-secret' }, async ({ base }) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);

    const denied = await fetch(`${base}/api/meta`);
    assert.equal(denied.status, 401);
    const body = (await denied.json()) as Record<string, any>;
    assert.equal(body['error'].code, 'AGKER_HTTP_UNAUTHORIZED');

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
      assert.equal(ready['payload'].protocol, 1);
      assert.equal(ready['payload'].version, AGKER_VERSION);

      socket.send(JSON.stringify({ type: 'ping' }));
      const pong = await waitFor((frame) => frame['type'] === 'pong');
      assert.ok(typeof pong['payload'].at === 'string');

      socket.send(JSON.stringify({ type: 'subscribe', topic: 'nope' }));
      const error = await waitFor((frame) => frame['type'] === 'error');
      assert.equal(error['payload'].code, 'WS_UNKNOWN_FRAME', '未知帧不能被静默忽略');
    } finally {
      socket.terminate();
    }
  });
});

test('WS /ws：配置口令后无 token 的连接被拒（401）', async () => {
  await withServer({ publicDir: 'none', accessToken: 'token-required-here' }, async ({ base }) => {
    const socket = new WebSocket(`${base.replace('http://', 'ws://')}/ws`);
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

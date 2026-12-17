/**
 * HTTP + WS 服务端基座。
 *
 * 路由（v3 基座，业务路由由后续模块注册）：
 *   GET /health     —— 存活与诊断（永远开放，安装/升级脚本依赖它）
 *   GET /api/meta   —— 版本与首启标记
 *   WS  /ws         —— 事件通道（server.ready / ping-pong / echo）
 *   其他            —— AGKER_PUBLIC 静态资源；未配置时返回内置占位页
 *
 * 边界：除 /health 外都要过 guard（回环或口令），不默认裸奔。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';

import { AgkerError } from '../../shared/errors.js';
import { PROTOCOL_VERSION } from '../../shared/protocol.js';
import type { ServerConfig } from '../config.js';
import type { AgkerDatabase } from '../db/database.js';
import { MIGRATIONS } from '../db/migrations.js';
import { authorizeRequest } from './guard.js';
import { replyText, serveStaticFile } from './static.js';
import type { Logger } from '../log.js';
import { EventHub } from '../ws/hub.js';
import { createRpcService } from '../rpc.js';
import type { ChatAdapter } from '../chat/runtime.js';
import { isLoopbackAddress } from './guard.js';
import type { SquadRunner } from '../squads/service.js';

export interface ServerDeps {
  config: ServerConfig;
  logger: Logger;
  db: AgkerDatabase;
  /** 访问口令；null = 未配置（只允许回环）。 */
  accessToken?: string | null;
  now?: () => Date;
  chatAdapter?: ChatAdapter;
  /** Explicit in-process runner injection for loopback-only development/tests; never derived from HTTP input. */
  squadRunner?: SquadRunner;
}

export interface AgkerServer {
  readonly url: string;
  readonly port: number;
  readonly clients: number;
  close(): Promise<void>;
}

export async function startServer(deps: ServerDeps): Promise<AgkerServer> {
  const { config, logger, db } = deps;
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const accessToken = deps.accessToken ?? null;
  if (deps.squadRunner && !isLoopbackAddress(config.host)) throw new AgkerError('AGKER_CONFIG_INVALID', 'Squad runner 注入仅允许 loopback 服务', { hint: '移除 squadRunner 注入，生产服务默认使用 fail-closed runner。' });
  const hub = new EventHub({ version: config.version, startedAt, logger, db });
  const rpc = createRpcService({ db, host: config.host, dataDir: config.dataDir, home: config.home, nodePath: config.nodePath, npmPath: config.npmPath, npmRegistry: config.npmRegistry, ...(deps.chatAdapter ? { chatAdapter: deps.chatAdapter } : {}), ...(deps.squadRunner ? { squadRunner: deps.squadRunner } : {}), startedAt, version: config.version, onEvents: (events) => hub.broadcastEvents(events) });
  const log = logger.child({ mod: 'http' });

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      log.error('request.unhandled', { url: req.url, error: String(error) });
      if (!res.headersSent) {
        sendJson(res, 500, { error: { code: 'AGKER_HTTP_INTERNAL', message: '服务端内部错误', hint: '查看 AGKER_HOME/logs/agker.log 的 request.unhandled 记录。' } });
      } else {
        res.end();
      }
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${config.host}:${config.port}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    let sameOrigin = false;
    if (typeof origin === 'string') {
      try {
        const parsed = new URL(origin);
        sameOrigin = parsed.host.toLowerCase() === (req.headers.host ?? '').toLowerCase() && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
      } catch { /* malformed Origin is rejected below */ }
    }
    if (origin !== undefined && !sameOrigin) {
      log.warn('ws.denied', { remote: req.socket.remoteAddress ?? null, reason: 'origin' });
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const session = rpc.sessionFrom(req);
    const authenticated = rpc.hasPassword()
      ? session !== null
      : isLoopbackAddress(req.socket.remoteAddress) && (accessToken === null || accessToken === '');
    if (!authenticated) {
      log.warn('ws.denied', { remote: req.socket.remoteAddress ?? null });
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    hub.handleUpgrade(req, socket, head, session?.id ?? 'loopback');
  });

  await listen(server, config, log);

  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : config.port;
  log.info('server.listening', {
    host: config.host,
    port,
    version: config.version,
    home_source: config.homeSource,
    static_root: config.publicDir ?? 'builtin-placeholder',
    protocol: PROTOCOL_VERSION,
  });

  return {
    url: `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${port}`,
    port,
    get clients() {
      return hub.clientCount;
    },
    async close() {
      await rpc.close();
      await hub.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // 没有活动连接时 close 才立即回调；主动断开 keep-alive 连接。
        server.closeIdleConnections?.();
      });
    },
  };

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${config.host}:${config.port}`);
    const method = req.method ?? 'GET';

    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
      replyText(res, 405, 'Method Not Allowed');
      return;
    }

    if (url.pathname === '/health') {
      sendJson(res, 200, healthPayload());
      return;
    }

    if (url.pathname === '/api/rpc' && method === 'POST') {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.toLowerCase().startsWith('application/json')) {
        sendJson(res, 415, { error: { code: 'AGKER_HTTP_BAD_REQUEST', message: '请求必须是 JSON', hint: '设置 Content-Type: application/json 后重试。' } });
        return;
      }
      let body: unknown;
      try { body = await readJson(req); }
      catch (error) {
        const normalized = error instanceof AgkerError ? error : new AgkerError('AGKER_HTTP_BAD_REQUEST', '请求体无法读取', { hint: '检查 JSON 格式后重试。' });
        sendJson(res, normalized.status, { error: normalized.toJSON() });
        return;
      }
      await rpc.handle(req, res, body);
      return;
    }

    const session = rpc.sessionFrom(req);
    const localUnauthenticated = !rpc.hasPassword() && accessToken === null && isLoopbackAddress(req.socket.remoteAddress);
    const legacyTokenAllowed = accessToken !== null && authorizeRequest({ remoteAddress: req.socket.remoteAddress, headers: req.headers, accessToken }).allowed;
    const publicDocument = method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html' || (config.publicDir !== null && url.pathname.startsWith('/assets/')));
    if (!localUnauthenticated && session === null && !legacyTokenAllowed && !publicDocument) {
      log.warn('http.denied', { path: url.pathname, remote: req.socket.remoteAddress ?? null });
      sendJson(res, 401, {
        error: {
          code: 'AGKER_AUTH_REQUIRED',
          message: '请先登录此设备',
          hint: rpc.hasPassword() ? '使用访问口令登录后重试。' : '未设置访问口令时仅允许本机访问。',
        },
      });
      return;
    }

    if (url.pathname === '/api/meta' && method === 'GET') {
      sendJson(res, 200, metaPayload());
      return;
    }

    if (config.publicDir !== null && existsSync(config.publicDir)) {
      const result = await serveStaticFile(config.publicDir, url.pathname, req, res);
      if (result.handled) {
        log.debug('static.served', { path: url.pathname, status: result.status });
        return;
      }
    }

    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = placeholderPage();
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(Buffer.byteLength(html)),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(html);
      return;
    }

    sendJson(res, 404, {
      error: { code: 'AGKER_HTTP_NOT_FOUND', message: `没有这个地址：${url.pathname}`, hint: '检查前端资源是否已构建（AGKER_PUBLIC），或刷新页面重试。' },
    });
  }

  function healthPayload(): Record<string, unknown> {
    const pragmas = db.pragmas();
    const schema = readSchemaVersion(db);
    return {
      status: 'ok',
      name: 'agker',
      version: config.version,
      protocol: PROTOCOL_VERSION,
      startedAt,
      uptimeMs: now().getTime() - Date.parse(startedAt),
      db: { journalMode: pragmas.journalMode, foreignKeys: pragmas.foreignKeys === 1, schema },
      staticAssets: config.publicDir === null ? 'builtin-placeholder' : config.publicDir,
      wsClients: hub.clientCount,
    };
  }

  function metaPayload(): Record<string, unknown> {
    return {
      name: 'agker',
      version: config.version,
      protocol: PROTOCOL_VERSION,
      homeSource: config.homeSource,
      packaged: config.packaged,
      firstRun: isFirstRun(db),
    };
  }
}

function isFirstRun(db: AgkerDatabase): boolean {
  try {
    const row = db.prepare("SELECT value FROM app_meta WHERE key = 'first_run_completed'").get() as
      | { value?: unknown }
      | undefined;
    return row === undefined;
  } catch {
    // app_meta 不存在（迁移未跑）时按「未完成首启」处理，让向导能出来。
    return true;
  }
}

/**
 * 只读地取 schema 版本：/health 可能被监控高频轮询，绝不能在里面建表或加写锁。
 * 迁移尚未执行时返回 null，由调用方显示为「未知」。
 */
function readSchemaVersion(db: AgkerDatabase): { current: number; pending: number } | null {
  try {
    const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as
      | { version?: unknown }
      | undefined;
    const current = row?.version === null || row?.version === undefined ? 0 : Number(row.version);
    if (!Number.isFinite(current)) {
      return null;
    }
    return { current, pending: Math.max(0, MIGRATIONS.length - current) };
  } catch {
    return null;
  }
}

function placeholderPage(): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agker 基座</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
         font: 16px/1.6 system-ui, "Noto Sans SC", sans-serif; background: #0f1115; color: #e6e8ee; }
  main { max-width: 34rem; padding: 2rem; }
  h1 { font-size: 1.4rem; margin: 0 0 .5rem; }
  p { margin: .5rem 0; color: #a9b0bd; }
  code { background: #1b1f27; padding: .1rem .35rem; border-radius: .25rem; }
</style></head>
<body><main>
  <h1>Agker v3 基座运行中</h1>
  <p>服务端骨架已启动，前端资源尚未接入。看到这一页说明 HTTP、数据库迁移与静态托管链路都通了。</p>
  <p>诊断：<code>GET /health</code>；元信息：<code>GET /api/meta</code>；事件通道：<code>WS /ws</code>。</p>
</main></body></html>`;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1024 * 1024) throw new AgkerError('AGKER_HTTP_BAD_REQUEST', '请求体超过 1 MiB', { hint: '缩小请求内容后重试。' });
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new AgkerError('AGKER_HTTP_BAD_REQUEST', '请求体不是合法 JSON', { hint: '检查 JSON 格式后重试。' }); }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(body);
}

function listen(server: Server, config: ServerConfig, log: Logger): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.removeListener('listening', onListening);
      if (error.code === 'EADDRINUSE') {
        reject(
          new AgkerError('AGKER_CONFIG_INVALID', `端口 ${config.port} 已被占用`, {
            hint: '在应用设置里换一个端口，或停掉占用该端口的进程（`ss -ltnp | grep 面板端口`）。',
            cause: error,
            details: { port: config.port },
          }),
        );
        return;
      }
      if (error.code === 'EACCES') {
        reject(
          new AgkerError('AGKER_CONFIG_INVALID', `没有权限监听端口 ${config.port}`, {
            hint: '1024 以下端口需要特权；fnOS 应用请使用 4790 这类高位端口。',
            cause: error,
          }),
        );
        return;
      }
      log.error('server.listen_failed', { code: error.code ?? 'UNKNOWN', message: error.message });
      reject(error);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(config.port, config.host);
  });
}

/**
 * 前端静态资源托管（基座能力，不实现 UI）。
 *
 * 安全边界：
 *  - 所有 URL 路径都过 resolveWithin()：`..`、绝对路径、编码后的穿越、符号链接逃逸都被拒绝。
 *  - 只允许 GET/HEAD。
 *  - 响应带 nosniff / no-referrer；带内容哈希的 /assets/ 才允许长缓存。
 */

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join } from 'node:path';

import { isAgkerError } from '../../shared/errors.js';
import { resolveWithin } from '../../shared/paths.js';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export interface StaticServeResult {
  /** true = 已处理（含 400/404 之类的错误响应）；false = 该路径确实没有资源。 */
  handled: boolean;
  status: number;
}

export async function serveStaticFile(
  root: string,
  requestPath: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<StaticServeResult> {
  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    return { handled: false, status: 405 };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return { handled: true, status: replyJson(res, 400, 'AGKER_PATH_INVALID', '路径编码不合法') };
  }

  let filePath: string;
  try {
    // URL 路径以 `/` 开头；resolveWithin 只接受相对路径，因此先剥掉前导斜杠。
    // 剥完仍以 `..` 开头（如 /%2e%2e/x）时会被 resolveWithin 判为越界。
    const relative = decoded.replace(/^\/+/, '');
    filePath = resolveWithin(root, relative === '' ? 'index.html' : relative);
  } catch (error: unknown) {
    if (isAgkerError(error)) {
      return { handled: true, status: replyJson(res, error.status, error.code, error.message) };
    }
    throw error;
  }

  const resolved = await fileIfReadable(filePath);
  if (resolved === null) {
    return { handled: false, status: 404 };
  }

  const info = await stat(resolved);
  const type = CONTENT_TYPES[extname(resolved).toLowerCase()] ?? 'application/octet-stream';
  const immutable = decoded.startsWith('/assets/');
  res.writeHead(200, {
    'content-type': type,
    'content-length': String(info.size),
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  if (method === 'HEAD') {
    res.end();
    return { handled: true, status: 200 };
  }
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(resolved);
    stream.on('error', reject);
    stream.on('end', () => resolve());
    stream.pipe(res);
  });
  return { handled: true, status: 200 };
}

/** 目录请求回落 index.html；文件不存在/不可读返回 null。 */
async function fileIfReadable(candidate: string): Promise<string | null> {
  try {
    const info = await stat(candidate);
    if (info.isFile()) {
      return candidate;
    }
    if (info.isDirectory()) {
      const index = join(candidate, 'index.html');
      const indexInfo = await stat(index);
      return indexInfo.isFile() ? index : null;
    }
    return null;
  } catch {
    return null;
  }
}

export function replyText(res: ServerResponse, status: number, message: string): number {
  const body = `${message}\n`;
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
  return status;
}

/** 路径类错误用 JSON 返回，前端能按 code 给出「下一步」。 */
export function replyJson(res: ServerResponse, status: number, code: string, message: string): number {
  const body = JSON.stringify({ error: { code, message, hint: '只允许访问 AGKER_PUBLIC 目录内的相对路径。' } });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
  return status;
}

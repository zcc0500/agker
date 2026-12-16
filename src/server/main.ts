/**
 * 服务端入口（单进程前台运行，日志落盘）。
 *
 * 启动顺序：读环境 → 建目录 → 开库 → 迁移 → 起 HTTP/WS。
 * 任一环节失败都以非零退出码退出，并打印「哪一步失败 + 下一步怎么办」，
 * 不用「启动成功」掩盖半可用状态。
 */

import { mkdirSync } from 'node:fs';

import { describeError, isAgkerError } from '../shared/errors.js';
import { AGKER_VERSION } from '../shared/version.js';
import { readServerConfig, type ServerConfig } from './config.js';
import { openDatabase } from './db/database.js';
import { migrate } from './db/migrations.js';
import { startServer } from './http/server.js';
import { createLogger, type Logger } from './log.js';

const SHUTDOWN_GRACE_MS = 10_000;

/** 目录创建失败要带上「为什么 / 怎么办」，避免只抛 ERRNO。 */
class StartupError extends Error {
  readonly hint: string;

  constructor(message: string, cause: unknown, hint: string) {
    super(message, { cause });
    this.name = 'StartupError';
    this.hint = hint;
  }
}

async function main(): Promise<void> {
  const config = readServerConfig();
  prepareDirectories(config);

  const logger = createLogger({ level: readLogLevel(), logDir: config.logDir, file: 'agker.log' });
  logger.info('startup', {
    version: AGKER_VERSION,
    node: process.version,
    home_source: config.homeSource,
    packaged: config.packaged,
    pid: process.pid,
  });

  const db = openDatabase({ file: config.dbFile });
  try {
    const report = migrate(db);
    if (report.applied.length > 0) {
      logger.info('db.migrated', { from: report.from, to: report.to, applied: report.applied });
    } else {
      logger.info('db.ready', { version: report.to });
    }
    logger.debug('db.pragmas', { ...db.pragmas() });
  } catch (error: unknown) {
    db.close();
    throw error;
  }

  const server = await startServer({
    config,
    logger,
    db,
    accessToken: process.env['AGKER_ACCESS_TOKEN'] ?? null,
  });

  installShutdown(logger, async () => {
    await server.close();
    db.close();
  });
  process.on('unhandledRejection', (reason: unknown) => {
    logger.error('unhandled_rejection', { error: describeError(reason) });
  });
  process.on('uncaughtException', (error: Error) => {
    logger.error('uncaught_exception', { error: describeError(error) });
    // 未捕获异常后进程状态不可信：立即退出让 fnOS 拉起，而不是带病继续服务。
    process.exit(1);
  });
}

function prepareDirectories(config: ServerConfig): void {
  const targets: Array<[string, string]> = [
    ['data', config.dataDir],
    ['logs', config.logDir],
  ];
  for (const [label, dir] of targets) {
    try {
      // 0700：AGKER_HOME 会存模型密钥与会话数据，只允许运行用户访问。
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error: unknown) {
      throw new StartupError(
        `无法创建 ${label} 目录：${dir}`,
        error,
        '确认 AGKER_HOME 位于可写卷（fnOS 上是 /vol1/@appdata/agker），并用运行 Agker 的同一用户创建目录。',
      );
    }
  }
}

function readLogLevel(): 'debug' | 'info' | 'warn' | 'error' {
  const raw = process.env['AGKER_LOG_LEVEL'];
  return raw === 'debug' || raw === 'warn' || raw === 'error' ? raw : 'info';
}

function installShutdown(logger: Logger, teardown: () => Promise<void>): void {
  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) {
      return;
    }
    closing = true;
    logger.info('shutdown', { signal });
    const timer = setTimeout(() => {
      logger.error('shutdown.timeout', { graceMs: SHUTDOWN_GRACE_MS });
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    timer.unref();
    teardown()
      .then(() => {
        logger.info('shutdown.done', { signal });
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error('shutdown.failed', { error: describeError(error) });
        process.exit(1);
      });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

const entry = main();
entry.catch((error: unknown) => {
  const hint = error instanceof StartupError ? error.hint : isAgkerError(error) ? error.hint : '';
  const message = error instanceof StartupError ? error.message : describeError(error);
  process.stderr.write(`[agker] 启动失败：${message}\n`);
  if (hint !== '') {
    process.stderr.write(`[agker] 下一步：${hint}\n`);
  }
  if (process.env['AGKER_DEBUG'] === '1' && error instanceof Error && error.stack !== undefined) {
    process.stderr.write(`${error.stack}\n`);
  }
  process.exit(1);
});

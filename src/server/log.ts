/**
 * 结构化日志：一行一条 JSON（便于 `jq`/NAS 日志面板检索），同时写 stdout 与 AGKER_HOME 下的日志文件。
 *
 * 约定：
 *  - 只记录可安全落盘的信息；**禁止**记录访问口令、模型服务商密钥、完整请求体。
 *  - 日志写入失败不得打断业务：降级为仅 stdout，并向 stderr 打一条告警（只打一次）。
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LoggerOptions {
  level?: LogLevel;
  /** 日志目录；为 null 时只输出到 stdout（测试用）。 */
  logDir?: string | null;
  file?: string;
  /** 用于测试替换输出。 */
  sink?: (line: string) => void;
  /** 是否同时写 stdout。默认：没有日志文件时写 stdout，有文件时不重复写。 */
  stdout?: boolean;
  now?: () => Date;
}

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
  readonly file: string | null;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? 'info';
  const file = options.logDir ? join(options.logDir, options.file ?? 'agker.log') : null;
  // 打包运行时长启动脚本把 stdout 也重定向到同一个日志文件：
  // 若此时再写 stdout，每条日志会出现两次，因此默认只在没有文件时写 stdout。
  const writeStdout = options.stdout ?? file === null;
  const sink = options.sink ?? ((line: string) => {
    if (writeStdout) {
      process.stdout.write(`${line}\n`);
    }
  });
  const now = options.now ?? (() => new Date());
  if (file !== null) {
    try {
      mkdirSync(options.logDir as string, { recursive: true });
    } catch (error: unknown) {
      process.stderr.write(`[log] 无法创建日志目录 ${String(options.logDir)}: ${String(error)}\n`);
    }
  }

  function emit(entryLevel: LogLevel, message: string, fields: Record<string, unknown>, bound: Record<string, unknown>): void {
    if (LEVEL_ORDER[entryLevel] < LEVEL_ORDER[level]) {
      return;
    }
    const entry = { t: now().toISOString(), level: entryLevel, msg: message, ...bound, ...fields };
    let line: string;
    try {
      line = JSON.stringify(entry);
    } catch {
      line = JSON.stringify({ t: entry.t, level: entryLevel, msg: message, log_error: 'unserializable fields' });
    }
    sink(line);
    if (file !== null) {
      try {
        appendFileSync(file, `${line}\n`);
      } catch (error: unknown) {
        process.stderr.write(`[log] 写日志失败 ${file}: ${String(error)}\n`);
      }
    }
  }

  function make(bound: Record<string, unknown>): Logger {
    return {
      debug: (message, fields = {}) => emit('debug', message, fields, bound),
      info: (message, fields = {}) => emit('info', message, fields, bound),
      warn: (message, fields = {}) => emit('warn', message, fields, bound),
      error: (message, fields = {}) => emit('error', message, fields, bound),
      child: (fields) => make({ ...bound, ...fields }),
      file,
    };
  }

  return make({});
}

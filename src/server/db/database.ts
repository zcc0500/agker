/**
 * node:sqlite（DatabaseSync）封装。
 *
 * 设计要点（对应 sqlite-best-practices）：
 *  - WAL + busy_timeout：单进程多连接也不立刻 "database is locked"。
 *  - foreign_keys=ON：Node 版 SQLite 默认不校验外键，必须每连接开启。
 *  - synchronous=NORMAL：WAL 下的推荐值，崩溃最多丢最后一个事务，不损坏库。
 *  - 写事务一律 BEGIN IMMEDIATE（先拿写锁），避免读升级写造成的死锁。
 *  - 嵌套事务用 SAVEPOINT：上层调用不会因为下层已开事务而报 "cannot start a transaction"。
 *  - 关闭时先 PRAGMA optimize（刷新统计信息），再 close；重复 close 安全。
 *
 * 并发边界：本进程是唯一写入者（单进程前台运行），但测试与诊断工具会另开连接，
 * 因此这里不做跨进程锁，只保证「一个连接内事务边界清晰 + 忙等超时」。
 */

import { DatabaseSync, type StatementSync } from 'node:sqlite';

import { AgkerError } from '../../shared/errors.js';

export interface DatabaseOptions {
  file: string;
  /** 忙等毫秒数；默认 5000，测试可调小。 */
  busyTimeoutMs?: number;
  /** 内存库不设置 WAL（SQLite 会返回 memory）。 */
  journalMode?: 'WAL' | 'DELETE';
  foreignKeys?: boolean;
  synchronous?: 'NORMAL' | 'FULL';
}

export interface PragmaSnapshot {
  journalMode: string;
  foreignKeys: number;
  busyTimeoutMs: number;
  synchronous: number;
  userVersion: number;
}

export class AgkerDatabase {
  readonly file: string;
  readonly raw: DatabaseSync;
  #depth = 0;
  #closed = false;

  constructor(options: DatabaseOptions) {
    this.file = options.file;
    try {
      this.raw = new DatabaseSync(options.file);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      throw new AgkerError('AGKER_DB_OPEN_FAILED', `无法打开数据库（${code}）：${options.file}`, {
        hint: '确认 AGKER_HOME/data 存在且可写；若是权限问题，用运行 Agker 的同一用户创建目录。',
        cause: error,
      });
    }

    try {
      if (options.journalMode !== 'DELETE' && options.file !== ':memory:') {
        this.raw.exec('PRAGMA journal_mode = WAL');
      }
      this.raw.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? 5000}`);
      this.raw.exec(`PRAGMA foreign_keys = ${options.foreignKeys === false ? 'OFF' : 'ON'}`);
      this.raw.exec(`PRAGMA synchronous = ${options.synchronous ?? 'NORMAL'}`);
    } catch (error: unknown) {
      this.raw.close();
      throw new AgkerError('AGKER_DB_OPEN_FAILED', `数据库初始化参数失败：${options.file}`, {
        hint: '检查磁盘是否可写、数据库文件是否被其他版本占用（例如旧版 Agker 仍在运行）。',
        cause: error,
      });
    }
  }

  pragmas(): PragmaSnapshot {
    return {
      journalMode: String(this.#pragmaValue('journal_mode')),
      foreignKeys: Number(this.#pragmaValue('foreign_keys')),
      busyTimeoutMs: Number(this.#pragmaValue('busy_timeout')),
      synchronous: Number(this.#pragmaValue('synchronous')),
      userVersion: Number(this.#pragmaValue('user_version')),
    };
  }

  prepare(sql: string): StatementSync {
    this.#assertOpen();
    return this.raw.prepare(sql);
  }

  exec(sql: string): void {
    this.#assertOpen();
    this.raw.exec(sql);
  }

  /** 只读事务：可安全嵌套；内部抛错整体回滚。 */
  deferred<T>(fn: () => T): T {
    return this.#inTransaction('BEGIN', fn);
  }

  /** 写事务：立即获取写锁，避免读-升级-写死锁。 */
  immediate<T>(fn: () => T): T {
    return this.#inTransaction('BEGIN IMMEDIATE', fn);
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    try {
      // 统计信息只影响执行计划，失败不能阻止关库。
      this.raw.exec('PRAGMA optimize');
    } catch {
      /* ignore */
    }
    this.raw.close();
  }

  #inTransaction<T>(begin: 'BEGIN' | 'BEGIN IMMEDIATE', fn: () => T): T {
    this.#assertOpen();
    const nested = this.#depth > 0;
    const savepoint = `agker_sp_${this.#depth}`;
    this.raw.exec(nested ? `SAVEPOINT ${savepoint}` : begin);
    this.#depth += 1;
    try {
      const result = fn();
      if (nested) {
        this.raw.exec(`RELEASE ${savepoint}`);
      } else {
        this.raw.exec('COMMIT');
      }
      return result;
    } catch (error: unknown) {
      try {
        if (nested) {
          this.raw.exec(`ROLLBACK TO ${savepoint}`);
          this.raw.exec(`RELEASE ${savepoint}`);
        } else {
          this.raw.exec('ROLLBACK');
        }
      } catch {
        // 回滚失败通常意味着连接已不可用；保留原始错误更有价值。
      }
      throw error;
    } finally {
      this.#depth -= 1;
    }
  }

  #pragmaValue(name: string): unknown {
    const row = this.raw.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
    if (row === undefined) {
      return 0;
    }
    const values = Object.values(row);
    return values.length > 0 ? values[0] : 0;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new AgkerError('AGKER_INTERNAL', '数据库连接已关闭', {
        hint: '这是程序缺陷：关闭后仍尝试访问数据库；请重启 Agker 并查看日志。',
        details: { file: this.file },
      });
    }
  }
}

export function openDatabase(options: DatabaseOptions): AgkerDatabase {
  return new AgkerDatabase(options);
}

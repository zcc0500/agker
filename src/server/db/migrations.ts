/**
 * 迁移器：可前进、可回滚、可审计。
 *
 * 约定（新表/新列都必须遵守）：
 *  1. 每个迁移是一条记录：`src/server/db/migrations/NNN_name.ts` 导出 up/down 两段 SQL，
 *     并在 `migrations/index.ts` 按版本顺序登记。版本号 = 数组下标 + 1，单调递增、永不复用。
 *  2. 一个迁移 = 一个 BEGIN IMMEDIATE 事务 + 一行 schema_migrations 记录 + PRAGMA user_version。
 *     任何一步失败整体回滚，数据库不会停在「一半新一半旧」的状态。
 *  3. 已应用迁移的 id/checksum 会被校验：改动历史迁移的 SQL 会立刻报错，而不是静默漂移。
 *  4. 数据库版本高于当前代码已知的迁移 → 拒绝启动（禁止降级写库），提示用匹配版本或恢复备份。
 *  5. down 必须是真实可执行的回滚 SQL：只回滚本迁移引入的对象，不碰别人的表。
 */

import { createHash } from 'node:crypto';

import { AgkerError } from '../../shared/errors.js';
import type { AgkerDatabase } from './database.js';
import { MIGRATIONS } from './migrations/index.js';
import type { Migration } from './migrations/types.js';

export { MIGRATIONS, type Migration };

export interface AppliedMigration {  version: number;
  id: string;
  description: string;
  checksum: string;
  appliedAt: string;
}

export interface MigrationReport {
  /** 迁移前版本。 */
  from: number;
  /** 迁移后版本。 */
  to: number;
  /** 本次实际执行的迁移 id。 */
  applied: string[];
}

export function migrationChecksum(migration: Migration): string {
  return createHash('sha256').update(`${migration.id}\n${migration.up}\n${migration.down}`).digest('hex').slice(0, 16);
}

export function migrate(db: AgkerDatabase, migrations: readonly Migration[] = MIGRATIONS): MigrationReport {
  assertUniqueIds(migrations);
  ensureMigrationTable(db);

  const applied = readApplied(db);
  const from = applied.length === 0 ? 0 : (applied[applied.length - 1] as AppliedMigration).version;

  if (applied.length > 0) {
    const highest = (applied[applied.length - 1] as AppliedMigration).version;
    if (highest > migrations.length) {
      throw new AgkerError(
        'AGKER_DB_SCHEMA_AHEAD',
        `数据库 schema 版本 ${highest} 高于本程序已知的 ${migrations.length}`,
        {
          hint: '这个数据库来自更新版本的 Agker。请安装匹配版本，或从 AGKER_HOME 的升级备份恢复后再启动。',
          details: { databaseVersion: highest, knownVersion: migrations.length },
        },
      );
    }
  }

  for (const row of applied) {
    const known = migrations[row.version - 1];
    if (known === undefined) {
      throw new AgkerError('AGKER_DB_SCHEMA_AHEAD', `数据库记录了未知迁移 #${row.version}（${row.id}）`, {
        hint: '安装匹配版本的 Agker，或恢复升级备份；不要手工删 schema_migrations 行。',
      });
    }
    if (known.id !== row.id || migrationChecksum(known) !== row.checksum) {
      throw new AgkerError('AGKER_DB_MIGRATION_FAILED', `已应用的迁移 #${row.version} 与代码不一致（${row.id}）`, {
        hint: '不要修改已发布的迁移文件；需要改表结构时新增一个迁移。确认后可从备份恢复再启动。',
        details: { expectedId: row.id, actualId: known.id },
      });
    }
  }

  const pending = migrations.slice(applied.length);
  const appliedIds: string[] = [];
  for (const [offset, migration] of pending.entries()) {
    const version = applied.length + offset + 1;
    db.immediate(() => {
      db.exec(migration.up);
      db.prepare(
        'INSERT INTO schema_migrations (version, id, description, checksum, applied_at) VALUES (?, ?, ?, ?, ?)',
      ).run(version, migration.id, migration.description, migrationChecksum(migration), new Date().toISOString());
      db.exec(`PRAGMA user_version = ${version}`);
    });
    appliedIds.push(migration.id);
  }

  return { from, to: applied.length + pending.length, applied: appliedIds };
}

/** 回滚最近 steps 个迁移（默认 1），返回被回滚的 id（从新到旧）。 */
export function rollback(
  db: AgkerDatabase,
  steps = 1,
  migrations: readonly Migration[] = MIGRATIONS,
): { rolledBack: string[]; to: number } {
  if (!Number.isInteger(steps) || steps < 1) {
    throw new AgkerError('AGKER_INTERNAL', `回滚步数必须是正整数，收到 ${steps}`, {
      hint: '这是调用错误：命令行用 --steps=N（N≥1）指定回滚数量。',
    });
  }
  ensureMigrationTable(db);
  const applied = readApplied(db);
  if (applied.length === 0) {
    return { rolledBack: [], to: 0 };
  }

  const rolledBack: string[] = [];
  let remaining = applied.length;
  for (let index = 0; index < steps && remaining > 0; index += 1) {
    const row = applied[remaining - 1] as AppliedMigration;
    const known = migrations[row.version - 1];
    if (known === undefined) {
      throw new AgkerError('AGKER_DB_SCHEMA_AHEAD', `无法回滚未知迁移 #${row.version}（${row.id}）`, {
        hint: '安装匹配版本的 Agker 再回滚，或直接使用升级备份。',
      });
    }
    db.immediate(() => {
      db.exec(known.down);
      db.prepare('DELETE FROM schema_migrations WHERE version = ?').run(row.version);
      db.exec(`PRAGMA user_version = ${row.version - 1}`);
    });
    rolledBack.push(row.id);
    remaining -= 1;
  }
  return { rolledBack, to: remaining };
}

export function schemaStatus(db: AgkerDatabase, migrations: readonly Migration[] = MIGRATIONS): {
  current: number;
  pending: number;
  applied: AppliedMigration[];
} {
  ensureMigrationTable(db);
  const applied = readApplied(db);
  return {
    current: applied.length === 0 ? 0 : (applied[applied.length - 1] as AppliedMigration).version,
    pending: Math.max(0, migrations.length - applied.length),
    applied,
  };
}

function ensureMigrationTable(db: AgkerDatabase): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT`);
}

function readApplied(db: AgkerDatabase): AppliedMigration[] {
  const rows = db
    .prepare('SELECT version, id, description, checksum, applied_at FROM schema_migrations ORDER BY version ASC')
    .all() as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    version: Number(row['version']),
    id: String(row['id']),
    description: String(row['description']),
    checksum: String(row['checksum']),
    appliedAt: String(row['applied_at']),
  }));
}

function assertUniqueIds(migrations: readonly Migration[]): void {
  const seen = new Set<string>();
  for (const migration of migrations) {
    if (seen.has(migration.id)) {
      throw new AgkerError('AGKER_INTERNAL', `迁移 id 重复：${migration.id}`, {
        hint: '迁移 id 必须全局唯一（版本由数组顺序决定），改名后新增迁移。',
      });
    }
    seen.add(migration.id);
    if (migration.up.trim() === '' || migration.down.trim() === '') {
      throw new AgkerError('AGKER_INTERNAL', `迁移 ${migration.id} 缺少 up 或 down SQL`, {
        hint: '迁移必须同时提供前进与回滚 SQL，否则无法回滚。',
      });
    }
  }
}

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AgkerError } from '../../shared/errors.js';
import { openDatabase, type AgkerDatabase } from './database.js';
import { MIGRATIONS, migrate, migrationChecksum, rollback, schemaStatus } from './migrations.js';
import type { Migration } from './migrations/types.js';

function withDb(fn: (db: AgkerDatabase) => void): void {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agker-mig-')));
  const db = openDatabase({ file: join(dir, 'agker.db') });
  try {
    fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function hasTable(db: AgkerDatabase, name: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return row !== undefined;
}

test('migrate：全新库从 0 到当前版本，建表并写入迁移记录', () => {
  withDb((db) => {
    const report = migrate(db);
    assert.equal(report.from, 0);
    assert.equal(report.to, MIGRATIONS.length);
    assert.equal(MIGRATIONS.at(-3)?.id, '009_tasks', '任务迁移保留原顺序');
    assert.equal(MIGRATIONS.at(-2)?.id, '010_squads', 'Squad 迁移保留原顺序');
    assert.equal(MIGRATIONS.at(-1)?.id, '011_capabilities_workspace', 'M6 迁移追加到末尾');
    assert.equal(db.pragmas().userVersion, 8, '当前 M6 schema 版本');
    assert.deepEqual(report.applied, MIGRATIONS.map((migration) => migration.id));
    assert.ok(hasTable(db, 'app_meta'));
    assert.equal(db.pragmas().userVersion, MIGRATIONS.length, 'PRAGMA user_version 与迁移版本同步');

    const owner = db.prepare("SELECT value FROM app_meta WHERE key = 'schema_owner'").get() as { value: string };
    assert.equal(owner.value, 'agker-v3');

    const rows = db.prepare('SELECT version, id, checksum FROM schema_migrations ORDER BY version').all() as Array<{
      version: number;
      id: string;
      checksum: string;
    }>;
    assert.equal(rows.length, MIGRATIONS.length);
    assert.equal(rows[0]?.id, '001_init');
    assert.equal(rows[0]?.checksum, migrationChecksum(MIGRATIONS[0] as Migration));
  });
});

test('migrate：重复执行是幂等的（不重复应用、不报错）', () => {
  withDb((db) => {
    migrate(db);
    const second = migrate(db);
    assert.deepEqual(second.applied, []);
    assert.equal(second.from, second.to);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }).n, MIGRATIONS.length);
  });
});

test('rollback：回滚后表被删除，可再次前进（迁移真实可回滚）', () => {
  withDb((db) => {
    // 固定测试 outbox 的 down/up，后续新增迁移不会改变本用例的目标。
    const outboxIndex = MIGRATIONS.findIndex((migration) => migration.id === '008_events_outbox');
    assert.ok(outboxIndex >= 0, 'outbox 迁移必须已登记');
    const migrationsThroughOutbox = MIGRATIONS.slice(0, outboxIndex + 1);
    migrate(db, migrationsThroughOutbox);
    const result = rollback(db, 1, migrationsThroughOutbox);
    assert.deepEqual(result.rolledBack, ['008_events_outbox']);
    assert.equal(result.to, outboxIndex);
    assert.equal(hasTable(db, 'outbox'), false, 'down 必须真正删除本迁移引入的 outbox 表');
    assert.equal(hasTable(db, 'app_meta'), true, '回滚新迁移不能碰历史迁移');
    assert.equal(db.pragmas().userVersion, outboxIndex);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }).n, outboxIndex);

    const again = migrate(db, migrationsThroughOutbox);
    assert.deepEqual(again.applied, ['008_events_outbox'], '回滚后可以重新前进');
    assert.ok(hasTable(db, 'model_providers'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agents').get()?.n, 3, '支持的 Agent 种子跨重启持久');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM templates WHERE builtin=1').get()?.n, 3, '内置模板种子持久');
  });
});

test('rollback：空库回滚是空操作；非法步数直接拒绝', () => {
  withDb((db) => {
    assert.deepEqual(rollback(db), { rolledBack: [], to: 0 });
    assert.throws(
      () => rollback(db, 0),
      (error: unknown) => error instanceof AgkerError && error.code === 'AGKER_INTERNAL',
    );
  });
});

test('多步迁移：顺序应用、按倒序回滚、部分回滚停在中间版本', () => {
  const steps: Migration[] = [
    {
      id: 'a',
      description: '建 a',
      up: 'CREATE TABLE a (id INTEGER PRIMARY KEY) STRICT;',
      down: 'DROP TABLE a;',
    },
    {
      id: 'b',
      description: '建 b',
      up: 'CREATE TABLE b (id INTEGER PRIMARY KEY) STRICT;',
      down: 'DROP TABLE b;',
    },
  ];
  withDb((db) => {
    const report = migrate(db, steps);
    assert.deepEqual(report.applied, ['a', 'b']);
    assert.equal(db.pragmas().userVersion, 2);
    assert.ok(hasTable(db, 'a') && hasTable(db, 'b'));

    const partial = rollback(db, 1, steps);
    assert.deepEqual(partial.rolledBack, ['b']);
    assert.equal(partial.to, 1);
    assert.ok(hasTable(db, 'a'), '只回滚最后一步，a 仍在');
    assert.equal(hasTable(db, 'b'), false);

    const rest = rollback(db, 5, steps);
    assert.deepEqual(rest.rolledBack, ['a'], 'steps 大于已应用数量时回滚到 0');
    assert.equal(rest.to, 0);
  });
});

test('数据库版本高于代码：拒绝启动（AGKER_DB_SCHEMA_AHEAD）', () => {
  withDb((db) => {
    migrate(db);
    db.prepare(
      'INSERT INTO schema_migrations (version, id, description, checksum, applied_at) VALUES (?, ?, ?, ?, ?)',
    ).run(99, 'future', '来自更新版本', 'deadbeefdeadbeef', new Date().toISOString());
    assert.throws(
      () => migrate(db),
      (error: unknown) =>
        error instanceof AgkerError && error.code === 'AGKER_DB_SCHEMA_AHEAD' && error.hint.includes('匹配版本'),
    );
  });
});

test('已应用迁移被改动：checksum 校验失败而不是静默漂移', () => {
  withDb((db) => {
    migrate(db);
    db.prepare("UPDATE schema_migrations SET checksum = 'tampered0000000' WHERE version = 1").run();
    assert.throws(
      () => migrate(db),
      (error: unknown) => error instanceof AgkerError && error.code === 'AGKER_DB_MIGRATION_FAILED',
    );
  });
});

test('迁移失败的语句整体回滚，不会留下半张表', () => {
  const broken: Migration[] = [
    {
      id: 'broken',
      description: '第二条语句语法错误',
      up: 'CREATE TABLE half (id INTEGER PRIMARY KEY) STRICT; CREATE TABLE half (id INTEGER);',
      down: 'DROP TABLE half;',
    },
  ];
  withDb((db) => {
    assert.throws(() => migrate(db, broken));
    assert.equal(hasTable(db, 'half'), false, '迁移失败必须回滚 DDL');
    assert.equal(db.pragmas().userVersion, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }).n, 0);
  });
});

test('schemaStatus：报告当前版本与待应用数量', () => {
  withDb((db) => {
    const before = schemaStatus(db);
    assert.deepEqual({ current: before.current, pending: before.pending }, { current: 0, pending: MIGRATIONS.length });
    migrate(db);
    const after = schemaStatus(db);
    assert.equal(after.current, MIGRATIONS.length);
    assert.equal(after.pending, 0);
    assert.equal(after.applied.length, MIGRATIONS.length);
  });
});

test('迁移登记表本身必须合规：id 唯一、up/down 非空', () => {
  const ids = MIGRATIONS.map((migration) => migration.id);
  assert.equal(new Set(ids).size, ids.length, '迁移 id 不能重复');
  for (const migration of MIGRATIONS) {
    assert.ok(migration.up.trim().length > 0, `${migration.id} 缺少 up`);
    assert.ok(migration.down.trim().length > 0, `${migration.id} 缺少 down`);
    assert.ok(migration.description.length > 0, `${migration.id} 缺少说明`);
  }
});

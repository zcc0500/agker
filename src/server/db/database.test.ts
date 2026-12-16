import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AgkerError } from '../../shared/errors.js';
import { openDatabase } from './database.js';

function tempDir(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), `agker-${prefix}-`)));
}

test('openDatabase：默认参数符合并发/崩溃安全要求', () => {
  const dir = tempDir('db-pragmas');
  const db = openDatabase({ file: join(dir, 'agker.db') });
  try {
    const pragmas = db.pragmas();
    assert.equal(pragmas.journalMode, 'wal', 'WAL 才能读写并发');
    assert.equal(pragmas.foreignKeys, 1, 'SQLite 默认不校验外键，必须显式开启');
    assert.equal(pragmas.busyTimeoutMs, 5000, '默认忙等 5s，避免瞬时 database is locked');
    assert.equal(pragmas.synchronous, 1, 'NORMAL(1) 是 WAL 下的推荐值');
    assert.equal(pragmas.userVersion, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('immediate 事务：提交可见、抛错整体回滚', () => {
  const dir = tempDir('db-tx');
  const db = openDatabase({ file: join(dir, 'agker.db') });
  try {
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL) STRICT');

    db.immediate(() => {
      db.prepare('INSERT INTO t (v) VALUES (?)').run('committed');
    });

    assert.throws(() =>
      db.immediate(() => {
        db.prepare('INSERT INTO t (v) VALUES (?)').run('rolled-back');
        throw new Error('boom');
      }),
    );

    const rows = db.prepare('SELECT v FROM t ORDER BY id').all() as Array<{ v: string }>;
    assert.deepEqual(
      rows.map((row) => row.v),
      ['committed'],
      '失败的事务不能留下半行数据',
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('嵌套事务：内层失败只回滚内层（SAVEPOINT）', () => {
  const dir = tempDir('db-nested');
  const db = openDatabase({ file: join(dir, 'agker.db') });
  try {
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL) STRICT');
    db.immediate(() => {
      db.prepare('INSERT INTO t (v) VALUES (?)').run('outer-first');
      try {
        db.immediate(() => {
          db.prepare('INSERT INTO t (v) VALUES (?)').run('inner');
          throw new Error('inner failed');
        });
      } catch {
        // 预期的内层失败
      }
      db.prepare('INSERT INTO t (v) VALUES (?)').run('outer-second');
    });
    const rows = db.prepare('SELECT v FROM t ORDER BY id').all() as Array<{ v: string }>;
    assert.deepEqual(
      rows.map((row) => row.v),
      ['outer-first', 'outer-second'],
      '内层 SAVEPOINT 回滚不应带走外层写入',
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deferred 只读事务里也能读到自己未提交的写入', () => {
  const dir = tempDir('db-deferred');
  const db = openDatabase({ file: join(dir, 'agker.db') });
  try {
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL) STRICT');
    db.immediate(() => {
      db.prepare('INSERT INTO t (v) VALUES (?)').run('x');
      const inside = db.deferred(() => db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number });
      assert.equal(inside.n, 1);
    });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('close 幂等；关闭后访问报可解释错误', () => {
  const dir = tempDir('db-close');
  const db = openDatabase({ file: join(dir, 'agker.db') });
  db.close();
  db.close();
  assert.throws(
    () => db.prepare('SELECT 1'),
    (error: unknown) => error instanceof AgkerError && error.code === 'AGKER_INTERNAL' && error.hint !== '',
  );
  rmSync(dir, { recursive: true, force: true });
});

test('打开失败映射为 AGKER_DB_OPEN_FAILED 并带下一步提示', () => {
  const dir = tempDir('db-openfail');
  try {
    // 指向一个目录：SQLite 无法把它当数据库文件打开。
    assert.throws(
      () => openDatabase({ file: dir }),
      (error: unknown) => error instanceof AgkerError && error.code === 'AGKER_DB_OPEN_FAILED' && error.hint !== '',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WAL 模式下数据持久化到文件，重开可见', () => {
  const dir = tempDir('db-persist');
  const file = join(dir, 'agker.db');
  const first = openDatabase({ file });
  first.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL) STRICT');
  first.immediate(() => first.prepare('INSERT INTO t (v) VALUES (?)').run('persisted'));
  first.close();

  const second = openDatabase({ file });
  try {
    const row = second.prepare('SELECT v FROM t').get() as { v: string };
    assert.equal(row.v, 'persisted');
  } finally {
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

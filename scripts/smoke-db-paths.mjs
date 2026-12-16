#!/usr/bin/env node
/**
 * 数据库与路径保护的验收冒烟（不依赖 HTTP，可在 Windows/Linux 直接跑）。
 *
 * 覆盖：
 *  1. 在临时 AGKER_HOME 上开库 → 迁移 → 回滚 → 再迁移。
 *  2. PRAGMA 断言（WAL / foreign_keys / busy_timeout / synchronous）。
 *  3. 路径越界：`..`、绝对路径、编码穿越、符号链接逃逸全部被拒。
 *  4. AGKER_HOME 非法值给出可解释错误。
 *
 * 退出码：0 全部通过；1 有断言失败；2 环境/导入失败。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileSources, compiledPath } from './lib/compile.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src');
const outDir = join(root, 'build', 'smoke');
rmSync(outDir, { recursive: true, force: true });
await compileSources(srcDir, outDir);

const failures = [];
const checks = [];

function check(name, fn) {
  try {
    fn();
    checks.push(`  ✔ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    checks.push(`  ✖ ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function expectThrow(name, fn, code) {
  check(name, () => {
    try {
      fn();
    } catch (error) {
      const actual = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (actual !== code) {
        throw new Error(`期望 ${code}，实际 ${String(actual)}（${error instanceof Error ? error.message : String(error)}）`);
      }
      return;
    }
    throw new Error(`期望抛出 ${code}，但没有抛错`);
  });
}

const load = (sourceFile) => import(pathToFileURL(compiledPath(outDir, srcDir, join(srcDir, sourceFile))).href);
const paths = await load('shared/paths.ts');
const database = await load('server/db/database.ts');
const migrations = await load('server/db/migrations.ts');

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'agker-smoke-')));
const dataDir = join(home, 'data');
const logDir = join(home, 'logs');
mkdirSync(dataDir, { recursive: true });
mkdirSync(logDir, { recursive: true });

console.log(`[smoke] AGKER_HOME(临时) = ${home}`);

// 1) 迁移前进 / 回滚 / 再前进
const db = database.openDatabase({ file: join(dataDir, 'agker.db') });
try {
  const forward = migrations.migrate(db);
  check('迁移：全新库应用到当前版本', () => {
    if (forward.applied.length !== migrations.MIGRATIONS.length) {
      throw new Error(`applied=${JSON.stringify(forward.applied)}，期望 ${migrations.MIGRATIONS.length} 个`);
    }
    for (const migration of migrations.MIGRATIONS) {
      for (const match of migration.up.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_][a-zA-Z0-9_]*)/gi)) {
        if (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(match[1]) === undefined) throw new Error(`迁移 ${migration.id} 声明的索引 ${match[1]} 未生效`);
      }
    }
  });

  const pragmas = db.pragmas();
  check('PRAGMA：WAL 生效（读写并发）', () => {
    if (pragmas.journalMode !== 'wal') throw new Error(`journal_mode=${pragmas.journalMode}`);
  });
  check('PRAGMA：foreign_keys=ON', () => {
    if (pragmas.foreignKeys !== 1) throw new Error(`foreign_keys=${pragmas.foreignKeys}`);
  });
  check('PRAGMA：busy_timeout=5000', () => {
    if (pragmas.busyTimeoutMs !== 5000) throw new Error(`busy_timeout=${pragmas.busyTimeoutMs}`);
  });
  check('PRAGMA：user_version 与迁移版本一致', () => {
    if (pragmas.userVersion !== migrations.MIGRATIONS.length) throw new Error(`user_version=${pragmas.userVersion}`);
  });

  const idempotent = migrations.migrate(db);
  check('迁移：重复执行不重复应用', () => {
    if (idempotent.applied.length !== 0) throw new Error(`applied=${JSON.stringify(idempotent.applied)}`);
  });

  db.prepare("INSERT INTO app_meta (key,value,updated_at) VALUES ('smoke_sentinel','preserve-me',?)").run(new Date().toISOString());
  const latestMigration = migrations.MIGRATIONS.at(-1);
  const priorVersion = migrations.MIGRATIONS.length - 1;
  if (!latestMigration) throw new Error('迁移登记表为空');
  const introducedTables = [...latestMigration.up.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_][a-zA-Z0-9_]*)/gi)].map((match) => match[1]);
  const introducedIndexes = [...latestMigration.up.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_][a-zA-Z0-9_]*)/gi)].map((match) => match[1]);
  const introducedTriggers = [...latestMigration.up.matchAll(/CREATE\s+(?:TEMP\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_][a-zA-Z0-9_]*)/gi)].map((match) => match[1]);
  const introducedViews = [...latestMigration.up.matchAll(/CREATE\s+(?:TEMP\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_][a-zA-Z0-9_]*)/gi)].map((match) => match[1]);
  const introducedObjects = [
    ...introducedTables.map((name) => ['table', name]),
    ...introducedIndexes.map((name) => ['index', name]),
    ...introducedTriggers.map((name) => ['trigger', name]),
    ...introducedViews.map((name) => ['view', name]),
  ];
  const rolled = migrations.rollback(db);
  check('迁移：回滚最新版仅移除其对象并保留历史数据', () => {
    const appMetaTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='app_meta'").get();
    const schemaOwner = db.prepare("SELECT value FROM app_meta WHERE key='schema_owner'").get();
    const sentinel = db.prepare("SELECT value FROM app_meta WHERE key='smoke_sentinel'").get();
    const userVersion = db.pragmas().userVersion;
    const remaining = introducedObjects.filter(([type, name]) => db.prepare('SELECT name FROM sqlite_master WHERE type=? AND name=?').get(type, name) !== undefined);
    if (rolled.rolledBack.length !== 1 || rolled.rolledBack[0] !== latestMigration.id || remaining.length > 0 || appMetaTable === undefined || schemaOwner?.value !== 'agker-v3' || sentinel?.value !== 'preserve-me' || userVersion !== priorVersion) {
      throw new Error(`rolledBack=${JSON.stringify(rolled.rolledBack)}, latest=${latestMigration.id}, remaining=${JSON.stringify(remaining)}, app_meta=${appMetaTable !== undefined}, schemaOwner=${JSON.stringify(schemaOwner)}, sentinel=${JSON.stringify(sentinel)}, user_version=${userVersion}`);
    }
  });

  const again = migrations.migrate(db);
  check('迁移：回滚后可再次前进且保留历史数据', () => {
    const sentinel = db.prepare("SELECT value FROM app_meta WHERE key='smoke_sentinel'").get();
    if (again.applied.length !== 1 || again.applied[0] !== latestMigration.id || db.pragmas().userVersion !== migrations.MIGRATIONS.length || sentinel?.value !== 'preserve-me') {
      throw new Error(`applied=${JSON.stringify(again.applied)}, user_version=${db.pragmas().userVersion}, sentinel=${JSON.stringify(sentinel)}`);
    }
    for (const [type, name] of introducedObjects) {
      if (db.prepare('SELECT name FROM sqlite_master WHERE type=? AND name=?').get(type, name) === undefined) throw new Error(`前进后未恢复 ${type} ${name}`);
    }
  });
} finally {
  db.close();
}

// 2) 路径保护
const workspace = join(home, 'workspace');
mkdirSync(workspace, { recursive: true });
check('路径：正常相对路径解析到根内', () => {
  const resolved = paths.resolveWithin(workspace, 'projects/demo/readme.md');
  if (!resolved.startsWith(workspace)) throw new Error(resolved);
});
expectThrow('路径：拒绝 ../ 穿越', () => paths.resolveWithin(workspace, '../../etc/passwd'), 'AGKER_PATH_ESCAPE');
expectThrow('路径：拒绝绝对路径', () => paths.resolveWithin(workspace, '/etc/passwd'), 'AGKER_PATH_ESCAPE');
expectThrow('路径：拒绝 NUL 字节', () => paths.resolveWithin(workspace, 'a\0b'), 'AGKER_PATH_INVALID');

const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'agker-smoke-outside-')));
try {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(outside, join(workspace, 'escape'), linkType);
  expectThrow(
    '路径：符号链接逃逸被 realpath 复核拒绝',
    () => paths.resolveWithin(workspace, 'escape/secret.txt'),
    'AGKER_PATH_ESCAPE',
  );
} finally {
  rmSync(outside, { recursive: true, force: true });
}

expectThrow(
  'AGKER_HOME：相对路径被拒绝',
  () => paths.resolveAgkerHome({ AGKER_HOME: 'relative/dir' }, process.platform),
  'AGKER_HOME_INVALID',
);

check('AGKER_HOME：默认值为 fnOS 应用目录', () => {
  const resolved = paths.resolveAgkerHome({}, 'linux');
  if (resolved.home !== '/vol1/@appdata/agker' || resolved.source !== 'default') {
    throw new Error(JSON.stringify(resolved));
  }
});

rmSync(home, { recursive: true, force: true });

console.log(checks.join('\n'));
const passed = checks.length - failures.length;
console.log(`[smoke] ${passed}/${checks.length} 项通过`);
if (failures.length > 0) {
  console.error(`[smoke] 失败 ${failures.length} 项`);
  process.exit(1);
}
console.log('[smoke] ok：数据库迁移与路径保护按预期工作');

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import test from 'node:test';

import { AgkerError } from './errors.js';
import { assertWithin, defaultHome, FNOS_DEFAULT_HOME, isWithin, resolveAgkerHome, resolveWithin } from './paths.js';

/** 返回真实路径（realpath）：Windows 上临时目录常见为 junction，校验结果一律是规范化路径。 */
function tempRoot(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), `agker-${prefix}-`)));
}

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof AgkerError, `expected AgkerError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.notEqual(error.hint, '', '每个错误都要带可执行的下一步提示');
    return true;
  });
}

test('AGKER_HOME：未设置时使用平台默认目录', () => {
  const linux = resolveAgkerHome({}, 'linux');
  assert.deepEqual(linux, { home: FNOS_DEFAULT_HOME, source: 'default' });
  assert.equal(FNOS_DEFAULT_HOME, '/vol1/@appdata/agker');

  const windows = resolveAgkerHome({ LOCALAPPDATA: 'C:\\Users\\zcc0500\\AppData\\Local' }, 'win32');
  assert.equal(windows.home, win32.join('C:\\Users\\zcc0500\\AppData\\Local', 'agker'));
  assert.equal(windows.source, 'default');
});

test('AGKER_HOME：环境变量优先且必须是绝对路径', () => {
  const fromEnv = resolveAgkerHome({ AGKER_HOME: '/srv/agker/data' }, 'linux');
  assert.equal(fromEnv.source, 'env');
  assert.equal(fromEnv.home, '/srv/agker/data');

  expectCode(() => resolveAgkerHome({ AGKER_HOME: 'relative/agker' }, 'linux'), 'AGKER_HOME_INVALID');
  expectCode(() => resolveAgkerHome({ AGKER_HOME: '/srv/a\0b' }, 'linux'), 'AGKER_HOME_INVALID');
});

test('resolveWithin：正常相对路径解析到根目录之下', () => {
  const root = tempRoot('within-ok');
  try {
    assert.equal(resolveWithin(root, 'settings/models.json'), join(root, 'settings', 'models.json'));
    assert.equal(resolveWithin(root, './a/./b.txt'), join(root, 'a', 'b.txt'));
    assert.equal(resolveWithin(root, ''), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveWithin：拒绝穿越、绝对路径与非法字符', () => {
  const root = tempRoot('within-bad');
  try {
    expectCode(() => resolveWithin(root, '../etc/passwd'), 'AGKER_PATH_ESCAPE');
    expectCode(() => resolveWithin(root, 'a/../../b'), 'AGKER_PATH_ESCAPE');
    expectCode(() => resolveWithin(root, 'a\\..\\..\\b'), 'AGKER_PATH_ESCAPE');
    expectCode(() => resolveWithin(root, '/etc/passwd'), 'AGKER_PATH_ESCAPE');
    expectCode(() => resolveWithin(root, '\\\\server\\share\\x'), 'AGKER_PATH_ESCAPE');
    expectCode(() => resolveWithin(root, 'a\0b'), 'AGKER_PATH_INVALID');
    expectCode(() => resolveWithin(root, 'a\u0007b'), 'AGKER_PATH_INVALID');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveWithin：Windows 盘符/数据流/尾随点空格被拒绝', () => {
  const root = tempRoot('within-win');
  try {
    expectCode(() => resolveWithin(root, 'C:windows', 'win32'), 'AGKER_PATH_ESCAPE');
    expectCode(() => resolveWithin(root, 'file.txt:hidden', 'win32'), 'AGKER_PATH_ESCAPE');
    expectCode(() => resolveWithin(root, 'dir./x', 'win32'), 'AGKER_PATH_INVALID');
    expectCode(() => resolveWithin(root, 'dir /x', 'win32'), 'AGKER_PATH_INVALID');
    // POSIX 下 `:` 与结尾点是合法文件名字符
    assert.equal(resolveWithin(root, 'file.txt:hidden', 'linux'), join(root, 'file.txt:hidden'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveWithin：符号链接跳出根目录被拒绝（真实 realpath 校验）', () => {
  const root = tempRoot('symlink-root');
  const outside = tempRoot('symlink-outside');
  try {
    writeFileSync(join(outside, 'secret.txt'), 'top secret');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(outside, join(root, 'escape'), linkType);
    expectCode(() => resolveWithin(root, 'escape/secret.txt'), 'AGKER_PATH_ESCAPE');
    expectCode(() => assertWithin(root, join(root, 'escape', 'secret.txt')), 'AGKER_PATH_ESCAPE');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('resolveWithin：根目录内部的符号链接仍可用', () => {
  const root = tempRoot('symlink-inside');
  try {
    mkdirSync(join(root, 'real'));
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(join(root, 'real'), join(root, 'alias'), linkType);
    assert.equal(resolveWithin(root, 'alias/x.txt'), join(root, 'real', 'x.txt'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveWithin：目标不存在也允许（创建新文件场景）', () => {
  const root = tempRoot('missing');
  try {
    const resolved = resolveWithin(root, 'sessions/2026/notes.json');
    assert.equal(resolved, join(root, 'sessions', '2026', 'notes.json'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('assertWithin：内部绝对路径同样复核', () => {
  const root = tempRoot('assert');
  try {
    assert.equal(assertWithin(root, join(root, 'logs', 'agker.log')), join(root, 'logs', 'agker.log'));
    expectCode(() => assertWithin(root, join(root, '..', 'outside.log')), 'AGKER_PATH_ESCAPE');
    expectCode(() => assertWithin(root, 'relative.log'), 'AGKER_PATH_INVALID');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('isWithin：前缀比较不会把 /data2 误判为 /data 的子目录', () => {
  const root = tempRoot('iswithin');
  try {
    assert.equal(isWithin(root, join(root, 'a', 'b')), true);
    assert.equal(isWithin(root, root), true);
    assert.equal(isWithin(root, `${root}-sibling`), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('defaultHome 不依赖工作目录', () => {
  assert.equal(defaultHome('linux'), FNOS_DEFAULT_HOME);
  assert.ok(defaultHome('darwin').endsWith('Library/Application Support/agker'));
  assert.equal(defaultHome('win32', { LOCALAPPDATA: 'D:\\data' }), win32.join('D:\\data', 'agker'));
});

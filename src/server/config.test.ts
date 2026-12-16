import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { AgkerError } from '../shared/errors.js';
import { DEFAULT_HOST, DEFAULT_PORT, parseHost, parsePort, readServerConfig } from './config.js';

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof AgkerError, `expected AgkerError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.notEqual(error.hint, '');
    return true;
  });
}

test('parsePort：默认值、边界与非法输入', () => {
  assert.equal(parsePort(undefined, DEFAULT_PORT), DEFAULT_PORT);
  assert.equal(parsePort('', DEFAULT_PORT), DEFAULT_PORT);
  assert.equal(parsePort('4790', DEFAULT_PORT), 4790);
  assert.equal(parsePort('1', DEFAULT_PORT), 1);
  assert.equal(parsePort('65535', DEFAULT_PORT), 65535);
  for (const bad of ['0', '65536', '-1', 'abc', '80.5', ' 80', '8 0', '0x10']) {
    expectCode(() => parsePort(bad, DEFAULT_PORT), 'AGKER_CONFIG_INVALID');
  }
});

test('parseHost：默认 loopback，非法地址报可解释错误', () => {
  assert.equal(parseHost(undefined, DEFAULT_HOST), DEFAULT_HOST);
  assert.equal(DEFAULT_HOST, '127.0.0.1', '安全默认：只监听回环');
  assert.equal(parseHost('0.0.0.0', DEFAULT_HOST), '0.0.0.0');
  assert.equal(parseHost('::1', DEFAULT_HOST), '::1');
  expectCode(() => parseHost('127.0.0.1; rm -rf /', DEFAULT_HOST), 'AGKER_CONFIG_INVALID');
});

test('readServerConfig：AGKER_HOME 派生出 data/logs/db 路径', () => {
  const config = readServerConfig({ AGKER_HOME: '/srv/agker', AGKER_PORT: '4790' }, 'linux');
  assert.equal(config.home, '/srv/agker');
  assert.equal(config.homeSource, 'env');
  assert.equal(config.port, 4790);
  assert.equal(config.host, DEFAULT_HOST);
  assert.equal(config.dbFile, join('/srv/agker', 'data', 'agker.db'));
  assert.equal(config.logDir, join('/srv/agker', 'logs'));
  assert.equal(config.publicDir, null);
  assert.equal(config.packaged, false);
});

test('readServerConfig：默认 AGKER_HOME 为 fnOS 应用目录', () => {
  const config = readServerConfig({}, 'linux');
  assert.equal(config.home, '/vol1/@appdata/agker');
  assert.equal(config.homeSource, 'default');
});

test('readServerConfig：AGKER_PUBLIC 必须是绝对路径', () => {
  const ok = readServerConfig({ AGKER_HOME: '/srv/agker', AGKER_PUBLIC: '/opt/agker/web' }, 'linux');
  assert.equal(ok.publicDir, '/opt/agker/web');
  expectCode(
    () => readServerConfig({ AGKER_HOME: '/srv/agker', AGKER_PUBLIC: 'web/dist' }, 'linux'),
    'AGKER_CONFIG_INVALID',
  );
});

test('readServerConfig：AGKER_PACKAGED 标记来自安装包', () => {
  assert.equal(readServerConfig({ AGKER_HOME: '/srv/agker', AGKER_PACKAGED: '1' }, 'linux').packaged, true);
  assert.equal(readServerConfig({ AGKER_HOME: '/srv/agker', AGKER_PACKAGED: '0' }, 'linux').packaged, false);
});

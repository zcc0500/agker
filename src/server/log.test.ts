import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLogger } from './log.js';

test('日志：一行一条 JSON，含时间与级别', () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: 'info',
    sink: (line) => lines.push(line),
    now: () => new Date('2026-01-02T03:04:05.000Z'),
  });
  logger.info('server.listening', { port: 4790 });
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0] as string) as Record<string, unknown>;
  assert.equal(entry['t'], '2026-01-02T03:04:05.000Z');
  assert.equal(entry['level'], 'info');
  assert.equal(entry['msg'], 'server.listening');
  assert.equal(entry['port'], 4790);
});

test('日志：级别过滤与 child 绑定字段', () => {
  const lines: string[] = [];
  const logger = createLogger({ level: 'warn', sink: (line) => lines.push(line) });
  logger.debug('skipped');
  logger.info('skipped-too');
  logger.child({ mod: 'db' }).warn('db.slow', { ms: 120 });
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0] as string) as Record<string, unknown>;
  assert.equal(entry['level'], 'warn');
  assert.equal(entry['mod'], 'db');
  assert.equal(entry['ms'], 120);
});

test('日志：无法序列化的字段不会让业务崩溃', () => {
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line) });
  const circular: Record<string, unknown> = {};
  circular['self'] = circular;
  logger.info('circular', circular);
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0] as string) as Record<string, unknown>;
  assert.equal(entry['log_error'], 'unserializable fields');
});

test('日志：配置了 logDir 时同时落盘', () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agker-log-')));
  try {
    const logger = createLogger({ logDir: dir, sink: () => {} });
    assert.equal(logger.file, join(dir, 'agker.log'));
    logger.info('to-file', { a: 1 });
    const content = readFileSync(join(dir, 'agker.log'), 'utf8');
    assert.match(content, /"msg":"to-file"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

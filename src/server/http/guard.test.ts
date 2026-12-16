import assert from 'node:assert/strict';
import test from 'node:test';

import { ACCESS_TOKEN_HEADER, authorizeRequest, headerValue, isLoopbackAddress } from './guard.js';

test('isLoopbackAddress：识别 IPv4/IPv6 回环与映射地址', () => {
  for (const address of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1', '[::1]']) {
    assert.equal(isLoopbackAddress(address), true, `${address} 应算回环`);
  }
  for (const address of ['10.0.0.5', '192.168.1.1', '::ffff:10.0.0.5', '172.16.0.1', '', undefined, 'not-an-ip']) {
    assert.equal(isLoopbackAddress(address), false, `${String(address)} 不应算回环`);
  }
});

test('未配置口令：只放行回环，其余一律拒绝（不静默放行）', () => {
  assert.deepEqual(authorizeRequest({ remoteAddress: '127.0.0.1', headers: {}, accessToken: null }), {
    allowed: true,
    reason: 'loopback',
  });
  const denied = authorizeRequest({ remoteAddress: '192.168.1.20', headers: {}, accessToken: null });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'non-loopback');
});

test('已配置口令：必须带对 token，连回环也要带', () => {
  const token = 'correct-horse-battery-staple';
  assert.deepEqual(
    authorizeRequest({ remoteAddress: '127.0.0.1', headers: { [ACCESS_TOKEN_HEADER]: token }, accessToken: token }),
    { allowed: true, reason: 'token' },
  );
  assert.equal(
    authorizeRequest({ remoteAddress: '127.0.0.1', headers: {}, accessToken: token }).reason,
    'token-missing',
    '设置口令后不允许回环免验证',
  );
  assert.equal(
    authorizeRequest({ remoteAddress: '10.0.0.5', headers: { [ACCESS_TOKEN_HEADER]: 'wrong' }, accessToken: token }).reason,
    'token-mismatch',
  );
  assert.equal(
    authorizeRequest({ remoteAddress: '10.0.0.5', headers: { [ACCESS_TOKEN_HEADER]: `${token}x` }, accessToken: token })
      .allowed,
    false,
    '长度不同的 token 必须拒绝',
  );
});

test('headerValue：数组头取首值，缺失返回 null', () => {
  assert.equal(headerValue({ 'x-a': 'v' }, 'x-a'), 'v');
  assert.equal(headerValue({ 'x-a': ['first', 'second'] }, 'x-a'), 'first');
  assert.equal(headerValue({}, 'x-a'), null);
  assert.equal(headerValue({ 'x-a': [] }, 'x-a'), null);
});

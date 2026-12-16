/**
 * 基座的访问控制最小实现（**不是**最终的用户认证）。
 *
 * 规则（默认安全，不静默放行）：
 *  - 未配置 AGKER_ACCESS_TOKEN：只允许回环地址访问 /api 与 /ws；其他来源一律 401。
 *  - 已配置 AGKER_ACCESS_TOKEN：必须带 `X-Agker-Token` 且常量时间比较通过；
 *    即便来自回环也不放行（运维显式设了口令，就按口令来）。
 *  - /health 永远开放：NAS 的应用中心与安装/升级脚本靠它判断存活。
 *
 * 说明：用户口令（首启向导）与设备会话由设置模块在数据库里实现，
 * 本模块只提供「不会误伤回环、又不会默认裸奔」的基座边界。
 */

import { timingSafeEqual } from 'node:crypto';

export const ACCESS_TOKEN_HEADER = 'x-agker-token';

export type AuthReason = 'loopback' | 'token' | 'token-missing' | 'token-mismatch' | 'non-loopback';

export interface AuthDecision {
  allowed: boolean;
  reason: AuthReason;
}

export interface AuthInput {
  remoteAddress: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  /** 服务端配置的访问口令；null/空表示未配置。 */
  accessToken: string | null;
}

export function authorizeRequest(input: AuthInput): AuthDecision {
  const loopback = isLoopbackAddress(input.remoteAddress);
  const token = input.accessToken;
  if (token !== null && token !== '') {
    const provided = headerValue(input.headers, ACCESS_TOKEN_HEADER);
    if (provided === null || provided === '') {
      return { allowed: false, reason: 'token-missing' };
    }
    return constantTimeEquals(provided, token) ? { allowed: true, reason: 'token' } : { allowed: false, reason: 'token-mismatch' };
  }
  return loopback ? { allowed: true, reason: 'loopback' } : { allowed: false, reason: 'non-loopback' };
}

/** `::ffff:127.0.0.1`、`127.0.0.1`、`::1` 都算回环；空值一律当作不可信。 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined || address === '') {
    return false;
  }
  const normalized = address.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (normalized === '::1' || normalized === '::ffff:127.0.0.1') {
    return true;
  }
  const mapped = normalized.startsWith('::ffff:') ? normalized.slice('::ffff:'.length) : normalized;
  const parts = mapped.split('.');
  if (parts.length !== 4) {
    return false;
  }
  return parts[0] === '127' && parts.every((part) => /^[0-9]{1,3}$/.test(part) && Number(part) <= 255);
}

export function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const raw = headers[name];
  if (raw === undefined) {
    return null;
  }
  return Array.isArray(raw) ? (raw[0] ?? null) : raw;
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) {
    // 仍然做一次比较，避免长度差异变成明显的时序分支。
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

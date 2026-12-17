/**
 * 统一错误类型：v3 的原则是「错误可解释、可恢复」。
 * 每个错误都带稳定的机器可读 code 与一句「下一步做什么」（hint），
 * 前端只按 code 分支，不解析 message 文本。
 */

export type AgkerErrorCode =
  | 'AGKER_CONFIG_INVALID'
  | 'AGKER_HOME_INVALID'
  | 'AGKER_PATH_INVALID'
  | 'AGKER_PATH_ESCAPE'
  | 'AGKER_DB_OPEN_FAILED'
  | 'AGKER_DB_SCHEMA_AHEAD'
  | 'AGKER_DB_MIGRATION_FAILED'
  | 'AGKER_HTTP_BAD_REQUEST'
  | 'AGKER_HTTP_UNAUTHORIZED'
  | 'AGKER_HTTP_NOT_FOUND'
  | 'AGKER_HTTP_INTERNAL'
  | 'AGKER_RESOURCE_REQUIRED'
  | 'AGKER_PROTOCOL_MISMATCH'
  | 'AGKER_AUTH_REQUIRED'
  | 'AGKER_AUTH_FORBIDDEN'
  | 'AGKER_CSRF_REJECTED'
  | 'AGKER_IDEMPOTENCY_CONFLICT'
  | 'AGKER_STATE_CONFLICT'
  | 'AGKER_TASK_EXECUTION_REQUIRED'
  | 'AGKER_SQUAD_FINISH_BLOCKED'
  | 'AGKER_LOG_WINDOW_EXCEEDED'
  | 'AGKER_PROVIDER_UNAVAILABLE'
  | 'AGKER_PROVIDER_SECRET_UNAVAILABLE'
  | 'AGKER_PROVIDER_IN_USE'
  | 'AGKER_TEMPLATE_IN_USE'
  | 'AGKER_ROUTE_MISSING'
  | 'AGKER_AGENT_NOT_READY'
  | 'AGKER_NPM_INSTALL_FAILED'
  | 'AGKER_INTERNAL';

export interface AgkerErrorOptions {
  /** 面向用户的中文下一步动作，例如「检查 AGKER_HOME 是否指向可写目录」。 */
  hint?: string;
  /** HTTP 映射；内部错误不对外暴露细节时保持 500。 */
  status?: number;
  cause?: unknown;
  details?: Record<string, unknown>;
}

export class AgkerError extends Error {
  readonly code: AgkerErrorCode;
  readonly hint: string;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(code: AgkerErrorCode, message: string, options: AgkerErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AgkerError';
    this.code = code;
    this.hint = options.hint ?? '';
    this.status = options.status ?? defaultStatus(code);
    this.details = options.details ?? {};
  }

  toJSON(): { code: AgkerErrorCode; message: string; hint: string; details: Record<string, unknown> } {
    return { code: this.code, message: this.message, hint: this.hint, details: this.details };
  }
}

function defaultStatus(code: AgkerErrorCode): number {
  switch (code) {
    case 'AGKER_HTTP_NOT_FOUND':
    case 'AGKER_RESOURCE_REQUIRED':
      return 404;
    case 'AGKER_HTTP_UNAUTHORIZED':
    case 'AGKER_AUTH_REQUIRED':
      return 401;
    case 'AGKER_AUTH_FORBIDDEN':
      return 403;
    case 'AGKER_IDEMPOTENCY_CONFLICT':
    case 'AGKER_STATE_CONFLICT':
    case 'AGKER_PROVIDER_IN_USE':
    case 'AGKER_TEMPLATE_IN_USE':
    case 'AGKER_ROUTE_MISSING':
    case 'AGKER_AGENT_NOT_READY':
    case 'AGKER_TASK_EXECUTION_REQUIRED':
    case 'AGKER_SQUAD_FINISH_BLOCKED':
      return 409;
    case 'AGKER_HTTP_BAD_REQUEST':
    case 'AGKER_PROTOCOL_MISMATCH':
    case 'AGKER_CSRF_REJECTED':
    case 'AGKER_PATH_INVALID':
    case 'AGKER_PATH_ESCAPE':
      return 400;
    case 'AGKER_CONFIG_INVALID':
    case 'AGKER_HOME_INVALID':
    case 'AGKER_DB_OPEN_FAILED':
    case 'AGKER_DB_SCHEMA_AHEAD':
    case 'AGKER_DB_MIGRATION_FAILED':
    case 'AGKER_HTTP_INTERNAL':
    case 'AGKER_PROVIDER_UNAVAILABLE':
    case 'AGKER_PROVIDER_SECRET_UNAVAILABLE':
    case 'AGKER_NPM_INSTALL_FAILED':
    case 'AGKER_INTERNAL':
    case 'AGKER_LOG_WINDOW_EXCEEDED':
      return 500;
  }
}

export function isAgkerError(value: unknown): value is AgkerError {
  return value instanceof AgkerError;
}

/** 日志/CLI 用的一行摘要，保留原始错误的 stack 由调用方决定是否输出。 */
export function describeError(error: unknown): string {
  if (isAgkerError(error)) {
    return error.hint === '' ? `${error.code}: ${error.message}` : `${error.code}: ${error.message} → ${error.hint}`;
  }
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

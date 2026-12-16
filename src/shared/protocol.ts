/** 前后端共享的 WS 协议帧定义（基座版本，只含握手与心跳）。 */

export const PROTOCOL_VERSION = 1;

export interface ServerReadyFrame {
  type: 'server.ready';
  payload: {
    protocol: number;
    version: string;
    startedAt: string;
  };
}

export interface PongFrame {
  type: 'pong';
  payload: { at: string };
}

export interface ErrorFrame {
  type: 'error';
  payload: { code: string; message: string; hint?: string };
}

/** 基座自检用：把客户端帧原样回显，方便排查代理/反代是否改动帧。 */
export interface EchoFrame {
  type: 'echo';
  payload: unknown;
}

export type ServerFrame = ServerReadyFrame | PongFrame | ErrorFrame | EchoFrame;

export type ClientFrame = { type: 'ping' } | { type: 'echo'; payload?: unknown };

/** 未知帧一律回 error 帧，不静默忽略（fail-closed 的可见化）。 */
export function isClientFrame(value: unknown): value is ClientFrame {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  return type === 'ping' || type === 'echo';
}

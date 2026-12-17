/** 前后端共享的 RPC 与事件通道协议。 */

export const PROTOCOL_VERSION = 2;

export type TaskStatus = 'draft' | 'in_progress' | 'pending_review' | 'accepted' | 'needs_rework' | 'completed';
export interface TaskStateEventPayload { taskId: string; status: TaskStatus; revision: number; action: string }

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

export interface EventFrame {
  type: 'event';
  protocol: number;
  seq: number;
  at: string;
  name: string;
  aggregate: { kind: string; id: string };
  aggregateSeq: number;
  epoch: number;
  topic: string;
  payload: unknown;
}

export type ServerFrame = ServerReadyFrame | PongFrame | ErrorFrame | EventFrame | {
  type: 'resync-required'; protocol: number; reason: 'window-exceeded'; snapshot: 'chat.get';
};

export type ClientFrame = { type: 'ping' } | { type: 'unsubscribe'; topics: string[] } | { type: 'hello'; protocol: number; since?: number; topics?: string[] };

/** 未知帧或不合规游标一律拒绝，避免客户端误以为订阅成功。 */
export function isClientFrame(value: unknown): value is ClientFrame {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as { type?: unknown; protocol?: unknown; since?: unknown; topics?: unknown };
  if (frame.type === 'ping') return true;
  if (frame.type === 'unsubscribe') return Array.isArray(frame.topics) && frame.topics.every((topic) => typeof topic === 'string');
  return frame.type === 'hello' && frame.protocol === PROTOCOL_VERSION &&
    (frame.since === undefined || (Number.isSafeInteger(frame.since) && Number(frame.since) >= 0)) &&
    (frame.topics === undefined || (Array.isArray(frame.topics) && frame.topics.every((topic) => typeof topic === 'string')));
}

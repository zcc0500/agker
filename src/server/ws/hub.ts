/**
 * WS 传输基座：只负责「连上、心跳、未知帧可见化、优雅关闭」。
 * 业务事件（会话流式输出、任务/团队进度）由后续模块在 EventHub 上挂 subscribe/broadcast。
 */

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import { WebSocket, WebSocketServer } from 'ws';

import { PROTOCOL_VERSION, isClientFrame, type ServerFrame } from '../../shared/protocol.js';
import type { Logger } from '../log.js';

export interface EventHubOptions {
  version: string;
  startedAt: string;
  heartbeatMs?: number;
  logger?: Logger;
}

interface TrackedSocket extends WebSocket {
  isAlive?: boolean;
}

export class EventHub {
  readonly #wss: WebSocketServer;
  readonly #clients = new Set<TrackedSocket>();
  readonly #heartbeat: NodeJS.Timeout;
  readonly #version: string;
  readonly #startedAt: string;
  readonly #logger: Logger | undefined;

  constructor(options: EventHubOptions) {
    this.#version = options.version;
    this.#startedAt = options.startedAt;
    this.#logger = options.logger;
    this.#wss = new WebSocketServer({ noServer: true, clientTracking: false });
    this.#wss.on('connection', (socket) => this.#onConnection(socket as TrackedSocket));
    const heartbeatMs = options.heartbeatMs ?? 25000;
    this.#heartbeat = setInterval(() => this.#sweep(), heartbeatMs);
    this.#heartbeat.unref?.();
  }

  get clientCount(): number {
    return this.#clients.size;
  }

  /** HTTP upgrade 入口：鉴权由调用方在 upgrade 事件里完成。 */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      this.#wss.emit('connection', ws, req);
    });
  }

  broadcast(frame: ServerFrame): number {
    const text = JSON.stringify(frame);
    let sent = 0;
    for (const client of this.#clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(text);
        sent += 1;
      }
    }
    return sent;
  }

  async close(): Promise<void> {
    clearInterval(this.#heartbeat);
    for (const client of this.#clients) {
      try {
        client.close(1001, 'server shutting down');
      } catch {
        client.terminate();
      }
    }
    this.#clients.clear();
    await new Promise<void>((resolve) => {
      this.#wss.close(() => resolve());
    });
  }

  #onConnection(socket: TrackedSocket): void {
    socket.isAlive = true;
    this.#clients.add(socket);
    socket.on('pong', () => {
      socket.isAlive = true;
    });
    socket.on('close', () => {
      this.#clients.delete(socket);
      this.#logger?.debug('ws.closed', { clients: this.#clients.size });
    });
    socket.on('error', (error: Error) => {
      this.#logger?.warn('ws.error', { message: error.message });
    });
    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
      const text = Array.isArray(raw) ? Buffer.concat(raw).toString('utf8') : Buffer.from(raw as ArrayBuffer).toString('utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        socket.send(
          JSON.stringify({ type: 'error', payload: { code: 'WS_BAD_FRAME', message: '不是合法 JSON 帧' } } satisfies ServerFrame),
        );
        return;
      }
      if (!isClientFrame(parsed)) {
        // 未知帧必须可见地失败，不允许静默丢弃（否则前端会以为订阅成功）。
        socket.send(
          JSON.stringify({
            type: 'error',
            payload: { code: 'WS_UNKNOWN_FRAME', message: '未知的帧类型' },
          } satisfies ServerFrame),
        );
        return;
      }
      if (parsed.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong', payload: { at: new Date().toISOString() } } satisfies ServerFrame));
        return;
      }
      socket.send(JSON.stringify({ type: 'echo', payload: parsed.payload ?? null } satisfies ServerFrame));
    });

    const ready: ServerFrame = {
      type: 'server.ready',
      payload: { protocol: PROTOCOL_VERSION, version: this.#version, startedAt: this.#startedAt },
    };
    socket.send(JSON.stringify(ready));
    this.#logger?.debug('ws.connected', { clients: this.#clients.size });
  }

  #sweep(): void {
    for (const client of this.#clients) {
      if (client.isAlive === false) {
        client.terminate();
        this.#clients.delete(client);
        continue;
      }
      client.isAlive = false;
      try {
        client.ping();
      } catch {
        client.terminate();
      }
    }
  }
}

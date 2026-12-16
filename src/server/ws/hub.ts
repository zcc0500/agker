/**
 * WS 传输基座：只负责「连上、心跳、未知帧可见化、优雅关闭」。
 * 业务事件（会话流式输出、任务/团队进度）由后续模块在 EventHub 上挂 subscribe/broadcast。
 */

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import { WebSocket, WebSocketServer } from 'ws';

import { PROTOCOL_VERSION, isClientFrame, type ServerFrame } from '../../shared/protocol.js';
import type { Logger } from '../log.js';
import type { AgkerDatabase } from '../db/database.js';
import type { EventRecord } from '../rpc.js';

export interface EventHubOptions {
  version: string;
  startedAt: string;
  heartbeatMs?: number;
  logger?: Logger;
  db: AgkerDatabase;
  eventWindow?: number;
}

interface TrackedSocket extends WebSocket {
  isAlive?: boolean;
  sessionId?: string;
  topics?: Set<string>;
  subscribed?: boolean;
  lastSeq?: number;
}

export class EventHub {
  readonly #wss: WebSocketServer;
  readonly #clients = new Set<TrackedSocket>();
  readonly #heartbeat: NodeJS.Timeout;
  readonly #version: string;
  readonly #startedAt: string;
  readonly #logger: Logger | undefined;
  readonly #db: AgkerDatabase;
  readonly #window: number;

  constructor(options: EventHubOptions) {
    this.#version = options.version;
    this.#startedAt = options.startedAt;
    this.#logger = options.logger;
    this.#db = options.db;
    this.#window = options.eventWindow ?? 20_000;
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
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, sessionId: string): void {
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      (ws as TrackedSocket & { sessionId?: string }).sessionId = sessionId;
      this.#wss.emit('connection', ws, req);
    });
  }

  broadcastEvents(events: EventRecord[]): number {
    let count = 0;
    for (const event of events) {
      count += this.broadcast({ type: 'event', protocol: PROTOCOL_VERSION, seq: event.seq, at: event.at, name: event.name,
        aggregate: { kind: event.aggregateKind, id: event.aggregateId }, aggregateSeq: event.aggregateSeq, epoch: event.epoch,
        topic: event.topic, payload: event.payload });
    }
    this.#prune();
    return count;
  }

  broadcast(frame: ServerFrame): number {
    const text = JSON.stringify(frame);
    let sent = 0;
    for (const client of this.#clients) {
      if (client.readyState === WebSocket.OPEN && (!('topic' in frame) || (client.subscribed === true && (client.topics?.size === 0 || client.topics?.has(String(frame['topic'])))))) {
        client.send(text);
        if ('seq' in frame) client.lastSeq = Math.max(client.lastSeq ?? 0, Number(frame['seq']));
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
      if (socket.sessionId !== 'loopback' && this.#db.prepare('SELECT 1 FROM sessions WHERE id=? AND revoked_at IS NULL').get(socket.sessionId ?? '') === undefined) {
        socket.send(JSON.stringify({ type: 'error', payload: { code: 'AGKER_AUTH_REQUIRED', message: '设备会话已失效，请重新登录' } } satisfies ServerFrame));
        socket.close(1008, 'session revoked');
        return;
      }
      if (parsed.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong', payload: { at: new Date().toISOString() } } satisfies ServerFrame));
        return;
      }
      if (parsed.type === 'hello') {
        if (parsed.protocol !== PROTOCOL_VERSION) {
          socket.send(JSON.stringify({ type: 'error', payload: { code: 'AGKER_PROTOCOL_MISMATCH', message: '客户端协议版本与服务端不匹配', hint: '刷新页面或升级客户端。' } } satisfies ServerFrame));
          return;
        }
        const earliest = Number((this.#db.prepare('SELECT MIN(seq) AS n FROM events').get() as { n: number | null }).n ?? 0);
        const latest = Number((this.#db.prepare("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='events'),0) AS n").get() as { n: number }).n);
        const since = parsed.since ?? 0;
        if ((earliest > 0 && since < earliest - 1) || (earliest === 0 && since < latest)) {
          socket.send(JSON.stringify({ type: 'resync-required', protocol: PROTOCOL_VERSION, reason: 'window-exceeded', snapshot: 'chat.get' } satisfies ServerFrame));
          return;
        }
        const topicSet = new Set(parsed.topics ?? []);
        socket.topics = topicSet;
        const rows = this.#db.prepare('SELECT seq,created_at,name,aggregate_kind,aggregate_id,aggregate_seq,epoch,topic,payload_json FROM events WHERE seq>? ORDER BY seq LIMIT ?').all(since, this.#window) as Array<Record<string, unknown>>;
        for (const row of rows) {
          if (topicSet.size > 0 && !topicSet.has(String(row.topic))) continue;
          socket.send(JSON.stringify({ type: 'event', protocol: PROTOCOL_VERSION, seq: Number(row.seq), at: String(row.created_at), name: String(row.name), aggregate: {kind:String(row.aggregate_kind),id:String(row.aggregate_id)}, aggregateSeq:Number(row.aggregate_seq), epoch:Number(row.epoch), topic:String(row.topic), payload:JSON.parse(String(row.payload_json)) }));
        }
        if (rows.length === this.#window && Number(rows[rows.length-1]?.seq) < latest) { socket.send(JSON.stringify({ type: 'resync-required', protocol: PROTOCOL_VERSION, reason: 'window-exceeded', snapshot: 'chat.get' } satisfies ServerFrame)); return; }
        socket.lastSeq = latest;
        socket.subscribed = true;
      }
      if (parsed.type === 'unsubscribe') {
        for (const topic of parsed.topics) socket.topics?.delete(topic);
      }
    });

    const ready: ServerFrame = {
      type: 'server.ready',
      payload: { protocol: PROTOCOL_VERSION, version: this.#version, startedAt: this.#startedAt },
    };
    socket.send(JSON.stringify(ready));
    this.#logger?.debug('ws.connected', { clients: this.#clients.size });
  }

  #prune(): void {
    this.#db.prepare('DELETE FROM events WHERE seq NOT IN (SELECT seq FROM events ORDER BY seq DESC LIMIT ?)').run(this.#window);
    this.#db.prepare("DELETE FROM events WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')").run();
    this.#db.prepare("DELETE FROM mutation_receipts WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')").run();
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

import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { TLSSocket } from 'node:tls';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AgkerError, isAgkerError } from '../shared/errors.js';
import { PROTOCOL_VERSION } from '../shared/protocol.js';
import type { AgkerDatabase } from './db/database.js';
import { isLoopbackAddress } from './http/guard.js';

const scrypt = (password: string, salt: Buffer, length: number): Promise<Buffer> =>
  new Promise((resolve, reject) => scryptCallback(password, salt, length, { N: PASSWORD_PARAMS.N, r: PASSWORD_PARAMS.r, p: PASSWORD_PARAMS.p, maxmem: 64 * 1024 * 1024 }, (error, key) => error ? reject(error) : resolve(key)));
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const COOKIE = 'agker_session';
const PASSWORD_PARAMS = { N: 1 << 15, r: 8, p: 1, keylen: 64 };
type Session = { id: string; token_hash: Buffer; csrf_token: string; role: string; revoked_at: string | null };
type RpcContext = { req: IncomingMessage; res: ServerResponse; session: Session | null; db: AgkerDatabase; now: () => Date };
type Handler = (params: Record<string, unknown>, ctx: RpcContext) => unknown | Promise<unknown>;

const DEFAULT_SETTINGS: Record<string, { value: unknown; effect: 'immediate' | 'newSession' | 'nextStart' }> = {
  'appearance.theme': { value: 'system', effect: 'immediate' },
  'appearance.fontSize': { value: 'medium', effect: 'immediate' },
  'appearance.language': { value: 'zh-CN', effect: 'immediate' },
  'security.approval.default': { value: 'ask', effect: 'immediate' },
};
const READ_METHODS = new Set(['system.hello', 'auth.status', 'settings.get']);
const PUBLIC_METHODS = new Set(['system.hello', 'auth.status']);
const MUTATING_METHODS = new Set(['auth.password.set', 'auth.login', 'auth.logout', 'auth.sessions.revoke', 'settings.set', 'settings.reset']);
const SETTINGS_KEY = /^[a-z][a-zA-Z0-9]*(?:\.[a-zA-Z][a-zA-Z0-9]*)+$/;

export interface RpcServiceOptions { db: AgkerDatabase; host: string; startedAt: string; version: string; now?: () => Date; onEvents?: (events: EventRecord[]) => void }
export interface EventRecord { seq: number; at: string; name: string; aggregateKind: string; aggregateId: string; aggregateSeq: number; epoch: number; topic: string; payload: unknown }
export interface RpcService { handle(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void>; sessionFrom(req: IncomingMessage): Session | null; hasPassword(): boolean }

export function createRpcService(options: RpcServiceOptions): RpcService {
  const { db } = options;
  const now = options.now ?? (() => new Date());
  let pendingEvents: EventRecord[] = [];
  const handlers: Record<string, Handler> = {
    'system.hello': () => ({ name: 'agker', version: options.version, protocol: PROTOCOL_VERSION, firstRun: !hasPassword(), ready: { database: true, authConfigured: hasPassword() } }),
    'auth.status': (_params, ctx) => ({ passwordConfigured: hasPassword(), role: ctx.session?.role ?? null, csrfToken: ctx.session?.csrf_token ?? null, devices: activeSessions() }),
    'auth.password.set': setPassword,
    'auth.login': login,
    'auth.logout': (_params, ctx) => { requireSession(ctx); revoke(ctx.session!.id); ctx.res.setHeader('Set-Cookie', clearCookie(ctx.req)); audit('auth.logout', ctx.session!.id); return { loggedOut: true }; },
    'auth.sessions.revoke': (params, ctx) => { requireSession(ctx); const id = stringParam(params, 'sessionId'); revoke(id); audit('auth.sessions.revoke', id); return { revoked: true }; },
    'settings.get': (_params, ctx) => { if (hasPassword()) requireSession(ctx); return readSettings(ctx.session !== null); },
    'settings.set': (params, ctx) => setSettings(params, ctx),
    'settings.reset': (params, ctx) => resetSettings(params, ctx),
  };

  function hasPassword(): boolean { return db.prepare("SELECT 1 FROM auth_secrets WHERE id='password'").get() !== undefined; }
  function sessionFrom(req: IncomingMessage): Session | null {
    const token = cookieValue(req.headers.cookie, COOKIE);
    if (!token) return null;
    const row = db.prepare('SELECT id, token_hash, csrf_token, role, revoked_at FROM sessions WHERE token_hash = ?').get(hash(token)) as Session | undefined;
    if (!row || row.revoked_at !== null) return null;
    const session: Session = { ...row, token_hash: Buffer.from(row.token_hash) };
    const parsed = db.prepare('SELECT last_seen_at FROM sessions WHERE id = ?').get(row.id) as { last_seen_at: string };
    if (now().getTime() - Date.parse(parsed.last_seen_at) > 5 * 60_000) db.prepare('UPDATE sessions SET last_seen_at=? WHERE id=?').run(now().toISOString(), row.id);
    return session;
  }
  function requireSession(ctx: RpcContext): Session { if (!ctx.session) throw new AgkerError('AGKER_AUTH_REQUIRED','请先登录此设备',{hint:'使用访问口令登录后重试。'}); return ctx.session; }
  function checkCsrf(ctx: RpcContext): void {
    const session = ctx.session;
    if (!session) {
      const origin = ctx.req.headers.origin;
      if (origin !== undefined) {
        if (sameOrigin(ctx.req, options.host)) return;
        throw new AgkerError('AGKER_CSRF_REJECTED','请求来源与 Agker 不同源',{hint:'从 Agker 页面刷新后重试。'});
      }
      if (!isLoopbackAddress(ctx.req.socket.remoteAddress)) throw new AgkerError('AGKER_CSRF_REJECTED','首启设置只允许本机来源',{hint:'请在运行 Agker 的设备本机完成首次设置。'});
      return;
    }
    const origin = ctx.req.headers.origin;
    const fetchSite = ctx.req.headers['sec-fetch-site'];
    if ((origin && !sameOrigin(ctx.req, options.host)) || (!origin && fetchSite !== 'same-origin')) throw new AgkerError('AGKER_CSRF_REJECTED','请求来源与 Agker 不同源',{hint:'从 Agker 页面刷新后重试。'});
    const csrf = ctx.req.headers['x-agker-csrf'];
    if (typeof csrf !== 'string' || !safeEqual(csrf, session.csrf_token)) throw new AgkerError('AGKER_CSRF_REJECTED','安全校验已过期',{hint:'刷新页面获取新的安全校验令牌后重试。'});
  }
  async function setPassword(params: Record<string, unknown>, ctx: RpcContext): Promise<unknown> {
    checkCsrf(ctx);
    const password = stringParam(params,'password');
    if (password.length < 8 || Buffer.byteLength(password,'utf8') > 1024) throw new AgkerError('AGKER_HTTP_BAD_REQUEST','访问口令至少 8 个字符且不能超过 1024 字节',{hint:'换一个更长的访问口令。'});
    const current = db.prepare("SELECT salt,hash FROM auth_secrets WHERE id='password'").get() as { salt: Buffer; hash: Buffer } | undefined;
    if (current) { requireSession(ctx); verifyPassword(params.currentPassword, current); }
    else if (!isLoopbackAddress(ctx.req.socket.remoteAddress)) throw new AgkerError('AGKER_AUTH_REQUIRED','首次设置口令必须从本机进行',{hint:'在 Agker 运行设备本机打开页面完成首启。'});
    const salt = randomBytes(16);
    const derived = await scrypt(password, salt, PASSWORD_PARAMS.keylen) as Buffer;
    db.immediate(() => {
      db.prepare("INSERT INTO auth_secrets(id,algo,salt,hash,params_json,updated_at) VALUES('password','scrypt',?,?,?,?) ON CONFLICT(id) DO UPDATE SET salt=excluded.salt,hash=excluded.hash,params_json=excluded.params_json,updated_at=excluded.updated_at").run(salt, derived, JSON.stringify(PASSWORD_PARAMS), now().toISOString());
      db.prepare('UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL').run(now().toISOString());
      db.prepare("INSERT INTO app_meta(key,value,updated_at) VALUES('first_run_completed','1',?) ON CONFLICT(key) DO UPDATE SET value='1',updated_at=excluded.updated_at").run(now().toISOString());
      insertEvent('auth.changed', 'auth', 'password', { passwordConfigured: true });
    });
    audit('auth.password.set', 'password');
    return { passwordConfigured: true };
  }
  async function login(params: Record<string, unknown>, ctx: RpcContext): Promise<unknown> {
    checkCsrf(ctx);
    const record = db.prepare("SELECT salt,hash FROM auth_secrets WHERE id='password'").get() as { salt: Buffer; hash: Buffer } | undefined;
    if (!record) throw new AgkerError('AGKER_STATE_CONFLICT','尚未设置访问口令',{hint:'先完成首次访问口令设置。'});
    await verifyPassword(stringParam(params,'password'), record);
    const token = randomBytes(32).toString('hex');
    const csrf = randomBytes(32).toString('hex');
    const id = randomUUID(); const timestamp = now().toISOString();
    db.immediate(() => {
      db.prepare('INSERT INTO sessions(id,token_hash,csrf_token,device_label,role,created_at,last_seen_at) VALUES(?,?,?,? ,\'owner\',?,?)').run(id, hash(token), csrf, safeDevice(params.deviceLabel), timestamp, timestamp);
      insertEvent('auth.login','session',id,{sessionId:id});
    });
    ctx.res.setHeader('Set-Cookie', sessionCookie(token, ctx.req));
    audit('auth.login', id);
    return { authenticated: true, csrfToken: csrf, sessionId: id };
  }
  async function verifyPassword(value: unknown, record: {salt: Buffer; hash: Buffer}): Promise<void> {
    const password = typeof value === 'string' ? value : '';
    const derived = await scrypt(password, record.salt, record.hash.length) as Buffer;
    if (derived.length !== record.hash.length || !timingSafeEqual(derived, record.hash)) throw new AgkerError('AGKER_AUTH_REQUIRED','访问口令不正确',{hint:'检查口令后重试。'});
  }
  function readSettings(authenticated: boolean): unknown {
    const items: Record<string, unknown> = {};
    for (const [key, spec] of Object.entries(DEFAULT_SETTINGS)) items[key] = { value: spec.value, effect: spec.effect, source: 'default', revision: 0, updatedAt: null };
    const rows = db.prepare('SELECT key,value_json,effect,revision,updated_at FROM settings').all() as Array<Record<string, unknown>>;
    for (const row of rows) items[String(row.key)] = { value: JSON.parse(String(row.value_json)), effect: row.effect, source: 'user', revision: Number(row.revision), updatedAt: row.updated_at };
    return { items, authenticated };
  }
  function setSettings(params: Record<string, unknown>, ctx: RpcContext): unknown {
    requireSession(ctx);
    const values = params.values;
    if (!isRecord(values) || Object.keys(values).length === 0 || Object.keys(values).length > 100) throw badParams('values 必须是 1–100 个键值的对象');
    const entries = Object.entries(values);
    for (const [key, value] of entries) {
      if (!SETTINGS_KEY.test(key) || key.startsWith('security.secret') || key.toLowerCase().includes('secret') || key.toLowerCase().includes('apikey')) throw badParams(`不支持的设置键：${key}`);
      if (JSON.stringify(value).length > 16_384) throw badParams('单项设置不能超过 16 KiB');
    }
    const expected = params.expectedRevision;
    db.immediate(() => {
      for (const [key, value] of entries) {
        const current = db.prepare('SELECT revision FROM settings WHERE key=?').get(key) as { revision: number } | undefined;
        const revision = Number(current?.revision ?? 0);
        const wantedValue = isRecord(expected) ? expected[key] : undefined;
        const wanted = typeof wantedValue === 'number' && Number.isInteger(wantedValue) ? wantedValue : revision;
        if (wanted !== revision) throw new AgkerError('AGKER_STATE_CONFLICT',`设置 ${key} 已被其他操作修改`,{hint:'重新读取设置后再保存。',details:{key,expected:wanted,current:revision}});
        const effect = DEFAULT_SETTINGS[key]?.effect ?? 'immediate';
        db.prepare('INSERT INTO settings(key,value_json,effect,revision,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,effect=excluded.effect,revision=settings.revision+1,updated_at=excluded.updated_at').run(key,JSON.stringify(value),effect,revision+1,now().toISOString());
      }
      insertEvent('settings.changed','settings','all',{keys:entries.map(([key])=>key)});
    });
    audit('settings.set','all',{keys:entries.map(([key])=>key)});
    return readSettings(true);
  }
  function resetSettings(params: Record<string, unknown>, ctx: RpcContext): unknown {
    requireSession(ctx);
    const scope = params.scope;
    if (scope !== 'key' && scope !== 'group' && scope !== 'all') throw badParams('scope 必须为 key、group 或 all');
    let keys: string[];
    if (scope === 'key') { const key = stringParam(params,'key'); keys=[key]; }
    else if (scope === 'group') { const group = stringParam(params,'group'); keys=(db.prepare('SELECT key FROM settings WHERE key LIKE ?').all(`${group}.%`) as Array<{key:string}>).map((r)=>r.key); }
    else keys=(db.prepare('SELECT key FROM settings').all() as Array<{key:string}>).map((r)=>r.key);
    db.immediate(()=>{ for(const key of keys) db.prepare('DELETE FROM settings WHERE key=?').run(key); insertEvent('settings.changed','settings','all',{reset:scope,keys}); });
    audit('settings.reset','all',{scope,keys});
    return readSettings(true);
  }
  function insertEvent(name: string, aggregateKind: string, aggregateId: string, payload: unknown): EventRecord {
    const timestamp=now().toISOString();
    const aggregateSeq=Number((db.prepare('SELECT COALESCE(MAX(aggregate_seq),0)+1 AS n FROM events WHERE aggregate_kind=? AND aggregate_id=? AND epoch=0').get(aggregateKind,aggregateId) as {n:number}).n);
    const result=db.prepare('INSERT INTO events(name,aggregate_kind,aggregate_id,aggregate_seq,epoch,topic,payload_json,created_at) VALUES(?,?,?,?,0,?,?,?)').run(name,aggregateKind,aggregateId,aggregateSeq,`${aggregateKind}:${aggregateId}`,JSON.stringify(payload),timestamp);
    const event={seq:Number(result.lastInsertRowid),at:timestamp,name,aggregateKind,aggregateId,aggregateSeq,epoch:0,topic:`${aggregateKind}:${aggregateId}`,payload};
    pendingEvents.push(event);
    return event;
  }
  function audit(action: string, subject: string, details: Record<string, unknown> = {}): void {
    db.prepare('INSERT INTO audit_log(id,at,actor,action,subject_kind,subject_id,detail_json,session_id) VALUES(?,?,?,?,?,?,?,?)')
      .run(randomUUID(), now().toISOString(), 'owner', action, 'resource', subject, JSON.stringify(details), null);
  }
  function activeSessions(): unknown[] { return db.prepare('SELECT id,device_label AS deviceLabel,role,created_at AS createdAt,last_seen_at AS lastSeenAt FROM sessions WHERE revoked_at IS NULL ORDER BY created_at DESC').all(); }
  function revoke(id: string): void { db.prepare('UPDATE sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(now().toISOString(),id); }

  async function handle(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const envelope = body as Record<string, unknown>;
    const id = typeof envelope.id === 'string' ? envelope.id : '';
    try {
      if (!isRecord(body) || typeof envelope.id !== 'string' || envelope.id.length > 128 || typeof envelope.method !== 'string' || !isRecord(envelope.params ?? {})) throw badParams('RPC 请求信封无效');
      if (envelope.protocol !== PROTOCOL_VERSION) throw new AgkerError('AGKER_PROTOCOL_MISMATCH','客户端协议版本与服务端不匹配',{hint:'刷新页面或升级客户端。'});
      const method = envelope.method;
      const handler = handlers[method];
      if (!handler) throw new AgkerError('AGKER_AUTH_FORBIDDEN','此 RPC 方法当前不可用',{hint:'检查客户端版本或联系管理员。'});
      const session = sessionFrom(req);
      if (!hasPassword() && !isLoopbackAddress(req.socket.remoteAddress)) throw new AgkerError('AGKER_AUTH_REQUIRED','尚未设置访问口令，当前服务仅允许本机访问',{hint:'从 Agker 运行设备本机设置访问口令后再远程访问。'});
      if (!PUBLIC_METHODS.has(method) && !(method === 'auth.password.set' && !hasPassword()) && !(method === 'auth.login')) requireSession({req,res,session,db,now});
      if (MUTATING_METHODS.has(method)) checkCsrf({req,res,session,db,now});
      const params = (envelope.params ?? {}) as Record<string,unknown>;
      const write = !READ_METHODS.has(method);
      const key = envelope.idempotencyKey;
      if (write && (typeof key !== 'string' || key.length < 8 || key.length > 200)) throw badParams('写入方法需要 idempotencyKey（8–200 字符）');
      const payloadHash=createHash('sha256').update(JSON.stringify({method,params})).digest('hex');
      if (write) {
        const prior=db.prepare('SELECT method,payload_hash,result_json FROM mutation_receipts WHERE idempotency_key=?').get(String(key)) as {method:string;payload_hash:string;result_json:string}|undefined;
        if(prior) {
          if(prior.method!==method||prior.payload_hash!==payloadHash) throw new AgkerError('AGKER_IDEMPOTENCY_CONFLICT','此幂等键已用于不同的请求',{hint:'为新的用户操作生成新的幂等键。'});
          send(res,200,{id,ok:true,result:JSON.parse(prior.result_json),emitted:[]}); return;
        }
      }
      const ctx={req,res,session,db,now};
      pendingEvents = [];
      const result=await handler(params,ctx);
      const emitted=pendingEvents.map((event)=>event.seq);
      if(write) db.immediate(()=>db.prepare('INSERT INTO mutation_receipts(idempotency_key,method,payload_hash,state,result_json,created_at) VALUES(?,?,? ,\'done\',?,?)').run(String(key),method,payloadHash,JSON.stringify(result),now().toISOString()));
      options.onEvents?.(pendingEvents);
      pendingEvents = [];
      send(res,200,{id,ok:true,result,emitted});
    } catch(error) {
      const normalized=isAgkerError(error)?error:new AgkerError('AGKER_INTERNAL','服务端未能处理请求',{hint:'稍后重试；若问题持续，请查看服务端日志。'});
      send(res,normalized.status,{id,ok:false,error:normalized.toJSON()});
    }
  }
  return {handle,sessionFrom,hasPassword};
}

function send(res:ServerResponse,status:number,payload:unknown):void { const text=JSON.stringify(payload); res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','content-length':String(Buffer.byteLength(text))});res.end(text); }
function badParams(message:string):AgkerError{return new AgkerError('AGKER_HTTP_BAD_REQUEST',message,{hint:'检查请求参数后重试。'});}
function isRecord(value:unknown):value is Record<string,unknown>{return typeof value==='object'&&value!==null&&!Array.isArray(value);}
function stringParam(params:Record<string,unknown>,key:string):string{const value=params[key];if(typeof value!=='string'||value.length===0||value.length>4096)throw badParams(`${key} 必须是非空字符串`);return value;}
function hash(token:string):Buffer{return createHash('sha256').update(token).digest();}
function safeEqual(a:string,b:string):boolean{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
function cookieValue(header:string|undefined,name:string):string|null{if(!header)return null;for(const part of header.split(';')){const [key,...rest]=part.trim().split('=');if(key===name)return rest.join('=')||null;}return null;}
function sameOrigin(req:IncomingMessage,host:string):boolean{const origin=req.headers.origin;if(!origin)return false;try{const parsed=new URL(origin);return parsed.host.toLowerCase()===(req.headers.host??host).toLowerCase()&&['http:','https:'].includes(parsed.protocol);}catch{return false;}}
function sessionCookie(token:string,req:IncomingMessage):string{return `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS/1000}${(req.socket instanceof TLSSocket && req.socket.encrypted)?' ; Secure':''}`.replace(' ; Secure','; Secure');}
function clearCookie(req:IncomingMessage):string{return `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${(req.socket instanceof TLSSocket && req.socket.encrypted)?'; Secure':''}`;}
function safeDevice(value:unknown):string{return typeof value==='string'?value.replace(/[\r\n\0]/g,'').slice(0,80):'';}

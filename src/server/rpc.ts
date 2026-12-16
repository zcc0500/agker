import { createHash, createHmac, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { loadProviderKey, encryptProviderSecret, decryptProviderSecret } from './secrets/provider-key.js';
import { createAgentManager } from './agents/manager.js';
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
const READ_METHODS = new Set(['system.hello', 'auth.status', 'settings.get', 'providers.list', 'providers.job', 'routes.get', 'agents.list', 'agents.job', 'templates.list']);
const PUBLIC_METHODS = new Set(['system.hello', 'auth.status']);
const MUTATING_METHODS = new Set(['auth.password.set', 'auth.login', 'auth.logout', 'auth.sessions.revoke', 'settings.set', 'settings.reset', 'providers.create', 'providers.update', 'providers.delete', 'providers.setSecret', 'providers.clearSecret', 'providers.test', 'providers.fetchModels', 'routes.set', 'templates.create', 'templates.update', 'templates.duplicate', 'templates.delete', 'templates.bind', 'templates.unbind', 'agents.detect', 'agents.install', 'agents.update', 'agents.uninstall', 'agents.setDefaultTemplate']);
const SETTINGS_KEY = /^[a-z][a-zA-Z0-9]*(?:\.[a-zA-Z][a-zA-Z0-9]*)+$/;

export interface RpcServiceOptions { db: AgkerDatabase; host: string; dataDir?: string; home?: string; nodePath?: string; npmPath?: string; npmRegistry?: string; npmTimeoutMs?: number; startedAt: string; version: string; now?: () => Date; onEvents?: (events: EventRecord[]) => void }
export interface EventRecord { seq: number; at: string; name: string; aggregateKind: string; aggregateId: string; aggregateSeq: number; epoch: number; topic: string; payload: unknown }
export interface RpcService { handle(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void>; sessionFrom(req: IncomingMessage): Session | null; hasPassword(): boolean }

export function createRpcService(options: RpcServiceOptions): RpcService {
  const { db } = options;
  const now = options.now ?? (() => new Date());
  let pendingEvents: EventRecord[] = [];
  let secretKey: Buffer | null = null;
  try { secretKey = options.dataDir ? loadProviderKey(options.dataDir, process.env, !db.prepare('SELECT 1 FROM provider_secrets LIMIT 1').get()) : null; } catch { /* Providers remain usable without secrets; secret operations fail closed below. */ }
  const agentHome = options.home ?? (options.dataDir ? resolve(options.dataDir, '..') : null);
  const agents = agentHome === null ? null : createAgentManager({ db, home: agentHome, nodePath: options.nodePath ?? process.execPath, ...(options.npmPath ? { npmPath: options.npmPath } : {}), ...(options.npmRegistry ? { npmRegistry: options.npmRegistry } : {}), ...(options.npmTimeoutMs === undefined ? {} : { npmTimeoutMs: options.npmTimeoutMs }), ...(options.now ? { now: options.now } : {}), emit: (name, aggregateKind, aggregateId, payload) => { emitAsyncEvent(name, aggregateKind, aggregateId, payload); } });
  if (agents !== null) agents.reconcile();
  function requireAgents(): ReturnType<typeof createAgentManager> { if (agents === null) throw new AgkerError('AGKER_CONFIG_INVALID', 'Agent 管理不可用：未配置 AGKER_HOME', { hint: '启动时设置 AGKER_HOME 为绝对路径后重试。' }); return agents; }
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
    'providers.list': () => providerList(),
    'providers.create': (params) => providerCreate(params),
    'providers.update': (params) => providerUpdate(params),
    'providers.delete': (params) => providerDelete(params),
    'providers.setSecret': (params) => providerSetSecret(params),
    'providers.clearSecret': (params) => providerClearSecret(params),
    'providers.test': (params) => providerJob(params, 'test'),
    'providers.fetchModels': (params) => providerJob(params, 'models'),
    'providers.job': (params) => providerJobRead(params),
    'routes.get': () => routeList(),
    'routes.resolve': (params) => routeResolve(params),
    'routes.set': (params) => routeSet(params),
    'agents.list': () => requireAgents().list(),
    'agents.detect': (params) => detectAgent(params),
    'agents.install': (params) => startAgent(params, 'install'),
    'agents.update': (params) => startAgent(params, 'update'),
    'agents.uninstall': (params) => startAgent(params, 'uninstall'),
    'agents.job': (params) => requireAgents().job(stringParam(params, 'jobId')),
    'agents.setDefaultTemplate': (params) => setDefaultTemplate(params),
    'templates.list': () => templateList(),
    'templates.create': (params) => templateCreate(params),
    'templates.update': (params) => templateUpdate(params),
    'templates.duplicate': (params) => templateDuplicate(params),
    'templates.delete': (params) => templateDelete(params),
    'templates.bind': (params) => templateBind(params),
    'templates.unbind': (params) => templateUnbind(params),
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
  function detectAgent(params: Record<string, unknown>): unknown {
    const agent = stringParam(params, 'agent');
    const result = requireAgents().detect(agent);
    insertEvent('agents.changed', 'agent', agent, { agent, detected: true, installState: result.installState, readyState: result.readyState, version: result.version });
    audit('agents.detect', agent, { installState: result.installState, readyState: result.readyState });
    return result;
  }
  function startAgent(params: Record<string, unknown>, kind: 'install' | 'update' | 'uninstall'): unknown {
    const agent = stringParam(params, 'agent');
    const source = typeof params['source'] === 'string' && params['source'].length > 0 ? params['source'] : undefined;
    const registry = typeof params['registry'] === 'string' && params['registry'].length > 0 ? params['registry'] : undefined;
    const job = requireAgents().start(agent, kind, { ...(source === undefined ? {} : { source }), ...(registry === undefined ? {} : { registry }) });
    audit(`agents.${kind}`, agent, { jobId: job.jobId });
    return job;
  }
  function setDefaultTemplate(params:Record<string,unknown>):unknown {
    const agent=stringParam(params,'agent'), template=stringParam(params,'templateId');agentRow(agent);templateRow(template);
    db.immediate(()=>{db.prepare('UPDATE agent_template_bindings SET is_default=0 WHERE agent_id=? AND template_id<>?').run(agent,template);db.prepare('INSERT INTO agent_template_bindings(agent_id,template_id,is_default,created_at) VALUES(?,?,1,?) ON CONFLICT(agent_id,template_id) DO UPDATE SET is_default=1').run(agent,template,now().toISOString());db.prepare('UPDATE agents SET default_template_id=?,updated_at=? WHERE id=?').run(template,now().toISOString(),agent);insertEvent('agents.changed','agent',agent,{agent,defaultTemplateId:template});});audit('agents.setDefaultTemplate',agent,{templateId:template});return requireAgents().list().find((item)=>(item as Record<string,unknown>).id===agent);
  }
  function providerList(): unknown[] {
    return db.prepare(`SELECT p.id,p.name,p.kind,p.base_url AS baseUrl,p.enabled,p.revision,p.created_at AS createdAt,p.updated_at AS updatedAt,
      EXISTS(SELECT 1 FROM provider_secrets s WHERE s.provider_id=p.id) AS hasKey,
      (SELECT COUNT(*) FROM agent_routes r WHERE r.provider_id=p.id) AS routeCount,
      (SELECT json_group_array(json_object('agent',r.agent_id,'modelId',r.model_id)) FROM agent_routes r WHERE r.provider_id=p.id) AS referencesJson,
      p.last_test_at AS lastTestAt,p.last_test_ok AS lastTestOk,p.last_test_error AS lastTestError
      FROM model_providers p WHERE p.deleted_at IS NULL ORDER BY p.created_at,p.id`).all().map((row) => {
        const item=row as Record<string,unknown>; return {...item,enabled:Boolean(item.enabled),hasKey:Boolean(item.hasKey),routeCount:Number(item.routeCount),references:JSON.parse(String(item.referencesJson??'[]')) as unknown[],lastTestOk:item.lastTestOk===null?null:Boolean(item.lastTestOk),lastTestScope:'models-catalog',inferenceVerified:false,models:db.prepare('SELECT model_id AS modelId,display_name AS displayName,source FROM provider_models WHERE provider_id=? ORDER BY model_id').all(String(item.id))};
      });
  }
  function providerCreate(params:Record<string,unknown>):unknown {
    const name=stringParam(params,'name').trim(); const kind=providerKind(params.kind); const baseUrl=providerBase(params.baseUrl,kind); const id=randomUUID(); const timestamp=now().toISOString();
    db.immediate(()=>{db.prepare('INSERT INTO model_providers(id,name,kind,base_url,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,name,kind,baseUrl,params.enabled===false?0:1,timestamp,timestamp); if(typeof params.apiKey==='string'&&params.apiKey.length) saveSecret(id,params.apiKey); insertEvent('providers.changed','provider',id,{id,name,kind,enabled:params.enabled!==false});});
    audit('providers.create',id,{name,kind}); return providerById(id);
  }
  function providerUpdate(params:Record<string,unknown>):unknown {
    const id=stringParam(params,'id'); const old=providerRow(id); const name=typeof params.name==='string'?params.name.trim():String(old.name); const kind=params.kind===undefined?String(old.kind):providerKind(params.kind); const base=providerBase(typeof params.baseUrl==='string'?params.baseUrl:String(old.base_url),kind); const enabled=params.enabled===undefined?Number(old.enabled):params.enabled===true?1:params.enabled===false?0:-1;
    if(enabled<0)throw badParams('enabled 必须为布尔值'); const expected=revision(params); const next=Number(old.revision)+1;
    db.immediate(()=>{const changed=db.prepare('UPDATE model_providers SET name=?,kind=?,base_url=?,enabled=?,revision=?,updated_at=? WHERE id=? AND revision=?').run(name,kind,base,enabled, next,now().toISOString(),id,expected); if(Number(changed.changes)!==1)throw revisionConflict('服务商',id,expected,Number(old.revision)); if(kind!==old.kind||base!==old.base_url)db.prepare('DELETE FROM provider_models WHERE provider_id=?').run(id); if(typeof params.apiKey==='string'&&params.apiKey.length)saveSecret(id,params.apiKey); insertEvent('providers.changed','provider',id,{id,name,kind,enabled:Boolean(enabled),revision:next});});
    audit('providers.update',id,{name,kind,enabled:Boolean(enabled)}); return providerById(id);
  }
  function providerDelete(params:Record<string,unknown>):unknown {
    const id=stringParam(params,'id'); providerRow(id); const references=db.prepare('SELECT agent_id AS agent,model_id AS modelId FROM agent_routes WHERE provider_id=? ORDER BY agent_id').all(id) as unknown[];
    if(references.length)throw new AgkerError('AGKER_PROVIDER_IN_USE','此服务商仍被模型路由引用',{hint:'先为列出的 Agent 更换或清除路由，再删除服务商。',details:{references}});
    db.immediate(()=>{db.prepare('DELETE FROM model_providers WHERE id=?').run(id);insertEvent('providers.changed','provider',id,{id,deleted:true});}); audit('providers.delete',id); return {deleted:true};
  }
  function providerSetSecret(params:Record<string,unknown>):unknown { const id=stringParam(params,'id');providerRow(id);saveSecret(id,stringParam(params,'apiKey'));audit('providers.secret.set',id,{field:'apiKey'});insertEvent('providers.changed','provider',id,{id,hasKey:true});return {id,configured:true,updatedAt:now().toISOString()}; }
  function providerClearSecret(params:Record<string,unknown>):unknown { const id=stringParam(params,'id');providerRow(id);db.immediate(()=>{db.prepare("DELETE FROM provider_secrets WHERE provider_id=? AND field='apiKey'").run(id);insertEvent('providers.changed','provider',id,{id,hasKey:false});});audit('providers.secret.clear',id,{field:'apiKey'});return {id,configured:false}; }
  function saveSecret(id:string,value:string):void { if(!secretKey)throw secretUnavailable(); if(value.length>8192)throw badParams('服务商密钥不能超过 8192 字符');const encrypted=encryptProviderSecret(secretKey,id,'apiKey',value);db.prepare("INSERT INTO provider_secrets(provider_id,field,cipher,iv,tag,key_version,updated_at) VALUES(?,'apiKey',?,?,?,1,?) ON CONFLICT(provider_id,field) DO UPDATE SET cipher=excluded.cipher,iv=excluded.iv,tag=excluded.tag,key_version=1,updated_at=excluded.updated_at").run(id,encrypted.cipher,encrypted.iv,encrypted.tag,now().toISOString()); }
  function providerJob(params:Record<string,unknown>,kind:'test'|'models'):unknown { const id=stringParam(params,'id');const provider=providerRow(id);if(!Number(provider.enabled))throw unavailable('服务商已停用','启用服务商后重试。');const jobId=randomUUID();const timestamp=now().toISOString();db.immediate(()=>{db.prepare('INSERT INTO provider_jobs(id,provider_id,kind,state,created_at,updated_at) VALUES(?,?,?,\'queued\',?,?)').run(jobId,id,kind,timestamp,timestamp);insertEvent(kind==='test'?'providers.test':'providers.models','provider',id,{jobId,state:'queued',kind});});audit(`providers.${kind}`,id,{jobId});setTimeout(()=>{void executeProviderJob(jobId,id,kind,String(provider.kind),String(provider.base_url));},0).unref();return {jobId,state:'queued'}; }
  async function executeProviderJob(jobId:string,id:string,kind:'test'|'models',protocol:string,base:string):Promise<void> {
    try { db.prepare("UPDATE provider_jobs SET state='running',updated_at=? WHERE id=?").run(now().toISOString(),jobId);let key:string|undefined;const row=db.prepare("SELECT cipher,iv,tag FROM provider_secrets WHERE provider_id=? AND field='apiKey'").get(id) as {cipher:Buffer;iv:Buffer;tag:Buffer}|undefined;if(row){if(!secretKey)throw secretUnavailable();key=decryptProviderSecret(secretKey,id,'apiKey',{cipher:Buffer.from(row.cipher),iv:Buffer.from(row.iv),tag:Buffer.from(row.tag)});}if(!key)throw new AgkerError('AGKER_PROVIDER_UNAVAILABLE','尚未配置服务商密钥',{hint:'编辑服务商并填写 API 密钥后重试。',status:502});const started=Date.now();const result=await callProvider(protocol,base,key,kind);if(kind==='models') { db.immediate(()=>{db.prepare('DELETE FROM provider_models WHERE provider_id=? AND source=\'auto\'').run(id);for(const model of result.models as string[])db.prepare('INSERT OR IGNORE INTO provider_models(id,provider_id,model_id,display_name,source,created_at) VALUES(?,?,?,?,\'auto\',?)').run(randomUUID(),id,model,model,now().toISOString());}); }
      db.immediate(()=>{db.prepare("UPDATE provider_jobs SET state='succeeded',result_json=?,updated_at=? WHERE id=?").run(JSON.stringify(kind==='test'?{probe:'models-catalog',reachable:true,inferenceVerified:false,latencyMs:Date.now()-started}:result),now().toISOString(),jobId);if(kind==='test')db.prepare('UPDATE model_providers SET last_test_at=?,last_test_ok=1,last_test_ms=?,last_test_error=NULL WHERE id=?').run(now().toISOString(),Date.now()-started,id);emitAsyncEvent(kind==='test'?'providers.test':'providers.models','provider',id,{jobId,state:'succeeded',...(kind==='test'?{probe:'models-catalog',reachable:true,inferenceVerified:false}:{count:(result.models as string[]).length})});});
    } catch(error) { const safe=error instanceof AgkerError?error:new AgkerError('AGKER_PROVIDER_UNAVAILABLE','无法连接服务商',{hint:'检查 base URL、密钥与本地服务状态；模型 ID 也可手动填写。',status:502});db.immediate(()=>{db.prepare("UPDATE provider_jobs SET state='failed',error_code=?,error_message=?,updated_at=? WHERE id=?").run(safe.code,safe.message,now().toISOString(),jobId);if(kind==='test')db.prepare('UPDATE model_providers SET last_test_at=?,last_test_ok=0,last_test_error=? WHERE id=?').run(now().toISOString(),safe.message,id);emitAsyncEvent(kind==='test'?'providers.test':'providers.models','provider',id,{jobId,state:'failed',error:{code:safe.code,message:safe.message,hint:safe.hint}});}); }
  }
  function providerJobRead(params:Record<string,unknown>):unknown { const row=db.prepare('SELECT id,provider_id AS providerId,kind,state,result_json AS resultJson,error_code AS errorCode,error_message AS errorMessage,created_at AS createdAt,updated_at AS updatedAt FROM provider_jobs WHERE id=?').get(stringParam(params,'jobId')) as Record<string,unknown>|undefined;if(!row)throw resourceMissing('服务商任务');return {...row,result:row.resultJson?JSON.parse(String(row.resultJson)):null,error:row.errorCode?{code:row.errorCode,message:row.errorMessage}:null}; }
  function routeList():unknown[] { return db.prepare('SELECT r.agent_id AS agent,r.provider_id AS providerId,p.name AS providerName,r.model_id AS modelId,r.source,r.revision,p.enabled AS providerEnabled FROM agent_routes r JOIN model_providers p ON p.id=r.provider_id ORDER BY r.agent_id').all().map((r)=>({...r as Record<string,unknown>,providerEnabled:Boolean((r as Record<string,unknown>).providerEnabled)})); }
  function routeSet(params:Record<string,unknown>):unknown { const agent=stringParam(params,'agent');if(!['claude','codex','opencode'].includes(agent))throw badParams('仅支持 claude、codex、opencode 的模型路由');const provider=providerRow(stringParam(params,'providerId'));if(!Number(provider.enabled))throw unavailable('服务商已停用','启用服务商后再设置路由。');const model=stringParam(params,'modelId').trim();const current=db.prepare('SELECT revision FROM agent_routes WHERE agent_id=?').get(agent) as {revision:number}|undefined;const actual=Number(current?.revision??0);const expected=revision(params);if(expected!==actual)throw revisionConflict('Agent 路由',agent,expected,actual);const next=actual+1;db.immediate(()=>{db.prepare("INSERT INTO agent_routes(agent_id,provider_id,model_id,source,revision,updated_at) VALUES(?,?,?,'manual',?,?) ON CONFLICT(agent_id) DO UPDATE SET provider_id=excluded.provider_id,model_id=excluded.model_id,source='manual',revision=excluded.revision,updated_at=excluded.updated_at").run(agent,String(provider.id),model,next,now().toISOString());insertEvent('routes.changed','route',agent,{agent,providerId:provider.id,modelId:model,revision:next});});audit('routes.set',agent,{providerId:provider.id,modelId:model,revision:next});return routeList().find(r=>(r as Record<string,unknown>).agent===agent); }
  function routeResolve(params:Record<string,unknown>):unknown { const agent=stringParam(params,'agent');const row=db.prepare(`SELECT r.provider_id AS providerId,r.model_id AS modelId,r.revision,p.enabled AS enabled,p.name AS providerName,EXISTS(SELECT 1 FROM provider_secrets s WHERE s.provider_id=p.id) AS hasKey FROM agent_routes r JOIN model_providers p ON p.id=r.provider_id WHERE r.agent_id=?`).get(agent) as Record<string,unknown>|undefined;if(!row)throw new AgkerError('AGKER_ROUTE_MISSING',`Agent ${agent} 还没有模型路由`,{hint:'去「设置 → 模型路由」为它选择服务商和模型。',details:{agent}});if(!Number(row.enabled))throw new AgkerError('AGKER_ROUTE_MISSING',`Agent ${agent} 的服务商已停用`,{hint:'启用该服务商，或为它换一个可用服务商。',details:{agent,providerId:row.providerId,reason:'provider-disabled'}});if(!Number(row.hasKey))throw new AgkerError('AGKER_ROUTE_MISSING',`Agent ${agent} 的服务商缺少密钥`,{hint:'在「设置 → 模型服务商」为该服务商保存 API 密钥。',details:{agent,providerId:row.providerId,reason:'secret-missing'}});const pinned=params.pinnedRevision;if(pinned!==undefined&&pinned!==row.revision)throw new AgkerError('AGKER_STATE_CONFLICT','路由已在本回合开始后被修改',{hint:'新回合会使用新路由；当前回合应继续使用开始时的路由。',details:{agent,pinnedRevision:pinned,currentRevision:row.revision}});return {agent,providerId:row.providerId,providerName:row.providerName,modelId:row.modelId,revision:row.revision}; }
  function templateList():unknown[] { return db.prepare(`SELECT t.id,t.name,t.builtin,t.based_on AS basedOn,t.role,t.system_prompt AS systemPrompt,t.capability,t.tool_groups_json AS toolGroupsJson,t.model_tier AS modelTier,t.revision,t.created_at AS createdAt,t.updated_at AS updatedAt,(SELECT json_group_array(json_object('agent',b.agent_id,'isDefault',b.is_default)) FROM agent_template_bindings b WHERE b.template_id=t.id) AS bindingsJson FROM templates t WHERE t.deleted_at IS NULL ORDER BY t.builtin DESC,t.name`).all().map((r)=>{const row=r as Record<string,unknown>;return {...row,builtin:Boolean(row.builtin),toolGroups:JSON.parse(String(row.toolGroupsJson)),bindings:JSON.parse(String(row.bindingsJson??'[]'))};}); }
  function templateCreate(params:Record<string,unknown>):unknown { const id=randomUUID();const fields=templateFields(params);const ts=now().toISOString();db.immediate(()=>{db.prepare('INSERT INTO templates(id,name,builtin,role,system_prompt,capability,tool_groups_json,model_tier,created_at,updated_at) VALUES(?,?,0,?,?,?,?,?,?,?)').run(id,fields.name,fields.role,fields.systemPrompt,fields.capability,JSON.stringify(fields.toolGroups),fields.modelTier,ts,ts);insertEvent('templates.changed','template',id,{id,action:'created'});});audit('templates.create',id,{name:fields.name});return templateById(id); }
  function templateUpdate(params:Record<string,unknown>):unknown { const id=stringParam(params,'id');const old=templateRow(id);const expected=revision(params);if(expected!==Number(old.revision))throw revisionConflict('模板',id,expected,Number(old.revision));if(Number(old.builtin))throw badParams('内置模板不可编辑，请先复制。');const fields=templateFields(params);const next=expected+1;db.immediate(()=>{db.prepare('UPDATE templates SET name=?,role=?,system_prompt=?,capability=?,tool_groups_json=?,model_tier=?,revision=?,updated_at=? WHERE id=? AND revision=?').run(fields.name,fields.role,fields.systemPrompt,fields.capability,JSON.stringify(fields.toolGroups),fields.modelTier,next,now().toISOString(),id,expected);insertEvent('templates.changed','template',id,{id,revision:next,action:'updated'});});audit('templates.update',id,{revision:next});return templateById(id); }
  function templateDuplicate(params:Record<string,unknown>):unknown { const source=templateRow(stringParam(params,'id'));const id=randomUUID();const name=typeof params.name==='string'?params.name.trim():`${String(source.name)}（副本）`;const ts=now().toISOString();db.immediate(()=>{db.prepare('INSERT INTO templates(id,name,builtin,based_on,role,system_prompt,capability,tool_groups_json,model_tier,created_at,updated_at) VALUES(?,?,0,?,?,?,?,?,?,?,?)').run(id,name,String(source.id),String(source.role),String(source.system_prompt),String(source.capability),String(source.tool_groups_json),source.model_tier===null?null:String(source.model_tier),ts,ts);insertEvent('templates.changed','template',id,{id,basedOn:source.id,action:'duplicated'});});audit('templates.duplicate',id,{basedOn:source.id});return templateById(id); }
  function templateDelete(params:Record<string,unknown>):unknown { const id=stringParam(params,'id');const row=templateRow(id);if(Number(row.builtin))throw badParams('内置模板不可删除，请复制后管理副本。');const references=db.prepare('SELECT agent_id AS agent FROM agent_template_bindings WHERE template_id=? ORDER BY agent_id').all(id);if(references.length)throw new AgkerError('AGKER_TEMPLATE_IN_USE','此模板仍绑定到 Agent',{hint:'先解除全部 Agent 绑定，再删除模板。',details:{references}});db.immediate(()=>{db.prepare('DELETE FROM templates WHERE id=?').run(id);insertEvent('templates.changed','template',id,{id,deleted:true});});audit('templates.delete',id);return {deleted:true}; }
  function templateBind(params:Record<string,unknown>):unknown { const agent=stringParam(params,'agent');const template=stringParam(params,'templateId');agentRow(agent);templateRow(template);const makeDefault=params.isDefault===true;db.immediate(()=>{if(makeDefault)db.prepare('UPDATE agent_template_bindings SET is_default=0 WHERE agent_id=?').run(agent);db.prepare('INSERT INTO agent_template_bindings(agent_id,template_id,is_default,created_at) VALUES(?,?,?,?) ON CONFLICT(agent_id,template_id) DO UPDATE SET is_default=excluded.is_default').run(agent,template,makeDefault?1:0,now().toISOString());insertEvent('templates.bound','agent',agent,{agent,templateId:template,isDefault:makeDefault});});audit('templates.bind',template,{agent,isDefault:makeDefault});return templateList().find((t)=>(t as Record<string,unknown>).id===template); }
  function templateUnbind(params:Record<string,unknown>):unknown { const agent=stringParam(params,'agent');const template=stringParam(params,'templateId');db.immediate(()=>{db.prepare('DELETE FROM agent_template_bindings WHERE agent_id=? AND template_id=?').run(agent,template);insertEvent('templates.bound','agent',agent,{agent,templateId:template,removed:true});});audit('templates.unbind',template,{agent});return {unbound:true}; }
  function templateFields(params:Record<string,unknown>):{name:string;role:string;systemPrompt:string;capability:'readOnly'|'develop';toolGroups:unknown[];modelTier:string|null} { const name=stringParam(params,'name').trim(),role=stringParam(params,'role'),systemPrompt=stringParam(params,'systemPrompt');const capability=params.capability==='readOnly'?'readOnly':'develop';const toolGroups=Array.isArray(params.toolGroups)?params.toolGroups:[];if(systemPrompt.length>32768||toolGroups.length>64)throw badParams('模板内容超出限制');return {name,role,systemPrompt,capability,toolGroups,modelTier:typeof params.modelTier==='string'?params.modelTier:null}; }
  function providerRow(id:string):Record<string,unknown>{const row=db.prepare('SELECT * FROM model_providers WHERE id=? AND deleted_at IS NULL').get(id) as Record<string,unknown>|undefined;if(!row)throw resourceMissing('服务商');return row;}
  function providerById(id:string):unknown{return providerList().find((p)=>(p as Record<string,unknown>).id===id)??null;}
  function templateRow(id:string):Record<string,unknown>{const row=db.prepare('SELECT * FROM templates WHERE id=? AND deleted_at IS NULL').get(id) as Record<string,unknown>|undefined;if(!row)throw resourceMissing('模板');return row;}
  function templateById(id:string):unknown{return templateList().find((t)=>(t as Record<string,unknown>).id===id)??null;}
  function agentRow(id:string):void{if(!db.prepare('SELECT 1 FROM agents WHERE id=?').get(id))throw resourceMissing('Agent');}
  function providerKind(value:unknown):string{if(value!=='openai-chat'&&value!=='openai-responses'&&value!=='anthropic')throw badParams('kind 必须为 openai-chat、openai-responses 或 anthropic');return value;}
  function providerBase(value:unknown,kind:string):string{const raw=typeof value==='string'&&value?value:kind==='anthropic'?'https://api.anthropic.com/v1': 'https://api.openai.com/v1';let url:URL;try{url=new URL(raw);}catch{throw badParams('baseUrl 必须是有效 HTTP URL');}if(url.protocol!=='http:'&&url.protocol!=='https:')throw badParams('baseUrl 仅支持 HTTP/HTTPS');if(url.username||url.password||url.search||url.hash)throw badParams('baseUrl 不得包含凭据、查询参数或片段');return url.toString().replace(/\/$/,'');}
  function revision(params:Record<string,unknown>):number{const value=params.expectedRevision??0;if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw badParams('expectedRevision 必须为非负整数');return value;}
  function revisionConflict(label:string,id:string,expected:number,current:number):AgkerError{return new AgkerError('AGKER_STATE_CONFLICT',`${label}已被其他操作修改`,{hint:'重新读取最新配置后再保存。',details:{id,expected,current}});}
  function resourceMissing(label:string):AgkerError{return new AgkerError('AGKER_HTTP_NOT_FOUND',`${label}不存在`,{hint:'刷新列表后重试。'});}
  function unavailable(message:string,hint:string):AgkerError{return new AgkerError('AGKER_PROVIDER_UNAVAILABLE',message,{hint,status:502});}
  function secretUnavailable():AgkerError{return new AgkerError('AGKER_PROVIDER_SECRET_UNAVAILABLE','服务商密钥加密密钥不可用',{hint:'检查 AGKER_HOME/data/secret.key 或 AGKER_SECRET_KEY；为避免明文保存，当前操作已拒绝。'});}
  function callProvider(protocol:string,base:string,key:string,kind:'test'|'models'):Promise<{models:string[]}>{return Promise.resolve().then(async()=>{void kind;const root=new URL(base);if(root.hostname!=='127.0.0.1'&&root.hostname!=='[::1]')throw unavailable('此运行时仅允许对 loopback provider 执行连通性请求','把假服务绑定到 127.0.0.1；真实外网请求当前未开放。');const path=root.pathname.replace(/\/$/,'');root.pathname=`${path || '/v1'}/models`; /* 只做模型目录探测，不发送推理请求。 */const headers:Record<string,string>=protocol==='anthropic'?{'x-api-key':key,'anthropic-version':'2023-06-01'}:{authorization:`Bearer ${key}`};const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),5000);try{const response=await fetch(root,{headers,signal:controller.signal,redirect:'error'});if(!response.ok)throw unavailable(response.status===401?'服务商拒绝密钥（401）':response.status===404?'服务商模型接口不存在（404）':`服务商返回 HTTP ${response.status}`,response.status===401?'检查并重新保存 API 密钥。':response.status===404?'检查 base URL 是否包含正确的 API 前缀；也可手动填写模型 ID。':'检查服务商状态与 base URL。');const body=await response.json() as {data?:Array<{id?:string}>;models?:Array<{id?:string}>};if (!Array.isArray(body.data)) throw unavailable('服务商模型响应格式不正确','检查协议和 API 前缀，也可手动填写模型 ID。'); const models=[...new Set(body.data.map(x=>x?.id).filter((x):x is string=>typeof x==='string' && x.length>0 && x.length<=512 && !x.includes(key)))];return {models};}catch(error){if(error instanceof AgkerError)throw error;throw unavailable('模型目录探测失败（超时或网络错误）','这只验证 base URL 与密钥能否列出模型，不代表推理可用；检查服务状态后重试，也可手动填写模型 ID。');}finally{clearTimeout(timer);}});}

  function insertEvent(name: string, aggregateKind: string, aggregateId: string, payload: unknown): EventRecord {
    const event=writeEvent(name,aggregateKind,aggregateId,payload);
    pendingEvents.push(event);
    return event;
  }
  function writeEvent(name: string, aggregateKind: string, aggregateId: string, payload: unknown): EventRecord {
    const timestamp=now().toISOString();
    const aggregateSeq=Number((db.prepare('SELECT COALESCE(MAX(aggregate_seq),0)+1 AS n FROM events WHERE aggregate_kind=? AND aggregate_id=? AND epoch=0').get(aggregateKind,aggregateId) as {n:number}).n);
    const result=db.prepare('INSERT INTO events(name,aggregate_kind,aggregate_id,aggregate_seq,epoch,topic,payload_json,created_at) VALUES(?,?,?,?,0,?,?,?)').run(name,aggregateKind,aggregateId,aggregateSeq,`${aggregateKind}:${aggregateId}`,JSON.stringify(payload),timestamp);
    return {seq:Number(result.lastInsertRowid),at:timestamp,name,aggregateKind,aggregateId,aggregateSeq,epoch:0,topic:`${aggregateKind}:${aggregateId}`,payload};
  }
  /** 异步任务的事件不属于任何 RPC 请求：直接广播，不进入 pendingEvents。 */
  function emitAsyncEvent(name:string,aggregateKind:string,aggregateId:string,payload:unknown):void {
    const event=writeEvent(name,aggregateKind,aggregateId,payload);
    options.onEvents?.([event]);
  }
  function audit(action: string, subject: string, details: Record<string, unknown> = {}): void {
    db.prepare('INSERT INTO audit_log(id,at,actor,action,subject_kind,subject_id,detail_json,session_id) VALUES(?,?,?,?,?,?,?,?)')
      .run(randomUUID(), now().toISOString(), 'owner', action, 'resource', subject, JSON.stringify(details), null);
  }
  function activeSessions(): unknown[] { return db.prepare('SELECT id,device_label AS deviceLabel,role,created_at AS createdAt,last_seen_at AS lastSeenAt FROM sessions WHERE revoked_at IS NULL ORDER BY created_at DESC').all(); }
  function revoke(id: string): void { db.prepare('UPDATE sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(now().toISOString(),id); }

  async function handle(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const envelope = isRecord(body) ? body : {};
    const suppliedSecret = isRecord(envelope.params) ? envelope.params.apiKey : undefined;
    const id = typeof envelope.id === 'string' && !(typeof suppliedSecret === 'string' && suppliedSecret && envelope.id.includes(suppliedSecret)) ? envelope.id : '';
    try {
      if (!isRecord(body) || typeof envelope.id !== 'string' || envelope.id.length > 128 || typeof envelope.method !== 'string' || !isRecord(envelope.params ?? {})) throw badParams('RPC 请求信封无效');
      if (envelope.protocol !== PROTOCOL_VERSION) throw new AgkerError('AGKER_PROTOCOL_MISMATCH','客户端协议版本与服务端不匹配',{hint:'刷新页面或升级客户端。'});
      const method = envelope.method;
      const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
      if (!handler) throw new AgkerError('AGKER_AUTH_FORBIDDEN','此 RPC 方法当前不可用',{hint:'检查客户端版本或联系管理员。'});
      const session = sessionFrom(req);
      if (!hasPassword() && !isLoopbackAddress(req.socket.remoteAddress)) throw new AgkerError('AGKER_AUTH_REQUIRED','尚未设置访问口令，当前服务仅允许本机访问',{hint:'从 Agker 运行设备本机设置访问口令后再远程访问。'});
      if (!PUBLIC_METHODS.has(method) && !(method === 'auth.password.set' && !hasPassword()) && !(method === 'auth.login')) requireSession({req,res,session,db,now});
      if (MUTATING_METHODS.has(method)) checkCsrf({req,res,session,db,now});
      const params = (envelope.params ?? {}) as Record<string,unknown>;
      const write = !READ_METHODS.has(method);
      const key = envelope.idempotencyKey;
      if (write && (typeof key !== 'string' || key.length < 8 || key.length > 200)) throw badParams('写入方法需要 idempotencyKey（8–200 字符）');
      if (/^(providers|routes|agents|templates)\./.test(method) && session?.role !== 'owner') throw new AgkerError('AGKER_AUTH_FORBIDDEN','此操作仅限所有者',{hint:'使用所有者会话重试。'});
      if (typeof params.apiKey === 'string' && params.apiKey && method.startsWith('providers.') && [key, params.name, params.baseUrl, params.id].some(value => typeof value === 'string' && value.includes(params.apiKey as string))) throw badParams('请只在密钥字段填写密钥。');
      const serialized = JSON.stringify({method,params});
      const payloadHash = method.startsWith('providers.') && params.apiKey !== undefined
        ? createHmac('sha256', secretKey ?? (() => { throw secretUnavailable(); })()).update(serialized).digest('hex')
        : createHash('sha256').update(serialized).digest('hex');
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

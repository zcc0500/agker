import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AgkerDatabase } from '../db/database.js';
import { AgkerError } from '../../shared/errors.js';
import { redactSecrets } from '../agents/manager.js';

export interface ChatRoute { agent: string; providerId: string; modelId: string; revision: number }
export interface ChatAdapterInput { agent: string; executable: string; text: string; modelId: string; signal: AbortSignal; onText: (text: string) => void; onTool: (name: string, state: string, detail?: string) => void }
export type ChatAdapter = (input: ChatAdapterInput) => Promise<void>;
export interface ChatRuntimeOptions { db: AgkerDatabase; now?: () => Date; adapter?: ChatAdapter; emit: (name: string, id: string, epoch: number, payload: unknown) => void }

/** Parses JSONL events emitted by supported CLI streaming modes, with plain-text fallback. */
export function parseAgentStdoutLine(line: string, onText: (text: string) => void, onTool: (name: string, state: string, detail?: string) => void): void {
  if (!line) return;
  let value: unknown;
  try { value = JSON.parse(line); } catch { onText(line); return; }
  if (!value || typeof value !== 'object') return;
  const event = value as Record<string, unknown>;
  const type = String(event.type ?? event.event ?? '');
  const delta = event.delta && typeof event.delta === 'object' ? event.delta as Record<string, unknown> : undefined;
  const content = event.text ?? (typeof event.delta === 'string' ? event.delta : undefined) ?? delta?.text ?? (event.content && typeof event.content === 'string' ? event.content : undefined);
  if (typeof content === 'string') onText(content);
  if (type.includes('tool') || type.includes('command')) {
    const name = String(event.name ?? event.tool_name ?? event.tool ?? '工具步骤');
    const state = String(event.state ?? event.status ?? (type.includes('result') ? 'completed' : 'running'));
    onTool(name, state, typeof event.detail === 'string' ? event.detail : undefined);
  }
  if (event.message && typeof event.message === 'object') {
    const msg = event.message as Record<string, unknown>;
    if (typeof msg.content === 'string') onText(msg.content);
    else if (Array.isArray(msg.content)) for (const block of msg.content) if (block && typeof block === 'object') {
      const part = block as Record<string, unknown>;
      if (part.type === 'text' && typeof part.text === 'string') onText(part.text);
      else if (part.type === 'tool_use') onTool(String(part.name ?? '工具'), 'running');
    }
  }
}

interface CliSpawnOptions { platform?: NodeJS.Platform; comSpec?: string; spawnProcess?: typeof spawn }

/** Build a cmd.exe invocation without ever putting the user prompt in a command string.
 * cmd.exe expands percent variables even inside quotes, so reject expansion/quote/control
 * characters rather than trying to emulate its several parsing layers. Other metacharacters
 * remain inside double-quoted arguments and cannot become operators.
 */
export function windowsCmdInvocation(executable: string, args: string[]): { command: string; args: string[] } {
  const quote = (value: string): string => {
    if (/[\"%!\r\n]/.test(value)) throw new AgkerError('AGKER_AGENT_NOT_READY', 'Agent CLI 参数含不支持的 Windows shell 字符', { hint: '检查模型 ID 或 CLI 安装路径后重试。', status: 409 });
    return `\"${value}\"`;
  };
  const command = `\"${quote(executable)} ${args.map(quote).join(' ')}\"`;
  return { command, args: ['/d', '/s', '/c', command] };
}

export function createCliChatAdapter(options: CliSpawnOptions = {}): ChatAdapter {
  const platform = options.platform ?? process.platform;
  const spawnProcess = options.spawnProcess ?? spawn;
  const comSpec = options.comSpec ?? process.env['ComSpec'] ?? 'cmd.exe';
  return (input) => new Promise((resolve, reject) => {
  const args = input.agent === 'claude' ? ['-p', '--model', input.modelId, '--output-format', 'stream-json', '--verbose']
    : input.agent === 'codex' ? ['exec', '--json', '-c', `model=${input.modelId}`, '-']
    : ['run', '--model', input.modelId, '--format', 'json'];
  const windowsBatch = platform === 'win32' && /\.(cmd|bat)$/i.test(input.executable);
  const invocation = windowsBatch ? windowsCmdInvocation(input.executable, args) : null;
  const child = windowsBatch
    ? spawnProcess(comSpec, invocation!.args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true, windowsVerbatimArguments: true, env: { PATH: process.env.PATH ?? '', NO_COLOR: '1', CI: '1' } })
    : spawnProcess(input.executable, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true, env: { PATH: process.env.PATH ?? '', NO_COLOR: '1', CI: '1' } });
  let pending = '';
  let stderr = '';
  let settled = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const finish = (error?: Error): void => { if (settled) return; settled = true; if (killTimer) clearTimeout(killTimer); input.signal.removeEventListener('abort', abort); error ? reject(error) : resolve(); };
  const terminate = (force: boolean): void => {
    // Killing cmd.exe alone leaves its CLI child holding the output pipes open.
    // taskkill receives only a kernel-assigned numeric PID, never user content.
    if (windowsBatch && child.pid !== undefined) {
      const killer = spawnProcess(`${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\taskkill.exe`, ['/pid', String(child.pid), '/t', ...(force ? ['/f'] : [])], { shell: false, windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => { child.kill(force ? 'SIGKILL' : 'SIGTERM'); });
    } else child.kill(force ? 'SIGKILL' : 'SIGTERM');
  };
  const abort = (): void => { terminate(false); killTimer = setTimeout(() => terminate(true), 1500); killTimer.unref(); };
  input.signal.addEventListener('abort', abort, { once: true });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    pending += chunk;
    const lines = pending.split(/\r?\n/); pending = lines.pop() ?? '';
    for (const line of lines) parseAgentStdoutLine(line, input.onText, input.onTool);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4096).replace(/(Bearer\s+)\S+/gi, '$1***'); });
  child.once('error', () => finish(new AgkerError('AGKER_AGENT_NOT_READY', '无法启动 Agent CLI', { hint: '在「设置 → 智能体」重新检测或安装该 Agent。', status: 409 })));
  child.once('close', (code: number | null) => {
    if (pending) parseAgentStdoutLine(pending, input.onText, input.onTool);
    if (input.signal.aborted) { finish(); return; }
    if (code !== 0) finish(new AgkerError('AGKER_AGENT_NOT_READY', `Agent CLI 退出码异常（${code ?? 'unknown'}）${stderr ? `：${stderr.slice(-300)}` : ''}`, { hint: '检查 Agent 登录状态和 CLI 版本后重试。', status: 409 }));
    else finish();
  });
  child.stdin.end(input.text);
  });
}

export const cliChatAdapter: ChatAdapter = createCliChatAdapter();

export class ChatRuntime {
  readonly #db: AgkerDatabase; readonly #now: () => Date; readonly #adapter: ChatAdapter; readonly #emit: ChatRuntimeOptions['emit'];
  readonly #active = new Map<string, { controller: AbortController; runId: string }>();
  constructor(options: ChatRuntimeOptions) { this.#db=options.db;this.#now=options.now??(()=>new Date());this.#adapter=options.adapter??cliChatAdapter;this.#emit=options.emit; }
  reconcile(): number {
    const rows=this.#db.prepare("SELECT id,conversation_id AS conversationId FROM chat_runs WHERE state IN ('queued','running','stopRequested')").all() as Array<{id:string;conversationId:string}>;
    for(const row of rows) this.#db.immediate(()=>{this.#db.prepare("UPDATE chat_runs SET state='failed',error_code='AGKER_RUN_INTERRUPTED',error_message='服务重启，回合未恢复且不会重放工具调用。',ended_at=? WHERE id=?").run(this.#now().toISOString(),row.id);this.#db.prepare("UPDATE chat_items SET state='failed',updated_at=? WHERE run_id=? AND state='streaming'").run(this.#now().toISOString(),row.id);this.#db.prepare("UPDATE chat_queue SET state='held',error='前一回合因服务重启中断；请手动释放。',updated_at=? WHERE conversation_id=? AND state IN ('queued','sending')").run(this.#now().toISOString(),row.conversationId);});
    return rows.length;
  }
  start(conversationId: string, text: string, runId?: string): {runId:string;state:string} {
    const c=this.#db.prepare('SELECT id,agent_id AS agentId,epoch FROM conversations WHERE id=? AND deleted_at IS NULL').get(conversationId) as {id:string;agentId:string;epoch:number}|undefined;
    if(!c) throw missing('会话');
    const active=this.#active.get(conversationId); if(active) throw new AgkerError('AGKER_STATE_CONFLICT','该会话已有回合运行中',{hint:'等待当前回合结束，或先请求停止。'});
    const route=this.#db.prepare("SELECT r.provider_id AS providerId,r.model_id AS modelId,r.revision,p.enabled,EXISTS(SELECT 1 FROM provider_secrets s WHERE s.provider_id=p.id) AS hasKey FROM agent_routes r JOIN model_providers p ON p.id=r.provider_id WHERE r.agent_id=?").get(c.agentId) as {providerId:string;modelId:string;revision:number;enabled:number;hasKey:number}|undefined;
    if(!route||!route.enabled||!route.hasKey) throw new AgkerError('AGKER_ROUTE_MISSING',`Agent ${c.agentId} 没有可用模型路由`,{hint:'去「设置 → 模型路由」配置启用的服务商、模型和密钥。'});
    const agent=this.#db.prepare('SELECT cli_path AS executable,ready_state AS readyState FROM agents WHERE id=?').get(c.agentId) as {executable:string|null;readyState:string}|undefined;
    if(!agent?.executable||!['installed','unauthenticated','ready'].includes(agent.readyState)) throw new AgkerError('AGKER_AGENT_NOT_READY',`Agent ${c.agentId} 尚未安装或不可运行`,{hint:'去「设置 → 智能体」安装并检测 CLI。',status:409});
    const id=runId??randomUUID(), ts=this.#now().toISOString(), stageId=randomUUID(), userItem=randomUUID(), assistantItem=randomUUID();
    this.#db.immediate(()=>{
      this.#db.prepare('INSERT INTO conversation_stages(id,conversation_id,epoch,route_revision,started_at) VALUES(?,?,?,?,?)').run(stageId,c.id,c.epoch,route.revision,ts);
      this.#db.prepare("INSERT INTO chat_runs(id,conversation_id,stage_id,state,route_revision,started_at) VALUES(?,?,?,'running',?,?)").run(id,c.id,stageId,route.revision,ts);
      const seq=Number((this.#db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM chat_items WHERE conversation_id=?').get(c.id) as {n:number}).n);
      this.#db.prepare("INSERT INTO chat_items(id,conversation_id,stage_id,run_id,seq,epoch,kind,state,body_json,created_at,updated_at) VALUES(?,?,?,?,?,?,'user','final',?,?,?)").run(userItem,c.id,stageId,id,seq+1,c.epoch,JSON.stringify({text}),ts,ts);
      this.#db.prepare("INSERT INTO chat_items(id,conversation_id,stage_id,run_id,seq,epoch,kind,state,body_json,created_at,updated_at) VALUES(?,?,?,?,?,?,'assistant','streaming','{\"text\":\"\"}',?,?)").run(assistantItem,c.id,stageId,id,seq+2,c.epoch,ts,ts);
      this.#db.prepare('UPDATE conversations SET last_activity_at=?,revision=revision+1 WHERE id=?').run(ts,c.id);
      this.#emit('chat.item.appended',c.id,c.epoch,{item:{id:userItem,runId:id,seq:seq+1,kind:'user',state:'final',text}});
      this.#emit('chat.run.state',c.id,c.epoch,{runId:id,state:'running',routeRevision:route.revision});
      this.#emit('chat.item.appended',c.id,c.epoch,{item:{id:assistantItem,runId:id,seq:seq+2,kind:'assistant',state:'streaming',text:''}});
    });
    const controller=new AbortController(); this.#active.set(c.id,{controller,runId:id});
    void this.#execute({conversationId:c.id,epoch:c.epoch,runId:id,stageId,assistantItem,executable:agent.executable,agentId:c.agentId,modelId:route.modelId,controller});
    return {runId:id,state:'running'};
  }
  async #execute(input:{conversationId:string;epoch:number;runId:string;stageId:string;assistantItem:string;executable:string;agentId:string;modelId:string;controller:AbortController}):Promise<void>{
    let text=''; const append=(delta:string)=>{ if(!delta)return; text+=delta; const ts=this.#now().toISOString();this.#db.prepare('UPDATE chat_items SET body_json=?,updated_at=? WHERE id=?').run(JSON.stringify({text}),ts,input.assistantItem);this.#emit('chat.item.delta',input.conversationId,input.epoch,{runId:input.runId,itemId:input.assistantItem,delta}); };
    try { const user=this.#db.prepare("SELECT body_json FROM chat_items WHERE run_id=? AND kind='user' ORDER BY seq DESC LIMIT 1").get(input.runId) as {body_json:string};const payload=JSON.parse(user.body_json) as {text:string};await this.#adapter({agent:input.agentId,executable:input.executable,text:payload.text,modelId:input.modelId,signal:input.controller.signal,onText:append,onTool:(name,state,detail)=>{const ts=this.#now().toISOString(), itemId=randomUUID();this.#db.immediate(()=>{const next=Number((this.#db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM chat_items WHERE conversation_id=?').get(input.conversationId) as {n:number}).n);this.#db.prepare("INSERT INTO chat_items(id,conversation_id,stage_id,run_id,seq,epoch,kind,state,body_json,created_at,updated_at) VALUES(?,?,?,?,?,?,'tool','final',?,?,?)").run(itemId,input.conversationId,input.stageId,input.runId,next,input.epoch,JSON.stringify({name,state,detail}),ts,ts);this.#emit('chat.item.appended',input.conversationId,input.epoch,{item:{id:itemId,runId:input.runId,seq:next,kind:'tool',state:'final',name,stepState:state,detail}});});}}); const stopped=input.controller.signal.aborted;this.#finish(input,stopped?'stopped':'completed',null); }
    catch(error){const safe=error instanceof AgkerError?new AgkerError(error.code,redactSecrets(error.message).slice(0,500),{hint:redactSecrets(error.hint).slice(0,500),status:error.status}):new AgkerError('AGKER_AGENT_NOT_READY','Agent 回合失败',{hint:'检查 Agent 登录状态和 CLI 输出后重试。',status:409});this.#finish(input,input.controller.signal.aborted?'stopped':'failed',safe);}
    finally {if(this.#active.get(input.conversationId)?.runId===input.runId)this.#active.delete(input.conversationId);}
  }
  #finish(i:{conversationId:string;epoch:number;runId:string;stageId:string;assistantItem:string},state:'stopped'|'completed'|'failed',error:AgkerError|null):void{const ts=this.#now().toISOString();this.#db.immediate(()=>{this.#db.prepare('UPDATE chat_runs SET state=?,error_code=?,error_message=?,ended_at=? WHERE id=?').run(state,error?.code??null,error?.message??null,ts,i.runId);this.#db.prepare('UPDATE conversation_stages SET ended_at=?,exit_code=? WHERE id=?').run(ts,state==='completed'?0:state==='stopped'?null:1,i.stageId);this.#db.prepare('UPDATE chat_items SET state=?,updated_at=? WHERE id=?').run(state==='failed'?'failed':'final',ts,i.assistantItem);if(error){this.#db.prepare("UPDATE chat_queue SET state='held',error='前一回合失败；请手动释放。',updated_at=? WHERE conversation_id=? AND state='queued'").run(ts,i.conversationId);const seq=Number((this.#db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM chat_items WHERE conversation_id=?').get(i.conversationId) as {n:number}).n);this.#db.prepare("INSERT INTO chat_items(id,conversation_id,stage_id,run_id,seq,epoch,kind,state,body_json,created_at,updated_at) VALUES(?,?,?,?,?,?,'error','failed',?,?,?)").run(randomUUID(),i.conversationId,i.stageId,i.runId,seq,i.epoch,JSON.stringify({code:error.code,message:error.message,hint:error.hint}),ts,ts);}if(state==='failed')this.#emit('chat.queue.changed',i.conversationId,i.epoch,{state:'held',reason:'run-failed'});this.#emit('chat.run.state',i.conversationId,i.epoch,{runId:i.runId,state,...(error?{error:{code:error.code,message:error.message,hint:error.hint}}:{})});});}
  stop(conversationId:string):{runId:string;state:string}{const active=this.#active.get(conversationId);if(!active)throw new AgkerError('AGKER_STATE_CONFLICT','该会话没有正在运行的回合',{hint:'刷新会话状态后重试。'});const row=this.#db.prepare('SELECT epoch FROM conversations WHERE id=?').get(conversationId) as {epoch:number};if(!active.controller.signal.aborted){this.#db.immediate(()=>{this.#db.prepare("UPDATE chat_runs SET state='stopRequested' WHERE id=? AND state='running'").run(active.runId);this.#emit('chat.run.state',conversationId,row.epoch,{runId:active.runId,state:'stopRequested'});});active.controller.abort();}return {runId:active.runId,state:'stopRequested'};}
}
function missing(label:string):AgkerError{return new AgkerError('AGKER_RESOURCE_REQUIRED',`${label}不存在`,{hint:'刷新列表后重试。',status:404});}

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from './db/database.js';
import { migrate, rollback } from './db/migrations.js';
import { createRpcService } from './rpc.js';
import type { SquadRunner } from './squads/service.js';

type Call = (method:string, params?:Record<string,unknown>, key?:string, auth?:boolean)=>Promise<any>;
type Ctx = { call: Call; db:ReturnType<typeof openDatabase>; restart:()=>void; base:string };

/** 合同夹具：真实 HTTP + 真实 SQLite 文件；restart() 关闭并重新打开数据库、重建 RPC（模拟进程重启，不重放 runner）。squadRunner 省略 = 生产默认 fail-closed runner。 */
async function fixture(squadRunner: SquadRunner | undefined, run: (ctx: Ctx)=>Promise<void>): Promise<void> {
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'agker-squads-'))), file=join(dir,'db.sqlite'); let db=openDatabase({file}); migrate(db);
  const now=()=>new Date(); const build=()=>createRpcService({db,host:'127.0.0.1',startedAt:now().toISOString(),version:'test',now,...(squadRunner?{squadRunner}:{})}); let service=build();
  const server=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));await service.handle(req,res,JSON.parse(Buffer.concat(chunks).toString()));});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r)); const address=server.address(); if(!address||typeof address==='string')throw Error('listen failed');
  const base=`http://127.0.0.1:${address.port}`; let cookie='',csrf='';
  const call:Call=async(method,params={},key=randomUUID(),auth=true)=>{const headers:Record<string,string>={'content-type':'application/json'};if(auth&&cookie){headers.cookie=cookie;headers.origin=base;headers['x-agker-csrf']=csrf;}const response=await fetch(`${base}/api/rpc`,{method:'POST',headers,body:JSON.stringify({id:randomUUID(),protocol:2,method,params,idempotencyKey:key})});const body=await response.json() as any;if(method==='auth.login'){cookie=(response.headers.get('set-cookie')??'').split(';')[0]??'';csrf=String(body.result?.csrfToken??'');}return body;};
  try {const password=randomUUID();assert.equal((await call('auth.password.set',{password})).ok,true);assert.equal((await call('auth.login',{password})).ok,true);await run({call,db,base,restart:()=>{db.close();db=openDatabase({file});migrate(db);service=build();}});} finally {await new Promise<void>(r=>server.close(()=>r()));db.close();rmSync(dir,{recursive:true,force:true});}
}
const sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
async function setup(call:Call) {const squad=(await call('squads.create',{name:'team',leaderAgentId:'claude',members:[{agentId:'claude',role:'leader',capability:'readOnly'},{agentId:'codex',role:'developer',capability:'develop'},{agentId:'opencode',role:'reviewer',capability:'readOnly'}]})).result;const chat=(await call('chat.create',{agent:'claude'})).result;const task=(await call('tasks.create',{title:'squad task',requirement:'run squad',conversationId:chat.id})).result;assert.equal((await call('tasks.start',{id:task.id})).ok,true);return {squad,task,chat};}
async function untilRun(call:Call,id:string,predicate:(detail:any)=>boolean,label:string):Promise<any>{for(let i=0;i<200;i++){const detail=(await call('runs.get',{id})).result;if(detail&&predicate(detail))return detail;await sleep(10);}throw new Error(`等待运行状态超时：${label}`);}

test('010_squads migration rolls back and reapplies',()=>{const db=openDatabase({file:':memory:'});try{assert.equal(migrate(db).to,8);assert.deepEqual(rollback(db,2),{rolledBack:['011_capabilities_workspace','010_squads'],to:6});assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='squad_runs'").get(),undefined);assert.deepEqual(migrate(db).applied,['010_squads','011_capabilities_workspace']);}finally{db.close();}});

test('runs.plan is a stable, auditable, read-only plan: same persisted input → same SHA-256 IDs, nothing is persisted or executed',async()=>{let calls=0;const runner:SquadRunner=async()=>{calls++;return {result:{ok:true}};};await fixture(runner,async({call,db})=>{const {squad,task}=await setup(call);
  const replayed=await call('runs.plan',{squadId:squad.id,taskId:task.id});assert.equal(replayed.ok,true,JSON.stringify(replayed));const first=replayed.result;
  assert.equal(first.plan.readOnly,true);assert.equal(first.plan.execution,'not_started');assert.equal(first.plan.source,'persisted-task-and-squad');assert.equal(first.plan.squadId,squad.id);assert.equal(first.plan.taskId,task.id);assert.equal(first.plan.taskTitle,'squad task');assert.equal(first.plan.squadRevision,Number(squad.revision));assert.deepEqual(first.plan.memberTemplates,[{agentId:'claude',capability:'readOnly',templates:[]},{agentId:'codex',capability:'develop',templates:[]},{agentId:'opencode',capability:'readOnly',templates:[]}]);
  assert.equal(first.works.length,1);assert.equal(first.works[0].agentId,'codex');assert.equal(first.works[0].capability,'develop');assert.match(first.works[0].id,/^[a-f0-9]{64}$/);assert.match(first.plan.id,/^[a-f0-9]{64}$/);assert.ok(first.works[0].brief.includes('squad task')&&first.works[0].brief.includes('run squad'));
  assert.deepEqual((await call('runs.plan',{squadId:squad.id,taskId:task.id})).result,first); // 同输入确定性
  const before=Number((db.prepare('SELECT COUNT(*) AS n FROM squad_runs').get() as {n:number}).n);assert.equal(before,0,'runs.plan 不落库');assert.equal(calls,0,'runs.plan 不启动 Agent');assert.equal((await call('runs.list',{})).result.items.length,0);
  // 模板变化 → 规划内容与 ID 随之变化（可审计来源）
  const bound=await call('templates.bind',{agent:'codex',templateId:'builtin-implementer',isDefault:true});assert.equal(bound.ok,true,JSON.stringify(bound));
  const withTemplate=(await call('runs.plan',{squadId:squad.id,taskId:task.id})).result;assert.notEqual(withTemplate.plan.id,first.plan.id);assert.deepEqual(withTemplate.plan.memberTemplates.find((m:any)=>m.agentId==='codex'),{agentId:'codex',capability:'develop',templates:[{id:'builtin-implementer',name:'实现',role:'implementer',capability:'develop'}]});assert.ok(withTemplate.works[0].brief.includes('模板：实现'));assert.equal(withTemplate.plan.readOnly,true);assert.equal(withTemplate.plan.execution,'not_started');
  assert.deepEqual((await call('runs.plan',{squadId:squad.id,taskId:task.id})).result,withTemplate);
  // 只规划不启动：仍未落库、未调用 runner
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM squad_runs').get() as {n:number}).n),0);assert.equal(calls,0);
});});

test('runs.plan rejects non in_progress tasks, invalid input, and non-owner callers',async()=>{await fixture(async()=>({result:{ok:true}}),async({call})=>{const {squad,task}=await setup(call);
  const draft=(await call('tasks.create',{title:'draft',requirement:'draft only'})).result;const notStarted=await call('runs.plan',{squadId:squad.id,taskId:draft.id});assert.equal(notStarted.ok,false);assert.equal(notStarted.error.code,'AGKER_STATE_CONFLICT');
  assert.equal((await call('runs.plan',{squadId:randomUUID(),taskId:task.id})).error.code,'AGKER_RESOURCE_REQUIRED');
  assert.equal((await call('runs.plan',{squadId:squad.id,taskId:randomUUID()})).error.code,'AGKER_RESOURCE_REQUIRED');
  assert.equal((await call('runs.plan',{squadId:squad.id,taskId:task.id},undefined,false)).error.code,'AGKER_AUTH_REQUIRED');
  // 公共 RPC 没有 runner/命令配置面：夹带的 runner 参数被忽略而不是被采用
  const sneaky=await call('runs.plan',{squadId:squad.id,taskId:task.id,runner:'evil',command:'rm -rf /',squadRunner:{kind:'x'}});assert.equal(sneaky.ok,true,JSON.stringify(sneaky));assert.equal(JSON.stringify(sneaky.result).includes('evil'),false);assert.equal(JSON.stringify(sneaky.result).includes('rm -rf'),false);
});});

test('runs.list paginates newest-first with stable ordering across equal timestamps, filters by status, and restores history after restart',async()=>{const runner:SquadRunner=async(input)=>({result:{agent:input.agentId}});await fixture(runner,async({call,restart})=>{const {squad,task}=await setup(call);
  // 造 3 条 finished 运行（隐式检查分页）
  const ids:string[]=[];
  for(let i=0;i<3;i++){const started=(await call('runs.start',{squadId:squad.id,taskId:task.id,plan:`plan ${i}`,works:[{agentId:'codex',brief:`work ${i}`}]})).result;await untilRun(call,started.id,(d)=>d.works.every((w:any)=>w.state==='completed'),'completed');assert.equal((await call('runs.finish',{id:started.id})).result.state,'finished');ids.push(started.id);}
  const page1=await call('runs.list',{limit:2});assert.equal(page1.ok,true,JSON.stringify(page1));assert.equal(page1.result.items.length,2);assert.equal(page1.result.items[0].state,'finished');assert.equal(page1.result.items[0].works.length,1);assert.equal(page1.result.items[0].works[0].state,'completed');assert.equal(page1.result.items[0].works[0].result!==null,true);assert.equal(page1.result.items[0].works[0].resultJson,undefined);assert.equal(typeof page1.result.items[0].plan,'string');assert.equal(typeof page1.result.items[0].planJson,'undefined');assert.ok(page1.result.nextCursor);
  const page2=await call('runs.list',{limit:2,cursor:page1.result.nextCursor});assert.equal(page2.ok,true,JSON.stringify(page2));assert.equal(page2.result.items.length,1);assert.equal(page2.result.nextCursor,null);
  const seen=[...page1.result.items,...page2.result.items].map((r:any)=>r.id);assert.deepEqual([...seen].sort(),[...ids].sort());assert.equal(new Set(seen).size,3,'分页不重复');
  const all=await call('runs.list',{status:'finished'});assert.equal(all.result.items.length,3);assert.equal((await call('runs.list',{status:'paused'})).result.items.length,0);
  // 按开始时间倒序 + 同时间戳按 id 倒序（数据库层校验，不依赖时钟）
  const listed=all.result.items as Array<{id:string;startedAt:string}>;for(let i=1;i<listed.length;i++){const prev=listed[i-1]!,cur=listed[i]!;assert.ok(prev.startedAt>cur.startedAt||(prev.startedAt===cur.startedAt&&prev.id>cur.id),'newest-first stable order');}
  // 重启后历史仍在且可继续分页
  restart();const restored=await call('runs.list',{limit:2,status:'finished'});assert.equal(restored.ok,true,JSON.stringify(restored));assert.equal(restored.result.items.length,2);assert.equal(restored.result.items[0].state,'finished');assert.ok(restored.result.nextCursor);const restored2=await call('runs.list',{limit:2,status:'finished',cursor:restored.result.nextCursor});assert.equal(restored2.result.items.length,1);assert.equal(restored2.result.nextCursor,null);
  assert.deepEqual(restored.result.items.map((r:any)=>r.id),page1.result.items.map((r:any)=>r.id),'重启后列表快照相同');
  // 99 条以外的数据量下不会因 limit 溢出
  assert.equal((await call('runs.list',{limit:200})).result.items.length,3);
  // 表里有 plan_json：runs.list 的 plan 字段被还原成对象，与 runs.get 一致
  assert.deepEqual((await call('runs.get',{id:ids[0]})).result.plan,(await call('runs.list',{})).result.items.find((r:any)=>r.id===ids[0]).plan);
});});

test('runs.list validates limit, cursor, and status filters without leaking internals',async()=>{await fixture(async()=>({result:{ok:true}}),async({call})=>{for(const bad of [0,-1,1.5,201,'10',Number.MAX_SAFE_INTEGER+1,{},[]]){assert.equal((await call('runs.list',{limit:bad})).error.code,'AGKER_HTTP_BAD_REQUEST',`limit=${String(bad)}`);}
  assert.equal((await call('runs.list',{status:'bogus'})).error.code,'AGKER_HTTP_BAD_REQUEST');assert.equal((await call('runs.list',{status:5})).error.code,'AGKER_HTTP_BAD_REQUEST');
  for(const cursor of ['not-base64!!','e30=','bm90IGpzb24=','W10=',Buffer.from(JSON.stringify({at:1,id:'x'})).toString('base64'),Buffer.from(JSON.stringify({at:'',id:'x'})).toString('base64'),'A'.repeat(600),5]){assert.equal((await call('runs.list',{cursor})).error.code,'AGKER_HTTP_BAD_REQUEST',`cursor=${String(cursor).slice(0,20)}`);}
  assert.equal((await call('runs.list',{},undefined,false)).error.code,'AGKER_AUTH_REQUIRED');
  const ok=await call('runs.list',{});assert.deepEqual(ok.result,{items:[],nextCursor:null});
});});

async function send(call:Call, method:string, params:Record<string,unknown>, idempotencyKey:string):Promise<any>{return call(method,params,idempotencyKey,true);}
test('runs.plan/list are read methods: no idempotency key/receipt required, while runs.start still requires a key',async()=>{await fixture(async()=>({result:{ok:true}}),async({call,db})=>{const {squad,task}=await setup(call);
  const listed=await send(call,'runs.list',{},'');assert.equal(listed.ok,true,`runs.list 不需要幂等键：${JSON.stringify(listed)}`);const planned=await send(call,'runs.plan',{squadId:squad.id,taskId:task.id},'');assert.equal(planned.ok,true,`runs.plan 不需要幂等键：${JSON.stringify(planned)}`);const started=await send(call,'runs.start',{squadId:squad.id,taskId:task.id,plan:'p',works:[{agentId:'codex',brief:'b'}]},'');assert.equal(started.ok,false);assert.equal(started.error.code,'AGKER_HTTP_BAD_REQUEST');
  const receipts=Number((db.prepare("SELECT COUNT(*) AS n FROM mutation_receipts WHERE method IN ('runs.list','runs.plan')").get() as {n:number}).n);assert.equal(receipts,0);
});});

test('injected runner only binds to loopback server; non-loopback host is refused before any DB work',async()=>{const {startServer}=await import('./http/server.js');const {createLogger}=await import('./log.js');const {AGKER_VERSION}=await import('../shared/version.js');
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'agker-loop-')));const db=openDatabase({file:join(dir,'agker.db')});migrate(db);
  try{const config={version:AGKER_VERSION,host:'0.0.0.0',port:0,home:dir,homeSource:'env' as const,dataDir:join(dir,'data'),logDir:join(dir,'logs'),dbFile:join(dir,'agker.db'),publicDir:null,packaged:false,nodePath:process.execPath,npmPath:'',npmRegistry:''};const logger=createLogger({level:'error',logDir:null,sink:()=>{}});
    const runner:SquadRunner=async()=>({result:{ok:true}});
    await assert.rejects(()=>startServer({config,logger,db,squadRunner:runner}),/loopback/);
    // 不注入 runner 时非 loopback 可启动（生产默认 fail-closed 由 SquadService 默认 runner 保证）
    const plain=await startServer({config:{...config,host:'127.0.0.1'},logger,db});await plain.close();
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}});

test('runs are loopback-bound at the RPC layer too: createRpcService refuses an injected runner when host is not loopback',async()=>{const db=openDatabase({file:':memory:'});try{migrate(db);assert.throws(()=>createRpcService({db,host:'0.0.0.0',startedAt:new Date().toISOString(),version:'test',squadRunner:async()=>({result:{}})}),/loopback/);}finally{db.close();}});

test('default (uninjected) runner fails closed: work becomes failed with a visible reason, never fake success',async()=>{await fixture(undefined,async({call})=>{const {squad,task}=await setup(call);const started=await call('runs.start',{squadId:squad.id,taskId:task.id,plan:'p',works:[{agentId:'codex',brief:'b'}]});assert.equal(started.ok,true,JSON.stringify(started));
  const detail=await untilRun(call,started.result.id,(d)=>d.works.every((w:any)=>w.state==='failed'),'default runner failure');assert.equal(detail.state,'failed');assert.equal(detail.works[0].delivered,0);assert.match(detail.works[0].error,/No safe multi-agent runner configured/);assert.equal(detail.works[0].result,null);
  // 收尾被阻塞（失败未关闭），关闭后能收尾，失败结论保留
  assert.equal((await call('runs.finish',{id:started.result.id})).error.code,'AGKER_SQUAD_FINISH_BLOCKED');
  assert.equal((await call('runs.closeWork',{id:detail.works[0].id,reason:'runner 未配置'})).result.state,'closed');const finished=await call('runs.finish',{id:started.result.id});assert.equal(finished.result.state,'finished');assert.equal(finished.result.works[0].state,'closed');assert.equal(finished.result.works[0].delivered,0);
});});

test('pause/resume keeps unfinished work queued and never reruns completed work',async()=>{let seen:Array<{agentId:string;brief:string;attempt:number}>=[];const runner:SquadRunner=async(input)=>{seen.push({agentId:input.agentId,brief:input.brief,attempt:input.attempt});await sleep(25);return {result:{agent:input.agentId,brief:input.brief}};};await fixture(runner,async({call})=>{const {squad,task}=await setup(call);
  const started=(await call('runs.start',{squadId:squad.id,taskId:task.id,plan:'p',works:[{agentId:'codex',brief:'w1'},{agentId:'codex',brief:'w2'},{agentId:'codex',brief:'w3'}]})).result;
  await sleep(5);const paused=await call('runs.pause',{id:started.id,reason:'test pause'});assert.equal(paused.result.state,'paused');assert.equal(paused.result.paused_reason,'test pause');
  // 暂停后：正在跑的 develop 被中止并记为 failed（明确原因、不计成功），未启动的仍 queued
  const afterPause=await untilRun(call,started.id,(d)=>d.works.some((w:any)=>w.state==='failed')&&d.works.every((w:any)=>['failed','queued'].includes(w.state)),'pause settle');
  assert.ok(afterPause.works.every((w:any)=>w.delivered===0));
  assert.ok(afterPause.works.some((w:any)=>w.state==='failed'&&/暂停/.test(w.error)));
  assert.equal((await call('runs.pause',{id:started.id})).error.code,'AGKER_STATE_CONFLICT','已暂停不能再暂停');
  // 暂停期间 finish 被未处理项阻塞
  assert.equal((await call('runs.finish',{id:started.id})).error.code,'AGKER_SQUAD_FINISH_BLOCKED');
  assert.equal((await call('runs.resume',{id:started.id})).result.state,'running');
  // 队列中的工作继续执行；已完成的不重跑
  const done=await untilRun(call,started.id,(d)=>d.works.every((w:any)=>['completed','failed','closed'].includes(w.state)),'resume drain');
  assert.equal(done.works.filter((w:any)=>w.state==='completed').length,2,'queued 的 w2/w3 恢复后完成');
  assert.equal(done.works.filter((w:any)=>w.state==='failed').length,1,'被中止的 w1 记为 failed 不冒充成功');
  assert.equal(seen.filter(x=>x.brief==='w2').length,1);assert.equal(seen.filter(x=>x.brief==='w3').length,1);assert.equal(seen.filter(x=>x.brief==='w1').length,1);
  // 关闭失败项后可收尾；失败仍保留
  await call('runs.closeWork',{id:done.works.find((w:any)=>w.state==='failed').id,reason:'已由 w2/w3 覆盖'});
  const finished=(await call('runs.finish',{id:started.id})).result;assert.equal(finished.state,'finished');assert.equal(finished.works.filter((w:any)=>w.state==='completed').length,2);assert.equal(finished.works.filter((w:any)=>w.state==='closed').length,1);
});});

test('cancel flips queued work to cancelled, aborts running work, and settles to cancelled only after the runner confirms',async()=>{let observedAbort=false;const runner:SquadRunner=async(input)=>{await new Promise<void>((resolve,reject)=>{const timer=setTimeout(resolve,5000);input.signal.addEventListener('abort',()=>{observedAbort=true;clearTimeout(timer);setTimeout(()=>reject(new Error('aborted')),15);},{once:true});});return {result:{}};};await fixture(runner,async({call})=>{const {squad,task}=await setup(call);const started=(await call('runs.start',{squadId:squad.id,taskId:task.id,plan:'p',works:[{agentId:'codex',brief:'long run'}]})).result;await sleep(10);
  const cancel=await call('runs.cancel',{id:started.id});assert.equal(cancel.result.state,'cancelRequested');assert.equal(cancel.result.ended_at,null,'请求取消 ≠ 已终止');
  const settled=await untilRun(call,started.id,(d)=>d.state==='cancelled','cancel settle');assert.ok(observedAbort,'runner signal 被中止');assert.equal(settled.works[0].state,'cancelled');assert.ok(settled.ended_at);assert.equal(settled.works[0].delivered,0);
  assert.equal((await call('runs.cancel',{id:started.id})).error.code,'AGKER_STATE_CONFLICT','终态不可再取消');
  const again=await call('runs.finish',{id:started.id});assert.equal(again.result.state,'finished');
});});

test('failed work retries create a new attempt (retry_of, attempt+1), keep the original failure, and finish is never deadlocked',async()=>{let calls=0;const runner:SquadRunner=async(input)=>{calls++;if(input.attempt<3)throw new Error(`boom ${input.attempt}`);return {result:{ok:true,attempt:input.attempt}};};await fixture(runner,async({call,db})=>{const {squad,task}=await setup(call);const started=(await call('runs.start',{squadId:squad.id,taskId:task.id,plan:'p',works:[{agentId:'codex',brief:'flaky'}]})).result;
  // attempt 1 失败 → finish 被阻塞并列出阻塞项
  let detail=await untilRun(call,started.id,(d)=>d.works.some((w:any)=>w.state==='failed'),'first failure');const original=detail.works[0];assert.equal(original.attempt,1);assert.equal(detail.state,'failed');assert.ok(original.error.includes('boom 1'));assert.equal(original.delivered,0);
  const blocked=await call('runs.finish',{id:started.id});assert.equal(blocked.error.code,'AGKER_SQUAD_FINISH_BLOCKED');assert.equal(blocked.error.details.blockers.length,1);assert.equal(blocked.error.details.blockers[0].id,original.id);
  // 原失败项不可重复重试；重试生成新 work，retry_of 指向原项
  const retry1=(await call('runs.retryWork',{id:original.id})).result;assert.equal(retry1.attempt,2);assert.equal(retry1.retry_of,original.id);assert.notEqual(retry1.id,original.id);assert.equal((await call('runs.retryWork',{id:original.id})).error.code,'AGKER_STATE_CONFLICT');
  detail=await untilRun(call,started.id,(d)=>d.works.some((w:any)=>w.id===retry1.id&&w.state==='failed'),'second failure');assert.match(detail.works.find((w:any)=>w.id===retry1.id).error,/boom 2/);
  // 第二次重试成功 → 原两项仍是 failed（不计成功），第三次重试后才完成
  const retry2=(await call('runs.retryWork',{id:retry1.id})).result;assert.equal(retry2.attempt,3);assert.equal(retry2.retry_of,retry1.id);
  detail=await untilRun(call,started.id,(d)=>d.works.find((w:any)=>w.id===retry2.id)?.state==='completed','third attempt completes');assert.equal(detail.works.find((w:any)=>w.id===retry2.id).delivered,1);assert.equal(detail.works.find((w:any)=>w.id===retry2.id).result.ok,true);
  assert.equal(detail.works.filter((w:any)=>w.state==='failed').length,2,'旧失败项仍为 failed，结论不冒充成功');
  // 仍有未关闭的失败项 → finish 仍被阻塞；逐一关闭后可以收尾（不存在永久卡死）
  const stillBlocked=await call('runs.finish',{id:started.id});assert.equal(stillBlocked.error.code,'AGKER_SQUAD_FINISH_BLOCKED');assert.equal(stillBlocked.error.details.blockers.length,2);
  const closed1=await call('runs.closeWork',{id:original.id,reason:'已被 attempt 3 取代'});assert.equal(closed1.result.state,'closed');assert.equal(closed1.result.delivered,0);assert.equal(closed1.result.attempt,1,'关闭不改写 try 次数/结果');
  const closed2=await call('runs.closeWork',{id:retry1.id,reason:'已被 attempt 3 取代'});assert.equal(closed2.result.state,'closed');
  const finished=(await call('runs.finish',{id:started.id})).result;assert.equal(finished.state,'finished');assert.equal((await call('runs.finish',{id:started.id})).result.state,'finished','finish 幂等');
  assert.equal(calls,3);
  // 所有 work 记录可见（含 retry 链），审计可追溯
  const rows=db.prepare('SELECT id,attempt,state,retry_of AS retryOf,delivered FROM squad_works ORDER BY created_at,id').all();assert.equal(rows.length,3);assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM squad_works WHERE state=\'closed\' AND closed_reason IS NOT NULL').get() as {n:number}).n),2);
});});

test('finish never deadlocks after finish-able cleanup: closes queued work on cancel and handles runner that succeeds after abort signal ignoring',async()=>{const runner:SquadRunner=async(input)=>{await sleep(20);return {result:{late:true,agent:input.agentId}};};await fixture(runner,async({call})=>{const {squad,task}=await setup(call);const started=(await call('runs.start',{squadId:squad.id,taskId:task.id,plan:'p',works:[{agentId:'codex',brief:'a'},{agentId:'codex',brief:'b'}]})).result;await sleep(2);const cancelled=await call('runs.cancel',{id:started.id});assert.equal(cancelled.ok,true,JSON.stringify(cancelled));
  // runner 忽略 abort、迟到的结果不能把 cancelled 的 work 改写成 completed
  const detail=await untilRun(call,started.id,(d)=>d.state==='cancelled','settle');assert.equal(detail.works.every((w:any)=>w.state==='cancelled'),true);assert.equal(detail.works.every((w:any)=>w.delivered===0),true);
  assert.equal((await call('runs.finish',{id:started.id})).result.state,'finished');
});});

test('pause then close queued work then finish terminates a paused run (no stuck backlog)',async()=>{const runner:SquadRunner=async()=>{await sleep(100);return {result:{ok:true}};};await fixture(runner,async({call})=>{const {squad,task}=await setup(call);const started=(await call('runs.start',{squadId:squad.id,taskId:task.id,plan:'p',works:[{agentId:'codex',brief:'only'}]})).result;await sleep(5);const paused=(await call('runs.pause',{id:started.id})).result;assert.equal(paused.state,'paused');
  const detail=await untilRun(call,started.id,(d)=>d.works.every((w:any)=>w.state==='failed'||w.state==='queued'),'pause settled');
  // 失败项 + 排队项都要关闭才能 finish（收尾语义：不可留下未处理工作）
  const blocked=await call('runs.finish',{id:started.id});assert.equal(blocked.error.code,'AGKER_SQUAD_FINISH_BLOCKED');
  for(const w of detail.works.filter((w:any)=>['failed','queued'].includes(w.state))){const closed=await call('runs.closeWork',{id:w.id,reason:'暂停后人工收尾'});assert.equal(closed.result.state,'closed');}
  assert.equal((await call('runs.finish',{id:started.id})).result.state,'finished');
  // 关闭失败工作不计成功：closed 与 completed 分辨清楚
  const finalDetail=(await call('runs.get',{id:started.id})).result;assert.equal(finalDetail.works[0].state,'closed');assert.equal(finalDetail.works[0].delivered,0);
});});

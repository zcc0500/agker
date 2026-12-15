// Independent integration: real Chromium -> real Rust WebSocket -> throwaway SQLite.
// Only the existing deterministic CLI fixture runs. No interception, model, NAS or user HOME.
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {mkdtemp,mkdir,symlink,rm,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'
import net from 'node:net'
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),require=createRequire(import.meta.url)
const {chromium}=require(process.env.AGKER_PLAYWRIGHT_MODULE||'playwright')
const fixture=path.join(root,'tests/fixture-claude.mjs')
assert.match(await readFile(fixture,'utf8'),/Deterministic protocol fixture, never invokes a model or a tool/)
const home=await mkdtemp(path.join(tmpdir(),'agker-task-conversation-independent-')),bin=path.join(home,'fixture-bin')
let child,browser,page,logs='',passed=0
const check=(condition,label)=>{assert.ok(condition,label);console.log(`PASS ${++passed} ${label}`)}
const listener=net.createServer();await new Promise(r=>listener.listen(0,'127.0.0.1',r));const port=listener.address().port;await new Promise(r=>listener.close(r))
const base=`http://127.0.0.1:${port}`
const env={HOME:home,PATH:bin,AGKER_HOME:home,AGKER_HOST:'127.0.0.1',AGKER_PORT:String(port),AGKER_PUBLIC:process.env.AGKER_TEST_PUBLIC||path.join(root,'dist'),AGKER_NPM_GLOBAL:path.join(home,'empty-prefix'),AGKER_NODE_DOWNLOAD:'0',AGKER_NODE:process.execPath,AGKER_NPM:path.join(home,'no-npm'),LANG:'C.UTF-8'}
async function start(){child=spawn(process.env.AGKER_BIN||path.join(root,'target/debug/agker'),[],{env,detached:true,stdio:['ignore','pipe','pipe']});child.on('error',e=>{logs+=e.message});child.stdout.on('data',b=>{logs+=b});child.stderr.on('data',b=>{logs+=b});for(let n=0;n<200;n++){if(child.exitCode!==null)break;try{if((await fetch(base+'/health',{signal:AbortSignal.timeout(500)})).ok)return}catch{}await new Promise(r=>setTimeout(r,50))}throw Error('isolated gateway startup failed: '+logs)}
async function stop(){if(!child)return;const p=child;child=null;if(p.exitCode!==null)return;await new Promise(resolve=>{p.once('exit',resolve);try{process.kill(-p.pid,'SIGKILL')}catch{resolve()}})}
function sql(code,...args){const result=spawnSync('/usr/bin/python3',['-I','-c',`import sqlite3,sys,json\nc=sqlite3.connect(sys.argv[1])\nc.execute('PRAGMA foreign_keys=ON')\n${code}`,path.join(home,'agker.db'),...args],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);return result.stdout.trim()?JSON.parse(result.stdout):null}
// Browser-owned socket: no Node RPC shortcut and no mock transport; token remains inside page.
async function connect(){await page.goto(base);await page.evaluate(async()=>{const {token}=await(await fetch('/session')).json();const ws=new WebSocket(`${location.origin.replace('http:','ws:')}/rpc`);await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=()=>reject(Error('test WebSocket unavailable'))});let seq=0;const waits=new Map();ws.onmessage=e=>{const reply=JSON.parse(e.data);const waiter=waits.get(reply.id);if(waiter){waits.delete(reply.id);clearTimeout(waiter.timer);waiter.resolve(reply)}};window.__taskReviewRpc=(method,params={},auth='valid')=>new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>{waits.delete(id);reject(Error(`${method} timeout`))},12000);waits.set(id,{resolve,timer});const body={...params};if(auth==='valid')body.token=token;else if(auth==='wrong')body.token='wrong-isolated-token';ws.send(JSON.stringify({jsonrpc:'2.0',id,method,params:body}))});window.__taskReviewClose=()=>ws.close()})}
async function reply(method,params={},auth='valid'){return page.evaluate(({method,params,auth})=>window.__taskReviewRpc(method,params,auth),{method,params,auth})}
async function rpc(method,params={}){const r=await reply(method,params);assert.equal(r.error,undefined,`${method}: ${r.error?.message}`);return r.result}
async function denied(method,params={},code=-32602,auth='valid'){const r=await reply(method,params,auth);assert.equal(r.error?.code,code,`${method} should reject ${auth}: ${JSON.stringify(r.error)}`);assert.equal(r.result,undefined);return r.error}
async function until(read,predicate,label){const end=Date.now()+18000;while(Date.now()<end){const result=await read();if(predicate(result))return result;await new Promise(r=>setTimeout(r,40))}throw Error(`timed out: ${label}`)}
async function runTask(id){await rpc('tasks.submitPlan',{id,plan:'Run only the harmless local deterministic fixture.'});await rpc('tasks.approve',{id});const run=await rpc('tasks.run',{id});await denied('conversations.delete',{id:run.conversationId,confirm:true},-32009);await until(()=>rpc('tasks.get',{id}),t=>t.status==='review','task review');return run}
async function chat(id,prompt,model){const run=await rpc('chat.send',{conversationId:id,prompt,...(model?{model}:{})});await until(()=>rpc('conversations.history',{conversationId:id}),p=>p.run?.status==='completed','chat completed');return run}
async function refresh(){await connect();await page.locator('#tab-chats').click();assert.equal(await page.locator('#conversation-grouping').inputValue(),'task','fresh app must default to task grouping');await page.locator('.conversation-group[data-task-id="legacy-a"]').waitFor()}
try{
 await mkdir(bin);await symlink(process.execPath,path.join(bin,'node'));await symlink(fixture,path.join(bin,'claude'));await start();await stop()
 // An old database's audit, NOT the new relation writer. Includes deleted IDs,
 // multiple runs sharing one cid, cross-task historical reuse, and misleading titles.
 sql(`
for id,title in [('legacy-a','LEGACY_ALPHA'),('legacy-b','LEGACY_BETA'),('legacy-last','LAST_POINTER_ONLY')]:
 c.execute('INSERT INTO tasks VALUES(?,?,?,?,?,?,?)',(id,title,'pending','claude',None,1700000000000,1700000000000))
 c.execute('INSERT INTO task_details(task_id) VALUES(?)',(id,))
for id,title in [('legacy-shared','LEGACY_ALPHA'),('legacy-only-pointer','LAST_POINTER_ONLY'),('legacy-normal','LEGACY_ALPHA'),('legacy-coop','COLLAB_NOT_TASK')]:
 c.execute('INSERT INTO conversations(id,title,agent,created_at,updated_at) VALUES(?,?,?,?,?)',(id,title,'claude',1700000000000,1700000000000))
c.execute('UPDATE task_details SET conversation_id=? WHERE task_id=?',('legacy-only-pointer','legacy-last'))
for task,run,cid in [('legacy-a','legacy-run-1','legacy-shared'),('legacy-a','legacy-run-2','legacy-shared'),('legacy-a','legacy-run-missing','legacy-deleted'),('legacy-b','legacy-cross-run','legacy-shared')]:
 c.execute('INSERT INTO task_events(task_id,kind,to_status,actor,run_id,conversation_id,created_at) VALUES(?,?,?,?,?,?,?)',(task,'conversation_attached','running','runtime',run,cid,1700000000000))
# A rework record carrying the previous cid is NOT a new execution.
c.execute('INSERT INTO task_events(task_id,kind,to_status,actor,conversation_id,created_at) VALUES(?,?,?,?,?,?)',('legacy-last','rework','pending','session-user','legacy-only-pointer',1700000000001))
# An archived-format ordinary transcript whose 508 events cross the UI's 500-event page.
c.execute('INSERT INTO conversations(id,title,agent,created_at,updated_at) VALUES(?,?,?,?,?)',('legacy-paged','PAGED_TRANSCRIPT','claude',1700000000000,1700000000000))
c.execute('INSERT INTO messages VALUES(?,?,?,?,?,?)',('paged-user','legacy-paged','user','PAGED_USER','claude',1700000000000))
c.execute('INSERT INTO chat_runs(id,conversation_id,agent,status,fingerprint,user_message_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',('paged-run','legacy-paged','claude','completed','synthetic','paged-user',1700000000000,1700000000000))
frames=[{'type':'user','text':'PAGED_USER'},{'type':'started'}]+[{'type':'text','delta':'PAGE_%03d '%i} for i in range(505)]+[{'type':'completed','status':'completed'}]
for seq,event in enumerate(frames,1):
 c.execute('INSERT INTO chat_events VALUES(?,?,?,?,?,?)',('legacy-paged',seq,'paged-run','claude',json.dumps(event),1700000000000))
c.commit()`)
 await start();browser=await chromium.launch({headless:true,executablePath:process.env.AGKER_TEST_BROWSER_EXECUTABLE || undefined});page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(15000);const errors=[];page.on('pageerror',e=>errors.push(e.message));await connect()
 await rpc('messages.append',{conversationId:'legacy-normal',role:'assistant',text:'LEGACY_BODY_NEEDLE'})
 const legacy=await rpc('tasks.conversations',{}),aLinks=legacy.links.filter(l=>l.taskId==='legacy-a')
 check(aLinks.length===3&&aLinks.filter(l=>l.conversationId==='legacy-shared').length===2,'legacy exact attachment audit retains two runs for one cid')
 check(aLinks.find(l=>l.runId==='legacy-run-missing')?.conversationExists===false,'deleted execution is explicitly missing, not silently lost')
 check(!legacy.links.some(l=>l.taskId==='legacy-last'||l.conversationId==='legacy-normal'),'title, last pointer and rework audit never invent ownership')
 check(legacy.links.some(l=>l.taskId==='legacy-b'&&l.conversationId==='legacy-shared'),'historical cross-task reuse is preserved per task rather than stolen')
 assert.deepEqual((await rpc('tasks.conversations',{taskId:'legacy-a'})).links,aLinks)
 await denied('tasks.conversations',{taskId:'missing-fixture-task'},-32001)
 for(const auth of ['missing','wrong']){await denied('tasks.conversations',{},-32010,auth);await denied('tasks.conversations',{taskId:'legacy-a'},-32010,auth);await denied('conversations.create',{title:'UNAUTHORIZED_WRITE',taskId:'legacy-a',agent:'claude'},-32010,auth)}
 check(!(await rpc('conversations.list')).some(c=>c.title==='UNAUTHORIZED_WRITE'),'new relation read/create fail closed for missing and wrong token without writes')
 const before=(await rpc('conversations.list')).length
 for(const taskId of ['',null,42,{}]){await denied('tasks.conversations',{taskId});await denied('conversations.create',{title:'INVALID_TASK_TYPE',taskId,agent:'claude'})}
 await denied('conversations.create',{title:'ROLLBACK_MISSING_TASK',taskId:'missing-fixture-task',agent:'claude'},-32001)
 check((await rpc('conversations.list')).length===before,'invalid taskId atomically rolls back conversation creation')
 const task=await rpc('tasks.create',{title:'ISOLATED_TASK_NEEDLE',description:'Synthetic independent integration test only.',agent:'claude'}),other=await rpc('tasks.create',{title:'ISOLATED_OTHER_TASK',agent:'claude'})
 const discussion=await rpc('conversations.create',{title:'DISCUSSION_BODY',agent:'claude',taskId:task.id})
 assert.deepEqual((await rpc('tasks.conversations',{taskId:task.id})).links.map(l=>[l.conversationId,l.kind,l.source,l.runId]),[[discussion.id,'discussion','explicit',null]])
 const beforeDiscussionChat=await rpc('tasks.get',{id:task.id});await chat(discussion.id,'DISCUSSION_IS_NOT_EXECUTION')
 assert.deepEqual(await rpc('tasks.get',{id:task.id}),beforeDiscussionChat)
 check((await rpc('tasks.conversations',{taskId:task.id})).links.every(l=>l.kind==='discussion'&&l.runId===null),'discussion chat does not create execution ownership, plan approval or task transition')
 const first=await runTask(task.id)
 await denied('conversations.delete',{id:first.conversationId,confirm:false})
 await rpc('tasks.rework',{id:task.id,reason:'Synthetic redo, keep attempt one evidence.'})
 const second=await runTask(task.id)
 check(first.conversationId!==second.conversationId&&first.runId!==second.runId,'redo creates a distinct durable attempt and execution conversation')
 const links=(await rpc('tasks.conversations',{taskId:task.id})).links
 check(links.length===3&&links.filter(l=>l.kind==='execution').map(l=>l.runId).includes(first.runId)&&links.some(l=>l.runId===second.runId),'task relation includes discussion and all execution attempts after rework')
 check((await rpc('tasks.conversations',{taskId:other.id})).links.length===0,'unrelated task receives no discussion or execution ownership')
 const projectPath=path.join(home,'workspaces','fixture-project');await mkdir(projectPath,{recursive:true})
 const project=await rpc('projects.add',{name:'SYNTHETIC_PROJECT',path:projectPath,confirm:true})
 const squad=await rpc('squads.create',{name:'SYNTHETIC_COLLAB_REFERENCE',agents:['claude']})
 await rpc('squads.setProject',{squadId:squad.id,projectId:project.id})
 const collab=await rpc('squads.run',{squadId:squad.id,prompt:'Synthetic collaboration only, never task ownership.',requestId:'independent-collab-1',steps:[{agent:'claude',role:'REVIEW',instruction:'Return the harmless deterministic fixture response.'}]})
 const collabDone=await until(()=>rpc('squads.getRun',{runId:collab.run.id}),r=>r.status==='review','collaboration review')
 const collabCid=collabDone.steps[0].conversationId
 check(typeof collabCid==='string'&&(await rpc('tasks.conversations',{})).links.every(l=>l.conversationId!==collabCid),'real collaboration conversation is not inferred to be a task execution')
 await denied('conversations.delete',{id:collabCid,confirm:true})
 check(true,'real collaboration reference still prevents hard deletion')
 const nativeSessions=sql(`print(json.dumps(c.execute('SELECT conversation_id,session_id FROM chat_sessions WHERE conversation_id IN (?,?)',(sys.argv[2],sys.argv[3])).fetchall()))`,first.conversationId,second.conversationId)
 check(nativeSessions.length===2&&new Set(nativeSessions.map(r=>r[1])).size===2,'separate task runs persist independent native sessions in real SQLite')
 // Existing ordinary chat remains resumable; merely organizing by task never changes scope.
 const ordinary=await rpc('conversations.create',{title:'ISOLATED_TASK_NEEDLE',agent:'claude'})
 const normal1=await chat(ordinary.id,'ORDINARY_FIRST'),normal2=await chat(ordinary.id,'ORDINARY_SECOND')
 let history=await rpc('conversations.history',{conversationId:ordinary.id})
 check(history.events.some(e=>e.event.text?.includes('模拟恢复成功：第 2 轮')),'ordinary conversation resumes its native context, not the task context')
 const sessionsBefore=sql(`print(json.dumps(c.execute('SELECT session_id FROM chat_sessions WHERE conversation_id=?',(sys.argv[2],)).fetchall()))`,ordinary.id)
 await chat(ordinary.id,'MODEL_SCOPE_CHANGE','independent-fixture-model');await chat(ordinary.id,'MODEL_SCOPE_BACK')
 const sessionsAfter=sql(`print(json.dumps(c.execute('SELECT session_id FROM chat_sessions WHERE conversation_id=?',(sys.argv[2],)).fetchall()))`,ordinary.id)
 check(sessionsBefore.length===1&&sessionsAfter.length===3&&new Set(sessionsAfter.map(r=>r[0])).size===3,'A-B-A route/model changes create fresh native epochs rather than stale resumes')
 let cursor=0,seqs=[],runIds=new Set(),pages=0
 do{const p=await rpc('conversations.history',{conversationId:ordinary.id,afterSeq:cursor,limit:2});assert.ok(p.events.every(e=>e.seq>cursor));seqs.push(...p.events.map(e=>e.seq));p.events.forEach(e=>runIds.add(e.runId));if(p.events.length)assert.ok(p.nextSeq>cursor);cursor=p.nextSeq;pages++;if(!p.hasMore)break;assert.ok(pages<100)}while(true)
 history=await rpc('conversations.history',{conversationId:ordinary.id})
 check(pages>2&&new Set(seqs).size===seqs.length&&seqs.length===history.events.length&&runIds.has(normal1.runId)&&runIds.has(normal2.runId),'real history pagination has monotonic cursors, no duplicates, and all ordinary turns')
 await denied('conversations.history',{conversationId:ordinary.id,afterSeq:999999,limit:2})
 await denied('conversations.history',{conversationId:ordinary.id,limit:501})
 check((await rpc('tasks.conversations',{})).links.every(l=>l.conversationId!==ordinary.id),'ordinary matching-title chat is never task-owned')
 // Missing-token deletion and active chat protection are exercised against Rust, not UI flags.
 const active=await rpc('chat.send',{conversationId:ordinary.id,prompt:'DELETE_BUSY_FIXTURE'})
 await denied('conversations.delete',{id:ordinary.id,confirm:true},-32009)
 for(const auth of ['missing','wrong'])await denied('conversations.delete',{id:discussion.id,confirm:true},-32010,auth)
 await until(()=>rpc('conversations.history',{conversationId:ordinary.id}),p=>p.run?.id===active.runId&&p.run.status==='completed','busy chat ends')
 await denied('conversations.delete',{id:discussion.id,confirm:true})
 await rpc('conversations.archive',{id:discussion.id,archived:true})
 check((await rpc('tasks.conversations',{taskId:task.id})).links.find(l=>l.conversationId===discussion.id)?.conversationExists===true,'archive retains explicit discussion link while hard delete is rejected')
 await rpc('conversations.archive',{id:first.conversationId,archived:true})
 await refresh()
 const group=page.locator(`.conversation-group[data-task-id="${task.id}"]`)
 check(await page.locator('#conversation-grouping').inputValue()==='task'&&await group.locator(`.conversation-row[data-id="${second.conversationId}"]`).count()===1,'real app default task grouping renders execution under its task')
 check(await page.locator(`[data-group-key="unlinked"] .conversation-row[data-id="${ordinary.id}"]`).count()===1,'matching-title ordinary conversation remains in real unlinked UI group')
 await page.locator('[data-group-key="unlinked"] .conversation-row[data-id="legacy-paged"] .conversation-item').click()
 await page.waitForFunction(()=>document.querySelector('#messages').textContent.includes('PAGE_504')&&document.querySelector('#conversation-run-state').dataset.state==='done')
 check((await page.locator('#messages .msg[data-role="user"]').count())===1&&(await page.locator('#messages .msg[data-role="assistant"]').count())===1,'actual UI traverses more than 500 persisted events without duplicate messages')
 await page.locator('.conversation-group[data-task-id="legacy-a"] [data-action="open-task"]').click()
 await page.locator('#task-conversations li[data-run-id="legacy-run-missing"]').waitFor()
 check(await page.locator('#task-conversations li[data-kind="execution"]').count()===3&&await page.locator('#task-conversations li[data-conversation-id="legacy-shared"] button').count()===2,'task detail exposes every historical run, not just the last cid')
 check(await page.locator('#task-conversations li[data-run-id="legacy-run-missing"] button').count()===0,'missing historical conversation has no dangerous open button')
 await page.locator('#task-detail-close').click();await page.locator('#tab-chats').click();await group.locator('[data-action="open-task"]').click()
 await page.locator(`#task-conversations li[data-conversation-id="${first.conversationId}"]`).waitFor()
 check(await page.locator(`#task-conversations li[data-conversation-id="${first.conversationId}"]`).innerText().then(t=>t.includes('已归档')),'task details explicitly label archived execution')
 await page.locator(`#task-conversations li[data-conversation-id="${first.conversationId}"] button`).click()
 await page.waitForFunction(()=>!document.querySelector('.task-detail').open)
 await page.waitForFunction(()=>document.querySelector('#messages').textContent.includes('模拟第一轮已保存'))
 check(true,'archived execution opens actual persisted gateway transcript from task detail')
 await page.locator('#conversation-search').fill('ISOLATED_TASK_NEEDLE')
 await page.waitForFunction(()=>document.querySelector('#conversations > .conversation-empty')?.textContent.startsWith('搜索结果')&&!document.querySelector('#conversations').hasAttribute('aria-busy'))
 await group.waitFor();check(await group.locator(`.conversation-row[data-id="${second.conversationId}"]`).count()===1,'task-title search preserves task association instead of flattening')
 await page.locator('#conversation-search').fill('LEGACY_BODY_NEEDLE');await page.locator(`[data-group-key="unlinked"] .conversation-row[data-id="legacy-normal"]`).waitFor()
 check(true,'real SQLite message search preserves unlinked ownership')
 await page.locator('#conversation-search').fill('');await page.getByRole('button',{name:'已归档',exact:true}).click();await group.locator(`.conversation-row[data-id="${discussion.id}"]`).waitFor()
 check(await group.locator(`.conversation-row[data-id="${first.conversationId}"]`).count()===1,'archive filter keeps discussion and execution inside the same task group')
 await page.locator('#conversation-filter [data-archive="false"]').click()
 await group.locator('[data-action="open-task"]').click();await page.locator('[data-action="task-discussion-create"]').click();await page.waitForFunction(()=>!document.querySelector('.task-detail').open)
 await until(()=>rpc('tasks.conversations',{taskId:task.id}),p=>p.links.filter(l=>l.kind==='discussion').length===2,'UI creates explicit task discussion')
 check(true,'real task detail discussion action reaches atomic Rust taskId creation')
 // Execution history supports intentional deletion; audit stays as non-clickable missing.
 await rpc('conversations.delete',{id:first.conversationId,confirm:true})
 check((await rpc('tasks.conversations',{taskId:task.id})).links.find(l=>l.runId===first.runId)?.conversationExists===false,'execution deletion retains historical association as missing')
 await rpc('conversations.delete',{id:ordinary.id,confirm:true})
 check(!(await rpc('conversations.search',{query:'ORDINARY_SECOND'})).results.some(c=>c.id===ordinary.id),'ordinary deletion removes real FTS documents and does not touch task links')
 const beforeRestart=(await rpc('tasks.conversations',{})).links
 await page.evaluate(()=>window.__taskReviewClose());await stop();await start();await connect()
 assert.deepEqual((await rpc('tasks.conversations',{})).links,beforeRestart)
 check(true,'real gateway restart is idempotent for legacy, discussion, multi-run and missing links')
 const integrity=sql(`print(json.dumps({'integrity':c.execute('PRAGMA integrity_check').fetchone()[0],'foreignKeys':c.execute('PRAGMA foreign_key_check').fetchall()}))`)
 check(integrity.integrity==='ok'&&integrity.foreignKeys.length===0,'throwaway SQLite passes integrity and foreign-key checks')
 const protectedDeletes=sql(`
checks=[]
for table,id in [('tasks',sys.argv[2]),('tasks','legacy-a'),('conversations',sys.argv[3])]:
 c.execute('SAVEPOINT independent_delete')
 try:
  c.execute('DELETE FROM '+table+' WHERE id=?',(id,))
  checks.append(False)
 except sqlite3.IntegrityError:
  checks.append(True)
 finally:
  c.execute('ROLLBACK TO independent_delete')
  c.execute('RELEASE independent_delete')
print(json.dumps(checks))`,task.id,discussion.id)
 check(protectedDeletes.every(Boolean),'actual SQLite FK/trigger independently block task-history and explicit-discussion hard deletes')
 check(errors.length===0,'no Chromium runtime errors across actual gateway interactions')
 if(process.env.AGKER_TEST_ARTIFACT_DIR){await mkdir(process.env.AGKER_TEST_ARTIFACT_DIR,{recursive:true});await page.locator('.conversation-group[data-task-id="legacy-a"]').waitFor();await page.screenshot({path:path.join(process.env.AGKER_TEST_ARTIFACT_DIR,'task-conversation-real-gateway.png')})}
 console.log(`PASS ${passed} independent real-gateway groups; no mock UI, model, NAS, or production changes`)
}catch(error){console.error(logs);throw error}finally{await browser?.close();await stop();await rm(home,{recursive:true,force:true})}

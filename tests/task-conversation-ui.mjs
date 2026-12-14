// Real Chromium against local memory-only DTO fixtures. No NAS, database or model calls.
import assert from 'node:assert/strict'
import http from 'node:http'
import {readFile,mkdir,realpath} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
const require=createRequire(import.meta.url)
const {chromium}=require(process.env.AGKER_PLAYWRIGHT_MODULE||'playwright')
const root=fileURLToPath(new URL('../',import.meta.url))
const publicDir=process.env.AGKER_TEST_PUBLIC||path.join(root,'dist')
assert.ok(path.isAbsolute(publicDir),'AGKER_TEST_PUBLIC must be an absolute path')
const publicRoot=await realpath(publicDir)
const insidePublic=filename=>{const relative=path.relative(publicRoot,filename);return relative!==''&&!path.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith('..'+path.sep)}
const html=`<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/dist/style.css"><link rel="stylesheet" href="/dist/mobile.css"><title>Task conversation fixture</title><body>
<label>搜索<input id="conversation-search"></label><select id="conversation-grouping"><option value="task">按任务</option><option value="project">按项目</option><option value="time">按时间</option></select>
<div id="conversation-filter"><button data-archive="false" aria-pressed="true">使用中</button><button data-archive="true" aria-pressed="false">已归档</button></div><ul id="conversations"></ul>
<h2 id="selected">未选择</h2><textarea id="prompt" aria-label="草稿"></textarea><button id="reconnect">重连</button><button id="refresh">刷新</button><button id="relation-error">关联错误</button><p id="notice"></p>
<div id="board"></div><p id="conversation-run-state"></p><button id="retry-conversation" hidden>重试</button><div id="conversation-loading" hidden></div><div id="welcome-state"></div><div id="messages"></div>
<script type="module">
import {createConversationList} from '/dist/lib/conversation-list.js';import {createTaskBoard} from '/dist/task-view.js';import {createConversationFeed} from '/dist/conversation-feed.js';
const $=id=>document.getElementById(id), now=Date.now();let cid=null,failRelations=false,requestNo=0;
const tasks=[{id:'task-a',title:'相同标题',status:'review',agent:'claude',updated_at:now,dependencies:[],events:[]},{id:'task-b',title:'相同标题',status:'pending',agent:'claude',updated_at:now,dependencies:[],events:[]}];
const conversations=[{id:'old',title:'第一轮执行',agent:'claude',archived:false,updated_at:now-3000},{id:'new',title:'重做执行',agent:'claude',archived:false,updated_at:now},{id:'other',title:'另一任务讨论',agent:'claude',archived:false,updated_at:now},{id:'plain',title:'相同标题',agent:'claude',archived:false,updated_at:now}];
const links=[{taskId:'task-a',conversationId:'old',runId:'attempt-1',kind:'execution',source:'task_audit',createdAt:now-3000,conversationExists:true},{taskId:'task-a',conversationId:'new',runId:'attempt-2',kind:'execution',source:'task_audit',createdAt:now-2000,conversationExists:true},{taskId:'task-a',conversationId:'new',runId:'attempt-3',kind:'execution',source:'task_audit',createdAt:now-1000,conversationExists:true},{taskId:'task-a',conversationId:'deleted',runId:'attempt-gone',kind:'execution',source:'task_audit',createdAt:now-500,conversationExists:false},{taskId:'task-b',conversationId:'other',runId:null,kind:'discussion',source:'explicit',createdAt:now,conversationExists:true}];
const requests=[];window.fixture={requests,pendingExplanations:null,
  addPreflightTasks:()=>tasks.push(
    {id:'preflight',title:'预检目标',status:'ready',agent:'claude',plan:'fixture plan',updated_at:now,dependencies:['dep','missing-dep'],events:[]},
    {id:'dep',title:'<strong>前置检查</strong>',status:'review',updated_at:now},
  ),
  finishDependencies:()=>{tasks.find(t=>t.id==='dep').status='done';tasks.push({id:'missing-dep',title:'恢复的前置任务',status:'done',updated_at:now})},
  switchConversation:id=>{cid=id},
};
async function rpc(method,p={}){requests.push({method,...p});switch(method){
case 'conversations.list':return structuredClone(conversations);
case 'conversations.search':{const results=conversations.filter(c=>(c.title+(c.id==='old'?'消息关键字':'')).includes(p.query));if(p.query==='慢搜索')await new Promise(resolve=>setTimeout(resolve,600));return {results:structuredClone(results)}}
case 'tasks.list':return structuredClone(tasks);
case 'tasks.get':return structuredClone(tasks.find(t=>t.id===p.id));
 case 'tasks.explain':{
   if(window.fixture.pendingExplanations&&p.id==='preflight')return new Promise(resolve=>window.fixture.pendingExplanations.push(resolve));
   if(window.fixture.failExplain)throw Error('fixture preflight unavailable');
   if(window.fixture.explanation)return structuredClone(window.fixture.explanation);
   const {id,status,dependencies=[]}=tasks.find(t=>t.id===p.id);
   const blockedDependencies=status==='ready'?dependencies.filter(id=>!tasks.some(t=>t.id===id&&t.status==='done')):[];
   const reason=status!=='ready'?'status_not_ready':blockedDependencies.length?'dependencies_not_done':null;
   return {taskId:id,status,storeStartable:reason===null,reason,blockedDependencies,missingProjectId:null};
 }
case 'tasks.conversations':if(failRelations){failRelations=false;throw Error('fixture relation unavailable')}return {links:structuredClone(links.filter(l=>!p.taskId||l.taskId===p.taskId))};
case 'projects.list':return [{id:'p',name:'测试项目'}];case 'agents.list':return [{id:'claude',installed:true,capabilities:{conversationAdapter:true}}];case 'conversations.configuration':return {projectId:'p'};
case 'conversations.run':return {run:null};case 'conversations.watch':return {events:[],hasMore:false,run:null};case 'conversations.unwatch':return {};
case 'conversations.archive':{const c=conversations.find(c=>c.id===p.id);c.archived=p.archived;return {conversation:structuredClone(c)}}
case 'conversations.create':{const c={id:'discussion-'+(++requestNo),title:p.title,agent:p.agent,archived:false,updated_at:Date.now()};conversations.push(c);links.push({taskId:p.taskId,conversationId:c.id,kind:'discussion',source:'explicit',runId:null,createdAt:Date.now(),conversationExists:true});return structuredClone(c)}
case 'tasks.rework':{if(!p.reason)throw Error('reason required');const task=tasks.find(t=>t.id===p.id);task.status='pending';task.updated_at++;return structuredClone(task)}
default:throw Error('Unexpected fixture RPC '+method)}}
const feed=createConversationFeed({rpc,currentId:()=>cid,addMessage:()=>{},renderMessage:()=>{},onBusy:()=>{},notify:()=>{}});
async function open(id,title){feed.saveDraft(cid,$('prompt').value);cid=id;localStorage.setItem('agker.activeConversation',id);$('selected').textContent=id;$('prompt').value=feed.readDraft(id);await feed.load(id);list.set(await rpc('conversations.list'));}
const notify=message=>$('notice').textContent=message;
const board=createTaskBoard($('board'),rpc,notify,open,{currentConversationId:()=>cid,onConversationsChanged:()=>list.refresh()});
const list=createConversationList({root:$('conversations'),search:$('conversation-search'),rpc,currentId:()=>cid,open,openTask:id=>board.open(id),changed:()=>{},removed:()=>{},notify});
$('prompt').oninput=()=>feed.saveDraft(cid,$('prompt').value);
$('reconnect').onclick=async()=>{feed.disconnected();list.set(await rpc('conversations.list'));await list.refresh();if(cid)await feed.load(cid,{reconnect:true})};$('refresh').onclick=()=>list.refresh();$('relation-error').onclick=()=>{failRelations=true;void list.refresh()};
Object.assign(window.fixture,{openTask:board.open,refreshBoard:board.refresh});
await Promise.all([list.refresh(),board.refresh()]);const saved=localStorage.getItem('agker.activeConversation');if(conversations.some(c=>c.id===saved))await open(saved);document.body.dataset.ready='true';
</script></body></html>`
const server=http.createServer(async(req,res)=>{
  let pathname
  try{pathname=decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname)}catch{res.writeHead(400);res.end();return}
  if(pathname==='/'){res.setHeader('Content-Type','text/html; charset=utf-8');res.end(html);return}
  if(!pathname.startsWith('/dist/')){res.writeHead(403);res.end();return}
  const filename=path.resolve(publicRoot,pathname.slice('/dist/'.length))
  if(!insidePublic(filename)){res.writeHead(403);res.end();return}
  try{const resolved=await realpath(filename);if(!insidePublic(resolved)){res.writeHead(403);res.end();return}const content=await readFile(resolved);res.setHeader('Content-Type',filename.endsWith('.css')?'text/css':'text/javascript');res.end(content)}catch{res.writeHead(404);res.end()}
})
let browser
try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const base='http://127.0.0.1:'+server.address().port
  assert.equal(await (await fetch(base+'/dist/task-view.js')).text(),await readFile(path.join(publicRoot,'task-view.js'),'utf8'),'serve the selected public directory, never an implicit source fallback')
  for(const pathname of ['/task-view.js','/dist/%2e%2e%2fCargo.toml','/dist/%2fetc/passwd'])assert.equal((await fetch(base+pathname)).status,403,'refuse paths outside the selected public directory')
  browser=await chromium.launch({headless:true,executablePath:process.env.AGKER_TEST_BROWSER_EXECUTABLE || undefined})
  const page=await browser.newPage({viewport:{width:1100,height:900}}),errors=[]
  page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message))
  await page.goto('http://127.0.0.1:'+server.address().port);await page.locator('body[data-ready=true]').waitFor()
  const group=id=>page.locator('#conversations .conversation-group[data-task-id="'+id+'"]')
  const row=id=>page.locator('#conversations .conversation-row[data-id="'+id+'"] .conversation-item')
  assert.equal(await group('task-a').locator('.conversation-row').count(),2,'deduplicate sidebar conversation, not task runs')
  assert.match(await group('task-a').innerText(),/2 次执行/)
  assert.equal(await group('task-b').locator('.conversation-row[data-id=other]').count(),1,'same task title does not merge IDs')
  assert.equal(await page.locator('[data-group-key=unlinked] .conversation-row[data-id=plain]').count(),1,'matching title never implies ownership')
  await row('old').click();await page.locator('#prompt').fill('第一轮草稿')
  const result=page.locator('#task-explain-result'), refreshExplain=page.locator('#task-explain-refresh')
  const explainShows=text=>page.waitForFunction(text=>document.getElementById('task-explain-result').textContent.includes(text),text)
  const pass={taskId:'preflight',status:'ready',storeStartable:true,reason:null,blockedDependencies:[],missingProjectId:null}
  await page.evaluate(()=>{window.fixture.addPreflightTasks();return window.fixture.refreshBoard()})
  await page.locator('#board').getByRole('button',{name:'预检目标',exact:true}).click()
  await explainShows('前置任务尚未验收')
  assert.ok((await result.innerText()).includes('<strong>前置检查</strong>、missing-dep'),'dependency names are literal text; missing names fall back to IDs')
  assert.equal(await result.locator('strong').count(),0)
  await page.locator('#task-reason').fill('保留未保存的验收意见')
  await page.evaluate(()=>window.fixture.finishDependencies())
  await refreshExplain.click();await explainShows('仅存储条件满足')
  assert.match(await result.innerText(),/不代表 CLI 已安装、认证通过或模型就绪/)
  assert.equal(await page.locator('#task-reason').inputValue(),'保留未保存的验收意见')
  assert.equal(await refreshExplain.evaluate(button=>document.activeElement===button),true)
  await page.evaluate(()=>window.fixture.refreshBoard())
  assert.equal(await page.locator('#task-reason').inputValue(),'保留未保存的验收意见','board refresh preserves dirty form draft')

  await page.evaluate(()=>{window.fixture.failExplain=true})
  await refreshExplain.click();await explainShows('读取失败，暂无法确认')
  await page.evaluate(()=>{window.fixture.failExplain=false})
  for(const [patch,text] of [
    [{storeStartable:false,reason:'no_approved_plan'},'没有已批准的执行计划'],
    [{storeStartable:false,reason:'project_reference_missing',missingProjectId:'gone-project'},'绑定的项目不存在（gone-project）'],
    [{reason:'future_code'},'无法识别'],
    [{blockedDependencies:null},'无法识别'],
    [{status:'pending'},'状态与任务详情不一致'],
    [{taskId:'task-b'},'无法识别'],
  ]){
    await page.evaluate(dto=>{window.fixture.explanation=dto},{...pass,...patch})
    await refreshExplain.click();await explainShows(text)
    assert.doesNotMatch(await result.innerText(),/仅存储条件满足/)
  }
  assert.equal(await page.locator('[data-action="tasks.run"]').isEnabled(),true,'preflight is not a run authorization gate')
  const deliver=(dto=pass,index=0)=>page.evaluate(async ({dto,index})=>{
    window.fixture.pendingExplanations.splice(index,1)[0](dto)
    // Drain the fixture RPC's promise chain before inspecting the DOM.
    await new Promise(resolve=>setTimeout(resolve,0))
  },{dto,index})
  await page.evaluate(()=>{window.fixture.explanation=null;window.fixture.pendingExplanations=[]})
  await refreshExplain.click()
  await page.evaluate(()=>window.fixture.openTask('task-b'))
  const pendingText='无法启动：任务当前为「待规划」，尚不处于可执行状态。'
  await explainShows(pendingText)
  await deliver()
  assert.equal(await result.innerText(),pendingText,'late result must not overwrite another task')

  await page.evaluate(()=>window.fixture.openTask('preflight'))
  await explainShows('正在读取启动预检')
  await page.evaluate(()=>window.fixture.switchConversation('other'))
  await deliver();await explainShows('会话已切换')
  await refreshExplain.click();await refreshExplain.click()
  await deliver({...pass,storeStartable:false,reason:'no_approved_plan'},1)
  await explainShows('没有已批准的执行计划')
  await deliver()
  assert.match(await result.innerText(),/没有已批准的执行计划/,'an older refresh must not overwrite the latest result')
  await refreshExplain.click()
  await page.locator('#task-detail-close').click()
  await deliver()
  assert.equal(await page.locator('.task-detail').isVisible(),false)
  assert.doesNotMatch(await result.textContent(),/仅存储条件满足/,'late success must not appear after close')
  const mutations=await page.evaluate(()=>window.fixture.requests.filter(r=>['tasks.run','tasks.approve'].includes(r.method)))
  assert.deepEqual(mutations,[],'opening or refreshing preflight must not start or approve anything')
  await page.evaluate(()=>{window.fixture.pendingExplanations=null;window.fixture.switchConversation('old')})
  await row('new').click();await page.locator('#prompt').fill('重做草稿')
  await row('old').click();assert.equal(await page.locator('#prompt').inputValue(),'第一轮草稿')
  await page.locator('#reconnect').click();await page.waitForFunction(()=>document.querySelector('#conversation-run-state').dataset.state==='ready')
  assert.equal(await page.locator('#selected').innerText(),'old');assert.equal(await page.locator('#prompt').inputValue(),'第一轮草稿')
  assert.equal(await row('old').getAttribute('aria-current'),'true')
  await page.locator('#conversation-search').fill('消息关键字');await page.waitForFunction(()=>document.querySelectorAll('#conversations .conversation-row').length===1)
  assert.equal(await group('task-a').locator('.conversation-row[data-id=old]').count(),1,'body search preserves task group')
  await page.locator('#reconnect').click();await page.waitForFunction(()=>document.querySelector('#conversation-run-state').dataset.state==='ready')
  assert.equal(await page.locator('#conversation-search').inputValue(),'消息关键字');assert.equal(await page.locator('#conversations .conversation-row').count(),1,'reconnect snapshot does not widen active search')
  await page.locator('#conversation-search').fill('相同标题');await row('plain').waitFor();assert.equal(await group('task-a').locator('.conversation-row').count(),2,'task-title search includes explicitly linked chats')
  await page.locator('#conversation-search').fill('慢搜索');await page.waitForFunction(()=>window.fixture.requests.some(r=>r.query==='慢搜索'))
  await page.locator('#conversation-search').fill('消息关键字');await row('old').waitFor();await page.waitForTimeout(650)
  assert.equal(await row('old').count(),1,'late old search cannot replace newest search');assert.equal(await page.locator('#prompt').inputValue(),'第一轮草稿')
  await page.locator('#conversation-search').fill('');await row('new').waitFor()
  await page.getByRole('button',{name:'第一轮执行的操作',exact:true}).click();await page.getByRole('menuitem',{name:'归档',exact:true}).click()
  await page.waitForFunction(()=>!document.querySelector('#conversations .conversation-row[data-id=old]'))
  assert.equal(await page.locator('#selected').innerText(),'old','archive does not replace current selection')
  await page.getByRole('button',{name:'已归档',exact:true}).click();await row('old').waitFor();assert.equal(await group('task-a').locator('.conversation-row').count(),1)
  await group('task-a').locator('[data-action=open-task]').click();await page.locator('#task-conversations [data-run-id=attempt-3]').waitFor()
  assert.equal(await page.locator('#task-conversations [data-kind=execution]').count(),4,'each audit attempt retained, including repeated conversation and missing')
  assert.equal(await page.locator('#task-conversations [data-run-id=attempt-gone] button').count(),0)
  assert.match(await page.locator('#task-conversations [data-run-id=attempt-1]').innerText(),/已归档/)
  await page.locator('#task-reason').fill('重新规划');await page.locator('[data-action="tasks.rework"]').click()
  await page.waitForFunction(()=>document.querySelector('#task-detail-status').dataset.status==='pending')
  assert.equal(await page.locator('#task-conversations [data-kind=execution]').count(),4,'rework never clears prior execution navigation')
  await page.locator('#task-detail-close').click()
  await page.getByRole('button',{name:'使用中',exact:true}).click();await row('new').waitFor()
  await page.setViewportSize({width:390,height:844})
  await group('task-a').locator('[data-action=open-task]').click();await page.locator('[data-action=task-discussion-create]').waitFor()
  assert.ok(await page.locator('.task-detail').evaluate(dialog=>dialog.getBoundingClientRect().left>=0&&dialog.getBoundingClientRect().right<=innerWidth&&dialog.scrollWidth<=dialog.clientWidth+1),'390px task dialog stays inside viewport')
  if(process.env.AGKER_TEST_ARTIFACT_DIR){assert.ok(path.isAbsolute(process.env.AGKER_TEST_ARTIFACT_DIR));await mkdir(process.env.AGKER_TEST_ARTIFACT_DIR,{recursive:true});await page.locator('#task-conversations-heading').scrollIntoViewIfNeeded();await page.screenshot({path:path.join(process.env.AGKER_TEST_ARTIFACT_DIR,'task-conversation-mobile.png')})}
  await page.locator('[data-action=task-discussion-create]').click();await page.waitForFunction(()=>document.querySelector('#selected').textContent==='discussion-1')
  assert.equal(await group('task-a').locator('.conversation-row[data-id=discussion-1]').count(),1,'mobile task discussion attaches by ID')
  assert.equal(await page.evaluate(()=>window.fixture.requests.filter(r=>r.method==='conversations.create'&&r.taskId==='task-a').length),1)
  await page.locator('#prompt').fill('讨论草稿');await row('new').click();assert.equal(await page.locator('#prompt').inputValue(),'重做草稿')
  await page.reload();await page.locator('body[data-ready=true]').waitFor();assert.equal(await page.locator('#selected').innerText(),'new');assert.equal(await page.locator('#prompt').inputValue(),'重做草稿')
  await page.locator('#relation-error').click();await page.getByRole('button',{name:'重试关联',exact:true}).waitFor();assert.equal(await row('plain').count(),1,'association failure never hides normal chats')
  await page.getByRole('button',{name:'重试关联',exact:true}).click();await page.getByRole('button',{name:'重试关联',exact:true}).waitFor({state:'detached'})
  await page.locator('#conversation-grouping').selectOption('project');await page.waitForFunction(()=>document.querySelector('#conversations').textContent.includes('测试项目'))
  await page.locator('#conversation-grouping').selectOption('time');await page.getByText('今天',{exact:true}).waitFor()
  assert.deepEqual(errors,[])
  console.log('PASS task conversation Chromium: explicit IDs, same-title isolation, multi-run/rework/missing, unlinked, body/task search races, archive/current selection, drafts/reconnect/reload, mobile discussion, relation retry, project/time')
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}

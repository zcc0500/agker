// Real Chromium contract test for the sequential collaboration view. Mock RPC, packaged dist assets,
// no provider, NAS, account, credential or real Agent. Verifies ordered same-Agent handoffs,
// final-only human review, stable retry, stale-refresh protection and narrow layout.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'

const require = createRequire(import.meta.url)
const {chromium} = require(process.env.AGKER_PLAYWRIGHT_MODULE || 'playwright')
const dist = path.resolve(process.env.AGKER_TEST_PUBLIC || fileURLToPath(new URL('../dist/', import.meta.url)))
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/collaboration.css"></head><body><main id="view-team">
<div class="page-heading"><div><h2 id="team-heading">团队协作</h2></div><button id="collab-refresh" class="ghost">刷新团队与运行</button></div>
<p id="collab-feedback" role="status"></p><div class="team-layout"><section class="team-config"><h3>团队配置</h3>
<form id="new-squad"><label for="squad-name">团队名称</label><input id="squad-name" required><div id="agent-picks"></div><select id="squad-create-project"><option value="">选择登记项目</option></select><p id="squad-project-help"></p><a id="squad-register-project" href="#" hidden>登记项目</a><button id="squad-create" type="submit">创建团队</button></form><div id="squad-list"></div></section>
<section><h3 id="squad-title"></h3><form id="squad-project-form"><select id="squad-project"></select><button id="squad-project-save" type="submit">保存项目</button><p id="squad-project-status"></p></form><form id="squad-compose"><textarea id="squad-prompt"></textarea><button id="collab-preset" type="button">预设</button><button id="collab-add-step" type="button">添加步骤</button><ol id="collab-steps"></ol><span id="collab-launch-hint"></span><button id="squad-send" type="submit">启动</button></form>
<select id="collab-run-select"><option value="">暂无运行</option></select><p id="collab-run-status"></p><button id="collab-pause" type="button" hidden>暂停</button><button id="collab-resume" type="button" hidden>继续</button><button id="collab-stop" type="button" hidden>stop</button><input id="collab-action-reason"><div id="squad-log"></div>
<form id="collab-review" hidden><textarea id="collab-review-note"></textarea><button id="collab-accept" type="submit">验收</button><button id="collab-reject" type="button">拒绝</button></form><ol id="collab-event-list"></ol></section></div></main>
<script>window.addEventListener('error',event=>{window.__bootError=event.message})</script><script type="module">import {createCollaborationView} from '/lib/collaboration-view.js';
let tokenReady=false; const calls=[];
window.view=createCollaborationView({root:document.querySelector('#view-team'),notify:message=>{window.notice=message},
 rpc:async(method,params)=>{calls.push({method,params}); if(!tokenReady) throw new Error('授权未就绪'); return window.mockRpc(method,params)},
 onOpenConversation:(id,title,agent)=>{window.opened={id,title,agent}}});
window.calls=calls; window.start=()=>{tokenReady=true;view.connectionChanged(true);}; window.stop=()=>view.connectionChanged(false); window.toggle=v=>view.setVisible(v);</script></body></html>`

const server = http.createServer(async (request,response) => {
  const file = request.url === '/' ? null : request.url.split('?')[0]
  if (!file) { response.setHeader('content-type','text/html'); response.end(html); return }
  if (request.url === '/app') {
    const index = await readFile(path.join(dist,'index.html'))
    response.setHeader('content-type','text/html'); response.end(index); return
  }
  try {
    const data = await readFile(path.join(dist,file.replace(/^\//,'')))
    response.setHeader('content-type',file.endsWith('.css')?'text/css':'text/javascript'); response.end(data)
  } catch { response.statusCode = 404; response.end() }
})
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))

let browser
try {
  browser = await chromium.launch({headless:true,executablePath:process.env.AGKER_TEST_BROWSER_EXECUTABLE || undefined})
  const page = await browser.newPage({viewport:{width:1280,height:900}})
  const errors = []; page.on('pageerror',error => errors.push(error.message))
  page.on('requestfailed',request => console.error('REQUEST FAILED',request.url(),request.failure()?.errorText))
  page.on('console',message => { if(message.type()==='error') console.error('CONSOLE',message.text()) })
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(() => {
    const agents = [{id:'claude',installed:true,capabilities:{conversationAdapter:true}},{id:'codex',installed:true,capabilities:{conversationAdapter:true}},{id:'offline',installed:true,capabilities:{conversationAdapter:false}}]
    const now = 1700000000000, run = (id,status,extra={}) => ({id,squadId:'squad-a',projectId:'project-a',projectPath:'C:/mock/registered-a',branch:'main',prompt:'<b>原始目标</b>',requestId:`req-${id}`,status,cancelRequested:false,cancelReason:'',createdAt:now,updatedAt:now,steps:[
      {id:'s1',position:0,agent:'claude',role:'规划',instruction:'<i>制定计划</i>',status:'completed',conversationId:'conv-1',output:'第一步输出 <script>alert(1)</script>',error:''},
      {id:'s2',position:1,agent:'claude',role:'实施',instruction:'实施计划',status:status==='failed'?'failed':'completed',conversationId:null,output:status==='failed'?'':'第二步输出',error:status==='failed'?'供应商失败详情已隐藏':''}],events:[{id:1,kind:'start',note:'开始',createdAt:now,stepId:null}],...extra})
    let runs = [run('run-review','review')]
    let listDelay = 0, skillsUnavailable = false
    window.runs = runs
    window.setSkillsUnavailable = value => { skillsUnavailable = Boolean(value) }
    window.mockRpc = async (method,params) => {
      if (method === 'projects.list') return [{id:'project-a',name:'mock-project',path:'C:/mock/registered-a'},{id:'project-b',name:'other-project',path:'C:/mock/registered-b'}]
      if (method === 'skills.list') { if (skillsUnavailable) throw new Error('fixture skill catalog unavailable'); return {skills:[],mcp:{configured:false,runtime:false,status:'not connected'}} }
      if (method === 'agents.list') return agents
      if (method === 'squads.list') return [{id:'squad-a',name:'团队 A',createdAt:now,members:['claude','codex'],project_id:'project-a'},{id:'squad-b',name:'<img src=x>团队 B',createdAt:now,members:['codex'],project_id:null}]
      if (method === 'squads.getRun') { const found = runs.find(r => r.id === params.runId); if(!found) throw new Error('not found'); return found }
      if (method === 'squads.listRuns') { const snapshot = runs; if(listDelay){const d=listDelay;listDelay=0;await new Promise(r=>setTimeout(r,d))} return snapshot.map(r=>({...r,steps:[],events:[]})) }
      if (method === 'squads.create') return {id:'squad-new',name:params.name,createdAt:now,members:params.agents,project_id:null}
      if (method === 'squads.setProject') { window.lastBinding=params; return {id:params.squadId,name:params.squadId==='squad-new'?'mock-created':params.squadId==='squad-b'?'团队 B':'团队 A',createdAt:now,members:params.squadId==='squad-new'?['claude']:params.squadId==='squad-b'?['codex']:['claude','codex'],project_id:params.projectId} }
      if (method === 'squads.run') { window.lastStart=params; if(params.squadId==='squad-b') throw new Error('legacy squad is unbound'); const accepted = {accepted:true,duplicate:false,run:runs[0]}; return accepted }
      if (method === 'squads.review') { const target=runs.find(r=>r.id===params.runId); target.status=params.decision==='accept'?'done':'rejected'; window.lastReview=params; return target }
      if (method === 'squads.cancel') { const target=runs.find(r=>r.id===params.runId); window.lastCancel=params; target.cancelRequested=true; if(params.reason) target.cancelReason=params.reason; return target }
      if (method === 'squads.pause') { const target=runs.find(r=>r.id===params.runId); window.lastPause=params; target.status='paused'; target.cancelReason=params.reason||''; return target }
      if (method === 'squads.resume') { const target=runs.find(r=>r.id===params.runId); window.lastResume=params; target.status='running'; return target }
      throw new Error(`unexpected ${method}`)
    }
    window.setListDelay = ms => { listDelay = ms }
    window.setRuns = value => { runs = value; window.runs = value }
  })
  await page.waitForFunction(() => window.start || window.__bootError, null, {timeout:5000}).catch(() => {})
  assert.equal(await page.evaluate(() => window.__bootError || ''),'','module boots without parse/runtime error')
  await page.evaluate(() => window.toggle(true))
  await page.evaluate(() => window.start())
  await page.waitForFunction(() => document.querySelectorAll('#collab-steps .collab-step-editor').length === 3, null, {timeout:5000}).catch(async error => {
    console.error('BOOT STATE', await page.evaluate(() => ({feedback:document.querySelector('#collab-feedback').textContent,calls:window.calls.map(c=>c.method),error:window.__bootError,start:typeof window.start,view:typeof window.view})))
    console.error(errors); throw error
  })
  assert.equal(await page.locator('#squad-title').textContent(),'团队 A','first team selected')
  assert.equal(await page.locator('#squad-log').textContent().then(t=>t.includes('C:/mock/registered-a')),true,'run details show server frozen cwd')
  assert.equal(await page.locator('#squad-log').textContent().then(t=>t.includes('project-a')),true,'run details show server frozen project id')
  assert.equal(await page.locator('#squad-log').textContent().then(t=>t.includes('main')),true,'run details show the frozen branch snapshot')
  // Pause/resume/cancel: each state offers only the controls it can legally move from.
  await page.evaluate(() => window.setRuns([...window.runs,{...window.runs[0],id:'run-paused',status:'paused',cancelReason:'维护窗口'}]))
  await page.locator('#collab-refresh').click()
  await page.waitForFunction(() => [...document.querySelectorAll('#collab-run-select option')].some(o => o.value === 'run-paused'))
  await page.locator('#collab-run-select').selectOption('run-paused')
  await page.waitForFunction(() => document.querySelector('#collab-run-status').textContent.includes('已暂停'))
  assert.equal(await page.locator('#collab-run-status').textContent().then(t=>t.includes('维护窗口')),true,'paused run shows the persisted reason')
  assert.equal(await page.locator('#collab-pause').isHidden(),true,'pause is not offered while paused')
  assert.equal(await page.locator('#collab-resume').isHidden(),false,'resume is offered while paused')
  await page.locator('#collab-resume').click()
  await page.waitForFunction(() => window.lastResume?.runId === 'run-paused')
  await page.waitForFunction(() => document.querySelector('#collab-run-status').textContent.startsWith('执行中'))
  assert.equal(await page.locator('#collab-resume').isHidden(),true,'resume hides once the run is running again')
  assert.equal(await page.locator('#collab-pause').isHidden(),false,'pause is offered while running')
  await page.locator('#collab-action-reason').fill('维护窗口结束')
  await page.locator('#collab-pause').click()
  await page.waitForFunction(() => window.lastPause?.runId === 'run-paused')
  assert.equal(await page.evaluate(() => window.lastPause.reason),'维护窗口结束','pause sends the typed reason')
  await page.waitForFunction(() => document.querySelector('#collab-run-status').textContent.includes('已完成步骤与输出保留'))
  await page.locator('#collab-action-reason').fill('需求取消')
  await page.locator('#collab-stop').click()
  await page.waitForFunction(() => window.lastCancel?.runId === 'run-paused')
  assert.equal(await page.evaluate(() => window.lastCancel.reason),'需求取消','cancel sends the typed reason')
  assert.equal(await page.locator('#collab-stop').isDisabled(),true,'paused cancellation request blocks repeated cancellation')
  await page.evaluate(() => window.setRuns(window.runs.map(run => run.id === 'run-paused' ? {...run,status:'needs_attention',cancelRequested:true} : run)))
  await page.locator('#collab-refresh').click()
  await page.waitForFunction(() => document.querySelector('#collab-run-status').textContent.startsWith('待处理'))
  assert.equal(await page.locator('#collab-stop').isEnabled(),true,'unknown delivery can be cancelled after an earlier cancel request')
  await page.locator('#collab-stop').click()
  await page.waitForFunction(() => window.calls.filter(call => call.method === 'squads.cancel' && call.params.runId === 'run-paused').length === 2)
  await page.locator('#squad-list button[data-squad-id="squad-b"]').click(); await page.waitForFunction(()=>document.querySelector('#squad-title').textContent.includes('团队 B'))
  assert.equal(await page.locator('#squad-send').isDisabled(),true,'legacy unbound team blocks run')
  assert.equal(await page.locator('#squad-project-status').textContent().then(t=>t.includes('尚未绑定')),true,'legacy team offers project picker status')
  await page.locator('#squad-prompt').fill('blocked legacy start')
  assert.equal(await page.locator('#squad-send').isDisabled(),true,'unbound team start remains disabled')
  assert.equal(await page.evaluate(()=>window.calls.some(c=>c.method==='squads.run'&&c.params.squadId==='squad-b')),false,'legacy run is not sent to server')
  await page.locator('#squad-project').selectOption('project-b'); await page.locator('#squad-project-save').click()
  await page.waitForFunction(()=>window.lastBinding?.squadId==='squad-b')
  assert.deepEqual(await page.evaluate(()=>window.lastBinding),{squadId:'squad-b',projectId:'project-b'},'binding uses squads.setProject contract')
  await page.locator('#squad-list button[data-squad-id="squad-a"]').click(); await page.waitForFunction(()=>document.querySelector('#squad-title').textContent==='团队 A')
  assert.deepEqual(await page.locator('#collab-steps .collab-step-editor select').evaluateAll(nodes => nodes.map(node => node.value)),['claude','codex','claude'],'same Agent may repeat; unavailable Agent omitted')
  assert.equal(await page.locator('#agent-picks input').count(),2,'only conversation-capable Agents are offered')
  assert.equal(errors.length,0,'module has no runtime errors')
  // Review is final-only and reject needs a reason.
  await page.waitForFunction(() => !document.querySelector('#squad-send').disabled)
  assert.equal(await page.locator('#collab-review').isHidden(),false,'review visible for review run')
  await page.locator('#collab-accept').click()
  await page.waitForFunction(() => document.querySelector('#collab-feedback').textContent.includes('决议已记录'))
  assert.deepEqual(await page.evaluate(() => window.lastReview),{runId:'run-review',decision:'accept',note:''})
  await page.evaluate(() => window.setRuns([{...window.runs[0],id:'run-reject',status:'review',steps:window.runs[0].steps,events:[]}]))
  await page.locator('#collab-refresh').click(); await page.waitForFunction(() => [...document.querySelectorAll('#collab-run-select option')].some(o=>o.value==='run-reject'))
  await page.selectOption('#collab-run-select','run-reject'); await page.waitForFunction(() => document.querySelector('#collab-run-select').value === 'run-reject')
  await page.locator('#collab-reject').click(); assert.equal(await page.locator('#collab-feedback').getAttribute('data-error'),'true','reject without reason is blocked')
  await page.locator('#collab-review-note').fill('前序输出不完整'); await page.locator('#collab-reject').click(); await page.waitForFunction(() => document.querySelector('#collab-feedback').textContent.includes('决议已记录'))
  assert.equal(await page.evaluate(() => window.lastReview.decision),'reject')
  // Text is rendered as text, never markup.
  assert.equal(await page.locator('#squad-log script').count(),0,'step output does not execute markup')
  assert.equal(await page.locator('#squad-log').textContent().then(t => t.includes('<script>alert(1)</script>')),true,'raw output shown as text')
  // Same Agent is keyed by step ID; conversation opening is per step.
  await page.locator('#squad-log [data-step-id="s1"] button').click()
  assert.deepEqual(await page.evaluate(() => window.opened.id),'conv-1')
  // Stable pending requestId: ambiguous network failure then retry.
  await page.evaluate(() => {
    let rejectStart = true
    const mockRpc = window.mockRpc
    window.mockRpc = async (method,params) => {
      if (method !== 'squads.run') return mockRpc(method,params)
      if (rejectStart) { rejectStart = false; throw new Error('network ambiguous') }
      window.lastStart = params
      return {accepted:true,duplicate:true,run:window.runs[0]}
    }
  })
  await page.locator('#squad-prompt').fill('原始任务')
  await page.locator('#collab-step-role-0').fill('规划')
  await page.locator('#squad-send').click()
  await page.waitForFunction(() => document.querySelector('#squad-send').textContent.includes('重试'))
  await page.locator('#squad-send').click(); await page.waitForFunction(() => document.querySelector('#collab-feedback').textContent.includes('相同启动请求'))
  const startCalls = await page.evaluate(() => window.calls.filter(c=>c.method==='squads.run'))
  assert.equal(startCalls.at(-1).params.requestId,startCalls.at(-2).params.requestId,'retry reuses requestId')
  assert.equal(typeof startCalls.at(-1).params.requestId,'string','requestId is stable and non-empty')
  // Refresh during editing must not overwrite draft or selected historical run.
  await page.evaluate(() => window.setRuns([{...window.runs[0],id:'run-old',status:'done',createdAt:1,steps:[],events:[]},{...window.runs[0],id:'run-current',status:'review'}]))
  await page.locator('#collab-refresh').click(); await page.waitForFunction(() => [...document.querySelectorAll('#collab-run-select option')].some(o=>o.value==='run-old'), null, {timeout:5000}).catch(async error => {
    console.error('REFRESH STATE', await page.evaluate(() => ({feedback:document.querySelector('#collab-feedback').textContent,options:[...document.querySelectorAll('#collab-run-select option')].map(o=>o.value),calls:window.calls.slice(-8).map(c=>c.method)})))
    throw error
  })
  await page.selectOption('#collab-run-select','run-old'); await page.waitForFunction(() => document.querySelector('#collab-run-select').value==='run-old')
  await page.locator('#squad-prompt').fill('编辑中的草稿'); await page.evaluate(() => window.setListDelay(40))
  await page.locator('#collab-refresh').click(); await page.waitForTimeout(120)
  assert.equal(await page.locator('#squad-prompt').inputValue(),'编辑中的草稿','poll does not overwrite edits')
  assert.equal(await page.locator('#collab-run-select').inputValue(),'run-old','poll does not switch selected run')
  // Disconnect preserves draft and hides send; reconnect reloads.
  await page.evaluate(() => window.stop())
  assert.equal(await page.locator('#squad-send').isDisabled(),true,'disconnect blocks start')
  await page.evaluate(() => window.start()); await page.waitForFunction(() => !document.querySelector('#squad-send').disabled)
  // A failed skills catalog is non-fatal: teams still render and the user sees an explanation.
  await page.evaluate(() => { window.setSkillsUnavailable(true); window.stop(); window.start() })
  await page.waitForFunction(() => {
    const status = document.querySelector('#collab-skills-status')
    return status && !status.hidden && status.textContent.startsWith('技能目录不可用，已按空目录继续加载团队：fixture skill catalog unavailable')
  })
  assert.equal(await page.locator('#squad-title').textContent(),'团队 A','team remains usable when skills.list fails')
  assert.equal(await page.locator('#collab-skills-status').isVisible(),true,'skills.list failure is visibly disclosed')
  await page.evaluate(() => { window.setSkillsUnavailable(false); window.stop(); window.start() })
  await page.waitForFunction(() => {
    const status = document.querySelector('#collab-skills-status')
    return status?.hidden && status.textContent === ''
  })
  await page.waitForFunction(() => !document.querySelector('#squad-send').disabled)
  // Narrow viewport must not overflow horizontally.
  for (const width of [390,360]) {
    await page.setViewportSize({width,height:900})
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    assert.equal(overflow,false,`no horizontal page overflow at ${width}px`)
    assert.equal(await page.locator('#view-team .collab-step-fields').first().evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length),1,`stacked fields at ${width}px`)
  }
  await page.locator('#squad-list button[data-squad-id="squad-b"]').click()
  await page.waitForFunction(() => document.querySelector('#squad-title').textContent.includes('团队 B'))
  assert.equal(await page.locator('#squad-title').textContent(),'<img src=x>团队 B','team names render as text')
  assert.equal(await page.locator('#squad-title img').count(),0)
  assert.equal(errors.length,0,'no runtime errors after lifecycle')
  // Actual packaged shell boot: current index.html + app.js + collaboration module, no modifications.
  const appPage = await browser.newPage({viewport:{width:1280,height:900}})
  const appErrors = []; appPage.on('pageerror',error => appErrors.push(error.message))
  await appPage.goto(`http://127.0.0.1:${server.address().port}/app`)
  await appPage.waitForFunction(() => document.querySelector('#tab-team'))
  await appPage.locator('#tab-team').click()
  await appPage.waitForFunction(() => !document.querySelector('#view-team').hidden)
  assert.equal(await appPage.locator('#view-team #squad-compose').count(),1,'packaged collaboration form exists')
  assert.equal(await appPage.locator('#view-team #squad-send').count(),1,'packaged start control exists')
  assert.equal(await appPage.evaluate(() => [...document.styleSheets].some(sheet => sheet.href?.includes('collaboration.css'))),true,'packaged stylesheet is linked')
  assert.deepEqual(appErrors,[],'packaged app boots without module errors')
  console.log('PASS collaboration: ordered repeat roles, bounded snapshots, final-only review, stable retry, guarded polling, safe text, reconnect, 390/360 layout and packaged shell boot')
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)) }

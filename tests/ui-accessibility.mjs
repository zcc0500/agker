// Component regressions in actual Chromium against a memory-only loopback fixture.
// No real CLI, provider, credentials, NAS files or external network requests.
// This is targeted keyboard/reflow evidence, NOT a claim of full WCAG conformance.
import assert from 'node:assert/strict'
import http from 'node:http'
import {readFile, mkdir} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
const require = createRequire(import.meta.url)
const {chromium} = require(process.env.AGKER_PLAYWRIGHT_MODULE || 'playwright')
const publicRoot = process.env.AGKER_TEST_PUBLIC
if (publicRoot) assert.ok(path.isAbsolute(publicRoot), 'AGKER_TEST_PUBLIC must be absolute')
// Normalize the optional package public dir to a directory prefix, not a string prefix.
const dist = publicRoot ? path.resolve(publicRoot) + path.sep : fileURLToPath(new URL('../dist/', import.meta.url))
const artifacts = process.env.AGKER_TEST_ARTIFACT_DIR || '/tmp/agker-ui-accessibility'
assert.ok(path.isAbsolute(artifacts))
await mkdir(artifacts, {recursive:true})
const requests = [], holds = new Map(), failures = new Map()
let commandsEnabled = false, revision = 1
const tasks = [
  {id:'pending', title:'键盘任务', status:'pending', description:'仅本地夹具', plan:'', agent:'claude', dependencies:[], events:[], updated_at:1},
  {id:'review', title:'待验收任务', status:'review', description:'仅本地夹具', plan:'已经批准的计划', agent:'claude', dependencies:[], events:[], updated_at:1},
  {id:'failed', title:'失败任务', status:'failed', agent:'claude', dependencies:[], events:[], updated_at:1},
]
const projects = [{id:'p1',name:'本地夹具',path:'/fixture/project'}]
const harness = `<!doctype html><html lang="zh-CN" data-mode="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>本地键盘验证夹具</title><link rel="stylesheet" href="/dist/style.css"></head><body style="overflow:auto;height:auto"><main><h1>组件键盘验证（仅夹具）</h1><section aria-label="任务"><div id="board" class="board" role="region" aria-label="任务状态"></div></section><section id="workspace"></section></main><script type="module">
import {createTaskBoard} from '/dist/task-view.js';import {createWorkspace} from '/dist/workspace-view.js';
const rpc=async(method,params)=>{const response=await fetch('/fixture-rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({method,params})});const body=await response.json();if(body.error)throw Error(body.error);return body.result};
window.board=createTaskBoard(document.querySelector('#board'),rpc,()=>{},()=>{});window.workspace=createWorkspace(document.querySelector('#workspace'),rpc);await Promise.all([board.refresh(),workspace.refresh()]);window.ready=true;
</script></body></html>`
async function handle(method, p) {
  requests.push({method, params:p})
  if (holds.has(method)) await holds.get(method).promise
  if (failures.has(method)) throw Error(failures.get(method))
  const task = tasks.find(t => t.id === p.id)
  if (method === 'tasks.list') return tasks
  if (method === 'tasks.get') return task
  if (method === 'tasks.explain') return {taskId:task.id,status:task.status,storeStartable:task.status==='ready',reason:task.status==='ready'?null:'status_not_ready',blockedDependencies:[],missingProjectId:null}
  if (method === 'projects.list') return projects
  if (method === 'agents.list') return [{id:'claude',installed:true,capabilities:{conversationAdapter:true}}]
  if (method === 'tasks.update') { assert.equal(task.status,'pending'); Object.assign(task,{title:p.title,description:p.description,dependencies:p.dependencies}); return task }
  if (['tasks.reject','tasks.rework','tasks.cancel'].includes(method) && !p.reason?.trim()) throw Error('reason required / 请填写原因')
  const rule = {'tasks.submitPlan':['pending','awaiting_approval'],'tasks.approve':['awaiting_approval','ready'],'tasks.run':['ready','running'],'tasks.accept':['review','done'],'tasks.rework':['review','pending']}
  if (rule[method]) {
    assert.equal(task.status,rule[method][0]); task.status=rule[method][1];task.updated_at++
    if (method==='tasks.submitPlan') {assert.ok(p.plan);task.plan=p.plan}
    if (method==='tasks.rework') task.plan=''
    task.events.push({kind:method,to_status:task.status,note:p.reason||p.note||'',created_at:Date.now()});return task
  }
  if (method === 'workspace.capabilities') return {commandsEnabled,roots:[{path:'/fixture'}]}
  if (method === 'files.list') return p.path==='src' ? [{name:'index.txt',path:'src/index.txt',kind:'file'}] : [{name:'src',path:'src',kind:'directory'},{name:'README.md',path:'README.md',kind:'file'}]
  if (method === 'files.read') return {path:p.path,text:p.path.endsWith('.md')?'# 夹具预览\n\n只读测试材料。':'fixture text',revision:`revision-${revision}`}
  if (method === 'files.write') {assert.equal(p.confirm,true); assert.equal(p.projectId,'p1');assert.equal(p.revision,`revision-${revision}`);revision++;return {path:p.path,text:p.text,revision:`revision-${revision}`}}
  if (method === 'projects.add') {assert.equal(p.confirm,true);throw Error('目录不在允许的根目录内')}
  if (method.startsWith('git.')) return {text:'只读 Git 夹具输出\n'.repeat(30)}
  if (method === 'ports.list') return {ports:[]}
  if (method === 'commands.list') return []
  if (method === 'commands.start') {assert.equal(p.confirm,true);assert.equal(commandsEnabled,true);return {id:'fixture-job'}}
  throw Error('Unsupported fixture method '+method)
}
function hold(method) {let release;const promise=new Promise(resolve=>{release=resolve});holds.set(method,{promise});return ()=>{holds.delete(method);release()}}
const server = http.createServer(async(req,res)=>{
  try {
    const url=new URL(req.url,'http://127.0.0.1')
    if(url.pathname==='/fixture-rpc') {
      let raw='';for await(const chunk of req)raw+=chunk
      const {method,params}=JSON.parse(raw)
      let body;try{body={result:await handle(method,params)}}catch(error){body={error:error.message}}
      res.setHeader('Content-Type','application/json');res.end(JSON.stringify(body));return
    }
    if(url.pathname==='/') {res.setHeader('Content-Type','text/html; charset=utf-8');res.end(harness);return}
    const filename=path.resolve(dist,'.'+url.pathname.replace(/^\/dist/,''))
    if(!url.pathname.startsWith('/dist/')||!filename.startsWith(dist)) {res.writeHead(404);res.end();return}
    res.setHeader('Content-Type',filename.endsWith('.css')?'text/css':'text/javascript');res.end(await readFile(filename))
  }catch{res.writeHead(500);res.end('fixture failure')}
})
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
let browser, passed=0
const check=(value,label)=>{assert.ok(value,label);console.log(`PASS ${++passed} ${label}`)}
const count=method=>requests.filter(r=>r.method===method).length
try {
  browser=await chromium.launch({headless:true,executablePath:process.env.AGKER_TEST_BROWSER_EXECUTABLE || undefined})
  const page=await browser.newPage({viewport:{width:1280,height:900},reducedMotion:'reduce'})
  page.setDefaultTimeout(10000)
  const errors=[];page.on('pageerror',error=>errors.push(error.message));page.on('dialog',dialog=>dialog.accept())
  const base=`http://127.0.0.1:${server.address().port}`
  await page.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort())
  await page.goto(base);await page.waitForFunction(()=>window.ready)
  const focused=async selector=>page.locator(selector).evaluate(node=>document.activeElement===node)
  async function escapeTask() {
    // close() clears open before dispatching close; only settle after that event.
    await page.evaluate(()=>{
      const dialog=document.querySelector('.task-detail');taskClose=null
      if(!dialog.taskCloseListener){dialog.addEventListener('close',()=>{taskClose=dialog.isConnected&&document.activeElement}) ;dialog.taskCloseListener=true}
    })
    const closed=page.waitForFunction(()=>taskClose,{polling:10}).then(()=>page.evaluate(()=>taskClose.closest?.('.card')?.dataset.id||taskClose.id))
    await page.keyboard.press('Escape')
    return closed
  }
  const state=async value=>page.waitForFunction(value=>document.querySelector('#task-detail-status').dataset.status===value&&!document.querySelector('.task-detail').hasAttribute('aria-busy'),value)
  const action=async name=>page.locator('#task-detail-actions').getByRole('button',{name,exact:true}).press('Enter')
  const pending=page.locator('[data-id="pending"] .task-card-title')
  await pending.focus();const releaseOptions=hold('agents.list')
  await pending.press('Enter');await page.waitForFunction(()=>document.querySelector('.task-detail').getAttribute('aria-busy')==='true')
  check(await focused('#task-detail-close'),'keyboard opening puts focus on close during delayed options')
  check(await page.locator('#task-edit-title').isDisabled()&&await page.locator('#task-plan').isDisabled()&&await page.locator('#task-reason').isDisabled(),'all editable controls locked during slow option discovery')
  check(!await page.locator('#task-detail-content').isVisible(),'stale detail content is hidden during loading')
  await page.keyboard.press('Shift+Tab');check(await focused('#task-detail-close'),'loading dialog traps reverse Tab')
  releaseOptions();await state('pending')
  check((await page.locator('.task-detail').ariaSnapshot()).includes('dialog "键盘任务"'),'dialog has task heading as accessible name')
  await page.locator('#task-plan').fill('仅本地夹具计划')
  const releaseSubmit=hold('tasks.submitPlan');await action('提交计划')
  await page.waitForFunction(()=>document.querySelector('#task-plan').disabled)
  check(await page.locator('#task-edit-title').isDisabled()&&await page.locator('#task-reason').isDisabled(),'all inputs lock for plan submission, not only buttons')
  const submitted=count('tasks.submitPlan');await page.keyboard.press('Enter');check(count('tasks.submitPlan')===submitted,'repeated key cannot issue duplicate task mutation')
  releaseSubmit();await state('awaiting_approval');await page.waitForFunction(()=>document.querySelector('#task-feedback').textContent==='操作已保存')
  await action('批准计划');await state('ready');await page.waitForFunction(()=>!document.querySelector('[data-action="tasks.run"]').disabled)
  await escapeTask()
  check(await focused('[data-id="pending"] .task-card-title'),'Escape restores opener even after board moved task column')
  await page.locator('[data-id="review"] .task-card-title').focus();await page.keyboard.press('Enter');await state('review')
  await action('要求重做');await page.waitForFunction(()=>document.querySelector('#task-reason').getAttribute('aria-invalid')==='true')
  check(await focused('#task-reason'),'server rejected blank reason focuses labelled invalid reason field')
  check(await page.locator('#task-feedback').getAttribute('role')==='alert','server error is exposed as alert')
  const validation=await page.locator('#task-feedback').textContent();await page.evaluate(()=>board.refresh())
  check(await page.locator('#task-feedback').textContent()===validation,'background refresh preserves server validation feedback')
  await page.locator('[data-action="tasks.rework"]').focus();await page.evaluate(()=>board.refresh())
  check(await focused('[data-action="tasks.rework"]'),'polling restores replaced task action focus')
  // A slow background read must not overwrite a draft typed after the request began.
  const releaseRead=hold('tasks.get'), beforeReads=count('tasks.get')
  await page.evaluate(()=>{window.refreshInFlight=board.refresh()})
  await page.waitForFunction(()=>document.querySelector('.task-detail').open)
  while(count('tasks.get')===beforeReads) await new Promise(resolve=>setTimeout(resolve,10))
  await page.locator('#task-reason').fill('保留此草稿');releaseRead();await page.evaluate(()=>refreshInFlight)
  check(await page.locator('#task-reason').inputValue()==='保留此草稿','slow polling cannot clobber newly typed draft')
  await action('要求重做');await state('pending');await page.waitForFunction(()=>!document.querySelector('[data-action="tasks.submitPlan"]').disabled)
  check(await page.locator('#task-plan').inputValue()==='','rework invalidates old plan')
  check(await page.locator('[data-action="tasks.accept"]').count()===0,'rework cannot directly accept or run')
  await escapeTask()
  check(await focused('[data-id="review"] .task-card-title'),'second Escape completes close handling and restores reworked task opener')
  await page.locator('[data-id="review"] .task-card-title').press('Enter');await state('pending')
  // Force the formerly intermittent ordering in a single JS turn: close() clears
  // open synchronously, but dispatches close later. Move focus before that event.
  const closeFocus=await page.evaluate(()=>new Promise(resolve=>{
    const dialog=document.querySelector('.task-detail'), tab=document.querySelector('#ws-tab-files')
    let beforeCloseEvent
    dialog.addEventListener('close',()=>resolve({beforeCloseEvent,afterCloseEvent:document.activeElement.id}),{once:true})
    dialog.close();tab.focus();beforeCloseEvent=!dialog.open&&document.activeElement===tab
  }))
  check(closeFocus.beforeCloseEvent&&closeFocus.afterCloseEvent==='ws-tab-files','queued task close does not steal focus already moved to workspace')
  // Workspace tabs use a single Tab stop, labelled panels, arrow/Home/End activation.
  await page.keyboard.press('ArrowRight')
  check(await focused('#ws-tab-git')&&await page.locator('#ws-panel-git').isVisible(),`ArrowRight activates and focuses Git tab (active=${await page.evaluate(()=>document.activeElement.id)}, errors=${errors.join(';')})`)
  check(await page.getByRole('tabpanel',{name:'Git（只读）',exact:true}).count()===1,'tabpanel is named by its tab')
  await page.keyboard.press('Tab');check(await page.evaluate(()=>!document.activeElement.matches('[role="tab"]')&&document.activeElement.getClientRects().length>0),'Tab leaves tablist for a visible control')
  await page.locator('#ws-tab-git').focus();await page.keyboard.press('End')
  check(await focused('#ws-tab-commands')&&await page.locator('#ws-start').isDisabled(),'End activates commands but respects disabled authorization')
  check(count('commands.start')===0,'disabled command capability sends no start RPC')
  await page.keyboard.press('Home');check(await focused('#ws-tab-files'),'Home returns to files tab')
  await page.getByRole('button',{name:'▸ src',exact:true}).press('Enter');await page.getByRole('button',{name:'· index.txt',exact:true}).waitFor()
  check(await focused('#ws-files'),'directory activation transfers focus to replacement file region')
  await page.getByRole('button',{name:'· index.txt',exact:true}).press('Enter');await page.waitForFunction(()=>!document.querySelector('#ws-editor').disabled)
  check((await page.locator('#ws-editor').ariaSnapshot()).includes('文件内容编辑器'),'file editor has accessible name')
  await page.locator('#ws-editor').fill('草稿不可丢失')
  failures.set('files.write','revision conflict / 版本冲突');const releaseSave=hold('files.write')
  await page.locator('#ws-save').press('Enter');await page.waitForFunction(()=>document.querySelector('#ws-save').disabled)
  check(await page.locator('#ws-project').isDisabled()&&await page.getByRole('button',{name:'· index.txt',exact:true}).isDisabled(),'save locks context switching and duplicate writes')
  releaseSave();await page.waitForFunction(()=>document.querySelector('#ws-feedback').dataset.error==='true')
  check(await page.locator('#ws-editor').inputValue()==='草稿不可丢失'&&await page.locator('#ws-save').isEnabled(),'save conflict preserves editable draft and enables retry')
  check(await page.locator('#ws-editor').getAttribute('aria-invalid')==='true'&&await page.locator('#ws-feedback').getAttribute('role')==='alert'&&await focused('#ws-editor'),'save error is linked to invalid editor, alert and restored editor focus')
  failures.delete('files.write');await page.locator('#ws-save').press('Enter');await page.waitForFunction(()=>document.querySelector('#ws-feedback').textContent.startsWith('已保存'))
  check(count('files.write')===2,'retry uses existing revision and confirm:true exactly once per attempt')
  await page.locator('#ws-parent').press('Enter');await page.getByRole('button',{name:'· README.md',exact:true}).waitFor()
  await page.getByRole('button',{name:'· README.md',exact:true}).press('Enter');await page.locator('#ws-preview h1').waitFor()
  check(await page.locator('#ws-preview-toggle').getAttribute('aria-expanded')==='true','Markdown preview announces expanded state')
  await page.locator('#ws-preview-toggle').press('Enter');check(await page.locator('#ws-preview-toggle').getAttribute('aria-expanded')==='false'&&await page.locator('#ws-editor').isVisible(),'preview toggle exposes source without losing trigger')
  // Capability discovery failure must revoke a previously enabled start button.
  commandsEnabled=true;await page.locator('#ws-refresh').press('Enter');await page.waitForFunction(()=>!document.querySelector('#ws-start').disabled)
  await page.locator('#ws-tab-commands').press('Enter');await page.locator('#ws-program').fill('/fixture/program');await page.locator('#ws-args').fill('bad json')
  await page.locator('#ws-start').press('Enter');await page.waitForFunction(()=>document.querySelector('#ws-args').getAttribute('aria-invalid')==='true')
  check(await focused('#ws-args')&&count('commands.start')===0,'malformed argv has safe validation and focused error without command execution')
  await page.locator('#ws-args').fill('["fixture"]');await page.locator('#ws-start').press('Enter');await page.waitForFunction(()=>document.querySelector('#ws-feedback').textContent.startsWith('已启动'))
  check(count('commands.start')===1,'enabled command startup requires explicit confirmation and structured argv')
  failures.set('workspace.capabilities','权限读取失败');await page.locator('#ws-refresh').press('Enter');await page.waitForFunction(()=>document.querySelector('#ws-feedback').dataset.error==='true')
  check(await page.locator('#ws-start').isDisabled()&&(await page.locator('#ws-command-warning').textContent()).includes('无法核实'),'capability refresh failure fails closed, never re-enables commands')
  failures.delete('workspace.capabilities');commandsEnabled=false;await page.locator('#ws-refresh').press('Enter');await page.waitForFunction(()=>document.querySelector('#ws-feedback').textContent.includes('个已登记项目'))
  for(const width of [1280,768,320]) {
    await page.setViewportSize({width,height:900});await page.locator('#ws-tab-files').press('Enter')
    const measurement=await page.evaluate(()=>({viewport:innerWidth,document:document.documentElement.scrollWidth,workspace:document.querySelector('#workspace').getBoundingClientRect().right}))
    check(measurement.document<=width+1&&measurement.workspace<=width+1,`${width}px actual Chromium workspace/task board reflow (${JSON.stringify(measurement)})`)
    await page.screenshot({path:path.join(artifacts,`components-${width}.png`),fullPage:true})
  }
  await pending.press('Enter');await state('ready')
  await page.locator('#task-detail-close').focus();await page.keyboard.press('Tab')
  check(await page.evaluate(()=>document.activeElement.closest('dialog')!==null),'loaded task dialog traps forward keyboard focus')
  await page.keyboard.press('Shift+Tab');check(await page.evaluate(()=>document.activeElement.closest('dialog')!==null),'loaded task dialog traps reverse keyboard focus')
  await page.locator('[data-action="tasks.run"]').focus()
  const focusStyle=await page.locator('[data-action="tasks.run"]').evaluate(node=>({outline:getComputedStyle(node).outlineStyle,width:parseFloat(getComputedStyle(node).outlineWidth)}))
  check(focusStyle.outline!=='none'&&focusStyle.width>=1,'keyboard action has computed visible focus outline')
  const bounds=await page.locator('.task-detail').boundingBox();check(bounds.x>=-1&&bounds.x+bounds.width<=321,'320px dialog stays within viewport')
  await page.screenshot({path:path.join(artifacts,'task-dialog-320.png')})
  await page.keyboard.press('Escape')
  check(errors.length===0,`no Chromium page errors (${errors.join('; ')})`)
  console.log(`PASS ${passed} targeted accessibility checks; fixture only; screenshots ${artifacts}. Screen-reader/user testing and complete WCAG audit remain separate.`)
} finally {
  for(const hold of holds.values()) { /* Browser is closed before fixture server cleanup. */ }
  await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve))
}

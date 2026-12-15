// Real UI clicks against the memory-only loopback mock. Never run against a NAS.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdir} from 'node:fs/promises'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawn} from 'node:child_process'
import net from 'node:net'
let fixture
let testUrl=process.env.AGKER_TEST_URL
if(!testUrl){
  const listener=net.createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));const port=listener.address().port;await new Promise(resolve=>listener.close(resolve))
  testUrl=`http://127.0.0.1:${port}`
  fixture=spawn(process.execPath,[fileURLToPath(new URL('./frontend-mock-server.mjs',import.meta.url))],{env:{...process.env,AGKER_TEST_PORT:String(port)},stdio:['ignore','pipe','inherit']})
  await new Promise((resolve,reject)=>{fixture.once('error',reject);fixture.stdout.once('data',resolve);fixture.once('exit',code=>reject(Error('mock startup failed: '+code)))})
}
const require=createRequire(import.meta.url)
const {chromium}=require(process.env.AGKER_PLAYWRIGHT_MODULE||'playwright')
const base=new URL(testUrl)
assert.ok(['127.0.0.1','localhost','[::1]'].includes(base.hostname),'loopback only')
const artifactDir=process.env.AGKER_TEST_ARTIFACT_DIR||'/tmp/agker-ui-parity'
await mkdir(artifactDir,{recursive:true})
const browser=await chromium.launch({headless:true,executablePath:process.env.AGKER_TEST_BROWSER_EXECUTABLE || undefined})
const page=await browser.newPage({viewport:{width:1440,height:900},colorScheme:'light',reducedMotion:'reduce'})
page.setDefaultTimeout(12000)
const errors=[], requests=[];page.on('pageerror',error=>errors.push(error.message))
page.on('websocket',ws=>ws.on('framesent',({payload})=>{const m=JSON.parse(String(payload));requests.push({method:m.method,query:m.params?.query,confirm:m.params?.confirm})}))
let passed=0
function ok(value,message){assert.ok(value,message);console.log(`PASS ${++passed} ${message}`)}
async function wait(fn,arg){await page.waitForFunction(fn,arg)}
async function shot(name){await page.screenshot({path:path.join(artifactDir,name+'.png')})}
async function menu(title,label){await page.getByRole('button',{name:`${title}的操作`,exact:true}).click();await page.getByRole('menuitem',{name:label,exact:true}).click()}
async function noOverflow(){return page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&[...document.querySelectorAll('.main-pane,.context-pane,.work-rail,.view')].filter(n=>n.getBoundingClientRect().width).every(n=>n.getBoundingClientRect().right<=innerWidth+1&&n.scrollWidth<=n.clientWidth+1))}
try{
  await page.goto(base.href)
  await page.getByRole('button',{name:'Rust 接口检查',exact:true}).click()
  await page.locator('.markdown-body pre').waitFor()
  ok(await page.locator('.message-speaker').count()===2,'chat renders user and assistant with Markdown')
  ok(await noOverflow(),'1440 layout has no document overflow')
  const separator=page.getByRole('separator',{name:'调整侧栏宽度',exact:true})
  const initialWidth=Number(await separator.getAttribute('aria-valuenow'))
  await separator.focus();await page.keyboard.press('ArrowRight')
  ok(Number(await separator.getAttribute('aria-valuenow'))===initialWidth+8,'integrated sidebar separator responds to keyboard')
  ok(Math.round(await page.locator('#context-pane').evaluate(n=>n.getBoundingClientRect().width))===initialWidth+8,'integrated stylesheet applies sidebar width')
  await page.keyboard.press('Home')
  await shot('workbench-1440')
  await page.locator('#conversation-search').fill('检查范围')
  await page.getByText('搜索结果',{exact:true}).waitFor()
  ok(await page.getByRole('button',{name:'Rust 接口检查',exact:true}).count()===1&&requests.some(r=>r.method==='conversations.search'&&r.query==='检查范围'),'debounced server search includes message body')
  await page.locator('#conversation-search').fill('')
  await page.getByRole('button',{name:'界面布局评审',exact:true}).waitFor()
  await menu('界面布局评审','重命名')
  const dialog=page.locator('.decision-dialog')
  ok(await dialog.isVisible(),'rename opens a labelled modal')
  await dialog.locator('input').fill('新的布局评审')
  await dialog.getByRole('button',{name:'保存',exact:true}).click()
  await page.getByRole('button',{name:'新的布局评审',exact:true}).waitFor()
  ok(requests.some(r=>r.method==='conversations.rename'),'rename saved via RPC')
  await menu('新的布局评审','归档')
  await wait(()=>!document.querySelector('[data-id="beta"]'))
  await page.getByRole('button',{name:'已归档',exact:true}).click()
  await page.getByRole('button',{name:'新的布局评审',exact:true}).waitFor()
  ok(requests.some(r=>r.method==='conversations.archive'),'archived conversation appears in archive area')
  await menu('新的布局评审','恢复会话')
  await page.getByRole('button',{name:'使用中',exact:true}).click()
  await page.getByRole('button',{name:'新的布局评审',exact:true}).waitFor()
  await menu('新的布局评审','删除…')
  await dialog.getByRole('button',{name:'取消',exact:true}).click()
  ok(!requests.some(r=>r.method==='conversations.delete'),'cancel delete sends no destructive RPC')
  await menu('新的布局评审','删除…')
  await dialog.getByRole('button',{name:'永久删除',exact:true}).click()
  await wait(()=>!document.querySelector('[data-id="beta"]'))
  ok(requests.some(r=>r.method==='conversations.delete'&&r.confirm===true),'confirmed delete sends confirm:true and removes row')
  await menu('Rust 接口检查','重命名')
  await dialog.getByRole('button',{name:'保存',exact:true}).focus()
  await page.keyboard.press('Tab')
  ok(await page.evaluate(()=>document.activeElement.closest('dialog')!==null),'dialog traps forward keyboard focus')
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'detached'})
  ok(await dialog.count()===0,'Escape closes modal')
  await page.locator('#tab-tasks').click()
  await page.locator('#board .card').first().waitFor()
  ok(await page.locator('#board > .col').count()===6,'six columns match pending/approval/ready/running/review/done')
  await page.getByRole('button',{name:'梳理接口输入边界',exact:true}).click()
  await wait(()=>document.querySelector('#task-edit-save')?.disabled===false)
  ok(await page.locator('.task-detail').isVisible(),'task card opens backed task drawer')
  await page.locator('#task-plan').fill('读取夹具并检查边界；人工验收。')
  await page.getByRole('button',{name:'提交计划',exact:true}).click()
  await wait(()=>document.querySelector('#task-detail-status')?.dataset.status==='awaiting_approval')
  await page.getByRole('button',{name:'批准计划',exact:true}).click()
  await wait(()=>document.querySelector('#task-detail-status')?.dataset.status==='ready')
  ok(requests.some(r=>r.method==='tasks.approve'),'task plan submit and approval are real RPC clicks')
  await page.locator('#task-detail-close').click()
  await shot('tasks-1440')
  await page.locator('#tab-settings').click()
  await page.locator('[data-settings-nav="general"]').click()
  const check = name => page.locator(`[data-readiness-check="${name}"]`)
  await page.waitForFunction(() => document.querySelector('#settings-agent-status')?.textContent.includes('具备对话驱动 2 个'))
  ok(await check('agent').isVisible() && await check('model').isVisible() && await check('workspace').isVisible(),'readiness summarizes agents, model and optional project scope')
  ok((await check('workspace').innerText()).includes('不影响普通聊天'), 'project is clearly optional for ordinary chat')
  const settingsMethods = ['team','skills','permissions','workspace','appearance']
  for (const section of settingsMethods) {
    await page.locator(`[data-settings-nav="${section}"]`).click()
    ok(await page.locator(`#settings-${section}`).isVisible(), `${section} settings section is navigable`)
  }
  ok((await page.locator('#settings-skills').innerText()).includes('未实现'), 'skills and MCP show their actual unimplemented status')
  ok((await page.locator('#settings-permissions').innerText()).includes('工具审批尚未实现'), 'permissions show tool approval is not implemented')
  await page.locator('[data-settings-nav="appearance"]').click()
  await page.locator('#settings-appearance').scrollIntoViewIfNeeded()
  await page.locator('#setting-palette').selectOption('indigo')
  await wait(()=>document.querySelector('#settings-feedback')?.textContent==='已保存到此设备')
  ok(await page.locator('html').getAttribute('data-palette')==='indigo','palette immediately applies and persists')
  await page.locator('#settings-appearance').scrollIntoViewIfNeeded();await page.locator('#setting-mode').selectOption('dark')
  await wait(()=>document.querySelector('#settings-feedback')?.textContent==='已保存到此设备')
  await page.locator('#setting-density').selectOption('compact')
  await wait(()=>document.querySelector('#settings-feedback')?.textContent==='已保存到此设备')
  await page.reload();await page.locator('#tab-settings').click();await page.locator('[data-settings-nav="appearance"]').click()
  await page.locator('#settings-appearance').scrollIntoViewIfNeeded()
  await wait(()=>document.querySelector('#setting-mode')?.value==='dark')
  ok(await page.locator('#setting-palette').inputValue()==='indigo'&&await page.locator('#setting-density').inputValue()==='compact','appearance survives page reload through settings.get')
  await shot('settings-dark-1440')
  await page.locator('#setting-palette').selectOption('nord')
  await wait(()=>document.querySelector('#settings-feedback')?.textContent==='已保存到此设备')
  ok(await page.locator('html').getAttribute('data-palette')==='nord','third palette works')
  await page.locator('#setting-mode').selectOption('light');await wait(()=>document.querySelector('#settings-feedback')?.textContent==='已保存到此设备')
  await page.locator('#setting-palette').selectOption('terracotta');await wait(()=>document.querySelector('#settings-feedback')?.textContent==='已保存到此设备')
  await page.locator('#setting-density').selectOption('comfortable');await wait(()=>document.querySelector('#settings-feedback')?.textContent==='已保存到此设备')
  // Measure actual computed token contrast in all six palette/mode combinations.
  for(const palette of ['terracotta','indigo','nord'])for(const mode of ['light','dark']){
    await page.locator('#setting-palette').selectOption(palette);await wait(()=>document.querySelector('#settings-feedback')?.textContent==='已保存到此设备')
    await page.locator('#setting-mode').selectOption(mode);await wait(()=>document.querySelector('#settings-feedback')?.textContent==='已保存到此设备')
    const failures=await page.evaluate(()=>{
      const sample=document.createElement('span');document.body.append(sample)
      const rgb=token=>{sample.style.color=`var(${token})`;return getComputedStyle(sample).color.match(/[\d.]+/g).map(Number)}
      const blend=(foreground,background)=>foreground.slice(0,3).map((x,i)=>x*(foreground[3]??1)+background[i]*(1-(foreground[3]??1)))
      const luminance=c=>c.slice(0,3).map(x=>x/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4).reduce((sum,x,i)=>sum+x*[.2126,.7152,.0722][i],0)
      const ratio=(a,b)=>{const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05)}
      const failures=[]
      for(const background of ['--bg','--surface'])for(const fill of [null,'--fill','--fill-2']){
        const bg=fill?blend(rgb(fill),rgb(background)):rgb(background)
        for(const token of ['--text','--text-muted','--text-3','--danger','--warning','--status-done','--status-running']){const value=ratio(rgb(token),bg);if(value<4.5)failures.push(`${token} on ${background}/${fill}: ${value.toFixed(2)}`)}
      }
      const action=ratio(rgb('--accent-text'),rgb('--accent'));if(action<4.5)failures.push('primary action: '+action)
      sample.remove();return failures
    })
    ok(failures.length===0,`${palette}/${mode} body, small, status and action text AA (${failures.join('; ')})`)
  }
  await page.locator('#setting-mode').selectOption('light');await wait(()=>document.querySelector('#settings-feedback')?.textContent==='已保存到此设备')
  await page.locator('#setting-palette').selectOption('terracotta');await wait(()=>document.querySelector('#settings-feedback')?.textContent==='已保存到此设备')
  await page.locator('#tab-models').click();await page.locator('#model-manager[aria-busy="false"]').waitFor()
  await page.getByRole('button',{name:'发现 本地夹具服务商 的模型',exact:true}).click()
  await page.getByText('Fixture Model A',{exact:true}).first().waitFor()
  ok(requests.some(r=>r.method==='provider.models'),'model discovery is an actual UI request to synthetic catalog')
  await page.locator('#mm-route-provider-claude').selectOption('fixture-provider')
  await page.locator('#mm-route-model-claude').fill('fixture-model-a')
  await page.getByRole('button',{name:'保存 Claude Code 路由',exact:true}).click()
  await wait(()=>document.querySelector('#mm-route-status-claude')?.textContent.includes('已保存'))
  ok(requests.some(r=>r.method==='agentModels.set'),'per-Agent provider/model binding saves through UI')
  await page.locator('#mm-add').click()
  ok(await page.locator('#mm-provider-key').inputValue()===''&&await page.locator('#mm-provider-kind option').count()===3,'new provider form has three protocols and no saved key value')
  await page.locator('#mm-provider-name').fill('UI 第二服务商')
  await page.locator('#mm-provider-base').fill('https://second.fixture.invalid/v1')
  await page.locator('#mm-provider-kind').selectOption('openai_responses')
  await page.locator('#mm-provider-form').getByRole('button',{name:'保存服务商',exact:true}).click()
  await wait(()=>document.querySelector('#mm-global-status')?.textContent.includes('已保存服务商'))
  ok(requests.some(r=>r.method==='provider.save'),'new provider saved independently of existing route')
  await page.locator('#tab-workspace').click();await page.getByRole('button',{name:'· README.md',exact:true}).click()
  await page.locator('#ws-preview h1').waitFor()
  ok(await page.locator('#ws-preview').isVisible(),'workspace reads Markdown and renders safe preview')
  await page.getByRole('tab',{name:'Git（只读）'}).click();await page.getByRole('button',{name:'未暂存差异',exact:true}).click()
  await wait(()=>document.querySelector('#ws-git-output')?.textContent.includes('diff --git'))
  ok(requests.some(r=>r.method==='git.diff'),'workspace Git diff reads actual RPC result')
  await page.locator('#tab-agents').click();await page.locator('.agent-row').first().waitFor()
  ok((await page.locator('#agent-manager').innerText()).includes('2.1.0-fixture'),'Agent shows installed version')
  for(const width of [1024,900,820]){
    await page.setViewportSize({width,height:width===900?700:900});await page.locator('#tab-chats').click()
    ok(await noOverflow(),`${width}px chat layout fits viewport`)
    if(width===900)await shot('workbench-900')
    await page.locator('#tab-tasks').click();await page.locator('#board .col').first().waitFor()
    ok(await noOverflow(),`${width}px task layout fits viewport`)
    for(const view of ['team','agents','models','workspace','settings']){await page.locator('#tab-'+view).click();ok(await noOverflow(),`${width}px ${view} layout fits viewport`)}
    if(width===820){await page.locator('#tab-chats').click();await page.locator('#toggle-context').click();await page.getByRole('button',{name:'Rust 接口检查',exact:true}).click();ok(await page.locator('#toggle-context').getAttribute('aria-expanded')==='false','narrow context drawer closes after selecting conversation')}
  }
  await page.setViewportSize({width:900,height:700});await page.locator('#tab-chats').click()
  await page.locator('#prompt').fill('FAIL_FIXTURE');await page.locator('#prompt').press('Enter')
  await wait(()=>document.querySelector('#notice')?.textContent.includes('fixture:'))
  ok(await page.locator('#prompt').inputValue()==='FAIL_FIXTURE','failed send preserves draft')
  await page.locator('#prompt').fill('第一行');await page.locator('#prompt').press('Shift+Enter');await page.locator('#prompt').press('x')
  ok((await page.locator('#prompt').inputValue()).includes('\n'),'Shift+Enter inserts newline')
  await page.locator('#prompt').fill('检查流式回合');await page.locator('#prompt').press('Enter')
  await wait(()=>document.querySelector('#conversation-run-state')?.dataset.state==='done')
  ok((await page.locator('#messages').innerText()).includes('调用工具：Read'),'stream renders compact tool event and completes')
  await page.locator('#tab-settings').click();await page.locator('[data-settings-nav="appearance"]').click();await page.locator('#settings-appearance').scrollIntoViewIfNeeded();await page.locator('#setting-mode').focus();await page.keyboard.press('Tab')
  ok(await page.evaluate(()=>getComputedStyle(document.activeElement).outlineStyle!=='none'),'keyboard focus has a visible ring')
  ok(errors.length===0,`no browser errors (${errors.join('; ')})`)
  // Standalone regressions are served by the same loopback static fixture.
  for(const file of ['frontend-message.html','conversation-feed.html','conversation-usability.html']){await page.goto(new URL('/tests/'+file,base).href);await wait(()=>['passed','failed'].includes(document.body.dataset.result));ok(await page.locator('body').getAttribute('data-result')==='passed',file+' existing regression passes');console.log(await page.locator('#results').innerText())}
  console.log(`PASS ${passed} assertions; screenshots: ${artifactDir}`)
}catch(error){await shot('failure');console.error(await page.locator('body').innerText());throw error}finally{await browser.close();if(fixture)await new Promise(resolve=>{fixture.once('exit',resolve);fixture.kill('SIGTERM')})}

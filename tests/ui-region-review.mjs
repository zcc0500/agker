// Independent, loopback-only visual audit. Never connects to NAS/providers or mutates production files.
// Optional AGKER_REGION_STRICT=1 turns measured findings into a nonzero result.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'
import {mkdir,readFile,readdir,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import net from 'node:net'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
const require=createRequire(import.meta.url)
const {chromium}=require(process.env.AGKER_PLAYWRIGHT_MODULE||'playwright')
const executablePath=process.env.AGKER_TEST_BROWSER_EXECUTABLE || undefined
const root=fileURLToPath(new URL('../',import.meta.url)), dist=process.env.AGKER_TEST_PUBLIC||path.join(root,'dist')
assert.ok(path.isAbsolute(dist))
const artifactDir=process.env.AGKER_TEST_ARTIFACT_DIR||path.join(tmpdir(),'agker-region-review-'+Date.now())
await mkdir(artifactDir,{recursive:true})
const listener=net.createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));const port=listener.address().port;await new Promise(resolve=>listener.close(resolve))
const origin=`http://127.0.0.1:${port}`
const fixture=spawn(process.execPath,[path.join(root,'tests/frontend-mock-server.mjs')],{env:{...process.env,AGKER_TEST_PUBLIC:dist,AGKER_TEST_PORT:String(port)},stdio:['ignore','pipe','inherit']})
const report={started:new Date().toISOString(),artifacts:artifactDir,assets:{},cases:[],findings:[],errors:[]}
const frozen=new Map()
const assets=['index.html',...(await readdir(dist)).filter(file=>/\.(js|css)$/.test(file)),...(await readdir(path.join(dist,'lib'))).filter(file=>file.endsWith('.js')).map(file=>'lib/'+file)]
for(const file of assets){
  const content=await readFile(path.join(dist,file));frozen.set('/'+file,content)
  report.assets[file]=createHash('sha256').update(content).digest('hex')
}
report.assetInspection={lightDarkCalls:[...String(frozen.get('/style.css')).replace(/\/\*[\s\S]*?\*\//g,'').matchAll(/light-dark\(/g)].length}
const finding=(name,detail)=>report.findings.push({name,detail})
let browser
try{
  await Promise.race([once(fixture.stdout,'data'),once(fixture,'exit').then(([code])=>{throw Error('mock exited '+code)})])
  browser=await chromium.launch({headless:true,executablePath})
  const context=await browser.newContext({viewport:{width:1100,height:650},colorScheme:'light',reducedMotion:'reduce',serviceWorkers:'block'})
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());if(url.origin!==origin)return route.abort()
    // Keep the navigation response real: fulfilling it makes Chromium classify loopback
    // WebSockets as public-to-local requests and block them via Local Network Access.
    if(route.request().isNavigationRequest())return route.continue()
    const assetPath=url.pathname, content=frozen.get(assetPath)
    return content?route.fulfill({status:200,contentType:assetPath.endsWith('.css')?'text/css':assetPath.endsWith('.html')?'text/html':'text/javascript',body:content}):route.continue()
  })
  await context.routeWebSocket('**/*',socket=>new URL(socket.url()).origin===origin.replace('http:','ws:')?socket.connectToServer():socket.close())
  const page=await context.newPage();page.setDefaultTimeout(8000)
  page.on('pageerror',error=>report.errors.push(error.message))
  report.network=[]
  page.on('console',message=>{if(message.type()==='error')report.network.push({console:message.text()})})
  page.on('websocket',socket=>{report.network.push({socket:socket.url()});socket.on('socketerror',error=>report.network.push({socketError:error}))})
  await page.goto(origin)
  try{await page.locator('#conversations .conversation-item').first().waitFor()}catch(error){
    await page.screenshot({path:path.join(artifactDir,'boot-failure.png')})
    report.bootFailure=await page.locator('body').innerText();throw error
  }
  const shot=async name=>{await page.screenshot({path:path.join(artifactDir,name+'.png')});return name+'.png'}
  const settings=async patch=>{
    await page.locator('#tab-settings').click()
    await page.locator('[data-settings-nav="appearance"]').click()
    for(const [field,value]of Object.entries(patch)){
      await page.locator('#setting-'+field).selectOption(String(value))
      await page.waitForFunction(()=>document.querySelector('#settings-feedback')?.textContent==='已保存到此设备')
    }
  }
  const measurement=()=>page.evaluate(()=>{
    const css=el=>getComputedStyle(el),box=el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom}}
    const rgb=v=>{const m=v.match(/[\d.]+/g);return m?m.map(Number):[0,0,0,0]}
    const blend=(a,b)=>a.slice(0,3).map((x,i)=>x*(a[3]??1)+b[i]*(1-(a[3]??1)))
    const lum=c=>c.slice(0,3).map(v=>v/255).reduce((sum,v,i)=>sum+(v<=.04045?v/12.92:((v+.055)/1.055)**2.4)*[.2126,.7152,.0722][i],0)
    const ratio=(a,b)=>(Math.max(lum(a),lum(b))+.05)/(Math.min(lum(a),lum(b))+.05)
    const bg=el=>{const layers=[];for(let n=el;n;n=n.parentElement)layers.push(rgb(css(n).backgroundColor));return layers.reverse().reduce((base,layer)=>blend(layer,base),[255,255,255])}
    const visible=el=>{const r=box(el);return r.width>0&&r.height>0&&css(el).visibility!=='hidden'}
    const regions={}
    for(const sel of ['.work-rail','.context-pane','.main-pane','.topbar','.view:not([hidden])','.chat-heading','.message-feed','.composer','.page-heading','.settings-body']){
      const el=document.querySelector(sel);if(!el||!visible(el))continue
      const s=css(el);regions[sel]={box:box(el),background:s.backgroundColor,effectiveBackground:bg(el),color:s.color,border:s.borderRightColor,borderWidth:s.borderRightWidth,font:s.fontSize,fontFamily:s.fontFamily}
    }
    const text=[]
    for(const el of document.querySelectorAll('.rail-item,.connection-state,.conversation-title,.conversation-meta,.conversation-meta time,.conversation-snippet,.breadcrumb,.message-speaker,.message-prose,.composer-hint,.welcome-state p,.setting-row > span,.palette-preview-label,#settings-feedback,.page-heading h2,.chat-title-wrap h2')){
      if(!visible(el))continue
      const s=css(el),value=ratio(rgb(s.color),bg(el));text.push({selector:el.id?'#'+el.id:'.'+el.className,text:el.textContent.trim().slice(0,40),ratio:+value.toFixed(3),size:s.fontSize,background:bg(el),color:s.color})
    }
    const clipped=[...document.querySelectorAll('.work-rail,.context-pane,.main-pane,.view:not([hidden]),.settings-body,.composer,.chat-heading,.message-feed')].filter(visible).filter(el=>el.scrollWidth>el.clientWidth+1||box(el).right>innerWidth+1).map(el=>({selector:el.id||el.className,scroll:el.scrollWidth,client:el.clientWidth,box:box(el)}))
    const surfaces=['.work-rail','.context-pane','.main-pane'].filter(sel=>regions[sel]).map(sel=>regions[sel].effectiveBackground.join(','))
    const overlaps=[]
    for(const card of document.querySelectorAll('#board .card'))for(const heading of document.querySelectorAll('#board > .col > h3')){
      if(card.parentElement===heading.parentElement)continue
      const a=box(card),b=box(heading)
      if(Math.min(a.right,b.right)>Math.max(a.x,b.x)+1&&Math.min(a.bottom,b.bottom)>Math.max(a.y,b.y)+1)overlaps.push({card:card.textContent.trim().slice(0,40),cardBox:a,heading:heading.textContent,headingBox:b})
    }
    const handle=document.querySelector('.context-resize-handle')
    return {overlaps,viewport:{width:innerWidth,height:innerHeight},dataset:{...document.documentElement.dataset},fontScale:css(document.documentElement).getPropertyValue('--font-scale'),regions,text,clipped,uniqueSurfaces:new Set(surfaces).size,handle:handle?{value:handle.getAttribute('aria-valuenow'),box:box(handle),display:css(handle).display}:null,forced:matchMedia('(forced-colors:active)').matches}
  })
  const record=async(name,screenshot=true)=>{
    const data=await measurement();report.cases.push({name,...data,...(screenshot?{screenshot:await shot(name)}:{})})
    if(data.clipped.length)finding(name+' overflow',data.clipped)
    if(data.overlaps.length)finding(name+' task row overlap',data.overlaps)
    for(const item of data.text)if(item.ratio<4.5)finding(name+' text contrast',item)
    return data
  }
  await record('desktop-1100-empty')
  await page.getByRole('button',{name:'Rust 接口检查',exact:true}).click();await page.locator('.markdown-body pre').waitFor()
  await record('desktop-1100-conversation')
  const handle=page.getByRole('separator',{name:'调整侧栏宽度',exact:true})
  if(await handle.count()){
    const before=Number(await handle.getAttribute('aria-valuenow'));await handle.focus();await page.keyboard.press('ArrowRight')
    const after=Number(await handle.getAttribute('aria-valuenow'));report.keyboard={resizeBefore:before,resizeAfter:after,focus:await handle.evaluate(el=>({outline:getComputedStyle(el).outline,background:getComputedStyle(el).backgroundColor,active:document.activeElement===el}))}
    if(after!==before+8)finding('separator keyboard resizing',{before,after})
    await page.keyboard.press('Home')
  }
  for(const mode of ['light','dark'])for(const palette of ['terracotta','indigo','nord','paper','catppuccin']){
    await settings({mode,palette,contrast:'standard',fontScale:1})
    await page.locator('#tab-chats').click()
    const data=await record('desktop-'+palette+'-'+mode)
    if(data.uniqueSurfaces<3)finding('desktop-'+palette+'-'+mode+' collapsed surfaces',data.regions)
    await settings({contrast:'high'});await page.locator('#tab-chats').click();await record('high-'+palette+'-'+mode,false)
  }
  // data-mode is the public theme contract. data-theme must not override it.
  for(const system of ['light','dark']){
    await page.emulateMedia({colorScheme:system})
    for(const mode of ['system','light','dark'])for(const palette of ['terracotta','indigo','nord','paper','catppuccin']){
      await settings({mode,palette,contrast:'standard'})
      const before=await measurement()
      await page.locator('html').evaluate(el=>el.dataset.theme=el.dataset.mode==='dark'?'light':'dark')
      const after=await measurement()
      const resolve=await page.evaluate(()=>{const root=getComputedStyle(document.documentElement);const target=document.documentElement.dataset.mode==='dark'||document.documentElement.dataset.mode==='system'&&matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light';return {target,canvas:root.getPropertyValue('--canvas-bg').trim(),primitive:root.getPropertyValue('--canvas-bg-'+target).trim(),previews:[...document.querySelectorAll('.palette-sample')].map(el=>({palette:el.dataset.palette,bg:getComputedStyle(el).getPropertyValue('--rail-bg').trim(),expected:getComputedStyle(el).getPropertyValue('--rail-bg-'+target).trim()}))}})
      if(resolve.canvas!==resolve.primitive||resolve.previews.some(p=>p.bg!==p.expected))finding('theme resolution '+system+'/'+mode+'/'+palette,resolve)
      if(JSON.stringify(before.regions)!==JSON.stringify(after.regions))finding('legacy data-theme unexpectedly changes mode',{system,mode,palette})
      report.cases.push({name:'theme-'+system+'-'+mode+'-'+palette,...resolve})
      await page.locator('html').evaluate(el=>delete el.dataset.theme)
    }
  }
  await page.emulateMedia({colorScheme:'light'})
  await settings({mode:'light',palette:'terracotta',contrast:'standard',fontScale:1})
  for(const tab of ['tasks','team','agents','models','workspace']){
    await page.locator('#tab-'+tab).click();await page.locator('#view-'+tab).waitFor()
    const ready={tasks:'#board .card',agents:'#agent-manager .agent-row',models:'#model-manager[aria-busy="false"]',workspace:'#ws-project'}[tab]
    if(ready)await page.locator(ready).first().waitFor()
    if(tab==='workspace')await page.waitForFunction(()=>!document.querySelector('#ws-feedback')?.textContent.includes('正在读取'))
    if(tab==='team')await page.waitForFunction(()=>!document.querySelector('#collab-feedback')?.textContent.includes('正在读取'))
    await record('desktop-panel-'+tab)
  }
  const cdp=await context.newCDPSession(page)
  await cdp.send('DOM.enable');await cdp.send('CSS.enable')
  const doc=await cdp.send('DOM.getDocument'),fontNode=await cdp.send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'#tab-settings span'})
  report.actualFonts=await cdp.send('CSS.getPlatformFontsForNode',{nodeId:fontNode.nodeId});await cdp.detach()
  await page.setViewportSize({width:390,height:844})
  for(const mode of ['light','dark'])for(const palette of ['terracotta','indigo','nord','paper','catppuccin']){
    await settings({mode,palette,contrast:'standard',fontScale:1});await page.locator('#tab-chats').click()
    await record('mobile-390-'+palette+'-'+mode)
  }
  await page.setViewportSize({width:1100,height:650})
  await settings({mode:'light',palette:'terracotta',contrast:'standard',fontScale:1.3})
  await record('desktop-settings-font130')
  await page.locator('#tab-chats').click();await record('desktop-chat-font130')
  for(const width of [360,390,768,820]){
    await page.setViewportSize({width,height:844});await settings({fontScale:1.3});await record('mobile-'+width+'-settings-font130')
    await page.locator('#tab-chats').click();await record('mobile-'+width+'-chat-font130')
    await page.locator('#toggle-context').click();await page.locator('.mobile-context-close').waitFor()
    const before=await measurement();await page.keyboard.press('Shift+Tab')
    const trapped=await page.locator('#context-pane').evaluate(el=>el.contains(document.activeElement))
    await shot('mobile-'+width+'-drawer-font130');await page.keyboard.press('Escape')
    const restored=await page.locator('#toggle-context').evaluate(el=>document.activeElement===el)
    report.cases.push({name:'mobile-'+width+'-drawer-keyboard',trapped,restored,...before})
    if(!trapped||!restored)finding('mobile drawer keyboard '+width,{trapped,restored})
  }
  for(const width of [1100,1440,360,390,820])for(const scale of [1,1.3]){
    await page.setViewportSize({width,height:width>=1100?650:844})
    await settings({fontScale:scale});await page.locator('#tab-tasks').click();await page.locator('#board .card').first().waitFor()
    await record('tasks-'+width+'-font'+Math.round(scale*100))
  }
  await page.setViewportSize({width:1100,height:650});await settings({fontScale:1,contrast:'standard'})
  await page.emulateMedia({forcedColors:'active'});await page.locator('#tab-chats').click();await record('forced-colors-desktop')
  report.forcedSelection=await page.evaluate(()=>{
    const state=selector=>{const el=document.querySelector(selector),s=getComputedStyle(el);return {outline:s.outline,border:s.border,background:s.backgroundColor,color:s.color,weight:s.fontWeight,shadow:s.boxShadow}}
    return {selected:state('.rail-item.is-active'),unselected:state('#tab-tasks'),conversation:state('.conversation-row:has([aria-current="true"])')}
  })
  if(report.forcedSelection.selected.outline===report.forcedSelection.unselected.outline&&report.forcedSelection.selected.border===report.forcedSelection.unselected.border)finding('forced-colors selection lacks structural indicator',report.forcedSelection)
  await page.locator('#tab-settings').focus();await page.keyboard.press('Tab')
  report.forcedFocus=await page.evaluate(()=>({tag:document.activeElement.tagName,id:document.activeElement.id,outline:getComputedStyle(document.activeElement).outline}))
  await page.setViewportSize({width:390,height:844});await record('forced-colors-mobile')
  if(report.errors.length)finding('browser page errors',report.errors)
}finally{
  try{await browser?.close()}finally{if(fixture.exitCode===null){const ended=once(fixture,'exit');fixture.kill('SIGTERM');await ended}}
  report.finished=new Date().toISOString()
  await writeFile(path.join(artifactDir,'report.json'),JSON.stringify(report,null,2))
  console.log(JSON.stringify({artifacts:artifactDir,cases:report.cases.length,findings:report.findings.length,assets:report.assets,errors:report.errors},null,2))
}
if(process.env.AGKER_REGION_STRICT==='1')assert.equal(report.findings.length,0,JSON.stringify(report.findings))

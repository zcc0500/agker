// Real Chromium regression for the user-facing chat.stop control. Loopback mock only; never starts a real Agent.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {spawn} from 'node:child_process'
import net from 'node:net'

let fixture
let testUrl=process.env.AGKER_TEST_URL
if(!testUrl){
  const listener=net.createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));const port=listener.address().port;await new Promise(resolve=>listener.close(resolve))
  testUrl='http://127.0.0.1:'+port
  fixture=spawn(process.execPath,[fileURLToPath(new URL('./frontend-mock-server.mjs',import.meta.url))],{env:{...process.env,AGKER_TEST_PORT:String(port)},stdio:['ignore','pipe','inherit']})
  await new Promise((resolve,reject)=>{fixture.once('error',reject);fixture.stdout.once('data',resolve);fixture.once('exit',code=>reject(Error('mock startup failed: '+code)))})
}
const require=createRequire(import.meta.url)
const {chromium}=require(process.env.AGKER_PLAYWRIGHT_MODULE||'playwright')
const url=new URL(testUrl)
assert.ok(['127.0.0.1','localhost','[::1]'].includes(url.hostname),'loopback only')
const browser=await chromium.launch({headless:true,executablePath:process.env.AGKER_TEST_BROWSER_EXECUTABLE||undefined})
const page=await browser.newPage({viewport:{width:1280,height:900}});page.setDefaultTimeout(12000)
let passed=0
function ok(value,message){assert.ok(value,message);console.log('PASS '+(++passed)+' '+message)}
try{
  await page.goto(url.href)
  await page.getByRole('button',{name:'Rust 接口检查',exact:true}).click()
  await page.locator('#prompt').waitFor()
  ok(!(await page.locator('#stop').isVisible()),'stop control is hidden while idle')
  await page.locator('#prompt').fill('BUSY_FIXTURE')
  await page.locator('#send').click()
  await page.waitForFunction(()=>document.querySelector('#notice')?.textContent.includes('这个会话还在运行'))
  ok((await page.locator('#notice').textContent()).includes('这个会话还在运行')&&!((await page.locator('#notice').textContent()).includes('conversation already running')),'busy error is shown in Chinese, not internal English')
  ok(await page.locator('#prompt').inputValue()==='BUSY_FIXTURE','busy rejection preserves the prompt draft')
  await page.locator('#prompt').fill('HANG_FIXTURE')
  await page.locator('#send').click()
  await page.waitForFunction(()=>document.querySelector('#stop')?.hidden===false)
  ok(await page.locator('#stop').isVisible(),'stop control becomes visible for active run')
  ok(await page.locator('#send').isDisabled(),'send is disabled during active run')
  ok(await page.locator('#prompt').evaluate(el=>el.readOnly),'prompt is read-only during active run')
  await page.locator('#stop').click()
  ok(await page.locator('#stop').isDisabled(),'stop button is disabled while stop request is in flight')
  await page.waitForFunction(()=>[...document.querySelectorAll('#messages .msg')].some(node=>node.textContent.includes('本轮已停止')))
  ok(await page.locator('#messages [data-failed="true"]').count()===0,'cancel terminal event is neutral, not marked failed')
  ok((await page.locator('#messages .msg').allTextContents()).some(text=>text.includes('本轮已停止')),'cancel message explicitly says the turn was stopped')
  ok((await page.locator('#conversation-run-state').textContent()).includes('本轮已停止'),'cancel status is neutral')
  await page.reload()
  await page.waitForFunction(()=>document.querySelector('#conversation-run-state')?.textContent.includes('本轮已停止'))
  ok((await page.locator('#conversation-run-state').textContent()).includes('本轮已停止'),'cancel status remains stopped after reload/reconnect')
  await page.waitForFunction(()=>document.querySelector('#send')?.disabled===false&&document.querySelector('#stop')?.hidden===true)
  ok(!(await page.locator('#send').isDisabled()),'send is re-enabled by terminal event')
  ok(!(await page.locator('#stop').isVisible()),'stop control is hidden after terminal event')
  await page.locator('#prompt').fill('普通回归消息')
  await page.locator('#send').click()
  await page.waitForFunction(()=>document.querySelector('#conversation-run-state')?.textContent.includes('本回合已结束'))
  ok(await page.locator('#messages .msg').count()>=4,'ordinary prompt completes normally after stop')
  ok(await page.locator('#messages [data-failed="true"]').count()===0,'normal completion remains non-failed')
}finally{await browser.close();if(fixture)fixture.kill()}
console.log('PASS assertions: '+passed)

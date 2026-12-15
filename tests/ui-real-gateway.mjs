// Full UI on the real Rust HTTP/WS gateway, throwaway SQLite, deterministic CLI only.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdtemp,mkdir,symlink,rm,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'
import net from 'node:net'
const require=createRequire(import.meta.url), root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..')
const {chromium}=require(process.env.AGKER_PLAYWRIGHT_MODULE||'playwright')
const fixture=path.join(root,'tests/fixture-claude.mjs')
assert.match(await readFile(fixture,'utf8'),/Deterministic protocol fixture/)
const home=await mkdtemp(path.join(tmpdir(),'agker-real-ui-')),bindir=path.join(home,'fixture-bin')
await mkdir(bindir);await symlink(process.execPath,path.join(bindir,'node'));await symlink(fixture,path.join(bindir,'claude'))
const listen=net.createServer();await new Promise(resolve=>listen.listen(0,'127.0.0.1',resolve));const port=listen.address().port;await new Promise(resolve=>listen.close(resolve))
const base=`http://127.0.0.1:${port}`,artifactDir=process.env.AGKER_TEST_ARTIFACT_DIR||'/tmp/agker-ui-parity'
await mkdir(artifactDir,{recursive:true})
let child,browser,log='',passed=0
const ok=(condition,name)=>{assert.ok(condition,name);console.log(`PASS ${++passed} ${name}`)}
const env={PATH:bindir,HOME:home,AGKER_HOME:home,AGKER_HOST:'127.0.0.1',AGKER_PORT:String(port),AGKER_PUBLIC:process.env.AGKER_TEST_PUBLIC||path.join(root,'dist'),AGKER_NPM_GLOBAL:path.join(home,'empty-prefix'),AGKER_NODE_DOWNLOAD:'0',AGKER_NODE:process.execPath,AGKER_NPM:path.join(home,'no-npm'),LANG:'C.UTF-8'}
// Deliberately do NOT inherit provider credentials, model config or the user's PATH.
async function start(){child=spawn(process.env.AGKER_BIN||path.join(root,'target/debug/agker'),[],{env,stdio:['ignore','pipe','pipe']});child.on('error',e=>{log+=e.message});child.stdout.on('data',b=>{log+=b});child.stderr.on('data',b=>{log+=b});for(let n=0;n<200;n++){try{if((await fetch(base+'/health')).ok)return}catch{}await new Promise(r=>setTimeout(r,50))}throw Error('gateway startup failed: '+log)}
async function stop(){if(!child)return;const process=child;child=null;await new Promise(resolve=>{process.once('exit',resolve);process.kill('SIGTERM')})}
try{
 await start()
 browser=await chromium.launch({headless:true,executablePath:process.env.AGKER_TEST_BROWSER_EXECUTABLE || undefined})
 const page=await browser.newPage({viewport:{width:1440,height:900}});page.setDefaultTimeout(15000)
 const errors=[];page.on('pageerror',e=>errors.push(e.message))
 await page.goto(base);await page.locator('#welcome-new').click();await page.waitForFunction(()=>!document.querySelector('#prompt').disabled)
 ok(await page.locator('#title').innerText()==='Claude Code 会话','real gateway creates and opens conversation')
 await page.locator('#prompt').fill('本地隔离夹具检验：UI真实消息搜索');await page.locator('#prompt').press('Enter')
 await page.waitForFunction(()=>document.querySelector('#conversation-run-state').dataset.state==='running')
 await page.getByRole('button',{name:'Claude Code 会话的操作',exact:true}).click();await page.getByRole('menuitem',{name:'删除…',exact:true}).click();await page.locator('.decision-dialog').getByRole('button',{name:'永久删除',exact:true}).click()
 await page.waitForFunction(()=>document.querySelector('#notice').textContent.includes('running chat or task'))
 ok(await page.locator('#title').innerText()==='Claude Code 会话','Rust rejects deleting active conversation and UI shows reason')
 await page.waitForFunction(()=>document.querySelector('#conversation-run-state').dataset.state==='done')
 ok((await page.locator('#messages').innerText()).includes('模拟第一轮已保存'),'real Rust events render deterministic fixture response')
 await page.locator('#export-conversation').click(); // actual browser download, no model call
 await page.getByRole('button',{name:'Claude Code 会话的操作',exact:true}).click();await page.getByRole('menuitem',{name:'重命名',exact:true}).click();await page.locator('.decision-dialog input').fill('真实网关 UI 验证');await page.locator('.decision-dialog').getByRole('button',{name:'保存',exact:true}).click();await page.getByRole('button',{name:'真实网关 UI 验证',exact:true}).waitFor()
 ok(await page.locator('#title').innerText()==='真实网关 UI 验证','Rust rename updates active heading')
 const conversationId=await page.getByRole('button',{name:'真实网关 UI 验证',exact:true}).evaluate(button=>button.closest('.conversation-row').dataset.id)
 // Search completion is a summary + rendered FTS result, not a group heading:
 // default task grouping deliberately retains the ordinary chat's unlinked group.
 await page.locator('#conversation-search').fill('NO_SUCH_FTS_MESSAGE_4f8ac2')
 await page.waitForFunction(()=>!document.querySelector('#conversations').hasAttribute('aria-busy')&&[...document.querySelectorAll('#conversations > .conversation-empty')].some(node=>node.textContent==='搜索结果')&&document.querySelectorAll('#conversations .conversation-row').length===0)
 await page.locator('#conversation-search').fill('UI真实消息搜索')
 await page.waitForFunction(id=>{const root=document.querySelector('#conversations'),row=[...root.querySelectorAll('.conversation-row')].find(node=>node.dataset.id===id);return !root.hasAttribute('aria-busy')&&row?.querySelector('.conversation-snippet')?.textContent.includes('UI真实消息搜索')},conversationId)
 const searchResult=page.locator('#conversations .conversation-row')
 ok(await searchResult.count()===1&&await searchResult.getAttribute('data-id')===conversationId&&await searchResult.evaluate(row=>row.closest('.conversation-group').dataset.groupKey)==='unlinked'&&await page.getByRole('button',{name:'真实网关 UI 验证',exact:true}).count()===1,'real SQLite FTS searches message body and preserves ordinary unlinked ownership from UI')
 await page.locator('#conversation-search').fill('');await page.getByRole('button',{name:'真实网关 UI 验证的操作',exact:true}).click();await page.getByRole('menuitem',{name:'归档',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.conversation-row').length===0)
 await page.getByRole('button',{name:'已归档',exact:true}).click();await page.getByRole('button',{name:'真实网关 UI 验证',exact:true}).waitFor();ok(true,'real archive shown in archive area')
 await page.locator('#tab-settings').click();await page.locator('[data-settings-nav="appearance"]').click();await page.locator('#settings-appearance').scrollIntoViewIfNeeded();await page.locator('#setting-palette').selectOption('nord');await page.waitForFunction(()=>document.querySelector('#settings-feedback').textContent==='已保存到此设备');await page.locator('#setting-fontScale').selectOption('1.1');await page.waitForFunction(()=>document.querySelector('#settings-feedback').textContent==='已保存到此设备')
 await stop();await start();await page.reload();await page.locator('#tab-settings').click();await page.waitForFunction(()=>document.querySelector('#settings-feedback').textContent==='外观设置已与服务同步')
 ok(await page.locator('#setting-palette').inputValue()==='nord'&&await page.locator('#setting-fontScale').inputValue()==='1.1','Rust SQLite settings survive actual gateway restart')
 await page.screenshot({path:path.join(artifactDir,'real-settings-1440.png')})
 await page.locator('#tab-chats').click();await page.getByRole('button',{name:'已归档',exact:true}).click();await page.getByRole('button',{name:'真实网关 UI 验证的操作',exact:true}).click();await page.getByRole('menuitem',{name:'删除…',exact:true}).click();await page.locator('.decision-dialog').getByRole('button',{name:'永久删除',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.conversation-row').length===0)
 ok(await page.locator('#prompt').isDisabled(),'real confirmed deletion clears selected conversation and composer')
 // Reuse the existing rigorous task workflow against this exact real gateway.
 const result=await new Promise((resolve,reject)=>{const test=spawn(process.execPath,[path.join(root,'tests/task-ui-workflow.mjs')],{env:{...process.env,AGKER_TEST_FIXTURE_CLI:'1',AGKER_TEST_URL:base,AGKER_TEST_ARTIFACT_DIR:artifactDir},stdio:'inherit'});test.on('error',reject);test.on('exit',resolve)})
 ok(result===0,'existing task UI slow-response/rework/reapprove/rerun/accept regression passes real Rust gateway')
 ok(errors.length===0,'no real-gateway browser errors')
 console.log(`PASS ${passed} real-gateway groups; isolated HOME removed on exit; no real Agent/NAS`)
}catch(error){console.error(log);throw error}finally{await browser?.close();await stop();await rm(home,{recursive:true,force:true})}

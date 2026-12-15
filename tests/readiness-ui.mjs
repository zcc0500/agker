// Loopback-only UI contract: empty Agent inventory cannot create a normal chat
// or a task discussion. This test never installs or starts a real Agent.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {spawn} from 'node:child_process'
import net from 'node:net'
import {fileURLToPath} from 'node:url'

const require = createRequire(import.meta.url)
const {chromium} = require(process.env.AGKER_PLAYWRIGHT_MODULE || 'playwright')
const listener = net.createServer()
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
const port = listener.address().port
await new Promise(resolve => listener.close(resolve))
const fixture = spawn(process.execPath, [fileURLToPath(new URL('./frontend-mock-server.mjs', import.meta.url))], {
  env: {...process.env, AGKER_TEST_PORT: String(port), AGKER_TEST_NO_CHAT_AGENTS: '1'},
  stdio: ['ignore', 'pipe', 'inherit'],
})
let browser
try {
  await new Promise((resolve, reject) => {
    fixture.once('error', reject)
    fixture.stdout.once('data', resolve)
    fixture.once('exit', code => reject(Error(`mock startup failed: ${code}`)))
  })
  browser = await chromium.launch({headless: true, executablePath: process.env.AGKER_TEST_BROWSER_EXECUTABLE || undefined})
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  const requests = []
  const errors = []
  let uiReadyResolve
  const uiReady = new Promise(resolve => { uiReadyResolve = resolve })
  page.on('pageerror', error => errors.push(error.message))
  page.on('websocket', socket => socket.on('framesent', ({payload}) => {
    try {
      const method = JSON.parse(String(payload)).method
      requests.push(method)
      if (method === 'tasks.list') uiReadyResolve()
    } catch {}
  }))
  await page.goto(`http://127.0.0.1:${port}/`)
  await page.locator('#chat-readiness [data-readiness-check="agent"]').waitFor()
  assert.match(await page.locator('#chat-readiness [data-readiness-check="agent"]').innerText(), /没有可用的对话智能体/)
  assert.equal(await page.locator('#new').isDisabled(), true)
  assert.equal(await page.locator('#welcome-new').isDisabled(), true)
  const before = requests.filter(method => method === 'conversations.create').length
  // Exercise both user-facing creation controls, including a discussion inside an existing task.
  await page.locator('#new').evaluate(button => { button.disabled = false })
  await page.locator('#new').click()
  await page.locator('#tab-tasks').click()
  await uiReady
  await page.locator('#board .task-card-title').first().click()
  await page.getByRole('button', {name: '开始任务讨论', exact: true}).click()
  await page.waitForFunction(() => document.querySelector('#task-feedback')?.textContent.includes('没有可用的对话智能体'))
  await page.waitForTimeout(100)
  assert.equal(requests.filter(method => method === 'conversations.create').length, before, 'neither chat nor task discussion sends a create request')
  assert.equal(await page.locator('#welcome-new').isDisabled(), true)
  await page.locator('#task-detail-close').click()
  await page.locator('#tab-settings').click()
  await page.locator('[data-settings-nav="agents"]').click()
  assert.match(await page.locator('#settings-agent-status').innerText(), /具备对话驱动 0 个/)
  await page.locator('[data-settings-nav="skills"]').click()
  assert.match(await page.locator('#settings-skills').innerText(), /只保存元数据/ )
  assert.match(await page.locator('#settings-skills').innerText(), /不会向普通会话注入/ )
  assert.match(await page.locator('#settings-skills').innerText(), /MCP：配置与运行尚未接入/ )
  await page.locator('[data-settings-nav="permissions"]').click()
  assert.match(await page.locator('#settings-permissions').innerText(), /工具审批尚未实现/)
  assert.deepEqual(errors, [])
  console.log('PASS readiness UI: no usable Agent blocks chat and task-discussion creation; missing sections disclose status')
} finally {
  try { await browser?.close() }
  finally { await new Promise(resolve => { fixture.once('exit', resolve); fixture.kill('SIGTERM') }) }
}

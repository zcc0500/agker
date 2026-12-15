// Full UI against the memory-only loopback fixture in real Chromium.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createRequire} from 'node:module'
import net from 'node:net'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const require = createRequire(import.meta.url)
const {chromium} = require(process.env.AGKER_PLAYWRIGHT_MODULE || 'playwright')
const publicRoot = process.env.AGKER_TEST_PUBLIC
if (publicRoot) assert.ok(path.isAbsolute(publicRoot), 'AGKER_TEST_PUBLIC must be absolute')
const executablePath = process.env.AGKER_TEST_BROWSER_EXECUTABLE || undefined

const listener = net.createServer()
await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve))
const port = listener.address().port
await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
const origin = `http://127.0.0.1:${port}`
const fixture = spawn(process.execPath, [fileURLToPath(new URL('./frontend-mock-server.mjs', import.meta.url))], {
  env: {...process.env, AGKER_TEST_PORT: String(port)},
  stdio: ['ignore', 'pipe', 'inherit'],
})
let browser
try {
  await Promise.race([
    once(fixture.stdout, 'data'),
    once(fixture, 'exit').then(([code]) => {throw new Error(`Mock fixture exited with code ${code}`)}),
  ])
  browser = await chromium.launch({headless: true, executablePath})
  const context = await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true, reducedMotion: 'reduce', serviceWorkers: 'block'})
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.routeWebSocket('**/*', socket => new URL(socket.url()).host === `127.0.0.1:${port}` ? socket.connectToServer() : socket.close())
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  const bootDiagnostics = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('requestfailed', request => bootDiagnostics.push({url: request.url(), failure: request.failure()?.errorText}))
  page.on('response', response => {
    if (!response.ok()) bootDiagnostics.push({url: response.url(), status: response.status()})
  })
  page.on('websocket', socket => {
    bootDiagnostics.push({websocket: socket.url(), event: 'created'})
    socket.on('socketerror', error => bootDiagnostics.push({websocket: socket.url(), error}))
    socket.on('close', () => bootDiagnostics.push({websocket: socket.url(), event: 'closed'}))
  })
  const toggle = page.locator('#toggle-context')
  const drawer = page.locator('#context-pane')
  const closeButton = page.locator('.mobile-context-close')
  const backdrop = page.locator('.mobile-context-backdrop')
  const prompt = page.locator('#prompt')
  const send = page.locator('#send')
  const conversation = page.getByRole('button', {name: 'Rust 接口检查', exact: true})
  const tabs = ['chats', 'tasks', 'team', 'agents', 'models', 'workspace', 'settings']
  const loaded = {tasks: '#board .card', agents: '#agent-manager .agent-row', models: '#mm-routes', workspace: '#ws-project', settings: '#setting-palette'}
  const focused = selector => page.evaluate(selector => document.activeElement.matches(selector), selector)
  async function closed() {
    await drawer.waitFor({state: 'hidden'})
    await backdrop.waitFor({state: 'hidden'})
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
    assert.ok(await focused('#toggle-context'), 'context closing restores visible toggle focus')
    assert.equal(await page.locator('#main-content').getAttribute('inert'), null)
    assert.equal(await page.locator('.skip-link').getAttribute('inert'), null)
  }
  async function open() {
    await toggle.tap()
    await closeButton.waitFor()
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
    assert.equal(await drawer.getAttribute('aria-modal'), 'true')
    assert.ok(await focused('.mobile-context-close'), 'drawer opening moves focus to close control')
    const bounds = await drawer.boundingBox()
    assert.ok(bounds.width >= 240 && bounds.x + bounds.width <= (await page.evaluate(() => innerWidth)) + 1, JSON.stringify(bounds))
  }
  async function touchTarget(locator) {
    const rect = await locator.boundingBox()
    assert.ok(rect && rect.width >= 44 && rect.height >= 44, `Touch target ${locator} ${JSON.stringify(rect)}`)
  }
  async function sameWidth(width, view) {
    const bad = await page.evaluate(() => {
      const nodes = [document.documentElement, document.body, ...document.querySelectorAll('.app-shell,.work-rail,.main-pane,.view:not([hidden])')]
      return nodes.filter(node => node.getBoundingClientRect().right > innerWidth + 1 || node.scrollWidth > node.clientWidth + 1)
        .map(node => [node.id || node.className || node.tagName, node.clientWidth, node.scrollWidth])
    })
    assert.deepEqual(bad, [], `${width}px ${view} horizontal overflow`)
  }
  async function composerInViewport() {
    const viewport = await page.evaluate(() => ({top: visualViewport.offsetTop, height: visualViewport.height}))
    for (const locator of [page.locator('#compose'), prompt, send]) {
      const bounds = await locator.boundingBox()
      assert.ok(bounds && bounds.y >= viewport.top - 1 && bounds.y + bounds.height <= viewport.top + viewport.height + 1,
        `${locator} ${JSON.stringify(bounds)} fits viewport ${JSON.stringify(viewport)}`)
    }
  }

  await page.goto(origin)
  try {
    // Fail immediately on module evaluation errors, rather than reporting a
    // misleading socket timeout. onopen alone also precedes /session + list RPC.
    await page.waitForFunction(() => window.fixtureErrors?.length || (
      document.querySelector('#health')?.dataset.state === 'connected' &&
      document.querySelector('#conversations .conversation-item')
    ))
    assert.deepEqual(errors, [], 'frontend boot must evaluate without page errors')
    assert.deepEqual(await page.evaluate(() => window.fixtureErrors), [], 'frontend boot errors')
  } catch (error) {
    const state = await page.evaluate(() => ({health: document.querySelector('#health')?.dataset.state, errors: window.fixtureErrors})).catch(() => null)
    throw new Error(`Mobile UI boot failed: ${JSON.stringify({state, pageErrors: errors, resources: bootDiagnostics})}`, {cause: error})
  }
  for (const width of [360, 390, 768]) {
    await page.setViewportSize({width, height: 844})
    for (const tab of tabs) {
      const button = page.locator(`#tab-${tab}`)
      await touchTarget(button)
      await button.tap()
      assert.equal(await button.getAttribute('aria-current'), 'page')
      await page.locator(`#view-${tab}`).waitFor()
      if (tab === 'settings') await page.locator('[data-settings-nav="appearance"]').tap()
      if (loaded[tab]) await page.locator(loaded[tab]).first().waitFor()
      await sameWidth(width, tab)
    }
    await page.locator('#tab-chats').tap()
    await touchTarget(toggle)
    await open()
    await touchTarget(closeButton)
    await touchTarget(page.locator('#new'))
    await page.keyboard.press('Shift+Tab')
    assert.ok(await drawer.evaluate(el => el.contains(document.activeElement)), 'reverse Tab stays inside drawer')
    await page.keyboard.press('Tab')
    assert.ok(await focused('.mobile-context-close'), 'forward Tab loops to close control')
    await page.locator('#view-chats').evaluate(node => {
      node.hidden = true
      document.body.dataset.contextOpen = 'false'
      document.querySelector('#toggle-context').setAttribute('aria-expanded', 'false')
    })
    await page.waitForFunction(() => document.body.dataset.contextOpen === 'false')
    assert.ok(await focused('#toggle-context'), 'app navigation closes drawer and moves focus off a hidden view')
    await page.locator('#view-chats').evaluate(node => {node.hidden = false})
    await closeButton.focus()
    await page.keyboard.press('Escape')
    await closed()
    await open()
    // The drawer covers the center at phone widths. Tap the scrim outside it.
    await backdrop.tap({position: {x: 20, y: 20}})
    await closed()
    await open()
    await conversation.tap()
    await closed()
    await page.waitForFunction(() => !document.querySelector('#prompt').disabled)
    await touchTarget(send)
    await composerInViewport()
    console.log(`PASS ${width}px all seven tabs, drawer focus and dismissal, composer and touch targets`)
  }

  await page.setViewportSize({width: 390, height: 844})
  await open()
  await page.getByRole('button', {name: 'Rust 接口检查的操作', exact: true}).tap()
  const rename = page.getByRole('menuitem', {name: '重命名', exact: true})
  await rename.waitFor()
  assert.ok(await focused('.conversation-menu button'), 'conversation menu retains focus inside drawer session')
  await rename.tap()
  const dialog = page.getByRole('dialog', {name: '重命名会话', exact: true})
  await dialog.waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({state: 'detached'})
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'Escape closes the nested dialog independently')
  assert.ok(await focused('.conversation-more'), 'dialog restores its menu trigger without drawer focus theft')
  await page.keyboard.press('Escape')
  await closed()

  await open()
  await page.setViewportSize({width: 980, height: 640})
  await page.waitForFunction(() => !document.querySelector('#context-pane').hasAttribute('aria-modal'))
  assert.equal(await page.locator('body').getAttribute('data-context-open'), 'false')
  assert.equal(await drawer.getAttribute('inert'), null)
  assert.ok(await focused('#tab-chats'), 'desktop resize puts focus on a visible navigation control')
  await page.setViewportSize({width: 768, height: 360})
  await drawer.waitFor({state: 'hidden'})
  await touchTarget(toggle)
  await page.locator('#tab-settings').tap()
  assert.ok(await page.locator('#view-settings').isVisible(), 'seventh tab remains scroll-reachable in landscape')
  await page.locator('#tab-chats').tap()
  await composerInViewport()

  await page.setViewportSize({width: 390, height: 844})
  await page.locator('#tab-settings').tap()
  await page.locator('[data-settings-nav="appearance"]').tap()
  await page.locator('#settings-appearance').scrollIntoViewIfNeeded()
  await page.locator('#setting-fontScale').selectOption('1.3')
  await page.waitForFunction(() => document.querySelector('#settings-feedback').textContent === '已保存到此设备')
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--font-scale').trim()), '1.3')
  await page.locator('#tab-chats').tap()
  await prompt.fill('移动端本地夹具验证')
  // Synthetic VisualViewport fixture, not a physical-device pinch/keyboard.
  // A zoomed visual viewport must not shrink or translate the app shell, even
  // when the composer is focused. Test resize and pan/scroll notifications.
  async function visualViewportFixture(values, event = 'resize') {
    await page.evaluate(async ({values, event}) => {
      for (const [key, value] of Object.entries(values)) Object.defineProperty(visualViewport, key, {configurable: true, value})
      visualViewport.dispatchEvent(new Event(event))
      // The controller coalesces work via requestAnimationFrame; wait until its
      // frame and the subsequent layout have both completed, without sleeps.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, {values, event})
  }
  const geometry = () => page.locator('.app-shell').evaluate(shell => ({
    height: shell.getBoundingClientRect().height, top: shell.getBoundingClientRect().top,
    heightToken: shell.style.getPropertyValue('--mobile-viewport-height'),
    topToken: shell.style.getPropertyValue('--mobile-viewport-top'), compact: shell.hasAttribute('data-mobile-compact'),
  }))
  const unzoomed = await geometry()
  for (const [scale, height, offsetTop, event] of [[2, 422, 70, 'resize'], [2, 300, 130, 'scroll'], [1.25, 500, 40, 'resize'], [.8, 1000, 25, 'scroll']]) {
    await visualViewportFixture({scale, height, offsetTop}, event)
    assert.deepEqual(await geometry(), unzoomed, `synthetic zoom ${scale}/${event} preserves unzoomed shell`)
    assert.ok(await focused('#prompt'), 'synthetic zoom never steals composer focus')
  }
  await visualViewportFixture({scale: 1, height: 844, offsetTop: 0})
  assert.deepEqual(await geometry(), unzoomed, 'returning to scale 1 resumes normal viewport measurement')
  console.log('PASS synthetic pinch/pan fixture ignores scale != 1; no device pinch claim')
  // Chromium headless has no OS keyboard. Change only VisualViewport, leaving layout at 844px.
  for (const height of [360, 300, 260]) {
    await page.evaluate(height => {
      Object.defineProperty(visualViewport, 'height', {configurable: true, value: height})
      visualViewport.dispatchEvent(new Event('resize'))
    }, height)
    await page.waitForFunction(height => document.querySelector('.app-shell').getBoundingClientRect().height === height, height)
    await composerInViewport()
    assert.equal(await page.evaluate(() => innerHeight), 844)
    assert.ok(await focused('#prompt'), 'keyboard compaction keeps input focus')
    console.log(`PASS fontScale 1.3, visual-only height ${height}px keeps focused composer and send in view`)
  }
  const keyboardGeometry = await geometry()
  await visualViewportFixture({scale: 2, height: 130, offsetTop: 60})
  assert.deepEqual(await geometry(), keyboardGeometry, 'pinch during synthetic keyboard preserves last unzoomed compact shell')
  await visualViewportFixture({scale: 1, height: 300, offsetTop: 18}, 'scroll')
  assert.equal((await geometry()).height, 300, 'scale 1 viewport resumes after zoom')
  assert.equal((await geometry()).top, 18, 'scale 1 keyboard offset is still supported')
  await composerInViewport()
  await visualViewportFixture({scale: 1, height: 844, offsetTop: 0})
  assert.equal((await geometry()).compact, false, 'synthetic keyboard close clears compact layout')
  assert.equal((await geometry()).top, 0, 'synthetic keyboard close clears offset')
  await composerInViewport()
  // Initial boot while zoomed uses the CSS layout viewport, never zoom-only
  // visual dimensions. A later scale 1 event must initialize real geometry.
  const initialZoom = await context.newPage()
  try {
    await initialZoom.addInitScript(() => {
      for (const [key, value] of Object.entries({scale: 2, height: 422, offsetTop: 70})) Object.defineProperty(visualViewport, key, {configurable: true, value})
    })
    await initialZoom.goto(origin)
    await initialZoom.waitForFunction(() => document.querySelector('.mobile-context-close'))
    const initial = await initialZoom.locator('.app-shell').evaluate(shell => ({height: shell.getBoundingClientRect().height, top: shell.getBoundingClientRect().top, compact: shell.hasAttribute('data-mobile-compact'), token: shell.style.getPropertyValue('--mobile-viewport-height')}))
    assert.deepEqual(initial, {height: 844, top: 0, compact: false, token: ''}, 'initial synthetic zoom keeps CSS 100dvh shell')
    await initialZoom.evaluate(() => {
      for (const [key, value] of Object.entries({scale: 1, height: 360, offsetTop: 0})) Object.defineProperty(visualViewport, key, {configurable: true, value})
      visualViewport.dispatchEvent(new Event('resize'))
    })
    await initialZoom.waitForFunction(() => document.querySelector('.app-shell').getBoundingClientRect().height === 360)
    assert.ok(await initialZoom.locator('.app-shell').evaluate(shell => shell.hasAttribute('data-mobile-compact')), 'unzoom after initial load restores keyboard compaction')
  } finally { await initialZoom.close() }
  // Restore the focused composer keyboard fixture for the existing touch send.
  await prompt.focus()
  await visualViewportFixture({scale: 1, height: 260, offsetTop: 0})
  await composerInViewport()
  console.log('PASS synthetic zoom during keyboard, scale-1 recovery, close and initially zoomed boot')
  await touchTarget(send)
  await send.tap()
  await page.waitForFunction(() => document.querySelector('#conversation-run-state').dataset.state === 'done')
  assert.ok((await page.locator('#messages').innerText()).includes('移动端本地夹具验证'))
  assert.deepEqual(errors, [], 'Chromium page errors')
  console.log('PASS nested dialog, desktop/landscape resize, simulated keyboard viewport and touch send')
} finally {
  try {await browser?.close()} finally {
    if (fixture.exitCode === null && fixture.signalCode === null) {
      const exited = once(fixture, 'exit')
      fixture.kill('SIGTERM')
      await exited
    }
  }
}

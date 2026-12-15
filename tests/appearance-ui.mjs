// Isolated Chromium component test. The mock RPC retains settings independently of the UI cache.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const require = createRequire(import.meta.url)
const {chromium} = require(process.env.AGKER_PLAYWRIGHT_MODULE || 'playwright')
const dist = path.resolve(process.env.AGKER_TEST_PUBLIC || fileURLToPath(new URL('../dist/', import.meta.url)))
const [moduleSource, styleSource] = await Promise.all([
  readFile(path.join(dist, 'lib/appearance.js')), readFile(path.join(dist, 'style.css')),
])
const defaults = {palette: 'terracotta', mode: 'system', density: 'comfortable', fontScale: 1, contrast: 'standard', motion: 'system', messageWidth: 'comfortable', rounding: 'subtle'}
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
<style>@keyframes fixture-motion { from { opacity: .5 } } .motion-sample { animation: fixture-motion 1s; transition: opacity 1s; scroll-behavior: smooth; }</style></head>
<body><main id="view-settings" class="view"></main><div class="message-feed"><div class="msg" data-role="user">对话内容</div></div><div class="composer">输入区</div><div class="motion-sample"></div>
<script type="module">
import {createAppearance} from '/appearance.js';
const defaults = ${JSON.stringify(defaults)};
const pending = [];
const mock = window.mock = {
  calls: [], notices: [], deferred: false,
  state: () => JSON.parse(sessionStorage.getItem('fixture-server') || JSON.stringify(defaults)),
  seed: settings => sessionStorage.setItem('fixture-server', JSON.stringify(settings)),
  finish: (index = 0, error) => pending.splice(index, 1)[0](error),
};
const rpc = (method, params) => {
  mock.calls.push({method, params});
  const snapshot = mock.state();
  return new Promise((resolve, reject) => {
    const finish = error => {
      if (error) { reject(new Error(error)); return; }
      if (method === 'settings.get') { resolve({settings: snapshot}); return; }
      if (method !== 'settings.set') { reject(new Error('Unexpected method ' + method)); return; }
      const next = {...mock.state(), ...params.settings};
      mock.seed(next);
      resolve({settings: next});
    };
    if (mock.deferred) pending.push(finish);
    else finish();
  });
};
window.appearance = createAppearance(document.querySelector('#view-settings'), rpc, message => mock.notices.push(message));
</script></body></html>`
const assets = new Map([
  ['/', ['text/html;charset=utf-8', html]],
  ['/appearance.js', ['text/javascript', moduleSource]],
  ['/style.css', ['text/css', styleSource]],
])
const server = createServer((request, response) => {
  const asset = assets.get(request.url)
  if (!asset) { response.writeHead(404).end(); return }
  const [type, content] = asset
  response.writeHead(200, {'Content-Type': type}).end(content)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
let browser
try {
  const executablePath = process.env.AGKER_TEST_BROWSER_EXECUTABLE
  browser = await chromium.launch({headless: true, ...(executablePath && {executablePath})})
  const page = await browser.newPage({viewport: {width: 1500, height: 900}, colorScheme: 'light', reducedMotion: 'no-preference'})
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const feedback = page.locator('#settings-feedback')
  const waitStatus = (text) => page.waitForFunction(text => document.querySelector('#settings-feedback').textContent.startsWith(text), text, {timeout: 5000})
  const waitCalls = (length) => page.waitForFunction(length => window.mock.calls.length === length, length, {timeout: 5000})
  const lastPatch = () => page.evaluate(() => window.mock.calls.at(-1).params.settings)
  const select = (field, value) => page.locator(`#setting-${field}`).selectOption(String(value))
  async function assertControls(settings) {
    for (const [key, value] of Object.entries(settings)) assert.equal(await page.locator(`#setting-${key}`).inputValue(), String(value), key)
  }
  const load = () => page.evaluate(() => window.appearance.load())
  const save = async (field, value) => {
    await select(field, value)
    await waitStatus('已保存到此设备')
    assert.deepEqual(await lastPatch(), {[field]: value})
  }

  await page.addInitScript(() => {
    if (sessionStorage.getItem('malformed-cache-tested')) return
    sessionStorage.setItem('malformed-cache-tested', 'true')
    localStorage.setItem('agker.appearance', JSON.stringify({palette: 'paper; color:red', mode: 'light', density: '__proto__', fontScale: '1.2', contrast: 'extreme', motion: true, messageWidth: [], rounding: 'pill', '--text': 'red'}))
  })
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  await page.waitForFunction(() => Boolean(window.appearance))
  await assertControls({...defaults, mode: 'light'})
  assert.deepEqual(await page.locator('html').evaluate(html => ({...html.dataset})), {palette: 'terracotta', mode: 'light', density: 'comfortable', contrast: 'standard', motion: 'system', messageWidth: 'comfortable', rounding: 'subtle'})
  assert.equal(await page.locator('html').getAttribute('style'), '--font-scale: 1;')
  await load()
  await waitStatus('外观设置已与服务同步')
  await assertControls(defaults)
  await page.evaluate(() => window.mock.seed({palette: 'terracotta', mode: 'system', density: 'comfortable', fontScale: .85}))
  await load()
  await assertControls({...defaults, fontScale: .85})
  await save('fontScale', 1)
  assert.equal(await page.locator('#setting-fontScale [data-custom]').count(), 0)

  const previews = page.locator('.palette-preview')
  const palettes = ['terracotta', 'indigo', 'nord', 'paper', 'catppuccin']
  assert.equal(await previews.count(), palettes.length)
  assert.deepEqual(await page.locator('#setting-palette option').evaluateAll(items => items.map(item => item.value)), palettes)
  const contrastSamples = () => page.evaluate(() => {
    const sample = document.createElement('i')
    document.body.append(sample)
    const color = token => {
      sample.style.color = `var(${token})`
      return getComputedStyle(sample).color.match(/[\d.]+/g).map(Number)
    }
    const luminance = rgb => rgb.slice(0, 3).map(x => x / 255).reduce((sum, x, i) => sum + (x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4) * [.2126, .7152, .0722][i], 0)
    const ratio = (first, second) => {
      const a = luminance(color(first)), b = luminance(color(second))
      return (Math.max(a, b) + .05) / (Math.min(a, b) + .05)
    }
    const result = {
      text: ratio('--text-muted', '--canvas-bg'), action: ratio('--accent-text', '--accent'),
      control: ratio('--border-2', '--surface'), focus: ratio('--focus', '--canvas-bg'), accent: color('--accent').join(','),
    }
    sample.remove()
    return result
  })
  for (const mode of ['light', 'dark']) {
    await save('mode', mode)
    const accents = new Set()
    for (const [index, palette] of palettes.entries()) {
      await previews.nth(index).click()
      await waitStatus('已保存到此设备')
      assert.deepEqual(await lastPatch(), {palette})
      assert.equal(await previews.nth(index).getAttribute('aria-pressed'), 'true')
      assert.equal(await page.locator('#setting-palette').inputValue(), palette)
      const standard = await contrastSamples()
      accents.add(standard.accent)
      assert.ok(standard.text >= 4.5 && standard.action >= 4.5, `${palette}/${mode} standard contrast`)
      await save('contrast', 'high')
      const high = await contrastSamples()
      assert.ok(high.text >= 7 && high.text > standard.text && high.control >= 3 && high.focus >= 3, `${palette}/${mode} high contrast`)
      assert.equal(high.accent, standard.accent, 'high contrast keeps the selected palette accent')
      await save('contrast', 'standard')
    }
    assert.equal(accents.size, palettes.length, `${mode} palettes have distinct computed accents`)
  }

  const chatStyle = () => page.evaluate(() => ({
    padding: parseFloat(getComputedStyle(document.querySelector('.message-feed')).paddingLeft),
    width: document.querySelector('.composer').getBoundingClientRect().width,
    radius: getComputedStyle(document.querySelector('.msg')).borderTopLeftRadius,
    animation: getComputedStyle(document.querySelector('.motion-sample')).animationName,
    transition: getComputedStyle(document.querySelector('.motion-sample')).transitionDuration,
    scroll: getComputedStyle(document.querySelector('.motion-sample')).scrollBehavior,
  }))
  const comfortable = await chatStyle()
  await save('motion', 'reduced')
  await save('messageWidth', 'wide')
  await save('rounding', 'rounded')
  const wide = await chatStyle()
  assert.ok(wide.padding < comfortable.padding && wide.width > comfortable.width)
  assert.equal(wide.radius, '18px')
  assert.deepEqual([wide.animation, wide.transition, wide.scroll], ['none', '0s', 'auto'])
  await save('motion', 'system')
  assert.equal((await chatStyle()).animation, 'fixture-motion')
  await page.emulateMedia({reducedMotion: 'reduce'})
  assert.equal((await chatStyle()).animation, 'none')
  await page.emulateMedia({reducedMotion: 'no-preference'})

  await page.evaluate(() => { window.mock.deferred = true; void window.appearance.load() })
  const before = await page.evaluate(() => window.mock.calls.length)
  await waitStatus('正在读取设置')
  await select('palette', 'nord')
  await select('messageWidth', 'comfortable')
  await waitCalls(before + 1)
  assert.equal(await feedback.getAttribute('data-state'), 'pending')
  await page.evaluate(() => window.mock.finish(1))
  await waitCalls(before + 2)
  assert.equal(await page.locator('#setting-messageWidth').inputValue(), 'comfortable', 'older save cannot replace the later preview')
  assert.equal(await feedback.getAttribute('data-state'), 'pending')
  await page.evaluate(() => window.mock.finish(1))
  await waitStatus('已保存到此设备')
  await page.evaluate(() => window.mock.finish())
  assert.equal(await page.locator('#setting-palette').inputValue(), 'nord', 'stale read cannot overwrite new server saves')
  assert.equal(await page.locator('#setting-messageWidth').inputValue(), 'comfortable')

  const prior = await page.evaluate(() => window.mock.state())
  await select('rounding', 'subtle')
  await waitCalls(before + 3)
  await page.evaluate(() => window.mock.finish(0, '<b>fixture error</b>'))
  await waitStatus('保存失败')
  assert.equal(await feedback.locator('b').count(), 0)
  await assertControls({...prior, rounding: 'subtle'})
  const retry = page.locator('#settings-retry')
  assert.equal(await retry.isVisible(), true)
  assert.equal(await retry.textContent(), '重试保存')
  await retry.click()
  await waitCalls(before + 4)
  await page.evaluate(() => window.mock.finish())
  await waitStatus('已保存到此设备')
  assert.equal((await lastPatch()).rounding, 'subtle')
  assert.equal((await lastPatch()).palette, 'nord', 'retry includes every draft field')
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('agker.appearance'))), await page.evaluate(() => window.mock.state()), 'successful save synchronizes offline cache')
  assert.equal(await retry.isVisible(), false)
  assert.equal(await page.evaluate(() => document.activeElement.id), 'settings-feedback')
  assert.equal((await page.evaluate(() => window.mock.state())).rounding, 'subtle')

  // A new field change after failure must submit both the failed draft and the new field.
  const failedModeCalls = await page.evaluate(() => window.mock.calls.length)
  await select('palette', 'paper')
  await waitCalls(failedModeCalls + 1)
  await page.evaluate(() => window.mock.finish(0, 'fixture write failed'))
  await waitStatus('保存失败')
  await select('mode', 'light')
  await waitCalls(failedModeCalls + 2)
  assert.deepEqual(await lastPatch(), {mode: 'light', palette: 'paper'}, 'later save carries earlier failed draft fields')
  await page.evaluate(() => window.mock.finish())
  await waitStatus('已保存到此设备')
  assert.equal(await page.locator('#setting-palette').inputValue(), 'paper')
  assert.equal((await page.evaluate(() => window.mock.state())).palette, 'paper')
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('agker.appearance'))), await page.evaluate(() => window.mock.state()))

  await page.evaluate(() => { window.mock.deferred = false })
  await page.getByRole('button', {name: '专注', exact: true}).click()
  await waitStatus('已保存到此设备')
  const focus = {...defaults, palette: 'indigo', density: 'compact', contrast: 'high', motion: 'reduced'}
  assert.deepEqual(await lastPatch(), focus)
  await assertControls(focus)
  await save('messageWidth', 'wide')
  await save('rounding', 'rounded')
  const persisted = {...focus, messageWidth: 'wide', rounding: 'rounded'}
  await page.evaluate(() => localStorage.removeItem('agker.appearance'))
  await page.reload()
  await page.waitForFunction(() => Boolean(window.appearance))
  await assertControls(defaults)
  await load()
  await assertControls(persisted)

  await page.setViewportSize({width: 360, height: 800})
  assert.equal(await page.locator('.palette-previews').evaluate(grid => grid.scrollWidth <= grid.clientWidth), true)
  const reset = page.getByRole('button', {name: '恢复默认'})
  await reset.focus()
  await reset.press('Enter')
  await waitStatus('已保存到此设备')
  assert.deepEqual(await lastPatch(), defaults)
  assert.deepEqual(await page.evaluate(() => window.mock.state()), defaults)
  await assertControls(defaults)
  assert.deepEqual(errors, [])
  console.log('PASS appearance UI: palette/mode contrast, sizing, motion, cache validation, ordered saves, rollback/retry, server reload and reset')
} finally {
  try { await browser?.close() }
  finally { await new Promise(resolve => server.close(resolve)) }
}

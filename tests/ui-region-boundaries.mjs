// Real rendered Agker UI against the memory-only loopback fixture. No NAS/model calls.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createRequire} from 'node:module'
import {mkdir, readFile, writeFile} from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const require = createRequire(import.meta.url)
const modulePath = process.env.AGKER_PLAYWRIGHT_MODULE || 'playwright'
const {chromium} = require(modulePath)
const {PNG} = require(path.join(path.dirname(require.resolve(modulePath)), '../playwright-core/lib/utilsBundle.js'))
const executablePath = process.env.AGKER_TEST_BROWSER_EXECUTABLE || undefined
const root = fileURLToPath(new URL('../', import.meta.url))
const artifacts = process.env.AGKER_TEST_ARTIFACT_DIR || path.join(root, '.tmp/ui-region-boundaries')
await mkdir(artifacts, {recursive: true})
const css = await readFile(path.join(process.env.AGKER_TEST_PUBLIC || path.join(root, 'dist'), 'style.css'), 'utf8')
// Color functions unsupported by embedded WebViews must not be required to render.
assert.ok(!/light-dark\(/.test(css.replace(/\/\*[\s\S]*?\*\//g, '')))
const listener = net.createServer()
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
const port = listener.address().port
await new Promise(resolve => listener.close(resolve))
const fixture = spawn(process.execPath, [path.join(root, 'tests/frontend-mock-server.mjs')], {
  env: {...process.env, AGKER_TEST_PORT: String(port)}, stdio: ['ignore', 'pipe', 'inherit'],
})
const palettes = ['terracotta', 'indigo', 'nord', 'paper', 'catppuccin']
const results = []
let browser, checks = 0
const ok = (value, message) => { assert.ok(value, message); checks++ }
function luminance(rgb) {
  return rgb.slice(0, 3).map(x => x / 255).map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4).reduce((sum, x, i) => sum + x * [.2126, .7152, .0722][i], 0)
}
function contrast(a, b) {
  const x = luminance(a), y = luminance(b)
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05)
}
const rgb = value => value.match(/[\d.]+/g).map(Number)
async function save(page, field, value) {
  await page.locator(`#setting-${field}`).selectOption(String(value))
  await page.waitForFunction(() => document.querySelector('#settings-feedback')?.textContent === '已保存到此设备')
}
async function styles(page) {
  return page.evaluate(() => {
    const result = {}
    for (const selector of ['.work-rail', '.context-pane', '.main-pane', '.topbar', '.page-heading', '.settings-body', '.setting-row', '.agent-table-wrap', '.agent-table-head', '.agent-row', '.composer', '.palette-sample-rail']) {
      const element = document.querySelector(selector === '.setting-row' ? '.setting-row:has(#setting-mode)' : selector)
      if (!element) continue
      const c = getComputedStyle(element), box = element.getBoundingClientRect()
      result[selector] = {bg: c.backgroundColor, color: c.color, border: c.borderRightColor,
        borderWidth: parseFloat(c.borderRightWidth), bottomColor: c.borderBottomColor, bottomWidth: parseFloat(c.borderBottomWidth),
        x: box.x, y: box.y, width: box.width, height: box.height}
      let painted = document.elementFromPoint(box.right + 2, innerHeight - 8)
      while (painted) {
        const bg = getComputedStyle(painted).backgroundColor
        if (bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') { result[selector].afterBg = bg; break }
        painted = painted.parentElement
      }
    }
    result.overflow = document.documentElement.scrollWidth > innerWidth || [...document.querySelectorAll('.work-rail,.main-pane,.view:not([hidden])')].some(e => e.scrollWidth > e.clientWidth + 1)
    return result
  })
}
async function screenshot(page, name) {
  return PNG.sync.read(await page.screenshot({path: path.join(artifacts, `${name}.png`)}))
}
function pixel(image, x, y) {
  const i = (Math.floor(y) * image.width + Math.floor(x)) * 4
  return [...image.data.subarray(i, i + 3)]
}
// Sample unobstructed footer pixels either side of each vertical line; unlike a
// computed-style-only test, this detects occlusion and real paint regressions.
function checkBoundaryPixels(image, region, nextRegion, label) {
  const x = Math.round(region.x + region.width) - 1, y = image.height - 8
  assert.deepEqual(pixel(image, x - 2, y), rgb(region.bg).slice(0, 3), `${label}: left surface paints`)
  assert.deepEqual(pixel(image, x, y), rgb(region.border).slice(0, 3), `${label}: 1px divider paints`)
  assert.deepEqual(pixel(image, x + 2, y), rgb(region.afterBg || nextRegion.bg).slice(0, 3), `${label}: right surface paints`)
  checks += 3
}
try {
  await new Promise((resolve, reject) => {
    fixture.once('error', reject)
    fixture.stdout.once('data', resolve)
    fixture.once('exit', code => reject(Error(`mock startup failed: ${code}`)))
  })
  browser = await chromium.launch({headless: true, executablePath})
  const page = await browser.newPage({viewport: {width: 1100, height: 650}, colorScheme: 'light', reducedMotion: 'reduce'})
  page.setDefaultTimeout(12000)
  const errors = [], externalRequests = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    if (new URL(route.request().url()).hostname !== '127.0.0.1') { externalRequests.push(route.request().url()); return route.abort() }
    return route.continue()
  })
  await page.goto(`http://127.0.0.1:${port}/`)
  await page.getByRole('button', {name: 'Rust 接口检查', exact: true}).waitFor()
  // Use actual settings controls, not fixture HTML or manually injected root attributes.
  await page.locator('#tab-settings').click()
  await page.locator('[data-settings-nav="appearance"]').click()
    await page.locator('#settings-appearance').scrollIntoViewIfNeeded()
  await page.waitForFunction(() => document.querySelector('#settings-feedback')?.textContent === '外观设置已与服务同步')
  for (const width of [1100, 1440, 390]) {
    await page.setViewportSize({width, height: width === 1100 ? 650 : width === 1440 ? 900 : 844})
    for (const mode of ['light', 'dark']) for (const palette of palettes) for (const high of [false, true]) {
      await save(page, 'mode', mode)
      await save(page, 'palette', palette)
      await save(page, 'contrast', high ? 'high' : 'standard')
      const sample = await styles(page), label = `${width}-${palette}-${mode}-${high ? 'high' : 'standard'}`
      const rail = sample['.work-rail'], context = sample['.context-pane'], main = sample['.main-pane']
      ok(!sample.overflow, `${label}: no horizontal overflow`)
      ok(rail.borderWidth === 1 && rail.border !== rail.bg, `${label}: primary navigation boundary`)
      ok(rail.bg !== context.bg && context.bg !== main.bg && rail.bg !== main.bg, `${label}: three semantic surfaces`)
      ok(contrast(rgb(rail.color), rgb(rail.bg)) >= (high ? 7 : 4.5), `${label}: rail text contrast`)
      ok(contrast(rgb(context.color), rgb(context.bg)) >= (high ? 7 : 4.5), `${label}: context text contrast`)
      ok(sample['.settings-body'].bg !== main.bg && sample['.settings-body'].borderWidth === 1, `${label}: form surface boundary`)
      ok(sample['.setting-row'].bottomWidth === 1, `${label}: settings row divider`)
      if (high) for (const region of [rail, context, main]) ok(contrast(rgb(rail.border), rgb(region.bg)) >= 3, `${label}: high contrast region line`)
      const image = await screenshot(page, label)
      if (width > 820) {
        ok(context.borderWidth === 1, `${label}: context navigation boundary`)
        checkBoundaryPixels(image, rail, context, label + ' rail')
        checkBoundaryPixels(image, context, main, label + ' context')
      } else {
        ok(context.width === 0, `${label}: mobile context remains closed`)
        checkBoundaryPixels(image, rail, main, label + ' mobile rail')
      }
      results.push({label, sample})
    }
  }
  await page.setViewportSize({width: 1100, height: 650})
  await save(page, 'contrast', 'standard')
  // An explicit setting must beat the OS, and system mode must track both OS modes.
  for (const palette of palettes) {
    await save(page, 'palette', palette)
    const samples = {}
    for (const os of ['light', 'dark']) {
      await page.emulateMedia({colorScheme: os})
      for (const mode of ['light', 'dark', 'system']) {
        await save(page, 'mode', mode)
        const bg = (await styles(page))['.work-rail'].bg
        samples[`${os}/${mode}`] = bg
      }
    }
    ok(samples['light/light'] === samples['dark/light'], `${palette}: explicit light beats dark OS`)
    ok(samples['light/dark'] === samples['dark/dark'], `${palette}: explicit dark beats light OS`)
    ok(samples['light/system'] === samples['light/light'] && samples['dark/system'] === samples['dark/dark'], `${palette}: system follows OS both ways`)
  }
  // Real Agent inventory and provider form, all palettes/modes; no installation RPCs.
  for (const mode of ['light', 'dark']) for (const palette of palettes) {
    await page.locator('#tab-settings').click()
    await page.locator('[data-settings-nav="appearance"]').click()
    await page.locator('#settings-appearance').scrollIntoViewIfNeeded()
    await save(page, 'mode', mode); await save(page, 'palette', palette)
    await page.locator('#tab-agents').click(); await page.locator('.agent-row').first().waitFor()
    const s = await styles(page), row = s['.agent-row'], table = s['.agent-table-wrap'], heading = s['.agent-table-head']
    ok(table.bg !== s['.main-pane'].bg && table.borderWidth === 1, `${palette}/${mode}: Agent table framed surface`)
    ok(row.bottomWidth === 1 && row.bottomColor !== table.bg && heading.bg !== table.bg, `${palette}/${mode}: Agent rows and heading separated`)
    await screenshot(page, `agents-${palette}-${mode}`)
    await page.locator('#tab-models').click()
    await page.locator('#model-manager[aria-busy="false"]').waitFor()
    await page.getByRole('button', {name: '新增服务商', exact: true}).click()
    const form = page.locator('.mm-form')
    await form.waitFor()
    ok(await form.evaluate(e => {const c=getComputedStyle(e);return parseFloat(c.borderTopWidth)===1 && c.backgroundColor!=='rgba(0, 0, 0, 0)'}), `${palette}/${mode}: provider edit surface`)
    await screenshot(page, `form-${palette}-${mode}`)
    // The original report concerns the chat workbench, so capture its actual
    // context/search/list/composer as well as the settings matrix above.
    await page.locator('#tab-chats').click()
    await page.getByRole('button', {name: 'Rust 接口检查', exact: true}).click()
    await page.locator('.markdown-body pre').waitFor()
    await page.locator('#conversation-grouping').selectOption('task')
    await page.locator('.conversation-group[data-task-id]').first().waitFor()
    ok(await page.locator('.conversation-group[data-task-id] .list-group-heading button[data-action="open-task"]').count() > 0, 'default task groups have real task navigation')
    ok(!await page.getByText(/任务关联读取失败/).isVisible(), 'default task grouping has no fixture/API error')
    for (const width of [1100, 1440, 390]) {
      await page.setViewportSize({width, height: width === 1100 ? 650 : width === 1440 ? 900 : 844})
      const chat = await styles(page)
      ok(!chat.overflow && chat['.composer'].bg !== chat['.main-pane'].bg, `${palette}/${mode}/${width}: chat editing surface`)
      const image = await screenshot(page, `chat-${palette}-${mode}-${width}`)
      checkBoundaryPixels(image, chat['.work-rail'], width > 820 ? chat['.context-pane'] : chat['.main-pane'], 'chat rail')
      if (width > 820) checkBoundaryPixels(image, chat['.context-pane'], chat['.main-pane'], 'chat context')
    }
    await page.setViewportSize({width: 1100, height: 650})
    await page.locator('#tab-settings').click()
    await page.locator('[data-settings-nav="appearance"]').click()
    await page.locator('#settings-appearance').scrollIntoViewIfNeeded()
  }
  // Content-sized grid rows must not overlap at the reported short desktop
  // viewport or when font scaling makes task cards taller than a track.
  await page.locator('#tab-settings').click()
  await page.locator('[data-settings-nav="appearance"]').click()
    await page.locator('#settings-appearance').scrollIntoViewIfNeeded()
  await save(page, 'mode', 'light'); await save(page, 'palette', 'terracotta')
  for (const fontScale of [1, 1.3]) {
    await save(page, 'fontScale', fontScale)
    await page.locator('#tab-tasks').click()
    await page.locator('#board .card').first().waitFor()
    for (const width of [1100, 1440, 390]) {
      await page.setViewportSize({width, height: width === 1440 ? 900 : width === 390 ? 844 : 650})
      const overlap = await page.locator('#board').evaluate(board => {
        const columns = [...board.querySelectorAll(':scope > .col')].map(column => {
          const box = column.getBoundingClientRect()
          return {x: box.x, y: box.y, right: box.right, bottom: Math.max(box.bottom, ...[...column.children].map(e => e.getBoundingClientRect().bottom))}
        })
        return columns.some((a, i) => columns.slice(i + 1).some(b => a.y < b.y && a.x < b.right && b.x < a.right && a.bottom > b.y + 1))
      })
      ok(!overlap, `task board ${width}/${fontScale}: content never crosses into following grid row`)
      await screenshot(page, `tasks-${width}-font-${fontScale}`)
    }
    await page.locator('#tab-settings').click()
    await page.locator('[data-settings-nav="appearance"]').click()
    await page.locator('#settings-appearance').scrollIntoViewIfNeeded()
  }
  await save(page, 'fontScale', 1)
  // Forced colors may intentionally flatten all surfaces. Preserve real borders,
  // selected rows and keyboard focus rather than opting out of the user's palette.
  for (const width of [1100, 390]) for (const colorScheme of ['light', 'dark']) {
    await page.setViewportSize({width, height: width === 1100 ? 650 : 844})
    await page.emulateMedia({forcedColors: 'active', colorScheme})
    await page.locator('#tab-chats').click()
    const s = await styles(page), rail = s['.work-rail'], context = s['.context-pane'], main = s['.main-pane']
    ok(contrast(rgb(rail.border), rgb(rail.bg)) >= 3, `forced/${width}/${colorScheme}: system line survives`)
    const selected = page.locator('.work-rail .rail-item.is-active')
    ok(await selected.evaluate(e => getComputedStyle(e).outlineStyle !== 'none'), 'forced: active navigation survives shadow removal')
    await selected.focus()
    ok(await selected.evaluate(e => parseFloat(getComputedStyle(e).outlineWidth) >= 2), 'forced: keyboard focus visible')
    await page.locator('#title').click()
    const image = await screenshot(page, `forced-${width}-${colorScheme}`)
    checkBoundaryPixels(image, rail, width > 820 ? context : main, 'forced rail')
    if (width > 820) checkBoundaryPixels(image, context, main, 'forced context')
    if (width === 390) {
      await page.locator('#toggle-context').click()
      ok(await page.locator('.context-pane').isVisible(), 'forced mobile: drawer is visible')
      const drawer = await styles(page)
      ok(drawer['.context-pane'].border !== drawer['.context-pane'].bg, 'forced mobile: drawer boundary survives')
      await screenshot(page, `forced-mobile-drawer-${colorScheme}`)
      await page.keyboard.press('Escape')
    }
  }
  await page.emulateMedia({forcedColors: 'none', colorScheme: 'light'})
  await page.setViewportSize({width: 1440, height: 900})
  const separator = page.getByRole('separator', {name: '调整侧栏宽度', exact: true})
  const before = Number(await separator.getAttribute('aria-valuenow'))
  await separator.focus(); await page.keyboard.press('ArrowRight')
  ok(Number(await separator.getAttribute('aria-valuenow')) === before + 8, 'real CSS keeps keyboard resizing')
  await page.keyboard.press('Home')
  await page.setViewportSize({width: 390, height: 844})
  ok(!await separator.isVisible(), 'resize handle stays absent on mobile')
  ok(errors.length === 0, `no page errors: ${errors.join('; ')}`)
  ok(externalRequests.length === 0, 'all requests remain loopback')
  await writeFile(path.join(artifacts, 'computed-regions.json'), JSON.stringify({checks, results}, null, 2))
  console.log(`PASS UI region boundaries: ${checks} checks; 60 palette/mode/contrast/viewport renders; system precedence, Agent inventory, provider forms, forced colors, resize. Artifacts: ${artifacts}`)
} finally {
  await browser?.close()
  fixture.kill('SIGTERM')
}

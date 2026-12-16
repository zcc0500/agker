import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const results = resolve(root, 'test-results');
await mkdir(results, { recursive: true });
console.log(`[e2e] starting ${process.version}`);
const home = await mkdtemp(join(tmpdir(), 'agker-web-e2e-'));
const secret = `e2e-secret-${crypto.randomUUID()}`;
const password = `e2e-pass-${crypto.randomUUID()}`;
let logs = '';
let browser;
let app;
let provider;

let page;
const pageErrors = [];
const frames = [];
const redact = value => String(value).split(secret).join('[redacted]').split(password).join('[redacted]');

const fakeProvider = createServer((req, res) => {
  if (req.url !== '/v1/models' || req.headers.authorization !== `Bearer ${secret}`) {
    res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"unauthorized"}'); return;
  }
  res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"fake-model"}]}');
});
try {
await new Promise(resolveListen => fakeProvider.listen(0, '127.0.0.1', resolveListen));
const providerPort = fakeProvider.address().port;
const fakePackage = join(home, 'fake-agent-package');
await mkdir(fakePackage, { recursive: true });
const cli = `#!/usr/bin/env node\nif(process.argv.includes('--version')){console.log('9.9.9-fixture');process.exit(0);} const readline = require('node:readline');\nconst input = readline.createInterface({input:process.stdin});\nlet text=''; input.on('line', line => text += line); input.on('close', () => { process.stdout.write(JSON.stringify({type:'content_block_delta',text:'FAKE_STREAM_BEGIN'})+'\\n'); process.stdout.write(JSON.stringify({type:'tool_use',name:'fixture-tool',state:'running',detail:'fake CLI step'})+'\\n'); setTimeout(() => { process.stdout.write(JSON.stringify({type:'content_block_delta',text:'FAKE_STREAM_END'})+'\\n'); process.exit(0); }, 60000); });\n`;
await writeFile(join(fakePackage, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: '9.9.9', bin: { 'claude-fixture': 'cli.cjs' } }, null, 2));
await writeFile(join(fakePackage, 'cli.cjs'), cli);
await chmod(join(fakePackage, 'cli.cjs'), 0o755);
const npmCli = process.env.AGKER_TEST_NPM || [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')].find(existsSync);
assert.ok(npmCli, 'configured Node must have its npm-cli.js');
const npmPack = spawnSync(process.execPath, [npmCli, 'pack', '--pack-destination', home], { cwd: fakePackage, encoding: 'utf8', timeout: 30000 });
if (npmPack.status !== 0) throw new Error(`fake Agent 包准备失败: ${npmPack.stderr || npmPack.stdout}`);
console.log('[e2e] fake CLI packaged');
const tarball = join(home, npmPack.stdout.trim().split(/\r?\n/).at(-1));

const portProbe = createServer();
await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
const appPort = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
const node = process.execPath;
app = spawn(node, [join(root, 'build', 'server', 'agker-server.cjs')], {
  cwd: root,
  env: { ...process.env, AGKER_HOME: home, AGKER_HOST: '127.0.0.1', AGKER_PORT: String(appPort), AGKER_PUBLIC: join(root, 'web', 'dist'), AGKER_NODE: node, AGKER_NPM: npmCli, AGKER_SECRET_KEY: randomBytes(32).toString('hex'), AGKER_NPM_REGISTRY: `http://127.0.0.1:${providerPort}`, AGKER_LOG_LEVEL: 'debug' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
app.stdout.setEncoding('utf8'); app.stderr.setEncoding('utf8');
app.stdout.on('data', chunk => { logs = (logs + chunk).slice(-25000); }); app.stderr.on('data', chunk => { logs = (logs + chunk).slice(-25000); });
let url;
  url = `http://127.0.0.1:${appPort}`;
  const deadline = Date.now() + 90000;
  while (true) {
    if (app.exitCode !== null) throw new Error(`server exited ${app.exitCode}: ${logs}`);
    try { if ((await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) })).ok) break; } catch { /* process not listening yet; deadline remains enforced */ }
    if (Date.now() > deadline) throw new Error('server health startup timed out');
    await new Promise(r => setTimeout(r, 100));
  }
  console.log('[e2e] server healthy');
  const { chromium: chromiumLib } = await import('playwright');
  browser = await chromiumLib.launch({ headless: true, ...(process.env['AGKER_TEST_BROWSER_EXECUTABLE'] ? { executablePath: process.env['AGKER_TEST_BROWSER_EXECUTABLE'] } : {}) });
  page = await browser.newPage({ viewport: { width: 1440, height: 950 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(90000);
  await page.route('**/*', route => { const u = new URL(route.request().url()); return ['127.0.0.1', '[::1]'].includes(u.hostname) ? route.continue() : route.abort('blockedbyclient'); });
  page.on('websocket', socket => socket.on('framereceived', event => frames.push(String(event.payload))));
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') pageErrors.push(message.text()); });
  await page.goto(url, { waitUntil: 'networkidle', timeout: 90000 });
  await page.getByRole('heading', { name: '把 Agker 配好，开始工作' }).waitFor({ state: 'visible', timeout: 90000 });
  await page.getByLabel('访问口令').fill(password);
  await page.getByLabel('再次输入口令').fill(password);
  await page.getByRole('button', { name: '保存并继续' }).click();
  await page.getByRole('button', { name: '检测已安装 Agent' }).waitFor();
  await page.getByRole('button', { name: '检测已安装 Agent' }).click();
  await page.getByText(/已完成 CLI 检测/).waitFor();
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await page.getByRole('button', { name: '前往模型服务商设置' }).click();
  console.log('[e2e] onboarding authenticated');
  await page.getByRole('heading', { name: '模型服务商', exact: true }).waitFor();
  await page.getByLabel('名称').fill('本地 E2E provider');
  await page.getByLabel('Base URL').fill(`http://127.0.0.1:${providerPort}/v1`);
  await page.getByLabel('API 密钥（只写）').fill(secret);
  await page.getByRole('button', { name: '保存服务商' }).click();
  await page.getByText('已保存；密钥不会回读。').waitFor({ timeout: 90000 });
  await page.locator('.card').filter({ hasText: '本地 E2E provider' }).getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByLabel('服务商名称', { exact: true }).fill('未保存草稿');
  await page.getByRole('button', { name: '取消并回读', exact: true }).click();
  assert.equal((await rpc(page, 'providers.list', {}))[0].name, '本地 E2E provider');
  await page.getByRole('button', { name: '拉取模型' }).click();
  await page.getByText(/任务成功：模型目录已回读/).waitFor();
  assert.equal(await page.getByLabel('API 密钥（只写）').inputValue(), '');
  assert.equal(frames.some(frame => frame.includes(secret) || frame.includes(password)), false, 'secrets absent from WS');
  await assertNoSecrets(page);
  await page.waitForFunction(() => document.body.innerText.includes('fake-model'), null, { timeout: 90000 });
  provider = await page.evaluate(async () => {
    const response = await fetch('/api/rpc', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: crypto.randomUUID(), protocol: 2, method: 'providers.list', params: {} }) });
    const body = await response.json(); return body.result.find(item => item.name === '本地 E2E provider');
  });
  assert.ok(provider?.id, 'provider saved in real server');

  await page.getByRole('button', { name: '模板库' }).click();
  await page.getByLabel('模板名称').fill('E2E 多绑定模板');
  await page.getByLabel('系统提示词', { exact: true }).fill('仅输出测试夹具内容。');
  await page.getByRole('button', { name: '创建模板' }).click();
  await page.getByText('模板已创建。').waitFor({ timeout: 90000 });
  const template = await page.evaluate(async () => { const r = await fetch('/api/rpc', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: crypto.randomUUID(), protocol: 2, method: 'templates.list', params: {} }) }); return (await r.json()).result.find(item => item.name === 'E2E 多绑定模板'); });
  assert.ok(template?.id, 'template saved in real server');
  for (const agent of ['claude', 'codex']) { await page.getByLabel('E2E 多绑定模板 绑定 Agent').selectOption(agent); await page.locator('.card').filter({ hasText: 'E2E 多绑定模板' }).getByText(new RegExp(agent)).waitFor(); }

  const install = await rpc(page, 'agents.install', { agent: 'claude', source: tarball });
  assert.equal(install.state, 'queued');
  await pollJob(page, install.jobId);
  await page.getByRole('button', { name: '模型路由', exact: true }).click();
  await page.getByLabel('claude 服务商').selectOption(provider.id);
  await page.getByLabel('claude 模型 ID').fill('fake-model');
  await page.locator('.route-row').filter({ hasText: 'Claude Code' }).getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('claude 路由已保存并回读。').waitFor();
  await rpc(page, 'templates.bind', { agent: 'claude', templateId: template.id, isDefault: true });

  // These independent checks run before the CLI path, so a platform failure cannot hide them.
  console.log('[e2e] provider template agent and route saved');
  await page.getByRole('button', { name: '外观', exact: true }).click();
  await page.getByLabel('主题', { exact: true }).selectOption('light');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('已保存并回读。', { exact: true }).waitFor();
  await assertAppearanceState(page, 'light', 'after first save');
  for (const [index, unsavedTheme] of ['dark', 'system'].entries()) {
    if (index > 0) {
      await page.getByLabel('主题', { exact: true }).selectOption('light');
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await page.getByText('已保存并回读。', { exact: true }).waitFor();
      await assertAppearanceState(page, 'light', `after save ${index + 1}`);
    }
    await page.getByLabel('主题', { exact: true }).selectOption(unsavedTheme);
    const draftBeforeCancel = await page.getByLabel('主题', { exact: true }).inputValue();
    await page.getByRole('button', { name: '取消并回读', exact: true }).click();
    await page.getByText('已取消并从服务端回读。', { exact: true }).waitFor();
    assert.equal(draftBeforeCancel, unsavedTheme, `cancel ${index + 1}: draft was actually changed before cancelling`);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light', `cancel ${index + 1}: unsaved theme was not applied/leaked`);
    assert.equal(await page.getByLabel('主题', { exact: true }).inputValue(), 'light', `cancel ${index + 1}: control returned to server value`);
    await assertAppearanceState(page, 'light', `after cancel ${index + 1}`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  for (const name of ['任务', '团队', '工作区']) {
    await page.getByRole('button', { name, exact: true }).last().click();
    await page.getByText('后端接口尚未实现', { exact: false }).waitFor();
    assert.equal(await page.locator('body').evaluate(el => el.scrollWidth <= window.innerWidth), true, name + ' mobile width');
  }
  await page.screenshot({ path: join(results, 'agker-e2e-mobile.png'), fullPage: true });
  await page.getByRole('button', { name: '会话', exact: true }).last().click();
  await page.getByLabel('新会话 Agent').waitFor();
  assert.equal(await page.locator('body').evaluate(el => el.scrollWidth <= window.innerWidth), true, 'mobile chat width');
  await page.setViewportSize({ width: 1440, height: 950 });
  // A second fresh browser context must really authenticate; cookies are not synthesized.
  const loginContext = await browser.newContext();
  const loginPage = await loginContext.newPage(); loginPage.setDefaultTimeout(90000);
  await loginPage.goto(url);
  await loginPage.getByRole('heading', { name: '输入访问口令', exact: true }).waitFor();
  await loginPage.getByLabel('访问口令', { exact: true }).fill(password);
  await loginPage.getByRole('button', { name: '登录', exact: true }).click();
  await loginPage.getByRole('button', { name: '会话', exact: true }).first().waitFor();
  await assertNoSecrets(loginPage); await loginContext.close();
  console.log('[e2e] PASS first-run, real login, provider catalog/secret clearing, template multi-bind, local npm install, route, settings save/cancel/readback, mobile placeholders/chat');
  await page.screenshot({ path: join(results, 'agker-e2e-desktop-settings.png'), fullPage: true });
  await page.getByRole('button', { name: '新建会话' }).first().click();
  await page.getByRole('heading', { name: '新会话' }).waitFor({ timeout: 90000 });
  await page.getByLabel('消息内容').fill('请输出可验证的假流内容');
  await page.getByRole('button', { name: '发送' }).click();
  await page.waitForFunction(() => document.body.innerText.includes('FAKE_STREAM_BEGIN') || document.querySelector('.badge')?.textContent === '失败', null, { timeout: 90000 });
  assert.notEqual(await page.locator('.badge').textContent(), '失败', 'real CLI run failed: ' + await page.getByRole('log').innerText());
  await page.getByText('FAKE_STREAM_BEGIN').waitFor({ timeout: 90000 });
  await page.getByText(/工具 · fixture-tool/).waitFor({ timeout: 90000 });
  await page.getByRole('button', { name: '停止' }).click();
  await page.waitForFunction(() => document.querySelector('.badge')?.textContent === '已停止', null, { timeout: 90000 });
  assert.ok(frames.some(frame => frame.includes('stopRequested')), 'WS recorded stopRequested before stopped');
  assert.ok(frames.some(frame => frame.includes('stopped')), 'WS recorded terminal stopped');
  await page.getByText('已停止', { exact: true }).waitFor({ timeout: 90000 });
  await page.screenshot({ path: join(results, 'agker-e2e-desktop.png'), fullPage: true });

  const snapshotBeforeRefresh = await page.evaluate(async () => { const id = new URL(location.href).searchParams.get('unused'); void id; const log = document.querySelector('[role="log"]'); return log?.innerText || ''; });
  assert.match(snapshotBeforeRefresh, /FAKE_STREAM_BEGIN/);
  assert.doesNotMatch(await page.content(), new RegExp(secret));
  await page.reload({ waitUntil: 'networkidle', timeout: 90000 });
  await page.getByRole('button', { name: '会话' }).first().waitFor();
  await page.getByRole('button', { name: '会话' }).first().click();
  await page.getByText('新会话', { exact: true }).first().click();
  await page.getByText('FAKE_STREAM_BEGIN').waitFor({ timeout: 90000 });
  assert.doesNotMatch(await page.content(), new RegExp(secret));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '任务' }).last().click();
  await page.getByText('后端接口尚未实现', { exact: false }).waitFor({ timeout: 90000 });
  assert.equal(await page.locator('body').evaluate(el => el.scrollWidth <= window.innerWidth), true, 'mobile layout has no horizontal overflow');
  await page.screenshot({ path: join(results, 'agker-e2e-mobile.png'), fullPage: true });
  await page.getByRole('button', { name: '设置' }).last().click();
  await page.getByRole('button', { name: '外观' }).click();
  await page.getByLabel('主题').selectOption('dark');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light', 'draft selection must not apply before save');
  const cancelResponse = page.waitForResponse(async response => response.url().endsWith('/api/rpc') && response.request().postDataJSON()?.method === 'settings.get');
  await page.getByRole('button', { name: '取消并回读' }).click();
  const readback = await (await cancelResponse).json();
  await page.getByText('已取消并从服务端回读。', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light', 'draft must not leak into document after cancel');
  assert.equal(await page.getByLabel('主题').inputValue(), 'light', 'select must return to server value after cancel');
  console.log('[e2e] cancel readback RPC', JSON.stringify({ ok: readback.ok, theme: readback.result?.items?.['appearance.theme']?.value }));
  await page.waitForFunction(() => document.querySelector('select[aria-label="主题"]')?.value === 'light');
  await assertAppearanceState(page, 'light', 'after refresh and cancel');
  await page.screenshot({ path: join(results, `agker-e2e-${process.version}-appearance.png`), fullPage: true });
  await assertNoSecrets(page);
  assert.equal(logs.includes(secret) || logs.includes(password), false, 'server logs contain no test secrets');
  assert.equal(frames.some(frame => frame.includes(secret) || frame.includes(password)), false, 'WS frames contain no test secrets');
  assert.equal(pageErrors.length, 0, `browser console/page errors: ${pageErrors.join(' | ')}`);

  console.log(JSON.stringify({ status: 'passed', url, home, screenshotDesktop: join(results, 'agker-e2e-desktop.png'), screenshotMobile: join(results, 'agker-e2e-mobile.png'), secretAbsentFromDOM: true, browserErrors: pageErrors.length }, null, 2));
} catch (error) {
  if (page) { await page.locator('input[type=password]').evaluateAll(inputs => { for (const input of inputs) input.value = ''; }).catch(() => {}); await page.screenshot({ path: join(results, 'agker-e2e-failure.png'), fullPage: true }).catch(() => {}); }
  try { logs += await readFile(join(home, 'logs', 'agker.log'), 'utf8'); } catch (logError) { logs += `log read failure: ${logError.message}`; }
  await writeFile(join(results, `agker-e2e-${process.version}.log`), redact(logs));
  console.error(redact(`[e2e] FAILED: ${error instanceof Error ? error.stack : String(error)}`));
  console.error(redact(`[e2e] browser console/page errors: ${pageErrors.join(' | ')}`));
  console.error(`[e2e] server log tail:\n${redact(logs.slice(-12000))}`);
  throw error;
} finally {
  await browser?.close();
  await new Promise(resolveClose => fakeProvider.close(resolveClose));
  if (app && app.exitCode === null) { app.kill('SIGTERM'); await Promise.race([once(app, 'exit'), new Promise(resolveExit => setTimeout(resolveExit, 5000))]); }
  await rm(home, { recursive: true, force: true });
}

async function rpc(page, method, params) {
  const response = await page.evaluate(async ({ method, params }) => { const status = await fetch('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({id: crypto.randomUUID(), protocol: 2, method: 'auth.status', params: {}}) }).then(r => r.json()); const r = await fetch('/api/rpc', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-agker-csrf': status.result.csrfToken }, body: JSON.stringify({ id: crypto.randomUUID(), protocol: 2, method, params, idempotencyKey: crypto.randomUUID() }) }); return r.json(); }, { method, params });
  if (!response.ok) throw new Error(`${method} failed: ${JSON.stringify(response.error)}`);
  return response.result;
}
async function pollJob(page, jobId) { for (let attempt = 0; attempt < 180; attempt++) { const job = await rpc(page, 'agents.job', { jobId }); if (job.state === 'succeeded') return job; if (job.state === 'failed') throw new Error(`Agent install failed: ${JSON.stringify(job.error)}`); await new Promise(resolveDelay => setTimeout(resolveDelay, 500)); } throw new Error(`Agent install timed out: ${jobId}`); }

async function assertAppearanceState(page, theme, phase) {
  const serverTheme = (await rpc(page, 'settings.get', {})).items['appearance.theme'].value;
  const dom = await page.evaluate(() => ({
    theme: document.querySelector('select[aria-label="主题"]')?.value,
    appliedTheme: document.documentElement.dataset.theme,
    language: document.querySelector('select[aria-label="语言"]')?.selectedOptions[0]?.textContent,
  }));
  console.log('[e2e] appearance DOM', JSON.stringify({ phase, serverTheme, ...dom }));
  assert.equal(serverTheme, theme, `${phase}: persisted theme`);
  assert.equal(dom.theme, theme, `${phase}: controlled select`);
  assert.equal(dom.appliedTheme, theme, `${phase}: applied data-theme`);
  assert.equal(dom.language, '简体中文', `${phase}: UTF-8 language label`);
}

async function assertNoSecrets(page) {
  const browserState = await page.evaluate(() => JSON.stringify({ local: {...localStorage}, session: {...sessionStorage}, url: location.href, dom: document.documentElement.outerHTML, inputs: [...document.querySelectorAll('input')].map(el => el.value) }));
  for (const value of [secret, password]) assert.equal(browserState.includes(value), false, 'secret absent from DOM, input values, storage and URL');
}

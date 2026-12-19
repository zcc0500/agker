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
await mkdir(join(home,'skills','fixture-skill'),{recursive:true});
await writeFile(join(home,'skills','fixture-skill','SKILL.md'),'---\nname: E2E Fixture Skill\n---\nLocal fixture only.\n');
await mkdir(join(home,'workspaces','demo','project'),{recursive:true});
await writeFile(join(home,'workspaces','demo','project','README.md'),'Isolated workspace fixture.\\n');
spawnSync('git',['init',join(home,'workspaces','demo','project')],{encoding:'utf8',timeout:10000});
await mkdir(join(home,'mcp'),{recursive:true});
await writeFile(join(home,'mcp','fixture.mjs'),`let line=''; for await (const chunk of process.stdin) { line += chunk; if(line.includes('\\n')) { const msg=JSON.parse(line); if(msg.id===1) process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,result:{protocolVersion:'2024-11-05',capabilities:{},serverInfo:{name:'fixture',version:'1'}}})+'\\n'); line=''; } }`);
const secret = `e2e-secret-${crypto.randomUUID()}`;
const password = `e2e-pass-${crypto.randomUUID()}`;
let logs = '';
let browser;
let app;
let provider;

let page;
let stage = 'fixture_setup';
const pageErrors = [];
const frames = [];
const redact = value => String(value)
  .split(secret).join('[redacted]')
  .split(password).join('[redacted]')
  .split(home).join('[temporary-home]')
  .split(process.env.AGKER_TEST_BROWSER_EXECUTABLE || '\u0000').join('[browser-executable]');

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
const cli = `#!/usr/bin/env node\nif(process.argv.includes('--version')){console.log('9.9.9-fixture');process.exit(0);} const readline = require('node:readline');\nconst input = readline.createInterface({input:process.stdin});\nlet text=''; input.on('line', line => text += line); input.on('close', () => { process.stdout.write(JSON.stringify({type:'content_block_delta',text:'FAKE_STREAM_BEGIN'})+'\\n'); process.stdout.write(JSON.stringify({type:'tool_use',name:'fixture-tool',state:'running',detail:'fake CLI step'})+'\\n'); if(text.includes('COMPLETE_TASK')) { process.stdout.write(JSON.stringify({type:'content_block_delta',text:'FAKE_STREAM_END'})+'\\n'); process.exit(0); } else { setTimeout(() => { process.stdout.write(JSON.stringify({type:'content_block_delta',text:'FAKE_STREAM_END'})+'\\n'); process.exit(0); }, 60000); } });\n`;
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
  stage = 'health';
  const deadline = Date.now() + 90000;
  while (true) {
    if (app.exitCode !== null) throw new Error(`server exited ${app.exitCode}: ${logs}`);
    try { if ((await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) })).ok) break; } catch { /* process not listening yet; deadline remains enforced */ }
    if (Date.now() > deadline) throw new Error('server health startup timed out');
    await new Promise(r => setTimeout(r, 100));
  }
  console.log('[e2e] server healthy');
  stage = 'browser_launch';
  const { chromium: chromiumLib } = await import('playwright');
  browser = await chromiumLib.launch({ headless: true, ...(process.env['AGKER_TEST_BROWSER_EXECUTABLE'] ? { executablePath: process.env['AGKER_TEST_BROWSER_EXECUTABLE'] } : {}) });
  page = await browser.newPage({ viewport: { width: 1440, height: 950 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(90000);
  await page.route('**/*', route => { const u = new URL(route.request().url()); return ['127.0.0.1', '[::1]'].includes(u.hostname) ? route.continue() : route.abort('blockedbyclient'); });
  page.on('websocket', socket => socket.on('framereceived', event => frames.push(String(event.payload))));
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && !/Failed to load resource: the server responded with a status of 400/.test(message.text())) pageErrors.push(message.text()); });
  page.on('response', response => { if(response.status()>=400) { let method='';try{method=response.request().postDataJSON()?.method||'';}catch{} if(!((method==='skills.scan'&&response.status()===400)||(method==='workspace.readFile'&&response.status()===400))) pageErrors.push(`${response.status()} ${response.url()} ${method}`); } });
  stage = 'first_run';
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
  stage = 'provider';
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
  const earlySkillError = await rpc(page,'skills.scan',{path:'../escape'}).then(()=>null,error=>error);
  assert.match(String(earlySkillError),/路径|越界|允许/);
  await page.getByRole('button', { name: '模型服务商', exact: true }).click();
  await page.getByRole('button', { name: '技能与 MCP', exact: true }).click();
  await page.getByRole('button', { name: '扫描' }).click();
  await page.getByText('E2E Fixture Skill').waitFor();
  await page.getByRole('button', { name: '模型服务商', exact: true }).click();
  console.log('[e2e] provider template agent, route, isolated capability fixtures saved');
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
    await page.getByRole('heading', { name, exact: true }).waitFor();
    assert.equal(await page.locator('body').evaluate(el => el.scrollWidth <= window.innerWidth), true, name + ' mobile width');
  }
  await page.screenshot({ path: join(results, 'agker-e2e-mobile.png'), fullPage: true });
  const workspaceRootRecord=await rpc(page,'workspace.roots.add',{path:'.',name:'E2E Workspace Root'});
  await rpc(page,'workspace.projects.add',{name:'E2E Workspace Project',rootId:workspaceRootRecord.id,path:'demo'});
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
  stage = 'chat';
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

  stage = 'task';
  const chatList = await rpc(page, 'chat.list', { limit: 200 });
  const linkedChat = chatList.items[0]; assert.ok(linkedChat?.id, 'task flow has a real server conversation');
  await page.getByRole('button', { name: '任务', exact: true }).first().click();
  await page.getByLabel('任务标题').fill('E2E 审批返工闭环');
  await page.getByLabel('关联会话', { exact: true }).selectOption(linkedChat.id);
  await page.getByLabel('任务要求').fill('使用隔离的假 Agent 完成一轮，然后验收与返工。');
  await page.getByRole('button', { name: '创建草稿' }).click();
  await page.getByRole('button', { name: /E2E 审批返工闭环/ }).waitFor();
  await page.getByRole('button', { name: /E2E 审批返工闭环/ }).click();
  await page.getByRole('button', { name: '开始任务（仅关联，不启动 Agent）' }).click();
  await page.getByText(/tasks.start 只改变任务状态/).waitFor();
  await page.getByRole('button', { name: '前往会话执行' }).click();
  await page.getByLabel('消息内容').fill('COMPLETE_TASK 第一次执行');
  await page.getByRole('button', { name: '发送' }).click();
  await page.getByText('FAKE_STREAM_END').waitFor({ timeout: 90000 });
  await page.getByRole('button', { name: '任务', exact: true }).first().click();
  await page.getByRole('button', { name: 'E2E 审批返工闭环' }).click();
  await page.getByRole('button', { name: '提交审批' }).click();
  await page.getByRole('button', { name: '打回返工' }).waitFor();
  await page.getByLabel('返工原因').fill('需要补充一次复核。');
  await page.getByRole('button', { name: '打回返工' }).click();
  await page.getByText(/返工原因：需要补充一次复核/).waitFor();
  await page.getByRole('button', { name: '开始任务（仅关联，不启动 Agent）' }).click();
  await page.getByRole('button', { name: '前往会话执行' }).click();
  await page.getByLabel('消息内容').fill('COMPLETE_TASK 第二次执行');
  await page.getByRole('button', { name: '发送' }).click();
  await page.getByText('FAKE_STREAM_END').waitFor({ timeout: 90000 });
  await page.getByRole('button', { name: '任务', exact: true }).first().click();
  await page.getByRole('button', { name: 'E2E 审批返工闭环' }).click();
  await page.getByRole('button', { name: '提交审批' }).click();
  await page.getByRole('button', { name: '验收通过' }).click();
  await page.getByRole('button', { name: '完成任务' }).click();
  await page.getByText('状态：已完成').waitFor();
  console.log('[e2e] task create → associated chat execution → approval → rework → approval → accepted → completed');
  // Real M5 orchestration, M6 capabilities and readonly workspace boundaries.
  stage = 'squad';
  await rpc(page, 'squads.create', { name: 'E2E Squad', leaderAgentId: 'claude', members: [{agentId:'claude',role:'leader',capability:'readOnly'},{agentId:'codex',role:'developer',capability:'develop'}] });
  const teamTask = await rpc(page, 'tasks.create', {title:'E2E Runner Boundary',requirement:'Verify the configured runner boundary.',conversationId:linkedChat.id});
  await rpc(page, 'tasks.start', {id:teamTask.id});
  await page.getByRole('button', { name: '团队', exact: true }).first().click();
  await page.getByRole('button', { name: /E2E Squad/ }).click();
  await page.getByLabel('团队任务').selectOption(teamTask.id);
  await page.getByLabel('运行计划').fill('人工填写：派发一次只读验证工作。');
  await page.getByLabel('成员工作说明').fill('验证团队工作状态与错误可见。');
  await page.getByRole('button', { name: '启动（提交手动计划）' }).click();
  await page.getByText(/No safe multi-agent runner configured/).waitFor();
  // The server's default runner is intentionally fail-closed; assert it never claims success.
  assert.doesNotMatch(await page.locator('.form-card').filter({hasText:'运行 ·'}).innerText(), /已完成/);
  stage = 'workspace';
  await page.getByRole('button', { name: '设置', exact: true }).first().click();
  await page.getByRole('button', { name: '技能与 MCP', exact: true }).click();
  await page.getByRole('button', { name: '扫描' }).click();
  await page.getByText(/扫描完成/).waitFor();
  await page.getByText('E2E Fixture Skill').waitFor();
  let skillEscapeRejected=false; try { await rpc(page,'skills.scan',{path:'../escape'}); } catch(error) { skillEscapeRejected=/路径|越界|允许/.test(String(error)); }
  assert.equal(skillEscapeRejected,true,'skill scan explicitly rejects a path outside skills root');
  assert.equal(await rpc(page,'skills.list',{}).then(rows=>rows.some(row=>row.name==='E2E Fixture Skill')),true);
  await page.getByLabel('MCP 名称').fill('E2E Local MCP');
  await page.getByLabel('MCP 脚本路径').fill('fixture.mjs');
  await page.getByRole('button', { name: '登记 MCP' }).click();
  await page.getByText('E2E Local MCP').waitFor();
  const mcp = (await rpc(page,'mcp.list',{})).find(row=>row.name==='E2E Local MCP');
  assert.ok(mcp?.id); assert.equal(mcp.toolsApproved,false,'MCP registration never grants tool approvals');
  await rpc(page,'mcp.bind',{serverId:mcp.id,agent:'claude'});
  assert.equal((await rpc(page,'mcp.test',{id:mcp.id})).toolsApproved,false,'binding never approves MCP tools');
  await rpc(page,'mcp.start',{id:mcp.id});
  await page.getByText(/工具授权：未批准/).waitFor();
  const rootRow = await rpc(page,'workspace.roots.add',{path:'demo',name:'E2E Root'});
  const projectRow = await rpc(page,'workspace.projects.add',{name:'E2E Project',rootId:rootRow.id,path:'project'});
  const workspaceTree = await rpc(page,'workspace.tree',{projectId:projectRow.id});
  assert.ok(workspaceTree.items.some(item=>item.path==='README.md'));
  assert.equal((await rpc(page,'workspace.readFile',{projectId:projectRow.id,path:'README.md'})).content,'Isolated workspace fixture.\\n');
  const indexBefore = (await import('node:fs/promises')).stat(join(home,'workspaces','demo','project','.git','index')).then(s=>s.mtimeMs).catch(()=>null);
  assert.equal(typeof (await rpc(page,'workspace.git.status',{projectId:projectRow.id})).output,'string');
  assert.equal(typeof (await rpc(page,'workspace.git.diff',{projectId:projectRow.id})).output,'string');
  assert.equal(await indexBefore, await (await import('node:fs/promises')).stat(join(home,'workspaces','demo','project','.git','index')).then(s=>s.mtimeMs).catch(()=>null),'git readonly commands do not mutate index');
  const escapeResponse = await page.evaluate(async projectId => { const status=await fetch('/api/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:crypto.randomUUID(),protocol:2,method:'auth.status',params:{}})}).then(r=>r.json());const r=await fetch('/api/rpc',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-agker-csrf':status.result.csrfToken},body:JSON.stringify({id:crypto.randomUUID(),protocol:2,method:'workspace.readFile',params:{projectId,path:'../outside'},idempotencyKey:crypto.randomUUID()})});return r.json();},projectRow.id);
  assert.equal(escapeResponse.ok,false,'workspace traversal is rejected by the real server');
  await page.getByRole('button', { name: '工作区', exact: true }).first().click();
  await page.getByLabel('工作区项目').selectOption(projectRow.id);
  await page.getByRole('button', { name: /README.md/ }).click();
  await page.getByText(/Isolated workspace fixture/).waitFor();
  await page.getByRole('button', { name: '查看 Git diff' }).waitFor();
  console.log('[e2e] squad fail-closed (not fake-success), skill scan/path rejection, MCP binding remains unapproved, workspace read-only tree/preview/path escape');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '任务' }).last().click();
  await page.getByRole('heading', { name: '任务', exact: true }).waitFor({ timeout: 90000 });
  assert.equal(await page.locator('body').evaluate(el => el.scrollWidth <= window.innerWidth), true, 'mobile tasks have no horizontal overflow');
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

  console.log(JSON.stringify({ status: 'passed', stage: 'complete', screenshotDesktop: 'test-results/agker-e2e-desktop.png', screenshotMobile: 'test-results/agker-e2e-mobile.png', secretAbsentFromDOM: true, browserErrors: pageErrors.length }));
} catch (error) {
  if (page) { await page.locator('input[type=password]').evaluateAll(inputs => { for (const input of inputs) input.value = ''; }).catch(() => {}); await page.screenshot({ path: join(results, 'agker-e2e-failure.png'), fullPage: true }).catch(() => {}); }
  try { logs += await readFile(join(home, 'logs', 'agker.log'), 'utf8'); } catch (logError) { logs += `log read failure: ${logError.message}`; }
  const safeLogs = redact(logs.slice(-12000));
  const browserErrors = redact(pageErrors.join(' | '));
  const reason = redact(error instanceof Error ? error.stack || error.message : String(error));
  await writeFile(join(results, `agker-e2e-${process.version}.log`), safeLogs);
  console.error(JSON.stringify({ status: 'failed', stage, reason, browserErrors, serverLogTail: safeLogs, screenshot: page ? 'test-results/agker-e2e-failure.png' : null }));
  throw new Error(`E2E failed during ${stage}; see structured diagnostic above`);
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

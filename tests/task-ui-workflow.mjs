// Real browser regression against an ALREADY RUNNING isolated fixture gateway.
// Never starts a real CLI. AGKER_TEST_FIXTURE_CLI=1 is an explicit operator assertion
// that tasks.run reaches tests/fixture-claude.mjs, not a real model or tools.
// AGKER_PLAYWRIGHT_MODULE may name an absolute installed playwright directory.
// Use PLAYWRIGHT_BROWSERS_PATH / AGKER_TEST_BROWSER_EXECUTABLE for an installed browser.
// Optional AGKER_TEST_ARTIFACT_DIR stores screenshots (no session tokens).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

assert.equal(process.env.AGKER_TEST_FIXTURE_CLI, '1', 'requires explicit harmless fixture CLI opt-in');
const base = new URL(process.env.AGKER_TEST_URL || 'http://127.0.0.1:14790');
assert.equal(base.protocol, 'http:');
assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname), 'refuse non-loopback target');
assert.equal(base.username + base.password + base.search + base.hash, '', 'URL must not contain credentials or query');
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.AGKER_PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.AGKER_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.AGKER_TEST_BROWSER_EXECUTABLE } : {}) });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.setDefaultTimeout(15000);
const title = `task-ui-${randomUUID()}`;
const errors = [];
let detailReads = 0;
let reworkRequests = 0;
let runRequests = 0;
const methods = [];
page.on('pageerror', error => errors.push(error.message));
// Observe UI traffic only; never issue RPCs or retain tokens/payloads.
page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
  const message = JSON.parse(String(payload));
  methods.push(message.method);
  if (message.method === 'tasks.get') detailReads++;
  if (message.method === 'tasks.rework') reworkRequests++;
  if (message.method === 'tasks.run') runRequests++;
}));
// Delay only response delivery to reproduce slow option discovery / task switching.
// All requests still originate from actual UI events and reach the real fixture gateway.
let delayedOptions = 0;
await page.routeWebSocket(new URL('/rpc', base).href.replace('http:', 'ws:'), route => {
  const server = route.connectToServer();
  const delayed = new Map();
  route.onMessage(message => {
    const request = JSON.parse(String(message));
    if (['projects.list', 'agents.list', 'tasks.get'].includes(request.method)) delayed.set(request.id, request.method);
    server.send(message);
  });
  server.onMessage(message => {
    const response = JSON.parse(String(message));
    const method = delayed.get(response.id);
    delayed.delete(response.id);
    if (method) {
      if (method !== 'tasks.get') delayedOptions++;
      setTimeout(() => { try { route.send(message); } catch { /* Page closed. */ } }, method === 'tasks.get' ? 200 : 800);
    } else route.send(message);
  });
});
const status = async value => page.waitForFunction(value => document.querySelector('#task-detail-status')?.dataset.status === value && !document.querySelector('.task-detail')?.hasAttribute('aria-busy'), value);
const click = async name => page.locator('#task-detail-actions').getByRole('button', { name, exact: true }).click();
const artifactDir = process.env.AGKER_TEST_ARTIFACT_DIR;
async function screenshot(name) {
  if (!artifactDir) return;
  assert.ok(path.isAbsolute(artifactDir), 'artifact directory must be absolute');
  await mkdir(artifactDir, { recursive: true });
  await page.screenshot({ path: path.join(artifactDir, `${name}.png`) });
}
async function nextDetailRefresh() {
  const before = detailReads;
  // Actual 4-second app polling, not a forced refresh or synthetic click.
  const deadline = Date.now() + 10000;
  while (detailReads <= before && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(detailReads > before, 'periodic task detail refresh did not occur');
  // A subsequent animation frame alone does not imply the RPC resolved. Wait for
  // its response-driven DOM update by comparing the action button identity.
}
try {
  await page.goto(base.href);
  await page.locator('#tab-tasks').click();
  await page.locator('#board .col').first().waitFor();
  await page.locator('#task-title').fill(title);
  await page.locator('#task-create-agent').selectOption('claude');
  await page.locator('#new-task').getByRole('button', { name: '创建任务' }).click();
  await page.locator('#board').getByRole('button', { name: title, exact: true }).click();
  assert.equal(await page.locator('.task-detail').getAttribute('aria-busy'), 'true');
  for (const selector of ['#task-edit-title', '#task-edit-description', '#task-edit-agent', '#task-edit-save', '#task-plan', '#task-reason']) assert.equal(await page.locator(selector).isDisabled(), true, `${selector} must stay locked while options load`);
  assert.equal(await page.locator('#task-detail-actions button').count(), 0);
  await status('pending');
  assert.ok(delayedOptions >= 2, 'slow projects/agents responses were exercised');
  assert.equal(await page.locator('#task-edit-agent').inputValue(), 'claude', 'selected task Agent must persist and round-trip');
  await page.locator('#task-edit-description').fill('Only the configured deterministic fixture. Produce a checkable local result.');
  await page.locator('#task-edit-save').click();
  await page.waitForFunction(() => document.querySelector('#task-feedback')?.textContent === '操作已保存');
  await page.locator('#task-plan').fill('Initial harmless fixture execution and manual review.');
  await click('提交计划'); await status('awaiting_approval');
  await click('批准计划'); await status('ready');
  await click('开始执行'); await status('running');
  await status('review');
  assert.equal(await page.locator('#task-edit-title').isDisabled(), true);
  assert.equal(await page.locator('#task-plan').getAttribute('readonly'), '');

  // Blank/whitespace reasons must be visibly rejected without changing state.
  await click('要求重做');
  await page.waitForFunction(() => document.querySelector('#task-feedback')?.dataset.error === 'true');
  const validation = await page.locator('#task-feedback').innerText();
  assert.match(validation, /reason|required|原因/i);
  assert.equal(reworkRequests, 1, 'real UI click must reach validation exactly once');
  await screenshot('task-ui-required-reason');
  const oldButton = await page.locator('#task-detail-actions').getByRole('button', { name: '要求重做', exact: true }).elementHandle();
  await nextDetailRefresh();
  await page.waitForFunction(button => !button.isConnected, oldButton);
  assert.equal(await page.locator('#task-feedback').innerText(), validation, 'polling must preserve validation feedback');
  await status('review');
  await page.locator('#task-reason').fill('   ');
  await click('要求重做');
  await page.waitForFunction(() => document.querySelector('#task-feedback')?.dataset.error === 'true');
  assert.equal(reworkRequests, 2);
  await status('review');
  assert.equal(await page.locator('#task-detail-actions').getByRole('button', { name: '要求重做', exact: true }).isEnabled(), true);

  const reason = 'Please revise the fixture deliverable and run a newly approved plan.';
  await page.locator('#task-reason').fill(reason);
  await click('要求重做'); await status('pending');
  assert.equal(await page.locator('#task-plan').inputValue(), '', 'rework must invalidate the previous plan');
  assert.equal(await page.locator('#task-edit-title').isEnabled(), true);
  assert.equal(await page.locator('#task-detail-actions').getByRole('button', { name: '开始执行', exact: true }).count(), 0);
  assert.ok((await page.locator('#task-history').innerText()).includes(reason));
  await page.locator('#task-edit-description').fill('Revised acceptance standard: a deterministic fixture result after fresh approval.');
  await page.locator('#task-edit-save').click();
  await page.waitForFunction(() => document.querySelector('#task-feedback')?.textContent === '操作已保存');
  await page.locator('#task-plan').fill('Revised plan: run the harmless fixture again, then inspect and accept.');
  await click('提交计划'); await status('awaiting_approval');
  assert.equal(await page.locator('#task-detail-actions').getByRole('button', { name: '开始执行', exact: true }).count(), 0);
  await page.locator('#task-reason').fill('Approve only the revised harmless fixture plan.');
  await click('批准计划'); await status('ready');
  await click('开始执行'); await status('running');
  await status('review');
  await page.locator('#task-reason').fill('Revised fixture result checked and accepted.');
  await click('验收通过'); await status('done');
  assert.equal(runRequests, 2, 'each approved round must run only once');
  assert.equal(await page.locator('#task-detail-actions').getByRole('button', { name: '要求重做', exact: true }).count(), 0);
  await screenshot('task-ui-accepted');
  await page.locator('#task-detail-close').click();
  // Switch to a second fixture task with cached options: old terminal details
  // must not expose live controls while the new tasks.get response is delayed.
  const switchTitle = `${title}-switch`;
  await page.locator('#task-title').fill(switchTitle);
  await page.locator('#new-task').getByRole('button', { name: '创建任务' }).click();
  await page.locator('#board').getByRole('button', { name: switchTitle, exact: true }).click();
  assert.equal(await page.locator('.task-detail').getAttribute('aria-busy'), 'true');
  assert.equal(await page.locator('#task-edit-save').isDisabled(), true);
  assert.equal(await page.locator('#task-reason').isDisabled(), true);
  assert.equal(await page.locator('#task-detail-actions button').count(), 0);
  await status('pending');
  assert.equal(await page.locator('#task-edit-title').inputValue(), switchTitle);
  await page.locator('#task-reason').fill('Switching regression fixture complete.');
  await click('取消任务'); await status('cancelled');
  await page.locator('#task-detail-close').click();
  await page.reload();
  await page.locator('#tab-tasks').click();
  await page.locator('#board .col[data-status="done"]').getByRole('button', { name: title, exact: true }).click();
  assert.equal(await page.locator('#task-edit-save').isDisabled(), true);
  assert.equal(await page.locator('#task-detail-actions button').count(), 0);
  await status('done');
  await page.waitForFunction(() => document.querySelector('#task-history')?.textContent.includes('Revised fixture result checked and accepted.'));
  assert.deepEqual(errors, [], 'browser errors');
  console.log(`PASS ${title}: UI create/edit/plan/approve/run/review, blank+whitespace required reason, polling preserves feedback, rework invalidates plan, fresh approval/rerun/accept, reload/history (fixture only)`);
} catch (error) {
  console.error('UI failure', { title, feedback: await page.locator('#task-feedback').innerText(), status: await page.locator('#task-detail-status').getAttribute('data-status'), methods: methods.slice(-25) });
  await screenshot('task-ui-failure');
  throw error;
} finally {
  // Keep this uniquely named fixture task as audit evidence. No user data deleted.
  await browser.close();
}

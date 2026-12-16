#!/usr/bin/env node
/**
 * 统一门禁：typecheck → build → test → smoke(db/paths) → smoke(server)。
 * fail-closed：任一步非零退出，立刻停止并整体失败（后面的步骤不会假装通过）。
 *
 * 用法：node scripts/verify.mjs [--skip-smoke]
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skipSmoke = process.argv.includes('--skip-smoke');
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

if (!existsSync(tsc)) {
  console.error('[verify] 找不到 node_modules/typescript，请先运行 npm ci');
  process.exit(2);
}

const steps = [
  { name: 'typecheck', args: [tsc, '-p', 'tsconfig.json'] },
  { name: 'build', args: ['scripts/build.mjs'] },
  { name: 'typecheck:web', args: [tsc, '-p', 'web/tsconfig.json'] },
  { name: 'build:web', args: [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--config', 'web/vite.config.ts'] },
  { name: 'test', args: ['scripts/test.mjs'] },
  { name: 'self-test:package-check', args: ['scripts/self-test-package-check.mjs'] },
];
if (!skipSmoke) {
  steps.push({ name: 'smoke:db+paths', args: ['scripts/smoke-db-paths.mjs'] });
  steps.push({ name: 'smoke:server', args: ['scripts/smoke-server.mjs'] });
}

const results = [];
const startedAt = Date.now();
for (const step of steps) {
  const started = Date.now();
  console.log(`\n[verify] ▶ ${step.name}`);
  const result = spawnSync(process.execPath, step.args, { cwd: root, stdio: 'inherit' });
  const ms = Date.now() - started;
  if (result.error !== undefined && result.error !== null) {
    results.push({ name: step.name, code: 'spawn-error', ms });
    console.error(`[verify] ✖ ${step.name} 无法启动：${result.error.message}`);
    break;
  }
  results.push({ name: step.name, code: result.status ?? 1, ms });
  console.log(`[verify] ${result.status === 0 ? '✔' : '✖'} ${step.name} exit=${String(result.status)} ${ms}ms`);
  if (result.status !== 0) {
    console.log('[verify] 已停止：门禁 fail-closed，后续步骤不执行');
    break;
  }
}

const failed = results.filter((entry) => entry.code !== 0);
console.log('\n[verify] 汇总');
for (const entry of results) {
  console.log(`  ${entry.code === 0 ? 'PASS' : 'FAIL'}  ${entry.name.padEnd(14)} exit=${String(entry.code)} ${entry.ms}ms`);
}
console.log(`[verify] 总耗时 ${Date.now() - startedAt}ms`);
if (failed.length > 0) {
  console.error(`[verify] 结果：失败 ${failed.length} 步（${failed.map((entry) => entry.name).join(', ')}）`);
  process.exit(1);
}
console.log(`[verify] 结果：${results.length} 步全部通过`);

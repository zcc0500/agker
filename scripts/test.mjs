#!/usr/bin/env node
/**
 * 单元/契约测试：把 src 下的 TypeScript 逐文件转成 ESM（不打包），再用 Node 内置
 * node --test 运行。测试不引入测试框架依赖，Windows 与 Linux 行为一致。
 *
 * 用法：
 *   node scripts/test.mjs            # 全部测试
 *   node scripts/test.mjs paths      # 只跑路径命中（按相对路径过滤）的测试
 */
import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { compileSources, compiledPath } from './lib/compile.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src');
const outDir = join(root, 'build', 'test');
const filter = process.argv[2] ?? '';

await rm(outDir, { recursive: true, force: true });
const sources = await compileSources(srcDir, outDir);

const allTests = sources.filter((file) => file.endsWith('.test.ts'));
if (allTests.length === 0) {
  console.error('[test] src 下没有任何 *.test.ts，拒绝以「0 个测试」通过');
  process.exit(1);
}

const selected = allTests.filter((file) => (filter === '' ? true : relative(root, file).includes(filter)));
if (selected.length === 0) {
  console.error(`[test] 过滤条件「${filter}」没有命中任何测试文件`);
  process.exit(1);
}

console.log(
  `[test] 编译 ${sources.length} 个模块 → ${relative(root, outDir).replaceAll('\\', '/')}，` +
    `运行 ${selected.length}/${allTests.length} 个测试文件`,
);

const child = spawn(
  process.execPath,
  ['--test', '--test-reporter=spec', ...selected.map((file) => compiledPath(outDir, srcDir, file))],
  { cwd: root, stdio: 'inherit' },
);
child.on('exit', (code, signal) => {
  if (signal !== null) {
    console.error(`[test] 测试进程被信号中断：${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});

#!/usr/bin/env node
/**
 * 服务端构建：esbuild 打成单个 CJS 文件，运行时只需要 Node 22 内建模块。
 *  - 目标 Node 22（FPK 内置 22.24.0），因此 target 固定 node22，禁止使用更高版本专有 API。
 *  - 不允许原生编译依赖（node-gyp）：所有依赖必须是纯 JS，并被内联进产物。
 *  - .sql 迁移文件以文本内联，产物不依赖源码目录结构（FPK 里没有 src/）。
 */
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'build', 'server');
const entry = join(root, 'src', 'server', 'main.ts');
const outFile = join(outDir, 'agker-server.cjs');
const started = Date.now();

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));

await build({
  entryPoints: [entry],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: 'external',
  // ws 的可选加速模块：缺失时 ws 回退到纯 JS 实现，构建期不做解析。
  external: ['bufferutil', 'utf-8-validate'],
  define: { __AGKER_VERSION__: JSON.stringify(pkg.version) },
  logLevel: 'warning',
});

const bundleText = await readFile(outFile, 'utf8');
// 允许：Node 内建模块（带或不带 node: 前缀）、ws 的两个可选加速模块。
const allowedRuntimeRequires = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
  'bufferutil',
  'utf-8-validate',
]);
const runtimeRequires = [...bundleText.matchAll(/require\("([^"]+)"\)/g)]
  .map((match) => match[1])
  .filter((name) => !allowedRuntimeRequires.has(name.split('/')[0] ?? name))
  .filter((name, index, all) => all.indexOf(name) === index)
  .sort();
if (runtimeRequires.length > 0) {
  console.error(`[build] 产物仍含未内联的第三方依赖：${runtimeRequires.join(', ')}`);
  process.exit(1);
}

const info = await stat(outFile);
const files = await readdir(outDir);
console.log(
  `[build] ok target=node22 entry=${relative(root, entry)} ` +
    `out=${relative(root, outFile)} size=${(info.size / 1024).toFixed(1)}KiB ` +
    `ms=${Date.now() - started} files=${files.join(',')}`,
);

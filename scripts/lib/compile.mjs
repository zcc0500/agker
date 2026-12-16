#!/usr/bin/env node
/** 把 src 下的 TypeScript 逐文件转成 ESM（不打包）。测试与冒烟脚本共用。 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { transform } from 'esbuild';

export async function listSources(srcDir) {
  const out = [];
  for (const entry of await readdir(srcDir, { withFileTypes: true })) {
    const full = join(srcDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listSources(full)));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

/** 编译整个 src 到 outDir，返回源文件列表。 */
export async function compileSources(srcDir, outDir) {
  const sources = await listSources(srcDir);
  for (const file of sources) {
    const rel = relative(srcDir, file);
    if (rel.split(sep).includes('..')) {
      throw new Error(`编译目标越界：${file}`);
    }
    const result = await transform(await readFile(file, 'utf8'), {
      loader: 'ts',
      format: 'esm',
      target: 'node22',
      sourcefile: rel,
      sourcemap: 'inline',
    });
    const outFile = join(outDir, rel.replace(/\.ts$/, '.js'));
    await mkdir(dirname(outFile), { recursive: true });
    await writeFile(outFile, result.code);
  }
  return sources;
}

/** 源码相对路径 → 编译产物路径。 */
export function compiledPath(outDir, srcDir, sourceFile) {
  return join(outDir, relative(srcDir, sourceFile).replace(/\.ts$/, '.js'));
}

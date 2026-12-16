#!/usr/bin/env node
/**
 * FPK 包检查（只读字节，不解包、不执行、不安装）。
 *
 * 用途：CI 在打完包后立刻验证「这个包能不能装、装完能不能跑」的硬约束：
 *  - 结构完整：manifest / cmd 十个生命周期钩子 / config / wizard / 图标 / app.tgz
 *  - 类型安全：不允许符号链接、硬链接、设备文件、FIFO（fnOS 与升级逻辑都按普通文件处理）
 *  - 路径安全：不允许绝对路径、`..`、反斜杠、重复条目
 *  - 不含运行时数据与密钥：数据库、会话、.env、私钥、pid、npm-global 等
 *  - 版本一致：manifest、文件名、server/VERSION、build-info.json 四处对齐
 *  - npm/npx 必须是 shim（不是解引用后的普通文件）——旧版 MODULE_NOT_FOUND 的根因
 *
 * 用法：node scripts/package-check.mjs <file.fpk> [--expect-version 0.2.0-1]
 * 退出码：0 PASS / 1 FAIL
 */
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { isGzip, readTar } from './lib/tar.mjs';

const REQUIRED_HOOKS = [
  'main',
  'common',
  'install_init',
  'install_callback',
  'upgrade_init',
  'upgrade_callback',
  'uninstall_init',
  'uninstall_callback',
  'config_init',
  'config_callback',
];

const REQUIRED_ROOT_FILES = ['manifest', 'config/privilege', 'config/resource', 'ICON.PNG', 'ICON_256.PNG'];
const REQUIRED_WIZARDS = ['wizard/install', 'wizard/config'];
const REQUIRED_INNER = ['ui/config', 'server/agker-server.cjs', 'server/VERSION'];

const FORBIDDEN_BASENAMES = new Set([
  '.env',
  '.git',
  '.ssh',
  'id_rsa',
  'id_ed25519',
  'credentials.json',
  'auth.json',
  'tokens.json',
  'sessions.json',
  'sessions.jsonl',
  'history.jsonl',
  'agker.pid',
  'npm-global',
  'devcert',
  'node_modules',
]);
const FORBIDDEN_SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.ccache', '.db', '.sqlite', '.sqlite3', '.db-wal', '.db-shm', '.db-journal'];
const PRIVATE_KEY_PATTERN = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/;

export function checkPackage(filePath, options = {}) {
  const errors = [];
  const warnings = [];
  const fail = (message) => errors.push(message);

  let raw;
  try {
    raw = readFileSync(filePath);
  } catch (error) {
    return { ok: false, errors: [`无法读取包文件：${error.message}`], warnings, files: 0, size: 0, version: null };
  }
  const size = statSync(filePath).size;

  let outer;
  try {
    const bytes = isGzip(raw) ? gunzipSync(raw) : raw;
    outer = readTar(bytes);
  } catch (error) {
    return { ok: false, errors: [`不是可解析的 tar/tar.gz：${error.message}`], warnings, files: 0, size, version: null };
  }

  const outerFiles = scanEntries(outer, 'package', fail);
  const byPath = new Map(outer.map((entry) => [normalize(entry.path), entry]));

  for (const required of REQUIRED_ROOT_FILES) {
    if (!byPath.has(required)) {
      fail(`缺少必需文件：${required}`);
    }
  }
  for (const hook of REQUIRED_HOOKS) {
    const entry = byPath.get(`cmd/${hook}`);
    if (entry === undefined) {
      fail(`缺少生命周期钩子：cmd/${hook}`);
      continue;
    }
    if ((entry.mode & 0o111) === 0) {
      fail(`生命周期钩子不可执行：cmd/${hook}`);
    }
    const shebang = entry.data.subarray(0, 32).toString('utf8').split('\n')[0] ?? '';
    if (!shebang.startsWith('#!')) {
      fail(`生命周期钩子缺少 shebang：cmd/${hook}`);
    }
  }
  for (const wizard of REQUIRED_WIZARDS) {
    const entry = byPath.get(wizard);
    if (entry === undefined) {
      fail(`缺少向导文件：${wizard}`);
      continue;
    }
    try {
      const parsed = JSON.parse(entry.data.toString('utf8'));
      if (!Array.isArray(parsed) || parsed.length === 0) {
        fail(`向导文件不是非空 JSON 数组：${wizard}`);
      }
    } catch (error) {
      fail(`向导文件不是合法 JSON：${wizard}（${error.message}）`);
    }
  }

  // manifest
  const manifestEntry = byPath.get('manifest');
  let version = null;
  let appname = null;
  if (manifestEntry !== undefined) {
    const text = manifestEntry.data.toString('utf8');
    const versions = [...text.matchAll(/^version\s*=\s*(\S+)\s*$/gm)].map((match) => match[1]);
    const names = [...text.matchAll(/^appname\s*=\s*(\S+)\s*$/gm)].map((match) => match[1]);
    appname = names[0] ?? null;
    if (versions.length !== 1) {
      fail(`manifest 必须有且只有一个 version 字段（实际 ${versions.length} 个）`);
    } else if (!/^\d+\.\d+\.\d+(?:-\d+)?$/.test(versions[0])) {
      fail(`manifest 版本号格式非法：${versions[0]}`);
    } else {
      version = versions[0];
    }
    if (appname !== 'agker') {
      fail(`manifest appname 应为 agker，实际 ${String(appname)}`);
    }
    for (const field of ['display_name', 'desc', 'platform', 'desktop_uidir', 'desktop_applaunchname']) {
      if (!new RegExp(`^${field}\\s*=\\s*\\S`, 'm').test(text)) {
        fail(`manifest 缺少字段：${field}`);
      }
    }
    if (!/^platform\s*=\s*x86\s*$/m.test(text)) {
      fail('manifest platform 必须是 x86');
    }
  }

  const nameMatch = /^agker-(.+)-x86\.fpk$/.exec(basename(filePath));
  if (nameMatch !== null && version !== null && nameMatch[1] !== version) {
    fail(`文件名版本与 manifest 不一致：文件名 ${nameMatch[1]}，manifest ${version}`);
  }
  if (options.expectVersion !== undefined && version !== null && version !== options.expectVersion) {
    fail(`manifest 版本应为 ${options.expectVersion}，实际 ${version}`);
  }

  // 内层 app.tgz
  const appTgz = byPath.get('app.tgz');
  let innerFiles = 0;
  if (appTgz === undefined) {
    fail('缺少 app.tgz（fnpack 应把 app/ 打成内层归档）');
  } else {
    let inner;
    try {
      inner = readTar(isGzip(appTgz.data) ? gunzipSync(appTgz.data) : appTgz.data);
    } catch (error) {
      fail(`app.tgz 无法解析：${error.message}`);
      inner = [];
    }
    innerFiles = scanEntries(inner, 'app', fail);
    const innerByPath = new Map(inner.map((entry) => [normalize(entry.path), entry]));
    for (const required of REQUIRED_INNER) {
      if (!innerByPath.has(required)) {
        fail(`app.tgz 缺少必需文件：${required}`);
      }
    }

    const versionEntry = innerByPath.get('server/VERSION');
    if (versionEntry !== undefined && version !== null) {
      const declared = versionEntry.data.toString('utf8').trim();
      if (declared !== version) {
        fail(`server/VERSION 与 manifest 不一致：${declared} vs ${version}`);
      }
    }

    const buildInfoEntry = innerByPath.get('server/build-info.json');
    if (buildInfoEntry !== undefined) {
      try {
        const info = JSON.parse(buildInfoEntry.data.toString('utf8'));
        if (version !== null && info.version !== version) {
          fail(`build-info.version 与 manifest 不一致：${String(info.version)} vs ${version}`);
        }
        if (typeof info.nodeVersion !== 'string' || !info.nodeVersion.startsWith('v22.')) {
          fail(`build-info.nodeVersion 应为 v22.x，实际 ${String(info.nodeVersion)}`);
        }
      } catch (error) {
        fail(`build-info.json 不是合法 JSON：${error.message}`);
      }
    }

    const nodeEntry = innerByPath.get('server/node/bin/node');
    if (nodeEntry !== undefined) {
      if (nodeEntry.data.length < 1_000_000) {
        fail('内置 node 二进制明显过小（可能是脚本或占位文件）');
      }
      if ((nodeEntry.mode & 0o111) === 0) {
        fail('内置 node 不可执行');
      }
      for (const tool of ['npm', 'npx']) {
        const shimEntry = innerByPath.get(`server/node/bin/${tool}`);
        if (shimEntry === undefined) {
          fail(`内置运行时缺少 server/node/bin/${tool}`);
          continue;
        }
        if ((shimEntry.mode & 0o111) === 0) {
          fail(`server/node/bin/${tool} 不可执行`);
        }
        const text = shimEntry.data.toString('utf8');
        if (!text.startsWith('#!/bin/sh')) {
          fail(`server/node/bin/${tool} 不是 shell shim（首行不是 #!/bin/sh）`);
        }
        if (!text.includes(`${tool}-cli.js`)) {
          fail(`server/node/bin/${tool} 没有指向 lib/node_modules/npm/bin/${tool}-cli.js`);
        }
        if (shimEntry.data.length > 4096) {
          fail(`server/node/bin/${tool} 体积异常（${shimEntry.data.length} 字节），疑似被 cp -aL 解引用成完整副本`);
        }
      }
      if (!innerByPath.has('server/node/lib/node_modules/npm/bin/npm-cli.js')) {
        fail('内置运行时缺少 npm 本体（lib/node_modules/npm/bin/npm-cli.js）');
      }
      if (!innerByPath.has('server/node/lib/node_modules/npm/bin/npx-cli.js')) {
        fail('内置运行时缺少 npx-cli.js');
      }
    } else {
      warnings.push('包内未内置 Node 运行时：版本安装后无法直接安装 Agent（v3 要求内置）');
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    version,
    files: outerFiles + innerFiles,
    size,
    appname,
  };
}

function scanEntries(entries, scope, fail) {
  const seen = new Set();
  let files = 0;
  for (const entry of entries) {
    const path = normalize(entry.path);
    if (path === '') {
      continue;
    }
    if (entry.path.startsWith('/') || /^[A-Za-z]:/.test(entry.path)) {
      fail(`[${scope}] 绝对路径条目：${entry.path}`);
    }
    if (entry.path.includes('\\')) {
      fail(`[${scope}] 条目含反斜杠（跨平台歧义）：${entry.path}`);
    }
    if (path.split('/').includes('..')) {
      fail(`[${scope}] 条目含 ..：${entry.path}`);
    }
    if (seen.has(path)) {
      fail(`[${scope}] 重复条目：${entry.path}`);
    }
    seen.add(path);
    if (entry.type !== 'file' && entry.type !== 'dir') {
      fail(`[${scope}] 禁止 ${entry.type} 条目：${entry.path}`);
      continue;
    }
    if (entry.type === 'dir') {
      continue;
    }
    files += 1;

    const segments = path.split('/');
    const name = segments[segments.length - 1] ?? '';
    const lower = name.toLowerCase();
    if (FORBIDDEN_BASENAMES.has(lower) || lower.startsWith('.env')) {
      fail(`[${scope}] 含运行时数据或密钥路径：${path}`);
    }
    if (FORBIDDEN_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
      fail(`[${scope}] 含数据库/密钥类文件：${path}`);
    }
    // 只有内置 Node 的 npm 本体允许出现 node_modules；其余位置出现说明误打包了构建产物。
    if (lower === 'node_modules' && !path.includes('server/node/lib/')) {
      fail(`[${scope}] 不应打包 node_modules：${path}`);
    }
    if (entry.data.length > 0 && entry.data.length < 4 * 1024 * 1024 && PRIVATE_KEY_PATTERN.test(entry.data.toString('utf8'))) {
      fail(`[${scope}] 文件内容含私钥：${path}`);
    }
  }
  return files;
}

function normalize(path) {
  return path.replace(/^\.\//, '').replace(/\/$/, '');
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const filePath = process.argv[2];
  if (filePath === undefined) {
    console.error('用法：node scripts/package-check.mjs <file.fpk> [--expect-version 0.2.0-1]');
    process.exit(2);
  }
  const versionIndex = process.argv.indexOf('--expect-version');
  const options = versionIndex === -1 ? {} : { expectVersion: process.argv[versionIndex + 1] };
  const result = checkPackage(filePath, options);
  for (const warning of result.warnings) {
    console.log(`WARN ${warning}`);
  }
  if (!result.ok) {
    for (const error of result.errors) {
      console.error(`FAIL ${basename(filePath)}: ${error}`);
    }
    console.error(`FAIL ${basename(filePath)}: ${result.errors.length} 项不符合要求`);
    process.exit(1);
  }
  console.log(`PASS ${basename(filePath)}: version=${String(result.version)} files=${result.files} size=${result.size} bytes`);
}

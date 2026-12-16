#!/usr/bin/env node
/**
 * 包检查器自测：构造「合格包」与若干「应当被拒的包」，验证检查器真的 fail-closed。
 *
 * 这一步不依赖 fnpack/Linux：在 Windows 与 CI 都能跑，保证包检查本身不是摆设。
 * 退出码：0 全部符合预期 / 1 有用例不符合预期。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { checkPackage } from './package-check.mjs';
import { writeTar } from './lib/tar.mjs';

const dir = mkdtempSync(join(tmpdir(), 'agker-pkgcheck-'));
const VERSION = '0.2.0-1';

const HOOKS = [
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

function manifest(version) {
  return [
    'appname               = agker',
    'display_name          = Agker',
    'desc                  = 多智能体工作台',
    'maintainer            = test',
    'maintainer_url        = https://example.invalid',
    'version               = ' + version,
    'platform              = x86',
    'source                = thirdparty',
    'os_min_version        = 1.0.0',
    'desktop_uidir         = ui',
    'desktop_applaunchname = agker.Application',
    'checkport             = false',
    'ctl_stop              = true',
    '',
  ].join('\n');
}

function npmShim(tool) {
  return [
    '#!/bin/sh',
    'basedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    `exec "$basedir/node" "$basedir/../lib/node_modules/npm/bin/${tool}-cli.js" "$@"`,
    '',
  ].join('\n');
}

function innerEntries(overrides = {}) {
  const entries = [
    { path: 'ui/', type: 'dir', mode: 0o755 },
    { path: 'ui/config', type: 'file', mode: 0o644, data: '{ ".url": {} }\n' },
    { path: 'server/', type: 'dir', mode: 0o755 },
    { path: 'server/agker-server.cjs', type: 'file', mode: 0o644, data: '/* bundle */\n' },
    { path: 'server/VERSION', type: 'file', mode: 0o644, data: `${VERSION}\n` },
    {
      path: 'server/build-info.json',
      type: 'file',
      mode: 0o644,
      data: JSON.stringify({ version: VERSION, nodeVersion: 'v22.24.0' }),
    },
    { path: 'server/node/bin/node', type: 'file', mode: 0o755, data: Buffer.concat([Buffer.from('\x7fELF'), Buffer.alloc(1_200_000, 1)]) },
    { path: 'server/node/bin/npm', type: 'file', mode: 0o755, data: npmShim('npm') },
    { path: 'server/node/bin/npx', type: 'file', mode: 0o755, data: npmShim('npx') },
    { path: 'server/node/lib/node_modules/npm/bin/npm-cli.js', type: 'file', mode: 0o755, data: '//npm\n' },
    { path: 'server/node/lib/node_modules/npm/bin/npx-cli.js', type: 'file', mode: 0o755, data: '//npx\n' },
  ];
  const known = new Set(entries.map((entry) => entry.path));
  const mapped = entries
    .map((entry) => {
      const override = overrides[entry.path];
      if (override === undefined) {
        return entry;
      }
      if (override === null) {
        return null;
      }
      return { ...entry, ...override };
    })
    .filter((entry) => entry !== null);
  // 覆盖项若不是已有条目（例如新增一个非法文件），追加到末尾而不是被忽略。
  const appended = Object.entries(overrides)
    .filter(([path, value]) => !known.has(path) && value !== null)
    .map(([, value]) => value);
  return [...mapped, ...appended];
}

function outerEntries(overrides = {}) {
  const inner = writeTar(innerEntries(overrides.inner));
  const entries = [
    { path: 'manifest', type: 'file', mode: 0o644, data: manifest(overrides.manifestVersion ?? VERSION) },
    { path: 'ICON.PNG', type: 'file', mode: 0o644, data: 'PNG' },
    { path: 'ICON_256.PNG', type: 'file', mode: 0o644, data: 'PNG' },
    { path: 'config/privilege', type: 'file', mode: 0o644, data: '{"defaults":{"run-as":"package"}}' },
    { path: 'config/resource', type: 'file', mode: 0o644, data: '{}' },
    { path: 'wizard/install', type: 'file', mode: 0o644, data: '[{"items":[]}]' },
    { path: 'wizard/config', type: 'file', mode: 0o644, data: '[{"items":[]}]' },
    { path: 'app.tgz', type: 'file', mode: 0o644, data: gzipSync(inner) },
  ];
  for (const hook of HOOKS) {
    if (overrides.dropHook === hook) {
      continue;
    }
    const mode = overrides.nonExecutableHook === hook ? 0o644 : 0o755;
    entries.push({ path: `cmd/${hook}`, type: 'file', mode, data: '#!/bin/bash\nexit 0\n' });
  }
  for (const extra of overrides.extraEntries ?? []) {
    entries.push(extra);
  }
  return entries;
}

let sequence = 0;

function writePackage(filename, buffer) {
  // 每个用例独立子目录：同一路径会被后写的用例覆盖，导致所有用例都指向最后一个包。
  const subdir = join(dir, `case-${sequence++}`);
  mkdirSync(subdir, { recursive: true });
  const filePath = join(subdir, filename);
  writeFileSync(filePath, buffer);
  return filePath;
}

function casePackage(buffer) {
  // 文件名必须满足 agker-<version>-x86.fpk。
  return writePackage(`agker-${VERSION}-x86.fpk`, buffer);
}

const cases = [];

cases.push({
  name: '合格包：PASS',
  file: casePackage(gzipSync(writeTar(outerEntries()))),
  expectOk: true,
});

cases.push({
  name: '符号链接条目：FAIL',
  file: writePackage(
    `agker-${VERSION}-x86.fpk`,
    gzipSync(writeTar(outerEntries({ extraEntries: [{ path: 'cmd/link', type: 'symlink', linkname: '/etc/passwd' }] }))),
  ),
  expectOk: false,
  expectError: '禁止 symlink',
});

cases.push({
  name: '内层含 SQLite 数据库：FAIL',
  file: writePackage(
    `agker-${VERSION}-x86.fpk`,
    gzipSync(
      writeTar(
        outerEntries({
          inner: { 'server/agker.db': { path: 'server/agker.db', type: 'file', mode: 0o644, data: 'SQLite format 3' } },
        }),
      ),
    ),
  ),
  expectOk: false,
  expectError: '数据库/密钥',
});

cases.push({
  name: 'manifest 版本与文件名不一致：FAIL',
  file: casePackage(gzipSync(writeTar(outerEntries({ manifestVersion: '0.2.0-2' })))),
  expectOk: false,
  expectError: '文件名版本与 manifest 不一致',
});

cases.push({
  name: 'npm 被解引用成普通文件（旧版故障）：FAIL',
  file: writePackage(
    `agker-${VERSION}-x86.fpk`,
    gzipSync(
      writeTar(
        outerEntries({
          inner: {
            'server/node/bin/npm': {
              path: 'server/node/bin/npm',
              type: 'file',
              mode: 0o755,
              data: `#!/usr/bin/env node\n// cli.js\nconst x = "${'x'.repeat(6000)}";\n`,
            },
          },
        }),
      ),
    ),
  ),
  expectOk: false,
  expectError: '不是 shell shim',
});

cases.push({
  name: '缺少生命周期钩子：FAIL',
  file: casePackage(gzipSync(writeTar(outerEntries({ dropHook: 'upgrade_callback' })))),
  expectOk: false,
  expectError: '缺少生命周期钩子',
});

cases.push({
  name: '钩子不可执行：FAIL',
  file: writePackage(
    `agker-${VERSION}-x86.fpk`,
    gzipSync(writeTar(outerEntries({ nonExecutableHook: 'install_callback' }))),
  ),
  expectOk: false,
  expectError: '不可执行',
});

cases.push({
  name: '路径穿越条目：FAIL',
  file: writePackage(
    `agker-${VERSION}-x86.fpk`,
    gzipSync(writeTar(outerEntries({ extraEntries: [{ path: '../escape.sh', type: 'file', mode: 0o755, data: '#!/bin/bash\n' }] }))),
  ),
  expectOk: false,
  expectError: '含 ..',
});

cases.push({
  name: '私钥内容：FAIL',
  file: writePackage(
    `agker-${VERSION}-x86.fpk`,
    gzipSync(
      writeTar(
        outerEntries({
          extraEntries: [
            { path: 'config/notes.txt', type: 'file', mode: 0o644, data: '-----BEGIN RSA PRIVATE KEY-----\nAAAA\n' },
          ],
        }),
      ),
    ),
  ),
  expectOk: false,
  expectError: '私钥',
});

let failures = 0;
const report = [];
for (const testCase of cases) {
  const result = checkPackage(testCase.file, { expectVersion: VERSION });
  const matched = testCase.expectOk
    ? result.ok
    : !result.ok && result.errors.some((error) => error.includes(testCase.expectError));
  report.push({
    name: testCase.name,
    expectOk: testCase.expectOk,
    expectError: testCase.expectError ?? null,
    ok: result.ok,
    matched,
    errors: result.errors,
    warnings: result.warnings,
  });
  if (matched) {
    console.log(`  ✔ ${testCase.name}`);
  } else {
    failures += 1;
    console.log(`  ✖ ${testCase.name}`);
    console.log(`    ok=${result.ok} errors=${JSON.stringify(result.errors)}`);
  }
}

// 机器可读报告：便于 CI 归档与本地排查（不含任何密钥）。
try {
  mkdirSync(join(process.cwd(), 'build'), { recursive: true });
  writeFileSync(join(process.cwd(), 'build', 'package-check-self-test.json'), `${JSON.stringify(report, null, 2)}\n`);
} catch {
  // 报告写不出来不影响判定结果。
}

rmSync(dir, { recursive: true, force: true });
console.log(`[self-test] ${cases.length - failures}/${cases.length} 个用例符合预期`);
if (failures > 0) {
  process.exit(1);
}
console.log('[self-test] ok：包检查器能识别合格包并拒绝不合格包');

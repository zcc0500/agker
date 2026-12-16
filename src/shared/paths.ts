/**
 * AGKER_HOME 解析与路径越界保护。
 *
 * 规则（v3 基座约定，供所有读写用户数据的模块复用）：
 *  1. 用户提供的**相对**路径一律走 resolveWithin()：拒绝绝对路径、盘符、`..`、
 *     NUL、Windows ADS/尾随点空格；解析后再用 realpath 比对根目录，符号链接跳出去同样被拒。
 *  2. 程序内部生成的绝对路径（如日志文件）走 assertWithin() 复核。
 *  3. 保护是「解析即校验」：调用方拿到的路径已经是可安全 open 的规范化路径，
 *     不再二次拼接用户输入。
 */

import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, resolve, sep, win32 } from 'node:path';

import { AgkerError } from './errors.js';

/** fnOS 上 AGKER_HOME 的默认位置；其余平台见 defaultHome()。 */
export const FNOS_DEFAULT_HOME = '/vol1/@appdata/agker';

export interface HomeResolution {
  /** 绝对、已规范化的 AGKER_HOME。 */
  home: string;
  /** 当前生效值来自哪里，诊断页/日志用它解释「为什么是这个目录」。 */
  source: 'env' | 'default';
}

/** 按目标平台选择 path 实现：这样规则在任何主机上都能被测到，而不是跟着跑测试的机器漂移。 */
function pathApi(platform: NodeJS.Platform): typeof posix {
  return platform === 'win32' ? win32 : posix;
}

export function resolveAgkerHome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): HomeResolution {
  const api = pathApi(platform);
  const raw = env['AGKER_HOME'];
  if (raw !== undefined && raw !== '') {
    if (raw.includes('\0')) {
      throw new AgkerError('AGKER_HOME_INVALID', 'AGKER_HOME 含有非法字符（NUL）', {
        hint: '把 AGKER_HOME 改成普通绝对路径，例如 /vol1/@appdata/agker。',
      });
    }
    if (!api.isAbsolute(raw)) {
      throw new AgkerError('AGKER_HOME_INVALID', `AGKER_HOME 必须是绝对路径，当前为「${raw}」`, {
        hint: '改用绝对路径（如 /vol1/@appdata/agker 或 C:\\agker-data），相对路径会随启动目录漂移。',
      });
    }
    return { home: api.resolve(raw), source: 'env' };
  }
  return { home: defaultHome(platform, env), source: 'default' };
}

export function defaultHome(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  const api = pathApi(platform);
  if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA'];
    const base = localAppData !== undefined && localAppData !== '' ? localAppData : api.join(homedir(), 'AppData', 'Local');
    return api.resolve(base, 'agker');
  }
  if (platform === 'darwin') {
    return api.resolve(homedir(), 'Library', 'Application Support', 'agker');
  }
  return FNOS_DEFAULT_HOME;
}

/**
 * 把用户给的相对路径解析到 root 之下，并对符号链接做 realpath 复核。
 * 目标本身可以不存在（用于「创建新文件」场景），此时校验最近的已存在祖先。
 */
export function resolveWithin(root: string, requestPath: string, platform: NodeJS.Platform = process.platform): string {
  const segments = splitRelativeRequest(requestPath, platform);
  const rootReal = realRoot(root);
  const candidate = segments.length === 0 ? rootReal : resolve(rootReal, ...segments);
  const verified = verifyRealContainment(rootReal, candidate, requestPath, platform);
  return verified;
}

/** 复核一个程序内部已拼好的绝对路径确实位于 root 之下（符号链接同样被复查）。 */
export function assertWithin(root: string, absolutePath: string, platform: NodeJS.Platform = process.platform): string {
  if (!isAbsolute(absolutePath)) {
    throw new AgkerError('AGKER_PATH_INVALID', `内部路径必须是绝对路径：「${absolutePath}」`, {
      hint: '这是程序缺陷：调用 assertWithin 前先用 resolveWithin 生成路径。',
    });
  }
  const rootReal = realRoot(root);
  return verifyRealContainment(rootReal, resolve(absolutePath), absolutePath, platform);
}

/** 非抛出式判断：candidate 是否等于 root 或位于其下（按平台大小写规则比较）。 */
export function isWithin(root: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  const rootReal = normalizeForCompare(root, platform);
  const candidateReal = normalizeForCompare(candidate, platform);
  if (candidateReal === rootReal) {
    return true;
  }
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  return candidateReal.startsWith(prefix);
}

function normalizeForCompare(value: string, platform: NodeJS.Platform): string {
  const normalized = resolve(value);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function realRoot(root: string): string {
  if (typeof root !== 'string' || root === '') {
    throw new AgkerError('AGKER_HOME_INVALID', 'AGKER_HOME 为空', {
      hint: '启动前设置 AGKER_HOME 为绝对路径，或让程序使用默认目录。',
    });
  }
  try {
    const real = realpathSync.native(root);
    const stat = lstatSync(real);
    if (!stat.isDirectory()) {
      throw new AgkerError('AGKER_HOME_INVALID', `AGKER_HOME 不是目录：${root}`, {
        hint: '删除该文件或改为指向目录，再重新启动。',
      });
    }
    return real;
  } catch (error: unknown) {
    if (error instanceof AgkerError) {
      throw error;
    }
    const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
    throw new AgkerError('AGKER_HOME_INVALID', `无法访问 AGKER_HOME（${code}）：${root}`, {
      hint: '确认目录存在且当前用户可读写；首次安装时由安装脚本创建。',
      cause: error,
    });
  }
}

function splitRelativeRequest(requestPath: string, platform: NodeJS.Platform): string[] {
  if (typeof requestPath !== 'string') {
    throw new AgkerError('AGKER_PATH_INVALID', '路径必须是字符串', {
      hint: '检查调用方传入的路径来源（例如 URL 解码后的值）。',
    });
  }
  if (requestPath === '' || requestPath === '.') {
    return [];
  }
  if (requestPath.includes('\0')) {
    throw new AgkerError('AGKER_PATH_INVALID', '路径含有非法字符（NUL）', { hint: '拒绝该请求并记录来源 IP/会话。' });
  }
  // 绝对路径与 UNC（//host/share、\\\\host\\share）一律拒绝：它们绕开根目录。
  if (requestPath.startsWith('/') || requestPath.startsWith('\\')) {
    throw new AgkerError('AGKER_PATH_ESCAPE', `拒绝绝对路径请求：「${requestPath}」`, {
      hint: '前端/调用方应只传相对于工作区根目录的路径。',
      details: { request: requestPath },
    });
  }

  const rawSegments = requestPath.split(/[\\/]+/);
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      throw new AgkerError('AGKER_PATH_ESCAPE', `拒绝目录穿越请求：「${requestPath}」`, {
        hint: '只允许访问根目录内的相对路径，任何 `..` 都会被拒绝。',
        details: { request: requestPath },
      });
    }
    if (platform === 'win32') {
      // 盘符相对路径（C:foo）、可省略的驱动器、NTFS 数据流（file:stream）。
      if (segment.includes(':')) {
        throw new AgkerError('AGKER_PATH_ESCAPE', `拒绝含盘符或数据流的路径段：「${segment}」`, {
          hint: '只传相对路径；盘符与 `:` 数据流会被忽略性解析，可能跳出根目录。',
          details: { request: requestPath },
        });
      }
      if (/[. ]$/.test(segment)) {
        throw new AgkerError('AGKER_PATH_INVALID', `拒绝以点或空格结尾的路径段：「${segment}」`, {
          hint: 'Windows 会静默去掉结尾的点/空格，导致校验路径与实际打开路径不一致。',
          details: { request: requestPath },
        });
      }
    }
    if (/[\u0000-\u001f]/.test(segment)) {
      throw new AgkerError('AGKER_PATH_INVALID', `路径段含控制字符：「${JSON.stringify(segment)}」`, {
        hint: '对 URL 传入的路径先解码再校验，并拒绝控制字符。',
      });
    }
    segments.push(segment);
  }
  return segments;
}

/**
 * 从 candidate 向上找到最近的已存在祖先，用它的 realpath 还原出「真实目标路径」，
 * 再与 root 的真实路径比较。这样既支持创建新文件，又挡住符号链接跳出：
 * 目标自身是符号链接时，realpath 直接给出跳出后的位置，同样会被拒绝。
 */
function verifyRealContainment(
  rootReal: string,
  candidate: string,
  requestPath: string,
  platform: NodeJS.Platform,
): string {
  let probe = candidate;
  const tail: string[] = [];
  for (;;) {
    try {
      const realExisting = realpathSync.native(probe);
      const resolved = tail.length === 0 ? realExisting : join(realExisting, ...tail);
      return requireContained(rootReal, resolved, requestPath, platform);
    } catch (error: unknown) {
      // 越界判定本身就是 AgkerError：必须原样抛出，不能被下面的分支改写成 PATH_INVALID。
      if (error instanceof AgkerError) {
        throw error;
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new AgkerError('AGKER_PATH_INVALID', `无法校验路径（${code ?? 'UNKNOWN'}）：${requestPath}`, {
          hint: '确认 AGKER_HOME 下的目录权限，或检查是否有损坏的符号链接。',
          cause: error,
        });
      }
      const parent = dirname(probe);
      if (parent === probe) {
        throw new AgkerError('AGKER_PATH_INVALID', `路径无法归一（已到文件系统根）：${requestPath}`, {
          hint: '确认 AGKER_HOME 存在；这是内部错误，不是用户输入问题。',
        });
      }
      tail.unshift(basename(probe));
      probe = parent;
    }
  }
}

function requireContained(rootReal: string, resolved: string, requestPath: string, platform: NodeJS.Platform): string {
  if (!isWithin(rootReal, resolved, platform)) {
    throw new AgkerError('AGKER_PATH_ESCAPE', `路径越界：${requestPath}`, {
      hint: '目标解析后不在 AGKER_HOME 内（可能是符号链接逃逸）；已拒绝访问。',
      details: { root: rootReal, resolved },
    });
  }
  return resolved;
}

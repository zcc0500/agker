/**
 * 服务端配置：只从环境变量读取，不读配置文件、不读命令行参数。
 * 目标平台是 fnOS/FNaS 应用包，启动方式由 fpk/src/cmd/common 决定（那里导出的变量见 docs/v3）。
 */

import { join } from 'node:path';

import { AgkerError } from '../shared/errors.js';
import { resolveAgkerHome } from '../shared/paths.js';
import { AGKER_VERSION } from '../shared/version.js';

export interface ServerConfig {
  version: string;
  host: string;
  port: number;
  /** AGKER_HOME 本体。 */
  home: string;
  homeSource: 'env' | 'default';
  /** SQLite 与运行数据目录：<home>/data。 */
  dataDir: string;
  /** 日志目录：<home>/logs。 */
  logDir: string;
  dbFile: string;
  /** Packaged Node/npm executables used for private Agent prefixes. */
  nodePath: string;
  npmPath: string;
  /** 可选 npm registry（例如内网镜像）；空串表示用 npm 默认。 */
  npmRegistry: string;
  /** 前端静态资源根目录；开发期可用 AGKER_PUBLIC 指向 Vite 产物。 */
  publicDir: string | null;
  /** 是否由 fnOS 安装包启动（fpk 的 cmd/common 会导出 AGKER_PACKAGED=1）。 */
  packaged: boolean;
}

export const DEFAULT_PORT = 4790;
/** 安全默认：只监听回环；FPK 安装时由安装脚本显式导出 0.0.0.0。 */
export const DEFAULT_HOST = '127.0.0.1';

export function readServerConfig(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ServerConfig {
  const home = resolveAgkerHome(env, platform);
  const port = parsePort(env['AGKER_PORT'], DEFAULT_PORT);
  const host = parseHost(env['AGKER_HOST'], DEFAULT_HOST);
  const publicDir = parseOptionalAbsolutePath(env['AGKER_PUBLIC'], 'AGKER_PUBLIC');
  const dataDir = join(home.home, 'data');
  return {
    version: AGKER_VERSION,
    host,
    port,
    home: home.home,
    homeSource: home.source,
    dataDir,
    logDir: join(home.home, 'logs'),
    dbFile: join(dataDir, 'agker.db'),
    nodePath: env['AGKER_NODE'] || process.execPath,
    npmPath: env['AGKER_NPM'] || '',
    npmRegistry: env['AGKER_NPM_REGISTRY'] || '',
    publicDir,
    packaged: env['AGKER_PACKAGED'] === '1',
  };
}

export function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  if (!/^[0-9]{1,5}$/.test(raw)) {
    throw new AgkerError('AGKER_CONFIG_INVALID', `AGKER_PORT 必须是 1–65535 的整数，当前为「${raw}」`, {
      hint: '在应用设置里改回有效端口，或删除该环境变量使用默认 4790。',
      details: { value: raw },
    });
  }
  const port = Number(raw);
  if (port < 1 || port > 65535) {
    throw new AgkerError('AGKER_CONFIG_INVALID', `AGKER_PORT 超出范围：${port}`, {
      hint: '端口必须在 1–65535 之间；fnOS 安装向导里同样限制该范围。',
      details: { value: raw },
    });
  }
  return port;
}

export function parseHost(raw: string | undefined, fallback: string): string {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  if (!/^[0-9A-Za-z.:[\]_-]+$/.test(raw)) {
    throw new AgkerError('AGKER_CONFIG_INVALID', `AGKER_HOST 不是合法监听地址：「${raw}」`, {
      hint: '用 IPv4/IPv6 地址或主机名，例如 127.0.0.1 或 0.0.0.0。',
      details: { value: raw },
    });
  }
  return raw;
}

function parseOptionalAbsolutePath(raw: string | undefined, name: string): string | null {
  if (raw === undefined || raw === '') {
    return null;
  }
  if (raw.includes('\0')) {
    throw new AgkerError('AGKER_CONFIG_INVALID', `${name} 含有非法字符（NUL）`, {
      hint: `把 ${name} 改成普通绝对路径，或删除它使用内置前端。`,
    });
  }
  const isAbsolute = /^([A-Za-z]:[\\/]|[\\/])/.test(raw);
  if (!isAbsolute) {
    throw new AgkerError('AGKER_CONFIG_INVALID', `${name} 必须是绝对路径，当前为「${raw}」`, {
      hint: `前端资源目录要写绝对路径；相对路径会随启动目录漂移。`,
      details: { value: raw },
    });
  }
  return raw;
}

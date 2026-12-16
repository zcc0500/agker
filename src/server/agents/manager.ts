/**
 * Agent CLI 生命周期管理：检测 / 安装 / 更新 / 卸载（真实执行 npm）。
 *
 * 边界与保证：
 *  - 每个 Agent 有专属安装前缀 `<AGKER_HOME>/agents/<id>`，所有 npm 操作都带 `--prefix` 指向它，
 *    绝不写系统全局 prefix；前缀路径每次都过 `assertWithin(home)` 复核（防数据库被篡改后越界写盘）。
 *  - npm 一定通过「配置注入的 node」执行 `<nodePath> <npm-cli.js>`：不使用 PATH 上的系统 npm，
 *    不继承用户的 `npm_config_*` / `NODE_OPTIONS`，也不读用户的 `~/.npmrc`（改用私有空 npmrc）。
 *  - 任务持久化在 `agent_jobs`：状态、进度、安全截断后的输出尾部都落库，`agents.job` 可随时读；
 *    服务重启时遗留的 queued/running 任务由 reconcile() 标为失败（绝不假成功）。
 *  - 只有「CLI 可执行存在 + `--version` 成功退出」才算安装/更新成功；卸载后要确认包与 shim 真的消失。
 *  - 失败保留失败状态：agent.install_state='failed'、ready_state='unknown'、last_error 截断后可读。
 *  - 超时与并发防护：单进程内一次只允许一个 Agent npm 任务；单任务超时会先 SIGTERM 再 SIGKILL。
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { AgkerError } from '../../shared/errors.js';
import { assertWithin } from '../../shared/paths.js';
import type { AgkerDatabase } from '../db/database.js';

export type AgentJobKind = 'install' | 'update' | 'uninstall';
export type AgentJobState = 'queued' | 'running' | 'succeeded' | 'failed';

export interface AgentManagerOptions {
  db: AgkerDatabase;
  /** AGKER_HOME（绝对路径）。Agent 前缀、私有 npm 配置与缓存都放在它下面。 */
  home: string;
  /** 运行 npm 用的 Node 可执行文件（FPK 内置或测试注入）。 */
  nodePath: string;
  /** npm-cli.js 绝对路径；省略时按 nodePath 推导内置 npm，绝不回退到 PATH 上的系统 npm。 */
  npmPath?: string;
  /** 可选默认 registry（例如 FPK 注入的内网镜像）；不设则用 npm 默认。 */
  npmRegistry?: string;
  /** 单个 npm 任务超时，默认 10 分钟。 */
  npmTimeoutMs?: number;
  now?: () => Date;
  /** 异步事件出口（不进入当前 RPC 的 pendingEvents）。 */
  emit: (name: string, aggregateKind: string, aggregateId: string, payload: unknown) => void;
}

export interface AgentJobView {
  id: string;
  agent: string;
  kind: AgentJobKind;
  state: AgentJobState;
  progress: Record<string, unknown>;
  outputTail: string;
  error: { code: string; message: string } | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface AgentDetectResult {
  agent: string;
  installState: 'missing' | 'installed' | 'failed';
  readyState: 'missing' | 'installed' | 'unauthenticated' | 'ready' | 'unknown';
  version: string | null;
  cliPath: string | null;
  installPrefix: string;
  detectedAt: string;
  lastError: string | null;
}

export interface AgentStartOptions {
  /** 本地 npm tarball（必须在 AGKER_HOME 内）或 loopback HTTP tarball URL；缺省用 agents.npm_package。 */
  source?: string;
  /** 覆盖 registry（仅 install/update；必须是 http(s) 且不含凭据）。 */
  registry?: string;
}

export interface AgentManager {
  list(): unknown[];
  prefixFor(agent: string): string;
  detect(agent: string): AgentDetectResult;
  start(agent: string, kind: AgentJobKind, params?: AgentStartOptions): { jobId: string; state: 'queued' };
  job(jobId: string): AgentJobView;
  reconcile(): number;
}

const OUTPUT_TAIL_BYTES = 16 * 1024;
const ERROR_MESSAGE_MAX = 500;
const PROGRESS_FLUSH_MS = 250;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const BIN_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', '::1', 'localhost']);

export function createAgentManager(options: AgentManagerOptions): AgentManager {
  const { db, home } = options;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.npmTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  /** 单进程单飞：同一时刻只允许一个 npm 任务（DB 检查 + 内存集合双重防护）。 */
  let activeJobId: string | null = null;
  const homeReal = resolve(home);

  function agentRow(agent: string): Record<string, unknown> {
    const row = db
      .prepare('SELECT id,display_name AS displayName,npm_package AS npmPackage,install_prefix AS installPrefix,cli_path AS cliPath FROM agents WHERE id=?')
      .get(agent) as Record<string, unknown> | undefined;
    if (!row) {
      throw new AgkerError('AGKER_HTTP_NOT_FOUND', `Agent ${agent} 不存在`, { hint: '刷新 Agent 列表后重试。' });
    }
    return row;
  }

  /** 专属前缀固定落在 AGKER_HOME/agents/<id>；数据库里若存了别的路径，一律以该目录为准并复核。 */
  function prefixFor(agent: string): string {
    agentRow(agent);
    const target = resolve(homeReal, 'agents', agent);
    return assertWithin(homeReal, target);
  }

  function list(): unknown[] {
    return (db
      .prepare(
        `SELECT a.id,a.display_name AS displayName,a.npm_package AS npmPackage,a.install_state AS installState,
                a.ready_state AS readyState,a.version,a.detected_at AS detectedAt,a.last_error AS lastError,
                a.updated_at AS updatedAt,a.install_prefix AS installPrefix,a.cli_path AS cliPath,
                a.default_template_id AS defaultTemplateId,
                r.provider_id AS providerId,p.name AS providerName,r.model_id AS modelId,r.revision AS routeRevision,
                j.id AS jobId,j.kind AS jobKind,j.state AS jobState,j.progress_json AS jobProgressJson
         FROM agents a
         LEFT JOIN agent_routes r ON r.agent_id=a.id
         LEFT JOIN model_providers p ON p.id=r.provider_id
         LEFT JOIN agent_jobs j ON j.id=(SELECT id FROM agent_jobs WHERE agent_id=a.id ORDER BY created_at DESC,id DESC LIMIT 1)
         ORDER BY a.id`,
      )
      .all() as Array<Record<string, unknown>>).map((row) => {
      const templates = (
        db.prepare('SELECT template_id AS id,is_default AS isDefault FROM agent_template_bindings WHERE agent_id=? ORDER BY template_id').all(String(row['id'])) as Array<
          Record<string, unknown>
        >
      ).map((item) => ({ id: String(item['id']), isDefault: Boolean(item['isDefault']) }));
      return {
        id: row['id'],
        displayName: row['displayName'],
        npmPackage: row['npmPackage'],
        installState: row['installState'],
        readyState: row['readyState'],
        version: row['version'] ?? null,
        detectedAt: row['detectedAt'] ?? null,
        lastError: row['lastError'] ?? null,
        updatedAt: row['updatedAt'],
        installPrefix: row['installPrefix'] || prefixFor(String(row['id'])),
        cliPath: row['cliPath'] ?? null,
        defaultTemplateId: row['defaultTemplateId'] ?? null,
        templates,
        route:
          row['providerId'] === null || row['providerId'] === undefined
            ? null
            : {
                providerId: row['providerId'],
                providerName: row['providerName'],
                modelId: row['modelId'],
                revision: Number(row['routeRevision'] ?? 0),
              },
        activeJob:
          row['jobId'] === null || row['jobId'] === undefined
            ? null
            : {
                id: row['jobId'],
                kind: row['jobKind'],
                state: row['jobState'],
                progress: parseProgress(row['jobProgressJson']),
              },
      };
    });
  }

  function detect(agent: string): AgentDetectResult {
    const row = agentRow(agent);
    const prefix = prefixFor(agent);
    const timestamp = now().toISOString();
    const installed = readInstalled(prefix, String(row['npmPackage']));
    if (installed === null) {
      db.prepare(
        "UPDATE agents SET install_prefix=?,install_state='missing',ready_state='missing',version=NULL,cli_path=NULL,last_error=NULL,detected_at=?,updated_at=? WHERE id=?",
      ).run(prefix, timestamp, timestamp, agent);
      return {
        agent,
        installState: 'missing',
        readyState: 'missing',
        version: null,
        cliPath: null,
        installPrefix: prefix,
        detectedAt: timestamp,
        lastError: null,
      };
    }
    const shim = findShim(prefix, installed);
    if (shim === null) {
      const message = '安装目录存在但找不到可执行的 CLI shim，请重新安装。';
      db.prepare(
        "UPDATE agents SET install_prefix=?,install_state='failed',ready_state='unknown',version=NULL,cli_path=NULL,last_error=?,detected_at=?,updated_at=? WHERE id=?",
      ).run(prefix, message, timestamp, timestamp, agent);
      return {
        agent,
        installState: 'failed',
        readyState: 'unknown',
        version: null,
        cliPath: null,
        installPrefix: prefix,
        detectedAt: timestamp,
        lastError: message,
      };
    }
    try {
      const version = probeVersion(shim, probeEnv(agent, prefix, options.nodePath));
      // 能跑起来只说明 CLI 可用；是否已登录需要各 CLI 自己确认，这里不冒充 ready。
      db.prepare(
        "UPDATE agents SET install_prefix=?,install_state='installed',ready_state='unauthenticated',version=?,cli_path=?,last_error=NULL,detected_at=?,updated_at=? WHERE id=?",
      ).run(prefix, version, shim, timestamp, timestamp, agent);
      return {
        agent,
        installState: 'installed',
        readyState: 'unauthenticated',
        version,
        cliPath: shim,
        installPrefix: prefix,
        detectedAt: timestamp,
        lastError: null,
      };
    } catch (error: unknown) {
      const message = `CLI 存在但版本探测失败：${describe(error)}`.slice(0, ERROR_MESSAGE_MAX);
      db.prepare(
        "UPDATE agents SET install_prefix=?,install_state='installed',ready_state='unknown',version=NULL,cli_path=?,last_error=?,detected_at=?,updated_at=? WHERE id=?",
      ).run(prefix, shim, message, timestamp, timestamp, agent);
      return {
        agent,
        installState: 'installed',
        readyState: 'unknown',
        version: null,
        cliPath: shim,
        installPrefix: prefix,
        detectedAt: timestamp,
        lastError: message,
      };
    }
  }

  function start(agent: string, kind: AgentJobKind, params: AgentStartOptions = {}): { jobId: string; state: 'queued' } {
    const row = agentRow(agent);
    const prefix = prefixFor(agent);
    if (activeJobId !== null || db.prepare("SELECT 1 FROM agent_jobs WHERE state IN ('queued','running') LIMIT 1").get() !== undefined) {
      throw new AgkerError('AGKER_STATE_CONFLICT', '已有 Agent 安装/更新/卸载任务正在运行', {
        hint: '等待当前任务结束后再试；任务进度可在 Agent 列表里查看。',
      });
    }
    const packageName = String(row['npmPackage']);
    const spec = resolveSpec(kind, packageName, params.source, homeReal);
    const registry = resolveRegistry(params.registry ?? options.npmRegistry);
    const npmCli = resolveNpmCli(options.nodePath, options.npmPath);
    const jobId = randomUUID();
    const timestamp = now().toISOString();
    db.prepare(
      "INSERT INTO agent_jobs(id,agent_id,kind,state,progress_json,created_at,updated_at) VALUES(?,?,?,'queued','{}',?,?)",
    ).run(jobId, agent, kind, timestamp, timestamp);
    db.prepare('UPDATE agents SET install_prefix=?,updated_at=? WHERE id=?').run(prefix, timestamp, agent);
    activeJobId = jobId;
    const emit = options.emit;
    emit('agents.install', 'agent', agent, { agent, jobId, state: 'queued', kind });
    // 让 RPC 先返回 jobId，再真正启动子进程。
    setImmediate(() => {
      void runJob({ jobId, agent, kind, prefix, spec, registry, npmCli, emit }).catch((error: unknown) => {
        // runJob 内部已兜底写库；这里只保证 activeJobId 一定会释放。
        activeJobId = activeJobId === jobId ? null : activeJobId;
        emit('agents.install', 'agent', agent, { agent, jobId, state: 'failed', kind, error: { code: 'AGKER_INTERNAL', message: describe(error) } });
      });
    });
    return { jobId, state: 'queued' };
  }

  async function runJob(input: {
    jobId: string;
    agent: string;
    kind: AgentJobKind;
    prefix: string;
    spec: { arg: string; name: string; isLocalTarball: boolean };
    registry: string | null;
    npmCli: string;
    emit: (name: string, aggregateKind: string, aggregateId: string, payload: unknown) => void;
  }): Promise<void> {
    const { jobId, agent, kind, prefix, spec, registry, npmCli, emit } = input;
    let output = '';
    let lastFlush = 0;
    let flushTimer: NodeJS.Timeout | null = null;
    let phase = 'starting';
    let child: ReturnType<typeof spawn> | null = null;

    const writeProgress = (nextPhase: string, extra: Record<string, unknown> = {}): void => {
      phase = nextPhase;
      const payload = { phase: nextPhase, ...extra };
      db.prepare('UPDATE agent_jobs SET progress_json=?,output_tail=?,updated_at=? WHERE id=?').run(
        JSON.stringify(payload),
        output,
        now().toISOString(),
        jobId,
      );
    };
    const append = (chunk: Buffer): void => {
      output = safeTail(output + chunk.toString('utf8'));
      const timestamp = Date.now();
      if (timestamp - lastFlush >= PROGRESS_FLUSH_MS) {
        lastFlush = timestamp;
        writeProgress(phase);
      } else if (flushTimer === null) {
        flushTimer = setTimeout(() => {
          flushTimer = null;
          writeProgress(phase);
        }, PROGRESS_FLUSH_MS);
        flushTimer.unref();
      }
    };

    try {
      const timestamp = now().toISOString();
      db.prepare("UPDATE agent_jobs SET state='running',started_at=?,updated_at=? WHERE id=?").run(timestamp, timestamp, jobId);
      writeProgress('npm-running');
      emit('agents.install', 'agent', agent, { agent, jobId, state: 'running', kind, phase: 'npm-running' });

      mkdirSync(prefix, { recursive: true, mode: 0o700 });
      const args = npmArgs(kind, prefix, kind === 'uninstall' ? spec.name : spec.arg, registry);
      const env = npmEnv({ agent, prefix, home: homeReal, nodePath: options.nodePath });
      const exitCode = await new Promise<number>((resolveExit, reject) => {
        let timedOut = false;
        const timeoutError = (): AgkerError =>
          new AgkerError('AGKER_NPM_INSTALL_FAILED', `npm 操作超时（${Math.round(timeoutMs / 1000)} 秒）已终止`, {
            hint: '检查网络/registry 与磁盘空间后重试；输出尾部见任务详情。',
            details: { timeoutMs },
          });
        child = spawn(options.nodePath, [npmCli, ...args], {
          env,
          cwd: prefix,
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        });
        child.stdout?.on('data', (chunk: Buffer) => append(Buffer.from(chunk)));
        child.stderr?.on('data', (chunk: Buffer) => append(Buffer.from(chunk)));
        const timer = setTimeout(() => {
          timedOut = true;
          child?.kill('SIGTERM');
          const killer = setTimeout(() => child?.kill('SIGKILL'), 2000);
          killer.unref();
          // 等子进程真正退出再失败，避免旧 npm 还在写前缀时新任务已经开跑。
          const bail = setTimeout(() => reject(timeoutError()), 4000);
          bail.unref();
        }, timeoutMs);
        child.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once('close', (code) => {
          clearTimeout(timer);
          if (timedOut) {
            reject(timeoutError());
            return;
          }
          resolveExit(code ?? 1);
        });
      });

      writeProgress('verifying');
      emit('agents.install', 'agent', agent, { agent, jobId, state: 'running', kind, phase: 'verifying' });

      if (exitCode !== 0) {
        throw new AgkerError('AGKER_NPM_INSTALL_FAILED', `npm ${kind} 失败（退出码 ${exitCode}）`, {
          hint: '查看任务输出尾部，检查 registry 可达性、包名/版本与磁盘空间后重试。',
          details: { exitCode },
        });
      }

      if (kind === 'uninstall') {
        const installed = readInstalled(prefix, spec.name);
        const shim = installed === null ? null : findShim(prefix, installed);
        if (installed !== null || shim !== null) {
          throw new AgkerError('AGKER_NPM_INSTALL_FAILED', 'npm 卸载返回成功但包或 CLI 仍残留', {
            hint: '查看任务输出尾部；确认没有其它进程占用该前缀后重试卸载。',
            details: { packageDir: installed === null ? null : installed.dir, shim },
          });
        }
        const doneAt = now().toISOString();
        db.prepare(
          "UPDATE agents SET install_state='missing',ready_state='missing',version=NULL,cli_path=NULL,last_error=NULL,detected_at=?,updated_at=? WHERE id=?",
        ).run(doneAt, doneAt, agent);
        cleanupPrivateNpmState(agent, homeReal);
        finishJob('succeeded', { phase: 'complete', percent: 100 }, null);
        emit('agents.changed', 'agent', agent, { agent, jobId, state: 'succeeded', kind, installState: 'missing' });
      } else {
        const installed = readInstalled(prefix, spec.name);
        if (installed === null) {
          throw new AgkerError('AGKER_NPM_INSTALL_FAILED', 'npm 返回成功但安装目录里没有该包', {
            hint: '确认 source/registry 指向的包名与 Agent 的 npm 包名一致，然后重试。',
            details: { expected: spec.name, prefix },
          });
        }
        const shim = findShim(prefix, installed);
        if (shim === null) {
          throw new AgkerError('AGKER_NPM_INSTALL_FAILED', 'npm 安装完成但找不到可执行的 CLI shim', {
            hint: '查看任务输出尾部确认 bin 链接是否生成；必要时重试安装。',
            details: { packageDir: installed.dir },
          });
        }
        let version: string;
        try {
          version = probeVersion(shim, probeEnv(agent, prefix, options.nodePath));
        } catch (error: unknown) {
          throw new AgkerError('AGKER_NPM_INSTALL_FAILED', `CLI 版本探测失败：${describe(error)}`, {
            hint: 'CLI 已落盘但无法执行；查看任务输出尾部，确认内置 Node 与包完整性后重试。',
            details: { shim },
          });
        }
        const doneAt = now().toISOString();
        db.prepare(
          "UPDATE agents SET install_state='installed',ready_state='unauthenticated',version=?,cli_path=?,last_error=NULL,detected_at=?,updated_at=? WHERE id=?",
        ).run(version, shim, doneAt, doneAt, agent);
        finishJob('succeeded', { phase: 'complete', percent: 100, version, packageVersion: installed.version }, null);
        emit('agents.changed', 'agent', agent, { agent, jobId, state: 'succeeded', kind, version });
      }
    } catch (error: unknown) {
      const code = error instanceof AgkerError ? error.code : 'AGKER_NPM_INSTALL_FAILED';
      const message = describe(error).slice(0, ERROR_MESSAGE_MAX);
      const timestamp = now().toISOString();
      if (kind === 'uninstall') {
        // 卸载失败不改写安装状态：包可能仍在，重新检测会给出真实状态。
        db.prepare('UPDATE agents SET last_error=?,updated_at=? WHERE id=?').run(message, timestamp, agent);
      } else {
        db.prepare("UPDATE agents SET install_state='failed',ready_state='unknown',last_error=?,updated_at=? WHERE id=?").run(
          message,
          timestamp,
          agent,
        );
      }
      finishJob('failed', { phase: 'failed' }, { code, message });
      emit('agents.install', 'agent', agent, { agent, jobId, state: 'failed', kind, error: { code, message } });
    } finally {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
      }
      if (activeJobId === jobId) {
        activeJobId = null;
      }
    }

    function finishJob(state: 'succeeded' | 'failed', progress: Record<string, unknown>, failure: { code: string; message: string } | null): void {
      const timestamp = now().toISOString();
      db.prepare(
        "UPDATE agent_jobs SET state=?,progress_json=?,output_tail=?,error_code=?,error_message=?,finished_at=?,updated_at=? WHERE id=?",
      ).run(state, JSON.stringify(progress), output, failure?.code ?? null, failure?.message ?? null, timestamp, timestamp, jobId);
    }
  }

  function job(jobId: string): AgentJobView {
    const row = db
      .prepare(
        `SELECT id,agent_id AS agent,kind,state,progress_json AS progressJson,output_tail AS outputTail,
                error_code AS errorCode,error_message AS errorMessage,created_at AS createdAt,
                updated_at AS updatedAt,started_at AS startedAt,finished_at AS finishedAt
         FROM agent_jobs WHERE id=?`,
      )
      .get(jobId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new AgkerError('AGKER_HTTP_NOT_FOUND', 'Agent 任务不存在', { hint: '刷新 Agent 列表后重试。' });
    }
    return {
      id: String(row['id']),
      agent: String(row['agent']),
      kind: row['kind'] as AgentJobKind,
      state: row['state'] as AgentJobState,
      progress: parseProgress(row['progressJson']),
      outputTail: String(row['outputTail'] ?? ''),
      error: row['errorCode'] === null || row['errorCode'] === undefined ? null : { code: String(row['errorCode']), message: String(row['errorMessage'] ?? '') },
      createdAt: String(row['createdAt']),
      updatedAt: String(row['updatedAt']),
      startedAt: (row['startedAt'] as string | null) ?? null,
      finishedAt: (row['finishedAt'] as string | null) ?? null,
    };
  }

  /** 启动时调用：库里 queued/running 的任务没有活进程，标成失败并说明原因（不假成功）。 */
  function reconcile(): number {
    const timestamp = now().toISOString();
    const stale = db.prepare("SELECT id,agent_id AS agent,kind FROM agent_jobs WHERE state IN ('queued','running')").all() as Array<Record<string, unknown>>;
    for (const row of stale) {
      db.prepare(
        "UPDATE agent_jobs SET state='failed',error_code='AGKER_NPM_INSTALL_FAILED',error_message=?,progress_json=?,finished_at=?,updated_at=? WHERE id=?",
      ).run('服务重启，任务被中断；请重新发起。', JSON.stringify({ phase: 'interrupted' }), timestamp, timestamp, String(row['id']));
      if (row['kind'] !== 'uninstall') {
        db.prepare("UPDATE agents SET install_state='failed',ready_state='unknown',last_error=?,updated_at=? WHERE id=?").run(
          '服务重启，安装任务被中断；请重新安装或检测。',
          timestamp,
          String(row['agent']),
        );
      }
      options.emit('agents.install', 'agent', String(row['agent']), {
        agent: row['agent'],
        jobId: row['id'],
        state: 'failed',
        kind: row['kind'],
        interrupted: true,
      });
    }
    return stale.length;
  }

  return { list, prefixFor, detect, start, job, reconcile };
}

interface InstalledPackage {
  dir: string;
  name: string;
  version: string;
  binName: string;
  binEntry: string;
}

function parseProgress(raw: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(String(raw ?? '{}'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function describe(error: unknown): string {
  if (error instanceof AgkerError) {
    return error.hint === '' ? `${error.message}` : `${error.message}（${error.hint}）`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** 校验并规范化安装来源：只接受包名、AGKER_HOME 内的本地 .tgz、或 loopback HTTP(S) tarball URL。 */
export function resolveSpec(
  kind: AgentJobKind,
  npmPackage: string,
  source: string | undefined,
  home: string,
): { arg: string; name: string; isLocalTarball: boolean } {
  const baseName = barePackageName(npmPackage);
  if (source === undefined || source === '') {
    if (kind === 'uninstall') {
      return { arg: baseName, name: baseName, isLocalTarball: false };
    }
    if (kind === 'update') {
      // 更新总是拉该包的最新版本；包名里若带版本范围，更新时去掉它。
      return { arg: baseName, name: baseName, isLocalTarball: false };
    }
    return { arg: npmPackage, name: baseName, isLocalTarball: false };
  }
  if (source.startsWith('-')) {
    throw badSource('安装来源不能以 - 开头');
  }
  if (source.startsWith('http://') || source.startsWith('https://')) {
    let url: URL;
    try {
      url = new URL(source);
    } catch {
      throw badSource('安装来源 URL 无效');
    }
    if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
      throw badSource('仅允许 loopback（127.0.0.1 / [::1] / localhost）的 HTTP tarball 来源');
    }
    if (url.username !== '' || url.password !== '') {
      throw badSource('安装来源 URL 不得包含凭据');
    }
    return { arg: url.toString(), name: baseName, isLocalTarball: false };
  }
  if (PACKAGE_NAME.test(source) || /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*@[0-9A-Za-z.*^~>=<|+\- ]{1,80}$/.test(source)) {
    return { arg: source, name: barePackageName(source), isLocalTarball: false };
  }
  // 其余一律当作本地 tarball 路径处理：必须是绝对路径、在 AGKER_HOME 内、存在且是 .tgz 文件。
  if (!/^([A-Za-z]:[\\/]|[\\/])/.test(source)) {
    throw badSource('本地 tarball 必须是绝对路径，且位于 AGKER_HOME 内');
  }
  if (!/\.tgz$/i.test(source)) {
    throw badSource('本地安装来源必须是 .tgz 打包文件');
  }
  let resolved: string;
  try {
    resolved = assertWithin(home, resolve(source));
  } catch {
    throw badSource('本地 tarball 必须位于 AGKER_HOME 内');
  }
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(resolved);
  } catch {
    throw badSource('本地 tarball 不存在或不可读');
  }
  if (!stat.isFile()) {
    throw badSource('本地 tarball 不是文件');
  }
  const manifest = readTarballName(resolved);
  const name = manifest ?? baseName;
  return { arg: resolved, name, isLocalTarball: true };
}

function badSource(message: string): AgkerError {
  return new AgkerError('AGKER_HTTP_BAD_REQUEST', message, {
    hint: '只使用包名、AGKER_HOME 内的 .tgz 文件，或 loopback HTTP(S) tarball URL。',
  });
}

/** 从 .tgz 里读 package.json 的 name（用于卸载时定位已安装的包目录）。读不出就用 Agent 的 npm 包名。 */
function readTarballName(tarball: string): string | null {
  try {
    const tar = gunzipSync(readFileSync(tarball));
    let offset = 0;
    while (offset + 512 <= tar.length) {
      const header = tar.subarray(offset, offset + 512);
      if (header.every((byte) => byte === 0)) {
        break;
      }
      const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
      const sizeText = header.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim();
      const size = Number.parseInt(sizeText === '' ? '0' : sizeText, 8);
      const dataStart = offset + 512;
      if (!Number.isFinite(size) || size < 0 || dataStart + size > tar.length) {
        break;
      }
      if (rawName === 'package/package.json' || rawName === './package/package.json') {
        const parsed = JSON.parse(tar.subarray(dataStart, dataStart + size).toString('utf8')) as { name?: unknown };
        return typeof parsed.name === 'string' && PACKAGE_NAME.test(parsed.name) ? parsed.name : null;
      }
      offset = dataStart + Math.ceil(size / 512) * 512;
    }
  } catch {
    return null;
  }
  return null;
}

function barePackageName(spec: string): string {
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/');
    if (slash < 0) {
      return spec;
    }
    const at = spec.indexOf('@', slash);
    return at < 0 ? spec : spec.slice(0, at);
  }
  const at = spec.indexOf('@');
  return at < 0 ? spec : spec.slice(0, at);
}

function resolveRegistry(raw: string | undefined): string | null {
  if (raw === undefined || raw === '') {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AgkerError('AGKER_CONFIG_INVALID', 'registry 不是有效 URL', { hint: '填写形如 http://127.0.0.1:4873 的 registry 地址。' });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AgkerError('AGKER_CONFIG_INVALID', 'registry 仅支持 http/https', { hint: '填写 http(s) registry 地址。' });
  }
  if (url.username !== '' || url.password !== '') {
    throw new AgkerError('AGKER_CONFIG_INVALID', 'registry 不得包含凭据', { hint: '凭据不要写进 registry URL；本版本不保存 registry 凭据。' });
  }
  return url.toString().replace(/\/$/, '');
}

/** 找到配置注入的 npm-cli.js；找不到就失败关闭，绝不改用 PATH 上的系统 npm。 */
export function resolveNpmCli(nodePath: string, npmPath?: string): string {
  const nodeDir = dirname(nodePath);
  // 显式配置了 AGKER_NPM 就以它为准：路径写错必须失败关闭，不能偷偷换用别的 npm。
  const candidates: string[] =
    npmPath !== undefined && npmPath !== ''
      ? [npmPath]
      : [
          join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), // Windows 官方 zip
          join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), // Linux / FPK 内置 node
          join(nodeDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        return resolve(candidate);
      }
    } catch {
      /* try next */
    }
  }
  throw new AgkerError('AGKER_NPM_INSTALL_FAILED', '找不到内置 npm（npm-cli.js）', {
    hint: '确认内置 Node 22 目录完整，或通过 AGKER_NPM 指定 npm-cli.js 的绝对路径。',
    details: { nodePath, tried: candidates },
  });
}

function npmArgs(kind: AgentJobKind, prefix: string, specArg: string, registry: string | null): string[] {
  const base = ['--prefix', prefix, '--no-audit', '--no-fund', '--loglevel', 'http', ...(registry === null ? [] : ['--registry', registry])];
  if (kind === 'uninstall') {
    return ['uninstall', '--global', ...base, specArg];
  }
  if (kind === 'update') {
    return ['install', '--global', '--prefer-online', ...base, specArg];
  }
  return ['install', '--global', ...base, specArg];
}

/** 构造 npm 子进程环境：去掉继承的 npm 配置与 NODE_OPTIONS，注入私有 prefix / cache / npmrc / HOME。 */
function npmEnv(input: { agent: string; prefix: string; home: string; nodePath: string }): NodeJS.ProcessEnv {
  const { agent, prefix, home } = input;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    if (/^npm_config_/i.test(key) || /^npm_/i.test(key) || key === 'NODE_OPTIONS' || key === 'NODE_PATH') {
      continue;
    }
    env[key] = value;
  }
  const privateDir = resolve(home, 'npm', agent);
  mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  const userConfig = join(privateDir, 'npmrc');
  const globalConfig = join(privateDir, 'npmrc-global');
  const cacheDir = resolve(home, 'npm-cache', agent);
  const agentHome = resolve(home, 'agent-home', agent);
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  mkdirSync(agentHome, { recursive: true, mode: 0o700 });
  if (!existsSync(globalConfig)) {
    writeFileSync(globalConfig, '', { mode: 0o600 });
  }
  if (!existsSync(userConfig)) {
    // 私有 npmrc：不读用户 ~/.npmrc；prefix/cache 都在 AGKER_HOME 内。
    writeFileSync(
      userConfig,
      ['audit=false', 'fund=false', 'update-notifier=false', 'progress=false', `prefix=${prefix}`, `cache=${cacheDir}`, ''].join('\n'),
      { mode: 0o600 },
    );
  }
  env['HOME'] = agentHome;
  env['USERPROFILE'] = agentHome;
  env['AGKER_HOME'] = home;
  env['NO_COLOR'] = '1';
  env['CI'] = '1';
  env['npm_config_prefix'] = prefix;
  env['npm_config_cache'] = cacheDir;
  env['npm_config_userconfig'] = userConfig;
  env['npm_config_globalconfig'] = globalConfig;
  env['npm_config_audit'] = 'false';
  env['npm_config_fund'] = 'false';
  env['npm_config_update_notifier'] = 'false';
  env['npm_config_progress'] = 'false';
  const pathParts = [join(prefix, 'bin'), prefix, dirname(input.nodePath), env['PATH'] ?? ''].filter((part) => part !== '');
  env['PATH'] = pathParts.join(delimiter);
  return env;
}

function probeEnv(agent: string, prefix: string, nodePath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^npm_/i.test(key) && key !== 'NODE_OPTIONS') {
      env[key] = value;
    }
  }
  // 配置注入的 node 目录排最前：shim 里写死的 `node` 也必须解析到内置 Node。
  env['PATH'] = [join(prefix, 'bin'), prefix, dirname(nodePath), env['PATH'] ?? ''].filter((part) => part !== '').join(delimiter);
  env['NO_COLOR'] = '1';
  env['CI'] = '1';
  env['AGKER_AGENT'] = agent;
  return env;
}

function readInstalled(prefix: string, packageName: string): InstalledPackage | null {
  const dirs = [join(prefix, 'lib', 'node_modules', packageName), join(prefix, 'node_modules', packageName)];
  for (const dir of dirs) {
    const manifestPath = join(dir, 'package.json');
    let manifest: { name?: unknown; version?: unknown; bin?: unknown };
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown; version?: unknown; bin?: unknown };
    } catch {
      continue;
    }
    const bin = pickBin(manifest.bin, packageName);
    if (bin === null) {
      return { dir, name: packageName, version: String(manifest.version ?? ''), binName: '', binEntry: '' };
    }
    return { dir, name: packageName, version: String(manifest.version ?? ''), binName: bin.name, binEntry: bin.entry };
  }
  return null;
}

function pickBin(bin: unknown, packageName: string): { name: string; entry: string } | null {
  if (typeof bin === 'string') {
    return { name: unscoped(packageName), entry: bin };
  }
  if (typeof bin === 'object' && bin !== null && !Array.isArray(bin)) {
    const entries = Object.entries(bin as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
    if (entries.length === 0) {
      return null;
    }
    const preferred = entries.find(([name]) => name === unscoped(packageName)) ?? entries[0];
    return preferred === undefined ? null : { name: preferred[0], entry: preferred[1] };
  }
  return null;
}

function unscoped(name: string): string {
  const slash = name.indexOf('/');
  return slash < 0 ? name : name.slice(slash + 1);
}

function findShim(prefix: string, installed: InstalledPackage): string | null {
  if (!BIN_NAME.test(installed.binName)) {
    return null;
  }
  const candidates =
    process.platform === 'win32'
      ? [join(prefix, `${installed.binName}.cmd`), join(prefix, `${installed.binName}.ps1`), join(prefix, installed.binName), join(prefix, 'bin', installed.binName)]
      : [join(prefix, 'bin', installed.binName), join(prefix, installed.binName)];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      /* try next */
    }
  }
  return null;
}

/** 真实执行 `<shim> --version`；失败抛错（调用方据此判定不能算成功）。 */
function probeVersion(shim: string, env: NodeJS.ProcessEnv): string {
  if (shim.includes('"')) {
    throw new Error('CLI 路径含引号，拒绝执行');
  }
  const result =
    process.platform === 'win32' && /\.(cmd|bat)$/i.test(shim)
      ? spawnSync(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `""${shim}" --version"`], {
          encoding: 'utf8',
          timeout: VERSION_PROBE_TIMEOUT_MS,
          windowsHide: true,
          windowsVerbatimArguments: true,
          env,
        })
      : spawnSync(shim, ['--version'], { encoding: 'utf8', timeout: VERSION_PROBE_TIMEOUT_MS, windowsHide: true, env });
  if (result.error !== undefined && result.error !== null) {
    throw new Error(`无法执行 ${shim}：${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`退出码 ${String(result.status)}`);
  }
  const text = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  if (text === '') {
    throw new Error('--version 没有输出');
  }
  const firstLine = text.split(/\r?\n/)[0] ?? '';
  return firstLine.trim().slice(0, 128);
}

/** 安全截断 + 脱敏：保留尾部 OUTPUT_TAIL_BYTES 字节，抹掉凭据样式的内容。 */
export function safeTail(text: string): string {
  const redacted = redactSecrets(text);
  if (Buffer.byteLength(redacted, 'utf8') <= OUTPUT_TAIL_BYTES) {
    return redacted;
  }
  let buffer = Buffer.from(redacted, 'utf8');
  buffer = buffer.subarray(buffer.length - OUTPUT_TAIL_BYTES);
  // 截断可能落在多字节字符中间：丢掉开头的续字节（10xxxxxx）。
  let start = 0;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buffer.subarray(start).toString('utf8');
}

export function redactSecrets(text: string): string {
  return text
    .replace(/\/\/[^\s/:@]+:[^\s/@]+@/g, '//***:***@')
    .replace(/(_authToken|_auth|_password)\s*[=:]\s*\S+/gi, '$1=***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
    .replace(/\bnpm_[A-Za-z0-9]{16,}\b/g, 'npm_***')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,})\b/g, '***')
    .replace(/((?:password|passwd|token|secret|apikey|api_key)\s*[=:]\s*)[^\s'"]{4,}/gi, '$1***');
}

function cleanupPrivateNpmState(agent: string, home: string): void {
  for (const relative of [join('npm', agent), join('npm-cache', agent)]) {
    try {
      const target = assertWithin(home, resolve(home, relative));
      rmSync(target, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响卸载结论：npm 的包与 shim 已经确认移除。 */
    }
  }
}


import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { basename, relative, resolve, sep } from 'node:path';
import { AgkerError } from '../../shared/errors.js';
import { assertWithin, resolveWithin } from '../../shared/paths.js';
import type { AgkerDatabase } from '../db/database.js';

const MAX_PREVIEW = 256 * 1024;
const MAX_GIT_OUTPUT = 1024 * 1024;
const MAX_TREE_ENTRIES = 2000;
const MAX_TREE_DEPTH = 20;
const MAX_MCP_LINE = 64 * 1024;
const SKILL_NAME = /^[-\w. ]{1,120}$/u;
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const ENV_ALLOWLIST = ['PATH', 'SystemRoot', 'WINDIR', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'USERPROFILE', 'HOME'];

type Emit = (name: string, kind: string, id: string, payload: unknown) => void;
type Audit = (action: string, subject: string, details?: Record<string, unknown>) => void;
type McpProcess = { child: ChildProcess; buffer: string; timer: NodeJS.Timeout; handshake: boolean; exited: boolean };

export interface CapabilityOptions { db: AgkerDatabase; home: string; now?: () => Date; emit: Emit; audit: Audit; mcpTimeoutMs?: number; gitTimeoutMs?: number }
export interface CapabilityService {
  skillScan(params: Record<string, unknown>): unknown;
  skillList(): unknown[];
  skillBind(params: Record<string, unknown>): unknown;
  skillUnbind(params: Record<string, unknown>): unknown;
  mcpList(): unknown[];
  mcpCreate(params: Record<string, unknown>): unknown;
  mcpUpdate(params: Record<string, unknown>): unknown;
  mcpDelete(params: Record<string, unknown>): unknown;
  mcpStart(params: Record<string, unknown>): unknown;
  mcpStop(params: Record<string, unknown>): unknown;
  mcpTest(params: Record<string, unknown>): unknown;
  mcpBind(params: Record<string, unknown>): unknown;
  mcpUnbind(params: Record<string, unknown>): unknown;
  workspaceRootsList(): unknown[];
  workspaceRootAdd(params: Record<string, unknown>): unknown;
  workspaceRootRemove(params: Record<string, unknown>): unknown;
  projectsList(): unknown[];
  projectAdd(params: Record<string, unknown>): unknown;
  projectRemove(params: Record<string, unknown>): unknown;
  tree(params: Record<string, unknown>): unknown;
  readFile(params: Record<string, unknown>): unknown;
  gitStatus(params: Record<string, unknown>): Promise<unknown>;
  gitDiff(params: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

export function createCapabilityService(options: CapabilityOptions): CapabilityService {
  const now = options.now ?? (() => new Date());
  const home = assertWithin(options.home, options.home);
  const skillsRoot = resolveWithin(home, 'skills');
  const mcpRoot = resolveWithin(home, 'mcp');
  const workspaceRoot = resolveWithin(home, 'workspaces');
  for (const dir of [skillsRoot, mcpRoot, workspaceRoot]) mkdirSync(dir, { recursive: true });
  const processes = new Map<string, McpProcess>();
  const reconciled = options.db.prepare("SELECT id FROM mcp_servers WHERE state IN ('starting','running') AND deleted_at IS NULL").all() as Array<{ id: string }>;
  if (reconciled.length > 0) {
    const at = timestamp();
    options.db.immediate(() => {
      options.db.prepare("UPDATE mcp_servers SET state='failed',enabled=0,error='服务重启时进程已中断，请手动启动',updated_at=? WHERE state IN ('starting','running')").run(at);
      for (const row of reconciled) emit('mcp.changed', 'mcp', row.id, { id: row.id, state: 'failed', reason: 'restart', toolsApproved: false });
    });
  }
  const onProcessExit = (): void => { for (const current of processes.values()) { try { current.child.kill(); } catch { /* already gone */ } } };
  process.once('exit', onProcessExit);

  function fail(code: 'AGKER_HTTP_BAD_REQUEST' | 'AGKER_RESOURCE_REQUIRED' | 'AGKER_STATE_CONFLICT' | 'AGKER_PATH_INVALID' | 'AGKER_PATH_ESCAPE' | 'AGKER_AUTH_FORBIDDEN', message: string, hint: string, details?: Record<string, unknown>): AgkerError {
    return new AgkerError(code, message, { hint, ...(details === undefined ? {} : { details }) });
  }
  function stringParam(params: Record<string, unknown>, key: string): string {
    const value = params[key];
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096) throw fail('AGKER_HTTP_BAD_REQUEST', `${key} 必须是非空字符串`, '检查请求参数后重试。');
    return value;
  }
  function timestamp(): string { return now().toISOString(); }
  function emit(name: string, kind: string, id: string, payload: unknown): void { options.emit(name, kind, id, payload); }
  function audit(action: string, id: string, details: Record<string, unknown> = {}): void { options.audit(action, id, details); }
  /** Shared guards apply on every platform, not only where Windows path semantics happen to reject the segment. */
  function guardRelative(request: string): void {
    if (request.includes('\0')) throw fail('AGKER_PATH_INVALID', '路径含有非法字符（NUL）', '只传工作区内的相对路径。');
    if (request.includes(':')) throw fail('AGKER_PATH_ESCAPE', `拒绝绝对路径、盘符或数据流：${request}`, '只传相对路径；绝对路径与 C: 形式都会被拒绝。');
    for (const segment of request.split(/[\\/]+/)) {
      if (WINDOWS_DEVICE.test(segment)) throw fail('AGKER_PATH_INVALID', `拒绝设备名路径段：${segment}`, '设备名（如 NUL、CON）在 Windows 上会指向设备而不是文件；请改名后再访问。');
    }
  }
  function relWithin(root: string, request: string): string { guardRelative(request); return resolveWithin(root, request); }
  function textField(value: unknown, label: string, max: number): string {
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) throw fail('AGKER_HTTP_BAD_REQUEST', `${label} 必须是 1–${max} 字符的非空文本`, '检查输入长度后重试。');
    return value.trim();
  }

  function skillList(): unknown[] {
    return options.db.prepare(`SELECT s.id,s.name,s.path,s.fingerprint,s.state,s.scanned_at AS scannedAt,
      COALESCE((SELECT json_group_array(a.agent_id) FROM agent_skills a WHERE a.skill_id=s.id AND a.enabled=1),'[]') AS agentsJson
      FROM skills s ORDER BY s.name,s.path`).all().map((row) => {
      const item = row as Record<string, unknown>;
      return { id: item.id, name: item.name, path: item.path, fingerprint: item.fingerprint, state: item.state, scannedAt: item.scannedAt, agents: JSON.parse(String(item.agentsJson)) as string[] };
    });
  }
  function skillScan(params: Record<string, unknown>): unknown {
    const requested = params.path === undefined ? '' : stringParam(params, 'path');
    const scanRoot = relWithin(skillsRoot, requested);
    const entries = readdirNames(scanRoot);
    if (entries.length > MAX_TREE_ENTRIES) throw fail('AGKER_STATE_CONFLICT', `技能扫描目录超过 ${MAX_TREE_ENTRIES} 项上限`, '缩小扫描目录后重试。');
    const skipped: Array<{ path: string; reason: string }> = [];
    const candidates: Array<{ name: string; path: string; fingerprint: string }> = [];
    for (const name of entries) {
      if (name.startsWith('.') || name === 'node_modules') { skipped.push({ path: name, reason: '隐藏目录或依赖目录' }); continue; }
      if (WINDOWS_DEVICE.test(name)) { skipped.push({ path: name, reason: '设备名路径段' }); continue; }
      let candidate: string;
      try { candidate = resolveWithin(scanRoot, name); } catch { skipped.push({ path: name, reason: '符号链接逃逸或越界路径' }); continue; }
      let stats: ReturnType<typeof lstatSync>;
      try { stats = lstatSync(candidate); } catch { skipped.push({ path: name, reason: '无法读取目录项' }); continue; }
      if (!stats.isDirectory() || stats.isSymbolicLink()) { skipped.push({ path: name, reason: '不是普通目录' }); continue; }
      let manifest: string;
      try { manifest = resolveWithin(candidate, 'SKILL.md'); } catch { skipped.push({ path: name, reason: 'SKILL.md 是逃逸符号链接' }); continue; }
      if (!existsSync(manifest)) { skipped.push({ path: name, reason: '缺少 SKILL.md' }); continue; }
      try {
        const statsManifest = lstatSync(manifest);
        if (!statsManifest.isFile() || statsManifest.isSymbolicLink()) throw new Error('not-regular-file');
        const text = readText(manifest, 64 * 1024);
        const declared = skillName(text) ?? name;
        if (!SKILL_NAME.test(declared)) { skipped.push({ path: name, reason: '技能名称不合规' }); continue; }
        candidates.push({ name: declared, path: candidate, fingerprint: createHash('sha256').update(text).digest('hex') });
      } catch { skipped.push({ path: name, reason: 'SKILL.md 不是有效的 UTF-8 文本' }); }
    }
    const counts = new Map<string, number>();
    for (const candidate of candidates) counts.set(candidate.name, (counts.get(candidate.name) ?? 0) + 1);
    const at = timestamp();
    const candidatePaths = new Set(candidates.map((item) => item.path));
    const prefix = scanRoot.endsWith(sep) ? scanRoot : `${scanRoot}${sep}`;
    options.db.immediate(() => {
      for (const candidate of candidates) {
        const state = (counts.get(candidate.name) ?? 0) > 1 ? 'conflict' : 'ready';
        const existing = options.db.prepare('SELECT id FROM skills WHERE path=?').get(candidate.path) as { id: string } | undefined;
        const id = existing?.id ?? randomUUID();
        options.db.prepare(`INSERT INTO skills(id,name,path,fingerprint,state,scanned_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(path) DO UPDATE SET name=excluded.name,fingerprint=excluded.fingerprint,state=excluded.state,scanned_at=excluded.scanned_at,updated_at=excluded.updated_at`)
          .run(id, candidate.name, candidate.path, candidate.fingerprint, state, at, at, at);
        emit('skills.changed', 'skill', id, { id, name: candidate.name, state, path: candidate.path });
      }
      const rows = options.db.prepare('SELECT id,path,state FROM skills').all() as Array<{ id: string; path: string; state: string }>;
      for (const row of rows) {
        if (!row.path.startsWith(prefix) || candidatePaths.has(row.path)) continue;
        if (row.state === 'missing') continue;
        options.db.prepare("UPDATE skills SET state='missing',scanned_at=?,updated_at=? WHERE id=?").run(at, at, row.id);
        emit('skills.changed', 'skill', row.id, { id: row.id, state: 'missing', path: row.path });
      }
    });
    audit('skills.scan', scanRoot, { count: candidates.length, skipped: skipped.length });
    return { items: skillList(), skipped };
  }
  function skillBind(params: Record<string, unknown>): unknown {
    const skillId = stringParam(params, 'skillId'); const agent = stringParam(params, 'agent');
    ensureAgent(agent); ensureSkill(skillId);
    options.db.immediate(() => {
      options.db.prepare('INSERT INTO agent_skills(agent_id,skill_id,enabled,created_at) VALUES(?,?,1,?) ON CONFLICT(agent_id,skill_id) DO UPDATE SET enabled=1').run(agent, skillId, timestamp());
      emit('skills.bound', 'skill', skillId, { skillId, agent, enabled: true });
    });
    audit('skills.bind', skillId, { agent });
    return skillList().find((item) => (item as { id: string }).id === skillId);
  }
  function skillUnbind(params: Record<string, unknown>): unknown {
    const skillId = stringParam(params, 'skillId'); const agent = stringParam(params, 'agent');
    ensureSkill(skillId);
    options.db.immediate(() => {
      options.db.prepare('DELETE FROM agent_skills WHERE skill_id=? AND agent_id=?').run(skillId, agent);
      emit('skills.bound', 'skill', skillId, { skillId, agent, enabled: false });
    });
    audit('skills.unbind', skillId, { agent });
    return { unbound: true, skillId, agent };
  }
  function ensureAgent(agent: string): void { if (!options.db.prepare('SELECT 1 FROM agents WHERE id=?').get(agent)) throw fail('AGKER_RESOURCE_REQUIRED', `Agent ${agent} 不存在`, '刷新 Agent 列表后重试。'); }
  function ensureSkill(id: string): void { if (!options.db.prepare('SELECT 1 FROM skills WHERE id=?').get(id)) throw fail('AGKER_RESOURCE_REQUIRED', '技能不存在', '先在「技能」页扫描目录，再选择技能。'); }

  function mcpList(): unknown[] {
    return options.db.prepare(`SELECT m.id,m.name,m.command,m.args_json AS argsJson,m.cwd,m.enabled,m.state,m.error,m.created_at AS createdAt,m.updated_at AS updatedAt,
      COALESCE((SELECT json_group_array(a.agent_id) FROM agent_mcp a WHERE a.server_id=m.id AND a.enabled=1),'[]') AS agentsJson
      FROM mcp_servers m WHERE m.deleted_at IS NULL ORDER BY m.name,m.id`).all().map((row) => {
      const item = row as Record<string, unknown>;
      return { id: item.id, name: item.name, command: item.command, args: JSON.parse(String(item.argsJson)) as string[], cwd: item.cwd, enabled: Boolean(item.enabled), state: item.state, error: item.error, createdAt: item.createdAt, updatedAt: item.updatedAt, agents: JSON.parse(String(item.agentsJson)) as string[], toolsApproved: false, protocolVerified: item.state === 'running' };
    });
  }
  function mcpScript(args: string[]): string {
    const script = args[0];
    if (script === undefined || script.length === 0) throw fail('AGKER_HTTP_BAD_REQUEST', 'stdio MCP 必须提供脚本路径', '把本地 Node MCP 脚本放入 <AGKER_HOME>/mcp 后再保存。');
    const resolved = relWithin(mcpRoot, script);
    let stats: ReturnType<typeof lstatSync>;
    try { stats = lstatSync(resolved); } catch { throw fail('AGKER_RESOURCE_REQUIRED', 'MCP 脚本不存在', '先把脚本放入 <AGKER_HOME>/mcp 目录，再保存或启动。'); }
    if (!stats.isFile()) throw fail('AGKER_PATH_INVALID', 'MCP 脚本必须是普通文件', '只允许 <AGKER_HOME>/mcp 下的普通 .js/.cjs/.mjs 文件。');
    return resolved;
  }
  function argsParam(params: Record<string, unknown>): string[] {
    const raw = params.args === undefined ? [] : params.args;
    if (!Array.isArray(raw) || raw.length > 32 || raw.some((item) => typeof item !== 'string' || item.length > 1024 || item.includes('\0'))) throw fail('AGKER_HTTP_BAD_REQUEST', 'MCP 参数必须是至多 32 个、每个不超过 1024 字符的字符串数组', '只传入脚本需要的普通参数。');
    return raw as string[];
  }
  function controlledCommand(value: unknown): 'node' {
    if (value === undefined) return 'node';
    if (value === 'node' || value === process.execPath || value === basename(process.execPath)) return 'node';
    throw fail('AGKER_AUTH_FORBIDDEN', 'MCP 只允许受控本地 Node 脚本', '命令固定为运行 Agker 的 Node，脚本必须放在 <AGKER_HOME>/mcp；shell、包管理器与任意外部命令不会被启动。');
  }
  function mcpRow(id: string): Record<string, unknown> {
    const row = options.db.prepare('SELECT * FROM mcp_servers WHERE id=? AND deleted_at IS NULL').get(id) as Record<string, unknown> | undefined;
    if (!row) throw fail('AGKER_RESOURCE_REQUIRED', 'MCP 服务器不存在', '刷新 MCP 列表后重试。');
    return row;
  }
  function mcpById(id: string): unknown { return mcpList().find((item) => (item as { id: string }).id === id) ?? null; }
  function mcpCreate(params: Record<string, unknown>): unknown {
    const name = textField(params.name, 'name', 120);
    const transport = params.transport;
    if (transport !== undefined && transport !== 'stdio') throw fail('AGKER_HTTP_BAD_REQUEST', '当前只支持受控本地 stdio MCP', '本版本不连接远程 HTTP MCP；把本地 Node 脚本放入 <AGKER_HOME>/mcp 后以 stdio 方式登记。');
    const command = controlledCommand(params.command);
    if (params.url !== undefined) throw fail('AGKER_HTTP_BAD_REQUEST', '当前不连接远程 MCP URL', '本版本只启动受控本地 Node stdio 进程。');
    const args = argsParam(params);
    mcpScript(args);
    const id = randomUUID(); const at = timestamp();
    options.db.immediate(() => {
      options.db.prepare("INSERT INTO mcp_servers(id,name,command,args_json,cwd,enabled,state,created_at,updated_at) VALUES(?,?,?,?,?,0,'stopped',?,?)").run(id, name, command, JSON.stringify(args), mcpRoot, at, at);
      emit('mcp.changed', 'mcp', id, { id, action: 'created', name, state: 'stopped' });
    });
    audit('mcp.create', id, { name });
    return mcpById(id);
  }
  function mcpUpdate(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'); const row = mcpRow(id);
    if (row.state === 'running' || row.state === 'starting') throw fail('AGKER_STATE_CONFLICT', 'MCP 正在运行，不能修改启动配置', '先停止该 MCP，再修改名称或参数。');
    if (params.command !== undefined) controlledCommand(params.command);
    if (params.transport !== undefined && params.transport !== 'stdio') throw fail('AGKER_HTTP_BAD_REQUEST', '当前只支持受控本地 stdio MCP', '远程 HTTP MCP 当前不开放。');
    if (params.url !== undefined) throw fail('AGKER_HTTP_BAD_REQUEST', '当前不连接远程 MCP URL', '本版本只启动受控本地 Node stdio 进程。');
    const name = params.name === undefined ? String(row.name) : textField(params.name, 'name', 120);
    const args = params.args === undefined ? JSON.parse(String(row.args_json)) as string[] : argsParam(params);
    mcpScript(args);
    options.db.immediate(() => {
      options.db.prepare('UPDATE mcp_servers SET name=?,args_json=?,updated_at=? WHERE id=?').run(name, JSON.stringify(args), timestamp(), id);
      emit('mcp.changed', 'mcp', id, { id, action: 'updated', name });
    });
    audit('mcp.update', id, { name });
    return mcpById(id);
  }
  function mcpDelete(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'); const row = mcpRow(id);
    if (row.state === 'running' || row.state === 'starting') throw fail('AGKER_STATE_CONFLICT', 'MCP 正在运行，不能删除', '先停止该 MCP，再删除。');
    const at = timestamp();
    options.db.immediate(() => {
      options.db.prepare('UPDATE mcp_servers SET deleted_at=?,enabled=0,updated_at=? WHERE id=?').run(at, at, id);
      emit('mcp.changed', 'mcp', id, { id, action: 'deleted' });
    });
    audit('mcp.delete', id);
    return { deleted: true, id };
  }
  function mcpBind(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'serverId'); const agent = stringParam(params, 'agent');
    mcpRow(id); ensureAgent(agent);
    options.db.immediate(() => {
      options.db.prepare('INSERT INTO agent_mcp(agent_id,server_id,enabled,created_at) VALUES(?,?,1,?) ON CONFLICT(agent_id,server_id) DO UPDATE SET enabled=1').run(agent, id, timestamp());
      emit('mcp.bound', 'mcp', id, { serverId: id, agent, enabled: true });
    });
    audit('mcp.bind', id, { agent });
    return mcpById(id);
  }
  function mcpUnbind(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'serverId'); const agent = stringParam(params, 'agent');
    mcpRow(id);
    options.db.immediate(() => {
      options.db.prepare('DELETE FROM agent_mcp WHERE server_id=? AND agent_id=?').run(id, agent);
      emit('mcp.bound', 'mcp', id, { serverId: id, agent, enabled: false });
    });
    audit('mcp.unbind', id, { agent });
    return { unbound: true, serverId: id, agent };
  }
  function mcpStart(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'); const row = mcpRow(id);
    if (row.state === 'running' || row.state === 'starting') return mcpById(id);
    const args = JSON.parse(String(row.args_json)) as string[];
    const script = mcpScript(args);
    options.db.immediate(() => {
      options.db.prepare("UPDATE mcp_servers SET state='starting',enabled=1,error=NULL,updated_at=? WHERE id=?").run(timestamp(), id);
      emit('mcp.changed', 'mcp', id, { id, state: 'starting', toolsApproved: false });
    });
    // Defer external process creation until the synchronous RPC transaction commits.
    setImmediate(() => {
    const currentRow = options.db.prepare('SELECT state,deleted_at FROM mcp_servers WHERE id=?').get(id) as { state: string; deleted_at: string | null } | undefined;
    if (currentRow?.state !== 'starting' || currentRow.deleted_at !== null) return;
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'production', HOME: mcpRoot };
    for (const key of ENV_ALLOWLIST) { const value = process.env[key]; if (value !== undefined && value !== '') env[key] = value; }
    env['HOME'] = mcpRoot;
    const child = spawn(process.execPath, [script, ...args.slice(1)], { cwd: mcpRoot, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => { failMcp(id, child, 'MCP 初始化超时：进程未在限定时间内返回 initialize 响应'); }, options.mcpTimeoutMs ?? 3000);
    timer.unref();
    const state: McpProcess = { child, buffer: '', timer, handshake: false, exited: false };
    processes.set(id, state);
    child.stdin!.on('error', () => { /* child exited before reading stdin; reported by exit handler */ });
    child.stdout!.on('error', () => { /* reported by exit handler */ });
    child.stderr!.on('error', () => { /* discarded */ });
    child.stderr!.resume();
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      if (processes.get(id) !== state || state.exited) return;
      state.buffer += chunk;
      if (state.buffer.length > MAX_MCP_LINE && !state.buffer.includes('\n')) { failMcp(id, child, 'MCP 输出超过单行上限，未按 JSON-RPC 响应'); return; }
      let index: number;
      while ((index = state.buffer.indexOf('\n')) >= 0) {
        const line = state.buffer.slice(0, index).trim(); state.buffer = state.buffer.slice(index + 1);
        if (line === '') continue;
        let message: { id?: unknown; method?: unknown; result?: unknown; error?: unknown };
        try { message = JSON.parse(line) as typeof message; } catch { failMcp(id, child, 'MCP 返回了非 JSON 行，握手失败'); return; }
        if (state.handshake) continue;
        if (message.id !== 1 || message.method !== undefined) continue;
        if (message.result === undefined) {
          const code = typeof message.error === 'object' && message.error !== null && typeof (message.error as { code?: unknown }).code === 'number' ? (message.error as { code: number }).code : 'unknown';
          failMcp(id, child, `MCP initialize 返回错误（${code}）`); return;
        }
        state.handshake = true;
        try { child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'); } catch { /* exit handler reports */ }
        options.db.immediate(() => {
          options.db.prepare("UPDATE mcp_servers SET state='running',error=NULL,updated_at=? WHERE id=?").run(timestamp(), id);
          emit('mcp.changed', 'mcp', id, { id, state: 'running', protocolVerified: true, toolsApproved: false });
        });
      }
    });
    child.on('error', () => { failMcp(id, child, 'MCP 进程无法启动'); });
    child.on('exit', (code, signal) => {
      state.exited = true;
      if (processes.get(id) !== state) return;
      clearTimeout(state.timer); processes.delete(id);
      const reason = state.handshake ? `MCP 进程已退出（${code ?? signal ?? 'unknown'}）` : `MCP 进程在完成初始化前退出（${code ?? signal ?? 'unknown'}）`;
      options.db.immediate(() => {
        if (state.handshake && code === 0) options.db.prepare("UPDATE mcp_servers SET state='stopped',enabled=0,error=?,updated_at=? WHERE id=?").run(reason, timestamp(), id);
        else options.db.prepare("UPDATE mcp_servers SET state='failed',enabled=0,error=?,updated_at=? WHERE id=?").run(reason, timestamp(), id);
        emit('mcp.changed', 'mcp', id, { id, state: state.handshake && code === 0 ? 'stopped' : 'failed', error: reason, toolsApproved: false });
      });
    });
    try { child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'agker', version: 'v3' } } }) + '\n'); }
    catch { /* stdin error handler / exit handler reports */ }
    });
    audit('mcp.start', id);
    return mcpById(id);
  }
  function failMcp(id: string, child: ChildProcess, message: string): void {
    const state = processes.get(id);
    if (state === undefined || state.child !== child || state.exited) return;
    clearTimeout(state.timer); processes.delete(id);
    try { child.kill(); } catch { /* already gone */ }
    options.db.immediate(() => {
      options.db.prepare("UPDATE mcp_servers SET state='failed',enabled=0,error=?,updated_at=? WHERE id=?").run(message, timestamp(), id);
      emit('mcp.changed', 'mcp', id, { id, state: 'failed', error: message, toolsApproved: false });
    });
  }
  function mcpStop(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'); mcpRow(id);
    const state = processes.get(id);
    if (state !== undefined) {
      clearTimeout(state.timer); processes.delete(id); state.exited = true;
      try { state.child.kill(); } catch { /* already gone */ }
    }
    options.db.immediate(() => {
      options.db.prepare("UPDATE mcp_servers SET state='stopped',enabled=0,error=NULL,updated_at=? WHERE id=?").run(timestamp(), id);
      emit('mcp.changed', 'mcp', id, { id, state: 'stopped', toolsApproved: false });
    });
    audit('mcp.stop', id);
    return mcpById(id);
  }
  function mcpTest(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'); const row = mcpRow(id);
    return { id, state: row.state, protocolVerified: row.state === 'running', toolsApproved: false, note: '仅报告当前进程的握手状态，不会启动进程、列出或调用工具；每次工具调用仍需逐次人工批准。' };
  }

  function workspaceRootsList(): unknown[] { return options.db.prepare("SELECT id,name,path,created_at AS createdAt,updated_at AS updatedAt FROM workspace_roots WHERE deleted_at IS NULL ORDER BY name,id").all(); }
  function rootRow(id: string): { id: string; path: string; name: string } {
    const row = options.db.prepare('SELECT id,path,name FROM workspace_roots WHERE id=? AND deleted_at IS NULL').get(id) as { id: string; path: string; name: string } | undefined;
    if (!row) throw fail('AGKER_RESOURCE_REQUIRED', '工作区根目录不存在', '刷新工作区根目录列表后重试。');
    assertWithin(workspaceRoot, row.path);
    return row;
  }
  function workspaceRootAdd(params: Record<string, unknown>): unknown {
    const requested = stringParam(params, 'path');
    const absolute = relWithin(workspaceRoot, requested);
    let stats: ReturnType<typeof lstatSync>;
    try { stats = lstatSync(absolute); } catch { throw fail('AGKER_RESOURCE_REQUIRED', '工作区目录不存在', '先在 <AGKER_HOME>/workspaces 下创建普通目录，再添加为工作区根。'); }
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw fail('AGKER_PATH_INVALID', '工作区根必须是普通目录', '符号链接、文件与设备不能作为工作区根。');
    const name = params.name === undefined ? basename(absolute) : textField(params.name, 'name', 120);
    const id = randomUUID(); const at = timestamp();
    options.db.immediate(() => {
      options.db.prepare('INSERT INTO workspace_roots(id,path,name,created_at,updated_at) VALUES(?,?,?,?,?)').run(id, absolute, name, at, at);
      emit('workspace.changed', 'workspace', id, { id, action: 'root-added', name });
    });
    audit('workspace.roots.add', id, { name });
    return workspaceRootsList().find((item) => (item as { id: string }).id === id);
  }
  function workspaceRootRemove(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'); const row = rootRow(id);
    if (options.db.prepare('SELECT 1 FROM projects WHERE root_path=? AND deleted_at IS NULL').get(row.path)) throw fail('AGKER_STATE_CONFLICT', '工作区根目录仍被项目使用', '先移除该根目录下的项目，再删除根目录。');
    const at = timestamp();
    options.db.immediate(() => {
      options.db.prepare('UPDATE workspace_roots SET deleted_at=?,updated_at=? WHERE id=?').run(at, at, id);
      emit('workspace.changed', 'workspace', id, { id, action: 'root-removed' });
    });
    audit('workspace.roots.remove', id);
    return { removed: true, id };
  }
  function projectsList(): unknown[] { return options.db.prepare("SELECT id,name,root_path AS rootPath,created_at AS createdAt,updated_at AS updatedAt FROM projects WHERE deleted_at IS NULL ORDER BY name,id").all(); }
  function projectRow(id: string): { id: string; name: string; root_path: string } {
    const row = options.db.prepare('SELECT id,name,root_path FROM projects WHERE id=? AND deleted_at IS NULL').get(id) as { id: string; name: string; root_path: string } | undefined;
    if (!row) throw fail('AGKER_RESOURCE_REQUIRED', '项目不存在', '刷新工作区项目列表后重试。');
    assertWithin(workspaceRoot, row.root_path);
    return row;
  }
  function projectAdd(params: Record<string, unknown>): unknown {
    const name = textField(params.name, 'name', 120);
    let base: string;
    if (typeof params.rootId === 'string' && params.rootId.length > 0) base = rootRow(params.rootId).path; else base = workspaceRoot;
    const requested = params.path === undefined ? '' : typeof params.path === 'string' ? params.path : '';
    const absolute = relWithin(base, requested);
    let stats: ReturnType<typeof lstatSync>;
    try { stats = lstatSync(absolute); } catch { throw fail('AGKER_RESOURCE_REQUIRED', '项目目录不存在', '选择允许根目录下已存在的普通目录。'); }
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw fail('AGKER_PATH_INVALID', '项目目录必须是普通目录', '符号链接、文件与设备不能作为项目目录。');
    const id = randomUUID(); const at = timestamp();
    options.db.immediate(() => {
      options.db.prepare('INSERT INTO projects(id,name,root_path,created_at,updated_at) VALUES(?,?,?,?,?)').run(id, name, absolute, at, at);
      emit('workspace.changed', 'project', id, { id, action: 'project-added', name });
    });
    audit('workspace.projects.add', id, { name });
    return projectsList().find((item) => (item as { id: string }).id === id);
  }
  function projectRemove(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'); projectRow(id);
    const at = timestamp();
    options.db.immediate(() => {
      options.db.prepare('UPDATE projects SET deleted_at=?,updated_at=? WHERE id=?').run(at, at, id);
      emit('workspace.changed', 'project', id, { id, action: 'project-removed' });
    });
    audit('workspace.projects.remove', id);
    return { removed: true, id };
  }
  function projectTarget(params: Record<string, unknown>): { project: { id: string; name: string; root_path: string }; path: string } {
    const project = projectRow(stringParam(params, 'projectId'));
    const requested = params.path === undefined ? '' : stringParam(params, 'path');
    return { project, path: relWithin(project.root_path, requested) };
  }
  function tree(params: Record<string, unknown>): unknown {
    const { path } = projectTarget(params);
    const items: Array<Record<string, unknown>> = [];
    const skipped: Array<{ path: string; reason: string }> = [];
    walkTree(path, '', items, skipped, 0);
    return { items, skipped, truncated: items.length >= MAX_TREE_ENTRIES };
  }
  function walkTree(directory: string, prefix: string, output: Array<Record<string, unknown>>, skipped: Array<{ path: string; reason: string }>, depth: number): void {
    if (depth > MAX_TREE_DEPTH) return;
    for (const name of readdirNames(directory).sort((a, b) => a.localeCompare(b))) {
      if (output.length >= MAX_TREE_ENTRIES) return;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (name === '.git' || name.startsWith('.')) continue;
      if (WINDOWS_DEVICE.test(name)) { skipped.push({ path: rel, reason: '设备名路径段' }); continue; }
      let child: string;
      try { child = resolveWithin(directory, name); } catch { skipped.push({ path: rel, reason: '符号链接逃逸或越界路径' }); continue; }
      let stats: ReturnType<typeof lstatSync>;
      try { stats = lstatSync(child); } catch { skipped.push({ path: rel, reason: '无法读取目录项' }); continue; }
      if (stats.isSymbolicLink()) { skipped.push({ path: rel, reason: '不跟随符号链接' }); continue; }
      if (stats.isDirectory()) {
        output.push({ path: rel, name, kind: 'directory' });
        walkTree(child, rel, output, skipped, depth + 1);
      } else if (stats.isFile()) {
        output.push({ path: rel, name, kind: 'file', size: stats.size });
      } else {
        skipped.push({ path: rel, reason: '不是普通文件或目录' });
      }
    }
  }
  function readFile(params: Record<string, unknown>): unknown {
    const { project, path } = projectTarget(params);
    let stats: ReturnType<typeof lstatSync>;
    try { stats = lstatSync(path); } catch { throw fail('AGKER_RESOURCE_REQUIRED', '文件不存在', '刷新文件树后重试。'); }
    if (!stats.isFile()) throw fail('AGKER_PATH_INVALID', '只允许预览普通文件', '目录、设备与符号链接不能作为文件预览；请选择普通文件。');
    if (stats.size > MAX_PREVIEW) throw fail('AGKER_PATH_INVALID', `文件超过 ${MAX_PREVIEW / 1024} KiB 预览上限`, '改用 Git 差异或本地查看该文件。');
    const data = readFileSync(path);
    if (data.length > MAX_PREVIEW) throw fail('AGKER_PATH_INVALID', `文件超过 ${MAX_PREVIEW / 1024} KiB 预览上限`, '改用 Git 差异或本地查看该文件。');
    if (data.includes(0)) throw fail('AGKER_PATH_INVALID', '二进制文件不提供文本预览', '只预览 UTF-8 文本文件。');
    const text = data.toString('utf8');
    if (text.includes('�')) throw fail('AGKER_PATH_INVALID', '文件不是有效 UTF-8 文本', '只预览 UTF-8 文本文件。');
    return { path: relative(project.root_path, path).split(sep).join('/'), content: text, size: data.length };
  }
  async function gitStatus(params: Record<string, unknown>): Promise<unknown> {
    const { project } = projectTarget(params);
    return git(project.root_path, ['status', '--short', '--untracked-files=all'], 'status');
  }
  async function gitDiff(params: Record<string, unknown>): Promise<unknown> {
    const { project, path } = projectTarget(params);
    const staged = params.staged === true;
    if (params.staged !== undefined && typeof params.staged !== 'boolean') throw fail('AGKER_HTTP_BAD_REQUEST', 'staged 必须是布尔值', '传 true 查看已暂存差异，省略或 false 查看工作区差异。');
    const args = ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color'];
    if (staged) args.push('--cached');
    if (params.path !== undefined && params.path !== '') args.push('--', relative(project.root_path, path).split(sep).join('/'));
    return git(project.root_path, args, 'diff');
  }
  async function git(cwd: string, args: string[], kind: string): Promise<unknown> {
    const env: NodeJS.ProcessEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' };
    for (const key of ENV_ALLOWLIST) { const value = process.env[key]; if (value !== undefined && value !== '') env[key] = value; }
    const timeout = options.gitTimeoutMs ?? 5000;
    const run = (gitArgs: string[]) => new Promise<{ stdout: string; stderr: string }>((resolveResult, rejectResult) => {
      execFile('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', '-c', 'diff.external=', '-c', 'color.ui=false', '--no-pager', ...gitArgs], { cwd, env, timeout, maxBuffer: MAX_GIT_OUTPUT, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
        if (error === null) { resolveResult({ stdout, stderr }); return; }
        const code = (error as NodeJS.ErrnoException).code;
        const execError = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        if (code === 'ENOENT') { rejectResult(fail('AGKER_RESOURCE_REQUIRED', '找不到 git 可执行文件', '确认运行 Agker 的环境已安装 Git 且 PATH 可访问。')); return; }
        if (execError.killed === true || execError.signal) { rejectResult(fail('AGKER_STATE_CONFLICT', 'Git 只读查询超时，已终止子进程', '项目可能过大或磁盘繁忙；稍后重试，或改用文件预览缩小范围。', { kind })); return; }
        if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') { rejectResult(fail('AGKER_STATE_CONFLICT', `Git 输出超过 ${MAX_GIT_OUTPUT / 1024} KiB 上限`, '在 git.diff 中传 path 限定单个文件，或改用本地命令行查看。', { kind })); return; }
        const detail = String(stderr ?? '').slice(0, 512);
        rejectResult(fail('AGKER_HTTP_BAD_REQUEST', detail.length > 0 ? `Git 只读查询失败：${detail.split('\n')[0] ?? ''}` : 'Git 只读查询失败（非零退出）', '确认该项目根目录是本地 Git 仓库且 Git 元数据没有逃逸出项目根目录。', { kind, exitCode: typeof code === 'number' ? code : null }));
      });
    });
    const metadata = await run(['rev-parse', '--show-toplevel', '--absolute-git-dir']);
    const [gitRoot, gitDir] = metadata.stdout.trim().split(/\r?\n/);
    if (!gitRoot || resolve(gitRoot).toLowerCase() !== resolve(cwd).toLowerCase()) throw fail('AGKER_PATH_INVALID', 'Git 命令未运行在登记的项目根目录', '仅允许直接查看登记项目根目录对应的仓库。', { kind });
    if (!gitDir) throw fail('AGKER_PATH_INVALID', 'Git 元数据目录不可用', '确认项目 .git 元数据有效且位于项目根目录内。', { kind });
    assertWithin(cwd, gitDir);
    return { kind, output: (await run(args)).stdout, truncated: false };
  }

  function readdirNames(path: string): string[] {
    try { return readdirSync(path).sort(); } catch { throw fail('AGKER_PATH_INVALID', '无法读取目录', '确认目标目录存在、是普通目录且当前用户有读取权限。'); }
  }
  function readText(path: string, limit: number): string {
    const data = readFileSync(path);
    if (data.length > limit || data.includes(0)) throw new Error('not-text');
    const text = data.toString('utf8');
    if (text.includes('�')) throw new Error('not-utf8');
    return text;
  }
  function skillName(text: string): string | null {
    const match = /^name:\s*(.+?)\s*$/m.exec(text);
    if (!match || match[1] === undefined) return null;
    return match[1].replace(/^['"]|['"]$/g, '');
  }
  async function close(): Promise<void> {
    process.removeListener('exit', onProcessExit);
    for (const [id, state] of processes) {
      clearTimeout(state.timer); state.exited = true; processes.delete(id);
      try { state.child.kill(); } catch { /* already gone */ }
    }
  }
  return { skillScan, skillList, skillBind, skillUnbind, mcpList, mcpCreate, mcpUpdate, mcpDelete, mcpStart, mcpStop, mcpTest, mcpBind, mcpUnbind, workspaceRootsList, workspaceRootAdd, workspaceRootRemove, projectsList, projectAdd, projectRemove, tree, readFile, gitStatus, gitDiff, close };
}

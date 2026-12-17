import { randomUUID } from 'node:crypto';
import { AgkerError } from '../../shared/errors.js';
import type { AgkerDatabase } from '../db/database.js';
import type { TaskStatus } from '../../shared/protocol.js';

export type { TaskStatus };
type Emit = (name: string, taskId: string, payload: unknown) => void;

export class TaskService {
  readonly #db: AgkerDatabase;
  readonly #now: () => Date;
  readonly #emit: Emit;
  constructor(options: { db: AgkerDatabase; emit: Emit; now?: () => Date }) {
    this.#db = options.db; this.#emit = options.emit; this.#now = options.now ?? (() => new Date());
  }

  list(params: Record<string, unknown>): { items: unknown[]; nextCursor: string | null } {
    const status = params.status;
    if (status !== undefined && !isStatus(status)) throw badParams('status 不是有效任务状态');
    const limit = params.limit === undefined ? 50 : params.limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200) throw badParams('limit 必须是 1–200 的整数');
    const cursor = params.cursor === undefined ? null : decodeTaskCursor(params.cursor);
    const rows = this.#db.prepare(`SELECT t.id,t.title,t.requirement,t.status,t.conversation_id AS conversationId,t.revision,t.created_at AS createdAt,t.updated_at AS updatedAt,
      (SELECT COUNT(*) FROM task_approvals a WHERE a.task_id=t.id) AS approvalCount
      FROM tasks t WHERE t.deleted_at IS NULL AND (? IS NULL OR t.status=?)
      AND (? IS NULL OR t.updated_at<? OR (t.updated_at=? AND t.id<?))
      ORDER BY t.updated_at DESC,t.id DESC LIMIT ?`).all(status ?? null, status ?? null, cursor?.at ?? null, cursor?.at ?? null, cursor?.at ?? null, cursor?.id ?? null, limit + 1) as Array<Record<string, unknown>>;
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    const nextCursor = rows.length > limit && last ? Buffer.from(JSON.stringify({ at: last.updatedAt, id: last.id })).toString('base64') : null;
    return { items, nextCursor };
  }

  get(params: Record<string, unknown>): unknown { return this.#get(stringParam(params, 'id')); }

  create(params: Record<string, unknown>): unknown {
    const title = stringParam(params, 'title').trim();
    const requirement = stringParam(params, 'requirement').trim();
    validateTaskText(title, requirement);
    const conversationId = optionalString(params.conversationId);
    if (conversationId) this.#conversation(conversationId);
    const id = randomUUID(); const at = this.#now().toISOString();
    this.#db.prepare('INSERT INTO tasks(id,title,requirement,status,conversation_id,created_at,updated_at) VALUES(?,?,?,\'draft\',?,?,?)').run(id, title, requirement, conversationId, at, at);
    this.#changed(id, 'created');
    return this.#get(id);
  }

  update(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'); const current = this.#task(id);
    if (current.status !== 'draft' && current.status !== 'needs_rework') throw conflict(String(current.status), ['draft','needs_rework']);
    const title = params.title === undefined ? String(current.title) : stringParam(params, 'title').trim();
    const requirement = params.requirement === undefined ? String(current.requirement) : stringParam(params, 'requirement').trim();
    validateTaskText(title, requirement);
    const conversationId = params.conversationId === undefined ? current.conversation_id as string | null : optionalString(params.conversationId);
    if (conversationId) this.#conversation(conversationId);
    const expected = revision(params, Number(current.revision));
    if (expected !== Number(current.revision)) throw revisionConflict(id, expected, Number(current.revision));
    const at = this.#now().toISOString();
    const result = this.#db.prepare('UPDATE tasks SET title=?,requirement=?,conversation_id=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?').run(title, requirement, conversationId, at, id, expected);
    if (Number(result.changes) !== 1) throw revisionConflict(id, expected, Number(current.revision));
    this.#changed(id, 'updated'); return this.#get(id);
  }

  start(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'); const task = this.#task(id);
    if (task.status !== 'draft' && task.status !== 'needs_rework') throw conflict(String(task.status), task.status === 'pending_review' ? ['accepted','needs_rework'] : task.status === 'accepted' ? ['completed'] : []);
    const conversationId = optionalString(params.conversationId) ?? (task.conversation_id as string | null);
    if (!conversationId) throw new AgkerError('AGKER_RESOURCE_REQUIRED', '开始任务前必须关联一个会话', { hint: '先在会话页创建或选择会话，再通过 tasks.start 关联；该方法不会自行执行 Agent。', status: 404 });
    this.#conversation(conversationId);
    const at = this.#now().toISOString();
    // Each chat run starts with a persisted user item. Its sequence, not wall time,
    // distinguishes runs that started before this task execution (even in the same ms).
    const { cursor: runCursor } = this.#db.prepare('SELECT COALESCE(MAX(seq),0) AS cursor FROM chat_items WHERE conversation_id=?').get(conversationId) as { cursor: number };
    this.#db.prepare("UPDATE tasks SET status='in_progress',conversation_id=?,execution_started_at=?,execution_run_cursor=?,revision=revision+1,updated_at=? WHERE id=?").run(conversationId, at, runCursor, at, id);
    this.#changed(id, 'started');
    return { task: this.#get(id), conversationId, execution: 'not_started', hint: '请通过现有 chat RPC 在关联会话中发起执行；tasks.start 只改变任务状态。' };
  }

  submit(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'); const task = this.#task(id);
    if (task.status !== 'in_progress') throw conflict(String(task.status), task.status === 'draft' || task.status === 'needs_rework' ? ['in_progress'] : task.status === 'pending_review' ? ['accepted','needs_rework'] : task.status === 'accepted' ? ['completed'] : []);
    if (!task.conversation_id) throw new AgkerError('AGKER_STATE_CONFLICT', '任务没有关联会话，不能提交审批', { hint: '先用 tasks.start 关联已存在的会话。' });
    this.#conversation(String(task.conversation_id));
    const run = this.#db.prepare(`SELECT r.id FROM chat_items i JOIN chat_runs r ON r.id=i.run_id
      WHERE i.conversation_id=? AND i.seq>? AND i.kind='user' AND r.conversation_id=i.conversation_id
        AND r.state='completed' AND NOT EXISTS(SELECT 1 FROM task_approvals a WHERE a.run_id=r.id)
      ORDER BY i.seq DESC LIMIT 1`).get(String(task.conversation_id), Number(task.execution_run_cursor)) as { id: string } | undefined;
    if (!run) throw new AgkerError('AGKER_TASK_EXECUTION_REQUIRED', '关联会话尚无成功完成的 Agent 回合', { hint: '在关联会话中通过 chat.send 执行并等待成功完成，再提交任务审批。', details: { conversationId: String(task.conversation_id) } });
    const at = this.#now().toISOString(), approvalId = randomUUID();
    this.#db.prepare("INSERT INTO task_approvals(id,task_id,conversation_id,run_id,decision,created_at) VALUES(?,?,?,?, 'pending',?)").run(approvalId, id, String(task.conversation_id), run.id, at);
    this.#db.prepare("UPDATE tasks SET status='pending_review',revision=revision+1,updated_at=? WHERE id=?").run(at, id);
    this.#emit('approval.requested', id, { approvalId, taskId: id, conversationId: task.conversation_id });
    this.#changed(id, 'submitted'); return { task: this.#get(id), approval: this.#approval(approvalId) };
  }

  decide(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'), decision = params.decision;
    if (decision !== 'accept' && decision !== 'needs_rework') throw badParams('decision 必须是 accept 或 needs_rework');
    const task = this.#task(id);
    if (task.status !== 'pending_review') throw conflict(String(task.status), task.status === 'draft' || task.status === 'needs_rework' ? ['in_progress'] : task.status === 'accepted' ? ['completed'] : []);
    const approvalId = stringParam(params, 'approvalId');
    if (params.reason !== undefined && typeof params.reason !== 'string') throw badParams('reason 必须是字符串');
    const reason = typeof params.reason === 'string' ? params.reason.trim() : '';
    if (reason.length > 4096 || reason.includes('\0')) throw badParams('reason 最多 4096 字符且不能包含 NUL');
    if (decision === 'needs_rework' && !reason) throw badParams('要求返工时必须填写 reason');
    const approval = this.#db.prepare("SELECT id FROM task_approvals WHERE task_id=? AND decision='pending'").get(id) as {id: string} | undefined;
    if (approval?.id !== approvalId) throw new AgkerError('AGKER_STATE_CONFLICT', '指定审批不是此任务当前的待处理审批', { hint: '刷新任务详情后再确认当前审批。' });
    const at = this.#now().toISOString(), status: TaskStatus = decision === 'accept' ? 'accepted' : 'needs_rework';
    this.#db.prepare('UPDATE task_approvals SET decision=?,reason=?,decided_at=? WHERE id=? AND decision=\'pending\'').run(status, reason || null, at, approval.id);
    this.#db.prepare('UPDATE tasks SET status=?,revision=revision+1,updated_at=? WHERE id=?').run(status, at, id);
    this.#emit('approval.resolved', id, { approvalId: approval.id, taskId: id, decision: status });
    this.#changed(id, status); return { task: this.#get(id), approval: this.#approval(approval.id) };
  }

  complete(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'), task = this.#task(id);
    if (task.status !== 'accepted') throw conflict(String(task.status), task.status === 'pending_review' ? ['accepted','needs_rework'] : []);
    this.#db.prepare("UPDATE tasks SET status='completed',revision=revision+1,updated_at=? WHERE id=?").run(this.#now().toISOString(), id);
    this.#changed(id, 'completed'); return this.#get(id);
  }

  delete(params: Record<string, unknown>): unknown {
    const id = stringParam(params, 'id'), task = this.#task(id);
    if (task.status !== 'draft' && task.status !== 'completed') throw conflict(String(task.status), task.status === 'accepted' ? ['completed'] : []);
    const at = this.#now().toISOString();
    this.#db.prepare('UPDATE tasks SET deleted_at=?,revision=revision+1,updated_at=? WHERE id=?').run(at, at, id);
    this.#emit('task.state', id, { taskId: id, status: task.status, revision: Number(task.revision) + 1, action: 'deleted' });
    return { deleted: true, id };
  }

  #task(id: string): Record<string, unknown> {
    const row = this.#db.prepare('SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL').get(id) as Record<string, unknown> | undefined;
    if (!row) throw new AgkerError('AGKER_RESOURCE_REQUIRED', '任务不存在或已删除', { hint: '刷新任务列表后重试。', status: 404 });
    return row;
  }
  #get(id: string): unknown {
    const task = this.#task(id);
    const approvals = this.#db.prepare('SELECT id,task_id AS taskId,conversation_id AS conversationId,run_id AS runId,decision,reason,created_at AS createdAt,decided_at AS decidedAt FROM task_approvals WHERE task_id=? ORDER BY created_at,rowid').all(id);
    return { id: task.id, title: task.title, requirement: task.requirement, status: task.status, conversationId: task.conversation_id, revision: task.revision, executionStartedAt: task.execution_started_at, createdAt: task.created_at, updatedAt: task.updated_at, approvals };
  }
  #approval(id: string): unknown { return this.#db.prepare('SELECT id,task_id AS taskId,conversation_id AS conversationId,run_id AS runId,decision,reason,created_at AS createdAt,decided_at AS decidedAt FROM task_approvals WHERE id=?').get(id) ?? null; }
  #conversation(id: string): void {
    if (!this.#db.prepare('SELECT 1 FROM conversations WHERE id=? AND deleted_at IS NULL').get(id)) throw new AgkerError('AGKER_RESOURCE_REQUIRED', '关联会话不存在或已删除', { hint: '从会话列表选择一个有效会话后重试。', status: 404 });
  }
  #changed(id: string, action: string): void { const task = this.#task(id); this.#emit('task.state', id, { taskId: id, status: task.status, revision: task.revision, action }); }
}

function validateTaskText(title: string, requirement: string): void {
  if (!title || !requirement) throw badParams('任务标题和要求不能为空');
  if (title.length > 200 || Buffer.byteLength(requirement, 'utf8') > 32768) throw badParams('任务标题最多 200 字符，要求最多 32 KiB');
}

function decodeTaskCursor(value: unknown): { at: string; id: string } {
  if (typeof value === 'string' && value.length <= 256 && /^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    try {
      const cursor = JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as { at?: unknown; id?: unknown };
      if (typeof cursor?.at === 'string' && typeof cursor.id === 'string') return { at: cursor.at, id: cursor.id };
    } catch { /* report invalid cursor below */ }
  }
  throw badParams('分页游标无效，请从列表第一页重新加载。');
}

function isStatus(value: unknown): value is TaskStatus { return typeof value === 'string' && ['draft','in_progress','pending_review','accepted','needs_rework','completed'].includes(value); }
function stringParam(params: Record<string, unknown>, key: string): string { const value = params[key]; if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw badParams(`${key} 必须是非空字符串`); return value; }
function optionalString(value: unknown): string | null { if (value === undefined || value === null || value === '') return null; if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw badParams('conversationId 必须是非空字符串'); return value; }
function revision(params: Record<string, unknown>, fallback: number): number { const value = params.expectedRevision === undefined ? fallback : params.expectedRevision; if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw badParams('expectedRevision 必须是非负整数'); return value; }
function badParams(message: string): AgkerError { return new AgkerError('AGKER_HTTP_BAD_REQUEST', message, { hint: '检查任务参数后重试。' }); }
function revisionConflict(id: string, expected: number, current: number): AgkerError { return new AgkerError('AGKER_STATE_CONFLICT', '任务已被其他操作修改', { hint: '重新读取任务后再保存。', details: { id, expected, current } }); }
function conflict(status: string, allowed: string[]): AgkerError { return new AgkerError('AGKER_STATE_CONFLICT', `当前任务状态 ${status} 不允许此迁移`, { hint: '刷新任务状态，并仅执行当前状态允许的操作。', details: { status, allowed } }); }

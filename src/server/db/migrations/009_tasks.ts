import type { Migration } from './types.js';

export const tasks: Migration = {
  id: '009_tasks',
  description: '持久任务、会话关联与任务审批',
  up: `
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 200),
      requirement TEXT NOT NULL CHECK(length(trim(requirement)) BETWEEN 1 AND 32768),
      status TEXT NOT NULL CHECK(status IN ('draft','in_progress','pending_review','accepted','needs_rework','completed')) DEFAULT 'draft',
      conversation_id TEXT REFERENCES conversations(id) ON DELETE RESTRICT,
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
      execution_started_at TEXT,
      execution_run_cursor INTEGER CHECK(execution_run_cursor >= 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      CHECK(status='draft' OR (conversation_id IS NOT NULL AND execution_started_at IS NOT NULL AND execution_run_cursor IS NOT NULL))
    ) STRICT;
    CREATE INDEX idx_tasks_board ON tasks(deleted_at,status,updated_at DESC,id);
    CREATE INDEX idx_tasks_conversation ON tasks(conversation_id) WHERE conversation_id IS NOT NULL;
    CREATE TABLE task_approvals (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
      run_id TEXT NOT NULL REFERENCES chat_runs(id) ON DELETE RESTRICT,
      decision TEXT NOT NULL CHECK(decision IN ('pending','accepted','needs_rework')),
      reason TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      CHECK((decision='pending' AND decided_at IS NULL) OR (decision<>'pending' AND decided_at IS NOT NULL)),
      CHECK(decision<>'needs_rework' OR (reason IS NOT NULL AND length(trim(reason))>0))
    ) STRICT;
    CREATE UNIQUE INDEX ux_task_approval_pending ON task_approvals(task_id) WHERE decision='pending';
    CREATE INDEX idx_task_approvals_task ON task_approvals(task_id,created_at DESC);
    CREATE UNIQUE INDEX ux_task_approval_run ON task_approvals(run_id);
  `,
  down: `
    DROP INDEX ux_task_approval_run;
    DROP INDEX idx_task_approvals_task;
    DROP INDEX ux_task_approval_pending;
    DROP TABLE task_approvals;
    DROP INDEX idx_tasks_conversation;
    DROP INDEX idx_tasks_board;
    DROP TABLE tasks;
  `,
};

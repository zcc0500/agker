import type { Migration } from './types.js';

export const squads: Migration = {
  id: '010_squads',
  description: '团队预设、可恢复运行与成员工作项',
  up: `
    CREATE TABLE squads (
      id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 200),
      leader_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
      project_id TEXT, revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
    ) STRICT;
    CREATE TABLE squad_members (
      squad_id TEXT NOT NULL REFERENCES squads(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
      role TEXT NOT NULL CHECK(role IN ('leader','developer','reviewer','custom')),
      capability TEXT NOT NULL CHECK(capability IN ('readOnly','develop')),
      sort_order INTEGER NOT NULL DEFAULT 0 CHECK(sort_order>=0),
      PRIMARY KEY(squad_id,agent_id),
      CHECK(role<>'leader' OR capability='readOnly')
    ) STRICT;
    CREATE UNIQUE INDEX ux_squad_leader ON squad_members(squad_id) WHERE role='leader';
    CREATE INDEX idx_squad_members_order ON squad_members(squad_id,sort_order,agent_id);
    CREATE TABLE squad_runs (
      id TEXT PRIMARY KEY,
      squad_id TEXT NOT NULL REFERENCES squads(id) ON DELETE RESTRICT,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
      state TEXT NOT NULL CHECK(state IN ('queued','running','paused','cancelRequested','cancelled','failed','finished')),
      plan_json TEXT NOT NULL, paused_reason TEXT, error TEXT,
      created_at TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0)
    ) STRICT;
    CREATE INDEX idx_squad_runs_task ON squad_runs(task_id,started_at DESC);
    CREATE TABLE squad_works (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES squad_runs(id) ON DELETE CASCADE,
      member_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
      capability TEXT NOT NULL CHECK(capability IN ('readOnly','develop')),
      state TEXT NOT NULL CHECK(state IN ('queued','starting','running','awaiting','completed','failed','cancelled','closed')),
      brief TEXT NOT NULL CHECK(length(trim(brief)) BETWEEN 1 AND 32768),
      attempt INTEGER NOT NULL DEFAULT 1 CHECK(attempt>=1),
      result_json TEXT, error TEXT, closed_reason TEXT,
      retry_of TEXT REFERENCES squad_works(id) ON DELETE SET NULL,
      delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)),
      created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT,
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0)
    ) STRICT;
    CREATE INDEX idx_squad_works_run ON squad_works(run_id,created_at,id);
    CREATE INDEX idx_squad_works_dispatch ON squad_works(run_id,state,capability,created_at);
  `,
  down: `
    DROP INDEX idx_squad_works_dispatch;
    DROP INDEX idx_squad_works_run;
    DROP TABLE squad_works;
    DROP INDEX idx_squad_runs_task;
    DROP TABLE squad_runs;
    DROP INDEX idx_squad_members_order;
    DROP INDEX ux_squad_leader;
    DROP TABLE squad_members;
    DROP TABLE squads;
  `,
};

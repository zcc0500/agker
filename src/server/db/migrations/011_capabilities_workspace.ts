import type { Migration } from './types.js';

export const capabilitiesWorkspace: Migration = {
  id: '011_capabilities_workspace',
  description: '本地技能、受控 MCP 服务器与项目工作区根目录',
  up: `
    CREATE TABLE skills (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
      fingerprint TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('ready','missing','conflict')),
      scanned_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE agent_skills (
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1)) DEFAULT 1,
      created_at TEXT NOT NULL, PRIMARY KEY(agent_id,skill_id)
    ) STRICT;
    CREATE TABLE mcp_servers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, command TEXT NOT NULL, args_json TEXT NOT NULL DEFAULT '[]',
      cwd TEXT, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)) DEFAULT 0,
      state TEXT NOT NULL CHECK(state IN ('stopped','starting','running','failed')) DEFAULT 'stopped',
      error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
    ) STRICT;
    CREATE TABLE agent_mcp (
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1)) DEFAULT 1,
      created_at TEXT NOT NULL, PRIMARY KEY(agent_id,server_id)
    ) STRICT;
    CREATE TABLE workspace_roots (
      id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
    ) STRICT;
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, root_path TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
    ) STRICT;
    CREATE INDEX idx_skills_state ON skills(state,name);
    CREATE INDEX idx_mcp_servers_state ON mcp_servers(deleted_at,state,name);
    CREATE INDEX idx_workspace_roots_active ON workspace_roots(deleted_at,name);
  `,
  down: `
    DROP INDEX idx_workspace_roots_active;
    DROP TABLE projects;
    DROP TABLE workspace_roots;
    DROP TABLE agent_mcp;
    DROP INDEX idx_mcp_servers_state;
    DROP TABLE mcp_servers;
    DROP TABLE agent_skills;
    DROP INDEX idx_skills_state;
    DROP TABLE skills;
  `,
};

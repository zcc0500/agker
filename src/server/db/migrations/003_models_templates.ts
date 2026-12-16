import type { Migration } from './types.js';

export const modelsTemplates: Migration = {
  id: '003_models_templates',
  description: '模型服务商、加密密钥、Agent 路由与模板多绑定',
  up: `
    CREATE TABLE model_providers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('openai-chat','openai-responses','anthropic')),
      base_url TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)) DEFAULT 1,
      last_test_at TEXT, last_test_ok INTEGER CHECK(last_test_ok IN (0,1)), last_test_ms INTEGER, last_test_error TEXT,
      revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
    ) STRICT;
    CREATE UNIQUE INDEX ux_providers_name ON model_providers(name) WHERE deleted_at IS NULL;
    CREATE TABLE provider_models (
      id TEXT PRIMARY KEY, provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL, display_name TEXT NOT NULL DEFAULT '', source TEXT NOT NULL CHECK(source IN ('auto','manual')),
      created_at TEXT NOT NULL, UNIQUE(provider_id,model_id)
    ) STRICT;
    CREATE INDEX idx_provider_models_provider ON provider_models(provider_id);
    CREATE TABLE provider_secrets (
      provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
      field TEXT NOT NULL CHECK(field='apiKey'), cipher BLOB NOT NULL, iv BLOB NOT NULL, tag BLOB NOT NULL,
      key_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, PRIMARY KEY(provider_id,field)
    ) STRICT;
    CREATE TABLE templates (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, builtin INTEGER NOT NULL CHECK(builtin IN (0,1)) DEFAULT 0,
      based_on TEXT REFERENCES templates(id) ON DELETE SET NULL, role TEXT NOT NULL, system_prompt TEXT NOT NULL,
      capability TEXT NOT NULL CHECK(capability IN ('readOnly','develop')) DEFAULT 'develop',
      tool_groups_json TEXT NOT NULL DEFAULT '[]', model_tier TEXT,
      revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
    ) STRICT;
    INSERT INTO templates(id,name,builtin,role,system_prompt,capability,created_at,updated_at) VALUES
      ('builtin-explorer','探索',1,'explorer','只读调查，记录证据和未知项。','readOnly',strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      ('builtin-implementer','实现',1,'implementer','按工作要求实现并验证，不扩大改动范围。','develop',strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      ('builtin-reviewer','审查',1,'reviewer','只读审查改动，分别报告缺陷与未验证项。','readOnly',strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
    CREATE TABLE agents (
      id TEXT PRIMARY KEY, display_name TEXT NOT NULL, npm_package TEXT NOT NULL,
      install_prefix TEXT NOT NULL, cli_path TEXT, default_template_id TEXT REFERENCES templates(id) ON DELETE SET NULL,
      install_state TEXT NOT NULL CHECK(install_state IN ('missing','installed','failed')) DEFAULT 'missing',
      ready_state TEXT NOT NULL CHECK(ready_state IN ('missing','installed','unauthenticated','ready','unknown')) DEFAULT 'missing',
      version TEXT, detected_at TEXT, last_error TEXT, updated_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO agents(id,display_name,npm_package,install_prefix,updated_at) VALUES
      ('claude','Claude Code','@anthropic-ai/claude-code','',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      ('codex','Codex','@openai/codex','',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      ('opencode','OpenCode','opencode-ai','',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
    CREATE TABLE agent_routes (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      provider_id TEXT REFERENCES model_providers(id) ON DELETE RESTRICT,
      model_id TEXT, source TEXT NOT NULL CHECK(source IN ('manual','templateDefault')),
      revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL,
      CHECK((provider_id IS NULL) = (model_id IS NULL))
    ) STRICT;
    CREATE INDEX idx_routes_provider ON agent_routes(provider_id);
    CREATE TABLE agent_template_bindings (
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      template_id TEXT NOT NULL REFERENCES templates(id) ON DELETE RESTRICT,
      is_default INTEGER NOT NULL CHECK(is_default IN (0,1)) DEFAULT 0, created_at TEXT NOT NULL,
      PRIMARY KEY(agent_id,template_id)
    ) STRICT;
    CREATE UNIQUE INDEX ux_template_default ON agent_template_bindings(agent_id) WHERE is_default=1;
    CREATE INDEX idx_template_bindings_template ON agent_template_bindings(template_id);
    CREATE TABLE agent_jobs (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('install','update','uninstall')),
      state TEXT NOT NULL CHECK(state IN ('queued','running','succeeded','failed')),
      progress_json TEXT NOT NULL DEFAULT '{}', output_tail TEXT NOT NULL DEFAULT '',
      error_code TEXT, error_message TEXT, started_at TEXT, finished_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX idx_agent_jobs_created ON agent_jobs(created_at DESC);
    CREATE TABLE provider_jobs (
      id TEXT PRIMARY KEY, provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('test','models')), state TEXT NOT NULL CHECK(state IN ('queued','running','succeeded','failed')),
      result_json TEXT, error_code TEXT, error_message TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX idx_provider_jobs_created ON provider_jobs(created_at DESC);
  `,
  down: `
    DROP TABLE provider_jobs;
    DROP TABLE agent_jobs;
    DROP TABLE agent_template_bindings;
    DROP TABLE templates;
    DROP TABLE agent_routes;
    DROP TABLE agents;
    DROP TABLE provider_secrets;
    DROP TABLE provider_models;
    DROP TABLE model_providers;
  `,
};

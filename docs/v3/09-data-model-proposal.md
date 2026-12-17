# 09 数据模型扩展草图（现状 / 提案）

> 状态标注同 `06`：**现状** = 已在迁移里；**提案** = 待实现，字段未定稿前不进迁移。
> 基座原则不变：**不预埋未定型业务表**（`docs/v3/02-data-model.md` §「表清单」），每个领域自己加迁移并在 `02` 登记。
>
> 一句话：本文件是「表怎么建、事务怎么切、索引怎么给」的施工图；标注为现状的表已由迁移创建。
> 当前现状包括基础表、M1/M2 表与 `007_conversations` / `008_events_outbox` 会话事件表。

## 0. 现状（可验证）

| 表 | 迁移 | 状态 | 说明 |
|---|---|---|---|
| `schema_migrations` | 迁移器自建 | 现状 | `version / id / description / checksum / applied_at` |
| `app_meta` | `001_init` | 现状 | `key / value / updated_at`，已写入 `schema_owner=agker-v3` |
| `settings` / `settings_group_meta` / `auth_secrets` / `sessions` / `events` / `mutation_receipts` / `audit_log` | `002_settings` | 现状 | M1 口令、设备会话、事件、幂等与审计 |
| `model_providers` / `provider_models` / `provider_secrets` / `provider_jobs` | `003_models_templates` | 现状 | 服务商、加密密钥、模型目录与异步探测 job |
| `agents` / `agent_routes` / `templates` / `agent_template_bindings` | `003_models_templates` | 现状 | Agent 状态、路由、模板多绑定 |
| `agent_jobs` | `003_models_templates` | 现状 | npm 安装/更新/卸载 job：`state`、`progress_json`、`output_tail`、错误码与起止时间 |
| `conversations` / `conversation_stages` / `chat_runs` / `chat_items` / `chat_queue` | `007_conversations` | 现状（M3） | 会话元数据、路由 pin、运行状态、消息投影与有界队列 |
| `outbox` | `008_events_outbox` | 现状（M3） | 事件广播待办；事件本身与幂等回执沿用 `002_settings` 表 |
| `tasks` / `task_approvals` | `009_tasks` | 现状（M4 后端切片） | 任务状态、会话关联与单一待审批记录；迁移版本 6 |
| `squads` / `squad_members` / `squad_runs` / `squad_works` | `010_squads` | 现状（M5） | 迁移版本 7 |
| `skills` / `agent_skills` / `mcp_servers` / `agent_mcp` / `workspace_roots` / `projects` | `011_capabilities_workspace` | 现状（M6） | 本地技能目录指纹、受控 MCP stdio 进程状态/绑定、工作区根/项目；迁移版本 8 |

迁移接口与事务规则以 `docs/v3/02-data-model.md` 为准（`STRICT` 表、`BEGIN IMMEDIATE`、SAVEPOINT 嵌套、
checksum 校验、`AGKER_DB_SCHEMA_AHEAD` 拒绝降级）。`migrate()` / `rollback()` / `schemaStatus()`
在 `src/server/db/migrations.ts:43,97,134`。

## 1. 通用约定（提案，但一经落地即为硬规则）

| 约定 | 取值 |
|---|---|
| 表 | 一律 `STRICT`；布尔用 `INTEGER CHECK (x IN (0,1))`；枚举用 `TEXT CHECK (x IN (...))` |
| 主键 | `TEXT`，服务端 `crypto.randomUUID()`；不使用自增整数做主键（便于跨端/导入导出） |
| 时间 | `TEXT` ISO-8601 UTC，`strftime('%Y-%m-%dT%H:%M:%fZ','now')` 毫秒精度 |
| 软删除 | 只有「用户可见对象」（会话、任务、项目、服务商、模板）用 `deleted_at`；事件与审计**永不删** |
| 版本 | 需要并发保护的聚合带 `revision INTEGER NOT NULL DEFAULT 0`，`UPDATE ... WHERE id=? AND revision=?`，影响 0 行 → `AGKER_STATE_CONFLICT` |
| 外键 | `PRAGMA foreign_keys=ON`（基座已开）；删除策略显式写 `ON DELETE RESTRICT/CASCADE`，不靠默认 |
| 迁移编号 | 按领域分文件、只追加，**编号即应用顺序**（版本 = 下标 + 1，见 `02`）。已落地：`002_settings`、`003_models_templates`（服务商/路由/Agent/模板/job）；后续按实际顺序追加，不复用已发布编号 |
| 每个迁移 | 必须给真实可执行的 `down`；新增索引/表一律可逆（删表/删索引） |

**为什么分领域文件**：v1/v2 的教训是「字段未定型的表进了迁移就改不了」。按领域切分后，单个模块的改动只影响自己的迁移，
回滚时能整块撤销。

## 2. 设置、认证与幂等

### 2.1 `settings`（提案，`002_settings`）

```sql
CREATE TABLE settings (
  key         TEXT PRIMARY KEY,            -- 扁平键：'appearance.theme'、'security.approval.default'
  value_json  TEXT NOT NULL,               -- JSON 标量/对象；null 用 'null'
  effect      TEXT NOT NULL CHECK (effect IN ('immediate','newSession','nextStart')),
  updated_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL DEFAULT 'owner'
) STRICT;

CREATE TABLE settings_group_meta (          -- 「本组有 N 项自定义」与分组默认值
  group_id    TEXT PRIMARY KEY,             -- 'providers' / 'routing' / ... / 'appearance'
  defaults_json TEXT NOT NULL,
  updated_at  TEXT NOT NULL
) STRICT;
```

- **不建 `settings` 的宽表**（一列一个设置）：加设置项就要迁移。键值 + JSON 使新增设置零迁移。
- 「恢复本组默认」= 删除该组前缀的所有键（或写回 `defaults_json`）。`settings.get` 返回 `source` 与 `effect`。

### 2.2 `auth_secrets` / `sessions`（提案，`002_settings`）

```sql
CREATE TABLE auth_secrets (
  id          TEXT PRIMARY KEY,            -- 'password'（第一版只有一条）
  algo        TEXT NOT NULL,               -- 'scrypt'
  salt        BLOB NOT NULL,
  hash        BLOB NOT NULL,
  params_json TEXT NOT NULL,               -- {N,r,p,keylen}
  updated_at  TEXT NOT NULL
) STRICT;

CREATE TABLE sessions (
  id            TEXT PRIMARY KEY,
  token_hash    BLOB NOT NULL UNIQUE,      -- sha256(token)，明文 token 只在 Set-Cookie 出现一次
  device_label  TEXT NOT NULL DEFAULT '',
  role          TEXT NOT NULL CHECK (role IN ('owner','viewer')) DEFAULT 'owner',
  created_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  revoked_at    TEXT
) STRICT;
CREATE INDEX idx_sessions_active ON sessions (revoked_at, last_seen_at);
```

### 2.3 `mutation_receipts`（提案，`008_events_outbox` 同批，因为要和事件同事务）

```sql
CREATE TABLE mutation_receipts (
  idempotency_key TEXT PRIMARY KEY,
  method          TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('done')),
  result_json     TEXT NOT NULL,
  created_at      TEXT NOT NULL
) STRICT;
CREATE INDEX idx_receipts_created ON mutation_receipts (created_at);
```

## 3. 服务商、模型与路由

### 3.1 `model_providers` / `provider_models` / `provider_secrets`（提案，`004_providers`）

```sql
CREATE TABLE model_providers (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('openai-chat','openai-responses','anthropic')),
  base_url    TEXT NOT NULL,               -- 归一化后的前缀，不含 /chat/completions
  enabled     INTEGER NOT NULL CHECK (enabled IN (0,1)) DEFAULT 1,
  last_test_at TEXT, last_test_ok INTEGER CHECK (last_test_ok IN (0,1)),
  last_test_ms INTEGER, last_test_error TEXT,
  revision    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL, updated_at TEXT NOT NULL,
  deleted_at  TEXT
) STRICT;
CREATE UNIQUE INDEX ux_providers_name ON model_providers (name) WHERE deleted_at IS NULL;

CREATE TABLE provider_models (
  id          TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
  model_id    TEXT NOT NULL,               -- 上游真实 id
  display_name TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL CHECK (source IN ('auto','manual')),
  raw_json    TEXT,                        -- 拉取时的原始条目（仅诊断用）
  created_at  TEXT NOT NULL,
  UNIQUE (provider_id, model_id)
) STRICT;
CREATE INDEX idx_provider_models_provider ON provider_models (provider_id);

CREATE TABLE provider_secrets (            -- 与 provider 分表：读 provider 永远拿不到密文
  provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
  field       TEXT NOT NULL CHECK (field IN ('apiKey')),
  cipher      BLOB NOT NULL, iv BLOB NOT NULL, tag BLOB NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (provider_id, field)
) STRICT;
```

### 3.2 `agent_routes`（提案，`004_providers`）

```sql
CREATE TABLE agent_routes (
  agent_id    TEXT PRIMARY KEY,            -- 'claude' / 'codex' / 'opencode' / ...（受支持集合由代码常量定义）
  provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE RESTRICT,  -- 被引用禁止删
  model_id    TEXT NOT NULL,               -- 允许不在 provider_models 里（手填）
  source      TEXT NOT NULL CHECK (source IN ('manual','templateDefault')),
  revision    INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL
) STRICT;
```

- `ON DELETE RESTRICT` 就是「被路由引用时禁止删除」的数据库级保证，接口层再给可读错误与引用清单。
- 「切换路由不串上下文」靠 `revision`：回合开始时把 `route_revision` 记进 `chat_runs`，进行中的回合不受后续路由变更影响。

## 4. Agent、模板、技能、MCP

### 4.1 `agents`（现状，`003_models_templates`）

```sql
CREATE TABLE agents (
  id           TEXT PRIMARY KEY,           -- 稳定 slug：'claude'、'codex'、'opencode'
  display_name TEXT NOT NULL,
  npm_package  TEXT NOT NULL,              -- 安装来源；默认包名
  install_prefix TEXT NOT NULL,             -- `<AGKER_HOME>/agents/<id>`（npm --prefix）
  cli_path     TEXT,                        -- 已核验可执行的 CLI shim
  default_template_id TEXT REFERENCES templates(id) ON DELETE SET NULL,
  install_state TEXT NOT NULL CHECK (install_state IN ('missing','installed','failed')) DEFAULT 'missing',
  ready_state   TEXT NOT NULL CHECK (ready_state IN ('missing','installed','unauthenticated','ready','unknown')) DEFAULT 'missing',
  version      TEXT, detected_at TEXT, last_error TEXT,
  updated_at   TEXT NOT NULL
) STRICT;

CREATE TABLE agent_jobs (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('install','update','uninstall')),
  state TEXT NOT NULL CHECK (state IN ('queued','running','succeeded','failed')),
  progress_json TEXT NOT NULL DEFAULT '{}', output_tail TEXT NOT NULL DEFAULT '',
  error_code TEXT, error_message TEXT, started_at TEXT, finished_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_agent_jobs_created ON agent_jobs(created_at DESC);
```

`ready_state='unknown'` 是一等状态：探测失败不能被当成 ready（对应 `08` §3.5）。`agent_jobs.output_tail` 是脱敏并截断后的 npm 输出尾部；重启后遗留的 queued/running 任务标失败并写原因。

### 4.2 `templates` / `agent_template_bindings`（提案）

```sql
CREATE TABLE templates (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  builtin     INTEGER NOT NULL CHECK (builtin IN (0,1)) DEFAULT 0,
  based_on    TEXT REFERENCES templates(id) ON DELETE SET NULL,  -- 复制来源
  role        TEXT NOT NULL,               -- 'explorer' | 'reviewer' | 'implementer' | 'planner' | 'tester' | 'custom'
  system_prompt TEXT NOT NULL,
  capability  TEXT NOT NULL CHECK (capability IN ('readOnly','develop')) DEFAULT 'develop',
  tool_groups_json TEXT NOT NULL DEFAULT '[]',
  model_tier  TEXT,                        -- 'fast' | 'balanced' | 'strong'，只作建议，不绑服务商
  revision    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
) STRICT;

CREATE TABLE agent_template_bindings (
  agent_id    TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  template_id TEXT NOT NULL REFERENCES templates(id) ON DELETE RESTRICT,  -- 被绑定时拒绝删除（接口层给引用清单）
  is_default  INTEGER NOT NULL CHECK (is_default IN (0,1)) DEFAULT 0,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (agent_id, template_id)
) STRICT;
-- 每个 Agent 最多一个默认模板
CREATE UNIQUE INDEX ux_template_default ON agent_template_bindings (agent_id) WHERE is_default = 1;
```

**多模板绑定**是任务书 §1 的硬要求：一个 Agent 可持有多个模板（多行），其中一行 `is_default=1`。

### 4.3 `skills` / `mcp_servers` / 绑定表（现状，`011_capabilities_workspace`）

```sql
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
  id TEXT PRIMARY KEY, name TEXT NOT NULL, command TEXT NOT NULL, args_json TEXT NOT NULL DEFAULT '[]', cwd TEXT,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)) DEFAULT 0,
  state TEXT NOT NULL CHECK(state IN ('stopped','starting','running','failed')) DEFAULT 'stopped',
  error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
) STRICT;
CREATE TABLE agent_mcp (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)) DEFAULT 1,
  created_at TEXT NOT NULL, PRIMARY KEY(agent_id,server_id)
) STRICT;
```

M6 不提供 Git 安装技能、技能市场、MCP HTTP/SSE、远程 URL 或 MCP 密钥传输。只从 `<AGKER_HOME>/skills` 扫描普通目录下的 UTF-8 `SKILL.md`；路径存规范化绝对路径，扫描仅读描述与指纹，不执行技能脚本。MCP command 固定为当前 Node，脚本为 `<AGKER_HOME>/mcp` 下经 `resolveWithin` 校验的普通文件；受限环境运行、启动先记录 `starting`，仅收到匹配 initialize id 的 JSON-RPC 响应后报 `running`。运行进程状态持久化；启动失败/超时/重启均标 `failed`，重启不自动执行副作用。Agent 绑定只是配置，不会授权工具调用；审批仍由独立审批策略逐次判定。

## 5. 会话、消息与事件（核心）

### 5.1 `conversations` / `conversation_stages`（提案，`007_conversations`）

```sql
CREATE TABLE conversations (
  id          TEXT PRIMARY KEY,
  agent_id    TEXT NOT NULL,
  template_id TEXT REFERENCES templates(id) ON DELETE SET NULL,
  project_id  TEXT REFERENCES projects(id) ON DELETE SET NULL,
  title       TEXT NOT NULL DEFAULT '',
  epoch       INTEGER NOT NULL DEFAULT 0,   -- rewind/fork 时 +1（事件里的 epoch）
  revision    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL, last_activity_at TEXT NOT NULL,
  archived_at TEXT, deleted_at TEXT
) STRICT;
CREATE INDEX idx_conversations_activity ON conversations (deleted_at, last_activity_at DESC);

CREATE TABLE conversation_stages (          -- 一次 Agent 进程阶段，可 resume/fork/rewind
  id          TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  epoch       INTEGER NOT NULL,
  provider_session_id TEXT,
  plan_only   INTEGER NOT NULL CHECK (plan_only IN (0,1)) DEFAULT 0,
  exit_code   INTEGER,
  rewound_at  TEXT,
  started_at  TEXT NOT NULL, ended_at TEXT
) STRICT;
CREATE INDEX idx_stages_conversation ON conversation_stages (conversation_id, started_at);
```

### 5.2 `chat_items` / `chat_runs` / `chat_queue`（提案）

```sql
CREATE TABLE chat_runs (                    -- 一次用户→Agent 回合（对应事件 chat.run.state）
  id          TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  stage_id    TEXT REFERENCES conversation_stages(id) ON DELETE SET NULL,
  state       TEXT NOT NULL CHECK (state IN ('queued','running','stopRequested','stopped','failed','completed')),
  route_revision INTEGER,                   -- 回合开始时的 agent_routes.revision
  error_code  TEXT, error_message TEXT,
  started_at  TEXT NOT NULL, ended_at TEXT
) STRICT;
CREATE INDEX idx_runs_conversation ON chat_runs (conversation_id, started_at DESC);
CREATE INDEX idx_runs_active ON chat_runs (state) WHERE state IN ('running','stopRequested');

CREATE TABLE chat_items (                   -- 消息/工具/审批/问题/错误/状态条，同一事件流的一等公民
  id          TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  stage_id    TEXT REFERENCES conversation_stages(id) ON DELETE SET NULL,
  run_id      TEXT REFERENCES chat_runs(id) ON DELETE SET NULL,
  seq         INTEGER NOT NULL,             -- 会话内展示顺序（不是全局事件 seq）
  epoch       INTEGER NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('user','assistant','reasoning','tool','approval','question','error','turn','state','todos')),
  state       TEXT NOT NULL DEFAULT 'final' CHECK (state IN ('streaming','final','failed','superseded')),
  body_json   TEXT NOT NULL,                -- 文本/工具参数/审批选项等
  created_at  TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (conversation_id, seq)
) STRICT;
CREATE INDEX idx_items_conversation ON chat_items (conversation_id, seq);
CREATE INDEX idx_items_run ON chat_items (run_id);

CREATE TABLE chat_queue (                   -- 排队/插入/held；失败回合的消息 held 不丢
  id          TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  text        TEXT NOT NULL,
  mode        TEXT NOT NULL CHECK (mode IN ('queue','steer')),
  state       TEXT NOT NULL CHECK (state IN ('queued','held','sending','sent','cancelled')) DEFAULT 'queued',
  position    INTEGER NOT NULL DEFAULT 0,
  delivery_attempt INTEGER NOT NULL DEFAULT 0,
  error       TEXT,
  created_at  TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_queue_conversation ON chat_queue (conversation_id, state, position);
```

### 5.3 `events` / `outbox`（提案，`008_events_outbox`）

```sql
CREATE TABLE events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,   -- 全局单调，事件信封里的 seq
  name       TEXT NOT NULL,
  aggregate_kind TEXT NOT NULL,
  aggregate_id   TEXT NOT NULL,
  aggregate_seq  INTEGER NOT NULL,
  epoch      INTEGER NOT NULL DEFAULT 0,
  topic      TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX ux_events_agg_seq ON events (aggregate_kind, aggregate_id, epoch, aggregate_seq);
CREATE INDEX idx_events_topic ON events (topic, seq);
CREATE INDEX idx_events_created ON events (created_at);

CREATE TABLE outbox (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,                -- 'provider.test' | 'agent.install' | 'git.snapshot' | ...
  payload_json TEXT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('pending','running','done','failed')) DEFAULT 'pending',
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  run_after  TEXT NOT NULL,                -- 退避
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_outbox_pending ON outbox (state, run_after);
```

写事件的唯一入口（提案）：

```ts
// 必须在同一个 BEGIN IMMEDIATE 事务里调用；返回本次事件的 seq 列表
function emit(tx, name, aggregate, epoch, payload): number[]
```

`aggregate_seq` 由 `(aggregate_kind, aggregate_id, epoch)` 的当前最大值 +1 计算（同事务内串行，不会冲突）。

## 6. 任务与审批

### 6.1 当前已实现：`tasks` / `task_approvals`（`009_tasks`）

M4 最小后端切片新增 `tasks` 与 `task_approvals`。当前任务状态为 `draft`、`in_progress`、`pending_review`、`accepted`、`needs_rework`、`completed`；`conversation_id` 外键保留会话引用，服务层校验新关联的会话未软删，并阻止删除进行中任务的关联会话。审批记录保留每次决定历史，部分唯一索引确保每个任务至多一条 `pending` 审批，`run_id` 全局唯一。任务状态、审批记录、事件/outbox、审计与 mutation receipt 在同一写事务内提交。`tasks.start` 不调用 Agent，只记录开始时间与该会话当时最大 `chat_items.seq`；提交时仅接纳此序号之后发起的已完成且未被用作审批凭据的回合。同一毫秒的旧回合和历次返工回合不会被误用。

本切片尚未实现 `task_attempts`、检查命令门禁、计划审批与 redo/cancel/reopen；下方 `tasks` / `task_attempts` 结构是后续方案，不是当前 schema。

```sql
CREATE TABLE tasks (
  id          TEXT PRIMARY KEY,
  project_id  TEXT REFERENCES projects(id) ON DELETE SET NULL,
  title       TEXT NOT NULL,
  requirement TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('draft','running','review','rework','accepted','cancelled')),
  executor_kind TEXT NOT NULL CHECK (executor_kind IN ('agent','squad')),
  executor_agent_id TEXT, executor_squad_id TEXT,
  plan_json   TEXT, plan_version INTEGER NOT NULL DEFAULT 0,
  worktree_path TEXT, branch TEXT,
  revision    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL, updated_at TEXT NOT NULL,
  submitted_at TEXT, decided_at TEXT, decision_note TEXT,
  deleted_at  TEXT,
  CHECK ((executor_kind='agent' AND executor_agent_id IS NOT NULL) OR (executor_kind='squad' AND executor_squad_id IS NOT NULL))
) STRICT;
CREATE INDEX idx_tasks_board ON tasks (deleted_at, status, updated_at DESC);

CREATE TABLE task_attempts (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL,
  reason     TEXT,                          -- 重做原因
  branch     TEXT, worktree_path TEXT,
  state      TEXT NOT NULL CHECK (state IN ('running','failed','succeeded','cancelled')),
  result_json TEXT, check_output TEXT,
  started_at TEXT NOT NULL, ended_at TEXT,
  UNIQUE (task_id, attempt_no)
) STRICT;
```

`status` 与 `task_attempts.state` 分离：任务可以「本轮失败但整体仍在进行中（下一次尝试）」。

### 6.2 `approvals` / `approval_grants`（提案，`009_approvals`）

```sql
CREATE TABLE approvals (
  id         TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('conversation','task','work')),
  subject_id TEXT NOT NULL,
  run_id     TEXT,                          -- chat_runs.id 或 squad_works.id
  kind       TEXT NOT NULL CHECK (kind IN ('tool','plan','question','secret')),
  request_json TEXT NOT NULL,               -- 工具名/参数摘要/问题与选项
  state      TEXT NOT NULL CHECK (state IN ('pending','allowed','denied','expired','cancelled')) DEFAULT 'pending',
  decision_scope TEXT CHECK (decision_scope IN ('once','run','project','agent')),
  decided_by TEXT, decided_at TEXT, reason TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_approvals_pending ON approvals (state, created_at) WHERE state = 'pending';

CREATE TABLE approval_grants (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  pattern    TEXT NOT NULL,                 -- 规则匹配串（命令前缀/路径前缀/工具名）
  scope      TEXT NOT NULL CHECK (scope IN ('run','project','agent')),
  behavior   TEXT NOT NULL CHECK (behavior IN ('allow','deny')),
  subject_ref TEXT,                         -- 绑定的 project_id / agent_id / run_id
  created_at TEXT NOT NULL, revoked_at TEXT
) STRICT;
```

**默认安全**：没有匹配的 `allow` 授权时，写文件/执行命令/联网一律 `pending` 等人工；`deny` 规则优先于 `allow`。

## 7. 团队（Squad）——现状（`010_squads`，迁移版本 7）

实现使用稳定文本 ID、attempt、错误/结果与 `retry_of`；`runs.plan` 不引入持久表，而由任务/成员/模板投影确定性派生稳定 SHA-256 ID，`runs.list` 直接分页读取 `squad_runs`，重启恢复不依赖事件日志；队长通过数据库 CHECK 强制 `readOnly`，服务层强制恰好一名队长和至少一名 develop 成员。`squad_runs` 的 `cancelRequested` 与 `cancelled` 分开，重启将运行暂停、活动工作失败、未启动工作保留可见待处理状态。可写工作由单进程调度器串行派发，只读工作可并行；实际 Agent CLI 必须通过可注入 `SquadRunner` 提供，默认 runner 显式失败，不伪造成功。

`runs.list` 的分页排序键是 `started_at DESC,id DESC`。**已知性能缺口（本切片不改迁移）**：`010_squads` 只为 `squad_runs(task_id,started_at DESC)` 建了索引，没有覆盖该排序键的索引，`EXPLAIN QUERY PLAN` 显示 `SCAN squad_runs` + `USE TEMP B-TREE FOR ORDER BY`；数据量大时应在后续迁移中补 `(started_at DESC,id DESC,state)` 类索引，而不是在查询层硬撑。目前查询已从参数化常量表达式改为按 status/cursor 的固定 SQL 分支（避免 `(?='' OR state=?)` 彻底阻断索引），但索引缺失时的规划结果同为表扫描 + 临时排序。

```sql
CREATE TABLE squads (                       -- 预设（提案，011_squads）
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  leader_agent_id TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
) STRICT;

CREATE TABLE squad_members (
  squad_id TEXT NOT NULL REFERENCES squads(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  role     TEXT NOT NULL CHECK (role IN ('leader','developer','reviewer','custom')),
  capability TEXT NOT NULL CHECK (capability IN ('readOnly','develop')),
  sort     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (squad_id, agent_id)
) STRICT;

CREATE TABLE squad_runs (                   -- 一次运行
  id TEXT PRIMARY KEY,
  squad_id TEXT REFERENCES squads(id) ON DELETE SET NULL,
  task_id  TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  state    TEXT NOT NULL CHECK (state IN ('queued','running','paused','review','cancelled','failed')),
  paused_reason TEXT,
  plan_json TEXT, delivery_version INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL, ended_at TEXT,
  revision INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX idx_runs_squad ON squad_runs (squad_id, started_at DESC);

CREATE TABLE squad_works (                  -- 队长派给成员的一项工作
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES squad_runs(id) ON DELETE CASCADE,
  member_agent_id TEXT NOT NULL,
  capability TEXT NOT NULL CHECK (capability IN ('readOnly','develop')),
  state TEXT NOT NULL CHECK (state IN ('queued','starting','running','awaiting','completed','failed','cancelled')),
  brief TEXT NOT NULL,
  result_json TEXT, error TEXT,
  delivered INTEGER NOT NULL CHECK (delivered IN (0,1)) DEFAULT 0,
  retry_of TEXT REFERENCES squad_works(id) ON DELETE SET NULL,
  closed_reason TEXT,
  started_at TEXT, ended_at TEXT,
  revision INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX idx_works_run ON squad_works (run_id, state);
CREATE INDEX idx_works_active ON squad_works (state) WHERE state IN ('starting','running');
```

约束（校验放服务层 + 数据库 CHECK 能表达的尽量下推）：

1. 每个 `squads` 必须恰好 1 名 `role='leader' AND capability='readOnly'`，且至少 1 名 `capability='develop'`。
2. `develop` 工作**全局串行**（同一时刻最多 1 个 `state IN ('starting','running')` 且 `capability='develop'`）；
   `readOnly` 可并行。实现为服务层调度 + 唯一索引兜底（见 §10 的 `ux_works_one_develop` 方案说明）。
3. `retry_of` 只能指向 `state IN ('failed','cancelled')` 且未被重试过的工作。

## 8. 工作区与项目（现状，`011_capabilities_workspace`）

```sql
CREATE TABLE projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, root_path TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
) STRICT;
CREATE TABLE workspace_roots (
  id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
) STRICT;
```

`root_path` 与 `workspace_roots.path` 的关系由 `resolveWithin` / `assertWithin`（`src/shared/paths.ts`）在写入和读取前校验；数据库存规范化绝对路径，避免根变更后语义漂移。M6 的目录边界限定在 `<AGKER_HOME>/workspaces`。文件树/预览跳过符号链接、隐藏项与 `.git`；预览限 256 KiB UTF-8 普通文件。Git 子进程使用硬编码 `status --short` / `diff`，只读配置、超时与输出上限固定，禁外部 diff/textconv。

## 9. 审计与运维

```sql
CREATE TABLE audit_log (                    -- 提案，012_audit
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,                      -- 'owner' | 'system' | 'agent:<id>'
  action TEXT NOT NULL,                     -- 'provider.delete' / 'task.accept' / 'settings.secret.set' ...
  subject_kind TEXT, subject_id TEXT,
  detail_json TEXT,                         -- 已脱敏；禁止写入密钥
  session_id TEXT
) STRICT;
CREATE INDEX idx_audit_at ON audit_log (at DESC);
CREATE INDEX idx_audit_action ON audit_log (action, at DESC);

CREATE TABLE server_runs (                  -- 用于重启恢复与诚实标记
  id TEXT PRIMARY KEY, pid INTEGER,
  started_at TEXT NOT NULL, ended_at TEXT,
  exit_reason TEXT CHECK (exit_reason IN ('graceful','crash','unknown'))
) STRICT;
```

`audit_log` **只增不改**；`settings.secret.set` 只记 `providerId` 与 `field`，不记值。

## 10. 索引与查询（必须附 EXPLAIN 证据）

每个引入「非主键过滤/排序」的方法，交付时必须给出：
`EXPLAIN QUERY PLAN <sql>` 的前后对比（无索引 → 有索引），以及至少 1 万行的基准耗时。示例清单：

| 查询 | SQL 形态 | 期望计划 |
|---|---|---|
| 会话列表 | `SELECT id,title,last_activity_at FROM conversations WHERE deleted_at IS NULL ORDER BY last_activity_at DESC LIMIT 50` | `SEARCH conversations USING INDEX idx_conversations_activity`，无 `USE TEMP B-TREE FOR ORDER BY` |
| 会话消息页 | `SELECT * FROM chat_items WHERE conversation_id=? AND seq>? ORDER BY seq LIMIT 100` | `SEARCH chat_items USING INDEX idx_items_conversation` |
| 待批汇总 | `SELECT count(*) FROM approvals WHERE state='pending'` | `SEARCH approvals USING INDEX idx_approvals_pending` |
| 看板 | `SELECT id,status FROM tasks WHERE deleted_at IS NULL AND status=? ORDER BY updated_at DESC LIMIT 50` | 用 `idx_tasks_board` |
| 事件补齐 | `SELECT * FROM events WHERE seq>? AND topic IN (...) ORDER BY seq LIMIT 500` | 主键 `seq` 上扫，必要时 `idx_events_topic` |
| outbox 取活 | `SELECT * FROM outbox WHERE state='pending' AND run_after<=? ORDER BY run_after LIMIT 20` | `idx_outbox_pending` |

关于「同一时刻只允许一个 develop 工作」：SQLite 没有部分唯一索引能表达「按 capability 过滤」，
因此**不在数据库层做全局唯一**，改用「服务层单线程调度 + `BEGIN IMMEDIATE` 内二次确认」，
并用 `idx_works_active` 让确认成本为常数。这一点必须写进实现注释，避免后来者误以为靠索引保证。

## 11. 迁移顺序、回滚与演练

| 顺序 | 迁移 | 依赖 | `down` 内容 |
|---|---|---|---|
| 1 | `002_settings` | 无 | 删 `settings_group_meta`、`settings`、`sessions`、`auth_secrets` |
| 2 | `003_workspace` | 无 | 删 `workspace_roots`、`projects` |
| 3 | `004_providers` | `002` | 删 `agent_routes`、`provider_secrets`、`provider_models`、`model_providers` |
| 4 | `005_agents_templates` | 无 | 删 `agent_template_bindings`、`templates`、`agents` |
| 5 | `006_skills_mcp` | `005` | 删 `agent_mcp`、`mcp_secrets`、`mcp_servers`、`agent_skills`、`skills` |
| 6 | `007_conversations` | `005`、`003` | 删 `chat_queue`、`chat_items`、`chat_runs`、`conversation_stages`、`conversations` |
| 7 | `008_events_outbox` | 无 | 删 `mutation_receipts`、`outbox`、`events` |
| 实际版本 6 | `009_tasks` | `007` | 删 `ux_task_approval_run`、`idx_task_approvals_task`、`ux_task_approval_pending`、`task_approvals`、`idx_tasks_conversation`、`idx_tasks_board`、`tasks` |
| 后续 | 计划审批与 attempts（编号待定） | 任务切片后续扩展 | 落地时追加新迁移，不复用已发布编号 |
| 实际版本 7 | `010_squads` | `003`、`009_tasks` | 删 `squad_works`、索引、`squad_runs`、索引、`squad_members`、索引、`squads` |
| 11 | `012_audit` | 无 | 删 `server_runs`、`audit_log` |

规则：

- 每次发版前在**副本库**上跑「前进到最新 → 回滚到 001 → 再前进到最新」，用 `scripts/smoke-db-paths.mjs` 的同类断言
  加一节 `migrate → rollback → migrate` 的检查（**现状**脚本已覆盖前进/回滚/再前进：见 `docs/v3/02-data-model.md` §迁移接口）。
- 回滚只用于开发与救援；**生产不自动回滚 schema**（避免新数据写进旧结构，`02` 已定）。
- `down` 里禁止 `DROP TABLE IF EXISTS` 以外的“尽力而为”写法；删表顺序必须与建表顺序相反（外键）。

## 12. 数据保留与清理

| 数据 | 保留 | 清理方式 |
|---|---|---|
| `events` | 20,000 条或 7 天 | 启动时 + 每次写入后批量删最早记录（按 `seq`） |
| `mutation_receipts` | 24 小时 | 同上 |
| `audit_log` | 180 天 | 定时任务；删除也要写一条 `audit.cleanup` |
| `chat_items` | 跟随会话 | 会话软删后 30 天物理清理（含 `chat_queue`） |
| `squad_works` / `task_attempts` | 跟随任务 | 同上 |
| 升级备份 | 保留最近 3 份 | `cmd/upgrade_init` 已产生快照（**现状**，见 `04`） |

`VACUUM` 不做自动执行（会长时间锁库）；在「关于与诊断」页提供手动入口并提示影响。

## 13. 状态机（合法迁移表）

### 13.1 会话回合 `chat_runs.state`

| from \ to | queued | running | stopRequested | stopped | failed | completed |
|---|---|---|---|---|---|---|
| queued | — | ✓ | — | ✓（取消） | ✓ | — |
| running | — | — | ✓ | ✓ | ✓ | ✓ |
| stopRequested | — | — | — | ✓ | ✓ | —（先 stop 再 completed 不允许） |
| 终态（stopped/failed/completed） | — | — | — | — | — | — |

「已请求停止」与「已停止」是**两个状态**，UI 必须如实显示（任务书 §3C）。

### 13.2 任务 `tasks.status`

```
draft ──start──> in_progress ──submit(关联 chat run 成功)──> pending_review
pending_review ──accept──> accepted ──complete──> completed
pending_review ──needs_rework(reason)──> needs_rework ──start──> in_progress
```

以上为 `009_tasks` 当前已实现的迁移；`planFirst`、check 命令、cancel/reopen 与 redo 尚未实现。非法迁移返回 `AGKER_STATE_CONFLICT`，`details` 含当前状态与当前阶段可选目标状态（UI 暂未接入）。

### 13.3 团队运行 `squad_runs.state` / 工作 `squad_works.state`

```
run:  queued → running → paused → running
      running/paused → cancelRequested → cancelled
      running → failed → running（重试）→ finished
work: queued → running → completed | failed | awaiting
      failed → 重试生成新 work（retry_of，attempt +1）
      failed/queued/cancelled → closed（必须写原因，结论不冒充成功）
```

**收尾条件**（`runs.finish` 的判定，写死在服务层并有测试）：

```
可收尾 ⇔ 不存在 state IN ('queued','starting','running','awaiting') 的工作
        ∧ 不存在 state='failed' 且 closed_reason IS NULL 的工作
        ∧ （若 task 关联 project 且有 check_cmd）check 最近一次通过
```

只要有一条不满足就 `AGKER_SQUAD_FINISH_BLOCKED`，`details.blockers` 列出每条阻塞项与建议动作。
**不允许**「关闭一个失败工作」被算作「成功」；关闭只解除收尾阻塞，结论仍是失败（审计可见）。

## 14. 与事件/投影的关系

| 原则 | 说明 |
|---|---|
| 投影表 = 真源 | UI 读投影；事件只用于推送增量与重连补齐 |
| 事件在同一事务写入 | 状态变更与事件同时提交，不可能出现「状态变了但没事件」 |
| 不重放副作用 | 重启恢复把无进程的 running 标 `interrupted/failed/paused`，不重发 provider 请求 |
| 事件不可重建投影 | 事件只保留 7 天，**不允许**用事件日志重建投影（`02` §2.2） |
| 事件名与投影字段对齐 | 事件 `payload` 的字段名与本文件列名一致（例如 `chat.run.state.payload.state` 就是 `chat_runs.state`） |

## 15. 落地顺序建议（与 `11-milestones-wbs.md` 对齐）

迁移编号就是落地顺序：

1. `002_settings`（设置 + 认证 + 会话）—— 没有任何前置表，先做它才能设口令进设置。
2. `003_workspace`（允许根 + 项目）—— `007`/`010` 都要外键引用它。
3. `004_providers`（服务商 + 模型 + 密钥 + 路由）。
4. `005_agents_templates`（Agent 状态 + 模板 + 多绑定）。
5. `006_skills_mcp`。
6. `007_conversations` + 7. `008_events_outbox` —— **必须紧邻**：会话没有事件通道就是半成品（有消息不推送）。
8. `009_approvals` → 9. `010_tasks` → 10. `010_squads` → 11. `012_audit`。

其中 `007` 依赖 `005`（`conversations.template_id`）与 `003`（`conversations.project_id`），`010` 依赖 `003`，
`011` 依赖 `005` 与 `010`；这些依赖已在 §11 表里标注。

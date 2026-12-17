# 08 RPC 与事件契约

> 当前实现位于 `src/server/rpc.ts`，agent CLI 生命周期位于 `src/server/agents/manager.ts`。M1 安全/设置、M2 providers/routes/agents/templates、M3 chat 与 M4 任务后端均有服务端实现与契约测试；尚未实现的方法仍为提案，不能据方法表推断产品 UI 已接入。任务切片使用 `draft→in_progress→pending_review→accepted/needs_rework→completed`，`tasks.start` 不启动 Agent，实际执行必须经现有 chat RPC。
> Agents 安装/更新/卸载调用配置注入的 `AGKER_NODE` + `AGKER_NPM`（未设置 npm 时仅按 Node 安装布局查找 npm-cli.js），每 Agent 使用 `<AGKER_HOME>/agents/<id>` 私有 npm prefix；job 持久在 `agent_jobs`，由 `agents.job` 读取。只验证 CLI shim 可执行与 `--version` 成功，登录态固定报 `unauthenticated`，不冒充可对话。
> `providers.test` 当前只请求 loopback `/models`，返回 `probe: "models-catalog"`、`inferenceVerified: false`；这是模型目录/连接探测，不是推理验证。外部地址在本阶段失败关闭。

## 1. 传输与端点

### 1.1 现状（可验证）

| 端点 | 行为 | 证据 |
|---|---|---|
| `GET /health` | 存活/诊断，**永远开放**；返回 `db.journalMode`、`db.schema`、`wsClients` | `src/server/http/server.ts:119-122,170-184` |
| `GET /api/meta` | `version` / `protocol` / `homeSource` / `packaged` / `firstRun` | `src/server/http/server.ts:140-143,186-195` |
| `WS /ws` | `server.ready` → `ping`→`pong`、`echo`→`echo`；未知帧回 `error`（`WS_UNKNOWN_FRAME` / `WS_BAD_FRAME`） | `src/shared/protocol.ts:5-32`；`src/server/ws/hub.ts:95-129` |
| 其他 `GET` | `AGKER_PUBLIC` 静态资源；未配置时内置占位页；否则 404 | `src/server/http/server.ts:145-167` |
| 非 GET/HEAD/POST | 405 | `src/server/http/server.ts:114-117` |
| 访问控制 | 未配口令：仅回环；配了 `AGKER_ACCESS_TOKEN`：必须带 `X-Agker-Token`（常量时间比较） | `src/server/http/guard.ts:32-43` |

### 1.2 提案：两条通道分开

```
命令通道（有副作用，可幂等）     事件通道（只读推送，可重放）
POST /api/rpc                    WS /ws
  { id, method, params,            { type:'hello', protocol, since?, topics? }
    idempotencyKey? }              ← { type:'event', seq, epoch, name, ... }
  → { ok:true, result }            ← { type:'pong' } / { type:'error' }
  → { ok:false, error }            ← { type:'resync-required', reason }
```

选 HTTP 做命令、WS 做事件的理由：

1. 命令天然要**幂等键 + 单事务 + 明确结果**，HTTP 请求/响应最贴合；WS 请求-响应要自己做关联与超时（更易出错）。
2. 事件要求**跨重连补发**，WS 长连接 + 服务端事件日志游标最直接。
3. 打包环境里只需一个 HTTP 服务端 + 一个 WS 升级路径，不引入第二套框架。

约束：

- `POST /api/rpc` 的 `Content-Type` 必须是 `application/json`；请求体上限 **1 MiB**（超限 `AGKER_HTTP_BAD_REQUEST`）。
- 单次 HTTP 请求最多触发**一个写事务**（`BEGIN IMMEDIATE`）。长任务（安装 Agent、测连通）走「先受理返回 `jobId`，事件推进度」。
- 时间一律 ISO-8601 UTC 字符串；ID 一律服务端生成的 `crypto.randomUUID()`。

## 2. 命令信封

### 2.1 请求

```jsonc
{
  "id": "c-9f2b",                       // 客户端生成，仅用于日志关联
  "protocol": 2,                        // 与服务端 protocol 不一致 → 拒绝（AGKER_PROTOCOL_MISMATCH）
  "method": "settings.set",
  "params": { },
  "idempotencyKey": "0f3a…"             // 可选；写命令强烈建议携带（见 §2.4）
}
```

### 2.2 成功响应

```jsonc
{ "id": "c-9f2b", "ok": true, "result": { }, "emitted": [124, 125] }
```

`emitted` 是本次命令产生的事件 `seq` 列表：客户端可据此判断「我的写操作是否已被事件通道确认」，
但**不要**靠它驱动 UI（UI 一律以事件为准，见 §4.1）。

### 2.3 失败响应（统一错误对象）

```jsonc
{
  "id": "c-9f2b",
  "ok": false,
  "error": {
    "code": "AGKER_ROUTE_MISSING",
    "message": "Agent codex 没有模型路由",
    "hint": "去「设置 → 模型路由」为它选一个服务商和模型。",
    "details": { "agent": "codex" }
  }
}
```

- `code` 稳定、机器可读，前端只按 `code` 分支；`message` 给用户看；`hint` 是**下一步动作**。
- 继承基座 `AgkerError`（`src/shared/errors.ts`）的 `{code,message,hint,details}` 形状；新增错误码见 §6。
- 未落地码一律 `AGKER_INTERNAL` + 日志，并且**不透露内部路径与堆栈**。

### 2.4 幂等

| 规则 | 说明 |
|---|---|
| 键 | `idempotencyKey` 由客户端生成（一次用户动作一个键，重试复用同一个键） |
| 存储 | `mutation_receipts(idempotency_key, method, payload_hash, state, result_json, created_at)`，保留 24 小时 |
| 命中 | 相同键 + 相同 `payload_hash` → 返回**原结果**，不重复执行；相同键 + 不同 payload → `AGKER_IDEMPOTENCY_CONFLICT` |
| 例外 | 纯读方法（`*.list`/`*.get`/`*.status`）不要求幂等键 |

依据：`01` §6 P0-5（消息保序不丢不重）、`03` §2.2（`mutation_receipts` 是命令幂等底座）。

### 2.5 分页

列表方法统一支持 `{ limit?: number<=200, cursor?: string }`，返回 `{ items: [], nextCursor: string|null }`。
游标是**服务端不透明串**（内含排序键），客户端不得解析。默认 50。

## 3. 方法表（按域）

> 「事件」列是该方法成功后**必须**产生的事件名（见 §4）。标 `—` 表示不该有事件（纯读）。
> 「权限」列：`public`（`/health` 级）、`session`（需登录会话）、`owner`（第一版所有 session 都是 owner）。

### 3.1 `system` / `auth`

| 方法 | 用途 | 幂等 | 事件 | 权限 |
|---|---|---|---|---|
| `system.hello` | 版本、协议号、`firstRun`、就绪摘要 | 读 | — | public |
| `system.diagnose` | 自检：端口、DB、AGKER_HOME 写权限、Agent CLI、日志路径、内置 node | 读 | — | session |
| `auth.status` | 是否已设口令、当前会话角色、设备列表 | 读 | — | public |
| `auth.password.set` | 首启或改口令（旧口令校验） | 键 | `auth.changed` | public（未设口令时）/ session |
| `auth.login` | 口令 → 设备会话 cookie | 键 | `auth.login` | public |
| `auth.logout` | 撤销当前设备会话 | 键 | `auth.logout` | session |
| `auth.sessions.revoke` | 撤销指定设备 | 键 | `auth.changed` | session |

### 3.2 `settings`

| 方法 | 用途 | 幂等 | 事件 |
|---|---|---|---|
| `settings.get` | 取有效值（含 `source`：`default`/`group`/`user`，以及 `effect`：`immediate`/`newSession`/`nextStart`） | 读 | — |
| `settings.set` | 保存一组键（patch 语义：只改动传入的键） | 键 | `settings.changed` |
| `settings.reset` | 重置一项/一组/全部（`scope=key|group|all`） | 键 | `settings.changed` |
| `settings.secret.set` | 写入密钥（值只在请求体里出现一次） | 键 | `settings.secret.changed`（**不含值**） |
| `settings.secret.clear` | 清除密钥 | 键 | `settings.secret.changed` |
| `settings.export` | 导出配置（**默认脱敏**，密钥只导出 `<<configured>>` 占位） | 读 | — |

**密钥回读禁令**：任何响应、事件、日志、错误 `details`、DOM、`localStorage` 都不得包含密钥明文。
`settings.get` 对密钥键只返回 `{ configured: true, masked: "sk-…1234", updatedAt }`。

### 3.3 `providers`

| 方法 | 用途 | 幂等 | 事件 |
|---|---|---|---|
| `providers.list` | 列表 + 启用状态 + 被引用数 + 最近测试结果 | 读 | — |
| `providers.create` | 新增（`kind` 决定默认 `baseUrl` 与协议，用户只填必要字段） | 键 | `providers.changed` |
| `providers.update` | 改名/改 baseUrl/改 kind/启停 | 键 | `providers.changed` |
| `providers.delete` | 删除；**被路由引用时拒绝**并返回引用清单 | 键 | `providers.changed` |
| `providers.test` | 异步探测 `baseUrl/models`；响应明确标记 `probe=models-catalog` 与 `inferenceVerified=false`，仅用于连接/目录探测，不代表 chat/completions、responses 或 messages 推理可用 | 键 | `providers.test` |
| `providers.fetchModels` | 自动拉取模型列表（失败时明确「手动填写」路径） | 键 | `providers.models` |

### 3.4 `routes`

| 方法 | 用途 | 幂等 | 事件 |
|---|---|---|---|
| `routes.get` | 每个受支持 Agent 一行：`providerId`、`modelId`、来源（模板默认/手动） | 读 | — |
| `routes.set` | 绑定/切换某 Agent 的路由 | 键 | `routes.changed` |

**切换路由不串上下文**：路由变更只影响**新回合**；进行中的回合用旧路由跑完，事件里带 `routeVersion`。

### 3.5 `agents`

| 方法 | 用途 | 幂等 | 事件 |
|---|---|---|---|
| `agents.list` | Agent 名称/版本/安装态/就绪态、私有 prefix/CLI 路径、默认模板、多模板绑定、provider/route 当前状态与最近 job | 读 | — |
| `agents.detect` | 检测私有 prefix 下的 CLI；只有版本命令成功才报 `installed/unauthenticated`，探测失败是 `unknown` | 键 | `agents.changed` |
| `agents.install` / `agents.update` / `agents.uninstall` | 执行配置注入的内置 node/npm，使用 Agent 专属 `<AGKER_HOME>/agents/<id>` prefix；返回 jobId，`agents.job` 读取持久状态/进度/截断输出；成功前核验安装包、CLI shim 与版本 | 键 | `agents.install` / `agents.changed` |
| `agents.setDefaultTemplate` | 设默认模板并同步绑定表、Agent 状态；设置界面可回读 | 键 | `agents.changed` |

`AGKER_NODE` 注入 node 可执行文件；`AGKER_NPM` 可选注入 npm-cli.js，缺省时只按 Node 目录布局查找，不回退到 PATH 上的系统 npm。Agent npm 安装前缀、HOME、npmrc、cache 均在 AGKER_HOME；安装来源限包名、AGKER_HOME 内本地 tarball 或 loopback URL。

`readyState` 取值固定：`missing`（未安装） / `installed`（有二进制） / `unauthenticated`（需登录） / `ready`（可对话） / `unknown`（探测失败，**不得**当成 ready）。

### 3.6 `templates`

| 方法 | 用途 | 幂等 | 事件 |
|---|---|---|---|
| `templates.list` | 内置 + 自定义；每个模板列出被哪些 Agent 绑定 | 读 | — |
| `templates.create` / `templates.update` / `templates.duplicate` / `templates.delete` | 增删改复制（内置模板不可删，可复制） | 键 | `templates.changed` |
| `templates.bind` / `templates.unbind` | **多模板绑定**：一个 Agent 可持有多个模板，其中一个 `isDefault` | 键 | `templates.bound` |

### 3.7 `skills` / `mcp`

| 方法 | 用途 | 幂等 | 事件 |
|---|---|---|---|
| `skills.scan` | 扫描 `<AGKER_HOME>/skills` 本地目录，可用 `path` 限定其下子目录；仅读取普通目录内 UTF-8 `SKILL.md`，跳过隐藏项/依赖/符号链接/二进制/无效项；同名技能标 `conflict` | 键 | `skills.changed` |
| `skills.list` | 已登记技能、指纹、扫描状态与绑定的 Agent | 读 | — |
| `skills.bind` / `skills.unbind` | 绑定到已登记 Agent；幂等绑定/解绑，不执行技能内容 | 键 | `skills.bound` |
| `mcp.list` / `mcp.create` / `mcp.update` / `mcp.delete` | 受控本地 MCP：只允许使用当前 Node 的 stdio 脚本，脚本固定在 `<AGKER_HOME>/mcp`；远程 HTTP、shell、任意可执行文件及危险 node 参数拒绝 | 键 | `mcp.changed` |
| `mcp.start` / `mcp.stop` | 启动受限环境的本地子进程、执行 JSON-RPC initialize 握手或强制停止；启动失败/超时明确记录为 `failed`，重启不自动重放进程 | 键 | `mcp.changed` |
| `mcp.test` | 只读当前状态/握手检查；不发起远端连接、不自动启动、不调用工具 | 读 | — |
| `mcp.bind` / `mcp.unbind` | 分配给已登记 Agent；绑定不启动服务器、不改变任何工具审批 | 键 | `mcp.bound` |

### 3.8 `squads` / `runs`

| 方法 | 用途 | 幂等 | 事件 |
|---|---|---|---|
| `squads.list` / `squads.create` / `squads.update` / `squads.delete` | 团队预设（从已登记 Agent 与模板配置成员；队长只读、至少一名成员可写） | 读/键 | `squads.changed` |
| `runs.plan` | 从持久化任务、团队成员与模板生成可审计的只读规划及稳定 SHA-256 work ID；不创建运行、不启动 Agent，返回 `execution: 'not_started'` | 读 | — |
| `runs.list` | 分页读取持久化运行历史；支持 `status` 过滤，重启后仍可恢复列表快照 | 读 | — |
| `runs.start` | 为进行中任务启动运行；提交规划结果与派工列表，立即返回运行快照 | 键 | `run.state`、`work.state` |
| `runs.pause` / `runs.resume` / `runs.cancel` | 暂停、恢复、请求取消；取消请求与已终止分别可见 | 键 | `run.state` |
| `runs.retryWork` / `runs.closeWork` | 以新稳定 work ID 重试失败项 / 关闭失败或未启动项并写原因 | 键 | `work.state` |
| `runs.finish` | 收尾；幂等，允许清理完未启动/失败项后完成 | 键 | `run.state` |
| `runs.get` | 运行详情（所有 work、attempt、结果、错误与阻塞项） | 读 | — |
| `works.answer` | 回答成员等待问题（当前 runner 扩展点） | 键 | `work.state` |

`runs.plan` 与 `runs.list` 都是读方法（`READ_METHODS`），不要求 `idempotencyKey`、不写 `mutation_receipts`。`runs.list` 使用与其他列表相同的 `{limit?:1..200,cursor?:string,status?:状态}` 分页约定（`nextCursor` 为 base64 的 `{at,id}`，与 `chat.list`/`tasks.list` 一致），按 `started_at DESC,id DESC` 排序；每项含 `plan`（还原的对象）与 `works`（含 `result`/`delivered`/`retryOf`）。`runs.plan` 基于当前任务、团队成员和成员已绑定模板即时生成，不落库；相同持久化输入生成相同 64 位小写十六进制 SHA-256 plan/work ID，并返回 `memberTemplates` 供审计。规划内容显式标记 `readOnly:true` 与 `execution:'not_started'`，只有显式 `runs.start` 才创建运行。HTTP 公共参数永不接受 runner/命令配置（夹带的 `runner`/`command` 等字段被忽略）；开发/测试可通过 `startServer({squadRunner})` 或 `createRpcService({squadRunner})` 注入进程内受控 runner，但仅当监听 host 为 loopback（非 loopback 抛 `AGKER_CONFIG_INVALID`，`server.ts` 与 `rpc.ts` 双重校验）；默认不注入时 runner 失败关闭（工作记为 `failed`，不冒充成功）。

暂停语义（`runs.pause`）：运行状态置 `paused`，正在执行的 work 被 abort 并记为 `failed`（附原因，`delivered=0`），未启动的 work 保持 `queued`；`runs.resume` 后 `queued` 的 work 继续执行，已完成/已失败的不重跑。取消（`runs.cancel`）：`queued` 立即记 `cancelled`，`running` 在 runner 确认停止后才结算，运行先 `cancelRequested` 后 `cancelled`。`runs.finish` 仅在没有 `queued/starting/running/awaiting` 且没有未关闭 `failed` 工作时允许，否则 `AGKER_SQUAD_FINISH_BLOCKED` 并列出阻塞项。

### 3.9 `chat`

| 方法 | 用途 | 幂等 | 事件 |
|---|---|---|---|
| `chat.list` / `chat.create` / `chat.rename` / `chat.delete` | 会话 CRUD | 键 | `chat.changed` |
| `chat.get` | 会话详情 + 最近 N 条（用于首屏，不替代事件） | 读 | — |
| `chat.subscribe` | 从游标补齐历史事件（见 §4.4） | 读 | — |
| `chat.send` | 发送消息（支持 `mode=send|queue|steer`） | 键 | `chat.item.appended`、`chat.run.state` |
| `chat.stop` | 请求停止（先回 `stopRequested`，provider 确认后 `stopped`） | 键 | `chat.run.state` |
| `chat.queue.release` / `chat.queue.cancel` / `chat.queue.move` | 处理 `held`/排队消息 | 键 | `chat.queue.changed` |
| `chat.setModel` / `chat.setTemplate` | 会话级模型/模板切换 | 键 | `chat.changed` |

### 3.10 `approvals`

| 方法 | 用途 | 幂等 | 事件 |
|---|---|---|---|
| `approvals.list` | 待批/待答汇总（对应顶栏「待你处理」） | 读 | — |
| `approvals.respond` | 批准/拒绝/回答。`decision` + `scope: once|run|project|agent` + 可选 `reason` | 键 | `approval.resolved` |
| `approvals.grants.list` / `approvals.grants.revoke` | 查看/撤销已记住的规则 | 读/键 | `approval.grants.changed` |

**硬约束**：批准一次只对**一个具体请求**生效；跨进程/跨子 Agent 不继承（`04` A2）；排队消息永不隐式批准（`04` A1）。

### 3.11 `tasks`

| 方法 | 用途 | 幂等 | 事件 |
|---|---|---|---|
| `tasks.list` / `tasks.get` | 列表支持 `status`、`limit`（1–200）、`cursor`；详情按 `id` 读取审批历史及对应 `runId` | 读 | — |
| `tasks.create` / `tasks.update` | 创建草稿；仅草稿或返工态可编辑并绑定/解绑会话；更新支持 `expectedRevision` | 键 | `task.state` |
| `tasks.start` | 草稿或返工态 → `in_progress`；关联现存会话，返回 `{task, conversationId, execution: 'not_started', hint}`，不启动 Agent | 键 | `task.state` |
| `tasks.submit` | 必须有本次开始后在关联会话中新发起且成功完成的未使用回合；返回 `{task, approval}` | 键 | `approval.requested`、`task.state` |
| `tasks.decide` | 提供 `id` 与当前 `approvalId`，`decision` 为 `accept` 或 `needs_rework`；返工必须提供 `reason` | 键 | `approval.resolved`、`task.state` |
| `tasks.complete` | `accepted → completed` | 键 | `task.state` |
| `tasks.delete` | 仅草稿或已完成任务可软删除，审批历史保留 | 键 | `task.state` |

任务 RPC 仅限 owner，写入另需同源、CSRF 与幂等键。任务及审批、事件/outbox、带设备会话 ID 的审计和幂等回执在一个事务提交；广播在提交后，事件使用 `task:<id>` 主题，不包含标题、要求或返工理由。`in_progress` 表示任务等待执行或提交，不代表 Agent 正在运行；失败回合可经 `chat.send` 重试，进行中的任务会阻止删除其关联会话。当前不实现计划/check_cmd 审批、redo/cancel/reopen。

### 3.12 `workspace` / `audit`

| 方法 | 用途 | 幂等 | 事件 |
|---|---|---|---|
| `workspace.roots.list` / `workspace.roots.add` / `workspace.roots.remove` | 管理 `<AGKER_HOME>/workspaces` 下的工作区根目录；只接纳现存普通目录，删除仍有关联项目的 root 会拒绝 | 读/键 | `workspace.changed` |
| `workspace.projects.list` / `workspace.projects.add` / `workspace.projects.remove` | 项目登记在活动 workspace root 下；移除为软删除，项目路径经 `resolveWithin` 校验 | 读/键 | `workspace.changed` |
| `workspace.tree` / `workspace.readFile` | 只读文件树/UTF-8 预览；跳过隐藏项、`.git`、设备与符号链接；深度 20、树项 2000；文件上限 256 KiB | 读 | — |
| `workspace.git.status` / `workspace.git.diff` | 固定参数调用 Git 只读子命令；要求 Git 根目录精确等于登记项目根，Git 元数据不得越界；无外部 diff/textconv，禁 optional locks；超时 5s、stdout/stderr 上限 1 MiB | 读 | — |
| `audit.list` | 操作审计（分页、可按类型/时间过滤） | 读 | — |

路径越界的错误码与判定规则见 `03-paths-and-home.md`（**现状**，已实现并有测试）。

## 4. 事件通道

### 4.1 事件信封

```jsonc
{
  "type": "event",
  "protocol": 2,
  "seq": 124,                       // 服务端全局单调序号（来自 events.id）
  "at": "2026-01-01T12:00:00.000Z",
  "name": "chat.item.appended",
  "aggregate": { "kind": "conversation", "id": "conv_…" },
  "aggregateSeq": 37,               // 该聚合内的单调序号
  "epoch": 0,                       // 该聚合的"真相代际"，rewind/fork 时 +1
  "topic": "chat:conv_…",           // 订阅过滤用
  "payload": { }
}
```

规则：

1. **UI 只信事件**。命令响应里的 `emitted` 只用于日志与断言；渲染以事件为准（`02` §2.2「投影为真源」）。
2. `seq` **全局单调**、只增不减；服务端启动后从 `events` 表最大 `seq` 继续，不重置。
3. `aggregateSeq` 在聚合内单调，**只在同 `epoch` 内可比**。客户端不得跨聚合推断因果（不做「谁先谁后导致谁」的判定）。
4. `epoch` 变更（rewind/fork/清空重来）表示「换真相」：客户端必须丢弃该聚合在旧 `epoch` 的渲染态并重新 `chat.get`。
5. 事件不可变、不带副作用：任何事件被回放**只能改 UI**，不能再触发命令。

### 4.2 客户端帧

| 帧 | 用途 |
|---|---|
| `{ type:'hello', protocol, since?, topics? }` | 订阅。`since` 为上次收到的最大 `seq`；`topics` 为空表示订阅全部可见聚合 |
| `{ type:'ping' }` | 心跳（服务端已有 `pong`） |
| `{ type:'unsubscribe', topics }` | 取消订阅（可选） |

未知帧 → `error`（`WS_UNKNOWN_FRAME`），保持基座既有行为（fail-closed 可见化）。

### 4.3 服务端帧

| 帧 | 含义 |
|---|---|
| `server.ready`（**现状**） | 连接建立，含 `protocol`/`version`/`startedAt` |
| `event` | 业务事件（§4.1） |
| `pong`（**现状**） | 心跳回应 |
| `error`（**现状**） | 帧级错误；`code` + `message` + `hint?` |
| `resync-required` | 无法从游标补齐（见 §4.4），客户端必须重新拉快照 |
| `server.draining` | 服务端准备重启：客户端应保存草稿并停止写操作 |

### 4.4 顺序与恢复（最关键的一段）

| 场景 | 服务端行为 | 客户端行为 |
|---|---|---|
| 正常在线 | 按 `seq` 升序推送，单连接内严格有序 | 按 `seq` 应用；重复 `seq` 丢弃 |
| 短暂断线（游标仍在窗口内） | `hello.since=N` → 先补发 `events` 中 `seq > N` 的全部事件，再转实时 | 补发期间缓冲区按 `seq` 合并，避免闪烁 |
| 断线过久（游标已被裁掉） | 回 `resync-required{reason:'window-exceeded', snapshot:'chat.get'}` | 丢弃本地事件缓存，重新拉快照，然后以新 `since` 继续 |
| 服务端重启 | `seq` 从库内最大值续；`server.ready.startedAt` 变化 | 不做任何「猜测恢复」，重新 `hello` 补齐 |
| 聚合 `epoch` 变化 | 事件带新 `epoch` | 清空该聚合渲染态，重新拉快照 |
| 事件速率过高 | 合并策略：仅 `chat.item.delta`、`work.state` 的进度类事件可 50 ms 合并；**错误、审批、状态迁移、取消永不合并** | — |

事件保留：`events` 表**保留最近 20,000 条或 7 天**（先到者为准），由启动清理与每次写入后的批量清理执行；
超出窗口只能 `resync-required`。**投影表是真源**，不允许「从事件日志重建投影」（`02` §2.2 第 3 条）。

### 4.5 事件名清单（第一版）

```
server.ready                 （现状）
auth.changed / auth.login / auth.logout
settings.changed / settings.secret.changed
providers.changed / providers.test / providers.models
routes.changed
agents.changed / agents.install
templates.changed / templates.bound
skills.changed / skills.bound
mcp.changed / mcp.test / mcp.bound
squads.changed
run.state / work.state
chat.changed / chat.item.appended / chat.item.delta / chat.item.updated
chat.run.state / chat.queue.changed
approval.requested / approval.resolved / approval.grants.changed
task.state
workspace.changed
```

`chat.run.state` 的 `payload.state` 取值固定为：
`queued | running | stopRequested | stopped | failed | completed`（`stopRequested` 与 `stopped` 必须分开，见任务书 §3C）。

## 5. 鉴权与授权

### 5.1 现状（**不是**最终认证）

| 规则 | 证据 |
|---|---|
| 未配口令 → 仅回环放行；配了 `AGKER_ACCESS_TOKEN` → 必须带 `X-Agker-Token` | `src/server/http/guard.ts:32-43` |
| `/health` 永远开放 | `src/server/http/server.ts:119-122` |
| WS 升级同样过 `authorizeRequest` | `src/server/http/server.ts:61-79` |

风险：这是**单把共享口令**，没有设备身份、没有角色、没有方法级授权（`05b` §2 第 3 条确认 v1 同款问题）。

### 5.2 提案：口令 + 设备会话 + 方法级授权

| 层 | 设计 |
|---|---|
| 口令 | 首启默认引导设置（可跳过，跳过即「仅本机」模式，见下）；`scrypt(N=2^15,r=8,p=1)` + 每口令独立 salt，存 `auth_secrets`；强度下限 8 位 |
| 未设口令（仅本机） | 允许：此时**仅回环**可访问 `/api` 与 `/ws`（与基座现状一致）；设置页与会话页常驻警告；一旦监听非回环地址（`AGKER_HOST=0.0.0.0` 或反代），所有 `/api` 返回 `AGKER_AUTH_REQUIRED` 并提示去设口令（**不允许**无口令对外） |
| 登录 | `auth.login` → 生成 32 字节随机 token，响应 `Set-Cookie: agker_session=<token>; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`（HTTPS 时加 `Secure`）；库里只存 `sha256(token)` |
| 校验 | 每个 `/api/*` 与 `/ws` 握手都校验 cookie；`last_seen_at` 每 5 分钟最多更新一次（避免每次请求写库） |
| CSRF | 写命令要求 `Origin` 与请求 Host 同源（或 `Sec-Fetch-Site: same-origin`）+ `X-Agker-Csrf` 头（值来自 `auth.status` 下发的一次性 token） |
| WS | 升级时校验 cookie；连接内不允许「换身份」；`hello` 携带的 `topics` 会再按会话可见性过滤一次 |
| 授权 | 第一版角色只有 `owner`；`viewer` 预留（只读会话 + 只读工作区）。**socket 通过认证 ≠ 该 socket 上每个方法都被授权**（`02` §2.1 纪律），因此分发器按方法表逐条检查 |
| 本地回环 | 口令已设置后，回环**也要**登录（否则「设了口令」是假的安全感）；只保留 `/health` 与 `auth.status` 免登录 |
| 失效 | 会话过期/被撤销 → `AGKER_AUTH_REQUIRED`；WS 回 `error` 后关闭 |

### 5.3 密钥存储

| 项 | 方案 |
|---|---|
| 加密 | `AES-256-GCM`，每值独立 IV；AAD = `providerId|field`（防止密文跨记录搬运） |
| 主密钥 | `AGKER_HOME/data/secret.key`（`0600`，首次启动生成 32 字节随机）；允许用 `AGKER_SECRET_KEY`（64 hex）覆盖，便于备份迁移 |
| 威胁模型（如实写） | 防「数据库/备份文件被单独拿走」与「误提交」；**不防**同机 root、不防已控制运行用户的攻击者。密钥文件与数据库在同一目录，两者必须一起备份、一起保护 |
| 出口 | 只写不读；`settings.get` 返回 `{configured, masked, updatedAt}`；导出默认脱敏 |

## 6. 错误码（在基座之上新增）

现有：`AGKER_CONFIG_INVALID`、`AGKER_HOME_INVALID`、`AGKER_PATH_INVALID`、`AGKER_PATH_ESCAPE`、
`AGKER_DB_OPEN_FAILED`、`AGKER_DB_SCHEMA_AHEAD`、`AGKER_DB_MIGRATION_FAILED`、`AGKER_HTTP_*`、`AGKER_INTERNAL`
（`src/shared/errors.ts:7-19`）。

提案新增（每码必须配 `hint`）：

| code | HTTP | 出现场景 | hint |
|---|---|---|---|
| `AGKER_PROTOCOL_MISMATCH` | 400 | 客户端 protocol 与服务端不一致 | 刷新页面/升级应用 |
| `AGKER_AUTH_REQUIRED` | 401 | 未登录或会话过期 | 重新登录 |
| `AGKER_AUTH_FORBIDDEN` | 403 | 角色不足 | 联系 owner |
| `AGKER_CSRF_REJECTED` | 403 | 缺 CSRF 头或来源不同源 | 刷新页面后重试 |
| `AGKER_IDEMPOTENCY_CONFLICT` | 409 | 同键不同 payload | 换新键表示这是一次新动作 |
| `AGKER_ROUTE_MISSING` | 409 | Agent 没有模型路由 | 去设置路由 |
| `AGKER_PROVIDER_UNAVAILABLE` | 502 | 上游 4xx/5xx/超时 | 测连通、检查 baseUrl 与模型 id |
| `AGKER_AGENT_NOT_READY` | 409 | Agent 未安装/未登录 | 安装或登录 |
| `AGKER_RESOURCE_REQUIRED` | 404 | 对象不存在（含被删除的会话/任务） | 刷新列表 |
| `AGKER_STATE_CONFLICT` | 409 | 非法状态迁移（如对已验收任务再批准） | 刷新后按当前状态操作 |
| `AGKER_TASK_EXECUTION_REQUIRED` | 409 | 当前任务执行尚无可用于提交的成功回合 | 通过关联会话执行并等待成功，再提交 |
| `AGKER_SQUAD_FINISH_BLOCKED` | 409 | 有开放/失败工作，或 worktree 未提交 | 按 `details.blockers` 处理 |
| `AGKER_APPROVAL_EXPIRED` | 410 | 审批请求已过期/已决 | 等 Agent 重新请求 |
| `AGKER_NPM_INSTALL_FAILED` | 502 | 内置 npm 安装失败 | 看 `details.tail`，检查网络/registry |
| `AGKER_PATH_NOT_ALLOWED` | 400 | 路径不在允许根 | 选择允许根内的目录 |
| `AGKER_LOG_WINDOW_EXCEEDED` | — | 事件游标超窗（用于 `resync-required`） | 重新拉快照 |

## 7. 服务端实现约束（提案）

1. **命令 = 一个 `BEGIN IMMEDIATE` 事务**：写投影 + 写 `events` + 写 `mutation_receipts` + 写 `outbox` 一次提交；
   提交成功后才向事件通道广播（`02` §2.2「副作用后置」）。
2. **不在事务里做网络/文件 IO**：测连通、装 Agent、git 操作一律走 `outbox` 的 effect worker，结果以新命令回灌。
3. **命令确认 ≠ 动作完成**：`providers.test` 立即返回 `jobId`，结果由 `providers.test` 事件送达；UI 显示「进行中」。
4. **重启恢复**：启动时 `reconcile()` 把「库里 running 但没有进程」的会话回合/工作/运行标为
   `interrupted`（会话）、`failed`（工作）、`paused`（运行），并写 `run.state` / `work.state` 事件。
   **绝不重放**：恢复不重发 provider 请求，不重复执行工具调用。
5. **失败关闭**：未知方法、未知帧、未知事件名、非零退出的子进程，一律显式报错，不静默降级
   （与基座 `WS_UNKNOWN_FRAME` 的取向一致）。
6. **单进程单写者**：`AGKER_HOME` 下的数据库只允许本进程写；测试与诊断工具另开连接时也必须只读。

## 8. 落地状态核对表（禁止把提案写成现状）

| 项 | 状态 |
|---|---|
| `POST /api/rpc` 与分发器 | **现状**（M1） |
| 事件信封 / `seq` / `epoch` / `hello` 补齐 | **现状**（M3：全局 seq、聚合 seq/epoch、WS 游标补齐/topic 过滤；超窗返回 resync） |
| `mutation_receipts` 幂等 | **现状** |
| 用户口令 + 设备会话 + CSRF | **现状** |
| 密钥加密与只写不读 | **现状**（providers） |
| `providers.*` / `routes.*` / `templates.*` | **现状**（M2，契约测试在 `src/server/rpc.models.test.ts`） |
| `agents.list/detect/install/update/uninstall/job/setDefaultTemplate` | **现状**（M2，实现在 `src/server/agents/manager.ts`，真实 npm 测试在 `manager.test.ts` 与 `rpc.agents.test.ts`） |
| `providers.test` 推理端点验证 | **未实现**：仅 loopback `/models` 模型目录探测，响应带 `inferenceVerified=false` |
| 错误对象 + `hint` | **现状** |
| WS 未知帧失败关闭 | **现状**（`src/server/ws/hub.ts`） |
| `reconcile()` 重启恢复 | **现状（M3）**：运行中会话回合标 failed、streaming 消息标 failed、排队消息 held；不重放 CLI；Agent npm 遗留 job 标失败 |
| `settings.secret.*` / `settings.export` | 未实现 |
| `chat.list/get/create/rename/delete/send/queue/stop/subscribe/queue.*` | **现状（M3 服务端）**：RPC+真实 HTTP/WS 假 adapter 契约测试；CLI JSONL 流解析已提供。会话模型/模板切换及 UI 尚未实现 |
| `tasks.*`（见 §3.11） | **现状（M4 后端切片）**，未接任务 UI |
| `squads.*` / `runs.*` / `works.answer` | **现状（M5 服务端纵切片 + M7b）**：`runs.plan`（只读稳定 SHA-256 规划，不落库不调 runner）与 `runs.list`（分页/状态过滤，重启可恢复）已实现；运行器只能通过 `startServer`/`createRpcService` 的显式 loopback 进程内注入，HTTP 无 runner/命令配置面，默认失败关闭；不接真实 Agent CLI |
| `skills.*` / `mcp.*` / `workspace.*` | **现状（M6 后端纵切片）**：仅本地技能目录 + 受控 Node stdio MCP + `<AGKER_HOME>/workspaces` 内项目；文件树/预览/Git 为只读，不接外部市场、远程 HTTP MCP、工具执行或前端 UI |

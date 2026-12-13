# 35 · autoloop 第一批借鉴：`tasks.explain` 只读预检

本轮只落一件事：给任务工作流加一个**鉴权、只读、无副作用**的预检 RPC `tasks.explain`，并让它与真正的启动判定共用同一段只读逻辑。前端已在任务详情接入只读预检展示（见 §7）。

## 1. 来源与固定版本

- 研究副本：`agent-autoloop`，固定 SHA `133aa51aa65344e5320b804c754547b6f365c015`（目录 `agent-autoloop-133aa51aa65344e5320b804c754547b6f365c015`，`package.json` 为 `agent-autoloop`、MIT、`KKKhazix/agent-autoloop`）。
- **只借思想，不复制源码**；未运行来源仓库代码、未安装其工具、未接触其数据或凭据。
- 参考点与落法：

| 来源 | 思想 | 本轮落法 |
| --- | --- | --- |
| `cli/explain.ts` | `rules explain` / `emit --dry-run`：只凭已有规则回答"会发生什么"，不问中台、不写事实 | `tasks.explain` 只读预检：只读库、不写、不启动 |
| `kernel/decide.ts` 的 `claimNext` | 先用 `claimable` 谓词判定"现在能不能领"，判定与领取在同一次决策内完成 | `start_check` 同时服务 `task_explain`（只读）与 `task_start`（事务内重查） |
| `sim/invariants.ts` | 用只读重放/不变量校验检查状态未被改写 | 测试断言"预检前后任务快照（详情+依赖+审计事件）逐字不变" |

## 2. 功能范围

- 新协议常量：`agker_protocol::methods::TASKS_EXPLAIN = "tasks.explain"`，由 `conversation_runtime::handles` 路由、`dispatch` 处理。
- 鉴权：与其它任务方法一致，先校验 session token——缺 token 或 token 错误返回 `-32010 session token required`；缺 `id` 返回 `-32602`；任务不存在返回 `-32001`。
- 响应（camelCase）：

| 字段 | 含义 |
| --- | --- |
| `taskId` / `status` | 任务 id 与当前状态 |
| `storeStartable` | **仅表示 store 此刻会不会认领一次运行**，不代表任何运行时就绪 |
| `reason` | 不可启动时的稳定 code；可启动时为 `null` |
| `blockedDependencies` | 阻塞的依赖 id（含已不存在的依赖行），升序 |
| `missingProjectId` | 任务引用但库里已不存在的项目 id |

- 稳定 reason codes（`agker_store::task_workflow` 导出常量）：

| code | 含义 | `task_start` 对应错误 |
| --- | --- | --- |
| `status_not_ready` | 状态不是 `ready`（含 pending / awaiting_approval / running / review / failed / rejected / cancelled / done） | `InvalidTransition{action:"start"}` |
| `no_approved_plan` | 没有已批准的计划（`approved=0`，或计划为空/全空白） | `InvalidInput("task has no approved plan")` |
| `project_reference_missing` | `project_id` 指向的项目行不存在 | `MissingReference{kind:"project"}` |
| `dependencies_not_done` | 至少一个依赖未到 `done`（review 不算验收） | `DependenciesNotDone(ids)` |

- 判定顺序固定为：状态 → 已批计划 → 项目引用 → 依赖未完成；`task_explain` 与 `task_start` 走同一个 `start_check`，因此预检与真实拒绝不会各说各话。
- 只读保证：`task_explain` 只在一个 deferred 读事务里 `SELECT`；**不生成 run、不写 task_events、不更新任务、不创建会话、不启动 CLI**。
- 防 TOCTOU：`task_start` 仍在自己的 `IMMEDIATE` 事务里重新判定。预检之后状态变化（别的连接领走唯一一次尝试、人工取消/拒绝、依赖变化）时，启动照常被拒——预检结果不构成授权。

## 3. 明确不保证

- **不是调度器**：不排队、不重试、不做并发/配额控制、不自动启动、不推进任何状态机。
- **不是认证就绪**：`storeStartable` 只是 store 事实。它不代表 Agent 已安装、已认证、模型可路由、私有 scope 可用；真实启动仍可能在网关层失败（agent 未安装、路由不匹配、CLI 失败等）。
- **不改变审批语义**：计划审批仍不等于工具调用审批；`rejected` / `cancelled` / `done` / `failed` 等终态一律 `status_not_ready`，rework 之后也不会继承旧批准。
- 不新增写路径，不改迁移，不动既有 RPC 字段。

## 4. REA 证据与限制

- `rea-application.json`：来源仓库的全量 JavaScript 应用图，coverage 为 partial，自带限制列表。
- `rea-focused.json`：`source_paths` 为 `cli/explain.ts`、`kernel/query.ts`、`kernel/decide.ts`、`sim/invariants.ts`；`semantic_analysis=structure-only`，`parsed_javascript_files=4`，语义关系为空。
- 两者都是**静态结构分析，未执行来源代码**，不得当作动态验证。本轮 Agker 侧的验证只来自本仓库自己的 fmt / clippy / cargo test。

## 5. 本轮验证（Windows 开发机，rustc/cargo 1.100.1）

- `cargo fmt --all --check`：通过。
- `cargo test --locked -p agker-store`：111 passed / 0 failed（含 7 项新预检测试：reason codes 与只读不变、无批准计划与启动拒绝一致、依赖阻塞与解除、项目引用缺失、终态不弱化、预检后状态变化仍拒绝启动、未知任务）。
- `cargo test --locked -p agker-web explain`：3 passed / 0 failed（跨平台、无 CLI 的网关测试：token 鉴权与不存在任务、依赖阻塞/解除且不产生 run/event/会话、预检可启动后取消仍拒绝启动、拒绝态不弱化）。
- `cargo clippy --workspace --all-targets --locked -- -D warnings`：**失败**，且失败项与本轮无关——`crates/agker-web/src/workspace.rs:314`（unused variable `metadata`）与 `:496`（dead_code `parse_ports`）是既有告警，本轮未改该文件。仅放行这两条后，`cargo clippy -p agker-web --all-targets --locked -- -D warnings -A unused_variables -A dead_code` 通过，说明本次新增代码没有引入新告警。
- `cargo test --locked -p agker-web`：17 passed / 1 failed，失败项为既有 `tests::node_env_prepends_runtime_dirs`（Windows PATH 断言），`main.rs` 本轮未改动。

## 6. Linux / fnOS 限制

- `conversation_runtime_tests.rs`（假 CLI 的网关回归）在 `#[cfg(all(test, unix))]` 下，Windows 不编译也不运行；本轮网关测试特意放在 `conversation_runtime.rs` 内的跨平台 `explain_tests` 模块，Windows 可跑，Linux 同样会跑。
- `scripts/verify.sh` 的完整门禁（前端 JS 语法、包检查正反例、`bash -n`、FPK 可执行位与生命周期）仍需在 Linux / fnOS / CI 上执行，本轮未在 Windows 上声称其通过。

## 7. 未做

- 前端已接：`dist/task-view.js` 任务详情的「启动预检」只读展示与手动刷新，`dist/style.css` 仅加一条换行样式，`tests/task-conversation-ui.mjs`、`tests/ui-accessibility.mjs` 提供 fixture。预检结果只作参考，不触发 `tasks.run`；浏览器交互回归本机未运行（未安装 Playwright），仍属未验证项。
- 未提交、未推送；`crates/agker-agents/src/install.rs` 与 `DEVELOPMENT.md` 的既有未提交补丁保持原样未动。

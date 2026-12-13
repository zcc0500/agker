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

## 5. 本轮验证（Windows 开发机，rustc/cargo 1.100.1；按当时事实保留）

本节记录的是该轮在 Windows 开发机上实际跑出的结果；本次收尾没有在 Windows 重跑，也不把它改写成 Linux 或 CI 的结果。

- `cargo fmt --all --check`：通过。
- `cargo test --locked -p agker-store`：111 passed / 0 failed（含 7 项新预检测试：reason codes 与只读不变、无批准计划与启动拒绝一致、依赖阻塞与解除、项目引用缺失、终态不弱化、预检后状态变化仍拒绝启动、未知任务）。
- `cargo test --locked -p agker-web explain`：3 passed / 0 failed（跨平台、无 CLI 的网关测试：token 鉴权与不存在任务、依赖阻塞/解除且不产生 run/event/会话、预检可启动后取消仍拒绝启动、拒绝态不弱化）。
- `cargo clippy --workspace --all-targets --locked -- -D warnings`：**失败**，且失败项与本轮无关——`crates/agker-web/src/workspace.rs:314`（unused variable `metadata`）与 `:496`（dead_code `parse_ports`）是既有告警，本轮未改该文件。仅放行这两条后，`cargo clippy -p agker-web --all-targets --locked -- -D warnings -A unused_variables -A dead_code` 通过，说明本次新增代码没有引入新告警。
- `cargo test --locked -p agker-web`：17 passed / 1 failed，失败项为既有 `tests::node_env_prepends_runtime_dirs`（Windows PATH 断言），`main.rs` 本轮未改动。

## 6. Linux / fnOS 门禁边界

- `conversation_runtime_tests.rs`（假 CLI 的网关回归）在 `#[cfg(all(test, unix))]` 下，Windows 不编译也不运行；本轮网关测试特意放在 `conversation_runtime.rs` 内的跨平台 `explain_tests` 模块，Windows 可跑，Linux 同样会跑。
- `scripts/verify.sh` 实际跑的是六个门禁：`cargo fmt --all --check`、`cargo clippy --workspace --all-targets --locked -- -D warnings`、`cargo test --workspace --locked`、前端 JS 语法（`node --check` 加 `scripts/check-inline-js.py`）、包检查器正反例（`scripts/test-package-check.py`，只用临时目录里的合成归档）、`bash -n`（`fpk/build.sh`、`fpk/src/cmd/*`、`scripts/package-check.sh`、`scripts/verify.sh`）。
- FPK 不在 `verify.sh` 里：`scripts/check-package.py` 的必需文件与可执行位判定只被合成归档的正反例覆盖；不构建 FPK，不对真实 `.fpk` 跑 `scripts/package-check.sh`，也不跑 `scripts/test-package-lifecycle.py`。Windows 上未声称这些通过；Linux CI 的步骤级结果见 §8。

## 7. 未做

- 前端已接：`dist/task-view.js` 任务详情的「启动预检」只读展示与手动刷新，`dist/style.css` 仅加一条换行样式，`tests/task-conversation-ui.mjs`、`tests/ui-accessibility.mjs` 提供 fixture。预检结果只作参考，不触发 `tasks.run`。
- 浏览器交互回归在该轮 Windows 开发机上没有运行（当时未安装 Playwright）。Linux CI 在 head `940ecf2` 上跑过 `scripts/test-browser.sh` 并得到步骤级成功，逐测试明细未读，见 §8。
- 真实供应商认证、登录与连续模型回合未验证；fixture 与合成归档不能替代。
- FPK 未构建、未做包审计、未跑生命周期测试；fnOS 真机安装、NAS 保数据升级与真手机验收未做。
- 提交、推送与 PR 状态见 §8，均为 2026-12-13 核验时点读到的事实。

## 8. 提交、PR 与 Linux CI 步骤级证据（2026-12-13 核验时点）

本节各小节记录的是 **2026-12-13 核验时点**用 GitHub 公共 REST API 与本地 git 读到的事实。PR head、提交数量、远端分支 head 与 run 列表都会随后续推送变化；核验时点之后的状态不在本节断言范围内，以 GitHub 实际状态为准。

### 8.1 两个提交

| SHA | 时间（+0800） | 标题 | 改动 |
| --- | --- | --- | --- |
| `e25cad9e59760813c18ffa590e400b9e366c7c66` | 2026-12-13 21:01:12 | `agker-agents: pin the Kimi install spec and bound install output` | `crates/agker-agents/src/install.rs`、`DEVELOPMENT.md`（2 文件，+1763/−101） |
| `940ecf2df7dd27136bdec95c9106850f0516723c` | 2026-12-13 21:01:25 | `tasks.explain: read-only start precheck with a shared store decision` | 协议常量、store 判定、网关 dispatch、`dist/task-view.js`、`dist/style.css`、本文件、两个 fixture 测试（8 文件，+880/−20） |

- 这两个提交就是此前 §7 写成「未提交、未推送」的补丁；核验时点两者都已提交，分支 `antumi/f3880802-agker-round1-gap-analysis-plan` 已推到 fork `zcc0500/agker`。
- 核验时点读到的远端分支 head 与 PR #1 head 均为 `940ecf2`；该时点分支上没有更晚的提交，也没有针对更晚提交的 run。
- 本节所在提交在 `940ecf2` 之后，只包含本文件。它在核验时点之后的推送与 run 状态不在本节断言范围内。

### 8.2 PR #1 状态（核验时点）

- 核验时点读到 https://github.com/zcc0500/agker/pull/1 ：`open`、`draft: true`、`merged: false`、`mergeable_state: clean`；base `main`（`044e01065d2b199c242947b322607b0ff569a0e5`），head `940ecf2df7dd27136bdec95c9106850f0516723c`，`merge_commit_sha` `22400a31048ccea5c55b2b93b77c39aa2fd742b7`。
- 核验时点 PR #1 共 4 个提交：`8e3726e`、`b159531`、`e25cad9`、`940ecf2`；14 个文件，+3722/−165。head 移动后提交数与 diff 会变，以 GitHub 实际状态为准。
- 核验时点正文仍是旧版本（只列 2 个提交、写 Kimi 安装加固未纳入、写工作流从未运行），当时**没有更新**：没有可用的已授权 GitHub API 渠道。核验时点未合并、未转 ready、未发布；正文此后是否更新过，以 GitHub 实际状态为准。

### 8.3 run 49112799446（head `940ecf2`）

- 链接：https://github.com/zcc0500/agker/actions/runs/49112799446
- 核验时点读到：workflow `agker-verify`，event `pull_request`，`run_number` 2，`status: completed`，`conclusion: success`，head_branch `antumi/f3880802-agker-round1-gap-analysis-plan`，head_sha `940ecf2df7dd27136bdec95c9106850f0516723c`，created 2026-12-13T13:01:52Z，updated 2026-12-13T13:06:49Z。
- job `151076222061`（`Linux gates (verify.sh + browser gates)`，runner `ubuntu-24.04`）：`completed` / `success`，13:01:56Z → 13:06:48Z。
- 步骤（均为 `completed` / `success`）：

| # | 步骤 | 起 | 止 |
| --- | --- | --- | --- |
| 2 | Checkout source (read-only, no persisted credentials) | 13:01:59Z | 13:02:02Z |
| 3 | Prepare artifact directory | 13:02:02Z | 13:02:02Z |
| 4 | Install C build dependencies | 13:02:02Z | 13:02:26Z |
| 5 | Install pinned Rust toolchain | 13:02:26Z | 13:02:34Z |
| 6 | Set up Node 22 | 13:02:34Z | 13:02:36Z |
| 7 | Set up Python 3.12 | 13:02:36Z | 13:02:36Z |
| 8 | Record tool versions | 13:02:36Z | 13:02:37Z |
| 9 | Install Playwright and Chromium in an external tools directory | 13:02:37Z | 13:02:57Z |
| 10 | Build gateway from this source | 13:02:57Z | 13:03:28Z |
| 11 | Run scripts/verify.sh | 13:03:28Z | 13:04:05Z |
| 12 | Run scripts/test-browser.sh | 13:04:05Z | 13:06:41Z |
| 13 | Upload gate logs and browser screenshots | 13:06:41Z | 13:06:44Z |

- `Set up job`、`Post *`、`Complete job` 同样为 success。
- 核验时点该分支上另有 run 1（`49105108427`，head `b159531440dac1e2e44bf50bd932b9b6e1a65fbf`），`completed` / `success`；本节只核对 run 2 的步骤明细。核验时点之后产生的 run 不在本节范围内。

### 8.4 head 与 merge tree 的区别

- 核验时点 run 2 的 `head_sha` 是 `940ecf2…`；PR 的 `merge_commit_sha` 是 `22400a31048ccea5c55b2b93b77c39aa2fd742b7`，父提交为 `044e010…`（main）与 `940ecf2…`。
- 两个 commit 的 tree 相同：`927c7724356285c0cbb900aa752984b6cd634145`；main `044e010` 的 tree 是 `1f872e93042b260d0e3e6522f6d6d54b97e73aca`。main 是 head 的祖先（`git merge-base --is-ancestor main 940ecf2` 通过），所以这次合并没有内容差异。
- 含义：`pull_request` 事件下工作流没有显式指定 ref，检出的是 `refs/pull/1/merge`；因为 merge tree 与 head tree 一致，步骤级结果对应的源码内容就是 head `940ecf2` 的内容。`toolchain.txt` 里 `commit: $GITHUB_SHA` 一行未读，不确认它记的是 head 还是 merge commit。

### 8.5 为什么步骤级 success 是有效结论

- 工作流两个门禁步骤都是 `set -euo pipefail` 加 `bash scripts/… 2>&1 | tee …`；pipefail 让管道返回脚本的退出码。
- `scripts/verify.sh` 自身 `set -euo pipefail`，六个门禁逐个跑完并累计 `status=1`，末尾 `exit "$status"`；`scripts/test-browser.sh` 同样累计 15 个测试的退出码后 `exit "$status"`。
- 所以步骤 11、12 的 success 意味着两个脚本都以 0 退出，即六个门禁与 15 个浏览器测试全部 0 退出；步骤 12 的 `if` 条件（检出、构建、Playwright 安装都成功且未取消）满足，确实执行了而不是被跳过。
- 耗时短本身不构成失败（例如工具链安装 8 秒、`verify.sh` 37 秒、`test-browser.sh` 2 分 36 秒）；原因未读日志，无法确认。

### 8.6 覆盖范围

- `scripts/verify.sh` 的六个门禁见 §6。
- `scripts/test-browser.sh` 的 15 个测试：`panel-resize`、`ui-workbench`、`appearance-ui`、`mobile-ui`、`ui-region-boundaries`、`ui-region-review`、`task-conversation-ui`、`collaboration-ui`、`model-manager-ui`、`ui-accessibility`、`ui-real-gateway`、`task-conversation-real-gateway`、`collaboration-real-gateway`、`model-routing-e2e`、`restart-recovery`；用本次源码构建的 `target/debug/agker` 与仓库 `dist/`，`AGKER_TEST_FIXTURE_CLI=1`，不接真实账号、CLI 或 NAS。
- 工作流只读（`permissions: contents: read`、`persist-credentials: false`），不用 secrets，不打包 fnpack/FPK。

### 8.7 证据层级与未读边界

- 已核（核验时点）：run 与 job 的状态、结论、步骤名与起止时间，来自 GitHub 公共 REST API（run、jobs、PR、两个 commit 对象），以及本地 git。
- 未读：run 日志与 job 日志下载返回 403 `Must have admin rights to Repository.`，制品 zip 下载返回 401 `Requires authentication`；可用的已授权渠道不可用（`mcode-tools connector` 报 `MCode host authentication is required`，Antumi PR 工具报本会话不是任务）。没有打印或搜索任何 token，没有改配置、没有用镜像、没有安装工具。
- 制品元数据（核验时点读到，未下载）：`agker-verify-49112799446`，15,259,305 字节，sha256 `e344ed79f1695da41a66a9f77939c2d655b732829041a2edc70c9b89dfc0f7c9`，created 2026-12-13T13:06:44Z，expires 2026-12-20T13:06:42Z，核验时点 `expired: false`；expires 之后该制品不可再下载。
- 因此以下内容**未逐项核验**：`ci-artifacts/verify.log` 与 `ci-artifacts/browser-gates.log` 里各门禁、各测试的 exit 与 duration，`ci-artifacts/toolchain.txt` 的工具版本与 commit 行，截图与 `report.json`、`computed-regions.json`。
- 不构成验收：真实供应商认证与连续模型回合；FPK 构建、包审计与生命周期；fnOS 真机、NAS 保数据升级、真手机。
- `940ecf2` 的 run 成功是**代码版本**证据；本文件所在提交与 `940ecf2` 不是同一个 SHA，不能用 `940ecf2` 的成功冒充它的门禁结果。该提交自身的门禁状态本节不作断言。

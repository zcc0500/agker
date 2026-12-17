# 10 验收用例矩阵

> 状态：§1 为基座现状；M2 服务商/路由/Agent/模板与 M5 团队服务端契约测试已落地并纳入 `npm test`，其余 M1/M3+ 与打包/E2E 仍为提案。未跑过的不得写成通过。
> `scripts/acceptance.sh` **尚未创建**（任务书 §4.1 要求），见 §5。M2 的本地实跑证据见 `src/server/agents/manager.test.ts`、`src/server/rpc.agents.test.ts`。
> 用例 ID 规则：`AC-<域>-<两位序号>`。域：`SET` 设置 / `SEC` 安全 / `PRV` 服务商 / `RT` 路由 / `AGT` 智能体 /
> `TPL` 模板 / `EXT` 技能与 MCP / `CHAT` 会话 / `TASK` 任务 / `SQ` 团队 / `WS` 工作区 / `PKG` 打包 / `LIFE` 生命周期 / `REL` 恢复。

## 1. 现状门禁（可执行、已有）

| 命令 | 内容 | 证据 | 平台 |
|---|---|---|---|
| `npm ci` | 依赖安装（`ws` 为唯一运行时依赖） | `package.json` | 本机 / CI |
| `npm run typecheck` | `tsc -p tsconfig.json`（strict） | `package.json:21` | 本机 / CI |
| `npm run build` | esbuild 打单文件 CJS，`target=node22` | `scripts/build.mjs` | 本机 / CI |
| `npm test` | `node --test`（当前 65 用例，含 M2 Agent/provider 生命周期） | `scripts/test.mjs` | 本机 / CI |
| `node scripts/verify.mjs` | typecheck → build → test → smoke(db+paths) → smoke(server) | `scripts/verify.mjs` | 本机 / CI |
| `node scripts/smoke-db-paths.mjs` | 迁移前进/回滚/再前进 + 路径保护 | `scripts/smoke-db-paths.mjs` | 本机 / CI |
| `bash scripts/lifecycle-test.sh` | 安装→运行→写数据→升级保留→卸载保留数据 | `scripts/lifecycle-test.sh` | Git Bash / Debian |
| `node scripts/self-test-package-check.mjs` | 包检查器 9 个正反用例 | `scripts/self-test-package-check.mjs` | 本机 / CI |
| `bash scripts/ci-fpk-debian12.sh` | Debian 12 容器全链路（含 fnpack 打包） | `scripts/ci-fpk-debian12.sh` | Linux |

**这些只证明基座可用，不证明任何业务功能。** 下表用例目前**一条都没有实现**。

## 2. 契约 / 单元 / 集成用例

> 执行位置：`npm test`（Windows 可跑，不得依赖 Linux 专属假设）+ Linux CI 复跑。
> 「证据」列是必须落盘的产物（`ci-artifacts/`、`runs/` 或测试输出片段）。

### 2.1 设置与安全

| ID | 用例 | 断言（必须逐条为真） | 证据 |
|---|---|---|---|
| `AC-SET-01` | 保存 → 回读一致 | 对每组每页：`settings.set` 后 `settings.get` 返回值与提交值逐键相等；`updated_at` 变化 | 测试输出 + 字段清单 |
| `AC-SET-02` | 取消丢弃草稿 | 只改前端草稿不发 `set`，`get` 仍为旧值（前端单测） | 单测输出 |
| `AC-SET-03` | `effect` 标注正确 | 每键声明的 `effect` 与文档一致；`nextStart` 类键改后当前会话行为不变 | 表驱动断言 |
| `AC-SET-04` | 分组重置 | `reset(scope=group)` 只清该组键，其它组不变 | 前后 `get` 全量 diff |
| `AC-SET-05` | 密钥不回显 | `settings.get` / 事件 / 日志 / 错误里**找不到**密钥明文（对随机 32 字节假密钥做全文扫描） | 扫描脚本输出（含 0 命中） |
| `AC-SET-06` | 密钥只写一次 | 保存后响应只有 `{configured,masked,updatedAt}`；`masked` 不含完整值 | 响应快照 |
| `AC-SET-07` | 导出脱敏 | `settings.export` 输出中密钥字段为占位，导入后不覆盖已有密钥 | 导出文件 + 断言 |
| `AC-SEC-01` | 口令设置与登录 | 未设口令时仅回环可用；设置后回环也需登录；错误口令限速（≥5 次后延迟/拒绝） | 请求日志 |
| `AC-SEC-02` | 会话撤销 | `auth.sessions.revoke` 后旧 cookie 立即 401；WS 被关闭 | 请求/帧记录 |
| `AC-SEC-03` | CSRF | 缺 `X-Agker-Csrf` 或 `Origin` 跨站的写命令 → `AGKER_CSRF_REJECTED` | 4 组反例 |
| `AC-SEC-04` | 方法级授权 | 直接调用未授权方法 → `AGKER_AUTH_FORBIDDEN`（不因 socket 已认证而放行） | 反例 |
| `AC-SEC-05` | 路径越界 | 项目根外路径（`../`、绝对路径、符号链接逃逸）→ `AGKER_PATH_ESCAPE`；`workspace.readFile` 同样拒绝 | 用例（复用 `src/shared/paths.test.ts` 场景） |

### 2.2 服务商与路由

| ID | 用例 | 断言 | 证据 |
|---|---|---|---|
| `AC-PRV-01` | 新增三种 kind | `openai-chat` / `openai-responses` / `anthropic` 各自默认 `baseUrl` 正确；只需 name+key 即可保存 | 保存快照 |
| `AC-PRV-02` | 测连通失败可读 | 上游 401/404/超时分别映射 `AGKER_PROVIDER_UNAVAILABLE`，`hint` 指明去查 key / baseUrl / 模型 id | 三种反例 |
| `AC-PRV-03` | 拉取模型列表 | 成功写入 `provider_models(source=auto)`；失败给出「手动填写」路径且不阻塞保存 | 表内容 |
| `AC-PRV-04` | 被引用禁止删除 | 有路由引用时 `providers.delete` → 拒绝且 `details.references` 列出 Agent | 反例 |
| `AC-RT-01` | 每个受支持 Agent 可路由 | 遍历受支持 Agent 集合，全部能 `routes.set` 并 `routes.get` 回读（**v1 只允许 claude/codex 的缺陷不得重现**） | 全量矩阵 |
| `AC-RT-02` | 未配置路由的错误可读 | 无路由的 Agent 发消息 → `AGKER_ROUTE_MISSING`，`hint` 指向设置页；**不得静默降级到别的模型** | 反例 |
| `AC-RT-03` | 切换不串上下文 | 回合进行中切换路由，当前回合仍用旧 `route_revision` 跑完；新回合用新路由 | 两次事件序列 |

### 2.3 智能体与模板

| ID | 用例 | 断言 | 证据 |
|---|---|---|---|
| `AC-AGT-01` | 检测就绪状态 | 已覆盖 `missing/installed/unauthenticated/unknown`；探测失败必为 `unknown`，**不得**为 `ready`。`ready` 仍需真实 Agent 登录/对话探测（M3） | `manager.test.ts` 检测断言 |
| `AC-AGT-02` | 安装走内置 npm | 已用本地真实 `.tgz` 运行内置 node/npm 的 install/update/uninstall；失败保留 `agent_jobs` 截断输出。真实 registry/FPK 产物安装仍待 M7 | `manager.test.ts` / `rpc.agents.test.ts` |
| `AC-TPL-01` | 新建/编辑/复制/删除自定义模板 | 内置模板不可删、可复制；复制后 `based_on` 指向源 | CRUD 断言 |
| `AC-TPL-02` | **多模板绑定** | 一个 Agent 绑定 3 个模板成功；其中恰好 1 个 `is_default`；再设第 2 个默认 → 旧的自动取消（唯一索引保证） | 绑定表快照 |
| `AC-TPL-03` | 删除被绑定模板 | 被 Agent 绑定时拒绝并说明；或按实现选择级联并明确提示（二选一，实现时定稿并写进文档） | 反例 |

### 2.4 会话与事件

| ID | 用例 | 断言 | 证据 |
|---|---|---|---|
| `AC-CHAT-01` | 流式输出 | 首帧到末帧事件顺序 `seq` 严格递增；`chat.item.delta` 可合并但最终文本与 `chat.get` 一致 | 事件序列 + 文本 diff |
| `AC-CHAT-02` | 停止诚实语义 | `chat.stop` 后先出现 `stopRequested`，provider 确认后才是 `stopped`；两者都有事件 | 两条事件 |
| `AC-CHAT-03` | 断线恢复不丢消息 | 断开 WS → 发消息 → 重连 `hello.since=N` → 补齐后消息完整且顺序正确 | 帧记录 |
| `AC-CHAT-04` | 游标超窗 | 把 `events` 裁到窗口外后重连 → `resync-required`，客户端重新拉快照后可用 | 帧记录 |
| `AC-CHAT-05` | 失败回合队列 held | provider 失败后队列消息 `state='held'`，不丢、不自动发；`chat.queue.release` 后发出 | 队列表 + 事件 |
| `AC-CHAT-06` | 排队不隐式批准 | 队列里有消息时，待批的工具审批仍是 `pending`（`04` A1 的硬性反例） | 审批表 |
| `AC-CHAT-07` | 会话 CRUD | 新建/重命名/删除（软删）后列表正确；删除前展示影响（委派/运行中对象） | 列表快照 |

### 2.5 任务与审批

| ID | 用例 | 断言 | 证据 |
|---|---|---|---|
| `AC-TASK-01` | 状态机全路径 | `draft→running→review→accepted`、`review→rework→running`、`cancel→reopen`；非法迁移 `AGKER_STATE_CONFLICT` 且 `details.allowed` 正确 | 状态表快照 |
| `AC-TASK-02` | 计划先行 | `start(planFirst)` 产出计划并可批准；未批准不执行 | 事件序列 |
| `AC-TASK-03` | 改要求使计划失效 | `review` 前的 `tasks.update` 使 `plan_version+1` 且状态回落 | 断言 |
| `AC-TASK-04` | 提交前跑 check | `check_cmd` 失败 → 停留在 `running` 并把输出回给 Agent；成功才进 `review` | 命令输出 |
| `AC-TASK-05` | 验收与打回 | `accept→accepted`；`sendBack` 必填理由，写 `decision_note` 并进 `rework` | 断言 |
| `AC-TASK-06` | 重做保留历史 | `redo` 生成 `attempt_no+1` 新尝试，旧分支与结果仍在 | `task_attempts` 快照 |
| `AC-TASK-07` | 审批作用域 | `scope=once` 只对该请求生效；`scope=agent` 生成 `approval_grants` 且可撤销；`deny` 真实阻断工具执行 | 反例：工具未被调用 |
| `AC-TASK-08` | 审批过期 | 过期请求 → `AGKER_APPROVAL_EXPIRED`，Agent 需重新请求 | 反例 |

### 2.6 团队

| ID | 用例 | 断言 | 证据 |
|---|---|---|---|
| `AC-SQ-01` | 角色约束 | 队长必须 `readOnly`；缺 `develop` 或队长可写 → 创建/启动被拒并说明 | 反例（`rpc.squads.test.ts`） |
| `AC-SQ-02` | 可写串行、只读并行 | 同时派 2 个 `develop` 工作：任一时刻至多 1 个 `running`；2 个 `readOnly` 可同时 `running` | 时间线 |
| `AC-SQ-03` | 暂停 | `runs.pause` → 运行 `paused`、开放工作转 `cancelled(用户停止)`，队长与成员会话被中断 | 状态快照 |
| `AC-SQ-04` | 恢复 | `runs.resume` → 回到 `running` 并推进；已完成工作不重跑 | 事件序列（`rpc.squads.test.ts`） |
| `AC-SQ-05` | 取消 | `runs.cancel` → 运行 `cancelled`；不得残留 running 工作 | 快照 |
| `AC-SQ-06` | 重试失败工作 | `runs.retryWork` 生成 `retry_of` 新工作；原工作仍记为失败 | 表快照 |
| `AC-SQ-07` | 关闭失败工作 | `runs.closeWork` 必填原因；解除收尾阻塞但**不计为成功**（审计与统计仍为失败） | 断言 |
| `AC-SQ-08` | 收尾不被卡死 | 存在 1 个失败未关闭工作 → `finish` 返回 `AGKER_SQUAD_FINISH_BLOCKED` 并列出阻塞项；关闭后可 `finish`；**不存在永久卡死路径**（连续重试 3 次后仍能收尾） | 两段序列 |
| `AC-SQ-09` | 成员提问 | `works.answer` 后工作从 `awaiting` 回 `running/completed`；提问可见、可回答 | 事件 |
| `AC-SQ-10` | 规划与历史恢复 | `runs.plan` 同输入生成相同 plan/work ID，队长只读且标记 `not_started`，不落库不调 runner；`runs.list` 分页/状态过滤/非法游标拒绝，并在服务重启后读回同一历史快照 | `rpc.squads.test.ts` |
| `AC-SQ-11` | 受控 runner 注入 | 显式 in-process runner 仅可绑定 loopback server（`startServer`/`createRpcService` 双重校验，非 loopback 抛 `AGKER_CONFIG_INVALID`）；公共 RPC 无 runner/命令配置面（夹带字段被忽略）；未注入 runner 时工作失败关闭、不伪造成功 | `rpc.squads.test.ts` |
| `AC-SQ-12` | 暂停/取消/关闭收尾 | `pause` 中止运行中工作记 `failed`、`queued` 保持队列；`resume` 只跑未完成项、不重跑已完成；`cancel` 先 `cancelRequested` 再 `cancelled`；`retryWork` 生成 `retry_of/attempt+1` 新工作且原失败保留；关闭全部失败/排队项后 `finish` 必然可完成（无永久卡死） | `rpc.squads.test.ts` |

### 2.7 工作区

| ID | 用例 | 断言 | 证据 |
|---|---|---|---|
| `AC-WS-01` | 只读预览 | `workspace.tree/readFile` 只读；拒绝绝对路径、盘符、`..`、跨平台设备名、符号链接、目录/设备、二进制、非 UTF-8 与 >256 KiB 文件；树深≤20、≤2000 项 | `rpc.capabilities.test.ts` |
| `AC-WS-02` | Git 只读 | status/diff 固定 Git 子命令、不走外部 diff/textconv/optional locks；仓库 root 必须等于项目根，Git 元数据不可越界；验证 Git index 不变、超时与 1 MiB 输出上限 | `rpc.capabilities.test.ts` |
| `AC-WS-03` | 根/项目持久化 | root/project 添加/读取/移除及重启回读；缺失路径、越界 root、被引用 root 删除均有具名错误 | `rpc.capabilities.test.ts` |
| `AC-EXT-01` | 本地技能扫描 | 忽略隐藏目录、依赖、无效/二进制 SKILL.md 与 symlink；重复名称标 `conflict`；已登记目录删除后标 `missing`；绑定/解绑与重启持久化 | `rpc.capabilities.test.ts` |
| `AC-EXT-02` | MCP 受控生命周期 | 仅本地 Node stdio 脚本；shell/远程 HTTP/外逃参数拒绝；JSON-RPC initialize 后才 `running`；重复 start/stop 幂等，失败/超时/重启状态如实恢复，绑定不授权工具 | `rpc.capabilities.test.ts` |
| `AC-EXT-03` | RPC 安全原子性 | 未登录/非 owner、CSRF、跨源拒绝；幂等冲突；审计含会话；projection/event/outbox/receipt/audit 同事务回滚 | `rpc.capabilities.test.ts` |

### 2.8 恢复与可靠性

| ID | 用例 | 断言 | 证据 |
|---|---|---|---|
| `AC-REL-01` | 重启后消息不丢 | 进程 `SIGKILL` → 重启 → 会话消息与 `chat_items` 完整（以库为准） | 前后 `chat.get` diff |
| `AC-REL-02` | 运行中对象如实标记 | 重启前 `running` 的会话回合/工作/运行 → 重启后为 `interrupted/failed/paused`，并各有一条事件；**不得假成功** | 状态表 + 事件 |
| `AC-REL-03` | 不重放副作用 | 恢复期间 provider 请求次数 = 0（用假 provider 计数） | 计数断言 |
| `AC-REL-04` | 优雅关停 | `SIGTERM` → 先关 WS 再关 HTTP、`PRAGMA optimize` + `close`；10s 内退出码 0 | 退出码 + 日志 |
| `AC-REL-05` | 迁移一致性 | `migrate → rollback → migrate` 后 `schema_migrations` 与 `user_version` 一致；checksum 不符时报 `AGKER_DB_MIGRATION_FAILED` | 冒烟输出 |

## 3. 浏览器 E2E（跑在真实服务端上）

> 硬性防抖规则（`05-ci.md` §测试稳定性、任务书 §2.4）：**禁止 20s 硬 `waitForFunction`**；
> 用显式事件等待（收到某事件/某元素出现）+ 超时 ≥ 60s；失败必须打印服务端日志尾部与页面 console。

| ID | 场景 | 关键断言 | 证据 |
|---|---|---|---|
| `AC-E2E-01` | 首启向导 | 空库启动 → 向导出现 → 四步走完 → 发出第一条消息并收到回复（≤60s）；中途跳过时有「还差 N 步」提示 | 截图序列 + 计时 |
| `AC-E2E-02` | 会话流式与停止 | 发送后文本逐步出现；点停止 → 先「已请求停止」再「已停止」 | 截图 + 事件 |
| `AC-E2E-03` | 设置中心 | 搜索命中、进页、保存、回读一致、分组重置、密钥显示 `已配置（…1234）` | 截图 + 请求记录 |
| `AC-E2E-04` | 模板创建与多 Agent 绑定 | 新建模板 → 分配给 2 个 Agent → 两处都能在会话里选到 | 截图 |
| `AC-E2E-05` | 模型服务商配置 | 新增（假端点）→ 测连通失败给出可读错误 → 手动填模型 id → 路由可用（用本地假 provider 起服务） | 截图 + 日志 |
| `AC-E2E-06` | 任务审批验收 | 创建 → 生成计划 → 批准 → 执行 → 提交 → 验收通过；再来一轮打回并看到理由回传 | 截图 |
| `AC-E2E-07` | 团队运行/暂停/恢复/结束 | 启动运行 → 看到工作列表与状态 → 暂停（原因可见）→ 恢复 → 结束后进入待验收 | 截图序列 |
| `AC-E2E-08` | 移动宽度 | 390×844 下五页可用；输入框吸底；无横向滚动 | 截图 |
| `AC-E2E-09` | 断线重连 | 服务端重启 → 页面显示「重连中（上次同步 …）」→ 自动恢复并补齐消息 | 截图 + 帧记录 |

E2E 不得使用真实供应商密钥：假 provider 用本地 HTTP 服务模拟 `openai-chat` 协议（脚本名 `tests/e2e/fake-provider.mjs`，待创建）。

## 4. 打包与生命周期

| ID | 用例 | 断言 | 证据 |
|---|---|---|---|
| `AC-PKG-01` | 包结构与版本一致 | `manifest` = 文件名 = `server/VERSION` = `build-info.json` = `0.2.0-1`；`build-info.nodeVersion` 为 `v22.x` | `scripts/package-check.mjs` 输出 |
| `AC-PKG-02` | 禁符号链接/设备文件 | 包内无 symlink/hardlink/device/FIFO；`npm`/`npx` 是 <4096B 的 shell shim 且含 `-cli.js` | 包检查输出 |
| `AC-PKG-03` | 内置 node 自检 | `node/bin/node --version` = `v22.24.0`；`node/bin/npm --version`、`node/bin/npx --version` 成功 | 构建日志 |
| `AC-PKG-04` | 内置 npm 真实安装 | 用内置 npm 向临时 prefix 安装 `is-number@7.0.0` 成功（CI 联网；`AGKER_SKIP_NPM_SMOKE` 仅本地允许） | 安装日志 |
| `AC-PKG-05` | 不含敏感物 | 包内无 `.env`、`*.db`、`*.pem/*.key`、`id_rsa*`、`tokens.json`、`agker.pid`、`npm-global` | 包检查输出 |
| `AC-PKG-06` | 产出与身份 | `agker-0.2.0-1-x86.fpk` + `.sha256` + `fpk-identity.txt`（version/sha256/node/node_sha256/fnpack/glibc_max/commit/run_id/signed=no） | 文件 + `sha256sum -c` |
| `AC-LIFE-01` | 安装 | 模拟目录安装后能启动、`/health` 200、端口写入 `port` 文件 | 脚本输出 |
| `AC-LIFE-02` | 升级保留数据 | 升级前写数据 → 升级 → 数据仍在；`upgrade-backups/pre-upgrade-*` 有快照（db+wal+shm） | 数据比对 |
| `AC-LIFE-03` | 卸载保留/清理 | 卸载停进程、清 `pid`/`port`；用户数据保留（除非显式删除） | 目录快照 |
| `AC-LIFE-04` | 进程归属校验 | 无法确认归属时**拒绝**发信号并提示人工（不按 PID 盲杀） | 反例 |

## 5. `scripts/acceptance.sh` 规格（提案，未创建）

```
acceptance.sh
  ├─ 0) 环境检查：node 版本、npm、bash；缺则明确失败（不静默跳过）
  ├─ 1) npm ci
  ├─ 2) npm run typecheck            → 失败即停（门禁红）
  ├─ 3) npm run build
  ├─ 4) npm test                     → 单元/契约（§2 全部）
  ├─ 5) node scripts/smoke-db-paths.mjs
  ├─ 6) node scripts/smoke-server.mjs
  ├─ 7) node scripts/self-test-package-check.mjs
  ├─ 8) npm run e2e                  → 浏览器 E2E（§3），无套件时**失败**而非 skip
  ├─ 9) bash scripts/ci-fpk-debian12.sh（仅 Linux；非 Linux 明确标注「未执行」而不是通过）
  └─ 10) 汇总：每步退出码 + 日志路径写入 ci-artifacts/acceptance-summary.txt
```

规则：

- **fail-closed**：任一步非零 → 汇总写 `FAILED at <step>`，整体退出码非零，且**不声称**产出可交付包。
- 每一步都要落日志到 `ci-artifacts/<step>.log`，汇总里给路径。
- 不联网的本地跑法允许跳过第 4 项 registry 冒烟，但必须在输出里写明「SKIPPED（本地离线）」并在 CI 上必须通过。

## 6. 已知不能由验收代替的项

| 项 | 原因 | 处理 |
|---|---|---|
| 真实 fnOS 安装/升级/卸载 | 本机无 NAS | 人工真机验收并记录（`04`「未验证项」） |
| 真实供应商模型调用质量 | 无密钥、无账号 | 用假 provider 验协议；真实调用由用户自行验证 |
| 真手机浏览器（iOS/Android） | 无设备 | 用 390×844 视口近似，真机另记 |
| 未签名包在应用中心的交互提示 | 依赖真机 | 真机验收时记录 |

这些是「未验证」，**不是**「通过」。写法纪律见 `docs/v3-known-limitations.md`。

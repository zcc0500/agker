# 11 里程碑 WBS、依赖与出口标准

> 状态：**M0 为现状（已完成，有证据）；M1–M8 全部为提案**。
> 原则（任务书 §5）：每个里程碑 = 可运行、可演示、可验收的**完整增量**；禁止碎片化补丁；
> 门禁红 = 未完成；不允许用「已知问题」掩盖核心缺陷。
> 用例引用见 `10-acceptance-matrix.md`；表与迁移见 `09-data-model-proposal.md`；页面见 `06`；契约见 `08`。

## 0. 里程碑总表

| 里程碑 | 名称 | 状态 | 依赖 | 出口标准（全部满足才算完成） |
|---|---|---|---|---|
| **M0** | 基座（Node22+TS、node:sqlite、路径保护、FPK 骨架、CI） | **现状** | — | `npm run verify` 通过；包检查自测 9/9；生命周期脚本 5 段通过 |
| **M1** | 首启 + 设置中心骨架 + 认证 | 提案 | M0 | 空库首启可设口令并进入设置；`AC-SET-01..04`、`AC-SEC-01..02` 绿 |
| **M2** | 模型服务商 / 路由 / Agent / 模板 | 提案 | M1 | `AC-PRV-01..04`、`AC-RT-01..03`、`AC-AGT-01..02`、`AC-TPL-01..03` 绿；首启第 2/3 步可走通 |
| **M3** | 会话（流式/停止/历史/队列）+ 事件通道 | 提案 | M1、M2 | `AC-CHAT-01..07` 绿；`AC-E2E-02` 绿；重启后消息不丢（`AC-REL-01`） |
| **M4** | 任务（看板/计划/执行/审批/验收） | 提案 | M3 | `AC-TASK-01..08`、`AC-E2E-06` 绿 |
| **M5** | 团队（预设/运行/暂停恢复取消/重试收尾） | 提案 | M4 | `AC-SQ-01..09`、`AC-E2E-07` 绿 |
| **M6** | 技能与 MCP / 工作区只读 | 提案 | M2 | `AC-WS-01..03` 绿；技能扫描与绑定、MCP 启停与绑定可用 |
| **M7** | 打包与交付（FPK 0.2.0-1 + 内置 npm） | 提案 | M1（可在 M2 起并行） | `AC-PKG-01..06`、`AC-LIFE-01..04` 绿；产出 fpk+sha256+身份记录 |
| **M8** | 全量验收与稳定性 | 提案 | M1–M7 | `scripts/acceptance.sh` 全绿（Linux）+ `AC-REL-01..05` + `AC-E2E-01..09` |

关键路径：**M0 → M1 → M2 → M3 → M4 → M5 → M8**；M6 与 M7 可并行挂在 M2 之后。

## 1. M0 基座（现状）

| 工作项 | 内容 | 证据 |
|---|---|---|
| M0-01 | Node 22 + TS strict 工程、esbuild 单文件产物 | `package.json`、`scripts/build.mjs`、`tsconfig.json` |
| M0-02 | `node:sqlite` 封装（WAL/busy_timeout/FK/NORMAL、`immediate`/`deferred`/SAVEPOINT） | `src/server/db/database.ts` |
| M0-03 | 迁移器（版本/checksum/`rollback`/`schemaStatus`） | `src/server/db/migrations.ts`、`001_init.ts` |
| M0-04 | 路径越界保护（绝对路径/`..`/盘符/ADS/尾点空格/符号链接 realpath 复核） | `src/shared/paths.ts`、`paths.test.ts` |
| M0-05 | HTTP/WS 基座（`/health`、`/api/meta`、`/ws`、回环或 `X-Agker-Token`） | `src/server/http/*`、`src/server/ws/hub.ts` |
| M0-06 | FPK 结构与 npm/npx shim、包检查、生命周期脚本 | `fpk/build.sh`、`scripts/package-check.mjs`、`lifecycle-test.sh` |
| M0-07 | CI（syntax → unit → fpk → e2e，fail-closed，`contents: read`） | `.github/workflows/agker-v3-fpk.yml` |

出口标准已达成（`01`–`05` 文档记载；本阶段不重复跑门禁，除非要复核）。**M0 不代表任何业务功能可用。**

## 2. M1 首启 + 设置骨架 + 认证

| 工作项 | 描述 | 交付物 | 依赖 |
|---|---|---|---|
| M1-01 | `002_settings` 迁移（settings、settings_group_meta、auth_secrets、sessions） | 迁移文件 + 回滚用例 | M0 |
| M1-02 | 口令设置/登录/登出/会话撤销（scrypt + HttpOnly cookie + CSRF） | `auth.*` 方法 + 单测 | M1-01 |
| M1-03 | RPC 分发器骨架（信封、错误对象、方法表、`protocol` 校验、`idempotencyKey` 基础设施） | `POST /api/rpc` + 单测 | M1-01 |
| M1-04 | `settings.get/set/reset` + `effect` 语义 + 分组默认值 | 方法 + 单测 | M1-03 |
| M1-05 | 前端外壳：rail 5 项、顶栏（作用域/运行中/待办/连接态）、空路由 | Vite 工程 + 构建接入 `AGKER_PUBLIC` | M1-03 |
| M1-06 | 首启向导四步（第 2/3 步先接占位判定，M2 接真实现） | 页面 + E2E 骨架 | M1-05 |
| M1-07 | 设置中心外壳：左分组、搜索、深链、保存/取消/回读 | 页面 + 单测 | M1-04、M1-05 |
| M1-08 | 外观页 + 关于与诊断页（自检：端口、DB、写的权限、日志路径） | 页面 + `system.diagnose` | M1-07 |

出口：`AC-SET-01..04`、`AC-SEC-01..02` 绿；`AC-E2E-03`（搜索/保存/回读）绿；空库首启能设口令并停在「还差 2 步」的诚实状态。

## 3. M2 服务商 / 路由 / Agent / 模板

| 工作项 | 描述 | 交付物 | 依赖 |
|---|---|---|---|
| M2-01 | `004_providers` 迁移（providers/models/secrets/routes） | 迁移 + 回滚 | M1-01 |
| M2-02 | 密钥加密（AES-256-GCM + `secret.key` 0600 + `AGKER_SECRET_KEY` 覆盖） | `src/server/secrets/*` + 单测 | M2-01 |
| M2-03 | `providers.*`（含测连通、拉模型列表，走 outbox/job） | 方法 + 三种 kind 单测 | M2-02 |
| M2-04 | `routes.*`（`RESTRICT` 删除保护、`route_revision`） | 方法 + 单测 | M2-03 |
| M2-05 | `005_agents_templates` 迁移（agents、templates、bindings） | 迁移 + 回滚 | M1-01 |
| M2-06 | `agents.*`（检测五态、走内置 npm 安装/更新/卸载） | 方法 + 五态用例 | M2-05、M7-02 |
| M2-07 | `templates.*`（CRUD + 复制 + **多绑定** + 默认唯一） | 方法 + `AC-TPL-02` | M2-05 |
| M2-08 | 设置页 4 页（服务商/路由/智能体/模板库）接真数据 | 页面 | M1-07、M2-03/04/06/07 |

出口：`AC-PRV-01..04`、`AC-RT-01..03`、`AC-AGT-01..02`、`AC-TPL-01..03` 绿；首启第 2、3 步真实可完成；
`AC-E2E-04`、`AC-E2E-05` 绿。

## 4. M3 会话 + 事件通道

| 工作项 | 描述 | 交付物 | 依赖 |
|---|---|---|---|
| M3-01 | `007_conversations` + `008_events_outbox` 迁移（conversations/stages/chat_runs/chat_items/chat_queue、events/outbox/receipts） | 迁移 + 回滚 | M2-01 |
| M3-02 | `emit()` + 单事务写入（投影+events+receipt+outbox）+ outbox worker | 服务 + 并发单测 | M3-01 |
| M3-03 | WS 事件通道：`hello`/`seq`/`epoch`/补齐/`resync-required`/合并策略 | hub 扩展 + 帧级单测 | M3-02 |
| M3-04 | `chat.*`（create/send/stop/queue/subscribe/get） | 方法 + 单测 | M3-02 |
| M3-05 | Agent 进程驱动（stdout 流 → `chat.item.delta`；退出码 → `chat.run.state`） | 驱动层 + 假 provider 回放 | M3-04 |
| M3-06 | `reconcile()` 重启恢复 | 服务 + `AC-REL-02/03` | M3-02 |
| M3-07 | 会话页（列表/流式/停止/自动重连/Markdown/代码复制） | 页面 | M3-03、M1-05 |
| M3-08 | 会话级切模型/切模板（`chat.setModel/setTemplate`） | 方法 + 页面 | M3-04 |

出口：`AC-CHAT-01..07`、`AC-REL-01..03`、`AC-E2E-02`、`AC-E2E-09` 绿；60 秒首条消息在 M1/M2 就绪后成立（`AC-E2E-01` 全绿）。

## 5. M4 任务

| 工作项 | 描述 | 依赖 |
|---|---|---|
| M4-01 | `009_approvals` + `010_tasks` 迁移（approvals/grants、tasks/attempts） | M3-01 |
| M4-02 | 审批中心：`approvals.*` + `runtime_request` 统一模型 + 默认安全策略 | M4-01 |
| M4-03 | 任务状态机 + `tasks.*`（`check_cmd` 门禁、`attempts`、redo/cancel/reopen） | M4-01 |
| M4-04 | 任务看板 + 详情页（含「让 Agent 先出计划」） | M4-03、M3-07 |
| M4-05 | 顶栏「待你处理」聚合（审批+提问+失败） | M4-02、M1-05 |

出口：`AC-TASK-01..08`、`AC-E2E-06` 绿。

## 6. M5 团队

| 工作项 | 描述 | 依赖 |
|---|---|---|
| M5-01 | `011_squads` 迁移（squads/members/runs/works） | M4-01 |
| M5-02 | 团队预设 CRUD + 角色校验（只读队长、至少 1 develop） | M5-01 |
| M5-03 | 调度器：可写串行 / 只读并行；派工立即返回 + 完成自动唤醒队长（不轮询） | M5-02 |
| M5-04 | 控制：pause/resume/cancel/retryWork/closeWork/finish（含收尾判定与 `blockers`） | M5-03 |
| M5-05 | 成员提问通道（`works.answer`） | M5-03 |
| M5-06 | 团队运行页（工作列表、收件箱、阻塞项、状态词） | M5-04、M4-04 |

出口：`AC-SQ-01..09`、`AC-E2E-07` 绿；**收尾死锁**（v2 的失败）必须有专门回归用例，连续失败 3 次后仍能收尾。

## 7. M6 技能与 MCP / 工作区

| 工作项 | 描述 | 依赖 |
|---|---|---|
| M6-01 | `006_skills_mcp` 迁移 + `skills.*`（本地目录扫描/绑定/冲突标记） | M2-05 |
| M6-02 | `mcp.*`（stdio/http、密钥、测连通、绑定） | M2-02 |
| M6-03 | `003_workspace` 迁移（projects/workspace_roots）+ `workspace.*`（树/预览/git 只读） | M1-01 |
| M6-04 | 工作区页（目录选择器 + 即时校验） | M6-03、M1-05 |
| M6-05 | 技能与 MCP 设置页、工作区设置页 | M6-01/02/03、M1-07 |

出口：`AC-WS-01..03` 绿；技能可扫描并绑定；MCP 可启停并绑定。

## 8. M7 打包与交付

| 工作项 | 描述 | 依赖 |
|---|---|---|
| M7-01 | 前端产物接入 `AGKER_PUBLIC` 与 `fpk/build.sh`（`public/` 打包） | M1-05 |
| M7-02 | 内置 Node 22.24.0 + npm/npx shim 三道保证（执行自检、registry 冒烟、shim 结构检查） | M0-06 |
| M7-03 | 包检查项补齐（版本一致性、禁敏感物、禁 symlink） | M0-06 |
| M7-04 | Debian 12 容器全链路：门禁复跑 + 生命周期 + 打未签名包 + 身份记录 | M7-01..03 |
| M7-05 | 交付物：`agker-0.2.0-1-x86.fpk` + `.sha256` + `deliver/fpk-identity.txt` | M7-04 |

出口：`AC-PKG-01..06`、`AC-LIFE-01..04` 绿；`sha256sum -c` 通过。

## 9. M8 全量验收

| 工作项 | 描述 | 依赖 |
|---|---|---|
| M8-01 | `scripts/acceptance.sh` 落地（§5 of `10`） | M1–M7 |
| M8-02 | E2E 稳定性治理：显式事件等待、≥60s 超时、失败打印日志尾 | M8-01 |
| M8-03 | 重启/崩溃恢复专项（`AC-REL-*`，含 SIGKILL） | M8-01 |
| M8-04 | 已知限制文档更新（只写真实状态） | M8-03 |
| M8-05 | 队长验收：按 `10` 逐条核对证据、交付物路径、sha256 | M8-04 |

出口：Linux 上 `acceptance.sh` 全绿并留日志；Windows 本机 `npm test` 绿；交付物齐全；**核心链路无未完成项**
（首启 → 装 Agent → 配模型 → 对话 → 任务 → 团队 → 打包安装 → 内置 npm 安装 Agent）。

## 10. 依赖与并行

```
M0 ──> M1 ──> M2 ──┬─> M3 ──> M4 ──> M5 ──┐
                   ├─> M6 ────────────────┼─> M8
                   └─> M7 ────────────────┘
```

- M2 与 M7-02 有交叉（内置 npm 是 `agents.install` 的运行时前提）；但 M7 的打包可在 M2 之后独立推进。
- M6 与 M3 可并行（共享 M2 的模板/Agent 数据）。
- **不允许**先做 M4/M5 再做 M3：任务与团队都依赖会话事件通道，顺序反了会返工。

## 11. 每个工作的统一完成定义（DoD）

一个工作项只有同时满足下面 6 条才算完成：

1. 有对应迁移（如涉及数据）且 `down` 可执行，`migrate → rollback → migrate` 自测通过。
2. 有单测或契约测试覆盖，`npm test` 绿；涉及查询的附 `EXPLAIN QUERY PLAN` 前后对比。
3. 有错误码与 `hint`（不出现「操作失败」这类无信息错误）。
4. 有事件（如涉及状态变更），事件名在 `08` §4.5 清单内。
5. 有 E2E 或截图证据（如涉及页面）。
6. 文档同步：`09`（表）、`08`（方法/事件）、`06`/`07`（页面）在本次一并更新，不留「代码改了文档没改」。

## 12. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 迁移不可逆 | 交付后无法回退 | DoD 第 1 条强制 `down` + 演练 |
| 并发写导致事件乱序 | UI 状态漂移 | 单事务 `emit()` + `aggregate_seq` 唯一索引 |
| Agent CLI 行为差异大 | 会话状态难统一 | 统一驱动层接口 + 录制回放 fixtures（`02` §2.8 借鉴） |
| E2E 抖动 | CI 假红 | 显式事件等待 + ≥60s + 失败日志（`10` §3 规则） |
| 收尾死锁重演 | 团队不可用 | `AC-SQ-08` 专项 + 阻塞项可见 + 关闭出口 |
| 密钥泄漏 | 安全事故 | 分表 + GCM + 只写不读 + 导出脱敏 + `AC-SET-05/06` 全文扫描 |

# 11 里程碑 WBS、依赖与出口标准

> 状态截至基线 `d7adb906f4f8cd2fdf1539de123fe76a1f891ac7`：M1/M2 后端、M3 会话+前端、M4 任务后端+前端、M5 团队后端、M6 capabilities/workspace 后端+前端，以及 M7b `runs.plan/list` 代码切片已交付；这些状态不代表完整 E2E 或目标环境验收。M7 Debian/FNPack 真实包交付与生命周期仍未确认，M8 未完成。
> 原则：代码落地、自动化夹具通过、真实 Agent/供应商验证、Debian/FNPack 产物、真实 fnOS 验收是不同证据层级，不得互相替代。
> 用例引用见 `10-acceptance-matrix.md`；表与迁移见 `09-data-model-proposal.md`；页面见 `06`；契约见 `08`。

## 0. 里程碑总表

状态标签仅表示对应代码切片已经落地，不表示整份任务书的所有出口标准全部满足。证据按基线提交和下方“证据复核”核对。

| 里程碑 | 名称 | 状态 | 依赖 | 出口标准（全部满足才算完成） |
|---|---|---|---|---|
| **M0** | 基座（Node22+TS、node:sqlite、路径保护、FPK 骨架、CI） | 基座代码已存在；本次 Windows verify 通过，非 Debian FPK 证明 | — | 真实 FPK 仍由 M7 证据判定 |
| **M1** | 首启 + 设置中心骨架 + 认证 | 认证/设置后端已落地；前端首启/部分外观与设置页已接入，设置中心仍有占位 | M0 | 不代表规格内所有设置、安全、诊断页面完成 |
| **M2** | 模型服务商 / 路由 / Agent / 模板后端 | 已落地；provider 仅 loopback 模型目录探测，Agent npm 测试不等于真实认证/推理 | M1 | 真实模型调用未验证；见 `docs/v3-known-limitations.md` |
| **M3** | 会话（流式/停止/历史/队列）+ 事件通道 | 服务端与前端切片已落地；fake CLI 集成测试有历史通过记录 | M1、M2 | 真实 Agent CLI 账号/协议与供应商推理仍未验证 |
| **M4** | 任务与审批后端 + 任务前端 | 任务状态机后端与列表/详情/关联会话/提交审批/验收返工页面已落地 | M3 | 不含规格全部任务能力；`tasks.start` 不执行 Agent |
| **M5** | 团队后端 | 预设、运行状态机及 cleanup 后端已落地；生产 runner 默认 fail-closed | M4 | 真实多角色执行闭环未交付；界面为手动计划/派工 |
| **M6** | capabilities/workspace 后端 + 技能/MCP/工作区前端 | 后端与对应前端切片已落地；本地技能扫描、受控 MCP、只读工作区 | M2 | 不表示工具自动获批或外部市场/远程 MCP 支持 |
| **M7a** | 前端接入（历史子切片） | 已交付并有隔离浏览器 E2E 历史记录，见 `frontend-slice-validation.md` | M1–M6 | 不替代真实 Agent/FPK 验收 |
| **M7b** | `runs.plan` / `runs.list` 与受限 runner 注入 | 已落地并有 RPC 合同测试；计划只读不执行，生产默认失败关闭 | M5 | 未交付生产真实多 Agent runner |
| **M7** | Debian 12/FNPack 打包与真实交付 | **未确认完成**；本工单未执行 Debian/FNPack 容器产包，未确认交付产物 | M1（可并行） | 必须运行 `docker run --rm -v "$PWD":/work -w /work debian:12 bash /work/scripts/ci-fpk-debian12.sh`，核验 FPK/sha256/identity/npm 冒烟与生命周期；真机另测 |
| **M8** | 全量验收与稳定性 | 未完成；`scripts/acceptance.sh` 不存在 | M1–M7 | 尚缺全量规格闭环、目标环境及真实 Agent/供应商验收 |

关键路径：**M0 → M1 → M2 → M3 → M4 → M5 → M8**；M6 与 M7 可并行挂在 M2 之后。

## 0.1 证据复核与剩余范围

| 已落地切片 | 可核对证据 | 不可据此声称完成的部分 |
|---|---|---|
| M1 认证/设置后端 | `src/server/rpc.ts`、`src/server/http/server.test.ts`、`002_settings` 迁移；前端首启/外观见 `a80bcb3` | 权限/安全及关于/诊断设置页仍占位；设置分组重置 UI、导出配置、诊断与工具审批中心未完整接入 |
| M2 providers/routes/templates/Agent npm 后端 | `0b85066`、`src/server/rpc.models.test.ts`、`rpc.agents.test.ts`、`agents/manager.test.ts` | CLI 版本检测与本地真实 tarball install/update/uninstall 不等于真实 Agent 认证；loopback `/models` 不等于推理 |
| M3 会话服务端+前端 | `626966f`、`a80bcb3`、`src/server/rpc.chat.test.ts`、`tests/frontend-real-server-e2e.mjs` | `chat.setModel/setTemplate` 尚无 RPC；选择新会话模板只持久化 templateId；模板提示词送入 CLI、完整队列 UI、真实协议/账号仍未验收 |
| M4 任务后端+前端 | `5793b23`、`93d68fe`、`src/server/rpc.tasks.test.ts`；实际迁移 `009_tasks` | `tasks.start` 返回 `execution:not_started`；实际执行经 chat，submit 要求新成功回合；没有计划/check_cmd/redo/cancel/reopen 完整规格能力；任务审批不等于工具审批 |
| M5 squad 后端 | `6d0e6a4`、`src/server/squads/service.ts`、`rpc.squads.test.ts`；实际迁移 `010_squads` | 状态机在受控 runner 下测试；生产默认 runner 报 `No safe multi-agent runner configured`，不是真实多 Agent 闭环 |
| M6 capabilities/workspace 后端+前端 | `2b4436c`、`93d68fe`、`src/server/rpc.capabilities.test.ts`；实际迁移 `011_capabilities_workspace` | 受控本地 Node stdio MCP/本地技能绑定/只读工作区，不是工具执行、远程 HTTP MCP 或任意主机目录访问；工作区设置入口仍占位，实际管理在工作区页 |
| M7b reads/受限注入 | `d7adb90` 的 `runs.plan/list`、`src/server/http/server.ts` 与 `rpc.squads.test.ts` | plan 不落库不调 runner；list 后端可重启恢复，当前前端尚未调用这两个方法。显式进程内注入仅 loopback，不是公共 runner 配置或真实 Agent 执行 |

本轮仅文档更新，未更改上述实现或用例。2026-12-18 在 Windows Node v26.15.0 运行 `node scripts/verify.mjs` 退出 0：8/8 步、96/96 单测、包检查器自测 9/9、DB/path smoke 15/15；日志在 `%TEMP%\agker-v3-docs-verify-20261218.log`。浏览器双版本历史结果及隔离边界见 `frontend-slice-validation.md`；本轮未重跑浏览器、Node 22 或 Debian/FNPack。

下列各节保留**原规格工作清单和目标出口标准**，不是逐行完成声明；迁移编号、RPC 名称与页面状态以本节代码证据和 §0 现状为准。尤其不能把 M7a/M7b 的子切片名误读为 **M7 FPK 已完成**。仍需按 `06`–`10` 逐项比对缺失能力（设置深链/字段搜索、顶栏聚合、工具审批/审计、任务计划与 check、团队真实执行、目录选择器、重启与移动端专项）；`12-spec-gaps.md` 中的建议默认不是验收通过或已裁决证明。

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

基座目录、构建及 CI 代码已存在。本次 Windows Node v26.15.0 `node scripts/verify.mjs` 退出 0（96/96 单测、包检查 9/9、DB/path smoke 15/15、服务端 smoke）；这只验证本机门禁，不证明 Debian/FNPack 产包。**M0 不代表 FPK 真实交付或完整业务验收。**

## 2. M1 首启 + 设置骨架 + 认证（后端已落地；前端部分接入）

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

## 3. M2 服务商 / 路由 / Agent / 模板（后端切片已落地）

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

## 4. M3 会话 + 事件通道（后端与前端切片已落地）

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

## 5. M4 任务（后端与前端切片已落地，非全量任务规格）

| 工作项 | 描述 | 依赖 |
|---|---|---|
| M4-01 | `009_approvals` + `010_tasks` 迁移（approvals/grants、tasks/attempts） | M3-01 |
| M4-02 | 审批中心：`approvals.*` + `runtime_request` 统一模型 + 默认安全策略 | M4-01 |
| M4-03 | 任务状态机 + `tasks.*`（`check_cmd` 门禁、`attempts`、redo/cancel/reopen） | M4-01 |
| M4-04 | 任务看板 + 详情页（含「让 Agent 先出计划」） | M4-03、M3-07 |
| M4-05 | 顶栏「待你处理」聚合（审批+提问+失败） | M4-02、M1-05 |

出口：`AC-TASK-01..08`、`AC-E2E-06` 绿。

## 6. M5 团队（后端已落地，真实 runner 未交付）

| 工作项 | 描述 | 依赖 |
|---|---|---|
| M5-01 | `011_squads` 迁移（squads/members/runs/works） | M4-01 |
| M5-02 | 团队预设 CRUD + 角色校验（只读队长、至少 1 develop） | M5-01 |
| M5-03 | 调度器：可写串行 / 只读并行；派工立即返回 + 完成自动唤醒队长（不轮询） | M5-02 |
| M5-04 | 控制：pause/resume/cancel/retryWork/closeWork/finish（含收尾判定与 `blockers`） | M5-03 |
| M5-05 | 成员提问通道（`works.answer`） | M5-03 |
| M5-06 | 团队运行页（工作列表、收件箱、阻塞项、状态词） | M5-04、M4-04 |

出口：`AC-SQ-01..09`、`AC-E2E-07` 绿；**收尾死锁**（v2 的失败）必须有专门回归用例，连续失败 3 次后仍能收尾。

## 7. M6 技能与 MCP / 工作区（后端与前端切片已落地）

| 工作项 | 描述 | 依赖 |
|---|---|---|
| M6-01 | `006_skills_mcp` 迁移 + `skills.*`（本地目录扫描/绑定/冲突标记） | M2-05 |
| M6-02 | `mcp.*`（stdio/http、密钥、测连通、绑定） | M2-02 |
| M6-03 | `003_workspace` 迁移（projects/workspace_roots）+ `workspace.*`（树/预览/git 只读） | M1-01 |
| M6-04 | 工作区页（目录选择器 + 即时校验） | M6-03、M1-05 |
| M6-05 | 技能与 MCP 设置页、工作区设置页 | M6-01/02/03、M1-07 |

出口：`AC-WS-01..03` 绿；技能可扫描并绑定；MCP 可启停并绑定。

## 8. M7 打包与交付（未确认完成）

此处的 M7 只指 Debian/FNPack 真实 FPK 交付；M7a 前端接入与 M7b 只读规划/历史 RPC 均不能关闭此里程碑。现存脚本、包检查合成样本与本机 verify 不是 FPK 产物或目标生命周期证据。容器复现命令及预期交付物见 §0 和 `../v3-known-limitations.md`；本工单未运行容器以免与并行 FPK 构建争用工作区。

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

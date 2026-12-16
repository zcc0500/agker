# Agker v3 设计与契约

v3 是从零重写的实现：Node.js 22 + TypeScript 全栈，产物是 fnOS FPK（`0.2.0-1`）。
本目录同时放**已经落到代码里的约定**和**尚未实现的规格**，两者用统一状态词区分，不把计划写成现状。

## 状态词（全目录一致）

| 词 | 含义 | 判定方式 |
|---|---|---|
| **现状** | 代码/脚本里已有，可复核 | 文档给具体文件与行号，能打开看到 |
| **部分** | 有骨架但功能不全 | 文档写明「缺什么」 |
| **提案** | 本文定义、尚未实现 | 不得在任何交付说明里写成已完成 |

## 文档索引

| 文档 | 内容 | 主要状态 |
|---|---|---|
| [01-architecture.md](01-architecture.md) | 运行形态、目录约定、环境变量、启动/关闭顺序 | 现状 |
| [02-data-model.md](02-data-model.md) | `AGKER_HOME` 数据布局、迁移与事务规则、表清单 | 现状 |
| [03-paths-and-home.md](03-paths-and-home.md) | 路径越界保护的接口与判定规则 | 现状 |
| [04-packaging-fpk.md](04-packaging-fpk.md) | FPK 结构、内置 Node 22、npm/npx shim、包检查、生命周期 | 现状（未在真机验证） |
| [05-ci.md](05-ci.md) | 门禁顺序、固定依赖、fail-closed 与 e2e 接入点 | 现状 |
| [06-information-architecture.md](06-information-architecture.md) | 一级导航、页面清单、空态与恢复动作、设置 5 组 10 页、移动导航 | 提案 |
| [07-ui-wireframes.md](07-ui-wireframes.md) | 桌面/移动线框要点、设置分组、字段交互纪律、状态呈现、token 与可访问性 | 提案 |
| [08-rpc-and-events.md](08-rpc-and-events.md) | RPC 命令信封、方法表、WS 事件信封/顺序/恢复、鉴权与授权、错误码 | 提案（§1.1 现状） |
| [09-data-model-proposal.md](09-data-model-proposal.md) | 数据模型扩展草图：设置/密钥/服务商/路由/模板/技能/MCP/会话/事件/审批/任务/团队/工作区/审计 | 提案（§0 现状） |
| [10-acceptance-matrix.md](10-acceptance-matrix.md) | 全量验收矩阵：单元/契约、浏览器 E2E、打包、生命周期、恢复 | 提案（§1 现状） |
| [11-milestones-wbs.md](11-milestones-wbs.md) | 里程碑 M0–M8、WBS、依赖、出口标准、DoD、风险 | M0 现状；M1–M8 提案 |
| [12-spec-gaps.md](12-spec-gaps.md) | 规格缺口与待裁决项（G-01…G-20）、建议默认值 | 提案 |
| [../v3-known-limitations.md](../v3-known-limitations.md) | 当前真实限制（随交付更新） | 现状 |

## 建议阅读顺序

1. 想知道「跑起来是什么」→ `01`、`04`。
2. 想知道「数据怎么放」→ `02`、`09`。
3. 想知道「界面长什么样、有哪些页」→ `06`、`07`。
4. 想知道「前后端怎么说话」→ `08`。
5. 想知道「怎么算做完、按什么顺序做」→ `10`、`11`。
6. 想知道「哪里还没定」→ `12`。

## 阶段 1.1 补充说明

本目录在基座 HEAD `b1e6b3d` 之上补齐了 `06`–`12` 六份规格（信息架构、线框、RPC/事件、数据模型、验收矩阵、
里程碑 WBS）与一份缺口清单。补齐的是**可执行规格**，不是实现：

- `src/` 下**没有**任何设置、会话、任务、团队、前端代码；
- 服务端仍只有 `/health`、`/api/meta`、静态资源与 `WS /ws`（`src/server/http/server.ts`）；
- 数据表仍只有 `schema_migrations` 与 `app_meta`（`src/server/db/migrations/001_init.ts`）。

已实现的与未实现的逐项对应关系：`06` §7、`07` §10、`08` §8、`09` §0、`10` §1。

## 术语（跨文档统一）

| 词 | 含义 |
|---|---|
| 会话（Conversation） | 与某个 Agent 的一段对话历史；有 `epoch` |
| 回合（Run / chat_run） | 一次用户发送 → Agent 回复的周期 |
| 任务（Task） | 看板上的工作单元，走「计划 → 执行 → 审批 → 验收」 |
| 团队（Squad） | 保存的团队预设：1 名只读队长 + N 名成员 |
| 运行（SquadRun） | 一次团队执行 |
| 工作（SquadWork） | 队长派给某成员的一项工作 |
| 审批（Approval） | 工具/计划/问题/密钥请求，默认挂起等人工 |
| 事件（Event） | 服务端不可变事实，带全局 `seq` 与聚合 `epoch`，用于推送与重连补齐 |
| 投影（Projection） | 由命令在同一事务写入的业务表，是 UI 的真源 |

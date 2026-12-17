# Agker v3 已知限制

本文件记录截至 `d7adb906f4f8cd2fdf1539de123fe76a1f891ac7` 的代码状态。这里区分“代码/隔离测试已交付”和“目标环境已验证”；前者不自动证明真实 Agent 推理、FPK 交付或 fnOS 生命周期可用。

## 当前状态

- **已交付 M1–M6 指定后端/前端切片及 M7b `runs.plan`/`runs.list`**：M1 认证与设置后端；M2 服务商、路由、模板与 Agent npm 生命周期后端；M3 会话服务端及前端；M4 任务后端及前端；M5 团队后端；M6 capabilities/技能、MCP 与工作区后端及前端；M7b 只读团队规划和运行历史读取。代码证据见 `src/server/rpc.ts`、`src/server/db/migrations/`、`src/server/chat/`、`src/server/tasks/`、`src/server/squads/`、`src/server/capabilities/` 与 `web/src/main.tsx`；相应服务端契约测试在 `src/server/*.test.ts`，前端集成覆盖在 `tests/frontend-real-server-e2e.mjs`。
- **不是完整产品验收**：设置中心仍有明确占位页；多个第一版规格中的能力尚未实现（见下表）。真实供应商推理未经验证，团队真实多角色 Agent 执行未实现且生产 runner 默认 fail-closed。Debian 12 FPK 构建/交付、真实 fnOS 安装升级卸载没有本次验证证据。

## 核心缺口（优先级）

| 缺口 | 当前事实与影响 | 下一步/可复现核对 |
|---|---|---|
| **Debian/FNPack 真实 FPK 交付与生命周期** | 尚未确认该基线产生可交付 `agker-0.2.0-1-x86.fpk`、`.sha256` 与 `deliver/fpk-identity.txt`；`deliver/` 产物不在工作区。Windows 本机的包检查器自测不等于真实 fnpack 构建。也未在真实 fnOS 安装、升级、卸载。 | Linux/Debian 12 且 Docker 可用时，在仓库根执行 `docker run --rm -v "$PWD":/work -w /work debian:12 bash /work/scripts/ci-fpk-debian12.sh`；预期成功后检查 `deliver/`、`sha256sum -c deliver/*.sha256`、identity 与包内 npm/npx/registry 冒烟日志。再按 `docs/v3/04-packaging-fpk.md` 的生命周期脚本验证，并在真实 fnOS 走应用中心安装/升级/卸载。未完成这些前不得标 M7 完成。 |
| **真实 Agent 与真实供应商可用性** | Agent npm 生命周期后端已用本地 tarball 覆盖，但检测到 CLI 版本只证明可执行，不证明已认证或可对话；前端 E2E 用隔离 fake CLI。`providers.test` 只做 loopback `/models` 目录探测，明确 `inferenceVerified=false`；外部端点失败关闭。没有真实账号/供应商推理结果。 | 配置真实但可控的测试账号与服务商，逐个确认 Agent 登录状态、真实请求/回复、流式事件、停止与错误；记录协议、版本和脱敏日志。不能用 fake CLI、模型目录响应或单纯 `installed` 代替推理成功。 |
| **团队真实多角色运行器** | `runs.plan` 依据任务/团队/模板返回只读规划和稳定 ID，不落库、不运行 Agent；`runs.list` 提供持久历史分页。生产默认 runner 抛错并将 work 如实标 `failed`；runner 注入只允许 loopback 的进程内测试路径。前端仍是手动计划与派工界面，不是队长自动规划/成员真实执行闭环。 | 补上受控真实 runner/Agent 会话协调与成果递送后，覆盖 E2E 的 plan→派工→运行→暂停/恢复/取消/重试/关闭/finish；当前只能复现规划/历史读取及默认失败关闭，见 `src/server/rpc.squads.test.ts`。 |
| **已声明但未完成项** | 首启向导/会话核心已接入，但统一设置的权限与安全、关于与诊断等页仍显示占位；规格还要求的审批策略/操作审计 UI、首启完整闭环、设置分组重置 UI、`settings.export`/`settings.secret.*` 接口、任务计划与 `check_cmd`/redo/cancel/reopen、任务/审批组合体验、工作区目录选择器等并非全量交付。检查 `web/src/main.tsx` 的 `SettingPage` 分支和 `docs/v3/08-rpc-and-events.md` 的“尚未实现”说明；按 `docs/v3/06`–`10` 复核规格与用例，不得因导航入口或局部 RPC 存在而宣称完成。 | 按 `docs/v3/10-acceptance-matrix.md` 逐条实现/验证尚缺用例，并同步 RPC/数据模型/页面文档。没有 `scripts/acceptance.sh`，全量验收尚未形成单一命令。 |
| **真实设备与生产恢复** | 390×844 浏览器视口不等于真手机；Windows/Linux 开发机测试不等于 NAS。服务重启按实现标记中断，不代表可恢复 Agent 进程。 | 真机检查移动端输入与布局、fnOS 应用中心未签名提示、`AGKER_HOME` 实际映射及升级数据保留；分别记录实机型号/版本/步骤/结果。 |

## 本次可重复的本机门禁

工作树基线初始干净。本次在 Windows、Node `v26.15.0` 执行：

```powershell
node --version
# v26.15.0
node scripts/verify.mjs
# exit 0；8/8 步：typecheck、build、web typecheck/build、test、package-check 自测、DB/path smoke、server smoke
# npm test 内部：96 tests，96 pass，0 fail；package-check：9/9；DB/path smoke：15/15
```

本机验证日志：`%TEMP%\agker-v3-docs-verify-20261218.log`（本地临时文件，不属于仓库交付物）。这不包含 Debian 12/FNPack 构建、浏览器 E2E 本次重跑或真实 fnOS/供应商验收。浏览器集成 E2E 的已记录历史证据见 `docs/v3/frontend-slice-validation.md`，其 fake provider/Agent 限制仍适用。

## 重要行为边界

- M3 会话由 CLI adapter 驱动；Agent 状态 `installed`/`unauthenticated` 不等同 `ready`。未配置有效路由或密钥时不会静默降级。
- M4 `tasks.start` 只改变任务状态并返回 `execution: 'not_started'`；要产生可提交的成功回合，必须经关联会话发送并等到成功完成。
- M6 MCP 绑定不等于批准工具执行；技能扫描/绑定不执行技能内容；工作区预览和 Git 查看为只读。
- 未签名 FPK 只能经 fnOS 应用中心正常确认流程安装；本仓库不保管签名私钥，不发布 Release。
- 保留 AGPL-3.0-or-later 与 `NOTICE`。

# Agker v3 已知限制

本文件随交付更新。写在这里的都是**当前真实状态**，不是计划；核心流程未完成的项同时列在任务待办里。

## 当前版本（0.2.0-1 基座）

| 限制 | 影响 | 计划 |
|---|---|---|
| 旧 Rust 实现仍在仓库（`crates/`、`dist/`、`Cargo.toml`、`Cargo.lock`、旧 `tests/`、旧 `scripts/*.sh`、`fpk/src/app/ui` 之外的旧资源） | `git status` 看到两套代码；旧 `scripts/verify.sh` 仍指向 Cargo，不能作为 v3 门禁 | 由「清理旧实现」步骤整体删除；v3 门禁是 `npm test` / `node scripts/verify.mjs` |
| 前端未接入（没有 React/Vite 产物） | 访问 `/` 只有内置占位页 | 前端模块交付后放入 `AGKER_PUBLIC`（`web/dist`），`fpk/build.sh` 会自动打包 |
| 浏览器 E2E 未接入 | CI 的 `e2e` job 明确 skip | 前端交付 `tests/e2e/` + `npm run e2e` 后自动启用 |
| FPK 未在本机构建（本机无 fnpack、无 Docker、WSL 无发行版） | `agker-0.2.0-1-x86.fpk` 尚未产出；包检查逻辑用合成样本自测通过 | 在 Debian 12 容器/CI 执行 `scripts/ci-fpk-debian12.sh` |
| 未在真实 fnOS 安装/升级/卸载 | 生命周期只在模拟目录（Git Bash/Debian 容器）验证 | 需真机验收，安装前备份数据 |
| 访问控制只有「回环放行 或 `X-Agker-Token`」 | 不是完整用户身份认证；口令在环境变量里 | 设置模块实现数据库口令 + 设备会话 |
| `WS /ws` 只有 `server.ready`/`ping`/`echo` | 没有业务事件与订阅 | 服务端模块按 `src/shared/protocol.ts` 扩展 |
| 迁移器只有代码接口，没有 CLI | 回滚要用脚本调用（`scripts/smoke-db-paths.mjs` 覆盖） | 交付 `agker db migrate/rollback/status` 子命令 |
| 单进程假设，无跨进程锁 | 同时起两个实例会争用同一 SQLite（WAL 下仍是单写者） | 由 fnOS 保证单实例；需多实例时再加锁文件 |

## 已明确不属于本基座工单

- 设置中心、模型服务商/路由、模板库、技能与 MCP、团队预设、权限与审计、外观。
- 会话（流式输出、停止、历史）、任务状态机、团队编排。
- 首启向导页面本体（服务端只提供 `firstRun` 标记与访问边界）。
- 模型代理与 Agent 安装/检测的完整实现（内置 npm 的可用性已由打包链路保证）。

## 安全边界说明

- 未签名 FPK 只能通过应用中心正常界面安装确认，不要绕过信任检查。
- `AGKER_HOME` 内含模型密钥与会话数据：目录 `0700`，不入库、不导出、不写日志。
- 路径保护是「解析即校验 + realpath 复核」，但**不等于** openat2 级的内核竞态隔离。

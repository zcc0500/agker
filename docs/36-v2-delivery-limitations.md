# v2 交付限制与口径说明

状态：v2 交付契约补充，仅描述本版本已拍板的产品边界与验证状态，不代表已完成全部能力。实现语义以代码与门禁测试为准。

## 1. 取消能力边界（已拍板）

| 对象 | 本版本行为 | 明确不支持 / 禁止声称 |
| --- | --- | --- |
| 普通聊天（plain chat） | `chat.stop` 可请求取消：持久化记录取消并尝试提交运行取消信号；响应字段语义见 [35-conversation-cancel-contract.md](35-conversation-cancel-contract.md) | 响应中的 `cancelRecorded` / `signalRequested` / `delivered` 不等于 Agent 或子进程已退出 |
| task | 不支持运行中取消（in-flight cancellation）；`chat.stop` 对 task 返回 `-32602`，不记录取消、不改变运行状态 | 不得声称已停止 task 的当前执行或子进程 |
| squad（团队协作） | 仅步间取消：`squads.cancel` 写入持久化 `cancelRequested`；当前正在执行的 step 允许自然完成，`cancelRequested` 在当前 step 结束后生效；后续步骤不再启动 | 不得声称已中断当前 step 或已停止其 CLI/Agent 进程 |

补充语义：

- **squad 当前 step 结束后的分支**：当前 step 成功完成 → 运行转 `cancelled`；当前 step 失败 → `failed` 优先，同时保留 `cancelRequested` 与审计事件，不能用「已停止」掩盖执行失败。终态不可复活。
- **取消标记是持久状态**：`cancelRequested` 与 `cancelled` 都是持久化状态，不是进程退出确认；当前 CLI/Agent 可继续运行至返回。
- **重启恢复**：网关重启时旧 `running` 运行标记为 `failed`，无法重新接管原进程，不得声称已恢复或已接管。
- **产品范围**：v2 本版本不实现 task 运行中取消；squad 不实现当前步骤内取消。后续版本如要扩展，须另行更新契约与验收证据。

## 2. 验证状态与待验证项

- **已在 Linux 验证（GitHub Actions `agker-v2-fpk` run 49574444750，commit `b0b53cf`）**：`scripts/verify.sh`（cargo fmt、严格 clippy `-D warnings`、`cargo test --workspace`、前端 JS 语法、5 组 Node 单测、包检查器正反例、shell 语法）全部通过；`scripts/test-browser.sh` 全量浏览器门禁通过；`tests/chat-stop-ui.mjs` 通过；Unix 取消与进程组用例通过。
- **取消机制已在 Linux 验证**：`cargo test -p agker-web cancellation_tests`（20 项）与 `cargo test -p agker-agents` 在 ubuntu-24.04 全部通过。
- **FPK 已构建并通过隔离审计**：在 Debian 12（glibc 2.36）容器内以 `AGKER_NOSIGN=1` 构建 0.1.11-2，`scripts/package-check.sh` 与 `scripts/test-package-lifecycle.py`（预安装不建用户数据、启动/状态/幂等、停止、数据与 npm 全局保留、升级备份、已保存端口、活跃锁拒绝、陈旧 PID 保护、平铺布局复用、冲突拒绝、卸载保留数据）全部通过，内置 Node 运行时可用。
- **Windows 侧唯一已知失败**：`cargo test -p agker-web` 的 `tests::node_env_prepends_runtime_dirs` 断言 Linux 风格 PATH / LD_LIBRARY_PATH，只在 Windows 失败；Linux 通过。
- **仍未验证（不得声称已验收）**：
  - fnOS 真机安装、升级与回滚：本机到 fnOS 测试机的 SSH 通道当前不可用（Git for Windows 缺 `connect.exe`；代理 CONNECT 返回 200 但收不到 SSH banner），因此该 FPK 尚未在 fnOS 实装。
  - 真实 Agent/CLI 进程被终止的端到端行为：Linux CI 使用隔离 fixture，不等同真实供应商进程。
  - 真实供应商账号、真手机浏览器等真实环境行为。
  - 签名与正式发布流程（本包始终为未签名测试包）。

## 3. 未签名 FPK（0.1.11-2）

| 项 | 值 |
| --- | --- |
| 文件 | `agker-0.1.11-2-x86.fpk` |
| 大小 | 52,885,385 字节 |
| SHA256 | `c088a5011e35a8bf3f805879ce10c414242fb253ce312c9732bbf40743df65f8` |
| 构建 commit | `b0b53cf13ab58528a823a3e0d1891f1386ccbdcf` |
| 工作流 | GitHub Actions `agker-v2-fpk` run 49574444750，任务分支 `antumi/60d4e1f1-agker-v2-antumi-t3-code-orca` |
| 构建环境 | Debian 12 容器（glibc 2.36）、Rust 1.100.1、fnpack 1.3.3（SHA256 `1464d6aa9b995ebecb263c5ec60f0f4a7cbf45e0ce887836755fd65abd647d1e`）、内置官方 Node 22.24.0 |
| 二进制 glibc 上限 | `GLIBC_2.34`（不高于 fnOS / Debian 12 的 2.36） |
| 签名 | 无（`AGKER_NOSIGN=1`），仅供测试，不得当作正式发布包 |

安装方式（测试用途）：

1. 在该次 Actions 运行的 artifact `agker-v2-fpk-49574444750` 中下载解压，取 `agker-0.1.11-2-x86.fpk` 与同名 `.sha256`。
2. 先核对哈希：`sha256sum -c agker-0.1.11-2-x86.fpk.sha256`。
3. fnOS 应用中心使用「手动安装 / 本地安装」选择该 FPK；未签名包会有安全提示，属预期。
4. 不要覆盖或干扰官方 agker 服务的安装目录与 `AGKER_HOME`；安装前确认目标机不是同一个实例。
5. fnOS 实机安装尚未验证；若失败请保留安装日志与 `/vol1/@appcenter/agker` 之外的安装路径信息。

## 4. 文案与交付纪律

界面、验收报告与交付说明涉及取消时，使用准确表述：

- 普通聊天：已记录取消请求 / 已请求停止（仅 plain chat）。
- task：本版本不支持运行中取消；未停止当前执行。
- squad：已请求结束当前步骤后停止；当前步骤允许自然完成，当前进程可能仍在运行。
- 通用：不要写「真实进程已停」「已强杀」「已中断当前步骤」；如未实测 Linux/FPK，明确标注「Linux/FPK 仍待验证」。

## 5. 相关入口

- 会话取消契约：[35-conversation-cancel-contract.md](35-conversation-cancel-contract.md)
- 协作合同：[22-collaboration-contract.md](22-collaboration-contract.md)
- 验收快照：[34-round2-integration-acceptance.md](34-round2-integration-acceptance.md)
- 开发交接：[DEVELOPMENT.md](../DEVELOPMENT.md)

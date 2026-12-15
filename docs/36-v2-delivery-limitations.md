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

- **已验证范围**：本地网关 + 确定性夹具 + 本地 Chromium 回归（见 [34-round2-integration-acceptance.md](34-round2-integration-acceptance.md) 与门禁脚本）。夹具 CLI 不等于真实 Agent，假上游不等于真实供应商。
- **Linux 仍待验证**：Unix 进程组终止与有界等待尚未在 Linux 实测。
- **FPK 仍待验证**：本轮未在 Linux/fnOS 环境完成 FPK 打包、安装、保数据升级与回滚验证；不得把本地夹具验收表述为 FPK 或 NAS 已验收。
- **真实环境仍待验证**：真实供应商账号、真实 Agent 长任务取消表现、真手机浏览器等未在本轮覆盖。

## 3. 文案与交付纪律

界面、验收报告与交付说明涉及取消时，使用准确表述：

- 普通聊天：已记录取消请求 / 已请求停止（仅 plain chat）。
- task：本版本不支持运行中取消；未停止当前执行。
- squad：已请求结束当前步骤后停止；当前步骤允许自然完成，当前进程可能仍在运行。
- 通用：不要写「真实进程已停」「已强杀」「已中断当前步骤」；如未实测 Linux/FPK，明确标注「Linux/FPK 仍待验证」。

## 4. 相关入口

- 会话取消契约：[35-conversation-cancel-contract.md](35-conversation-cancel-contract.md)
- 协作合同：[22-collaboration-contract.md](22-collaboration-contract.md)
- 验收快照：[34-round2-integration-acceptance.md](34-round2-integration-acceptance.md)
- 开发交接：[DEVELOPMENT.md](../DEVELOPMENT.md)

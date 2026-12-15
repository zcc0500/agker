# 会话取消契约

`chat.stop` 是 JSON-RPC 请求，参数为 `conversationId`、`runId`，可选 `requestId`。只有普通聊天（plain chat）运行注册项可由它停止；task 与 squad 运行不接受该请求，返回 `-32602`，消息为 `only plain chat runs can be stopped; task runs do not support in-flight cancellation and squad runs cancel between steps`。对于普通聊天运行，如果 `conversationId` 或提供的 `requestId` 与登记信息不匹配，也返回 `-32602`，消息为 `cancellation identifiers do not match the registered run`。

一个会话同时只允许一个普通会话 run 在跑；超出时 `chat.send` 返回 `-32009`，客户端提示用户等待或先停止当前运行。本项目不提供客户端排队。

## 交付口径（v2 本版本）

- **`chat.stop` 只对 plain chat 生效**：task 运行不支持运行中取消（in-flight cancellation），squad 运行也不通过 `chat.stop` 取消。对 task/squad 调用 `chat.stop` 会被 `-32602` 拒绝，不记录取消，也不改变运行状态。
- **task 不支持运行中取消**：本版本不实现 task 运行中取消，不得在界面或文档中声称已停止 task 的当前执行或子进程。
- **squad 仅步间取消**：`squads.cancel` 只写入持久化的 `cancelRequested` 标记，当前正在执行的 step 允许自然完成；`cancelRequested` 在当前 step 结束后生效（当前 step 成功完成则运行转 `cancelled`；当前 step 失败则 `failed` 优先，保留 `cancelRequested` 与审计）。已排队的后续步骤不再启动。
- **不声称真实进程已停**：上述所有取消都只是持久化状态/取消信号请求，不构成 Agent/CLI 子进程已经退出的确认；不得写「进程已停止」「已强杀」等表述。
- **Linux/FPK 仍待验证**：Unix 进程组终止、有界等待以及 FPK 打包/安装/升级尚未在 Linux/FPK 环境完成验证；本地夹具与模拟网关通过不等于 Linux/FPK 实测通过。详见 [36-v2-delivery-limitations.md](36-v2-delivery-limitations.md)。

成功响应包含 `conversationId`、`runId`、`cancelRecorded`、`runStatus`、`signalRequested`、`signalDelivery`：

- `cancelRecorded`：本次请求是否在持久化层成功记录取消；不是进程退出确认。
- `runStatus`：持久化运行状态；取消成功时为 `cancelled`，若运行已经终结则返回已有终态。
- `signalRequested`：本次是否已提交/安排取消信号请求；不表示信号已送达或进程已退出。
- `signalDelivery`：`pending-attach` 表示取消已持久化且请求已提交，但运行句柄尚未附加；不承诺最终一定送达。`delivered` 仅表示已实际调用运行取消句柄且句柄报告送达；句柄返回 `false` 为 `not-available`。`already-requested` 表示当前运行登记仍能确认此前已请求信号。`not-available` 表示没有可确认送达的句柄，也用于 `stop_without_entry` 对已取消终态的幂等重试（`signalRequested:false`），不表示曾送达信号。
- 状态映射：`AwaitingAttach` → `signalRequested:true` / `pending-attach`；`NoHandleTerminal` → `false` / `not-available`；实际调用 closure 后 → `true` / `delivered` 或 `not-available`；`AlreadyRequested` → `true` / `already-requested`。已终结运行及 `stop_without_entry` 的重复取消 → `false` / `not-available`。

以上均不等于 Agent/子进程已经退出；`cancelled` 是持久化取消状态。

持久化取消使运行最终状态记为 `cancelled`；运行终结后到达的事件不会被接受来改写终态。上述持久化与事件拒绝行为以当前实现为准。Unix 进程组终止与有界等待已在 Linux CI（run 49574444750）的取消/进程组用例中通过；未签名 FPK 0.1.11-2 已在 Debian 12 容器内构建并通过隔离生命周期检查，但 fnOS 真机安装与升级尚未验证（详见 [36-v2-delivery-limitations.md](36-v2-delivery-limitations.md)）。

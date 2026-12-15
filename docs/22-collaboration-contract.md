> 公开源码说明：本文为分阶段历史记录，部署主机地址、上传目录及开发机路径已泛化；部分旧方案已被后续实现取代。当前开发入口见 [开发交接](../DEVELOPMENT.md)。

# 协作、外观和手机端本轮实施合同

状态：2026-12-13 冻结合同，非验收报告。竞品研究已收敛至docs/20、docs/21；实施、失败记录和最终验收状态见docs/23，不能把本合同提案当成已交付能力。

## 核心范围

原 `squads.send` 把同一原始 prompt 发给每个成员，属于串行广播，不是结果交接。本轮新增持久化顺序交接运行：明确每步职责、传递有界前序输出、失败停止、记录步骤和会话、最终人工验收。先实现可靠的顺序工作流，不伪称 DAG 并行、worktree 隔离、真实工具审批或独立 daemon 重新接管。

## 五名实现者边界

1. store：`crates/agker-store/src/lib.rs`、`backend.rs`/对应测试、新 `collaboration.rs`/测试；运行 schema/API，以及外观验证。
2. runtime：`crates/agker-web/src/main.rs`、`conversation_runtime.rs`、新协作运行模块/后端测试；RPC、后台执行、启动恢复、token、路由。不可改 store。
3. team：新 `dist/lib/collaboration-view.js`、`dist/collaboration.css`、`index.html` 仅 `view-team` 内部、新团队浏览器测试。不可改 app.js。
4. appearance：`dist/lib/appearance.js`、`dist/style.css`、新外观浏览器测试。
5. mobile：新 `dist/lib/mobile.js`、`dist/mobile.css`、`index.html` 的 team 外部、新手机浏览器测试。

主线：`app.js` 接线、公共测试清单、包校验/构建、文档与集成。两名独立审查者在实现完成后检查，不以现有全绿免审。三研究+五实现+两审查共十路；完成者可复用。仅未完成且连续五分钟无活动者更换。

## RPC 冻结

所有新 `squads.*` 方法均验证 params.token。DTO camelCase。旧 create/list 保持兼容。

- `squads.run {squadId,prompt,requestId,steps:[{agent,role,instruction}]}` -> `{accepted:true,duplicate:boolean,run:Run}`。1..10 步，agent 必须属于该团队并支持对话；同一 Agent 可承担不同职责，不更改 squad_members 主键。requestId 唯一于 squad，同 requestId 同输入返回同 run；不同输入拒绝；重复检查早于 busy 检查。
- `squads.listRuns {squadId,limit?}` -> `Run[]`，限量，按新到旧。不回凭据。
- `squads.getRun {runId}` -> `Run`（含步骤和有序审计）。
- `squads.cancel {runId}` -> `Run`。诚实语义：请求停止后续步骤；当前 CLI 可继续至返回。不能假称已强杀。终态不能复活。
- `squads.review {runId,decision:'accept'|'reject',note?}` -> `Run`。只可从 review，reject 必须非空原因；第一次决议生效，不能修改终态或来自迟到 callback。

`Run`: id,squadId,prompt,requestId,status,cancelRequested,createdAt,updatedAt,steps,events。
`Step`: id,position,agent,role,instruction,status,conversationId:null|string,output,error。运行冻结角色/指令快照；前序数据必须标作参考而非新增系统权限。交接总预算在各个已完成前序之间分配，不能因最早输出过长而饿死直接前序。步骤引用的会话禁止删除（包括已完成运行），避免记录链接悬空；历史清理/级联删除另行设计。
`Event`: id,kind,note,createdAt,stepId:null|string，按顺序返回。错误必须安全，不携带供应商响应/秘密。

状态：running -> review -> done|rejected；任一步失败 -> failed，下游 skipped；取消请求 -> cancelled（当前步成功完成后；若当前步失败则 failed 优先，保留 cancelRequested 和审计，不能用“已停止”掩盖执行失败）；重启时旧 running -> failed，清楚说明无法重新接管原进程。所有写状态带精确 run/step ID 与事务，失效回调不能覆盖终态。用户重新执行生成新 requestId/run，不重用旧尝试。

v2 交付口径补充：本版本不实现 task 运行中取消；squad 仅步间取消，`squads.cancel` 写入的 `cancelRequested` 是持久标记，在当前 step 自然结束后生效（当前步失败则 `failed` 优先），不表示正在执行的 CLI/Agent 子进程已停止；界面与交付说明不得声称真实进程已停。Linux/FPK 仍待验证。完整边界见 [36-v2-delivery-limitations.md](36-v2-delivery-limitations.md)。

## Store 合同

公共类型 `CollaborationStepInput`（agent/role/instruction）、`CollaborationRun`/Step/Event/Start（Start含 run,duplicate）。方法（实现者如需微调须及时通知 runtime 同伴）：
- collaboration_start(squad_id,prompt,request_id,&[StepInput]) -> Start
- collaboration_get(run_id) -> Option<Run>
- collaboration_list(squad_id,limit) -> Vec<Run>
- collaboration_step_start(run_id,step_id,conversation_id) -> Run
- collaboration_step_finish(run_id,step_id,output,error:Option<&str>) -> Run
- collaboration_cancel(run_id) -> Run
- collaboration_review(run_id,accept:bool,note:Option<&str>) -> Run
- collaboration_recover_interrupted() -> usize

同队只允许一个 running，review 不算运行。输入限量、输出限量、UTF-8安全截断/拒绝，禁止持锁await。error采用显式类型且不把SQL/凭据直接回给网页。启动恢复只在网关独占 home 锁后调用。

## 外观字段冻结

保留 palette 五值 terracotta/indigo/nord/paper/catppuccin、mode system/light/dark、density comfortable/compact、fontScale .85..1.3。
新增：contrast standard|high（默认standard）；motion system|reduced（system）；messageWidth comfortable|wide（comfortable）；rounding subtle|rounded（subtle）。固定白名单 dataset/CSS 变量，不接受任意CSS。服务端持久化；旧库缺新字段使用默认。客户端本地缓存仅用于启动显示，不覆盖服务器真值。

## 手机/CF边界

本轮落地响应式浏览器：导航、抽屉关闭、触控、窄屏协作、动态viewport，不冒充原生App、推送或设备配对。CF研究单独记录Tunnel+Access与自定义relay差异；当前/session非设备身份认证，未经确认不得公网部署。不可将NAS/代码/会话/密钥上传外部设计或中转服务。

## 集成门禁

离线Rust+strict Clippy；协作实际网关夹具验证上下文传递、失败停止、幂等/断线重连/重启恢复/人工决议；真实Chromium运行团队、外观、360/390/768手机交互；既有完整门禁不得退化；包内资源覆盖必须真实生效。夹具不等于真实供应商或手机真机。未完成时明确状态，不宣布全量完成。

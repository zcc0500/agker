# 开发交接

## 1. 接手时先知道的事

这是一份可继续开发的当前源码快照，不是从原 Antumi 迁入的完整 Git 历史。现有 Release `v0.1.11-1` 是未签名候选；其最初标签指向仅有占位 README 的提交，不要用它取源码。请克隆 `main`。

公开整理未改业务 Rust/前端逻辑，主要改动是删除开发机绝对路径依赖、测试运行入口可移植化、文档脱敏和重绘打包图标。历史文档可能有旧版本状态、已被否定的方案和不再存在的本地参考路径；本页优先作为操作入口，业务事实仍以代码/测试为准。

## 2. 开发环境与启动

推荐 Linux x86_64、当前 Rust stable（edition 2024）、C 编译器和构建工具、Python 3.12+、Node 22+、Git。打包另需 fnOS `fnpack`，完整捆绑 Node 模式还需 `patchelf`。

```bash
git clone https://github.com/zcc050/agker.git
cd agker
cargo build --locked -p agker-web
AGKER_HOST=127.0.0.1 AGKER_PORT=4780 \
  AGKER_HOME="$PWD/.local/agker" AGKER_PUBLIC="$PWD/dist" \
  ./target/debug/agker
# 浏览器 http://127.0.0.1:4780
```

环境变量只作用于命令，不需要系统级安装/代理修改。`AGKER_HOME` 放 SQLite、Agent 私有目录和运行配置，切勿提交。不要让调试运行使用生产数据目录。未设置 `AGKER_HOST` 时服务器会监听所有地址；开发务必显式设置 loopback。

前端 `dist/` 是源码：修改后刷新页面；FPK 构建会在隔离副本给资源打缓存戳，不修改此处的模块。没有 React/Vite 构建阶段，不需要为运行网关执行 npm install。

## 3. 测试

```bash
# 首次正常下载 Cargo.lock 对应依赖，随后执行完整静态/单元门禁
bash scripts/verify.sh
# 缓存依赖就绪后离线
AGKER_OFFLINE=1 bash scripts/verify.sh
```

浏览器门禁需要自行准备 Playwright 和 Chromium。为避免引入生产 Node 依赖，可装到临时工具目录（以下命令会联网下载）：

```bash
TOOLS_DIR="$(mktemp -d)"
npm install --prefix "$TOOLS_DIR" playwright@1.65.2
"$TOOLS_DIR/node_modules/.bin/playwright" install chromium
cargo build --locked -p agker-web
AGKER_PLAYWRIGHT_MODULE="$TOOLS_DIR/node_modules/playwright" \
  bash scripts/test-browser.sh
```

也可设置 `AGKER_TEST_NODE`、`AGKER_TEST_BROWSER_EXECUTABLE` 指向已有 Node/Chromium。脚本使用 loopback、临时数据和模拟 CLI；不使用真实供应商密钥，不安装 Agent，不访问 NAS。需具备本地浏览器所要求的系统动态库；缺少时按 Playwright 的报错准备环境，不将测试跳过说成通过。

`AGKER_BIN` 可切换网关二进制，`AGKER_TEST_PUBLIC` 可切换前端资产。默认 `target/debug/agker` + `dist/`。关键回归包括：

- `tests/task-conversation-real-gateway.mjs`：任务历次执行、讨论、分页、关系保护。
- `tests/collaboration-real-gateway.mjs`：前序结果交接、阻断、取消和人工验收。
- `tests/restart-recovery.mjs`：强制中断网关后的恢复与幂等。
- `tests/model-manager-ui.mjs`：模型列表、路由、异步保存草稿保护。
- `tests/ui-region-boundaries.mjs` / `mobile-ui.mjs`：区域边界、主题和窄屏。

原候选完成过 253 项 Rust 测试及 15 组浏览器门禁，历史记录见 docs/34；那不是每一版都自动通过的保证。真实模型/账号和真手机验收必须另做并明确记录。

## 4. fnOS 安装包

只针对 x86_64 Linux。`fnpack` 请从官方渠道自行配置到 PATH；本仓库不打包系统工具、私钥、Node 或 libatomic 二进制。

```bash
# gcc 的标准库查询可找到libatomic时不必设该变量；否则指定目标平台文件
AGKER_LIBATOMIC_SOURCE=/absolute/path/to/libatomic.so.1 \
AGKER_SKIP_NODE=1 AGKER_NOSIGN=1 AGKER_DELIVER_DIR="$PWD/deliver" \
  bash fpk/build.sh 0.1.11-2
```

`AGKER_SKIP_NODE=1` 使用应用私有运行时引导，首次安装 Agent 可能下载经校验的 Node。若要打包已有完整 Node/npm 运行时，提供 `AGKER_NODE_SOURCE`：目录包含 `bin/node`、`bin/npm`、`bin/npx`、`lib/node_modules` 及所需 `lib/libatomic.so.1`，不能指向开发机不存在的旧 Antumi 目录。

签名模式由 fnpack 自己的合法签名配置处理。不要将签名密钥放入仓库。未签名包通过正常应用中心界面确认，不绕过信任检查。升级前备份并保留原端口；**不要卸载旧应用，不使用会先卸载的 install-local 来升级**。

## 5. 建议交接顺序（未完成项）

| 优先级 | 工作 | 可验收的终点 |
|---|---|---|
| P0 | Agent 私有 scope 认证/readiness | 能区分已安装、已认证、可对话；真实账号两轮连续对话；不借用无关用户配置 |
| P0 | 工具权限审批闭环 | CLI 请求 → 页面批准/拒绝 → 精确请求回复/审计；拒绝确实阻止工具；任务计划审批不替代工具批准 |
| P0 | 部署与访问安全 | 正常保数据升级并验证旧会话/项目/配置；完整身份认证后再考虑公网/CF |
| P1 | 新驱动完整协议 | OpenCode/Kimi ACP fs/terminal、认证/模型确认及路由；不支持的能力明确拒绝 |
| P1 | 独立 daemon | 网关重启可重新接管进程、事件重放和停止；现在仅标记中断，不声称已接管 |
| P1 | 工作区/手机 | PTY resize/reconnect、Git 写操作/worktree、真手机键盘与缩放、openat2级保护 |
| P2 | 产品扩展 | 多渠道、调度、插件、自定义页面、知识库等按全量基线逐项落实 |

Claude/Codex/Gemini 与新 ACP 驱动的能力并不相等；Gemini 尚无原生会话恢复。协作现在是顺序工作流，不是任意 DAG 或并发编排。模型代理不是四协议完整实现。不要用测试夹具代替真实账号或宣称全量对齐。

## 6. 对照入口

- 全量差距：docs/07；架构：docs/02、13。
- provider：docs/14、17；新 Agent：docs/29、33。
- 协作合同：docs/22-collaboration-contract.md；操作：docs/24。
- 任务会话合同：docs/30、31；最近验收：docs/34。
- Orca/T3/Antumi 固定源码对照：docs/25、26、27。研究克隆和开发期代理插件不在源码包内，也不是运行依赖。

如需多人一起开发，建议分别负责 `store/runtime`、`agents/provider`、`dist/UI`、`packaging/tests`，跨模块变更先约定 RPC 字段和状态语义。PR 必须说明真实验证范围及未覆盖项。

## 7. Linux CI 备选门禁（GitHub Actions）

`.github/workflows/agker-verify.yml` 在 GitHub 托管的 `ubuntu-24.04` 上依次执行 `cargo build --locked -p agker-web`、`bash scripts/verify.sh`、`bash scripts/test-browser.sh`，作为 fnOS 之外的 Linux 门禁备选（尤其在 fnOS 无法稳定运行浏览器门禁时）。

- 触发与权限：`workflow_dispatch`、`push`/`pull_request`（`main`）；工作流只有 `contents: read`，不使用 `pull_request_target`、secrets、缓存写入或任何仓库写入。
- 版本精度：Rust 精确固定为 `1.100.1`（`rustup` 安装后逐字比对 `rustc --version`，不匹配即失败；edition 2024 的最低要求是 1.85）；Playwright 精确固定为 npm 版本 `1.65.2`，并执行 `playwright install --with-deps chromium`。Node 写 `22`、Python 写 `3.12`，这两项是**版本范围**，运行时解析为当时最新的 22.x / 3.12.x，并非精确版本；`build-essential`/`pkg-config` 取 runner 当次 apt 源版本。四个第三方 Action 固定到完整提交 SHA，并标注其对应标签：checkout `v7.0.1`、setup-node `v7.2.0`、setup-python `v7.1.0`、upload-artifact `v7.0.2`。
- 浏览器门禁只用本次源码构建的 `target/debug/agker` 与仓库内 `dist/`；不接真实供应商账号、不安装 Agent、不访问 NAS。
- 产物写入：`ci-artifacts/` 是工作区内的**非隐藏**目录，在检出源码后立即创建（早于 apt/rustup 等可能失败的步骤）。`toolchain.txt`、`verify.log`、`browser-gates.log` 写入其中；浏览器门禁的 `mktemp` 临时目录通过 `TMPDIR` 指向 `ci-artifacts/tmp`，因此截图与报告也落在同一目录树。**上传范围逐项列出，不整目录上传**：`ci-artifacts/toolchain.txt`、`ci-artifacts/verify.log`、`ci-artifacts/browser-gates.log`，以及 `ci-artifacts/tmp/agker-browser-gates-*/` 下现有测试实际写出的 `*.png`、`report.json`、`computed-regions.json`。`ci-artifacts/tmp` 同时是各测试临时 `AGKER_HOME` 的父目录（SQLite 数据库、fixture bin、运行配置），整目录上传会一并带走这些内容，因此不作为上传路径。上传步骤为 `if: always()`、保留 7 天，`if-no-files-found: warn`（无产物不算失败）。upload-artifact 默认排除隐藏文件与隐藏目录内容，所以目录名取非隐藏；本工作流不再设置 `include-hidden-files`，沿用该默认行为（预期证据都在非隐藏路径下）。
- 步骤语义：门禁命令与本地完全一致，不为 CI 跳过或放宽任何一项。浏览器门禁只在**源码检出、网关构建、Playwright/Chromium 安装三步都成功且 job 未被取消**时执行；`scripts/verify.sh` 失败不阻止它，两类结果一次拿全，但 job 仍判定为失败。上述三步任一失败或 job 被取消时，浏览器门禁会被跳过——跳过不能读成通过。
- 不覆盖：fnpack/FPK 构建、包生命周期与安装验收、第三方源发布、真实模型/账号与真手机验收；这些仍在 fnOS 或单独授权窗口内进行。
- 工作流存在不等于门禁已通过；结论必须以 GitHub 上针对具体提交的实际运行结果为准。Windows 上既有的 clippy/test 限制不因 CI 存在而改变。

## 8. Agent 安装版本限制（当前）

- `kimi` 的安装 spec 固定为 `@moonshot-ai/kimi-code@2.9.1`（依据官方元数据声明的兼容范围锁定）；其余 Agent 仍按包名安装，不带版本。
- 卸载始终使用基础包名，因此固定版本的安装可以被正常移除；检测与目录定位不受版本影响。
- 本轮**未做**真实账号认证与连续对话验证：安装完成只代表 npm 写入成功，不代表该版本已认证或可对话。
- npm 退出码为 0 但已安装 CLI 无法回报版本时，安装按失败上报（不再显示为完成），已写入的文件保留、不自动卸载，诊断见 `$AGKER_HOME/logs/agent-install.log`。
- 版本探测先看 CLI 自身的退出码：只有退出码为 0 才采用其 stdout；非零退出即使打印了版本样输出也按探测失败处理，写入日志的诊断行有长度上限（单行 200 字符），且不会为了凑一个成功结果而重试。
- 安装成功只认私有 prefix（`$AGKER_HOME/npm-global/bin`）内新链接的 CLI：prefix 内没有该 CLI 时按“未安装成功”上报，其他目录（包括 PATH 上已有的旧 `kimi`）永远不会被当成本次安装的结果。该判定是纯函数，只看 prefix 目录，不读取任何环境变量。
- **原始输出不通过进度事件发送**：安装进度只有固定阶段串（`install:starting`、`install:running`、`install:verifying`），npm 的 stdout/stderr 不转发给客户端；Node 引导阶段仍是 runtime 的固定阶段标签（`node:*`）。失败事件与卸载结果使用稳定文案，不含私有路径与 npm/CLI 输出。
- **成功事件里的 `version` 是校验后的版本标签，不是原始输出**：只有 CLI 以 0 退出、且首个非空 stdout 行**按原样**是版本标签形状时才采用。允许 ASCII 字母数字、点、连字符、加号、下划线和 token 之间的单个空格，且必须含数字与点（`2.9.1`、`0.9.1-fake`、`codex-cli 0.5.0` 照常通过）；路径分隔符、URL/冒号、等号、控制字符、首尾空白、连续空格、超过 64 字符的行一律拒绝。拒绝即按 `VersionProbeFailed` 失败上报：日志只写有界诊断，不截断后当成功，也不改写真实版本。
- **本地日志有界（达上限即停止追加，不轮转）**：npm/CLI 原始输出、私有 prefix 路径、npm argv 与退出码只写入 `$AGKER_HOME/logs/agent-install.log`（`AGKER_HOME` 未设置时写到 stderr）。每条记录按 200 字符截断，多行消息拆成多条有界记录，失败摘要只保留尾部 20 行；文件总量硬上限 256 KiB。到达上限后**停止追加**：写入一行固定文案的停止标记（`size cap reached; appending stopped; …`，只由常量与时间戳构成，不含路径与工具输出），此后不再写入任何记录。本模块**不轮转、不改名、不截断**该文件。记账按**实际字节**（记录字节数 + 换行），并在任何记录被接受前为停止标记预留空间（按最宽时间戳计算），所以标记一定写得下、文件不会越过上限。**判定顺序先看“是否已停止”，再看“是否还装得下”**：停止标记一旦写入，该日志就此结束——触发标记的那条大记录会留下一点空间，标记之后即使剩余空间还够一条小记录，也不再写入任何字节，也不会再写第二个标记。
- **保留策略**：已写入的记录原样保留；超限后不删除、不移动、不生成 `agent-install.log.1`；旧版本遗留的 `agent-install.log.1` 不读取、不增长、不清理。**已超过 256 KiB 的既有文件按原样保留**，一个字节都不再增长，也不补写停止标记。需要重新开始记录时，由用户在应用停止后手动删除 `agent-install.log`（删除后恢复写入）。
- **同目录写者用 OS 文件锁协调**：写者通过日志旁边的稳定锁文件 `agent-install.log.lock` 上的操作系统文件锁互斥；锁用标准库 `std::fs::File::try_lock` / `File::unlock`（项目 Rust 1.100.1 已支持），**不再手写 `flock` / `LockFileEx` FFI**，依赖集不变；锁文件永不轮转、改名或删除，因此本进程与其他进程锁的是同一把锁。**持锁期间完成“读取当前长度 → 判定 → 写入”**，避免两个写者读到同一长度后双双越界。拿不到锁（等待 5 秒仍被占用、锁调用失败、锁文件打不开）或任何 I/O 失败（日志打不开、尾部读不出、写失败）时**一律放弃该条记录，绝不绕过锁写入**——代价是这条诊断丢失，但上限与“无锁不写”的性质保持成立。
- **适用边界**：该锁只是同目录写者之间的协调，不是访问控制，也管不住不遵守它的外部写者；停止追加意味着**超限之后的安装诊断不再落盘**，这是为收窄 `agents.log` 要读取的量而做的有意取舍，但**不构成对该 RPC 的读量上界**（见下条）。
- **`agents.log` 仍可整读该日志，该 RPC 不受 256 KiB 无条件约束**：`agents.log {lines}` 直接 `read_to_string` 回读 `agent-install.log`（默认 200 行、最多 2000 行）。256 KiB 只约束**本模块写入**的字节数；**已超过 256 KiB 的既有文件按原样保留**（不截断、不改名、不删除），因此 `agents.log` 仍可能整读一个大于 256 KiB 的文件。不能把“日志有硬上限”说成“该 RPC 的读取量有上界”。
- **写入失败不承诺原子回滚**：每条记录用一次 `write_all` 写成完整一行；`write_all` 中途失败时可能已经追加了部分字节，本模块**不回滚、不改写、不重试**，该条诊断即丢失，文件其余内容保持原样。写失败之后也不会改为无锁写入。
- **这不是完整隔离**：本地日志里仍保有原始输出与私有路径，且可经 `agents.log` 读出。本轮安装补丁只收窄“原始输出直接发给客户端”的面，不提供访问控制。
- **R06 未完成项（需另行修复，不在本轮写集内）**：`agents.log` RPC 没有 session token 校验（同文件内 `provider.save`/`provider.delete`/`provider.models`/`agentModels.set`/`provider.set`、settings 读写、`conversations.rename|archive|delete|search`、`tasks.conversations` 等都校验 `token`）；网关日志暴露面与 `/session`、跨站、非信任 host 的等价访问限制同属 `docs/07` 的 R06 未完成项。不得把当前安装补丁当作访问控制已完成。
- 已知边界（不在本轮写集内）：`agker-web` 在 Node 引导（`ensure_node`）失败时，仍把 runtime 的错误原文放进 `agent.event` 的 `failed` 事件，该字符串可能包含本地路径与镜像 URL，需要网关侧单独处理。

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

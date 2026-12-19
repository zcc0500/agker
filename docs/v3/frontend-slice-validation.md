# 前端切片接续验证（Windows，本地 loopback）

## 范围与接口

- React 18 + Vite 6 静态前端，`web/dist` 不提交；`npm run build` 同时构建服务端与前端。
- `node scripts/verify.mjs` 纳入前端 TypeScript 检查与 Vite 构建；浏览器门禁单独执行 `npm run test:web`。
- 不修改 RPC/WS 公共接口、数据库或迁移；前端按现有 `chat.get.items[].body` 读取内容，按协议 2 发送 WS hello，重连重新读取快照。
- 任务、团队、工作区与尚未接入的设置分组明确占位，不宣称完成。
- 服务商目录探测成功不等于推理成功；CLI `unauthenticated` 不宣称已登录。模板选择只保存现有 templateId，不能证明后端已将系统提示词送入 CLI。

## 启动

以下为 Git Bash / Linux shell 命令（数据目录必须使用测试用的新目录）：

```bash
npm ci
npm run build
AGKER_HOST=127.0.0.1 AGKER_PORT=4790 \
  AGKER_HOME="$(pwd -W 2>/dev/null || pwd)/.local/frontend-demo" \
  AGKER_PUBLIC="$(pwd -W 2>/dev/null || pwd)/web/dist" \
  node build/server/agker-server.cjs
# 本地 URL: http://127.0.0.1:4790/
```

不设置 `AGKER_PUBLIC` 仍返回服务端内置占位页；未修改 FPK 集成。

## 测试设计

`tests/frontend-real-server-e2e.mjs` 使用临时 AGKER_HOME、随机访问口令、随机服务商密钥及随机 32 字节加密密钥；真实服务端/SQLite/RPC/WS，provider 只在 loopback 列模型，不调用真实推理。Agent 包在临时目录由 npm pack 生成并通过真实 Agent 安装 RPC 安装；registry 指向 loopback，浏览器阻止非 loopback HTTP 请求。

覆盖首启口令、检测、真实新设备登录、服务商密钥提交清空/目录任务回读、模板多 Agent 绑定、真实 npm 安装、路由 UI 保存、外观保存/取消/回读、移动占位与会话列表；随后要求流式输出、工具步骤、stopRequested → stopped、刷新回读。DOM/存储/URL/WS/日志检查不含测试密钥。所有定位等待 90 秒；失败打印浏览器错误、实际服务日志并截图；清理临时数据。

## 独立复核补充（接续复核，未改代码）

- test-results 现有 agker-e2e-v22.24.0.log 为旧失败日志、agker-e2e-v26.15.0.log 为启动日志，均不能作为新成功摘要；E2E 成功时只写 stdout，需要另外落退出码。
- 设置草稿取消：复核时 Appearance 页的「取消并回读」只调用 settings.get 回读、未调用 applyAppearance，原 E2E 仅在保存过 light 时才断言回读结果，未真正区分“草稿被应用”与“取消后未回滚”。已在 `tests/frontend-real-server-e2e.mjs` 补断言：草稿必须实际改变、草稿期间 `data-theme` 不得变化、取消后受控 select 必须回到服务端值；若真实实现存在草稿泄漏，该断言会失败而不是被保存值掩盖。
- revision 保护：服务端 `settings.set` 在 `db.immediate` 事务内按 `expectedRevision` 校验并拒绝过期写入（`AGKER_STATE_CONFLICT`），客户端从 `settings.get` 读取 revision 后提交，未见绕过的路径；仍需真实请求验证。
- Windows CLI 参数边界：runtime.ts 用 cmd.exe /d /s /c 调用 .cmd/.bat，并拒绝引号、百分号、感叹号、回车；用户提示词只经 stdin 传入，不放入命令行；取消时 taskkill /pid <pid> /t /f 按进程树退出。上述为我读代码的判断，仍需实测与真实 cmd 行为核对；另需核对 Windows 上非 .cmd 可执行文件、以及 taskkill 的退出是否被等待和记录。

## CI 浏览器 E2E 接入（2026-12-18）

- `package.json` 新增 `e2e` 脚本：`npm run build && node tests/frontend-real-server-e2e.mjs`。先在当前 job 构建服务端与前端，再运行现有真实服务端套件，不依赖其他 job 的构建产物。该 npm 入口不依赖 `tests/e2e/` 目录；入口缺失、构建或测试失败均非零退出。workflow 已在后续任务中接通此命令并提供脱敏摘要，见下方对应记录。
- 测试仍使用真实服务端、SQLite/RPC/WS、临时 `AGKER_HOME`、loopback fake provider 与临时 fake Agent 包；浏览器以 Playwright Chromium headless 启动，并阻断所有非 loopback 网络请求。没有真实供应商、真实 Agent 账号或 FPK 数据写入。
- 启动、页面关键路径、任务轮询与流式状态等待均保持至少 90 秒超时；失败路径保存 `test-results/agker-e2e-failure.png`，写入按版本命名的服务日志，并在 stderr 输出浏览器错误与服务日志尾部，便于 CI 定位。
- CI job 由 workflow 安装 Chromium 及 Linux browser dependencies，并直接调用 `npm run e2e`；E2E 输出捕获、脱敏 Step Summary 与失败 annotation 见下方任务分支记录。

前端切片本机复核（Windows loopback，使用已安装 Chromium 1255；两次均退出码 0）：

| 命令 | Node 22.24.0 | Node 26.15.0 |
|---|---:|---:|
| `npm ci --no-audit --no-fund` | 0 | 0 |
| `npm run build` | 0 | 0 |
| `npm test` | 0（96/96） | 0（96/96） |
| `npm run verify` | 0（8/8） | 0（8/8；此前一次 verify 退出 1，现有 squad 单测 `finish never deadlocks after finish-able cleanup` 断言 false !== true，原因未定位；未修改或弱化该测试） |
| `npm run test:web` | 0 | 0 |
| `npm run e2e` | 0 | 0 |
| `git diff --check` | 0 | 0 |

成功 E2E stdout 日志保存在忽略目录 `test-results/e2e-node22-20261218-final.log` 与 `test-results/e2e-node26-20261218-final.log`；通过结果包含 `status: passed`、`secretAbsentFromDOM: true`、`browserErrors: 0`，截图为 `test-results/agker-e2e-desktop.png` 与 `test-results/agker-e2e-mobile.png`。Node 22 运行使用其 npm CLI，并通过 `AGKER_TEST_NPM` 指向隔离的 npm CLI；未改依赖版本。

## E2E 失败诊断输出（2026-12-19）

- `tests/frontend-real-server-e2e.mjs` 对失败输出单行 JSON：`status`、`stage`、错误原因、浏览器错误、脱敏服务日志尾部及截图路径；阶段覆盖 health、browser_launch、first_run、provider、chat、task、squad、workspace。成功摘要不再包含临时 `AGKER_HOME`。随机访问口令/服务商密钥、临时目录及显式配置的浏览器可执行路径在终端与日志文件中脱敏；测试断言与超时均未放宽。
- Windows Node v26.15.0 真实服务端浏览器 E2E：`npm run e2e`，显式设置 `AGKER_TEST_BROWSER_EXECUTABLE` 到本机 Chromium 1255，退出码 0；摘要 `status=passed`、`secretAbsentFromDOM=true`、`browserErrors=0`。
- 失败路径验证：将 `AGKER_TEST_BROWSER_EXECUTABLE` 指向不存在的本地路径，执行 `node tests/frontend-real-server-e2e.mjs`，退出码 1，诊断阶段 `browser_launch`，服务日志尾部存在；复核输出不含配置的浏览器路径或临时 `AGKER_HOME` 路径。首轮默认浏览器路径缺失也曾失败，原因是本机 Playwright 期望 Chromium 1259 而已缓存 1255；显式配置后成功。
- 后续 workflow 收口见下方「E2E CI 摘要与任务分支验证」：真实 E2E stdout/stderr 捕获到忽略目录，保持原始非零退出；无条件发布脱敏 Step Summary，失败阶段附带 `::error` annotation。

## 2026-12-16 本机最终结果

| 命令 | Node 22.24.0 | Node 26.15.0 |
| --- | --- | --- |
| `npm run build` | 0 | 0 |
| `npm test` | 0（73/73） | 0（73/73） |
| `node scripts/verify.mjs` | 0（8/8 步） | 0（8/8 步） |
| `git diff --check` | 0 | 0 |
| `node tests/frontend-real-server-e2e.mjs` | 0 | 0 |

Playwright 1.66.0 默认期望 Chromium 1259，但机器缓存的可执行浏览器是 Chromium 1255；两版本 E2E 均显式设置 `AGKER_TEST_BROWSER_EXECUTABLE` 指向已安装的 `chromium-1255/chrome-win64/chrome.exe`，未下载浏览器。Node 22.24.0 是 npm `node@22.24.0` 包提供的便携运行时，不包含 npm-cli；Node 22 E2E 显式通过 `AGKER_TEST_NPM` 指向机器已安装的 npm CLI，由 Node 22 进程执行。上述初始工具发现失败（Node 26 默认浏览器路径、Node 22 未附 npm-cli）已在设置路径后重跑通过；不是业务测试失败。

关键浏览器覆盖：首启口令与 Agent 检测、独立新设备登录、服务商保存/模型目录回读/密钥输入清空、模板创建与多 Agent 绑定、真实 npm tarball 安装、模型路由保存、外观保存/取消/服务端回读、390×844 移动布局、会话流式文本与工具步骤、停止请求到终态、刷新后会话消息恢复。两版均检查浏览器 DOM/输入/本地与会话存储/URL/WS/服务日志无随机凭据，浏览器错误数为 0。

截图（两版 E2E 输出覆盖相同文件）：`test-results/agker-e2e-desktop.png`（会话流式与停止终态）、`test-results/agker-e2e-mobile.png`（390×844 任务诚实占位）、`test-results/agker-e2e-desktop-settings.png`（实际为会话界面）、`test-results/agker-e2e-v22.24.0-appearance.png`、`test-results/agker-e2e-v26.15.0-appearance.png`（保存/取消回读后的外观页）。手动目视复核桌面与移动截图，未见口令或密钥。

命令退出码由实际 PowerShell `$LASTEXITCODE` 采集；Node 26 的独立结果日志为 `test-results/node26-build.log`、`node26-test.log`、`node26-verify.log`、`node26-diff-check.log`。工作树可能包含其他成员累积的未提交内容；本轮未提交、未推送。v3 整体仍不完整：任务/团队服务端、FPK、Debian CI 等未在本切片交付或验证，不能据此宣称整体完成。

## 2026-12-16 独立复核（双版本全门禁重跑）

复核环境：Node 22.24.0 便携运行时 `agker-node22-tmp\node-v22.24.0-win-x64\node.exe`，`AGKER_TEST_NPM` 显式指向其内置 `node_modules\npm\bin\npm-cli.js`；Node 26.15.0 为系统 `C:\Program Files\nodejs\node.exe`，系统 npm。两版本均设 `AGKER_TEST_BROWSER_EXECUTABLE=%LOCALAPPDATA%\ms-playwright\chromium-1255\chrome-win64\chrome.exe`（未下载新浏览器，未放宽断言）。每个版本按 ci → build → test → verify → E2E → diff-check 顺序执行，不并行 E2E。

| 命令 | Node 22.24.0 | Node 26.15.0 |
| --- | --- | --- |
| `npm ci` | 0 | 0 |
| `npm run build` | 0 | 0 |
| `npm test` | 0（73/73） | 0（73/73） |
| `npm run verify` | 0（8/8 步） | 0（8/8 步） |
| `node tests/frontend-real-server-e2e.mjs` | 0 | 0 |
| `git diff --check` | 0 | 0 |

逐条退出码日志（独立目录）：`test-results/indep-review/node22-postfix-20261216-221822.log` 对应 Node 22 全流程，`test-results/indep-review/node26-postfix-20261216-221822.log` 对应 Node 26 全流程。此前命令前导失败日志中，`node22-20261216-220911.log` 为修复前 Node 22 的 ci/build/test/verify 首轮；`node26-20261216-221053.log` 为 Node 26 首轮；E2E 独立日志 `node22-e2e-*.log`、`node26-e2e-*.log`、`node26-e2e-strict-settings-*.log` 均在 `test-results/indep-review/` 下，各自带 `### EXIT[e2e]=0`。旧 `test-results/agker-e2e-v22.24.0.log` 为上一次失败残留，未作为依据；本次 E2E 成功输出已写入独立日志中的 `status: passed` 与 `### EXIT[e2e]=0`。

安全复核结论：

- 密钥不回显：E2E 断言 DOM、输入值、localStorage/sessionStorage、URL、WS 帧、服务端日志均不含随机服务商密钥和访问口令；服务商密钥输入在提交前清空；`assertNoSecrets` 也作用于第二浏览器上下文。
- revision 保护：设置保存携带 `expectedRevision`，服务端在 `db.immediate` 事务内校验过期并返回 `AGKER_STATE_CONFLICT`；服务端单测 `src/server/http/server.test.ts` 覆盖并发冲突。
- 草稿取消：E2E 断言草稿选择后 `data-theme` 不变、取消后受控 select 回到服务端已保存值、服务端值不变；覆盖保存 light 后连续两次取消 dark/system，以及刷新后再取消。
- Windows cmd 边界：单测覆盖 `/d /s /c` 固定形态、路径含空格引号、提示词只走 stdin、`%`/`!`/引号注入被拒绝且不 spawn、非零退出回显、abort 时通过 `taskkill.exe /pid <pid> /t` 杀进程树、非 Windows 保持 shell:false；双版本真实服务端 E2E 在 Windows 上以 `.cmd` 假 CLI 跑通流式文本、工具步骤、stopRequested → stopped 与刷新恢复。

本切片仍不代表三 Agent 真实推理认证；模型服务商只测 loopback 模型目录。团队 RPC 要求界面人工输入 plan/works，当前无自动规划 RPC，生产默认 runner 故意失败关闭；前端只展示失败，不伪称成员 Agent 执行。RPC 尚无历史 runs.list，刷新后不能从列表重新打开既有运行。Debian/FPK 全局门禁未在本切片验证。

## M7a 前端接入（2026-12-17）

- 文件范围：`web/src/main.tsx`、`web/src/styles.css`、`tests/frontend-real-server-e2e.mjs`、`web/README.md`、本验证记录。
- UI：任务列表/详情和真实 tasks 状态机；关联会话入口、提交审批、验收/返工原因、完成；团队预设选择/创建、人工计划派工、运行/工作状态、结果/错误、pause/resume/cancel/retry/close/finish 操作；技能扫描/绑定、MCP 登记/启停/绑定与显式“工具未批准”；工作区根/项目管理、文件树/UTF-8 预览、Git status/diff 只读。工作区只接收服务端允许根范围内的相对目录。
- 临时 E2E fixtures 全在独立 `AGKER_HOME`：技能文件、MCP stdio fixture、Git 项目与 README；临时 fake Agent 由本地 tarball 安装，假 provider 仅 loopback。测试断言路径穿越拒绝、Git 操作不改 index、MCP bind 不授权、任务完整审批/返工/完成及团队 runner 失败不假成功；DOM/URL/storage/WS/server logs 不含随机凭据。
- Node 22.24.0：`npm run build`、`npm test`（85/85）、`npm run verify`（8/8）、`node tests/frontend-real-server-e2e.mjs` 均退出 0；E2E 使用本机 Chromium 1255 与隔离 npm CLI。
- Node 26.15.0：`npm run build`、`npm test`（85/85）、`npm run verify`（8/8）、`npm run test:web`、`git diff --check` 均退出 0；E2E 用相同 Chromium 1255。
- 截图位于忽略目录 `test-results/agker-e2e-desktop.png` 和 `test-results/agker-e2e-mobile.png`，为最后一次通过的浏览器运行输出；测试结果 JSON 报告 `browserErrors: 0`、`secretAbsentFromDOM: true`。无截图、日志、临时 DB 或凭据文件纳入 Git。
- 当时未完成/非验收（截至 2026-12-17）：M5 端到端控制路径无法用真实成功执行 runner 验证，生产默认 runner fail-closed；历史列表 RPC 尚无。后续 `d7adb90` 增加只读 `runs.plan` / `runs.list` 和仅 loopback 进程内 runner 注入，但**没有**交付生产 runner、真实多 Agent 执行，也未接入前端运行历史列表。

## M7b 之后的状态校正（基线 d7adb906f4f8cd2fdf1539de123fe76a1f891ac7）

- M7a 的任务、技能/MCP、工作区前端接入证据见上方；对应后端切片提交为 `5793b23`（任务）、`6d0e6a4`（squad）、`2b4436c`（capabilities/workspace）、`93d68fe`（前端）。M1/M2/M3 前端与后端提交索引见 `docs/v3/11-milestones-wbs.md` §0.1。提交与源码只能证明代码/测试切片存在，不等于全量用户流程验收。
- `d7adb90` 增加 `runs.plan`（确定性只读 plan，不创建 run、不调用 runner）和 `runs.list`（分页/状态过滤/重启后读取），另有限制为 loopback 的显式进程内 runner 注入。生产默认 runner 仍失败关闭，前端仍要求手动计划与派工，尚未消费 `runs.list` 恢复历史。
- 按照本地真实服务端 + 隔离 AGKER_HOME + fake CLI/provider 的浏览器测试复现（Windows PowerShell）：

  ```powershell
  npm ci
  npm run build
  npm run test:web
  ```

  也可用记录中的具体入口 `node tests/frontend-real-server-e2e.mjs`。测试会生成临时假 Agent 包、loopback fake provider 与独立临时数据；不验证真实模型推理、真实 Agent 账号或生产 squad runner。本次文档收口未重跑浏览器 E2E，历史双版本结果与截图路径在上文，退出码/日志细节应以当次运行重新采集。
- 本次只重跑 `node scripts/verify.mjs`：Windows Node v26.15.0，退出码 0（8/8 步、96/96 单测、包检查器 9/9、DB/path smoke 15/15）。没有重跑 Node 22、浏览器、Debian 12/FNPack；这一结果不补足 M7 产包或真机验收。
- 全局限制仍是：真实供应商推理未验证；Debian/FNPack FPK 产物/sha256/identity 与真实 fnOS 安装升级卸载不在本记录的已验证证据中。

## E2E CI 摘要与任务分支验证（2026-12-19）

- `.github/workflows/agker-v3-fpk.yml` 中真实 E2E 步骤将 stdout/stderr 与退出码写入 ignored `test-results/` 文件；步骤用实际命令退出状态返回，不转换失败。既有 always artifact 上传保留；E2E job 与 `fpk.needs: [unit, e2e]` 保留。
- 后续 always 步骤从 E2E 单行 JSON 诊断中提取阶段、浏览器错误和服务日志尾部，只写公开 Step Summary 前执行路径、AGKER_HOME、凭据模式脱敏；缺少诊断/捕获文件时安全生成失败摘要。失败路径发 `::error`，不触碰 E2E 断言或等待。
- 本机 Windows Node v26.15.0：`npm run e2e` 用 Chromium 1255 退出 0（`status=passed`、`browserErrors=0`）；缺失浏览器路径测试退出 1，阶段 `browser_launch`，绝对路径被 E2E 诊断脱敏。摘要脚本通过临时 fixture 验证含敏感路径/值与捕获文件缺失两种情况。
- `npm test` 退出 0（96/96）；`npm run verify` 退出 0（8 步，96/96 单测、15/15 DB/path、包检查器 9/9）；`node --check tests/frontend-real-server-e2e.mjs` 通过；Prettier YAML parser 解析 workflow 成功，结构断言确认 E2E capture/always summary 与 FPK `needs: [unit, e2e]`。Actions job 结果与实际 CI Step Summary 需在 push 后读取，未验证前不宣称 CI/FPK 成功。

# Agker

面向 **fnOS / Linux 自托管**的多智能体工作台。v3 是从零重写的实现：**Node.js 22 + TypeScript 全栈**，
目标产物是 fnOS FPK（`0.2.0-1`）；当前不代表已有通过验收的包。

> **当前状态：多个 v3 垂直切片已落地，但完整产品尚未验收。** M1/M2 后端、M3 会话前端、M4 任务前后端、M5 团队后端、M6 技能/MCP/工作区前后端与 M7b 规划/历史读取已有代码；设置仍有占位，真实多角色 Agent runner 默认 fail-closed，真实供应商推理和 Debian/FNPack 产包、fnOS 生命周期未经本轮验证。细节与复现步骤见
> [docs/v3-known-limitations.md](docs/v3-known-limitations.md)，不可将代码切片等同完整交付。

## 快速开始（开发机）

```bash
npm ci
npm run build          # esbuild → build/server/agker-server.cjs（单文件、无原生依赖）
npm test               # 单元/契约；本次基线本机复核 96/96，通过不等于真实供应商可用
node scripts/verify.mjs  # typecheck → build → test → smoke(db+paths) → smoke(server)

AGKER_HOST=127.0.0.1 AGKER_HOME="$PWD/.local/agker-dev" AGKER_PORT=4790 \
  AGKER_PUBLIC="$PWD/web/dist" node build/server/agker-server.cjs
# 打开 http://127.0.0.1:4790/ ，或 GET /health、/api/meta、WS /ws
```

以上启动命令适用于 Bash/Git Bash（Windows 路径转换见 [前端验证记录](docs/v3/frontend-slice-validation.md)），使用隔离测试目录，勿指向生产数据。`AGKER_PUBLIC` 必须指向 `web/dist` 才会展示前端；不设时是服务端内置占位页。

开发机可以是 Windows 或 Linux；**运行目标固定 Node 22.24.0**。`target=node22` 只约束构建语法，不证明所有 API 兼容，目标 Node 与 Debian/FPK 仍需实跑验证。

## 目录

| 路径 | 用途 |
|---|---|
| `src/server` | HTTP/WS 服务端、`node:sqlite` 封装、迁移器、日志 |
| `src/shared` | 跨端共享：错误码、`AGKER_HOME` 与路径越界保护、WS 协议帧、版本 |
| `web/` | React + Vite 前端，构建输出 `web/dist`（不提交） |
| `scripts/` | 构建、测试、门禁、冒烟、包检查、生命周期、CI 入口 |
| `fpk/` | fnOS 包结构（manifest/cmd/config/wizard/ui）与打包脚本 |
| `.github/workflows/agker-v3-fpk.yml` | 门禁 + Debian 12 打包流水线 |
| `docs/v3/` | 架构、数据模型、路径保护、打包、CI 契约与里程碑现状 |
| `crates/`、`dist/`、`Cargo.*` | **v1/v2 旧 Rust 实现**，尚待独立清理，不属于 v3 |

## 门禁

```bash
npm test                          # 单元/契约测试
node scripts/verify.mjs           # 本机构建/单测/包检查器自测/冒烟，不含浏览器或真实 FPK
npm run test:web                  # 隔离真实服务端 + fake CLI/provider 的浏览器 E2E
bash scripts/lifecycle-test.sh    # 安装/升级/卸载（Git Bash 或 Linux）
node scripts/self-test-package-check.mjs   # 包检查器正反用例

# Debian 12 构建/打包/模拟生命周期（待目标环境验证，不等于浏览器或真机验收）
docker run --rm -v "$PWD":/work -w /work debian:12 bash /work/scripts/ci-fpk-debian12.sh
```

## 安全边界

- `AGKER_HOME`（默认 `/vol1/@appdata/agker`）放数据库、日志与 npm 全局目录：不入库、不导出。
- `/health` 永远开放；首启前 API/WS 仅允许 loopback。首启设置访问口令后，API 与 WS 需要设备 session cookie，写命令还需同源与 CSRF 校验；旧 `AGKER_ACCESS_TOKEN` 只保留兼容守卫，不替代设备会话。
- 路径访问一律经 `resolveWithin`（拒绝绝对路径、`..`、盘符/数据流、符号链接逃逸）。
- 打包必须 `AGKER_NOSIGN=1`；仓库不保管签名私钥，也不发布 Release。

## 许可与来源

沿用 **AGPL-3.0-or-later**（见 [LICENSE](LICENSE)），第三方来源见 [NOTICE](NOTICE)。
Antumi、Orca、T3 Code 仅作功能/协议研究参照，不代表官方背书或品牌授权。

# Agker

面向 **fnOS / Linux 自托管**的多智能体工作台。v3 是从零重写的实现：**Node.js 22 + TypeScript 全栈**，
产物是 fnOS FPK（`0.2.0-1`）。

> **当前状态：基座已落地，业务功能未交付。** 服务端可以启动、建库、迁移、提供 `/health` 与 WS 通道；
> 前端、设置中心、会话、任务、团队尚未实现，可访问的只有一个占位页。真实状态见
> [docs/v3-known-limitations.md](docs/v3-known-limitations.md)，不要按「已完成的完整产品」理解。

## 快速开始（开发机）

```bash
npm ci
npm run build          # esbuild → build/server/agker-server.cjs（单文件、无原生依赖）
npm test               # node --test，52 个用例
node scripts/verify.mjs  # typecheck → build → test → smoke(db+paths) → smoke(server)

AGKER_HOME="$PWD/.local/agker" AGKER_PORT=4790 \
  node build/server/agker-server.cjs
# 打开 http://127.0.0.1:4790/ ，或 GET /health、/api/meta、WS /ws
```

开发机可以是 Windows 或 Linux；**运行目标固定 Node 22.24.0**（esbuild `target=node22` 会拦住更高版本专有 API）。

## 目录

| 路径 | 用途 |
|---|---|
| `src/server` | HTTP/WS 服务端、`node:sqlite` 封装、迁移器、日志 |
| `src/shared` | 跨端共享：错误码、`AGKER_HOME` 与路径越界保护、WS 协议帧、版本 |
| `scripts/` | 构建、测试、门禁、冒烟、包检查、生命周期、CI 入口 |
| `fpk/` | fnOS 包结构（manifest/cmd/config/wizard/ui）与打包脚本 |
| `.github/workflows/agker-v3-fpk.yml` | 门禁 + Debian 12 打包流水线 |
| `docs/v3/` | 架构、数据模型、路径保护、打包、CI 契约（初稿） |
| `crates/`、`dist/`、`Cargo.*` | **v1/v2 旧 Rust 实现**，待删除，不属于 v3 |

## 门禁

```bash
npm test                          # 单元/契约测试
node scripts/verify.mjs           # 本地全量门禁（含冒烟）
bash scripts/lifecycle-test.sh    # 安装/升级/卸载（Git Bash 或 Linux）
node scripts/self-test-package-check.mjs   # 包检查器正反用例

# 完整链路（Debian 12 容器，与 CI 相同）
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

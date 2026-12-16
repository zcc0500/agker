# 01 架构基座

## 运行形态

单进程前台运行：`node agker-server.cjs`。同一个进程里托管 HTTP、WS 与 SQLite；不做多进程/多实例，
`AGKER_HOME` 下的数据库只允许一个写入者（fnOS 应用中心负责保证只有一个实例）。

| 项 | 决定 | 理由 |
|---|---|---|
| 运行时 | 内置 Node **22.24.0**（FPK 打包） | 与开发机（v26）解耦；`target=node22` 由 esbuild 强制 |
| 服务端 | `node:http` + `ws` | 零原生依赖，不需要 node-gyp |
| 数据库 | `node:sqlite`（`DatabaseSync`） | Node 22.13 起无需 `--experimental-sqlite`；无第三方驱动 |
| 构建 | esbuild 打单文件 CJS（`build/server/agker-server.cjs`） | 产物不依赖 `node_modules`，FPK 里只有一个 JS |
| 前端 | 静态资源由服务端托管（`AGKER_PUBLIC`） | 与前端构建方式无关；未接入时提供内置占位页 |
| 日志 | 一行一条 JSON，落 `AGKER_HOME/logs/agker.log` | NAS 上可 `jq` 检索；同时避免重复写 stdout |

## 目录约定（安装后）

```
<TRIM_APPDEST>/                 应用安装目录（fnOS 升级时整体替换）
  cmd/                          生命周期钩子（main / install / upgrade / config / uninstall）
  config/ wizard/ manifest       fnOS 元数据
  ui/                           应用中心入口配置与图标
  server/
    agker-server.cjs            服务端产物
    public/                     前端静态资源（可选）
    node/bin/{node,npm,npx}      内置运行时（npm/npx 是 shell shim）
    node/lib/node_modules/npm   官方 npm 本体
    VERSION build-info.json     版本与构建信息（包检查校验）

<TRIM_PKGVAR>/                  用户数据（升级保留，卸载默认保留）
  agker.db                      SQLite（WAL，含 -wal/-shm）
  port  agker.pid               运行标记（卸载时清理）
  logs/agker.log
  npm-global/                   内置 npm 的全局前缀（安装 Agent 用）
  upgrade-backups/              升级前的数据库快照
```

`AGKER_HOME` = `<TRIM_PKGVAR>`（应用数据根）。服务端在它下面自己建 `data/` 与 `logs/`，
**不要**在启动脚本里再拼一层 `data`，否则数据库会落到 `data/data/agker.db`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `AGKER_HOME` | fnOS：`/vol1/@appdata/agker`；Windows：`%LOCALAPPDATA%\agker` | 数据根，必须绝对路径 |
| `AGKER_HOST` | `127.0.0.1`（FPK 安装脚本显式导出 `0.0.0.0`） | 监听地址 |
| `AGKER_PORT` | `4790` | 1–65535 |
| `AGKER_PUBLIC` | 空 | 前端静态资源目录（绝对路径），空则用内置占位页 |
| `AGKER_PACKAGED` | 空 | `1` 表示由安装包启动（诊断页显示） |
| `AGKER_ACCESS_TOKEN` | 空 | 设了就必须带 `X-Agker-Token`；空则只允许回环访问 |
| `AGKER_LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error` |
| `AGKER_DEBUG` | 空 | `1` 时启动失败打印 stack |

## 启动与关闭

1. 读环境 → 校验（失败即非零退出，打印「哪一步失败 + 下一步」）。
2. 创建 `data/`、`logs/`（`0700`）。
3. 打开 SQLite（WAL、`busy_timeout=5000`、`foreign_keys=ON`、`synchronous=NORMAL`）。
4. 跑迁移（每个迁移一个 `BEGIN IMMEDIATE` 事务）。
5. 起 HTTP/WS，日志记录 `server.listening`。
6. `SIGTERM`/`SIGINT`：先关 WS 再关 HTTP，最后 `PRAGMA optimize` + `db.close()`；10s 未完成则强退 1。

## 基座已实现的路由

| 路由 | 说明 |
|---|---|
| `GET /health` | 存活与诊断，**永远开放**（安装/升级脚本与 NAS 应用中心依赖） |
| `GET /api/meta` | 版本、协议号、`firstRun` 标记 |
| `WS /ws` | `server.ready` / `ping`-`pong` / `echo`；未知帧回 `error` 帧 |
| 其他 `GET` | `AGKER_PUBLIC` 静态资源；未配置时返回内置占位页 |

除 `/health` 外的路由都要过访问控制（回环或口令），默认不裸奔。用户口令与设备会话由设置模块在数据库中实现，
本层只提供不会误伤的边界。

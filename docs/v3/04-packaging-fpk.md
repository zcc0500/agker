# 04 FPK 打包与内置运行时

## 产物与身份

| 项 | 值 |
|---|---|
| 包名 | `agker-0.2.0-1-x86.fpk` |
| 校验 | 同名 `.sha256` |
| 身份 | `deliver/fpk-identity.txt`（含 `version`/`sha256`/`node`/`node_sha256`/`fnpack`/`glibc_max`/`commit`/`run_id`/`signed=no`） |
| 签名 | **未签名**。构建必须显式 `AGKER_NOSIGN=1`；仓库不保管签名私钥、不发布 Release |
| 安装 | 只允许通过 NAS 应用中心正常界面安装；脚本不碰 NAS |

## 固定依赖（改值 = 改 pin，必须显式覆盖并在文档留痕）

| 依赖 | 固定值 |
|---|---|
| Node linux-x64 | `22.24.0`，SHA256 `d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2` |
| fnpack | `1.3.3`，`https://static2.fnnas.com/fnpack/fnpack-1.3.3-linux-amd64`，SHA256 `1464d6aa9b995ebecb263c5ec60f0f4a7cbf45e0ce887836755fd65abd647d1e` |

## 包结构

```
manifest  ICON.PNG  ICON_256.PNG
cmd/{main,common,install_init,install_callback,upgrade_init,upgrade_callback,
     uninstall_init,uninstall_callback,config_init,config_callback}
config/{privilege,resource}   wizard/{install,config}
ui/config  ui/images/*        app.tgz →
    app/ui/*
    app/server/agker-server.cjs  app/server/VERSION  app/server/build-info.json
    app/server/public/*（前端就绪后）
    app/server/node/bin/{node,npm,npx}  app/server/node/lib/node_modules/npm/*
```

## npm / npx shim（旧的 `Cannot find module '../lib/cli.js'` 根因）

官方 Node 发行版的 `bin/npm` 是指向 `../lib/node_modules/npm/bin/npm-cli.js` 的**符号链接**。
包检查禁止符号链接，所以不能直接拷链接；而 `cp -aL` 会把链接解引用成「npm-cli.js 的副本」，
副本按自身位置推算 `lib` 目录 → 直接 `MODULE_NOT_FOUND`。

v3 的解法是生成两个 shell shim（`fpk/build.sh`）：

```sh
#!/bin/sh
basedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$basedir/node" "$basedir/../lib/node_modules/npm/bin/npm-cli.js" "$@"
```

三道保证，缺一不可：

1. **打包时真实执行**：`node/bin/npm --version`、`node/bin/npx --version` 必须成功，否则构建立刻失败。
2. **真实 registry 冒烟**：`npm install --prefix <临时目录> is-number@7.0.0` 必须装上（离线环境可用
   `AGKER_SKIP_NPM_SMOKE=1` 显式跳过，但 CI 不允许跳过）。
3. **包检查的结构约束**：`server/node/bin/{npm,npx}` 必须小于 4096 字节、首行 `#!/bin/sh`、
   且包含 `<tool>-cli.js` —— 解引用成副本会立刻被拒绝。

## 构建

```bash
# Linux（或 CI 的 Debian 12 容器）
AGKER_NOSIGN=1 \
AGKER_NODE_SOURCE=/opt/node-v22.24.0-linux-x64 \   # 也可不给，让脚本按 pin 下载并校验 SHA256
AGKER_DELIVER_DIR="$PWD/deliver" \
  bash fpk/build.sh 0.2.0-1
```

步骤：`npm ci`（缺 node_modules 时）→ `npm run build` → 组装隔离 stage → 内置 Node 与 shim →
运行时自检 + registry 冒烟 → 符号链接/设备文件检查 → `fnpack build --nosign` → 写 `.sha256` 与身份记录 →
`node scripts/package-check.mjs`。

## 包检查（`scripts/package-check.mjs`，纯 Node，跨平台）

只读字节、不解包到磁盘、不执行包内文件；支持 tar 与 tar.gz。检查项：

- 结构：`manifest`、10 个 `cmd/*` 钩子、`config/*`、`wizard/*`、图标、`app.tgz`；
- 钩子必须可执行且带 shebang；向导必须是 JSON 数组；
- 类型：不允许符号链接、硬链接、设备文件、FIFO；不允许绝对路径、`..`、反斜杠、重复条目；
- 内容：不允许 `.env`、`*.db`、`*.pem/*.key`、`id_rsa*`、`tokens.json`、`agker.pid`、`npm-global`、
  非内置运行时的 `node_modules`，以及文件内容里的私钥；
- 一致性：`manifest` 版本 = 文件名版本 = `server/VERSION` = `build-info.json`，`build-info.nodeVersion` 必须是 `v22.x`；
- 运行时：内置 node 体积/可执行位、npm/npx shim 结构、`npm-cli.js`/`npx-cli.js` 存在。

自测（含 9 个正反用例，Windows 也能跑）：

```bash
node scripts/self-test-package-check.mjs
```

## 生命周期

`fpk/src/cmd/common` 统一导出运行环境（`AGKER_HOME`、`AGKER_PORT`、`AGKER_PACKAGED=1`、内置 node 的 PATH 等），
并按「只动自己的进程」原则做进程归属校验：

1. 有 `/proc`：比对 `/proc/<pid>/cmdline` 中是否为本应用的服务端入口，且（可读时）`AGKER_HOME` 一致；
2. 无 `/proc`：用 `ps -p -o args=` / `ps -ef` 比对命令行（MSYS 下比对 Windows 路径形式）；
3. 都无法确认 → **拒绝**发信号，报错让人工处理（绝不按 PID 盲杀）。

行为：

| 钩子 | 行为 |
|---|---|
| `install_init` | 只校验端口，不建目录（fnOS 此时还没铺文件） |
| `install_callback` | 建目录、写端口、校准 `ui/config`、启动；起不来就失败并打印日志尾部 |
| `config_*` | 改端口 → 停再起；数据不动 |
| `upgrade_init` | 停应用 + 留数据库快照（含 WAL/SHM） |
| `upgrade_callback` | 沿用已保存端口（忽略向导默认值）重启 |
| `uninstall_init/callback` | 停进程、清 pid/port；**用户数据保留** |

模拟验证（Git Bash 或 Debian 容器）：

```bash
bash scripts/lifecycle-test.sh
# == 1 安装 → == 2 运行态 → == 3 写数据 → == 4 升级（保留数据）→ == 5 卸载（清进程/保留数据）
```

> 兼容说明：`EXPECTED_WIN`/`matches_home` 只在 MSYS/cygwin（`cygpath` 存在）时生效；
> 在 Linux 上 /proc 分支命中，不需要这些兼容路径。

## 未验证项

- 未在真实 fnOS 设备上安装/升级/卸载（本机无 NAS、无 fnpack）。
- `fnOS` 应用中心对未签名包的具体交互提示需真机确认。

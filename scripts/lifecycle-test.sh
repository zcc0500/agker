#!/bin/bash
# fnOS 生命周期模拟：安装 → 运行 → 升级（保留数据）→ 卸载（清理进程与标记，保留数据）。
#
# 在临时目录里模拟 fnOS 的 TRIM_APPDEST / TRIM_PKGVAR / TRIM_PKGHOME，
# 用真实的服务端产物与真实生命周期钩子跑一遍。可用环境：
#   - Debian 12 容器（CI）：与 NAS 最接近
#   - Git Bash（Windows 本地）：快速回归；/proc 不可用时属主校验会自动降级
#
# 退出码：0 全部通过 / 1 有断言失败
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/fpk/src"
SANDBOX="$(mktemp -d 2>/dev/null || mktemp -d -t agker-life)"
APPDEST="$SANDBOX/app"
PKGVAR="$SANDBOX/var"
PKGHOME="$SANDBOX/home"
PORT="${AGKER_LIFECYCLE_PORT:-}"
HOST_NODE="$(command -v node || true)"

failures=0
PASS() { printf '  OK   %s\n' "$1"; }
FAIL() { printf '  FAIL %s\n' "$1"; failures=$((failures + 1)); }
step() { printf '\n== %s\n' "$1"; }

free_port() {
  "$HOST_NODE" -e '
    const net = require("node:net");
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => console.log(port));
    });
  '
}

cleanup() {
  # 先按记录的 pid 结束，再按沙箱路径兜底（Windows 上 fork/exec 的 pid 语义与 Linux 不同，
  # 且 MSYS 的进程命令行是 Windows 路径，需要两种形式都匹配）。
  if [ -n "${APP_PID:-}" ] && kill -0 "$APP_PID" 2>/dev/null; then
    kill -9 "$APP_PID" 2>/dev/null || true
  fi
  if command -v pkill >/dev/null 2>&1; then
    pkill -9 -f "$SANDBOX" 2>/dev/null || true
    if command -v cygpath >/dev/null 2>&1; then
      pkill -9 -f "$(cygpath -m "$SANDBOX" 2>/dev/null || printf '%s' "$SANDBOX")" 2>/dev/null || true
    fi
  fi
  sleep 1
  rm -rf -- "$SANDBOX" 2>/dev/null || true
}
trap cleanup EXIT

[ -n "$HOST_NODE" ] || { printf '需要 node 在 PATH 上\n' >&2; exit 2; }
[ -f "$ROOT/build/server/agker-server.cjs" ] || { printf '缺少 build/server/agker-server.cjs，请先 npm run build\n' >&2; exit 2; }
if [ -z "$PORT" ]; then
  PORT="$(free_port)"
fi
[ -n "$PORT" ] || { printf '无法获取空闲端口\n' >&2; exit 2; }
printf '[lifecycle] 沙箱：%s，端口：%s\n' "$SANDBOX" "$PORT"

# --- 组装一个「已安装」的应用目录（相当于 fnOS 解包后的 TRIM_APPDEST）---
mkdir -p "$APPDEST/cmd" "$PKGVAR" "$PKGHOME"
cp -a "$SRC/cmd/." "$APPDEST/cmd/"
mkdir -p "$APPDEST/server/node/bin" "$APPDEST/ui"
cp -a "$ROOT/build/server/agker-server.cjs" "$APPDEST/server/"
cp -a "$SRC/app/ui/." "$APPDEST/ui/"
# 用包装脚本指向宿主 node：测试只关心生命周期逻辑，不复制上百 MB 的运行时。
printf '#!/bin/sh\nexec "%s" "$@"\n' "$HOST_NODE" >"$APPDEST/server/node/bin/node"
chmod +x "$APPDEST/server/node/bin/node"
for tool in npm npx; do
  printf '#!/bin/sh\necho "0.0.0-lifecycle-smoke"\n' >"$APPDEST/server/node/bin/$tool"
  chmod +x "$APPDEST/server/node/bin/$tool"
done

# fnOS 通过环境变量把向导参数传给钩子（launcher_port），这里用 env 模拟同样语义。
hook_env() {
  local name="$1"
  shift
  env "$@" \
    TRIM_APPDEST="$APPDEST" TRIM_PKGVAR="$PKGVAR" TRIM_PKGHOME="$PKGHOME" \
    bash "$APPDEST/cmd/$name"
}

# 纯位置参数调用（如 main status）。
hook() {
  local name="$1"
  shift
  env TRIM_APPDEST="$APPDEST" TRIM_PKGVAR="$PKGVAR" TRIM_PKGHOME="$PKGHOME" \
    bash "$APPDEST/cmd/$name" "$@"
}

health() {
  "$HOST_NODE" -e '
    const port = process.argv[1];
    const timer = setTimeout(() => process.exit(1), 2000);
    fetch("http://127.0.0.1:" + port + "/health")
      .then((r) => r.json())
      .then((b) => { clearTimeout(timer); process.exit(b && b.status === "ok" ? 0 : 1); })
      .catch(() => { clearTimeout(timer); process.exit(1); });
  ' "$PORT"
}

probe_value() {
  "$HOST_NODE" -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    const row = db.prepare("SELECT value FROM app_meta WHERE key = ?").get(process.argv[2]);
    db.close();
    if (row) console.log(row.value);
  ' "$PKGVAR/data/agker.db" "$1"
}

step "1. 安装：install_init 只校验、install_callback 建目录并启动"
if hook_env install_init launcher_port="$PORT" >"$SANDBOX/install_init.log" 2>&1; then
  PASS "install_init 返回 0（只校验参数）"
else
  FAIL "install_init 失败：$(cat "$SANDBOX/install_init.log")"
fi
if [ -d "$PKGVAR/data" ]; then
  FAIL "install_init 不应创建数据目录"
else
  PASS "install_init 未创建数据目录"
fi

if hook_env install_callback launcher_port="$PORT" >"$SANDBOX/install.log" 2>&1; then
  PASS "install_callback 返回 0"
else
  FAIL "install_callback 失败：$(tail -5 "$SANDBOX/install.log")"
fi
APP_PID="$(cat "$PKGVAR/agker.pid" 2>/dev/null || true)"
if [ -f "$PKGVAR/port" ]; then PASS "端口文件已写入（$(cat "$PKGVAR/port")）"; else FAIL "缺少端口文件"; fi
if grep -q "\"port\": \"$PORT\"" "$APPDEST/ui/config"; then
  PASS "ui/config 端口已同步为 $PORT"
else
  FAIL "ui/config 端口未同步"
fi
if health; then PASS "/health 就绪"; else FAIL "/health 未就绪"; fi

step "2. 运行态：main status 报告 running"
if hook main status | grep -q running; then PASS "main status = running"; else FAIL "main status 未报 running"; fi

step "3. 写入业务数据（模拟用户数据）"
if "$HOST_NODE" -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1]);
  db.prepare("INSERT OR REPLACE INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)")
    .run("lifecycle_probe", "before-upgrade", new Date().toISOString());
  db.close();
' "$PKGVAR/data/agker.db"; then
  PASS "探针数据写入成功"
else
  FAIL "写入探针数据失败"
fi
if [ "$(probe_value lifecycle_probe)" = "before-upgrade" ]; then PASS "探针数据可读"; else FAIL "探针数据不可读"; fi

step "4. 升级：upgrade_init 停应用并留快照，upgrade_callback 原地重启"
if hook upgrade_init >"$SANDBOX/upgrade_init.log" 2>&1; then
  PASS "upgrade_init 返回 0"
else
  FAIL "upgrade_init 失败：$(tail -5 "$SANDBOX/upgrade_init.log")"
fi
if [ -n "${APP_PID:-}" ] && kill -0 "$APP_PID" 2>/dev/null; then
  FAIL "upgrade_init 之后旧进程仍在运行"
else
  PASS "upgrade_init 之后应用已停止"
fi
if health; then
  FAIL "upgrade_init 之后 /health 仍可访问（端口未释放）"
else
  PASS "upgrade_init 之后端口已释放"
fi
backup_count="$(find "$PKGVAR/upgrade-backups" -name 'agker.db' 2>/dev/null | wc -l | tr -d ' ')"
if [ "$backup_count" -ge 1 ]; then PASS "升级前数据库快照已保留（$backup_count 份）"; else FAIL "缺少升级前数据库快照"; fi

# 模拟 fnOS 替换应用文件：换一份新的服务端产物
cp -a "$ROOT/build/server/agker-server.cjs" "$APPDEST/server/agker-server.cjs"
if hook_env upgrade_callback launcher_port=1 >"$SANDBOX/upgrade.log" 2>&1; then
  PASS "upgrade_callback 返回 0（沿用已保存端口而不是向导默认值）"
else
  FAIL "upgrade_callback 失败：$(tail -5 "$SANDBOX/upgrade.log")"
fi
APP_PID="$(cat "$PKGVAR/agker.pid" 2>/dev/null || true)"
if [ "$(cat "$PKGVAR/port" 2>/dev/null)" = "$PORT" ]; then PASS "升级后端口保持 $PORT"; else FAIL "升级后端口被改写"; fi
if health; then PASS "升级后 /health 就绪"; else FAIL "升级后 /health 未就绪"; fi
if [ "$(probe_value lifecycle_probe)" = "before-upgrade" ]; then PASS "升级保留了业务数据"; else FAIL "升级后业务数据丢失"; fi

step "5. 卸载：停进程、清标记、保留用户数据"
hook main stop >"$SANDBOX/stop.log" 2>&1
if hook uninstall_init >"$SANDBOX/uninstall_init.log" 2>&1; then
  PASS "uninstall_init 返回 0"
else
  FAIL "uninstall_init 失败：$(tail -5 "$SANDBOX/uninstall_init.log")"
fi
if hook uninstall_callback >"$SANDBOX/uninstall.log" 2>&1; then
  PASS "uninstall_callback 返回 0"
else
  FAIL "uninstall_callback 失败：$(tail -5 "$SANDBOX/uninstall.log")"
fi
if [ -n "${APP_PID:-}" ] && kill -0 "$APP_PID" 2>/dev/null; then
  FAIL "卸载后进程仍在运行"
else
  PASS "卸载后没有残留进程"
fi
if health; then FAIL "卸载后端口仍在监听"; else PASS "卸载后端口已释放"; fi
if [ -f "$PKGVAR/agker.pid" ]; then FAIL "卸载后 pid 文件仍在"; else PASS "卸载后 pid 文件已清理"; fi
if [ -f "$PKGVAR/port" ]; then FAIL "卸载后 port 文件仍在"; else PASS "卸载后 port 文件已清理"; fi
if [ -f "$PKGVAR/data/agker.db" ]; then PASS "用户数据保留在 $PKGVAR/data"; else FAIL "用户数据被删除"; fi

printf '\n[lifecycle] 失败项：%s\n' "$failures"
if [ "$failures" -gt 0 ]; then
  exit 1
fi
printf '[lifecycle] ok：安装/升级/卸载全流程符合预期\n'

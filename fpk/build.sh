#!/bin/bash
# Agker v3 FPK 构建（只在 Linux/Debian 12 下运行；CI 里由 scripts/ci-fpk-debian12.sh 调用）。
#
# 产物：deliver/agker-<version>-x86.fpk、同名 .sha256、fpk-identity.txt
# 约束：未签名（AGKER_NOSIGN=1 必须显式给出）；不安装到 NAS、不发布 Release、不使用签名私钥。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE="$ROOT/fpk/src"
VERSION="${1:-0.2.0-1}"
DELIVER="${AGKER_DELIVER_DIR:-$ROOT/deliver}"
CACHE="${AGKER_CACHE_DIR:-$ROOT/.cache}"
NODE_VERSION="${AGKER_NODE_VERSION:-22.24.0}"
NODE_SHA256="${AGKER_NODE_SHA256:-d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2}"
NODE_SOURCE="${AGKER_NODE_SOURCE:-}"
WEB_DIST="${AGKER_WEB_DIST:-$ROOT/web/dist}"
REGISTRY_SMOKE_PACKAGE="${AGKER_NPM_SMOKE_PACKAGE:-is-number@7.0.0}"

die() { printf '[fpk] %s\n' "$1" >&2; exit "${2:-1}"; }
step() { printf '== %s\n' "$1"; }

printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9]+)?$' || die "非法版本号：$VERSION" 2
[ "${AGKER_NOSIGN:-0}" = "1" ] || die "只允许构建未签名包：必须显式设置 AGKER_NOSIGN=1（本仓库不保管签名私钥）" 2
[ "$(uname -s)" = "Linux" ] || die "FPK 只能在 Linux 构建（当前 $(uname -s)）" 2
command -v fnpack >/dev/null 2>&1 || die "找不到 fnpack（需要 1.3.3，见 docs/v3/04-packaging-fpk.md）" 2
command -v node >/dev/null 2>&1 || die "构建机需要 Node 22（用于生成 build-info 与包检查）" 2

STAGE="$(mktemp -d)"
trap 'rm -rf -- "$STAGE"' EXIT
PKG="$STAGE/package"
APP="$PKG/app"
SERVER="$APP/server"

step "1/6 构建服务端与前端"
cd "$ROOT"
if [ ! -d node_modules ]; then
  npm ci --no-audit --no-fund
fi
npm run build
if [ -d "$WEB_DIST" ]; then
  printf '前端资源：%s\n' "$WEB_DIST"
else
  printf '提示：未找到前端产物 %s，包内将使用服务端内置占位页（不阻塞打包，但不是可交付 UI）\n' "$WEB_DIST"
fi

step "2/6 准备内置 Node 运行时 ${NODE_VERSION}"
if [ -n "$NODE_SOURCE" ]; then
  [ -x "$NODE_SOURCE/bin/node" ] || die "AGKER_NODE_SOURCE 缺少可执行 bin/node：$NODE_SOURCE"
  RUNTIME="$NODE_SOURCE"
  printf '使用本地运行时：%s\n' "$NODE_SOURCE"
else
  mkdir -p "$CACHE"
  ARCHIVE="$CACHE/node-v${NODE_VERSION}-linux-x64.tar.xz"
  if [ ! -f "$ARCHIVE" ]; then
    curl -fsSL --retry 3 -o "$ARCHIVE.part" "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
      || die "下载 Node 运行时失败"
    mv "$ARCHIVE.part" "$ARCHIVE"
  fi
  ACTUAL="$(sha256sum "$ARCHIVE" | awk '{print $1}')"
  [ "$ACTUAL" = "$NODE_SHA256" ] || die "Node 运行时 SHA256 不匹配：期望 $NODE_SHA256，实际 $ACTUAL（校验失败即中止）"
  tar -xJf "$ARCHIVE" -C "$STAGE"
  RUNTIME="$STAGE/node-v${NODE_VERSION}-linux-x64"
  [ -x "$RUNTIME/bin/node" ] || die "解包后找不到 $RUNTIME/bin/node"
fi
NODE_REPORTED="$("$RUNTIME/bin/node" --version)"
[ "$NODE_REPORTED" = "v${NODE_VERSION}" ] || die "运行时版本不符：期望 v${NODE_VERSION}，实际 $NODE_REPORTED"

step "3/6 组装隔离包目录"
mkdir -p "$SERVER/node/bin" "$SERVER/node/lib" "$APP/ui"
for entry in cmd config wizard manifest ICON.PNG ICON_256.PNG; do
  cp -a "$SOURCE/$entry" "$PKG/"
done
cp -a "$SOURCE/app/ui/." "$APP/ui/"
install -m 644 "$ROOT/build/server/agker-server.cjs" "$SERVER/agker-server.cjs"
if [ -d "$WEB_DIST" ]; then
  mkdir -p "$SERVER/public"
  cp -a "$WEB_DIST/." "$SERVER/public/"
fi
printf '%s\n' "$VERSION" >"$SERVER/VERSION"

# 内置 Node：只带 node 二进制 + npm（npx 由 shim 指向同一个 npm 包），避免整包膨胀。
install -m 755 "$RUNTIME/bin/node" "$SERVER/node/bin/node"
mkdir -p "$SERVER/node/lib/node_modules"
cp -a "$RUNTIME/lib/node_modules/npm" "$SERVER/node/lib/node_modules/npm"
chmod 755 "$SERVER/node/lib/node_modules/npm/bin/npm-cli.js" "$SERVER/node/lib/node_modules/npm/bin/npx-cli.js"

# npm/npx 用 shell shim，而不是 cp -aL 解引用符号链接：
# 官方发行版里 bin/npm 是指向 ../lib/node_modules/npm/bin/npm-cli.js 的符号链接，
# 解引用成普通文件后 npm 会按“自己的位置”推算 lib 目录，直接 MODULE_NOT_FOUND。
for tool in npm npx; do
  shim="$SERVER/node/bin/$tool"
  {
    printf '%s\n' '#!/bin/sh'
    printf '%s\n' 'basedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)'
    printf '%s\n' "exec \"\$basedir/node\" \"\$basedir/../lib/node_modules/npm/bin/${tool}-cli.js\" \"\$@\""
  } >"$shim"
  chmod 755 "$shim"
done

node -e '
  const { writeFileSync } = require("node:fs");
  writeFileSync(process.argv[1], JSON.stringify({
    product: "agker",
    version: process.argv[2],
    nodeVersion: process.argv[3],
    builtAt: new Date().toISOString(),
    source: "fpk/build.sh",
  }, null, 2) + "\n");
' "$SERVER/build-info.json" "$VERSION" "$NODE_REPORTED"

# 包内禁止符号链接/设备/FIFO：fnOS 安装与我们的包检查都按普通文件处理。
violations="$(find "$PKG" \( -type l -o -type s -o -type p -o -type b -o -type c \) -print)"
[ -z "$violations" ] || die "包内存在符号链接或特殊文件：
$violations"

step "4/6 内置运行时自检（npm/npx 必须真能用）"
"$SERVER/node/bin/node" --version
"$SERVER/node/bin/npm" --version
"$SERVER/node/bin/npx" --version
SMOKE_PREFIX="$STAGE/npm-smoke-prefix"
mkdir -p "$SMOKE_PREFIX"
if [ "${AGKER_SKIP_NPM_SMOKE:-0}" = "1" ]; then
  printf '跳过 npm 安装冒烟（AGKER_SKIP_NPM_SMOKE=1）\n'
else
  "$SERVER/node/bin/npm" install --prefix "$SMOKE_PREFIX" --no-audit --no-fund --loglevel=error "$REGISTRY_SMOKE_PACKAGE" \
    || die "内置 npm 无法从 registry 安装真实包（$REGISTRY_SMOKE_PACKAGE）：这就是旧版 Cannot find module 故障的同类问题"
  [ -d "$SMOKE_PREFIX/node_modules" ] || die "npm 安装后没有产生 node_modules"
  PKG_NAME="$("$SERVER/node/bin/node" -e 'const [spec] = process.argv.slice(1); console.log(spec.split("@")[0])' "$REGISTRY_SMOKE_PACKAGE")"
  [ -d "$SMOKE_PREFIX/node_modules/$PKG_NAME" ] || die "npm 报告成功但没有装上 $PKG_NAME"
  printf 'npm 安装冒烟通过：%s\n' "$REGISTRY_SMOKE_PACKAGE"
fi

step "5/6 fnpack 打包（未签名）"
(cd "$PKG" && fnpack build --nosign)
mkdir -p "$DELIVER"
OUTPUT="$DELIVER/agker-${VERSION}-x86.fpk"
install -m 644 "$PKG/agker.fpk" "$OUTPUT"
RAWSHA="$(sha256sum "$OUTPUT" | awk '{print $1}')"
printf '%s  %s\n' "$RAWSHA" "agker-${VERSION}-x86.fpk" >"$OUTPUT.sha256"
{
  printf 'product=agker\n'
  printf 'version=%s\n' "$VERSION"
  printf 'file=%s\n' "$(basename "$OUTPUT")"
  printf 'sha256=%s\n' "$RAWSHA"
  printf 'node=%s\n' "$NODE_REPORTED"
  printf 'node_sha256=%s\n' "$NODE_SHA256"
  printf 'fnpack=%s\n' "$(fnpack --version 2>/dev/null || printf 'unknown')"
  printf 'glibc_max=%s\n' "$(ldd --version | head -1 | awk '{print $NF}')"
  printf 'commit=%s\n' "${GITHUB_SHA:-$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || printf 'unknown')}"
  printf 'run_id=%s\n' "${GITHUB_RUN_ID:-local}"
  printf 'signed=no\n'
  printf 'built_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} >"$DELIVER/fpk-identity.txt"

step "6/6 包检查"
node "$ROOT/scripts/package-check.mjs" "$OUTPUT"
ls -l "$OUTPUT" "$OUTPUT.sha256" "$DELIVER/fpk-identity.txt"
printf '[fpk] 完成：%s\n' "$OUTPUT"

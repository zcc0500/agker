#!/bin/bash
# Debian 12 容器内的一键门禁 + FPK 构建（CI 与本地 Docker 共用）。
#
# 用法：
#   docker run --rm -v "$PWD":/work -w /work \
#     -e FPK_VERSION=0.2.0-1 \
#     -e NODE_VERSION=22.24.0 \
#     -e NODE_SHA256=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2 \
#     -e FNPACK_VERSION=1.3.3 \
#     -e FNPACK_SHA256=1464d6aa9b995ebecb263c5ec60f0f4a7cbf45e0ce887836755fd65abd647d1e \
#     debian:12 bash /work/scripts/ci-fpk-debian12.sh
#
# 环境变量（全部有默认值；改值等于改 pin，必须显式覆盖）：
#   FPK_VERSION / NODE_VERSION / NODE_SHA256 / FNPACK_VERSION / FNPACK_SHA256 / SKIP_LIFECYCLE
set -euo pipefail

WORKDIR="${WORKDIR:-/work}"
FPK_VERSION="${FPK_VERSION:-0.2.0-1}"
NODE_VERSION="${NODE_VERSION:-22.24.0}"
NODE_SHA256="${NODE_SHA256:-d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2}"
FNPACK_VERSION="${FNPACK_VERSION:-1.3.3}"
FNPACK_SHA256="${FNPACK_SHA256:-1464d6aa9b995ebecb263c5ec60f0f4a7cbf45e0ce887836755fd65abd647d1e}"

die() { printf '[ci] %s\n' "$1" >&2; exit "${2:-1}"; }
step() { printf '\n===== %s\n' "$1"; }

[ -f "$WORKDIR/package.json" ] || die "WORKDIR ($WORKDIR) 不像仓库根：缺少 package.json" 2

step "0. 基础工具"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl xz-utils git >/dev/null
command -v curl >/dev/null || die "curl 安装失败"
command -v xz >/dev/null || die "xz 安装失败"

step "1. 安装固定版本 Node ${NODE_VERSION}"
NODE_DIR="/opt/node-v${NODE_VERSION}-linux-x64"
if [ ! -x "$NODE_DIR/bin/node" ]; then
  archive="/tmp/node-v${NODE_VERSION}-linux-x64.tar.xz"
  curl -fsSL --retry 3 -o "$archive" "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
    || die "下载 Node 失败"
  actual="$(sha256sum "$archive" | awk '{print $1}')"
  [ "$actual" = "$NODE_SHA256" ] || die "Node SHA256 不匹配：期望 $NODE_SHA256 实际 $actual"
  tar -xJf "$archive" -C /opt
fi
export PATH="$NODE_DIR/bin:$PATH"
node --version
[ "$(node --version)" = "v${NODE_VERSION}" ] || die "Node 版本不符：$(node --version)"
npm --version

step "2. 安装固定版本 fnpack ${FNPACK_VERSION}"
if ! command -v fnpack >/dev/null 2>&1; then
  curl -fsSL --retry 3 -o /usr/local/bin/fnpack "https://static2.fnnas.com/fnpack/fnpack-${FNPACK_VERSION}-linux-amd64" \
    || die "下载 fnpack 失败"
  actual="$(sha256sum /usr/local/bin/fnpack | awk '{print $1}')"
  [ "$actual" = "$FNPACK_SHA256" ] || die "fnpack SHA256 不匹配：期望 $FNPACK_SHA256 实际 $actual"
  chmod 755 /usr/local/bin/fnpack
fi
fnpack --version || true

step "3. 依赖与构建（npm ci → build → test）"
cd "$WORKDIR"
npm ci --no-audit --no-fund
npm run build
npm test
node scripts/smoke-db-paths.mjs
node scripts/self-test-package-check.mjs

step "4. 生命周期：安装/升级/卸载（模拟 fnOS 目录）"
if [ "${SKIP_LIFECYCLE:-0}" = "1" ]; then
  printf '跳过生命周期测试（SKIP_LIFECYCLE=1）\n'
else
  bash scripts/lifecycle-test.sh
fi

step "5. 打包（未签名）+ 包检查"
AGKER_NOSIGN=1 \
AGKER_NODE_SOURCE="$NODE_DIR" \
AGKER_DELIVER_DIR="$WORKDIR/deliver" \
  bash fpk/build.sh "$FPK_VERSION"

step "6. 产物"
ls -l "$WORKDIR/deliver"
sha256sum "$WORKDIR"/deliver/*.fpk
cat "$WORKDIR/deliver/fpk-identity.txt"
printf '\n[ci] 全部门禁与打包通过（未签名测试包）\n'

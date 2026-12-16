#!/bin/bash
# 在 Debian 12（glibc 2.36，与 fnOS 同代）内构建未签名 FPK 并就地审计。
# 只在 CI 容器里执行：不接触 NAS、不使用签名密钥、不发布 Release、不读 secrets。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="${PKG_VERSION:?PKG_VERSION is required}"
: "${FNPACK_VERSION:?FNPACK_VERSION is required}"
: "${FNPACK_SHA256:?FNPACK_SHA256 is required}"
: "${NODE_RUNTIME_VERSION:?NODE_RUNTIME_VERSION is required}"
: "${NODE_RUNTIME_SHA256:?NODE_RUNTIME_SHA256 is required}"
for checksum in FNPACK_SHA256 NODE_RUNTIME_SHA256; do
  if [[ ! "${!checksum}" =~ ^[0-9a-f]{64}$ ]]; then
    printf '%s must be a lowercase SHA256 digest\n' "$checksum" >&2
    exit 2
  fi
done
TOOLCHAIN="${AGKER_RUST_TOOLCHAIN:-1.100.1}"
export DEBIAN_FRONTEND=noninteractive

printf '== container: %s\n' "$(cat /etc/debian_version 2>/dev/null || echo unknown)"
printf '== glibc: %s\n' "$(ldd --version | sed -n '1p')"

apt-get update
apt-get install -y --no-install-recommends build-essential pkg-config patchelf xz-utils \
  curl ca-certificates python3 libssl-dev

if ! command -v rustup >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -sSf \
    https://static.rust-lang.org/rustup/dist/x86_64-unknown-linux-gnu/rustup-init -o /tmp/rustup-init
  chmod +x /tmp/rustup-init
  /tmp/rustup-init -y --profile minimal --default-toolchain none --no-modify-path
fi
export PATH="$HOME/.cargo/bin:$PATH"
rustup toolchain install "$TOOLCHAIN" --profile minimal
rustup default "$TOOLCHAIN"
rustc --version
cargo --version

# 固定版本 fnpack，SHA256 必须与工作流中的常量一致；不一致直接失败。
BIN=/opt/agker-ci/bin
mkdir -p "$BIN"
curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 5 \
  "https://static2.fnnas.com/fnpack/fnpack-$FNPACK_VERSION-linux-amd64" -o "$BIN/fnpack"
actual="$(sha256sum "$BIN/fnpack" | awk '{print $1}')"
if [ "$actual" != "$FNPACK_SHA256" ]; then
  printf 'fnpack SHA256 mismatch: got %s expected %s\n' "$actual" "$FNPACK_SHA256" >&2
  exit 1
fi
chmod +x "$BIN/fnpack"
export PATH="$BIN:$PATH"

# 官方 Node 运行时：与同一来源的 SHASUMS256.txt 校验后才打包。
BASE="https://nodejs.org/dist/v$NODE_RUNTIME_VERSION"
TARBALL="node-v$NODE_RUNTIME_VERSION-linux-x64.tar.xz"
curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 5 "$BASE/SHASUMS256.txt" -o /opt/agker-ci/SHASUMS256.txt
curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 5 "$BASE/$TARBALL" -o "/opt/agker-ci/$TARBALL"
( cd /opt/agker-ci && grep " $TARBALL\$" SHASUMS256.txt > node.sha256 && sha256sum -c node.sha256 )
printf '%s  %s\n' "$NODE_RUNTIME_SHA256" "/opt/agker-ci/$TARBALL" | sha256sum -c -
RUNTIME=/opt/agker-ci/node
mkdir -p "$RUNTIME"
tar -xJf "/opt/agker-ci/$TARBALL" -C "$RUNTIME" --strip-components=1
test -x "$RUNTIME/bin/node"
test -f "$RUNTIME/lib/node_modules/npm/bin/npm-cli.js"
"$RUNTIME/bin/node" --version

mkdir -p "$ROOT/deliver"
AGKER_NOSIGN=1 AGKER_NODE_SOURCE="$RUNTIME" AGKER_DELIVER_DIR="$ROOT/deliver" \
  bash "$ROOT/fpk/build.sh" "$VERSION"

PKG="$ROOT/deliver/agker-$VERSION-x86.fpk"
bash "$ROOT/scripts/package-check.sh" "$PKG"
PATH="$RUNTIME/bin:$PATH" python3 -I "$ROOT/scripts/test-package-lifecycle.py" "$PKG"
printf '== done: %s\n' "$PKG"
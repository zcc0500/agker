#!/bin/bash
# Build from an isolated stage: never include stale source-tree server files or keys.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE="$ROOT/fpk/src"
DELIVER="${AGKER_DELIVER_DIR:-$ROOT/deliver}"
VERSION="${1:-0.1.11-2}"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9]+)?$ ]] || { printf 'Invalid package version\n' >&2; exit 2; }
# Use the caller's standard Rust toolchain and Cargo configuration.
CARGO_FLAGS=(--locked)
if [ "${AGKER_OFFLINE:-0}" = 1 ]; then CARGO_FLAGS+=(--offline); fi
RUNTIME="${AGKER_NODE_SOURCE:-}"
if [ "${AGKER_SKIP_NODE:-0}" != 1 ] && [ -z "$RUNTIME" ]; then
  printf 'Bundling Node requires AGKER_NODE_SOURCE (runtime root with bin/ and lib/node_modules/), or AGKER_SKIP_NODE=1.\n' >&2
  exit 2
fi
STAGE="$(mktemp -d)"
trap 'rm -rf -- "$STAGE"' EXIT
PKG="$STAGE/package"
mkdir -p "$PKG/app/server/bin"
printf '== 1/4 compile release (locked)\n'
cargo build --manifest-path "$ROOT/Cargo.toml" --release -p agker-web "${CARGO_FLAGS[@]}"
# Cargo metadata honors CARGO_TARGET_DIR and .cargo/config.toml target-dir alike.
TARGET_DIR="$(cargo metadata --manifest-path "$ROOT/Cargo.toml" --format-version 1 --no-deps "${CARGO_FLAGS[@]}" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')"
printf '== 2/4 assemble isolated package\n'
for entry in cmd config wizard manifest ICON.PNG ICON_256.PNG; do cp -a "$SOURCE/$entry" "$PKG/"; done
cp -a "$SOURCE/app/ui" "$PKG/app/"
install -m 755 "$TARGET_DIR/release/agker" "$PKG/app/server/bin/agker"
cp -a "$ROOT/dist" "$PKG/app/server/dist"
# Use an existing local runtime/library only; packaging never downloads Node.
mkdir -p "$PKG/app/server/lib"
LIBATOMIC="${AGKER_LIBATOMIC_SOURCE:-}"
if [ -z "$LIBATOMIC" ]; then
  for candidate in "$SOURCE/app/server/lib/libatomic.so.1" "${RUNTIME:+$RUNTIME/lib/libatomic.so.1}"; do
    if [ -n "$candidate" ] && [ -f "$candidate" ]; then LIBATOMIC="$candidate"; break; fi
  done
  if [ -z "$LIBATOMIC" ] && command -v "${CC:-cc}" >/dev/null; then
    LIBATOMIC="$("${CC:-cc}" -print-file-name=libatomic.so.1)"
  fi
fi
[ -f "$LIBATOMIC" ] || { printf 'libatomic.so.1 is required; set AGKER_LIBATOMIC_SOURCE to a compatible local library.\n' >&2; exit 2; }
install -m 755 "$LIBATOMIC" "$PKG/app/server/lib/libatomic.so.1"
if [ "${AGKER_SKIP_NODE:-0}" = 1 ]; then
  printf 'Node strategy: managed runtime in AGKER_HOME; first install may download unless AGKER_NODE_DOWNLOAD=0\n'
else
  # Partial/fake runtime modes previously produced packages unable to run npm.
  for flag in AGKER_FAKE_NODE AGKER_NODE_MIN AGKER_NODE_TARBALL; do
    [ "${!flag:-0}" != 1 ] || { printf '%s is no longer supported; use a complete local runtime or AGKER_SKIP_NODE=1\n' "$flag" >&2; exit 2; }
  done
  mkdir -p "$PKG/app/server/node/bin" "$PKG/app/server/node/lib"
  install -m 755 "$RUNTIME/bin/node" "$PKG/app/server/node/bin/node"
  cp -aL "$RUNTIME/lib/node_modules" "$PKG/app/server/node/lib/"
  install -m 755 "$LIBATOMIC" "$PKG/app/server/node/lib/libatomic.so.1"
  # The package audit forbids symlinks, so bin/npm and bin/npx cannot stay links
  # into lib/node_modules; dereferenced copies break require('../lib/cli.js').
  for tool in npm npx; do
    shim="$PKG/app/server/node/bin/$tool"
    printf '%s\n' '#!/bin/sh' \
      'basedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)' \
      "exec \"\$basedir/node\" \"\$basedir/../lib/node_modules/npm/bin/$tool-cli.js\" \"\$@\"" > "$shim"
    chmod 755 "$shim"
  done
  # Literal $ORIGIN, without the old stray backslash.
  patchelf --set-rpath '$ORIGIN/../lib' "$PKG/app/server/node/bin/node"
  "$PKG/app/server/node/bin/node" --version
  # Run the packaged shims themselves so a broken npm/npx launcher fails the build.
  "$PKG/app/server/node/bin/npm" --version
  "$PKG/app/server/node/bin/npx" --version
fi
printf '== 3/4 version and recursive asset cache stamp\n'
python3 -I - "$PKG/manifest" "$VERSION" <<'PY'
from pathlib import Path
import re, sys
p = Path(sys.argv[1])
text, count = re.subn(r'^version\s*=.*$', 'version               = ' + sys.argv[2], p.read_text(), flags=re.M)
if count != 1:
    raise SystemExit('Expected exactly one manifest version')
p.write_text(text)
PY
python3 -I "$ROOT/fpk/stamp-assets.py" "$PKG/app/server/dist" "$VERSION"
printf '== 4/4 pack and validate\n'
if [ "${AGKER_NOSIGN:-0}" = 1 ]; then
  (cd "$PKG" && fnpack build --nosign)
else
  (cd "$PKG" && fnpack build)
fi
mkdir -p "$DELIVER"
OUTPUT="$DELIVER/agker-$VERSION-x86.fpk"
install -m 600 "$PKG/agker.fpk" "$OUTPUT"
"$ROOT/scripts/package-check.sh" "$OUTPUT"
ls -lh "$OUTPUT"

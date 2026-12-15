#!/bin/bash
# Explicit local-only integration gates. No real provider credentials, CLI install, or NAS.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${AGKER_TEST_NODE:-node}"
# Resolve Playwright from the project's npm dependencies by default. Overrides may
# select an existing module directory and/or browser; no downloads occur here.
export AGKER_PLAYWRIGHT_MODULE="${AGKER_PLAYWRIGHT_MODULE:-playwright}"
export AGKER_BIN="${AGKER_BIN:-$ROOT/target/debug/agker}"
export AGKER_TEST_BINARY="$AGKER_BIN"
export AGKER_TEST_PUBLIC="${AGKER_TEST_PUBLIC:-$ROOT/dist}"
[[ "$AGKER_TEST_PUBLIC" = /* && -d "$AGKER_TEST_PUBLIC" ]] || { printf 'Frontend assets must be an existing absolute directory.\n' >&2; exit 2; }
printf 'Browser gate binary: %s\nBrowser gate frontend assets: %s\n' "$AGKER_BIN" "$AGKER_TEST_PUBLIC"
export AGKER_TEST_FIXTURE_CLI=1
# Self-starting fixtures must not be redirected to an existing endpoint by an ambient variable.
unset AGKER_TEST_URL
command -v "$NODE" >/dev/null && [ -x "$AGKER_BIN" ] || { printf 'Missing Node on PATH or gateway binary. Build/provide them first.\n' >&2; exit 2; }
if [ -n "${AGKER_TEST_BROWSER_EXECUTABLE:-}" ] && [ ! -x "$AGKER_TEST_BROWSER_EXECUTABLE" ]; then
  printf 'AGKER_TEST_BROWSER_EXECUTABLE must name an executable browser.\n' >&2; exit 2
fi
ARTIFACTS="$(mktemp -d "${TMPDIR:-/tmp}/agker-browser-gates-XXXXXX")"
export AGKER_TEST_ARTIFACT_DIR="$ARTIFACTS"
printf 'Browser gate artifacts: %s\n' "$ARTIFACTS"
status=0
for test in readiness-ui panel-resize ui-workbench appearance-ui mobile-ui ui-region-boundaries ui-region-review task-conversation-ui collaboration-ui model-manager-ui ui-accessibility ui-real-gateway task-conversation-real-gateway collaboration-real-gateway model-routing-e2e restart-recovery; do
  printf '\n== %s\n' "$test"
  code=0
  "$NODE" "$ROOT/tests/$test.mjs" || code=$?
  printf '== %s: exit=%s\n' "$test" "$code"
  [ "$code" -eq 0 ] || status=1
done
printf '\nBrowser gates complete: exit=%s; artifacts=%s\n' "$status" "$ARTIFACTS"
exit "$status"

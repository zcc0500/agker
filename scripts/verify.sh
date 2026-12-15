#!/bin/bash
# Local gates. Cargo may fetch locked dependencies; AGKER_OFFLINE=1 disables this.
# No CLI install, service launch, real provider credentials, or NAS access.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CARGO_FLAGS=(--locked)
if [ "${AGKER_OFFLINE:-0}" = 1 ]; then CARGO_FLAGS+=(--offline); fi
cd "$ROOT"
run_step() {
  local label="$1" start=$SECONDS status=0
  shift
  printf '\n== %s\n' "$label"
  "$@" || status=$?
  printf '== %s: exit=%s duration=%ss\n' "$label" "$status" "$((SECONDS-start))"
  return "$status"
}
js_check() {
  command -v node >/dev/null || { printf 'node is required for syntax checks\n' >&2; return 1; }
  local file count=0
  # --input-type is necessary because dist/*.js are ES modules, without package.json.
  while IFS= read -r -d '' file; do
    node --input-type=module --check < "$file" || { printf 'JS syntax failed: %s\n' "$file" >&2; return 1; }
    count=$((count+1))
  done < <(find "$ROOT/dist" "$ROOT/tests" -type f \( -name '*.js' -o -name '*.mjs' \) -print0)
  python3 -I "$ROOT/scripts/check-inline-js.py" "$ROOT/dist" "$ROOT/tests" || return $?
  [ "$count" -gt 0 ] || { printf 'No JavaScript files found\n' >&2; return 1; }
  printf 'JS files checked: %s\n' "$count"
}
status=0
# Run every gate even when an earlier one fails, but never mask the exit code.
run_step 'cargo fmt --check' cargo fmt --all --check || status=1
run_step 'cargo clippy (locked)' cargo clippy --workspace --all-targets "${CARGO_FLAGS[@]}" -- -D warnings || status=1
run_step 'cargo test (locked)' cargo test --workspace "${CARGO_FLAGS[@]}" || status=1
run_step 'frontend JS syntax' js_check || status=1
run_step 'readiness unit' node "$ROOT/tests/readiness-unit.mjs" || status=1
run_step 'collaboration status unit' node "$ROOT/tests/collaboration-state-unit.mjs" || status=1
run_step 'conversation gate unit' node "$ROOT/tests/conversation-gate-unit.mjs" || status=1
run_step 'task Agent options unit' node "$ROOT/tests/task-agent-options-unit.mjs" || status=1
run_step 'package checker positive/negative cases' python3 -I "$ROOT/scripts/test-package-check.py" || status=1
run_step 'lifecycle/build shell syntax' bash -n "$ROOT/fpk/build.sh" "$ROOT"/fpk/src/cmd/* "$ROOT/scripts/package-check.sh" "$ROOT/scripts/verify.sh" || status=1
printf '\nVerification complete: exit=%s\n' "$status"
exit "$status"

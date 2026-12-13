#!/bin/bash
# Local gates. Cargo may fetch locked dependencies; AGKER_OFFLINE=1 disables this.
# No CLI install, service launch, real provider credentials, or NAS access.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CARGO_FLAGS=(--locked)
if [ "${AGKER_OFFLINE:-0}" = 1 ]; then CARGO_FLAGS+=(--offline); fi
cd "$ROOT"
# GitHub Actions annotations carry only a whitelisted gate id and the numeric exit
# status: never gate output, paths, credentials or the free-form gate label.
annotate_gate_failure() {
  local gate_id="$1" status="$2"
  [ "${GITHUB_ACTIONS:-}" = "true" ] || return 0
  case "$gate_id" in
    cargo-fmt|cargo-clippy|cargo-test|frontend-js|package-check|shell-syntax) ;;
    *) return 0 ;;
  esac
  case "$status" in
    ''|*[!0-9]*) return 0 ;;
  esac
  [ "$status" -ne 0 ] || return 0
  printf '::error::gate=%s exit=%s\n' "$gate_id" "$status"
  return 0
}
run_step() {
  local gate_id="$1" label="$2" start=$SECONDS status=0
  shift 2
  printf '\n== %s\n' "$label"
  "$@" || status=$?
  printf '== %s: exit=%s duration=%ss\n' "$label" "$status" "$((SECONDS-start))"
  annotate_gate_failure "$gate_id" "$status"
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
shell_syntax_check() {
  # bash -n parses only its first operand, so every script needs its own check.
  local file count=0 failed=0 cmd_count=0
  local -a files=(
    "$ROOT/fpk/build.sh"
    "$ROOT"/fpk/src/cmd/*
    "$ROOT/scripts/package-check.sh"
    "$ROOT/scripts/verify.sh"
  )
  for file in "${files[@]}"; do
    case "$file" in
      "$ROOT/fpk/src/cmd/"*) cmd_count=$((cmd_count+1)) ;;
    esac
    if [ ! -f "$file" ]; then
      printf 'Missing shell file: %s\n' "$file" >&2
      failed=1
      continue
    fi
    count=$((count+1))
    bash -n "$file" || { printf 'Shell syntax failed: %s\n' "$file" >&2; failed=1; }
  done
  # An unmatched cmd glob must fail closed, not silently check fewer files.
  [ "$cmd_count" -gt 0 ] || { printf 'No shell files matched: %s\n' "$ROOT/fpk/src/cmd/*" >&2; failed=1; }
  printf 'Shell files checked: %s\n' "$count"
  return "$failed"
}
status=0
# Run every gate even when an earlier one fails, but never mask the exit code.
run_step cargo-fmt 'cargo fmt --check' cargo fmt --all --check || status=1
run_step cargo-clippy 'cargo clippy (locked)' cargo clippy --workspace --all-targets "${CARGO_FLAGS[@]}" -- -D warnings || status=1
run_step cargo-test 'cargo test (locked)' cargo test --workspace "${CARGO_FLAGS[@]}" || status=1
run_step frontend-js 'frontend JS syntax' js_check || status=1
run_step package-check 'package checker positive/negative cases' python3 -I "$ROOT/scripts/test-package-check.py" || status=1
run_step shell-syntax 'lifecycle/build shell syntax' shell_syntax_check || status=1
printf '\nVerification complete: exit=%s\n' "$status"
exit "$status"

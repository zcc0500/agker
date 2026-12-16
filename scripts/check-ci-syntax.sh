#!/bin/bash
# Syntax only: never execute a build, package lifecycle hook, or browser test.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
command -v actionlint >/dev/null || { echo 'actionlint 1.7.7 is required on PATH' >&2; exit 2; }
actionlint -shellcheck= -pyflakes= .github/workflows/agker-v2-fpk.yml
for script in scripts/check-ci-syntax.sh scripts/ci-fpk-debian12.sh scripts/verify.sh scripts/test-browser.sh scripts/package-check.sh fpk/build.sh fpk/src/cmd/*; do
  # Windows worktrees may have CRLF; parse normalized input without changing files.
  tr -d '\r' < "$script" | bash -n
  printf 'PASS bash -n: %s\n' "$script"
done
printf 'PASS workflow YAML/expressions and Bash script syntax (not a build)\n'

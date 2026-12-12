#!/usr/bin/env bash
# Hard guardrails: everything that must pass before this package ships.
#
#   bash scripts/verify.sh          typecheck + unit tests + schema/default drift check
#   SMOKE=1 bash scripts/verify.sh  ... plus the live end-to-end smoke test (needs opencode)
#
# Exit non-zero on the first failure. No step is optional unless marked.
set -euo pipefail
cd "$(dirname "$0")/.."

step() { printf '\n== %s ==\n' "$1"; }

step "typecheck (tsc --noEmit, includes test/api-compat.type.ts)"
npx tsc --noEmit

step "unit tests + guardrail specs (node --test test/)"
node --test test/

step "schema and default drift check"
node scripts/check-schema.ts

if [ "${SMOKE:-0}" = "1" ]; then
  step "live smoke test (opencode + mock model)"
  node scripts/smoke.ts
else
  printf '\n== live smoke test ==\nSKIPPED (set SMOKE=1 to run; needs opencode on PATH)\n'
fi

printf '\nVERIFY OK\n'
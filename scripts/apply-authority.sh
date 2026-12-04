#!/bin/zsh
set +x  # never trace this script: the service's variables include SPINE_ADMIN_TOKEN
# Trust-ledger lines from the signed authority table (claude_code plan docs/superpowers/plans/2026-12-01-company-os-build-plan.md,
# package 2.2). <lines.json> is the `promote` array of claude_code's `node bin/authority-diff.js --json` (or the whole object).
# Each line {agent, brand_id, action_type, level} is checked (slugs, action type ^[a-z][a-z0-9_]{0,63}$, level 0-3, a pinned
# type from src/spine/gates.ts never above 1; at most 60 lines a run).
#   Without --set it WRITES NOTHING: it prints `would set ...` per line.
#   With --set it posts each line to POST <base>/spine/trust/promote with Authorization: Bearer $SPINE_ADMIN_TOKEN, where the
#   token and the base (OS_CONNECTOR_BASE_URL, else PUBLIC_BASE_URL) come from the service's own variables via `railway run`.
#   One line per result (ok / FAIL ... HTTP <status> <error>); exit 1 if any failed. The token is never printed.
# Run from the McSecretary checkout (Railway-linked).
# Usage: scripts/apply-authority.sh <lines.json> [--set]
# Local dry run (no Railway, no network; validates and prints only): LOCAL=1 scripts/apply-authority.sh <lines.json>
set -euo pipefail
FILE=${1:?usage: scripts/apply-authority.sh <lines.json> [--set]}
FILE=${FILE:A}  # absolute before the cd below
shift
cd "$(dirname "$0")/.."
if [[ -n ${LOCAL:-} ]]; then
  exec env LOCAL=1 node --import tsx scripts/apply-authority.js "$FILE" "$@"
elif [[ ${1:-} == --set ]]; then
  exec railway run -- node --import tsx scripts/apply-authority.js "$FILE" "$@"
else
  # A dry run needs no service variables: nothing is sent.
  exec node --import tsx scripts/apply-authority.js "$FILE" "$@"
fi

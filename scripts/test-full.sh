#!/usr/bin/env bash
# Full test chain (`pnpm test`): runs vitest once in test:unit with a per-run JSON
# report and passes it to readme:verify via YGL_UNIT_RESULT_FILE so the unit count
# gate verifies the exact same measurement without running vitest a second time (#420).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p tmp
UNIT_RESULT_FILE="tmp/test-unit-result-$(date -u +%Y%m%dT%H%M%SZ)-$$.json"
trap 'rm -f "$UNIT_RESULT_FILE"' EXIT
pnpm gate:g12
pnpm build
node node_modules/vitest/vitest.mjs run --maxWorkers=2 --reporter=default --reporter=json --outputFile.json="$UNIT_RESULT_FILE"
node node_modules/vitest/vitest.mjs run --config vitest.perf.config.ts
bash examples/demo.sh
YGL_UNIT_RESULT_FILE="$UNIT_RESULT_FILE" bash scripts/contract-audit.sh
YGL_UNIT_RESULT_FILE="$UNIT_RESULT_FILE" pnpm readme:verify
rm -f "$UNIT_RESULT_FILE"
pnpm skills:audit
pnpm ratchet

#!/usr/bin/env bash
# Logs script for the Next.js deploy test harness.
# Called by the Next.js test runner after deploying each test app.
# Output must include BUILD_ID:, DEPLOYMENT_ID:, and IMMUTABLE_ASSET_TOKEN:
# lines (these are written to .vinext-deploy-build.log by e2e-deploy.sh).
set -euo pipefail

BUILD_LOG=".vinext-deploy-build.log"
SERVER_LOG=".vinext-deploy-server.log"

if [ -f "${BUILD_LOG}" ]; then
  # Vercel's build logs drop each line's leading indentation, stack frames and
  # code frames included, and the deploy-mode snapshots expect it gone
  # (Next.js test/e2e/app-dir/empty-generate-static-params/
  # empty-generate-static-params.test.ts:67-82, "Vercel build logs omit
  # leading indentation from stack and code frames").
  sed -e 's/^[[:space:]]*//' "${BUILD_LOG}"
fi

if [ -f "${SERVER_LOG}" ]; then
  echo "=== ${SERVER_LOG} ==="
  cat "${SERVER_LOG}"
fi

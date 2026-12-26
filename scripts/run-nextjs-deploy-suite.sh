#!/usr/bin/env bash
# Convenience wrapper for running the Next.js deploy test suite locally.
# Handles building vinext, preparing the Next.js checkout, and invoking
# run-tests.js with the correct environment variables.
#
# Usage:
#   ./scripts/run-nextjs-deploy-suite.sh /path/to/next.js [run-tests args...]
#
# Environment variables:
#   VINEXT_BUILD=0     Skip building vinext (if already built)
#   NEXTJS_PREPARE=1   Install + build Next.js and Playwright
#   NEXTJS_PREPARE_ONLY=1  Prepare Next.js and exit (don't run tests). The
#                      checkout's tests are left as upstream wrote them, so a
#                      prepared clone stays a pristine reference.
#   NEXTJS_PREPARE_PATCH=1  With NEXTJS_PREPARE_ONLY=1, also apply vinext's
#                      test patches (CI prepares once, then runs the shards
#                      from the prepared checkout)
#   NEXT_TEST_GROUP    Shard group (e.g. "1/16")
#   NEXT_TEST_CONCURRENCY  Parallel test count (default 2)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [ "${1:-}" != "" ] && [ "${1}" = "${1#-}" ]; then
  NEXTJS_DIR="${NEXTJS_DIR:-$1}"
  shift
else
  NEXTJS_DIR="${NEXTJS_DIR:-}"
fi

if [ -z "${NEXTJS_DIR}" ] && [ -d "${REPO_DIR}/../next.js" ]; then
  NEXTJS_DIR="${REPO_DIR}/../next.js"
fi

if [ -z "${NEXTJS_DIR}" ]; then
  echo "Usage: $0 /absolute/path/to/next.js [run-tests args...]" >&2
  echo "Or set NEXTJS_DIR to a prepared Next.js checkout." >&2
  exit 1
fi

NEXTJS_DIR="$(cd "${NEXTJS_DIR}" && pwd)"

if [ ! -f "${NEXTJS_DIR}/run-tests.js" ]; then
  echo "Could not find run-tests.js in ${NEXTJS_DIR}" >&2
  exit 1
fi

run_pnpm() {
  if command -v pnpm >/dev/null 2>&1; then
    pnpm "$@"
    return
  fi

  corepack pnpm "$@"
}

detach_symlinked_node_modules() {
  if [ ! -L "node_modules" ]; then
    return
  fi

  local target
  target="$(readlink "node_modules" || true)"
  echo ">>> $(date -Iseconds) Detaching symlinked node_modules${target:+ -> ${target}} before prepare install"
  echo ">>> This preserves the shared target; pnpm will create a local node_modules for this disposable checkout."
  rm -f "node_modules"
}

if [ "${VINEXT_BUILD:-1}" = "1" ]; then
  (
    cd "${REPO_DIR}"
    run_pnpm build
  )
fi

if [ "${NEXTJS_PREPARE:-0}" = "1" ]; then
  (
    cd "${NEXTJS_DIR}"
    echo ">>> $(date -Iseconds) pnpm install"
    detach_symlinked_node_modules
    run_pnpm install
    # Raise older Next.js checkouts to Playwright 1.60.0; newer ones (v16.4
    # pins 1.61.0) keep their own version rather than being downgraded.
    playwright_version="$(node -p 'require("playwright/package.json").version')"
    if node -e '
      const [major, minor] = process.argv[1].split(".").map(Number)
      process.exit(major > 1 || (major === 1 && minor >= 60) ? 1 : 0)
    ' "${playwright_version}"; then
      echo ">>> $(date -Iseconds) bump playwright ${playwright_version} to 1.60.0"
      run_pnpm add -w playwright@1.60.0 playwright-chromium@1.60.0
    fi
    echo ">>> $(date -Iseconds) pnpm build"
    run_pnpm build
    echo ">>> $(date -Iseconds) pnpm playwright install"
    run_pnpm playwright install chromium chromium-headless-shell
    echo ">>> $(date -Iseconds) prepare done"
  )
fi

if [ "${NEXTJS_PREPARE_ONLY:-0}" != "1" ] || [ "${NEXTJS_PREPARE_PATCH:-0}" = "1" ]; then
  node "${SCRIPT_DIR}/patch-nextjs-react-errors.mjs" "${NEXTJS_DIR}" "${VINEXT_DIR:-${REPO_DIR}}"
  node "${SCRIPT_DIR}/patch-nextjs-skip-deployment.mjs" "${NEXTJS_DIR}"
  node "${SCRIPT_DIR}/patch-nextjs-vercel-cdn-expectations.mjs" "${NEXTJS_DIR}"
  node "${SCRIPT_DIR}/patch-nextjs-vercel-only-failures.mjs" "${NEXTJS_DIR}"
fi

if [ "${NEXTJS_PREPARE_ONLY:-0}" = "1" ]; then
  exit 0
fi

export VINEXT_DIR="${VINEXT_DIR:-${REPO_DIR}}"
export ADAPTER_DIR="${ADAPTER_DIR:-${REPO_DIR}}"
export NEXT_TEST_MODE="${NEXT_TEST_MODE:-deploy}"
# The custom deploy path does not receive next-deploy's Vercel-only
# NEXT_PRIVATE_TEST_MODE build variable. Match the dev/start harnesses so
# test-only client instrumentation is compiled into targeted deploy builds.
export __NEXT_TEST_MODE="${__NEXT_TEST_MODE:-e2e}"
export NEXT_E2E_TEST_TIMEOUT="${NEXT_E2E_TEST_TIMEOUT:-240000}"
export NEXT_EXTERNAL_TESTS_FILTERS="${NEXT_EXTERNAL_TESTS_FILTERS:-test/deploy-tests-manifest.json}"
export NEXT_TEST_JOB="${NEXT_TEST_JOB:-1}"
export NEXT_TELEMETRY_DISABLED="${NEXT_TELEMETRY_DISABLED:-1}"
export IS_TURBOPACK_TEST="${IS_TURBOPACK_TEST:-1}"
export NEXT_TEST_DEPLOY_SCRIPT_PATH="${REPO_DIR}/scripts/e2e-deploy.sh"
export NEXT_TEST_DEPLOY_LOGS_SCRIPT_PATH="${REPO_DIR}/scripts/e2e-logs.sh"
export NEXT_TEST_CLEANUP_SCRIPT_PATH="${REPO_DIR}/scripts/e2e-cleanup.sh"

RUN_ARGS=(--timings --type e2e)

if [ "$#" -eq 0 ]; then
  TEST_GROUP="${NEXT_TEST_GROUP-1/16}"
  TEST_CONCURRENCY="${NEXT_TEST_CONCURRENCY-2}"

  if [ -n "${TEST_GROUP}" ]; then
    RUN_ARGS+=(-g "${TEST_GROUP}")
  fi

  if [ -n "${TEST_CONCURRENCY}" ]; then
    RUN_ARGS+=(-c "${TEST_CONCURRENCY}")
  fi
fi

if [ "$#" -gt 0 ]; then
  RUN_ARGS+=("$@")
fi

(
  cd "${NEXTJS_DIR}"
  node run-tests.js "${RUN_ARGS[@]}"
)

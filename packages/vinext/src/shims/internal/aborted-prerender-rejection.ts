/**
 * Tells whether an unhandled rejection comes from an intentionally aborted
 * prerender, as Next.js's unhandled-rejection filter does
 * (server/node-environment-extensions/unhandled-rejection.external.tsx).
 *
 * Aborting a prerender rejects its hanging promises (`params`, `cookies()`,
 * `connection()`, ...). React handles the ones it rendered, but a promise
 * user code derived from them (`params.then(...)`, an async helper awaiting
 * `cookies()`) can be left with nobody listening. That rejection is expected
 * and must not be reported or fail the build.
 *
 * Node emits `unhandledRejection` in the async context the promise was
 * created in, so the work unit store read here is the render's.
 *
 * Next.js intercepts `process.on('unhandledRejection')` and friends so its
 * filter runs before every other listener. vinext wraps `process.emit`
 * instead: a filtered rejection never reaches any listener (vinext's own
 * backstop, a test runner's, the app's), and Node's default handling sees it
 * as handled.
 */

import { getOrCreateAls } from "./als-registry.js";
import type { WorkUnitStore } from "./work-unit-async-storage.js";

type FallbackShellAbortState = {
  abortController: AbortController;
  reactAbortController: AbortController;
};

// The same global slots work-unit-async-storage.ts and ppr-fallback-shell.ts
// register; read here without importing the render modules.
const workUnitAls = getOrCreateAls<WorkUnitStore>("vinext.workUnitAsyncStorage.als");
const fallbackShellAls = getOrCreateAls<FallbackShellAbortState>("vinext.pprFallbackShell.als");

// make-hanging-promise.ts installs the filter, so its error is matched by
// digest here rather than imported.
function isHangingPromiseRejection(reason: unknown): boolean {
  return (
    typeof reason === "object" &&
    reason !== null &&
    "digest" in reason &&
    (reason as { digest: unknown }).digest === "HANGING_PROMISE_REJECTION"
  );
}

export function isRejectionFromAbortedPrerender(reason: unknown): boolean {
  const workUnitStore = workUnitAls.getStore();
  if (workUnitStore) {
    switch (workUnitStore.type) {
      case "prerender":
      case "prerender-client":
      case "prerender-runtime":
        if (workUnitStore.renderSignal.aborted) return true;
        break;
      case "request":
        if (workUnitStore.controller?.signal.aborted) return true;
        break;
      default:
        break;
    }
  }

  const fallbackShellState = fallbackShellAls.getStore();
  if (fallbackShellState) {
    if (
      fallbackShellState.abortController.signal.aborted ||
      fallbackShellState.reactAbortController.signal.aborted
    ) {
      return true;
    }
    // The shell renders a warmup and then a final render, each with its own
    // controller, so the warmup's aborted controller is gone by the time a
    // rejection it caused is reported. A hanging promise only rejects once
    // its render was aborted, so one reported inside the shell is from it.
    if (isHangingPromiseRejection(reason)) return true;
  }

  return false;
}

const FILTER_INSTALLED_KEY = Symbol.for("vinext.abortedPrerenderRejectionFilter");

/**
 * Installs the filter once per process. Called when the first hanging promise
 * is made, so it's in place wherever a prerender can be aborted.
 */
export function installAbortedPrerenderRejectionFilter(): void {
  if (typeof process === "undefined" || typeof process.emit !== "function") return;
  const g = globalThis as unknown as Record<PropertyKey, unknown>;
  if (g[FILTER_INSTALLED_KEY]) return;
  g[FILTER_INSTALLED_KEY] = true;

  const originalEmit = process.emit;
  const filteringEmit = function (
    this: NodeJS.Process,
    event: string | symbol,
    ...args: unknown[]
  ): boolean {
    if (event === "unhandledRejection" && isRejectionFromAbortedPrerender(args[0])) {
      return true;
    }
    return Reflect.apply(originalEmit, this, [event, ...args]) as boolean;
  };
  process.emit = filteringEmit as typeof process.emit;
}

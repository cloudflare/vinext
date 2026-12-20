import type { ExecutionContextLike } from "vinext/shims/request-context";
import { shareIsolatePromise, sharingContext } from "../server/isolate-shared-promise.js";

type WaitUntilContext = Partial<Pick<ExecutionContextLike, "waitUntil">> | null | undefined;

/**
 * Wrap a dynamic `import()` so it runs once and every later call reuses its
 * promise.
 *
 * Node caches the module itself, but each `import()` still resolves its
 * specifier again. With ESM loader hooks registered (Sentry, OpenTelemetry
 * through `module.register()`), every resolution is a synchronous round trip
 * to the hooks thread, so request paths load framework modules through this
 * instead of calling `import()` each time.
 *
 * The promise is shared by every request in the isolate, so it is created
 * through `shareIsolatePromise()`: on workerd, a request canceled while its
 * import is pending would otherwise leave the promise unsettled for every
 * later request. Callers that hold the request's execution context without
 * having installed it with `runWithExecutionContext()` pass it as `ctx`. On
 * workerd, a call with no context whose `waitUntil()` keeps the request alive
 * (none given, none in scope, or only a host-less fallback) imports afresh and
 * caches nothing, since nothing would hold the import.
 * Other runtimes don't drop a canceled request's continuations, so they
 * memoize either way.
 *
 * Only for framework modules: a module scope cache survives HMR of the module
 * it loads. A rejected import is forgotten, so the next call tries again, as
 * a bare `import()` would.
 */
export function memoizeImport<T>(load: () => Promise<T>): (ctx?: WaitUntilContext) => Promise<T> {
  let promise: Promise<T> | undefined;
  return (ctx) => {
    if (!promise) {
      const context = sharingContext(ctx);
      if (!context && isWorkerdRuntime()) return load();
      const pending = shareIsolatePromise(load(), context);
      promise = pending;
      pending.catch(() => {
        // The caller awaiting this promise handles the error; forgetting it
        // lets the next call retry the import.
        if (promise === pending) promise = undefined;
      });
    }
    return promise;
  };
}

// `WebSocketPair` identifies workerd under any compatibility flags (see
// shims/fetch-cache.ts). Read at call time, and only until the import is
// memoized.
function isWorkerdRuntime(): boolean {
  return "WebSocketPair" in globalThis;
}

/**
 * `memoizeImport()` in production only, for modules that bundle application
 * code: dev keeps a fresh import on every call so HMR reaches them.
 */
export function memoizeProductionImport<T>(
  load: () => Promise<T>,
): (ctx?: WaitUntilContext) => Promise<T> {
  return process.env.NODE_ENV === "production" ? memoizeImport(load) : () => load();
}

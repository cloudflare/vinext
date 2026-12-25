/**
 * Marks the work that Next.js runs with a work store (`workAsyncStorage`):
 * App Router renders, Server Actions, route handlers and metadata routes,
 * `generateStaticParams`, and middleware. Pages Router renders, API routes
 * and `getStaticPaths` run without one.
 *
 * Next.js only applies some rules inside a work store, such as skipping the
 * read for an `unstable_cache` nested in another's callback.
 * Source: https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/spec-extension/unstable-cache.ts
 */
import { getOrCreateAls } from "./als-registry.js";

/** Middleware of an app with App Router modules. */
const MIDDLEWARE_WORK_STORE = "middleware";
/** Middleware of a Pages-only app. */
const PAGES_MIDDLEWARE_WORK_STORE = "pages-middleware";

const _workStoreScopeAls = getOrCreateAls<
  boolean | typeof MIDDLEWARE_WORK_STORE | typeof PAGES_MIDDLEWARE_WORK_STORE
>("vinext.workStoreScope.als");

export function runInWorkStoreScope<T>(fn: () => T): T {
  return _workStoreScopeAls.run(true, fn);
}

/**
 * Run middleware with a work store of its own, as Next.js's adapter does:
 * page "/", and no route segment config. Its `waitUntil` work keeps this
 * scope after the request moves on to the page it routes to.
 * Source: https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/adapter.ts
 *
 * `hasAppRouter` says whether the app has App Router modules, which decides
 * whether Next.js's patched fetch handles middleware's fetches.
 */
export function runInMiddlewareWorkStoreScope<T>(fn: () => T, hasAppRouter: boolean): T {
  return _workStoreScopeAls.run(
    hasAppRouter ? MIDDLEWARE_WORK_STORE : PAGES_MIDDLEWARE_WORK_STORE,
    fn,
  );
}

export function runOutsideWorkStoreScope<T>(fn: () => T): T {
  return _workStoreScopeAls.run(false, fn);
}

export function isInsideWorkStoreScope(): boolean {
  const scope = _workStoreScopeAls.getStore();
  return scope !== undefined && scope !== false;
}

/**
 * Whether Next.js's patched fetch would handle a fetch made here: inside a
 * work store, in an app with App Router modules. Only App Router modules patch
 * fetch (`ComponentMod.patchFetch()` in next-server.ts), so a Pages-only app's
 * middleware fetches run unpatched.
 * Source: https://github.com/vercel/next.js/blob/canary/packages/next/src/server/next-server.ts
 */
export function isInsidePatchedFetchWorkStoreScope(): boolean {
  const scope = _workStoreScopeAls.getStore();
  return scope === true || scope === MIDDLEWARE_WORK_STORE;
}

/** Whether the current work runs in middleware's own work store. */
export function isInsideMiddlewareWorkStoreScope(): boolean {
  const scope = _workStoreScopeAls.getStore();
  return scope === MIDDLEWARE_WORK_STORE || scope === PAGES_MIDDLEWARE_WORK_STORE;
}

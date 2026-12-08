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

const _workStoreScopeAls = getOrCreateAls<boolean>("vinext.workStoreScope.als");
// Next.js's `workStore.route` names the route in errors raised inside the work
// store, such as patch-fetch.ts's validateRevalidate (server/lib/patch-fetch.ts:588).
const _workStoreRouteAls = getOrCreateAls<string | undefined>("vinext.workStoreRoute.als");

export function runInWorkStoreScope<T>(fn: () => T): T {
  return _workStoreScopeAls.run(true, fn);
}

/**
 * Names the route the work in `fn` belongs to, in Next.js route syntax
 * (`/blog/[slug]`), as Next.js's `workStore.route` is `normalizeAppPath(page)`
 * (server/async-storage/work-store.ts:118) for the page or route handler being
 * rendered (server/app-render/app-render.tsx:3425,
 * server/route-modules/app-route/module.ts:1090).
 * The scope opens before routing, so dispatch names the route once it is
 * matched.
 */
export function runWithWorkStoreRoute<T>(route: string, fn: () => T): T {
  return _workStoreRouteAls.run(route, fn);
}

/** The route of the enclosing work store scope, when dispatch named one. */
export function getWorkStoreRoute(): string | undefined {
  return isInsideWorkStoreScope() ? _workStoreRouteAls.getStore() : undefined;
}

export function runOutsideWorkStoreScope<T>(fn: () => T): T {
  return _workStoreScopeAls.run(false, fn);
}

export function isInsideWorkStoreScope(): boolean {
  return _workStoreScopeAls.getStore() === true;
}

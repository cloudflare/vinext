/**
 * Records a server-side `next/dynamic()` module import until it settles, so a
 * Cache Components client prerender waits for it before it aborts what is
 * still pending (see `server/app-ssr-client-prerender.ts`).
 *
 * `plugins/track-dynamic-imports.ts` wraps the `import()` calls of SSR
 * `next/dynamic()` loaders in it, never the whole loader: a loader that waits
 * on prerender I/O (`io()`) first would hang until the prerender is aborted,
 * so waiting for it would never end.
 *
 * Ported from Next.js's `trackDynamicImport` (`trackPendingImport`), which
 * tracks every promise its transform wraps in a global signal, whatever render
 * started it, because the module system shares an import between renders.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/module-loading/track-dynamic-import.ts
 */

// Read by server/app-ssr-client-prerender.ts; keep the key in sync.
const PENDING_SERVER_LOADS_KEY = Symbol.for("vinext.pendingServerDynamicLoads");

export function trackDynamicImport<T>(load: Promise<T>): Promise<T> {
  const slots = globalThis as { [PENDING_SERVER_LOADS_KEY]?: Set<Promise<unknown>> };
  const pending = (slots[PENDING_SERVER_LOADS_KEY] ??= new Set());
  pending.add(load);
  const settle = (): void => {
    pending.delete(load);
  };
  load.then(settle, settle);
  return load;
}

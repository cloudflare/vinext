/**
 * Records a server-side `import()` until it settles, so a Cache Components
 * client prerender waits for the modules its render imports before it aborts
 * what is still pending (see `server/app-ssr-client-prerender.ts`).
 *
 * `plugins/track-dynamic-imports.ts` wraps the `import()` calls of SSR modules
 * in it, never the code around them: a `next/dynamic()` loader that waits on
 * prerender I/O (`io()`) before it imports would hang until the prerender is
 * aborted, so waiting for it would never end.
 *
 * Ported from Next.js's `trackDynamicImport` (`trackPendingImport`), which
 * tracks every promise its transform wraps in a global signal, whatever render
 * started it, because the module system shares an import between renders.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/module-loading/track-dynamic-import.ts
 */

// Read by server/app-ssr-client-prerender.ts; keep the key in sync.
const PENDING_SERVER_LOADS_KEY = Symbol.for("vinext.pendingServerDynamicLoads");
// Installed by server/isolate-shared-promise.ts; keep the key in sync.
const SHARE_ISOLATE_PROMISE_KEY = Symbol.for("vinext.shareIsolatePromise");

type ShareLoad = <T>(load: Promise<T>) => Promise<T>;

export function trackDynamicImport<T>(load: Promise<T>): Promise<T> {
  // Every concurrent client prerender in the isolate awaits the tracked
  // promises, so track one that is safe for any request to await, never the
  // raw import (see server/isolate-shared-promise.ts).
  const share = (globalThis as { [SHARE_ISOLATE_PROMISE_KEY]?: ShareLoad })[
    SHARE_ISOLATE_PROMISE_KEY
  ];
  const shared = share ? share(load) : load;
  const slots = globalThis as { [PENDING_SERVER_LOADS_KEY]?: Set<Promise<unknown>> };
  const pending = (slots[PENDING_SERVER_LOADS_KEY] ??= new Set());
  pending.add(shared);
  const settle = (): void => {
    pending.delete(shared);
  };
  shared.then(settle, settle);
  return shared;
}

/**
 * Records a server-side `import()` until it settles, so a Cache Components
 * client prerender waits for the modules its render imports before it aborts
 * what is still pending (see `server/app-ssr-client-prerender.ts`). The
 * client references its Flight payload names are recorded the same way, as
 * the Flight client asks for them (`server/app-streamed-client-references.ts`).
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

import { workUnitAsyncStorage } from "./work-unit-async-storage.js";

// Read by server/app-ssr-client-prerender.ts; keep the key in sync.
const PENDING_SERVER_LOADS_KEY = Symbol.for("vinext.pendingServerDynamicLoads");
// Installed by server/isolate-shared-promise.ts; keep the key in sync.
const SHARE_ISOLATE_PROMISE_KEY = Symbol.for("vinext.shareIsolatePromise");

type ShareLoad = <T>(load: Promise<T>) => Promise<T>;

export function trackDynamicImport<T>(load: Promise<T>): Promise<T> {
  // Only imports a client prerender's render starts. Next.js tracks every
  // import, whatever started it, but it loads a client module only once its
  // Flight client asks for it. vinext starts loading every route client
  // reference before the render, including ones the render never uses, so an
  // import such a module starts at its top level, which may never settle,
  // isn't one the render waits for. A module the render does use is waited
  // for through its own load (see `trackPendingServerLoad`).
  if (workUnitAsyncStorage.getStore()?.type !== "prerender-client") return load;
  // Every concurrent client prerender in the isolate awaits the tracked
  // promises, so track one that is safe for any request to await, never the
  // raw import (see server/isolate-shared-promise.ts).
  const share = (globalThis as { [SHARE_ISOLATE_PROMISE_KEY]?: ShareLoad })[
    SHARE_ISOLATE_PROMISE_KEY
  ];
  const shared = share ? share(load) : load;
  trackPendingServerLoad(shared);
  return shared;
}

/**
 * Records a module load the client prerender waits for until it settles. The
 * promise must already be safe for any request in the isolate to await, as a
 * shared client reference load is (see `server/app-streamed-client-references.ts`).
 */
export function trackPendingServerLoad(load: Promise<unknown>): void {
  const slots = globalThis as { [PENDING_SERVER_LOADS_KEY]?: Set<Promise<unknown>> };
  const pending = (slots[PENDING_SERVER_LOADS_KEY] ??= new Set());
  if (pending.has(load)) return;
  pending.add(load);
  const settle = (): void => {
    pending.delete(load);
  };
  load.then(settle, settle);
}

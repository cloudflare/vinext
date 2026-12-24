/**
 * The work unit the HTML render of Client Components (SSR) runs under.
 *
 * Next.js runs the SSR of an App Router page under a work unit of its own:
 * `request` for a request, and `prerender-client` for a Cache Components
 * prerender, whose server render runs under `prerender`. The SSR environment
 * has its own `workUnitAsyncStorage` instance, so the RSC side passes the
 * matching type to `handleSsr`, which runs the render under it here.
 *
 * In a `prerender-client` work unit, `io()` hangs. Like Next.js's final client
 * prerender, the render is aborted one task after the server payload is
 * complete and the modules it loads (client references, next/dynamic) are
 * loaded: React's render first, then the work unit's `renderSignal`, so a
 * hanging promise rejects only once React no longer waits on it. The boundary
 * around it keeps its fallback in the static shell.
 *
 * Ported from Next.js: packages/next/src/server/app-render/app-render.tsx
 * (`finalClientPrerenderStore`, aborted by `runInSequentialTasks`)
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx
 */
import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";

export type AppSsrWorkUnit =
  | { readonly type: "request" }
  | { readonly type: "prerender-client"; readonly route?: string };

export type AppSsrPrerenderClient = {
  /** React's signal: aborts the HTML render. */
  readonly signal: AbortSignal;
  /**
   * Passes the server payload on, and aborts the render one task after it
   * ends, as Next.js aborts its client prerender a task after it starts with
   * the complete payload.
   */
  watchServerStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array>;
  /**
   * Holds the abort until `loading` settles: the client modules the render
   * loads, which Next.js's client prerender waits for before its final render.
   */
  holdAbortUntil(loading: Promise<unknown>): void;
};

// vinext streams the server payload into the HTML render, where Next.js hands
// it over complete. React schedules the work a chunk pings in a task of its
// own (setImmediate on Node, setTimeout on the edge), so the abort waits for
// that task, then for one more.
function afterTask(callback: () => void): void {
  setTimeout(() => {
    setTimeout(callback, 0);
  }, 0);
}

// Like Next.js's module loading signal, the dynamic imports in flight in the
// isolate, whichever render started them: an import shared across renders
// delays each render that waits on it. next/dynamic reports its server loads
// here (shims/dynamic.ts), and with Cache Components every `import()` of the
// SSR environment does (plugins/track-dynamic-imports.ts), as Next.js's
// `trackDynamicImport` reports each `import()` of its SSR layer.
//
// Ported from Next.js:
// packages/next/src/server/app-render/module-loading/track-module-loading.instance.ts
let pendingImports = 0;
let importsSettledListeners: Array<() => void> = [];

function trackPendingImport(load: Promise<unknown>): void {
  pendingImports++;
  const settle = (): void => {
    pendingImports--;
    if (pendingImports > 0) return;
    const listeners = importsSettledListeners;
    importsSettledListeners = [];
    for (const listener of listeners) listener();
  };
  load.then(settle, settle);
}

// Shims bundled for the browser too, such as next/dynamic, can't import this
// module, and neither can the code the import tracking transform writes, so
// the tracker is published on a global symbol. Keep the key in sync with
// shims/dynamic.ts and plugins/track-dynamic-imports.ts.
const TRACK_PENDING_IMPORT_KEY = Symbol.for("vinext.trackPendingImport");
(globalThis as { [TRACK_PENDING_IMPORT_KEY]?: typeof trackPendingImport })[
  TRACK_PENDING_IMPORT_KEY
] ??= trackPendingImport;

/**
 * Calls `callback` a task after the render's work settles, and once no dynamic
 * import is in flight: a settled import pings React, whose render can start
 * another. Next.js waits for them (`trackPendingModules`) before its final
 * client prerender, whose abort they can't cut short.
 */
function afterRenderWork(callback: () => void): void {
  afterTask(() => {
    if (pendingImports === 0) {
      callback();
      return;
    }
    importsSettledListeners.push(() => afterRenderWork(callback));
  });
}

function createPrerenderClient(): {
  prerenderClient: AppSsrPrerenderClient;
  renderSignal: AbortSignal;
} {
  const reactController = new AbortController();
  const renderController = new AbortController();
  const abort = (): void => {
    if (reactController.signal.aborted) return;
    reactController.abort();
    renderController.abort();
  };
  let held: Promise<unknown> = Promise.resolve();
  const scheduleAbort = (): void => {
    const abortAfterTask = (): void => afterRenderWork(abort);
    void held.then(abortAfterTask, abortAfterTask);
  };
  let watched = false;
  return {
    renderSignal: renderController.signal,
    prerenderClient: {
      signal: reactController.signal,
      holdAbortUntil(loading) {
        held = Promise.all([held, loading]);
      },
      watchServerStream(stream) {
        if (watched) return stream;
        watched = true;
        const reader = stream.getReader();
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            let result: ReadableStreamReadResult<Uint8Array>;
            try {
              result = await reader.read();
            } catch (error) {
              scheduleAbort();
              controller.error(error);
              return;
            }
            if (result.done) {
              scheduleAbort();
              controller.close();
              return;
            }
            controller.enqueue(result.value);
          },
          cancel(reason) {
            scheduleAbort();
            return reader.cancel(reason);
          },
        });
      },
    },
  };
}

/**
 * Runs `render` under the SSR work unit, with the `prerender-client` controls
 * when there is one.
 */
export function runWithAppSsrWorkUnit<T>(
  workUnit: AppSsrWorkUnit | undefined,
  render: (prerenderClient: AppSsrPrerenderClient | null) => Promise<T>,
): Promise<T> {
  if (workUnit === undefined) return render(null);
  if (workUnit.type === "request") {
    return workUnitAsyncStorage.run({ type: "request" }, () => render(null));
  }
  const { prerenderClient, renderSignal } = createPrerenderClient();
  return workUnitAsyncStorage.run(
    { type: "prerender-client", renderSignal, route: workUnit.route },
    () => render(prerenderClient),
  );
}

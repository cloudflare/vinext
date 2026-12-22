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
 * complete: React's render first, then the work unit's `renderSignal`, so a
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
    const abortAfterTask = (): void => afterTask(abort);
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

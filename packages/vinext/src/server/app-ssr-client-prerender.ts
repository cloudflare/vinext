/**
 * The client (SSR) prerender of a Cache Components page: its build prerender,
 * a regeneration, or a PPR fallback shell.
 *
 * Like Next.js, the render runs in a `prerender-client` work unit, whose
 * controller a Client Component's read of synchronous platform I/O (the
 * current time, randomness) aborts (see `sync-platform-io.ts`). What is still
 * pending in the task after the Flight payload has fully arrived and its
 * `next/dynamic()` modules have loaded, such as a Client Component waiting on
 * `io()`, is aborted then. React then leaves the boundaries that haven't
 * completed on their fallbacks. When the Flight render was static, nothing resumes the document later, so those
 * boundaries are handed to the browser: the postponed render is resumed with
 * an already aborted signal, which marks them client-rendered, and the
 * browser renders them when it hydrates.
 *
 * Loaded only for those renders, so a request render never loads it.
 *
 * Ported from Next.js: prerenderToStream's final client prerender, which it
 * aborts in the task after the one it starts in (`runInSequentialTasks`), and
 * the `resumeAndAbort` of a static Flight render whose client prerender
 * postponed. Next.js starts that render with the whole Flight payload and its
 * modules loaded; vinext streams the payload into it and loads `next/dynamic()`
 * modules during it, so the next task counts from when both are there.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/render-in-browser.ts
 */
import type { ReactElement } from "react";
import { resume, type RenderToReadableStreamOptions } from "react-dom/server";
import type { prerender as reactPrerender } from "react-dom/static";
import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";
import { BailoutToCSRError } from "vinext/shims/navigation-errors";

type StaticPrerender = typeof reactPrerender;

const DOCUMENT_CLOSE_SUFFIX_BYTES = new TextEncoder().encode("</body></html>");

// Written by shims/internal/track-dynamic-import.ts; keep the key in sync.
const PENDING_SERVER_LOADS_KEY = Symbol.for("vinext.pendingServerDynamicLoads");

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Settles where Next.js aborts its final client prerender: in the task after
 * the first one the render has the whole Flight payload and its modules in.
 * Next.js starts that render once both are there; vinext streams the payload
 * in and loads `next/dynamic()` modules as the render reaches them, so it
 * waits for the payload's end and for those loads (Next.js's
 * `trackPendingModules`) first.
 */
async function afterFirstTaskWithPayload(flightComplete: Promise<void>): Promise<void> {
  await flightComplete;
  // The first idle task is React's, to render what the payload's last chunks
  // and the loads that settled gave it, which may start more loads; the
  // second is the next task. A load started in either is waited for first.
  let idleTasks = 0;
  while (idleTasks < 2) {
    await nextTask();
    const pending = (globalThis as { [PENDING_SERVER_LOADS_KEY]?: Set<Promise<unknown>> })[
      PENDING_SERVER_LOADS_KEY
    ];
    if (pending && pending.size > 0) {
      idleTasks = 0;
      await Promise.allSettled(pending);
    } else {
      idleTasks++;
    }
  }
}

/**
 * Run `render` as the client prerender that `controller` aborts: a
 * synchronous platform I/O read inside it aborts the controller.
 * `renderSignal` settles what the render leaves hanging.
 */
export function runInClientPrerender<T>(
  controller: AbortController,
  renderSignal: AbortSignal,
  route: string | undefined,
  render: () => T,
): T {
  return workUnitAsyncStorage.run(
    { type: "prerender-client", renderSignal, route, controller },
    render,
  );
}

/**
 * Prerender the whole document. A boundary the prerender left on its fallback
 * stays on it, marked for the browser to render.
 *
 * @param flightComplete - Settles once the render's Flight client has been
 *   handed the whole payload.
 * @param watchRenderDynamic - Calls its listener once the render uses a
 *   dynamic API, and returns a function that stops watching.
 */
export async function prerenderClientDocument(
  prerender: StaticPrerender,
  root: ReactElement,
  renderOptions: RenderToReadableStreamOptions,
  route: string | undefined,
  flightComplete: Promise<void>,
  watchRenderDynamic: (listener: () => void) => () => void,
): Promise<ReadableStream<Uint8Array>> {
  let stopWatchingDynamic = (): void => {};
  const controller = new AbortController();
  const renderController = new AbortController();
  const requestSignal = renderOptions.signal;
  const abortWithRequest = (): void => controller.abort(requestSignal?.reason);
  if (requestSignal?.aborted) abortWithRequest();
  else requestSignal?.addEventListener("abort", abortWithRequest, { once: true });

  try {
    const { prelude, postponed } = await runInClientPrerender(
      controller,
      renderController.signal,
      route,
      () => {
        const pending = prerender(root, {
          ...renderOptions,
          signal: controller.signal,
          onError(error, errorInfo) {
            // Once the prerender is aborted, the boundaries it stops are
            // postponed, not errors (Next.js's client prerender `onError`).
            if (controller.signal.aborted) return undefined;
            return renderOptions.onError?.(error, errorInfo);
          },
        });
        // Added after React's own listener, so React aborts the render before
        // what the render waits on rejects.
        controller.signal.addEventListener("abort", () => renderController.abort(), {
          once: true,
        });
        // What is still pending in the next task never completes in this
        // render (Next.js's `runInSequentialTasks` abort).
        void afterFirstTaskWithPayload(flightComplete).then(() => {
          controller.abort();
        });
        // A render that turns dynamic is never stored, and its payload may
        // never end. Aborted in a microtask: the dynamic API may be called
        // from inside this render.
        stopWatchingDynamic = watchRenderDynamic(() => {
          queueMicrotask(() => controller.abort());
        });
        return pending;
      },
    );
    if (postponed === null) return prelude;

    const renderInBrowser = new BailoutToCSRError("Render in Browser");
    const resumeController = new AbortController();
    resumeController.abort(renderInBrowser);
    const resumed = await resume(root, postponed, {
      nonce: renderOptions.nonce,
      signal: resumeController.signal,
      onError(error: unknown) {
        if (error === renderInBrowser) return renderInBrowser.digest;
        return renderOptions.onError?.(error, {});
      },
    });

    // The prelude closes the document, and the resumed render closes it
    // again after its scripts, so only the second close is kept.
    const preludeBytes = await readAllBytes(prelude);
    const resumedBytes = await readAllBytes(resumed);
    const preludeBody = endsWith(preludeBytes, DOCUMENT_CLOSE_SUFFIX_BYTES)
      ? preludeBytes.subarray(0, preludeBytes.byteLength - DOCUMENT_CLOSE_SUFFIX_BYTES.byteLength)
      : preludeBytes;
    const document = new Uint8Array(preludeBody.byteLength + resumedBytes.byteLength);
    document.set(preludeBody, 0);
    document.set(resumedBytes, preludeBody.byteLength);
    return new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(document);
        streamController.close();
      },
    });
  } finally {
    stopWatchingDynamic();
    requestSignal?.removeEventListener("abort", abortWithRequest);
    renderController.abort();
  }
}

async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function endsWith(bytes: Uint8Array, suffix: Uint8Array): boolean {
  if (bytes.byteLength < suffix.byteLength) return false;
  const offset = bytes.byteLength - suffix.byteLength;
  for (let index = 0; index < suffix.byteLength; index++) {
    if (bytes[offset + index] !== suffix[index]) return false;
  }
  return true;
}

/**
 * The client (SSR) prerender of a Cache Components page: its build prerender,
 * a regeneration, or a PPR fallback shell.
 *
 * Like Next.js, the render runs in a `prerender-client` work unit, whose
 * controller a Client Component's read of synchronous platform I/O (the
 * current time, randomness) aborts (see `sync-platform-io.ts`). React then
 * leaves the boundaries that haven't completed on their fallbacks. When the
 * Flight render was static, nothing resumes the document later, so those
 * boundaries are handed to the browser: the postponed render is resumed with
 * an already aborted signal, which marks them client-rendered, and the
 * browser renders them when it hydrates.
 *
 * Loaded only for those renders, so a request render never loads it.
 *
 * Ported from Next.js: prerenderToStream's final client prerender, and the
 * `resumeAndAbort` of a static Flight render whose client prerender postponed.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/render-in-browser.ts
 */
import type { ReactElement } from "react";
import { resume, type RenderToReadableStreamOptions } from "react-dom/server";
import type { prerender as reactPrerender } from "react-dom/static";
import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";
import { BailoutToCSRError } from "vinext/shims/navigation-errors";
import { installSyncPlatformIOTracking } from "./sync-platform-io.js";

type StaticPrerender = typeof reactPrerender;

const DOCUMENT_CLOSE_SUFFIX_BYTES = new TextEncoder().encode("</body></html>");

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
  installSyncPlatformIOTracking();
  return workUnitAsyncStorage.run(
    { type: "prerender-client", renderSignal, route, controller },
    render,
  );
}

/**
 * Prerender the whole document. A boundary the prerender left on its fallback
 * stays on it, marked for the browser to render.
 */
export async function prerenderClientDocument(
  prerender: StaticPrerender,
  root: ReactElement,
  renderOptions: RenderToReadableStreamOptions,
  route: string | undefined,
): Promise<ReadableStream<Uint8Array>> {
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

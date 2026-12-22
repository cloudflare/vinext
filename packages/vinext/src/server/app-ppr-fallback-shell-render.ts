import type { ReactNode } from "react";
import {
  isPprFallbackShellAbortError,
  preparePprFallbackShellFinalRender,
  waitForPprFallbackShellCacheReady,
  type PprFallbackShellState,
} from "vinext/shims/ppr-fallback-shell";
import { readAppPageBinaryStream } from "./app-page-execution.js";
import { getDigestForWellKnownError } from "./app-rsc-errors.js";
import { isReactLargeShellError } from "./react-large-shell-error.js";
import {
  isBuildDebugLoggingEnabled,
  isMalformedNavigationSignalError,
  printDebugThrownValueForProspectiveRender,
} from "./prospective-render-errors.js";

type AppPageProspectiveOnError = (error: unknown) => string | undefined;

type AppPageRenderableElement = ReactNode | Record<string, ReactNode>;

type AppPageProspectiveRenderToReadableStream = (
  element: AppPageRenderableElement,
  options: { onError: AppPageProspectiveOnError; signal?: AbortSignal },
) => ReadableStream<Uint8Array>;

export type WarmPprFallbackShellCachesOptions = {
  element: AppPageRenderableElement;
  renderToReadableStream: AppPageProspectiveRenderToReadableStream;
  state: PprFallbackShellState;
};

/**
 * Renders the RSC payload once to fill the caches the final render reads,
 * then aborts it and discards its output, like the prospective render of
 * Next.js's Cache Components prerender. Its errors are not the route's: they
 * are ignored, as Next.js retries with the final render anyway.
 *
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx
 *
 * Resolves to whether the warm-up's stream failed, so that the caller can
 * also discard the fetch state the failed render left behind.
 */
export async function warmPprFallbackShellCaches(
  options: WarmPprFallbackShellCachesOptions,
): Promise<boolean> {
  const route = options.state.routePattern;
  const isExpectedError = (error: unknown): boolean =>
    options.state.abortController.signal.aborted || isPprFallbackShellAbortError(error);
  const warmupStream = options.renderToReadableStream(options.element, {
    signal: options.state.abortController.signal,
    onError(error) {
      const digest = getDigestForWellKnownError(error);
      if (digest !== undefined && !isMalformedNavigationSignalError(error)) return digest;
      // Like Next.js, React's large-document warning is printed in any build.
      if (isReactLargeShellError(error)) {
        console.error(error);
        return undefined;
      }
      if (!isExpectedError(error) && isBuildDebugLoggingEnabled()) {
        printDebugThrownValueForProspectiveRender(error, route);
      }
      return undefined;
    },
  });
  let streamFailed = false;
  const warmupDrain = readAppPageBinaryStream(warmupStream).catch((error: unknown) => {
    if (isExpectedError(error)) return;
    streamFailed = true;
    if (isBuildDebugLoggingEnabled()) printDebugThrownValueForProspectiveRender(error, route);
  });

  try {
    await waitForPprFallbackShellCacheReady(options.state);
  } finally {
    options.state.abortController.abort();
    await warmupDrain;
    preparePprFallbackShellFinalRender(options.state);
  }
  return streamFailed;
}

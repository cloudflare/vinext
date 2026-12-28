import type { ReactNode } from "react";
import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";
import {
  isPprFallbackShellAbortError,
  preparePprFallbackShellFinalRender,
  runWithDetachablePprFallbackShellState,
  waitForPprFallbackShellCacheReady,
  type PprFallbackShellState,
} from "vinext/shims/ppr-fallback-shell";
import { runWithDetachableRequestContext } from "vinext/shims/unified-request-context";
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
 * also discard the fetch state the failed render left behind. A failed
 * warm-up's later work is detached from the request and the final render.
 */
export async function warmPprFallbackShellCaches(
  options: WarmPprFallbackShellCachesOptions,
): Promise<boolean> {
  const route = options.state.routePattern;
  const isExpectedError = (error: unknown): boolean =>
    options.state.abortController.signal.aborted || isPprFallbackShellAbortError(error);
  const renderWarmup = () =>
    options.renderToReadableStream(options.element, {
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
  // The warm-up shares the request's state, fallback shell state and
  // prerender work unit, unless its stream fails and it is discarded.
  let detached = false;
  const workUnit = workUnitAsyncStorage.getStore();
  const renderInWorkUnit =
    workUnit?.type === "prerender"
      ? () =>
          workUnitAsyncStorage.run(
            {
              ...workUnit,
              signalPrerenderBailout(expression, onBailout) {
                if (!detached) workUnit.signalPrerenderBailout?.(expression, onBailout);
              },
              signalPrerenderError(error) {
                if (!detached) workUnit.signalPrerenderError?.(error);
              },
              trackPrerenderCacheRead(settled) {
                if (!detached) workUnit.trackPrerenderCacheRead?.(settled);
              },
              trackPrerenderCacheLookup(settled) {
                if (!detached) workUnit.trackPrerenderCacheLookup?.(settled);
              },
            },
            renderWarmup,
          )
      : renderWarmup;
  let detachFallbackShellState = () => {};
  const warmup = runWithDetachableRequestContext(() => {
    const run = runWithDetachablePprFallbackShellState(options.state, renderInWorkUnit);
    detachFallbackShellState = run.detach;
    return run.result;
  });
  const warmupStream = warmup.result;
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
    if (streamFailed) {
      // Next.js renders its prospective and final renders with separate
      // prerender stores. What the failed warm-up's work still does, such as
      // a late `fetch()` or `"use cache"` call, neither reaches the request
      // nor counts as the final render's work, and neither holds nor fails
      // the prerender. Detached before the state moves on to the final
      // render, so no late call lands in its epoch.
      detached = true;
      detachFallbackShellState();
      warmup.detach();
    }
    preparePprFallbackShellFinalRender(options.state);
  }
  return streamFailed;
}

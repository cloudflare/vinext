import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import React from "react";
import { renderToReadableStream } from "react-dom/server.edge";
import {
  APP_ARTIFACT_COMPATIBILITY_KEY,
  APP_ROOT_LAYOUT_KEY,
  APP_SKIPPED_LAYOUT_IDS_KEY,
  isAppElementsRecord,
  type AppOutgoingElements,
} from "../packages/vinext/src/server/app-elements.js";
import {
  APP_ELEMENTS_SCHEMA_VERSION,
  ARTIFACT_COMPATIBILITY_SCHEMA_VERSION,
  createArtifactCompatibilityGraphVersion,
  RSC_PAYLOAD_SCHEMA_VERSION,
} from "../packages/vinext/src/server/artifact-compatibility.js";
import {
  createRuntimePayloadMetadata,
  renderAppPageLifecycle,
} from "../packages/vinext/src/server/app-page-render.js";
import { trackStagedPrerenderCacheTask } from "../packages/vinext/src/shims/internal/staged-prerender-cache-tasks.js";
import { workUnitAsyncStorage } from "../packages/vinext/src/shims/internal/work-unit-async-storage.js";
import { RenderStage } from "../packages/vinext/src/shims/internal/staged-rendering.js";
import { runInWorkStoreScope } from "../packages/vinext/src/shims/internal/work-store-scope.js";
import {
  APP_RUNTIME_PREFETCH_KEY,
  APP_SHELL_BYTE_LENGTH_KEY,
  APP_STATIC_STAGE_BYTE_LENGTH_KEY,
} from "../packages/vinext/src/server/app-elements-wire.js";
import { generateETag } from "../packages/vinext/src/server/http-conditional.js";
import { PRERENDER_BINDINGS_UNAVAILABLE_KEY } from "../packages/vinext/src/server/prerender-bindings-unavailable.js";
import {
  createAppPageLayoutGate,
  registerAppPageLayoutGate,
} from "../packages/vinext/src/server/app-page-layout-gate.js";
import { consumeAppPageRenderObservationState } from "../packages/vinext/src/server/app-page-render-observation.js";
import { createClientPageSsrSearchParamsSource } from "../packages/vinext/src/server/app-page-search-params-observation.js";
import { ClientPageRoot } from "../packages/vinext/src/shims/client-page-root.js";
import {
  setNavigationContext,
  useSearchParams,
  type NavigationContext,
} from "../packages/vinext/src/shims/navigation.js";
import { startCandidateSearchParamsGate } from "../packages/vinext/src/server/app-ssr-search-params-gate.js";
import { finalizeWorkerCacheabilityResponse } from "../packages/vinext/src/server/cacheability-request.js";
import { BailoutToCSRError } from "../packages/vinext/src/shims/navigation-errors.js";
import {
  consumeDynamicUsage,
  headersContextFromRequest,
  markDynamicUsage,
  markRenderRequestApiUsage,
  peekDynamicUsage,
  runWithHeadersContext,
  runWithConnectionProbe,
} from "../packages/vinext/src/shims/headers.js";
import {
  CACHEABILITY_REQUEST_STATE,
  type RouteCacheabilityState,
} from "../packages/vinext/src/shims/cacheability-classification.js";
import { runWithNavigationContext } from "../packages/vinext/src/shims/navigation-state.js";
import {
  runWithExecutionContext,
  type ExecutionContextLike,
  type PrerenderSpecialErrorMarker,
} from "../packages/vinext/src/shims/request-context.js";
import {
  NEXT_CACHE_TAGS_HEADER,
  NEXT_ROUTER_STALE_TIME_HEADER,
  VINEXT_DYNAMIC_STALE_TIME_HEADER,
  VINEXT_PRERENDER_CACHE_LIFE_HEADER,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_RSC_COMPLETION_METADATA_HEADER,
  VINEXT_RSC_REDIRECT_HEADER,
  VINEXT_STALE_TIME_PENDING_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { extractRscCompletionMetadata } from "../packages/vinext/src/server/rsc-completion-metadata.js";
import { markUnreadSlotFallbackError } from "../packages/vinext/src/server/prerender-render-error.js";
import type { CachedAppPageValue } from "../packages/vinext/src/shims/cache.js";
import type { IsrWritePolicy } from "../packages/vinext/src/server/isr-cache.js";
import type { InitialNavigationCacheMetadata } from "../packages/vinext/src/server/app-ssr-stream.js";
import {
  DefaultCdnCacheAdapter,
  setCdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";
import {
  hasFrameworkLinkHeaders,
  markFrameworkLinkHeaders,
} from "../packages/vinext/src/server/app-response-header-provenance.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import {
  _consumeRequestScopedCacheLife,
  _peekRequestScopedCacheLife,
} from "../packages/vinext/src/shims/cache-request-state.js";
import {
  cacheLife,
  MemoryCacheHandler,
  setCacheHandler,
} from "../packages/vinext/src/shims/cache.js";
import {
  setCurrentFetchRevalidate,
  withFetchCache,
} from "../packages/vinext/src/shims/fetch-cache.js";
import { CloudflareCdnCacheAdapter } from "../packages/cloudflare/src/cache/cdn-adapter.runtime.js";

function captureRecord(value: ReactNode | AppOutgoingElements): Record<string, unknown> {
  if (!isAppElementsRecord(value)) {
    throw new Error("Expected captured element to be a plain record");
  }
  return value;
}

function createStream(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    },
  });
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, reject, resolve };
}

/**
 * An elements record whose route layouts at `layoutIds` hold an RSC response,
 * as buildAppPageElements registers them.
 */
function createGatedElements(layoutIds: readonly string[]) {
  const gate = createAppPageLayoutGate();
  const element: Record<string, ReactNode> = { "page:/posts/post": "page" };
  layoutIds.forEach((layoutId, layoutIndex) => {
    element[layoutId] = "layout";
    gate.hold(layoutId, layoutIndex);
  });
  registerAppPageLayoutGate(element, gate);
  return { element, gate };
}

function createCommonOptions() {
  const waitUntilPromises: Promise<void>[] = [];
  const renderToReadableStream = vi.fn(() => createStream(["flight-data"]));
  const createRscOnErrorHandler = vi.fn(
    (
      _pathname: string,
      _routePath: string,
      _overrides?: {
        renderSource?: string;
        revalidateReason?: string;
        routeType?: string;
      },
    ): ((error: unknown) => unknown) =>
      () =>
        null,
  );
  const loadSsrHandler = vi.fn(async () => ({
    async handleSsr(
      _rscStream: ReadableStream<Uint8Array>,
      _navContext: unknown,
      _fontData: unknown,
      options?: {
        formState?: unknown;
        scriptNonce?: string;
        sideStream?: ReadableStream<Uint8Array>;
        capturedRscDataRef?: { value: Promise<ArrayBuffer> | null };
      },
    ) {
      // Fill capturedRscDataRef so the ISR cache write path can verify paired
      // HTML + RSC writes. The embed transform accumulates raw bytes; simulate
      // that by providing a resolved promise with test fixture data.
      if (options?.capturedRscDataRef) {
        options.capturedRscDataRef.value = Promise.resolve(
          new TextEncoder().encode("flight-data").buffer,
        );
        // Consume the sideStream so the stream is not left hanging
        if (options.sideStream) {
          void options.sideStream.getReader().cancel();
        }
      }
      return createStream(["<html>page</html>"]);
    },
  }));
  const renderErrorBoundaryResponse = vi.fn(async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return new Response(`boundary:${message}`, { status: 200 });
  });
  const renderPageSpecialError = vi.fn(
    async (specialError) =>
      new Response(`page:${specialError.statusCode}`, {
        status: specialError.statusCode,
      }),
  );
  const isrSet = vi.fn(
    async (_key: string, _data: CachedAppPageValue, _policy: IsrWritePolicy) => {},
  );

  return {
    isrSet,
    createRscOnErrorHandler,
    loadSsrHandler,
    renderErrorBoundaryResponse,
    renderPageSpecialError,
    renderToReadableStream,
    waitUntilPromises,
    options: {
      cleanPathname: "/posts/post",
      clearRequestContext() {},
      consumeDynamicUsage: vi.fn(() => false),
      createRscOnErrorHandler,
      element: React.createElement("div", null, "page"),
      getDraftModeCookieHeader() {
        return null;
      },
      getFontLinks() {
        return [];
      },
      getFontPreloads() {
        return [];
      },
      getFontStyles() {
        return [];
      },
      getNavigationContext() {
        return {
          pathname: "/posts/post",
          searchParams: new URLSearchParams(),
          params: { slug: "post" },
        };
      },
      getPageTags() {
        return ["_N_T_/posts/post"];
      },
      getRequestCacheLife() {
        return null;
      },
      handlerStart: 10,
      isDynamicError: false,
      isDraftMode: false,
      isForceDynamic: false,
      isForceStatic: false,
      isStaticEligible: true,
      isProgressiveActionRender: false,
      isProduction: false,
      isRscRequest: false,
      isrHtmlKey(pathname: string) {
        return `html:${pathname}`;
      },
      isrRscKey(pathname: string) {
        return `rsc:${pathname}`;
      },
      isrSet,
      loadSsrHandler,
      middlewareContext: {
        headers: null,
        status: null,
      },
      navigationParams: { slug: "post" },
      params: { slug: "post" },
      revalidateSeconds: null,
      renderErrorBoundaryResponse,
      renderPageSpecialError,
      renderToReadableStream,
      routePattern: "/posts/[slug]",
      waitUntil(promise: Promise<void>) {
        waitUntilPromises.push(promise);
      },
    },
  };
}

describe("clearRequestContext timing — issue #660", () => {
  // Regression test: clearRequestContext() must not be called before the HTML
  // stream is fully consumed. Calling it synchronously after receiving the
  // stream handle races the lazy RSC/SSR pipeline on warm module-cache loads,
  // causing headers()/cookies() to see a null context mid-stream.
  it("does not call clearRequestContext before the HTML stream body is consumed", async () => {
    const common = createCommonOptions();
    const contextCleared: string[] = [];

    // Record when the context is cleared relative to stream reads.
    const clearRequestContext = vi.fn(() => {
      contextCleared.push("cleared");
    });

    // The SSR handler produces a stream that records when each chunk is read.
    const loadSsrHandler = vi.fn(async () => ({
      async handleSsr() {
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("<html>page</html>"));
            controller.close();
          },
        });
      },
    }));

    const response = await renderAppPageLifecycle({
      ...common.options,
      clearRequestContext,
      loadSsrHandler,
    });

    // Context must NOT be cleared yet — stream hasn't been consumed.
    expect(contextCleared).toHaveLength(0);

    // Consume the stream (simulates the HTTP response being sent to the client).
    await response.text();

    // Context must be cleared after the stream is fully consumed.
    expect(contextCleared).toHaveLength(1);
  });

  // Next.js stores an ISR page before it sends it, so its render reads the
  // whole body first: the context is cleared once that body is consumed, before
  // the response returns, and never while the render still streams.
  it("clears the request context of an ISR-cacheable HTML render once its body is consumed", async () => {
    const common = createCommonOptions();
    const contextCleared: string[] = [];

    const clearRequestContext = vi.fn(() => {
      contextCleared.push("cleared");
    });

    const loadSsrHandler = vi.fn(async () => ({
      async handleSsr() {
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("<html>cached</html>"));
            controller.close();
          },
        });
      },
    }));

    const response = await renderAppPageLifecycle({
      ...common.options,
      clearRequestContext,
      isProduction: true,
      loadSsrHandler,
      revalidateSeconds: 30,
    });

    // The stored MISS was buffered, so its stream has been consumed once.
    expect(contextCleared).toHaveLength(1);
    await expect(response.text()).resolves.toBe("<html>cached</html>");
    expect(contextCleared).toHaveLength(1);
  });
});

describe("SSR shell error recovery", () => {
  it("returns an uncached 500 response for a recovered dynamic shell error", async () => {
    setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
    const common = createCommonOptions();
    try {
      const response = await renderAppPageLifecycle({
        ...common.options,
        isProduction: true,
        middlewareContext: {
          headers: new Headers({
            "Cache-Control": "public, max-age=3600",
            "CDN-Cache-Control": "public, max-age=3600",
            "Cloudflare-CDN-Cache-Control": "public, max-age=3600",
            "Cache-Tag": "shell-error",
          }),
          status: null,
        },
        revalidateSeconds: 30,
        loadSsrHandler: async () => ({
          async handleSsr() {
            return {
              htmlStream: createStream(['<html id="__next_error__"></html>']),
              metadataReady: Promise.resolve(),
              capturedRscData: null,
              shellErrorRecovered: true,
            };
          },
        }),
      });

      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("cdn-cache-control")).toBeNull();
      expect(response.headers.get("cloudflare-cdn-cache-control")).toBeNull();
      expect(response.headers.get("cache-tag")).toBeNull();
      await expect(response.text()).resolves.toContain("__next_error__");
      expect(common.isrSet).not.toHaveBeenCalled();
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    }
  });
});

describe("form state rendering", () => {
  it("passes action form state to SSR and disables HTML cache writes", async () => {
    const common = createCommonOptions();
    const formState = ["action-result", "key-path", "reference-id", 1] as never;
    const loadSsrHandler = vi.fn(async () => ({
      async handleSsr(
        _rscStream: ReadableStream<Uint8Array>,
        _navContext: unknown,
        _fontData: unknown,
        options?: { formState?: unknown },
      ) {
        expect(options?.formState).toBe(formState);
        return createStream(["<html>action state</html>"]);
      },
    }));

    const response = await renderAppPageLifecycle({
      ...common.options,
      formState,
      isProgressiveActionRender: true,
      isProduction: true,
      loadSsrHandler,
      revalidateSeconds: 60,
    });

    expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
    expect(common.isrSet).not.toHaveBeenCalled();
    await expect(response.text()).resolves.toBe("<html>action state</html>");
    expect(common.createRscOnErrorHandler).toHaveBeenCalledWith("/posts/post", "/posts/[slug]", {
      renderSource: "react-server-components-payload",
      routeType: "action",
    });
  });
});

describe("app page render lifecycle", () => {
  it("marks a prerender HTML response whose render reports an error", async () => {
    const renderHtml = (isPrerender: boolean, revalidateSeconds: number | null = null) =>
      renderAppPageLifecycle({
        ...createCommonOptions().options,
        isPrerender,
        isProduction: true,
        revalidateSeconds,
        renderToReadableStream(_element, options) {
          // A Suspense boundary's error, which the page still renders around.
          options?.onError?.(new Error("suspended failure"), undefined, undefined);
          return createStream(["flight-data"]);
        },
      });

    for (const revalidateSeconds of [null, 60]) {
      const response = await renderHtml(true, revalidateSeconds);
      expect(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
      await response.text();
    }

    const runtimeResponse = await renderHtml(false);
    expect(runtimeResponse.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
    await runtimeResponse.text();

    // And when the error boundary recovers the shell's error.
    const recovered = await renderAppPageLifecycle({
      ...createCommonOptions().options,
      isPrerender: true,
      isProduction: true,
      loadSsrHandler: async () => ({
        async handleSsr(
          _rscStream: ReadableStream<Uint8Array>,
          _navContext: unknown,
          _fontData: unknown,
          options?: { onSsrError?: (error: unknown) => unknown },
        ) {
          options?.onSsrError?.(new Error("shell failure"));
          return {
            htmlStream: createStream(['<html id="__next_error__"></html>']),
            metadataReady: Promise.resolve(),
            capturedRscData: null,
            shellErrorRecovered: true,
          };
        },
      }),
    });
    expect(recovered.status).toBe(500);
    expect(recovered.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
    await recovered.text();
  });

  // A slot's not-found, forbidden or unauthorized file is built as its
  // boundary's fallback before the slot calls the signal, which Next.js never
  // does for a slot. What it throws there, such as headers() on a
  // `dynamic = "error"` route, fails the prerender only once the document
  // reads it, as Next.js's HTML render counts the errors it reads.
  it("marks a prerender for a slot fallback's error only when the document reads it", async () => {
    const renderWithSlotFallbackError = (documentReadsFallback: boolean) => {
      const common = createCommonOptions();
      const accessError = Object.assign(new Error('headers() on a `dynamic = "error"` route'), {
        digest: "slot-fallback-access",
      });
      return renderAppPageLifecycle({
        ...common.options,
        isPrerender: true,
        isProduction: true,
        renderToReadableStream(_element, options) {
          // The route wiring notes the fallback's throw as the RSC render
          // builds it, before the render reports it.
          markUnreadSlotFallbackError(accessError);
          options?.onError?.(accessError, undefined, undefined);
          return createStream(["flight-data"]);
        },
        loadSsrHandler: async () => {
          const base = await common.loadSsrHandler();
          return {
            async handleSsr(
              rscStream: ReadableStream<Uint8Array>,
              navContext: unknown,
              fontData: unknown,
              options?: { onSsrError?: (error: unknown) => unknown },
            ) {
              // The document reads the Flight error as a new error with its digest.
              if (documentReadsFallback) {
                options?.onSsrError?.(
                  Object.assign(new Error("redacted"), { digest: accessError.digest }),
                );
              }
              return base.handleSsr(rscStream, navContext, fontData, options as never);
            },
          };
        },
      });
    };

    const unread = await renderWithSlotFallbackError(false);
    expect(unread.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
    await unread.text();

    const read = await renderWithSlotFallbackError(true);
    expect(read.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
    await read.text();
  });

  // Like Next.js's `workStore.invalidDynamicUsageError` (app-render.tsx), a
  // timed-out "use cache" fill that user code caught still fails the
  // prerender, dynamic or not (test/e2e/app-dir/use-cache-hanging).
  it("marks and logs a prerender whose render recorded an invalid dynamic usage error", async () => {
    const timeout = new Error('Route "/static": A `"use cache"` function took too long');
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const isDynamic of [false, true]) {
        let recorded: unknown = timeout;
        const response = await runWithHeadersContext(
          headersContextFromRequest(new Request("https://example.test/static")),
          () =>
            renderAppPageLifecycle({
              ...createCommonOptions().options,
              isPrerender: true,
              isProduction: true,
              consumeInvalidDynamicUsageError() {
                const error = recorded;
                recorded = null;
                return error;
              },
              renderToReadableStream() {
                if (isDynamic) markDynamicUsage();
                return createStream(["flight-data"]);
              },
            }),
        );
        expect(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
        await response.text();
      }
      expect(errorLog).toHaveBeenCalledWith(timeout);

      // A runtime render leaves the error to the dev reporter.
      const runtime = await renderAppPageLifecycle({
        ...createCommonOptions().options,
        isPrerender: false,
        isProduction: true,
        consumeInvalidDynamicUsageError: () => timeout,
      });
      expect(runtime.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
      await runtime.text();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("leaves unmarked a prerender that turned dynamic or a PPR fallback shell's aborted render", async () => {
    const reportError = (usesDynamicApi: boolean) => ({
      renderToReadableStream(
        _element: unknown,
        options?: { onError?: (error: unknown, ...rest: unknown[]) => unknown },
      ) {
        if (usesDynamicApi) markDynamicUsage();
        options?.onError?.(new Error("suspended failure"), undefined, undefined);
        return createStream(["flight-data"]);
      },
    });
    const inRequest = <T>(render: () => Promise<T>) =>
      runWithHeadersContext(
        headersContextFromRequest(new Request("https://example.test/posts/post")),
        render,
      );

    for (const revalidateSeconds of [null, 60]) {
      const dynamic = await inRequest(() =>
        renderAppPageLifecycle({
          ...createCommonOptions().options,
          isPrerender: true,
          isProduction: true,
          revalidateSeconds,
          ...reportError(true),
        }),
      );
      expect(dynamic.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
      await dynamic.text();
    }

    const recovered = await inRequest(() =>
      renderAppPageLifecycle({
        ...createCommonOptions().options,
        isPrerender: true,
        isProduction: true,
        loadSsrHandler: async () => ({
          async handleSsr(
            _rscStream: ReadableStream<Uint8Array>,
            _navContext: unknown,
            _fontData: unknown,
            options?: { onSsrError?: (error: unknown) => unknown },
          ) {
            markDynamicUsage();
            options?.onSsrError?.(new Error("shell failure"));
            return {
              htmlStream: createStream(['<html id="__next_error__"></html>']),
              metadataReady: Promise.resolve(),
              capturedRscData: null,
              shellErrorRecovered: true,
            };
          },
        }),
      }),
    );
    expect(recovered.status).toBe(500);
    expect(recovered.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
    await recovered.text();

    // A fallback shell's render is marked until its abort ends it on purpose.
    for (const [signal, marker] of [
      [new AbortController().signal, "1"],
      [AbortSignal.abort(), null],
    ] as const) {
      const shell = await renderAppPageLifecycle({
        ...createCommonOptions().options,
        isPrerender: true,
        isProduction: true,
        pprFallbackShellSignal: signal,
        ...reportError(false),
      });
      expect(shell.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(marker);
      await shell.text();
    }
  });

  it("marks the error page of a speculative prerender whose shell throws", async () => {
    const renderPage = (usesDynamicApi = false) => {
      const common = createCommonOptions();
      common.renderErrorBoundaryResponse.mockImplementation(
        async () => new Response("error page", { status: 500 }),
      );
      return renderAppPageLifecycle({
        ...common.options,
        isPrerender: true,
        isProduction: true,
        isSpeculativePrerender: true,
        loadSsrHandler: async () => ({
          async handleSsr(
            _rscStream: ReadableStream<Uint8Array>,
            _navContext: unknown,
            _fontData: unknown,
            options?: { onSsrError?: (error: unknown) => unknown },
          ) {
            if (usesDynamicApi) markDynamicUsage();
            const error = new Error("shell failed");
            options?.onSsrError?.(error);
            throw error;
          },
        }),
      });
    };

    const response = await renderPage();
    expect(response.status).toBe(500);
    expect(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");

    // Not once the render turned dynamic.
    await runWithHeadersContext(
      headersContextFromRequest(new Request("https://example.test/posts/post")),
      async () => {
        const dynamic = await renderPage(true);
        expect(dynamic.status).toBe(500);
        expect(dynamic.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
      },
    );
  });

  it("keeps a prerender's error when a redirect replaces the page's shell", async () => {
    const common = createCommonOptions();
    const response = await renderAppPageLifecycle({
      ...common.options,
      isPrerender: true,
      isProduction: true,
      renderPageSpecialError: async (specialError) =>
        new Response(null, { status: specialError.statusCode }),
      renderToReadableStream(_element, options) {
        options?.onError?.(new Error("render failed"), undefined, undefined);
        return createStream(["flight-data"]);
      },
      loadSsrHandler: async () => ({
        async handleSsr(
          _rscStream: ReadableStream<Uint8Array>,
          _navContext: unknown,
          _fontData: unknown,
          ssrOptions?: {
            sideStream?: ReadableStream<Uint8Array>;
            capturedRscDataRef?: { value: Promise<ArrayBuffer> | null };
          },
        ) {
          // Captured as the SSR entry does, so an ISR render prerenders the redirect.
          if (ssrOptions?.capturedRscDataRef && ssrOptions.sideStream) {
            ssrOptions.capturedRscDataRef.value = new Response(ssrOptions.sideStream).arrayBuffer();
          }
          throw Object.assign(new Error("NEXT_REDIRECT"), {
            digest: "NEXT_REDIRECT;replace;/login;307;",
          });
        },
      }),
    });
    expect(response.status).toBe(307);
    expect(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
  });

  it("leaves to the RSC render an error SSR relays from it", async () => {
    // As in Next.js, which recovers the server error behind the digest of the
    // error the Flight client rebuilds.
    const renderPage = (rscError: Error) => {
      const common = createCommonOptions();
      common.createRscOnErrorHandler.mockImplementation(() => () => "rsc-digest");
      return renderAppPageLifecycle({
        ...common.options,
        isPrerender: true,
        isProduction: true,
        renderToReadableStream(_element, options) {
          options?.onError?.(rscError, undefined, undefined);
          return createStream(["flight-data"]);
        },
        loadSsrHandler: async () => ({
          async handleSsr(
            _rscStream: ReadableStream<Uint8Array>,
            _navContext: unknown,
            _fontData: unknown,
            options?: { onSsrError?: (error: unknown) => unknown },
          ) {
            options?.onSsrError?.(
              Object.assign(new Error("An error occurred in the Server Components render."), {
                digest: "rsc-digest",
              }),
            );
            return createStream(["<html>page</html>"]);
          },
        }),
      });
    };

    const bindingError = new Error("Cloudflare bindings are unavailable");
    Object.defineProperty(bindingError, Symbol.for(PRERENDER_BINDINGS_UNAVAILABLE_KEY), {
      value: true,
    });
    const binding = await renderPage(bindingError);
    expect(binding.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
    await binding.text();

    const failed = await renderPage(new Error("render failed"));
    expect(failed.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
    await failed.text();
  });

  it("marks a prerender RSC response whose render reports an error late", async () => {
    const renderRsc = (isPrerender: boolean) =>
      renderAppPageLifecycle({
        ...createCommonOptions().options,
        isPrerender,
        isRscRequest: true,
        renderToReadableStream(_element, options) {
          let sent = false;
          return new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent) {
                // A Suspense boundary's error, after the response started.
                options?.onError?.(new Error("late failure"), undefined, undefined);
                controller.close();
                return;
              }
              controller.enqueue(new TextEncoder().encode("flight-data"));
              sent = true;
            },
          });
        },
      });

    const response = await renderRsc(true);
    expect(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
    await expect(response.text()).resolves.toContain("flight-data");

    const runtimeResponse = await renderRsc(false);
    expect(runtimeResponse.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
    await runtimeResponse.text();
  });

  it("answers an RSC request with the special response of a layout that threw in the render", async () => {
    const common = createCommonOptions();
    const { element, gate } = createGatedElements(["layout:/", "layout:/posts"]);
    const notFoundError = { digest: "NEXT_HTTP_ERROR_FALLBACK;404" };
    let cancelled = false;

    const response = await renderAppPageLifecycle({
      ...common.options,
      element,
      isRscRequest: true,
      renderToReadableStream() {
        gate.settle("layout:/");
        queueMicrotask(() => gate.settle("layout:/posts", { error: notFoundError }));
        return new ReadableStream({
          cancel() {
            cancelled = true;
          },
        });
      },
    });

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("page:404");
    // The layout's boundary is above it, so the fallback knows which layout threw.
    expect(common.renderPageSpecialError).toHaveBeenCalledWith({
      kind: "http-access-fallback",
      layoutIndex: 1,
      statusCode: 404,
    });
    expect(cancelled).toBe(true);
  });

  it("sends a staged navigation's static stage byte length with its payload, like Next.js", async () => {
    // Next.js: generateStagedDynamicFlightRenderResultNode
    // (app-render.tsx:953-1131) sends `l` and `a` (app-render.tsx:751-755).
    const renderStaged = async (stagesNavigation: boolean, isRscRequest = true) => {
      const common = createCommonOptions();
      const { element, gate } = createGatedElements(["layout:/"]);
      let sent: Record<string, unknown> | null = null;
      const response = await renderAppPageLifecycle({
        ...common.options,
        element,
        isRscRequest,
        stagesNavigation,
        renderToReadableStream(outgoing) {
          sent = outgoing as Record<string, unknown>;
          gate.settle("layout:/");
          return createStream(["flight-data"]);
        },
      });
      const body = await response.text();
      if (isRscRequest) expect(body).toContain("flight-data");
      return sent as Record<string, unknown> | null;
    };

    const staged = await renderStaged(true);
    // The whole payload was written in the shell's static stage.
    await expect(staged?.[APP_STATIC_STAGE_BYTE_LENGTH_KEY]).resolves.toBe(11);
    await expect(staged?.[APP_SHELL_BYTE_LENGTH_KEY]).resolves.toBe(11);

    // A dynamic document's initial payload carries them too
    // (app-render.tsx:2215-2216).
    const document = await renderStaged(true, false);
    await expect(document?.[APP_STATIC_STAGE_BYTE_LENGTH_KEY]).resolves.toBe(11);

    const unstaged = await renderStaged(false);
    expect(unstaged).not.toBeNull();
    expect(unstaged && Object.hasOwn(unstaged, APP_STATIC_STAGE_BYTE_LENGTH_KEY)).toBe(false);
  });

  it("counts only what a staged navigation wrote in its static stages, like Next.js", async () => {
    // Next.js's countShellAndStaticStageBytes (app-render.tsx:1101-1106): the
    // shell is what ShellStatic wrote, the static stage what Static closed on.
    // Sync IO in a static stage ends it, so what follows is dynamic
    // (sync-io.ts, getSyncIOMode app-render.tsx:5472-5479). A stage's bytes
    // flushed a task later still count in it, as Next.js's Node Flight flushes
    // them inside the stage's task (app-render.tsx:1997-2000).
    const renderStaged = async (withSyncIO: boolean) => {
      const common = createCommonOptions();
      const { element, gate } = createGatedElements(["layout:/"]);
      let sent: Record<string, unknown> | null = null;
      let cachedFill = false;
      // Sync IO is tracked inside a work store, as the dispatch runs the render.
      const response = await runInWorkStoreScope(() =>
        renderAppPageLifecycle({
          ...common.options,
          element,
          isRscRequest: true,
          stagesNavigation: true,
          renderToReadableStream(outgoing) {
            sent = outgoing as Record<string, unknown>;
            gate.settle("layout:/");
            const store = workUnitAsyncStorage.getStore();
            const stages = store?.type === "request" ? store.stagedRendering : null;
            if (!stages) throw new Error("not a staged render");
            const encode = (text: string) => new TextEncoder().encode(text);
            // A cache fill slower than a task still lands in its stage.
            void trackStagedPrerenderCacheTask(
              () =>
                new Promise<void>((resolve) => {
                  setTimeout(() => {
                    cachedFill = true;
                    resolve();
                  }, 30);
                }),
            );
            return new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(encode("shell"));
                await stages.waitForStage(RenderStage.Static);
                if (withSyncIO) Date.now();
                // vinext's Flight (its edge build) flushes on setTimeout(0),
                // after the stage's task: the stage waits for it to go quiet.
                await new Promise((resolve) => setTimeout(resolve, 0));
                controller.enqueue(encode(cachedFill ? "static" : "miss"));
                await stages.waitForStage(RenderStage.Dynamic);
                controller.enqueue(encode("dynamic"));
                controller.close();
              },
            });
          },
        }),
      );
      expect(await response.text()).toContain("dynamic");
      return sent as Record<string, unknown> | null;
    };

    const staged = await renderStaged(false);
    await expect(staged?.[APP_SHELL_BYTE_LENGTH_KEY]).resolves.toBe(5);
    await expect(staged?.[APP_STATIC_STAGE_BYTE_LENGTH_KEY]).resolves.toBe(11);

    const interrupted = await renderStaged(true);
    await expect(interrupted?.[APP_SHELL_BYTE_LENGTH_KEY]).resolves.toBe(5);
    await expect(interrupted?.[APP_STATIC_STAGE_BYTE_LENGTH_KEY]).resolves.toBe(5);
  });

  it("embeds a Partial Prefetching route's runtime prefetch in its staged navigation, like Next.js", async () => {
    // Next.js's `p` (app-render.tsx:1010-1071, 1139-1191): a lazily sent
    // stream, `~` or `#` then the runtime prefetch's Flight bytes, closed
    // empty when that render fails.
    const renderEmbedding = async (runtimePrefetch: () => Promise<Response | null>) => {
      const common = createCommonOptions();
      const { element, gate } = createGatedElements(["layout:/"]);
      let sent: Record<string, unknown> | null = null;
      const response = await renderAppPageLifecycle({
        ...common.options,
        element,
        isRscRequest: true,
        stagesNavigation: true,
        partialPrefetching: true,
        renderEmbeddedRuntimePrefetch: runtimePrefetch,
        renderToReadableStream(outgoing) {
          sent = outgoing as Record<string, unknown>;
          gate.settle("layout:/");
          return createStream(["flight-data"]);
        },
      });
      await response.text();
      const stream = (sent as Record<string, unknown> | null)?.[APP_RUNTIME_PREFETCH_KEY];
      expect(stream).toBeInstanceOf(ReadableStream);
      return new Uint8Array(await new Response(stream as ReadableStream<Uint8Array>).arrayBuffer());
    };

    const complete = await renderEmbedding(
      async () => new Response("runtime", { headers: { "X-Vinext-Static-Shell": "complete" } }),
    );
    expect(complete[0]).toBe(0x23);
    expect(new TextDecoder().decode(complete.slice(1))).toBe("runtime");

    const partial = await renderEmbedding(
      async () => new Response("runtime", { headers: { "X-Vinext-Static-Shell": "partial" } }),
    );
    expect(partial[0]).toBe(0x7e);

    const failed = await renderEmbedding(async () => {
      throw new Error("runtime prefetch failed");
    });
    expect(failed.byteLength).toBe(0);
    const unavailable = await renderEmbedding(async () => null);
    expect(unavailable.byteLength).toBe(0);
  });

  it("starts the embedded runtime prefetch once the navigation's cache fills settled, like Next.js", async () => {
    // Next.js's startRuntimePrefetchRender awaits cacheSignal.cacheReady()
    // (app-render.tsx:1045-1054), so the runtime prefetch reads filled caches.
    const common = createCommonOptions();
    const { element, gate } = createGatedElements(["layout:/"]);
    let filled = false;
    let filledAtPrefetch: boolean | null = null;
    const response = await renderAppPageLifecycle({
      ...common.options,
      element,
      isRscRequest: true,
      stagesNavigation: true,
      partialPrefetching: true,
      renderEmbeddedRuntimePrefetch: async () => {
        filledAtPrefetch = filled;
        return new Response("runtime", { headers: { "X-Vinext-Static-Shell": "complete" } });
      },
      renderToReadableStream() {
        // A "use cache" fill that outlasts the render's stages.
        void trackStagedPrerenderCacheTask(
          () =>
            new Promise<void>((resolve) => {
              setTimeout(() => {
                filled = true;
                resolve();
              }, 50);
            }),
        );
        gate.settle("layout:/");
        return createStream(["flight-data"]);
      },
    });
    await response.text();
    await vi.waitFor(() => expect(filledAtPrefetch).not.toBeNull());
    expect(filledAtPrefetch).toBe(true);
  });

  it("streams an RSC request once its held layouts rendered", async () => {
    const common = createCommonOptions();
    const { element, gate } = createGatedElements(["layout:/"]);
    let settled = false;

    const response = await renderAppPageLifecycle({
      ...common.options,
      element,
      isRscRequest: true,
      renderToReadableStream() {
        return new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("flight-data"));
            setTimeout(() => {
              settled = true;
              gate.settle("layout:/");
              controller.close();
            }, 10);
          },
        });
      },
    });

    expect(settled).toBe(true);
    await expect(response.text()).resolves.toBe("flight-data");
    expect(common.renderPageSpecialError).not.toHaveBeenCalled();
  });

  it("waits for a layout's signal past the page's errors", async () => {
    const common = createCommonOptions();
    const { element, gate } = createGatedElements(["layout:/", "layout:/posts"]);

    // The page renders, and fails, before its layouts.
    const response = await renderAppPageLifecycle({
      ...common.options,
      element,
      isRscRequest: true,
      renderToReadableStream(_element, opts) {
        opts.onError({ digest: "NEXT_REDIRECT;replace;/elsewhere;307;" }, null, null);
        opts.onError(new Error("page failed"), null, null);
        gate.settle("layout:/");
        setTimeout(
          () => gate.settle("layout:/posts", { error: { digest: "NEXT_HTTP_ERROR_FALLBACK;404" } }),
          10,
        );
        return new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("flight-with-digest"));
          },
        });
      },
    });

    expect(response.status).toBe(404);
    expect(common.renderPageSpecialError).toHaveBeenCalledWith({
      kind: "http-access-fallback",
      layoutIndex: 1,
      statusCode: 404,
    });
  });

  it("streams once the render ends before a held layout renders", async () => {
    const common = createCommonOptions();

    for (const end of ["close", "error"] as const) {
      const { element } = createGatedElements(["layout:/"]);
      const response = await renderAppPageLifecycle({
        ...common.options,
        element,
        isRscRequest: true,
        renderToReadableStream() {
          return new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("flight-error"));
              setTimeout(() => {
                if (end === "close") controller.close();
                else controller.error(new Error("render failed"));
              }, 10);
            },
          });
        },
      });

      expect(response.status).toBe(200);
      if (end === "close") await expect(response.text()).resolves.toBe("flight-error");
      else await expect(response.text()).rejects.toThrow("render failed");
    }
    expect(common.renderPageSpecialError).not.toHaveBeenCalled();
  });

  it("doesn't wait for a held layout the payload doesn't render", async () => {
    const common = createCommonOptions();
    const { element, gate } = createGatedElements(["layout:/"]);
    gate.hold("layout:/skipped", 1);

    const response = await renderAppPageLifecycle({
      ...common.options,
      element,
      isRscRequest: true,
      renderToReadableStream() {
        gate.settle("layout:/");
        return createStream(["flight-data"]);
      },
    });

    await expect(response.text()).resolves.toBe("flight-data");
  });

  it("streams an RSC page's notFound() as part of the Flight payload", async () => {
    const common = createCommonOptions();
    const notFoundError = Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_NOT_FOUND" });

    const response = await renderAppPageLifecycle({
      ...common.options,
      isRscRequest: true,
      renderToReadableStream(_element, opts) {
        opts.onError(notFoundError, null, null);
        return createStream(["flight-with-digest"]);
      },
    });

    // As in Next.js, the client router renders the not-found boundary from the digest.
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("flight-with-digest");
    expect(common.renderPageSpecialError).not.toHaveBeenCalled();
  });

  it("stores an RSC render whose page called redirect(), as Next.js does", async () => {
    const common = createCommonOptions();
    const redirectError = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;replace;/target;307;",
    });

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      isRscRequest: true,
      renderToReadableStream(_element, opts) {
        opts.onError(redirectError, null, null);
        return createStream(["flight-with-digest"]);
      },
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(200);
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).toHaveBeenCalledOnce();
  });

  function lazyDynamicRender(
    revalidateSeconds: number | null,
    overrides: Partial<
      Omit<Parameters<typeof renderAppPageLifecycle>[0], "element" | "prepareElement">
    > = {},
    turnsDynamic = true,
  ) {
    const common = createCommonOptions();
    const streamGate = createDeferred();
    let dynamicUsed = false;
    const responsePromise = renderAppPageLifecycle({
      ...common.options,
      ...overrides,
      omitPendingDynamicCacheState: true,
      consumeDynamicUsage() {
        const value = dynamicUsed;
        dynamicUsed = false;
        return value;
      },
      isProduction: true,
      loadSsrHandler: async () => ({
        async handleSsr() {
          return new ReadableStream<Uint8Array>({
            async pull(controller) {
              await streamGate.promise;
              dynamicUsed = turnsDynamic;
              controller.enqueue(new TextEncoder().encode("<html>dynamic</html>"));
              controller.close();
            },
          });
        },
      }),
      revalidateSeconds,
    });
    return { common, responsePromise, streamGate };
  }

  // A speculative write, for a page with no revalidate, streams: Next.js
  // classifies the route at build and streams a dynamic one.
  it("streams lazy HTML while pending dynamic usage determines a speculative cache write", async () => {
    const { common, responsePromise, streamGate } = lazyDynamicRender(null);

    const timeout = Symbol("timeout");
    const response = await Promise.race([
      responsePromise,
      new Promise<typeof timeout>((resolve) => setTimeout(() => resolve(timeout), 50)),
    ]);
    expect(response).not.toBe(timeout);
    expect(response).toBeInstanceOf(Response);
    if (!(response instanceof Response)) {
      throw new Error("Expected renderAppPageLifecycle to return a Response before stream pull");
    }

    expect(response.headers.get("x-vinext-cache")).toBeNull();
    streamGate.resolve();
    await expect(response.text()).resolves.toBe("<html>dynamic</html>");
    await Promise.all(common.waitUntilPromises.splice(0));
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  // Next.js buffers a MISS only for a route its prerender manifest lists
  // (build/templates/app-page-runtime.ts, `isSSG`, `ssgCacheKey`), so the
  // build's classification, once loaded, decides it over the route policy.
  describe("build-time static generation", () => {
    async function settlesBeforeTheBody(response: Promise<Response>): Promise<boolean> {
      const timeout = Symbol("timeout");
      const settled = await Promise.race([
        response,
        new Promise<typeof timeout>((resolve) => setTimeout(() => resolve(timeout), 50)),
      ]);
      return settled !== timeout;
    }

    it("buffers the MISS of an ISR route the prerender manifest lists, and stores it", async () => {
      const { common, responsePromise, streamGate } = lazyDynamicRender(
        60,
        { staticGeneration: "static" },
        false,
      );

      expect(await settlesBeforeTheBody(responsePromise)).toBe(false);
      streamGate.resolve();
      const response = await responsePromise;
      await Promise.all(common.waitUntilPromises.splice(0));

      expect(common.isrSet).toHaveBeenCalled();
      const html = await response.text();
      expect(html).toBe("<html>dynamic</html>");
      expect(response.headers.get("ETag")).toBe(generateETag(html));
      expect(response.headers.get("cache-control")).toBe("s-maxage=60, stale-while-revalidate");
      expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    });

    // A route whose prerender turned dynamic inside a Suspense boundary is
    // left out of the manifest, so Next.js streams it, its revalidate aside.
    it("streams the MISS of an ISR route the prerender manifest leaves out, which turns dynamic", async () => {
      const { common, responsePromise, streamGate } = lazyDynamicRender(60, {
        staticGeneration: "dynamic",
      });

      expect(await settlesBeforeTheBody(responsePromise)).toBe(true);
      const response = await responsePromise;
      expect(response.headers.has("ETag")).toBe(false);
      streamGate.resolve();
      await expect(response.text()).resolves.toBe("<html>dynamic</html>");
      await Promise.all(common.waitUntilPromises.splice(0));
      expect(common.isrSet).not.toHaveBeenCalled();
    });

    // A static route without a revalidate is listed too, so its MISS waits
    // where the route policy alone would only write it speculatively.
    it("buffers the MISS of a listed route without a revalidate", async () => {
      const { common, responsePromise, streamGate } = lazyDynamicRender(
        null,
        { staticGeneration: "static" },
        false,
      );

      expect(await settlesBeforeTheBody(responsePromise)).toBe(false);
      streamGate.resolve();
      const response = await responsePromise;
      await Promise.all(common.waitUntilPromises.splice(0));
      await expect(response.text()).resolves.toBe("<html>dynamic</html>");
    });

    function lazyRscRender(staticGeneration: "static" | "dynamic", isDynamicRscRequest = false) {
      const common = createCommonOptions();
      const streamGate = createDeferred();
      const responsePromise = renderAppPageLifecycle({
        ...common.options,
        isProduction: true,
        isRscRequest: true,
        isDynamicRscRequest,
        revalidateSeconds: 60,
        staticGeneration,
        renderToReadableStream() {
          return new ReadableStream<Uint8Array>({
            async pull(controller) {
              await streamGate.promise;
              controller.enqueue(new TextEncoder().encode("flight-data"));
              controller.close();
            },
          });
        },
      });
      return { common, responsePromise, streamGate };
    }

    it("buffers the RSC MISS of a listed route and streams an unlisted one", async () => {
      const listed = lazyRscRender("static");
      expect(await settlesBeforeTheBody(listed.responsePromise)).toBe(false);
      listed.streamGate.resolve();
      await expect((await listed.responsePromise).text()).resolves.toContain("flight-data");
      await Promise.all(listed.common.waitUntilPromises.splice(0));

      const unlisted = lazyRscRender("dynamic");
      expect(await settlesBeforeTheBody(unlisted.responsePromise)).toBe(true);
      unlisted.streamGate.resolve();
      await expect((await unlisted.responsePromise).text()).resolves.toContain("flight-data");
      await Promise.all(unlisted.common.waitUntilPromises.splice(0));
    });

    // Under PPR, an RSC request for a path the build didn't prerender whole is
    // Next.js's `isDynamicRSCRequest`: it has no cache key and streams, though
    // its route is listed (a Cache Components route with a shell).
    it("streams a dynamic RSC request of a listed route, unstored", async () => {
      const dynamicRsc = lazyRscRender("static", true);
      expect(await settlesBeforeTheBody(dynamicRsc.responsePromise)).toBe(true);
      const response = await dynamicRsc.responsePromise;
      expect(response.headers.has("ETag")).toBe(false);
      dynamicRsc.streamGate.resolve();
      await expect(response.text()).resolves.toContain("flight-data");
      await Promise.all(dynamicRsc.common.waitUntilPromises.splice(0));
      expect(dynamicRsc.common.isrSet).not.toHaveBeenCalled();
    });

    // Ported from Next.js 16.4.6:
    // test/e2e/app-dir/on-demand-prerender-error-boundary/on-demand-prerender-error-boundary.test.ts
    // ("handles $api with Suspense=$withSuspense during on-demand prerendering")
    // A page the build generated statically fails once its runtime render
    // turns dynamic, with the route's error boundary, and nothing is stored
    // (build/templates/app-page-runtime.ts:1142-1163).
    const STATIC_TO_DYNAMIC = "Page changed from static to dynamic at runtime";

    it("fails the MISS of a listed route that turns dynamic while it streams", async () => {
      const { common, responsePromise, streamGate } = lazyDynamicRender(60, {
        staticGeneration: "static",
      });

      streamGate.resolve();
      const response = await responsePromise;
      await Promise.all(common.waitUntilPromises.splice(0));

      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.has("ETag")).toBe(false);
      await expect(response.text()).resolves.toContain(`boundary:${STATIC_TO_DYNAMIC}`);
      expect(common.isrSet).not.toHaveBeenCalled();
    });

    it("fails the MISS of a listed route that turned dynamic before its shell", async () => {
      const common = createCommonOptions();
      const response = await renderAppPageLifecycle({
        ...common.options,
        consumeDynamicUsage: () => true,
        isProduction: true,
        revalidateSeconds: 60,
        staticGeneration: "static",
      });
      await Promise.all(common.waitUntilPromises.splice(0));

      expect(response.status).toBe(500);
      await expect(response.text()).resolves.toContain(`boundary:${STATIC_TO_DYNAMIC}`);
      expect(common.isrSet).not.toHaveBeenCalled();
    });

    it("answers the RSC MISS of a listed route that turned dynamic with an empty 500", async () => {
      const common = createCommonOptions();
      const response = await renderAppPageLifecycle({
        ...common.options,
        consumeDynamicUsage: () => true,
        isProduction: true,
        isRscRequest: true,
        revalidateSeconds: 60,
        staticGeneration: "static",
      });
      await Promise.all(common.waitUntilPromises.splice(0));

      expect(response.status).toBe(500);
      await expect(response.text()).resolves.toBe("");
      expect(common.isrSet).not.toHaveBeenCalled();
    });

    // Next.js fails on the render's `cacheControl.revalidate === 0`, not on a
    // dynamic API: a `"use cache"` scope whose cacheLife revalidates after 0
    // lowers the render's revalidate to 0 with no dynamic API used
    // (server/use-cache/use-cache-wrapper.ts propagates it to the
    // prerender-legacy store, app-render.tsx collects it).
    it("fails the MISS of a listed route whose render's revalidate reached 0", async () => {
      const { common, responsePromise, streamGate } = lazyDynamicRender(
        60,
        { staticGeneration: "static", getRequestCacheLife: () => ({ revalidate: 0 }) },
        false,
      );

      streamGate.resolve();
      const response = await responsePromise;
      await Promise.all(common.waitUntilPromises.splice(0));

      expect(response.status).toBe(500);
      expect(response.headers.has("ETag")).toBe(false);
      await expect(response.text()).resolves.toContain(`boundary:${STATIC_TO_DYNAMIC}`);
      expect(common.isrSet).not.toHaveBeenCalled();
    });

    it("answers the RSC MISS of a listed route whose render's revalidate reached 0 with a 500", async () => {
      const common = createCommonOptions();
      const response = await renderAppPageLifecycle({
        ...common.options,
        getRequestCacheLife: () => ({ revalidate: 0 }),
        isProduction: true,
        isRscRequest: true,
        revalidateSeconds: 60,
        staticGeneration: "static",
      });
      await Promise.all(common.waitUntilPromises.splice(0));

      expect(response.status).toBe(500);
      expect(common.isrSet).not.toHaveBeenCalled();
    });

    // An unlisted route turned dynamic at build: its render streams as it
    // rendered, unstored.
    it("streams the MISS of an unlisted route whose render's revalidate reached 0", async () => {
      const { common, responsePromise, streamGate } = lazyDynamicRender(
        60,
        { staticGeneration: "dynamic", getRequestCacheLife: () => ({ revalidate: 0 }) },
        false,
      );

      streamGate.resolve();
      const response = await responsePromise;
      await Promise.all(common.waitUntilPromises.splice(0));

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe("<html>dynamic</html>");
      expect(common.isrSet).not.toHaveBeenCalled();
      expect(common.renderErrorBoundaryResponse).not.toHaveBeenCalled();
    });

    // A PPR route's shell expects its dynamic holes, and an unlisted route
    // turned dynamic at build, so neither fails. Nor does a draft mode request
    // (test/e2e/app-dir/draft-mode, "should read other cookies when draft
    // mode enabled") or a server action's render: Next.js renders them as a
    // request-specific render, not as a prerender.
    it.each([
      ["a PPR route", { isRoutePPREnabled: true, staticGeneration: "static" as const }],
      ["an unlisted route", { staticGeneration: "dynamic" as const }],
      ["a draft mode request", { isDraftMode: true, staticGeneration: "static" as const }],
      // test/e2e/app-dir/actions/app-action-progressive-enhancement.test.ts
      // ("should support headers and cookies without JS (runtime: node)").
      [
        "a progressive server action's render",
        { isProgressiveActionRender: true, staticGeneration: "static" as const },
      ],
    ])("streams %s that turns dynamic", async (_name, overrides) => {
      const { common, responsePromise, streamGate } = lazyDynamicRender(60, overrides);

      streamGate.resolve();
      const response = await responsePromise;
      await Promise.all(common.waitUntilPromises.splice(0));

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe("<html>dynamic</html>");
      expect(common.renderErrorBoundaryResponse).not.toHaveBeenCalled();
    });
  });

  // Without a manifest (dev, or a server built without a prerender step), the
  // route policy stands in for the build's classification: Next.js stores an
  // ISR page before it sends it, so the response waits for the render, and one
  // that turned dynamic is sent as it rendered, unstored.
  it("sends an ISR render that turned dynamic once complete, unstored and uncached", async () => {
    const { common, responsePromise, streamGate } = lazyDynamicRender(60);

    const timeout = Symbol("timeout");
    await expect(
      Promise.race([
        responsePromise,
        new Promise<typeof timeout>((resolve) => setTimeout(() => resolve(timeout), 50)),
      ]),
    ).resolves.toBe(timeout);
    streamGate.resolve();
    const response = await responsePromise;

    expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    expect(response.headers.has("ETag")).toBe(false);
    await expect(response.text()).resolves.toBe("<html>dynamic</html>");
    await Promise.all(common.waitUntilPromises.splice(0));
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  // A Suspense boundary, such as a loading.tsx, caught the page's notFound()
  // before the shell finished, so the shell rendered. Next.js streams that
  // document as a 200 with the digest, in dev as in production.
  it("streams a special error a Suspense boundary caught as the page's 200 document", async () => {
    const common = createCommonOptions();
    const notFoundError = Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_NOT_FOUND" });
    let capturedOnError: ((error: unknown, ...args: unknown[]) => void) | null = null;

    const response = await renderAppPageLifecycle({
      ...common.options,
      isRscRequest: false,
      loadSsrHandler: async () => ({
        async handleSsr() {
          capturedOnError?.(notFoundError, null, null);
          return createStream(["<html>fallback</html>"]);
        },
      }),
      renderToReadableStream(_element, opts) {
        capturedOnError = opts.onError;
        return createStream(["flight-data"]);
      },
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("<html>fallback</html>");
    expect(common.renderPageSpecialError).not.toHaveBeenCalled();
  });

  it("returns RSC responses and schedules an ISR cache write through waitUntil", async () => {
    const common = createCommonOptions();
    const consumeDynamicUsage = vi.fn(() => false);

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage,
      consumeRenderObservationState() {
        return {
          dynamicFetches: ["https://api.example.test/posts?token=secret"],
          requestApis: ["headers"],
        };
      },
      isProduction: true,
      isRscRequest: true,
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/x-component");
    // Next.js 16.4.6 buffers the MISS of a page it generates statically and
    // sends it with the entry's policy (build/templates/app-page-runtime.ts:
    // 2089-2109, `isSSG` with a numeric revalidate). Without a prerender
    // manifest the route policy stands in for `isSSG`.
    expect(response.headers.get("cache-control")).toBe("s-maxage=60, stale-while-revalidate");
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    await expect(response.text()).resolves.toBe("flight-data");

    expect(common.waitUntilPromises).toHaveLength(1);
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).toHaveBeenCalledTimes(1);
    expect(common.isrSet).toHaveBeenCalledWith(
      "rsc:/posts/post",
      expect.objectContaining({ kind: "APP_PAGE" }),
      { cacheControl: { revalidate: 60 }, tags: ["_N_T_/posts/post"] },
    );
    const cachedValue = common.isrSet.mock.calls[0]?.[1];
    expect(cachedValue?.renderObservation).toMatchObject({
      boundaryOutcome: { kind: "success" },
      cacheability: "public",
      completeness: "complete",
      output: {
        kind: "app-rsc",
        mountedSlotsFingerprint: null,
        renderEpoch: null,
        rootBoundaryId: null,
        routeId: "route:/posts/[slug]",
      },
      requestApis: expect.arrayContaining([
        { kind: "headers", status: "observed" },
        { kind: "params", status: "observed" },
      ]),
    });
    expect(JSON.stringify(cachedValue?.renderObservation)).not.toContain("secret");
    expect(consumeDynamicUsage).toHaveBeenCalledTimes(3);
  });

  it.each([
    {
      label: "an adapter that keeps origin page entries",
      createAdapter: () => new DefaultCdnCacheAdapter(),
      // The document first: Next.js writes both parts as one entry
      // (server/response-cache/index.ts, v16.4.6).
      keys: ["html:/posts/post", "rsc:/posts/post"],
    },
    {
      label: "an edge adapter",
      createAdapter: () => new CloudflareCdnCacheAdapter(),
      keys: ["rsc:/posts/post"],
    },
  ])("renders an RSC miss's document to store only for $label", async ({ createAdapter, keys }) => {
    setCdnCacheAdapter(createAdapter());
    const common = createCommonOptions();
    try {
      const response = await renderAppPageLifecycle({
        ...common.options,
        isCacheCandidate: true,
        isProduction: true,
        isRscRequest: true,
        revalidateSeconds: 60,
      });
      await response.text();
      await Promise.all(common.waitUntilPromises);

      expect(common.isrSet.mock.calls.map(([key]) => key)).toEqual(keys);
      expect(common.loadSsrHandler).toHaveBeenCalledTimes(keys.length - 1);
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    }
  });

  it("omits RSC cache state and skips cache writes when stream-time searchParams usage is dynamic", async () => {
    const common = createCommonOptions();
    const streamGate = createDeferred();
    let dynamicUsed = false;
    let completedCacheLife: { stale: number } | null = null;

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage() {
        const value = dynamicUsed;
        dynamicUsed = false;
        return value;
      },
      isProduction: true,
      isRscRequest: true,
      omitPendingDynamicCacheState: true,
      dynamicStaleTimeSeconds: 300,
      peekRequestCacheLife() {
        return completedCacheLife;
      },
      renderToReadableStream() {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (sent) {
              controller.close();
              return;
            }
            sent = true;
            await streamGate.promise;
            completedCacheLife = { stale: 30 };
            dynamicUsed = true;
            controller.enqueue(new TextEncoder().encode("flight-data"));
          },
        });
      },
      revalidateSeconds: 60,
      // The build found the route dynamic, so its MISS streams, as Next.js
      // 16.4.6 streams a page its prerender manifest doesn't list (`isSSG`
      // false, build/templates/app-page-runtime.ts:614-619, 2089-2092); a
      // listed one would wait for its whole render.
      staticGeneration: "dynamic",
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    // The pending marker went out before the render turned dynamic. Completion
    // metadata replaces this provisional bound after the body resolves.
    expect(response.headers.get(VINEXT_STALE_TIME_PENDING_HEADER)).toBe("1");
    expect(response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();
    expect(common.waitUntilPromises).toHaveLength(1);

    streamGate.resolve();
    expect(response.headers.get(VINEXT_RSC_COMPLETION_METADATA_HEADER)).toBe("1");
    const completed = extractRscCompletionMetadata(await response.arrayBuffer());
    expect(new TextDecoder().decode(completed.buffer)).toBe("flight-data");
    expect(completed.metadata).toEqual({
      dynamicStaleTimeSeconds: 300,
      serverStaleTimeSeconds: 30,
    });
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("persists the completed render's client stale time onto the cache entry", async () => {
    // getRequestCacheLife is the consuming read the cache-write path owns, and
    // it runs after the captured RSC stream has drained — so unlike a value read
    // at header time, this one reflects every `use cache` scope the render
    // touched. That is what makes it safe to advertise on replay.
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      getRequestCacheLife() {
        return { revalidate: 1, expire: 60, stale: 30 };
      },
      isProduction: true,
      isRscRequest: true,
      revalidateSeconds: null,
    });

    await expect(response.text()).resolves.toBe("flight-data");
    await Promise.all(common.waitUntilPromises);

    expect(common.isrSet).toHaveBeenCalledWith(
      "rsc:/posts/post",
      expect.objectContaining({ kind: "APP_PAGE" }),
      { cacheControl: { revalidate: 1, expire: 60, stale: 30 }, tags: ["_N_T_/posts/post"] },
    );
  });

  it("persists the declared stale unclamped by the entry's expire", async () => {
    // Next.js parity: `expire` is a serve-side ceiling (expired entries are
    // blocking misses), never a client-reuse clamp — see
    // resolveClientStaleTimeSeconds.
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      getRequestCacheLife() {
        return { revalidate: 10, expire: 45, stale: 300 };
      },
      isProduction: true,
      isRscRequest: true,
      revalidateSeconds: null,
    });

    await expect(response.text()).resolves.toBe("flight-data");
    await Promise.all(common.waitUntilPromises);

    expect(common.isrSet).toHaveBeenCalledWith(
      "rsc:/posts/post",
      expect.objectContaining({ kind: "APP_PAGE" }),
      { cacheControl: { revalidate: 10, expire: 45, stale: 300 }, tags: ["_N_T_/posts/post"] },
    );
  });

  it("does not wait for the full captured RSC payload before returning production RSC responses", async () => {
    const common = createCommonOptions();
    const releaseRsc = createDeferred();

    const responsePromise = renderAppPageLifecycle({
      ...common.options,
      getRequestCacheLife() {
        return { revalidate: 7, expire: 11 };
      },
      isProduction: true,
      isRscRequest: true,
      renderToReadableStream() {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (sent) {
              await releaseRsc.promise;
              controller.close();
              return;
            }
            sent = true;
            controller.enqueue(new TextEncoder().encode("flight"));
          },
        });
      },
      revalidateSeconds: null,
    });

    await expect(
      Promise.race([responsePromise.then(() => "returned"), releaseRsc.promise.then(() => "done")]),
    ).resolves.toBe("returned");

    const response = await responsePromise;
    expect(response.headers.get("cache-control")).toBeNull();
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    expect(common.waitUntilPromises).toHaveLength(1);

    // Cold responses stream before the cacheLife resolves (#961), so no stale
    // header — the pending marker rides instead.
    expect(response.headers.get(NEXT_ROUTER_STALE_TIME_HEADER)).toBeNull();
    expect(response.headers.get(VINEXT_STALE_TIME_PENDING_HEADER)).toBe("1");

    releaseRsc.resolve();
    await expect(response.text()).resolves.toBe("flight");
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).toHaveBeenCalledWith(
      "rsc:/posts/post",
      expect.objectContaining({ kind: "APP_PAGE" }),
      { cacheControl: { revalidate: 7, expire: 11 }, tags: ["_N_T_/posts/post"] },
    );
  });

  it("preserves HTML responses when a post-shell RSC error may be caught by a client boundary", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      renderToReadableStream(_element, { onError }) {
        onError(new Error("boom"), null, null);
        return createStream(["flight-data"]);
      },
    });

    expect(common.renderErrorBoundaryResponse).not.toHaveBeenCalled();
    await expect(response.text()).resolves.toBe("<html>page</html>");
  });

  it("wires SSR errors to the server-rendering instrumentation context", async () => {
    const common = createCommonOptions();
    const ssrError = new Error("client component failed during SSR");
    const reportSsrError = vi.fn(() => "ssr-digest");
    common.createRscOnErrorHandler.mockImplementation((_pathname, _routePath, overrides) =>
      overrides?.renderSource === "server-rendering" ? reportSsrError : () => null,
    );

    const response = await renderAppPageLifecycle({
      ...common.options,
      async loadSsrHandler() {
        return {
          async handleSsr(_rscStream, _navigationContext, _fontData, options) {
            options?.onSsrError?.(ssrError);
            return createStream(["<html>page</html>"]);
          },
        };
      },
    });

    await expect(response.text()).resolves.toBe("<html>page</html>");
    expect(reportSsrError).toHaveBeenCalledWith(ssrError, undefined, undefined);
    expect(common.createRscOnErrorHandler).toHaveBeenCalledWith("/posts/post", "/posts/[slug]", {
      renderSource: "server-rendering",
    });
  });

  it("prefers the captured RSC error over an SSR decoder error when rendering the error boundary", async () => {
    const common = createCommonOptions();
    const rscError = new Error("rsc-original");
    const ssrError = new Error("ssr-decoder");

    const response = await renderAppPageLifecycle({
      ...common.options,
      async loadSsrHandler() {
        return {
          async handleSsr() {
            throw ssrError;
          },
        };
      },
      renderToReadableStream(_element, { onError }) {
        onError(rscError, null, null);
        return createStream(["flight-data"]);
      },
    });

    expect(common.renderErrorBoundaryResponse).toHaveBeenCalledWith(rscError, "rsc");
    await expect(response.text()).resolves.toBe("boundary:rsc-original");
  });

  it("marks uncaptured SSR errors as SSR-origin boundary failures", async () => {
    const common = createCommonOptions();
    const ssrError = new Error("ssr-decoder");

    const response = await renderAppPageLifecycle({
      ...common.options,
      async loadSsrHandler() {
        return {
          async handleSsr() {
            throw ssrError;
          },
        };
      },
    });

    expect(common.renderErrorBoundaryResponse).toHaveBeenCalledWith(ssrError, "ssr");
    await expect(response.text()).resolves.toBe("boundary:ssr-decoder");
  });

  it("sends the never-cache header on early responses of a route that can't be static", async () => {
    const common = createCommonOptions();
    const neverCache = "private, no-cache, no-store, max-age=0, must-revalidate";

    const recovered = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      isStaticEligible: false,
      async loadSsrHandler() {
        return {
          async handleSsr() {
            throw new Error("ssr-decoder");
          },
        };
      },
    });
    expect(recovered.headers.get("cache-control")).toBe(neverCache);
    await expect(recovered.text()).resolves.toBe("boundary:ssr-decoder");

    const { element: gatedElement, gate } = createGatedElements(["layout:/"]);
    const special = await renderAppPageLifecycle({
      ...common.options,
      element: gatedElement,
      isRscRequest: true,
      isProduction: true,
      isStaticEligible: false,
      renderToReadableStream() {
        gate.settle("layout:/", { error: { digest: "NEXT_HTTP_ERROR_FALLBACK;404" } });
        return createStream(["flight-data"]);
      },
    });
    expect(special.status).toBe(404);
    expect(special.headers.get("cache-control")).toBe(neverCache);

    const { element: _element, ...optionsWithoutElement } = common.options;
    const prepared = await renderAppPageLifecycle({
      ...optionsWithoutElement,
      isProduction: true,
      isStaticEligible: false,
      async prepareElement() {
        return { response: Response.redirect("https://example.test/elsewhere", 307) };
      },
    });
    expect(prepared.status).toBe(307);
    expect(prepared.headers.get("location")).toBe("https://example.test/elsewhere");
    expect(prepared.headers.get("cache-control")).toBe(neverCache);

    // The stamped copy keeps renderer Link provenance for the config-header finalizer.
    const linked = await renderAppPageLifecycle({
      ...optionsWithoutElement,
      isProduction: true,
      isStaticEligible: false,
      async prepareElement() {
        const linkHeader = "</framework.css>; rel=preload; as=style";
        const response = new Response("linked", { headers: { link: linkHeader } });
        markFrameworkLinkHeaders(response.headers, linkHeader);
        return { response };
      },
    });
    expect(linked.headers.get("cache-control")).toBe(neverCache);
    expect(hasFrameworkLinkHeaders(linked.headers)).toBe(true);

    // A response that already carries middleware's Cache-Control keeps it, as
    // the normal response builders let middleware's policy win.
    const middlewareCacheControl = "public, max-age=60";
    const withMiddlewarePolicy = await renderAppPageLifecycle({
      ...optionsWithoutElement,
      isProduction: true,
      isStaticEligible: false,
      middlewareContext: {
        headers: new Headers({ "cache-control": middlewareCacheControl }),
        status: null,
      },
      async prepareElement() {
        return {
          response: new Response("not found", {
            status: 404,
            headers: { "cache-control": middlewareCacheControl },
          }),
        };
      },
    });
    expect(withMiddlewarePolicy.headers.get("cache-control")).toBe(middlewareCacheControl);

    // Draft mode, force-dynamic, revalidate = 0 and a dynamic API read are
    // known dynamic too, even where the route itself can be static.
    for (const knownDynamic of [
      { isDraftMode: true },
      { isForceDynamic: true },
      { revalidateSeconds: 0 },
      { peekDynamicUsage: () => true },
    ]) {
      const redirected = await renderAppPageLifecycle({
        ...optionsWithoutElement,
        ...knownDynamic,
        isProduction: true,
        isStaticEligible: true,
        async prepareElement() {
          return { response: Response.redirect("https://example.test/elsewhere", 307) };
        },
      });
      expect(redirected.headers.get("cache-control")).toBe(neverCache);
    }

    // As in the HTML policy, nonce-bearing and progressive action renders stay
    // no-store, with or without another dynamic signal, except where draft
    // mode or the route makes them never-cache.
    for (const [renderKind, expected] of [
      [{ scriptNonce: "abc" }, "no-store, must-revalidate"],
      [{ isProgressiveActionRender: true }, "no-store, must-revalidate"],
      [{ scriptNonce: "abc", revalidateSeconds: null }, "no-store, must-revalidate"],
      [{ scriptNonce: "abc", peekDynamicUsage: () => true }, "no-store, must-revalidate"],
      [{ isProgressiveActionRender: true, revalidateSeconds: 0 }, "no-store, must-revalidate"],
      [{ scriptNonce: "abc", isDraftMode: true }, neverCache],
      [{ scriptNonce: "abc", isRscRequest: true, peekDynamicUsage: () => true }, neverCache],
    ] as const) {
      const redirected = await renderAppPageLifecycle({
        ...optionsWithoutElement,
        ...renderKind,
        isProduction: true,
        isStaticEligible: true,
        async prepareElement() {
          return { response: Response.redirect("https://example.test/elsewhere", 307) };
        },
      });
      expect(redirected.headers.get("cache-control")).toBe(expected);
    }

    // A force-static render stays static after a dynamic API read.
    const forceStaticRedirect = await renderAppPageLifecycle({
      ...optionsWithoutElement,
      isForceStatic: true,
      isProduction: true,
      isStaticEligible: true,
      peekDynamicUsage: () => true,
      async prepareElement() {
        return { response: Response.redirect("https://example.test/elsewhere", 307) };
      },
    });
    expect(forceStaticRedirect.headers.get("cache-control")).toBeNull();

    // Dev keeps its no-store header.
    const devRecovered = await renderAppPageLifecycle({
      ...common.options,
      isProduction: false,
      isStaticEligible: false,
      async loadSsrHandler() {
        return {
          async handleSsr() {
            throw new Error("ssr-decoder");
          },
        };
      },
    });
    expect(devRecovered.headers.get("cache-control")).toBe("no-store, must-revalidate");
  });

  it("bounds client reuse of a known-dynamic streamed RSC redirect (#3745)", async () => {
    const { element: _element, ...options } = createCommonOptions().options;
    const renderRedirect = (overrides: {
      dynamicStaleTimeSeconds?: number;
      isForceDynamic?: boolean;
      isForceStatic?: boolean;
      isRscRequest?: boolean;
      peekDynamicUsage?: () => boolean;
      redirectHeader?: string | null;
    }) => {
      const { redirectHeader = "/target", ...lifecycleOverrides } = overrides;
      return renderAppPageLifecycle({
        ...options,
        isProduction: true,
        isRscRequest: true,
        isStaticEligible: true,
        peekDynamicUsage: () => false,
        ...lifecycleOverrides,
        async prepareElement() {
          const headers = new Headers();
          if (redirectHeader !== null) headers.set(VINEXT_RSC_REDIRECT_HEADER, redirectHeader);
          return { response: new Response("flight", { headers }) };
        },
      });
    };

    const forceDynamic = await renderRedirect({ isForceDynamic: true });
    expect(forceDynamic.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBe("0");

    const configured = await renderRedirect({
      dynamicStaleTimeSeconds: 30,
      peekDynamicUsage: () => true,
    });
    expect(configured.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBe("30");

    // Middleware's Cache-Control still wins; the client bound is added alongside.
    const middlewareCacheControl = "public, max-age=60";
    const withMiddlewarePolicy = await renderAppPageLifecycle({
      ...options,
      isForceDynamic: true,
      isProduction: true,
      isRscRequest: true,
      isStaticEligible: true,
      middlewareContext: {
        headers: new Headers({ "cache-control": middlewareCacheControl }),
        status: null,
      },
      async prepareElement() {
        return {
          response: new Response("flight", {
            headers: {
              "cache-control": middlewareCacheControl,
              [VINEXT_RSC_REDIRECT_HEADER]: "/target",
            },
          }),
        };
      },
    });
    expect(withMiddlewarePolicy.headers.get("cache-control")).toBe(middlewareCacheControl);
    expect(withMiddlewarePolicy.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBe("0");

    // A static redirect keeps the static prefetch window, including a
    // force-static route after a dynamic API read.
    const staticRedirect = await renderRedirect({});
    expect(staticRedirect.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();
    const forceStatic = await renderRedirect({
      isForceStatic: true,
      peekDynamicUsage: () => true,
    });
    expect(forceStatic.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();

    // Only RSC redirects carry the client bound.
    const notRedirect = await renderRedirect({ isForceDynamic: true, redirectHeader: null });
    expect(notRedirect.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();
    const documentRedirect = await renderRedirect({ isForceDynamic: true, isRscRequest: false });
    expect(documentRedirect.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();

    // A layout that reads cookies() and then redirects: the render's dynamic
    // usage classifies the redirect that replaces it.
    const common = createCommonOptions();
    common.renderPageSpecialError.mockImplementation(
      async () =>
        new Response("flight", {
          headers: { [VINEXT_RSC_REDIRECT_HEADER]: "/login" },
        }),
    );
    const { element, gate } = createGatedElements(["layout:/"]);
    await runWithHeadersContext(
      headersContextFromRequest(new Request("https://example.test/dashboard")),
      async () => {
        const layoutGuard = await renderAppPageLifecycle({
          ...common.options,
          consumeDynamicUsage,
          element,
          isProduction: true,
          isRscRequest: true,
          peekDynamicUsage,
          renderToReadableStream() {
            markDynamicUsage();
            gate.settle("layout:/", { error: { digest: "NEXT_REDIRECT;replace;/login;307;" } });
            return createStream(["flight-data"]);
          },
        });

        expect(common.renderPageSpecialError).toHaveBeenCalled();
        expect(layoutGuard.headers.get(VINEXT_RSC_REDIRECT_HEADER)).toBe("/login");
        expect(layoutGuard.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBe("0");
      },
    );
  });

  it("bounds client reuse of a static layout redirect by the render's cacheLife (#3745)", async () => {
    // A layout reads a completed cacheLife claim and then redirects. The
    // render's claim must reach the redirect that replaces it.
    const renderLayoutRedirect = async (
      overrides: {
        isRscRequest?: boolean;
        readsCookies?: boolean;
        redirectHeader?: string | null;
      } = {},
    ) => {
      const redirectHeader =
        overrides.redirectHeader === undefined ? "/login" : overrides.redirectHeader;
      const common = createCommonOptions();
      common.renderPageSpecialError.mockImplementation(
        async () =>
          new Response("flight", {
            headers:
              redirectHeader === null ? {} : { [VINEXT_RSC_REDIRECT_HEADER]: redirectHeader },
          }),
      );
      const { element, gate } = createGatedElements(["layout:/"]);
      const redirectError = { digest: "NEXT_REDIRECT;replace;/login;307;" };
      const renderLayout = () => {
        if (overrides.readsCookies) markDynamicUsage();
        cacheLife({ stale: 45, revalidate: 60, expire: 300 });
        gate.settle("layout:/", { error: redirectError });
      };
      // dispatchAppPage activates fetch dedupe, so the render's cacheLife
      // reaches the request's scope.
      return runWithRequestContext(createRequestContext({ isFetchDedupeActive: true }), () =>
        renderAppPageLifecycle({
          ...common.options,
          consumeDynamicUsage,
          element,
          getRequestCacheLife: _consumeRequestScopedCacheLife,
          isProduction: true,
          isRscRequest: overrides.isRscRequest ?? true,
          peekDynamicUsage,
          peekRequestCacheLife: _peekRequestScopedCacheLife,
          renderToReadableStream() {
            renderLayout();
            return createStream(["flight-data"]);
          },
        }),
      );
    };

    const redirect = await renderLayoutRedirect();
    expect(redirect.headers.get(VINEXT_RSC_REDIRECT_HEADER)).toBe("/login");
    expect(redirect.headers.get(NEXT_ROUTER_STALE_TIME_HEADER)).toBe("45");
    expect(redirect.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();

    // A known-dynamic redirect keeps only the `staleTimes.dynamic` bound.
    const dynamicRedirect = await renderLayoutRedirect({ readsCookies: true });
    expect(dynamicRedirect.headers.get(NEXT_ROUTER_STALE_TIME_HEADER)).toBeNull();
    expect(dynamicRedirect.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBe("0");

    const documentRedirect = await renderLayoutRedirect({ isRscRequest: false });
    expect(documentRedirect.headers.get(NEXT_ROUTER_STALE_TIME_HEADER)).toBeNull();
    const notRedirect = await renderLayoutRedirect({ redirectHeader: null });
    expect(notRedirect.headers.get(NEXT_ROUTER_STALE_TIME_HEADER)).toBeNull();
  });

  it("fails a candidate render with a 500 when useSearchParams() bails out outside Suspense", async () => {
    // Next.js rethrows the bail-out instead of rendering error.tsx.
    // https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/server/app-render/app-render.tsx#L3477-L3488
    const common = createCommonOptions();
    const clearRequestContext = vi.fn();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const ssrOptions: { isCacheCandidate?: boolean }[] = [];

    try {
      const response = await renderAppPageLifecycle({
        ...common.options,
        clearRequestContext,
        isCacheCandidate: true,
        isEdgeRuntime: true,
        isProduction: true,
        middlewareContext: {
          headers: new Headers({ "set-cookie": "mw=1; Path=/", "x-middleware": "kept" }),
          status: null,
        },
        async loadSsrHandler() {
          return {
            async handleSsr(_rscStream, _navContext, _fontData, options) {
              ssrOptions.push({ isCacheCandidate: options?.isCacheCandidate });
              throw new BailoutToCSRError("useSearchParams()");
            },
          };
        },
        routePattern: "/search",
      });

      expect(ssrOptions).toEqual([{ isCacheCandidate: true }]);
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("set-cookie")).toBe("mw=1; Path=/");
      expect(response.headers.get("x-middleware")).toBe("kept");
      expect(response.headers.get("x-edge-runtime")).toBe("1");
      await expect(response.text()).resolves.toBe("Internal Server Error");
      expect(common.renderErrorBoundaryResponse).not.toHaveBeenCalled();
      expect(common.isrSet).not.toHaveBeenCalled();
      expect(clearRequestContext).toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringMatching(
          /^useSearchParams\(\) should be wrapped in a suspense boundary at page "\/search"\. Read more: https:\/\/nextjs\.org\/docs\/messages\/missing-suspense-with-csr-bailout\n/,
        ),
      );
      expect(response.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("fails a prerender with a 500 that fails the build when useSearchParams() bails out outside Suspense", async () => {
    // Next.js logs the hook's stack and rethrows the bail-out, which fails
    // `next build` (app-render.tsx:10371-10378 in 16.4.6). The build's
    // prerender only fails a speculative route whose 500 carries the marker.
    const common = createCommonOptions();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const bailout = new BailoutToCSRError("useSearchParams()");
    bailout.stack = `Error: ${bailout.message}\n    at SearchParams (app/page.js:6:3)`;

    try {
      const response = await renderAppPageLifecycle({
        ...common.options,
        isPrerender: true,
        isProduction: true,
        async loadSsrHandler() {
          return {
            async handleSsr() {
              throw bailout;
            },
          };
        },
        routePattern: "/",
      });

      expect(response.status).toBe(500);
      expect(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
      expect(common.renderErrorBoundaryResponse).not.toHaveBeenCalled();
      expect(common.isrSet).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(
        'useSearchParams() should be wrapped in a suspense boundary at page "/". Read more: https://nextjs.org/docs/messages/missing-suspense-with-csr-bailout\n    at SearchParams (app/page.js:6:3)',
      );
      await response.text();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("keeps the error boundary for a bail-out outside a candidate render", async () => {
    const common = createCommonOptions();
    const bailout = new BailoutToCSRError("useSearchParams()");

    const response = await renderAppPageLifecycle({
      ...common.options,
      async loadSsrHandler() {
        return {
          async handleSsr() {
            throw bailout;
          },
        };
      },
    });

    expect(common.renderErrorBoundaryResponse).toHaveBeenCalledWith(bailout, "ssr");
    expect(response.status).toBe(200);
  });

  it("never stores a candidate render that latched dynamic outside its own scope", async () => {
    // A dynamic API in a connection probe or in SSR opens the
    // useSearchParams() gate with the real query, but never reaches the
    // render's own dynamic flag.
    const common = createCommonOptions();
    await runWithHeadersContext(
      headersContextFromRequest(new Request("https://example.test/posts/post?q=secret")),
      async () => {
        await runWithConnectionProbe(() => {
          markDynamicUsage();
        });

        const response = await renderAppPageLifecycle({
          ...common.options,
          consumeDynamicUsage: vi.fn(() => false),
          isCacheCandidate: true,
          isProduction: true,
          revalidateSeconds: 30,
        });

        expect(response.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        await response.text();
        await Promise.all(common.waitUntilPromises);
        expect(common.isrSet).not.toHaveBeenCalled();
      },
    );
  });

  it("classifies a layout's special-error response by the render's dynamic usage", async () => {
    const common = createCommonOptions();
    const { element, gate } = createGatedElements(["layout:/"]);
    await runWithHeadersContext(
      headersContextFromRequest(new Request("https://example.test/posts/post")),
      async () => {
        const response = await renderAppPageLifecycle({
          ...common.options,
          consumeDynamicUsage,
          element,
          isProduction: true,
          isRscRequest: true,
          peekDynamicUsage,
          renderToReadableStream() {
            markDynamicUsage();
            gate.settle("layout:/", { error: { digest: "NEXT_HTTP_ERROR_FALLBACK;404" } });
            return createStream(["flight-data"]);
          },
          revalidateSeconds: 30,
        });

        expect(response.status).toBe(404);
        expect(response.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
      },
    );
  });

  describe("client page searchParams read in SSR", () => {
    type ClientPageProps = { searchParams: Promise<Record<string, string | string[]>> };

    function ReadingClientPage({ searchParams }: ClientPageProps): ReactNode {
      return React.createElement("p", null, `q:${String(React.use(searchParams).q)}`);
    }

    function SyncReadingClientPage({ searchParams }: ClientPageProps): ReactNode {
      return React.createElement("p", null, `q:${String(Reflect.get(searchParams, "q"))}`);
    }

    function StaticClientPage(): ReactNode {
      return React.createElement("p", null, "static client page");
    }

    // Mirrors what handleSsr does for a client page: the query comes from the
    // SSR navigation context, never from the RSC payload.
    async function renderClientPageCandidate(
      Page: (props: ClientPageProps) => ReactNode,
      renderOptions?: { isForceStatic?: boolean },
    ) {
      const isForceStatic = renderOptions?.isForceStatic === true;
      const common = createCommonOptions();
      const html = await runWithHeadersContext(
        headersContextFromRequest(new Request("https://example.test/posts/post?q=secret")),
        async () => {
          const response = await renderAppPageLifecycle({
            ...common.options,
            getNavigationContext() {
              return {
                pathname: "/posts/post",
                searchParams: new URLSearchParams("q=secret"),
                params: { slug: "post" },
              };
            },
            isCacheCandidate: true,
            isForceStatic,
            isProduction: true,
            revalidateSeconds: Infinity,
            async loadSsrHandler() {
              return {
                async handleSsr(_rscStream, navContext, _fontData, options) {
                  if (options?.capturedRscDataRef) {
                    options.capturedRscDataRef.value = Promise.resolve(
                      new TextEncoder().encode("flight-data").buffer,
                    );
                    if (options.sideStream) void options.sideStream.getReader().cancel();
                  }
                  const ssrNavigationContext = navContext as NavigationContext;
                  setNavigationContext({
                    ...ssrNavigationContext,
                    getClientPageSearchParams: createClientPageSsrSearchParamsSource(
                      ssrNavigationContext.searchParams,
                      {
                        isForceStatic: options?.isForceStatic,
                        isPprFallbackShell: options?.pprFallbackShellSignal !== undefined,
                      },
                    ),
                  });
                  return renderToReadableStream(
                    React.createElement(ClientPageRoot, {
                      Component: Page as React.ComponentType<Record<string, unknown>>,
                      pageProps: {},
                      // What the element builder sets for a force-static route.
                      ...(isForceStatic ? { emptySearchParams: true } : {}),
                    }),
                  );
                },
              };
            },
          });
          const body = await response.text();
          await Promise.all(common.waitUntilPromises);
          return body;
        },
      );
      setNavigationContext(null);
      return { html, isrSet: common.isrSet };
    }

    it("stores a static client page that never reads searchParams", async () => {
      const { html, isrSet } = await renderClientPageCandidate(StaticClientPage);

      expect(html).toContain("static client page");
      expect(isrSet).toHaveBeenCalledWith(
        "html:/posts/post",
        expect.objectContaining({ kind: "APP_PAGE" }),
        expect.anything(),
      );
    });

    it("never stores a client page that reads searchParams during SSR", async () => {
      // Next.js makes the route dynamic when a client page reads searchParams.
      // https://github.com/vercel/next.js/blob/v16.2.7/test/e2e/app-dir/searchparams-static-bailout/searchparams-static-bailout.test.ts
      const { html, isrSet } = await renderClientPageCandidate(ReadingClientPage);

      expect(html).toContain("q:secret");
      expect(isrSet).not.toHaveBeenCalled();
    });

    it("never stores a client page that reads searchParams synchronously during SSR", async () => {
      const { html, isrSet } = await renderClientPageCandidate(SyncReadingClientPage);

      expect(html).toContain("q:secret");
      expect(isrSet).not.toHaveBeenCalled();
    });

    it("stores a force-static client page that reads searchParams, with an empty query", async () => {
      // Next.js renders force-static pages with empty searchParams.
      const { html, isrSet } = await renderClientPageCandidate(ReadingClientPage, {
        isForceStatic: true,
      });

      expect(html).toContain("q:undefined");
      expect(html).not.toContain("secret");
      expect(isrSet).toHaveBeenCalledWith(
        "html:/posts/post",
        expect.objectContaining({ kind: "APP_PAGE" }),
        expect.anything(),
      );
    });

    // The deploy probe and the build prerender decide whether a page is static
    // before any request can store it. Next.js's build makes a client page that
    // reads searchParams dynamic, so neither may call it static.
    describe("classified by the deploy probe or the build prerender", () => {
      type ClassifyingRender = "probe" | "prerender" | "speculative prerender";

      const classifyingRenders: ClassifyingRender[] = [
        "probe",
        "prerender",
        "speculative prerender",
      ];
      const neverSettles = new Promise<never>(() => {});

      function Delayed({ children, until }: { children?: ReactNode; until: Promise<void> }) {
        React.use(until);
        return children;
      }

      function NeverReady(): ReactNode {
        React.use(neverSettles);
        return null;
      }

      function clientPage(Page: (props: ClientPageProps) => ReactNode): ReactNode {
        return React.createElement(ClientPageRoot, {
          Component: Page as React.ComponentType<Record<string, unknown>>,
          pageProps: {},
        });
      }

      // The page renders after the shell, once the Suspense boundary around it
      // resolves.
      function afterShell(children: ReactNode): ReactNode {
        return React.createElement(
          React.Suspense,
          { fallback: React.createElement("p", null, "loading") },
          React.createElement(
            Delayed,
            { until: new Promise<void>((resolve) => setTimeout(resolve, 5)) },
            children,
          ),
        );
      }

      // Renders like dispatch does for the given render, with the real
      // dynamic-usage readers. SSR runs in a child scope of the render, as in
      // handleSsr, so a mark there never reaches the render's own flag.
      async function renderClassifying(
        render: ClassifyingRender,
        tree: ReactNode,
        {
          isCacheCandidate = false,
          readsSearchParams = false,
        }: { isCacheCandidate?: boolean; readsSearchParams?: boolean } = {},
      ) {
        const common = createCommonOptions();
        const state: RouteCacheabilityState = {
          captureDeadlineAt: Date.now() + 10_000,
          mode: "probe",
          route: { kind: "app-page", pattern: "/posts/[slug]" },
        };
        const executionContext: ExecutionContextLike = { waitUntil() {} };
        if (render === "probe") {
          Reflect.set(executionContext, CACHEABILITY_REQUEST_STATE, state);
        }
        const requestContext = createRequestContext({
          executionContext,
          headersContext: headersContextFromRequest(
            new Request("https://example.test/posts/post?q=secret"),
          ),
        });
        const response = await runWithRequestContext(requestContext, () => {
          // Recorded in the render's request scope, as the page's own
          // searchParams observer records it.
          if (readsSearchParams) markRenderRequestApiUsage("searchParams");
          return renderAppPageLifecycle({
            ...common.options,
            consumeDynamicUsage,
            consumeRenderObservationState: consumeAppPageRenderObservationState,
            peekDynamicUsage,
            getNavigationContext() {
              return {
                pathname: "/posts/post",
                searchParams: new URLSearchParams("q=secret"),
                params: { slug: "post" },
              };
            },
            isCacheCandidate,
            isPrerender: render !== "probe",
            isSpeculativePrerender: render === "speculative prerender",
            isProduction: true,
            revalidateSeconds: Infinity,
            async loadSsrHandler() {
              return {
                handleSsr(rscStream, navContext, _fontData, options) {
                  return runWithNavigationContext(async () => {
                    if (options?.capturedRscDataRef) {
                      options.capturedRscDataRef.value = Promise.resolve(
                        new TextEncoder().encode("flight-data").buffer,
                      );
                      if (options.sideStream) void options.sideStream.getReader().cancel();
                    }
                    // A candidate render gates useSearchParams() until SSR has
                    // read the whole Flight response, as handleSsr does.
                    const searchParamsGate =
                      options?.isCacheCandidate === true &&
                      options.isStaticGeneration !== true &&
                      options.isForceStatic !== true
                        ? startCandidateSearchParamsGate()
                        : null;
                    if (searchParamsGate) {
                      void new Response(searchParamsGate.settleWhenConsumed(rscStream)).text();
                    }
                    const ssrNavigationContext = navContext as NavigationContext;
                    setNavigationContext({
                      ...ssrNavigationContext,
                      searchParamsGate: searchParamsGate?.gate,
                      getClientPageSearchParams: createClientPageSsrSearchParamsSource(
                        ssrNavigationContext.searchParams,
                        {},
                      ),
                    });
                    // Cancelling a render that never finishes aborts it.
                    const htmlStream = await renderToReadableStream(tree, { onError() {} });
                    if (options?.waitForAllReady === true) await htmlStream.allReady;
                    return {
                      htmlStream,
                      metadataReady: Promise.resolve(),
                      renderComplete: htmlStream.allReady,
                      capturedRscData: options?.capturedRscDataRef?.value ?? null,
                    };
                  });
                },
              };
            },
          });
        });
        return {
          response,
          completion: render === "probe" ? state.completion : undefined,
          executionContext,
        };
      }

      async function classify(render: ClassifyingRender, tree: ReactNode) {
        const { response, completion } = await renderClassifying(render, tree);
        const html = await response.text();
        return {
          cacheControl: response.headers.get("cache-control") ?? "",
          html,
          outcome: await completion,
        };
      }

      for (const render of classifyingRenders) {
        for (const placement of ["in the shell", "after the shell"] as const) {
          const place = placement === "in the shell" ? (tree: ReactNode) => tree : afterShell;

          it(`classifies a client page that reads searchParams ${placement} as dynamic (${render})`, async () => {
            const { cacheControl, html, outcome } = await classify(
              render,
              place(clientPage(ReadingClientPage)),
            );

            expect(html).toContain("q:secret");
            if (render === "probe") {
              expect(outcome).toMatchObject({ cacheable: false, dynamicUsage: true });
            } else {
              // prerender.ts skips a render whose Cache-Control says no-store.
              expect(cacheControl).toContain("no-store");
            }
          });

          it(`classifies a client page that never reads searchParams ${placement} as static (${render})`, async () => {
            const { cacheControl, html, outcome } = await classify(
              render,
              place(clientPage(StaticClientPage)),
            );

            expect(html).toContain("static client page");
            if (render === "probe") {
              expect(outcome).toMatchObject({ cacheable: true });
            } else {
              expect(cacheControl).not.toContain("no-store");
            }
          });
        }
      }

      it("proves searchParams went unread only from the render's own request state", async () => {
        const unread = await classify("probe", clientPage(StaticClientPage));
        expect(unread.outcome).toMatchObject({ cacheable: true, searchParamsUnread: true });

        // A disconnecting client finishes the probe from its cancel, outside
        // the render's request scope.
        const read = await renderClassifying("probe", clientPage(StaticClientPage), {
          readsSearchParams: true,
        });
        await read.response.body?.cancel();
        expect(await read.completion).not.toHaveProperty("searchParamsUnread");
      });

      // The Workers Cache deploy probe renders a static page in candidate
      // mode. Next.js prerenders a page whose useSearchParams() sits inside
      // Suspense once, with the fallback, and serves it for every query, so the
      // probe must certify it static and keep the query out of its render.
      it("certifies a static page with useSearchParams() inside Suspense in a candidate probe", async () => {
        function SearchValue(): ReactNode {
          return React.createElement("p", null, `q:${useSearchParams().get("q") ?? ""}`);
        }
        const { response, executionContext } = await renderClassifying(
          "probe",
          React.createElement(
            React.Suspense,
            { fallback: React.createElement("p", null, "search-fallback") },
            React.createElement(SearchValue),
          ),
          { isCacheCandidate: true },
        );
        const html = await response.clone().text();
        const envelope = (await (
          await finalizeWorkerCacheabilityResponse(response, executionContext)
        ).json()) as Record<string, unknown>;

        expect(html).toContain("search-fallback");
        expect(html).not.toContain("secret");
        expect(envelope).toMatchObject({ rendererStatic: true, state: "static-candidate" });
        expect(envelope).not.toHaveProperty("dynamicUsage");
      });

      it("stops waiting for a speculative prerender's SSR once it turns dynamic", async () => {
        // A boundary that never resolves doesn't hold a render that is already
        // known to be dynamic.
        const { response } = await renderClassifying(
          "speculative prerender",
          React.createElement(
            React.Fragment,
            null,
            afterShell(clientPage(ReadingClientPage)),
            React.createElement(
              React.Suspense,
              { fallback: React.createElement("p", null, "never") },
              React.createElement(NeverReady),
            ),
          ),
        );

        expect(response.headers.get("cache-control")).toContain("no-store");
        await response.body?.cancel();
      });
    });
  });

  it("writes paired HTML and RSC cache entries for cacheable HTML responses", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      getDraftModeCookieHeader() {
        return "draft=1; Path=/";
      },
      isProduction: true,
      revalidateSeconds: 30,
    });

    expect(response.status).toBe(200);
    // The request isn't in draft mode, so Next.js 16.4.6 buffers the MISS and
    // sends the entry's policy (build/templates/app-page-runtime.ts:2083-2109).
    expect(response.headers.get("cache-control")).toBe("s-maxage=30, stale-while-revalidate");
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    expect(response.headers.get("set-cookie")).toBe("draft=1; Path=/");
    await expect(response.text()).resolves.toBe("<html>page</html>");

    expect(common.waitUntilPromises).toHaveLength(1);
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).toHaveBeenCalledTimes(2);
    expect(common.isrSet).toHaveBeenNthCalledWith(
      1,
      "html:/posts/post",
      expect.objectContaining({ kind: "APP_PAGE" }),
      { cacheControl: { revalidate: 30 }, tags: ["_N_T_/posts/post"] },
    );
    expect(common.isrSet).toHaveBeenNthCalledWith(
      2,
      "rsc:/posts/post",
      expect.objectContaining({ kind: "APP_PAGE" }),
      { cacheControl: { revalidate: 30 }, tags: ["_N_T_/posts/post"] },
    );
  });

  it("keeps request-specific middleware Link headers out of live ISR cache entries", async () => {
    // Related Next.js middleware response-header coverage:
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-middleware/app-middleware.test.ts
    const common = createCommonOptions();
    const frameworkLinkHeader = "</framework.css>; rel=preload; as=style";
    const middlewareLinkHeader = "</new-ui.css>; rel=preload; as=style";

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, options) {
          if (options?.capturedRscDataRef) {
            options.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("flight-data").buffer,
            );
          }
          if (options?.sideStream) {
            void options.sideStream.getReader().cancel();
          }

          return {
            htmlStream: createStream(["<html>page</html>"]),
            metadataReady: Promise.resolve(),
            capturedRscData: options?.capturedRscDataRef?.value ?? null,
            linkHeader: frameworkLinkHeader,
          };
        },
      }),
      middlewareContext: {
        headers: new Headers({ Link: middlewareLinkHeader }),
        status: null,
      },
      revalidateSeconds: 30,
    });

    // Middleware replaces earlier config/user values, then the framework's
    // render-owned preload is appended to the outgoing response.
    expect(response.headers.get("link")).toBe(`${middlewareLinkHeader}, ${frameworkLinkHeader}`);
    await expect(response.text()).resolves.toBe("<html>page</html>");
    await Promise.all(common.waitUntilPromises);

    const htmlCacheWrite = common.isrSet.mock.calls.find(([key]) => key === "html:/posts/post");
    expect(htmlCacheWrite?.[1].headers?.link).toBe(frameworkLinkHeader);
  });

  it("does not wait for cacheLife-only RSC capture before returning production HTML responses", async () => {
    const common = createCommonOptions();
    const releaseRsc = createDeferred();

    const responsePromise = renderAppPageLifecycle({
      ...common.options,
      getRequestCacheLife() {
        return { revalidate: 5, expire: 9 };
      },
      isProduction: true,
      renderToReadableStream() {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (sent) {
              await releaseRsc.promise;
              controller.close();
              return;
            }
            sent = true;
            controller.enqueue(new TextEncoder().encode("flight"));
          },
        });
      },
      revalidateSeconds: null,
    });

    await expect(
      Promise.race([responsePromise.then(() => "returned"), releaseRsc.promise.then(() => "done")]),
    ).resolves.toBe("returned");

    const response = await responsePromise;
    expect(response.headers.get("cache-control")).toBeNull();
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    expect(common.waitUntilPromises).toHaveLength(1);

    releaseRsc.resolve();
    await expect(response.text()).resolves.toBe("<html>page</html>");
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).toHaveBeenNthCalledWith(
      1,
      "html:/posts/post",
      expect.objectContaining({ kind: "APP_PAGE" }),
      { cacheControl: { revalidate: 5, expire: 9 }, tags: ["_N_T_/posts/post"] },
    );
    expect(common.isrSet).toHaveBeenNthCalledWith(
      2,
      "rsc:/posts/post",
      expect.objectContaining({ kind: "APP_PAGE" }),
      { cacheControl: { revalidate: 5, expire: 9 }, tags: ["_N_T_/posts/post"] },
    );
  });

  it("preserves original production RSC response headers when speculative cacheLife never appears", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      isRscRequest: true,
      revalidateSeconds: null,
    });

    expect(response.headers.get("cache-control")).toBeNull();
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    expect(common.waitUntilPromises).toHaveLength(1);

    await expect(response.text()).resolves.toBe("flight-data");
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("preserves original production HTML response headers when speculative cacheLife never appears", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      revalidateSeconds: null,
    });

    expect(response.headers.get("cache-control")).toBeNull();
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    expect(common.waitUntilPromises).toHaveLength(1);

    await expect(response.text()).resolves.toBe("<html>page</html>");
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("captures prerender cache metadata before building non-production HTML responses", async () => {
    const common = createCommonOptions();
    let requestCacheLife: { revalidate: number; expire: number } | null = null;

    const response = await renderAppPageLifecycle({
      ...common.options,
      getRequestCacheLife() {
        const value = requestCacheLife;
        requestCacheLife = null;
        return value;
      },
      isPrerender: true,
      isProduction: false,
      renderToReadableStream() {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              controller.close();
              return;
            }
            requestCacheLife = { revalidate: 1, expire: 3 };
            controller.enqueue(new TextEncoder().encode("flight-data"));
            sent = true;
          },
        });
      },
      revalidateSeconds: 1,
    });

    expect(response.headers.get("cache-control")).toBe("s-maxage=1, stale-while-revalidate=2");
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    await expect(response.text()).resolves.toBe("<html>page</html>");
    expect(common.waitUntilPromises).toHaveLength(0);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("asks for the error document on a shell error, except in a speculative prerender", async () => {
    for (const [prerender, expected] of [
      [{}, true],
      [{ isPrerender: true }, true],
      [{ isPrerender: true, isSpeculativePrerender: true }, false],
    ] as const) {
      const common = createCommonOptions();
      let fallbackToErrorDocumentOnShellError: boolean | undefined;
      const response = await renderAppPageLifecycle({
        ...common.options,
        ...prerender,
        loadSsrHandler: vi.fn(async () => ({
          async handleSsr(
            _rscStream: ReadableStream<Uint8Array>,
            _navContext: unknown,
            _fontData: unknown,
            options?: { fallbackToErrorDocumentOnShellError?: boolean },
          ) {
            fallbackToErrorDocumentOnShellError = options?.fallbackToErrorDocumentOnShellError;
            return createStream(["<html>page</html>"]);
          },
        })),
      });
      await response.text();
      expect(fallbackToErrorDocumentOnShellError, JSON.stringify(prerender)).toBe(expected);
    }
  });

  it("captures late RSC cache metadata during speculative prerender", async () => {
    const common = createCommonOptions();
    let capturedWaitForAllReady: boolean | undefined;
    let capturedFallbackToErrorDocumentOnShellError: boolean | undefined;
    let requestCacheLife: { revalidate: number; expire: number } | null = null;
    const getRequestCacheLife = vi.fn(() => {
      const value = requestCacheLife;
      requestCacheLife = null;
      return value;
    });
    const releaseRscData = createDeferred<ArrayBuffer>();

    const responsePromise = renderAppPageLifecycle({
      ...common.options,
      getRequestCacheLife,
      isPrerender: true,
      isSpeculativePrerender: true,
      loadSsrHandler: vi.fn(async () => ({
        async handleSsr(
          _rscStream: ReadableStream<Uint8Array>,
          _navContext: unknown,
          _fontData: unknown,
          options?: {
            capturedRscDataRef?: { value: Promise<ArrayBuffer> | null };
            fallbackToErrorDocumentOnShellError?: boolean;
            sideStream?: ReadableStream<Uint8Array>;
            waitForAllReady?: boolean;
          },
        ) {
          capturedWaitForAllReady = options?.waitForAllReady;
          capturedFallbackToErrorDocumentOnShellError =
            options?.fallbackToErrorDocumentOnShellError;
          if (options?.capturedRscDataRef) {
            options.capturedRscDataRef.value = releaseRscData.promise;
          }
          if (options?.sideStream) {
            void options.sideStream.getReader().cancel();
          }
          return createStream(["<html>speculative</html>"]);
        },
      })),
      revalidateSeconds: 1,
    });

    await Promise.resolve();
    expect(getRequestCacheLife).not.toHaveBeenCalled();
    requestCacheLife = { revalidate: 1, expire: 3 };
    releaseRscData.resolve(new ArrayBuffer(0));
    const response = await responsePromise;

    expect(capturedWaitForAllReady).toBe(false);
    expect(capturedFallbackToErrorDocumentOnShellError).toBe(false);
    expect(getRequestCacheLife).toHaveBeenCalledOnce();
    expect(response.headers.get("x-vinext-prerender-cache-life")).toBe(
      JSON.stringify({ revalidate: 1, expire: 3 }),
    );
    expect(response.headers.get("cache-control")).toBe("s-maxage=1, stale-while-revalidate=2");
    await expect(response.text()).resolves.toBe("<html>speculative</html>");
  });

  it("does not wait for speculative prerender cache metadata after dynamic usage", async () => {
    const common = createCommonOptions();
    let dynamicUsed = false;
    const getRequestCacheLife = vi.fn(() => null);
    const pendingRscData = new Promise<ArrayBuffer>(() => {});

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage() {
        const value = dynamicUsed;
        dynamicUsed = false;
        return value;
      },
      getRequestCacheLife,
      isPrerender: true,
      isSpeculativePrerender: true,
      loadSsrHandler: vi.fn(async () => ({
        async handleSsr(
          _rscStream: ReadableStream<Uint8Array>,
          _navContext: unknown,
          _fontData: unknown,
          options?: {
            capturedRscDataRef?: { value: Promise<ArrayBuffer> | null };
            sideStream?: ReadableStream<Uint8Array>;
          },
        ) {
          if (options?.capturedRscDataRef) {
            options.capturedRscDataRef.value = pendingRscData;
          }
          if (options?.sideStream) {
            void options.sideStream.getReader().cancel();
          }
          queueMicrotask(() => {
            dynamicUsed = true;
          });
          return createStream(["<html>dynamic</html>"]);
        },
      })),
      peekDynamicUsage() {
        return dynamicUsed;
      },
      revalidateSeconds: 1,
    });

    expect(getRequestCacheLife).toHaveBeenCalledOnce();
    expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
    expect(response.headers.get("x-vinext-prerender-cache-life")).toBeNull();
    await expect(response.text()).resolves.toBe("<html>dynamic</html>");
  });

  it("captures prerender cache metadata when cacheLife provides the only revalidate value", async () => {
    const common = createCommonOptions();
    let requestCacheLife: { revalidate: number; expire: number } | null = null;

    const response = await renderAppPageLifecycle({
      ...common.options,
      getRequestCacheLife() {
        const value = requestCacheLife;
        requestCacheLife = null;
        return value;
      },
      isPrerender: true,
      isProduction: false,
      renderToReadableStream() {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              controller.close();
              return;
            }
            requestCacheLife = { revalidate: 1, expire: 3 };
            controller.enqueue(new TextEncoder().encode("flight-data"));
            sent = true;
          },
        });
      },
      revalidateSeconds: null,
    });

    expect(response.headers.get("cache-control")).toBe("s-maxage=1, stale-while-revalidate=2");
    await expect(response.text()).resolves.toBe("<html>page</html>");
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("captures prerender cache metadata when SSR fills RSC capture during HTML consumption", async () => {
    const common = createCommonOptions();
    let requestCacheLife: { revalidate: number; expire: number } | null = null;

    const response = await renderAppPageLifecycle({
      ...common.options,
      getRequestCacheLife() {
        const value = requestCacheLife;
        requestCacheLife = null;
        return value;
      },
      isPrerender: true,
      isProduction: false,
      loadSsrHandler: async () => ({
        async handleSsr(
          rscStream: ReadableStream<Uint8Array>,
          _navContext: unknown,
          _fontData: unknown,
          options?: {
            sideStream?: ReadableStream<Uint8Array>;
            capturedRscDataRef?: { value: Promise<ArrayBuffer> | null };
          },
        ) {
          const stream = options?.sideStream ?? rscStream;
          const capturedRscData = new Response(stream).arrayBuffer();
          if (options?.capturedRscDataRef) {
            options.capturedRscDataRef.value = capturedRscData;
          }

          const htmlStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("<html>page</html>"));
              controller.close();
            },
          });

          return {
            htmlStream,
            metadataReady: capturedRscData.then(() => {}),
            capturedRscData,
          };
        },
      }),
      renderToReadableStream() {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              controller.close();
              return;
            }
            requestCacheLife = { revalidate: 1, expire: 3 };
            controller.enqueue(new TextEncoder().encode("flight-data"));
            sent = true;
          },
        });
      },
      revalidateSeconds: null,
    });

    expect(response.headers.get("cache-control")).toBe("s-maxage=1, stale-while-revalidate=2");
    await expect(response.text()).resolves.toBe("<html>page</html>");
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("preserves prerender cacheLife metadata when the HTML footer finalizes before the outer read", async () => {
    const common = createCommonOptions();
    let requestCacheLife: { stale: number; revalidate: number; expire: number } | null = null;
    let initialNavigationCacheMetadata: InitialNavigationCacheMetadata | undefined;

    const response = await renderAppPageLifecycle({
      ...common.options,
      getRequestCacheLife() {
        const value = requestCacheLife;
        requestCacheLife = null;
        return value;
      },
      isPrerender: true,
      isProduction: false,
      loadSsrHandler: async () => ({
        async handleSsr(
          rscStream: ReadableStream<Uint8Array>,
          _navContext: unknown,
          _fontData: unknown,
          options?: {
            sideStream?: ReadableStream<Uint8Array>;
            capturedRscDataRef?: { value: Promise<ArrayBuffer> | null };
            getInitialNavigationCacheMetadata?: () => InitialNavigationCacheMetadata;
          },
        ) {
          const stream = options?.sideStream ?? rscStream;
          const capturedRscData = new Response(stream).arrayBuffer();
          if (options?.capturedRscDataRef) {
            options.capturedRscDataRef.value = capturedRscData;
          }

          // The real RSC embed transform finalizes its navigation footer as
          // soon as this capture drains. That can happen before handleSsr()
          // returns and before renderAppPageLifecycle performs its consuming
          // cacheLife read.
          await capturedRscData;
          initialNavigationCacheMetadata = options?.getInitialNavigationCacheMetadata?.();

          return {
            htmlStream: createStream(["<html>page</html>"]),
            metadataReady: Promise.resolve(),
            capturedRscData,
          };
        },
      }),
      peekRequestCacheLife() {
        return requestCacheLife;
      },
      renderToReadableStream() {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              controller.close();
              return;
            }
            requestCacheLife = { stale: 30, revalidate: 1, expire: 60 };
            controller.enqueue(new TextEncoder().encode("flight-data"));
            sent = true;
          },
        });
      },
      revalidateSeconds: null,
    });

    expect(initialNavigationCacheMetadata).toEqual({ kind: "static", staleTimeSeconds: 30 });
    await expect(response.text()).resolves.toBe("<html>page</html>");
  });

  it("preserves prerender cache metadata for the manifest writer after shaping headers", async () => {
    const common = createCommonOptions();
    let requestCacheLife: { revalidate: number; expire: number } | null = null;
    const consumeRequestCacheLife = () => {
      const value = requestCacheLife;
      requestCacheLife = null;
      return value;
    };

    const response = await renderAppPageLifecycle({
      ...common.options,
      getPageTags() {
        return ["_N_T_/posts/post", "test-update-tag"];
      },
      getRequestCacheLife: consumeRequestCacheLife,
      isPrerender: true,
      isProduction: false,
      peekRequestCacheLife() {
        return requestCacheLife;
      },
      renderToReadableStream() {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              controller.close();
              return;
            }
            requestCacheLife = { revalidate: 1, expire: 1 };
            controller.enqueue(new TextEncoder().encode("flight-data"));
            sent = true;
          },
        });
      },
      revalidateSeconds: null,
    });

    expect(response.headers.get("cache-control")).toBe("s-maxage=1");
    expect(response.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER)).toBe(
      '{"revalidate":1,"expire":1}',
    );
    expect(response.headers.get(NEXT_CACHE_TAGS_HEADER)).toBe("_N_T_/posts/post,test-update-tag");
    await expect(response.text()).resolves.toBe("<html>page</html>");
    expect(consumeRequestCacheLife()).toEqual({ revalidate: 1, expire: 1 });
  });

  it("preserves prerender cache metadata headers in production mode without ISR writes", async () => {
    const common = createCommonOptions();
    let requestCacheLife: { revalidate: number; expire: number } | null = null;

    const response = await renderAppPageLifecycle({
      ...common.options,
      getRequestCacheLife() {
        const value = requestCacheLife;
        requestCacheLife = null;
        return value;
      },
      isPrerender: true,
      isProduction: true,
      renderToReadableStream() {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              controller.close();
              return;
            }
            requestCacheLife = { revalidate: 1, expire: 3 };
            controller.enqueue(new TextEncoder().encode("flight-data"));
            sent = true;
          },
        });
      },
      revalidateSeconds: null,
    });

    expect(response.headers.get("cache-control")).toBe("s-maxage=1, stale-while-revalidate=2");
    expect(response.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER)).toBe(
      '{"revalidate":1,"expire":3}',
    );
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    await expect(response.text()).resolves.toBe("<html>page</html>");
    expect(common.waitUntilPromises).toHaveLength(0);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("disables HTML ISR caching when the response carries a script nonce", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      revalidateSeconds: 30,
      scriptNonce: "vinext-test-nonce",
    });

    expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    await expect(response.text()).resolves.toBe("<html>page</html>");
    expect(common.waitUntilPromises).toHaveLength(0);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("emits dynamic BFCache and completed runtime-prefetch stale times together", async () => {
    const common = createCommonOptions();
    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage: vi.fn(() => true),
      dynamicStaleTimeSeconds: 60,
      isRscRequest: true,
      peekRequestCacheLife() {
        return { stale: 240 };
      },
    });
    expect(response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBe("60");
    expect(response.headers.get(VINEXT_RSC_COMPLETION_METADATA_HEADER)).toBe("1");
    const completed = extractRscCompletionMetadata(await response.arrayBuffer());
    expect(new TextDecoder().decode(completed.buffer)).toBe("flight-data");
    expect(completed.metadata).toEqual({
      dynamicStaleTimeSeconds: 60,
      serverStaleTimeSeconds: 240,
    });
  });

  it("omits the dynamic stale time header during prerender (isPrerender=true)", async () => {
    const common = createCommonOptions();
    const response = await renderAppPageLifecycle({
      ...common.options,
      dynamicStaleTimeSeconds: 60,
      isRscRequest: true,
      isPrerender: true,
    });
    expect(response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();
    await expect(response.text()).resolves.toBe("flight-data");
  });

  it("omits the dynamic stale time header during force-static renders", async () => {
    const common = createCommonOptions();
    const response = await renderAppPageLifecycle({
      ...common.options,
      dynamicStaleTimeSeconds: 60,
      isRscRequest: true,
      isForceStatic: true,
    });
    expect(response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();
    await expect(response.text()).resolves.toBe("flight-data");
  });

  it("omits the dynamic stale time header on production ISR renders captured into the cache", async () => {
    // The Next.js !isStaticGeneration gate: a render written to the ISR cache
    // must not emit the authoritative per-page stale time.
    const common = createCommonOptions();
    const response = await renderAppPageLifecycle({
      ...common.options,
      dynamicStaleTimeSeconds: 60,
      isProduction: true,
      isRscRequest: true,
      revalidateSeconds: 60,
    });
    expect(response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();
    expect(response.headers.get(VINEXT_STALE_TIME_PENDING_HEADER)).toBe("1");
    await expect(response.text()).resolves.toBe("flight-data");
  });

  it("emits the dynamic stale time header on dynamic production default-config RSC responses", async () => {
    // Ported from Next.js: test/e2e/app-dir/segment-cache/staleness/segment-cache-per-page-dynamic-stale-time.test.ts
    // The upstream fixture pages export unstable_dynamicStaleTime and call
    // connection(), so the per-page value is authoritative only once the render
    // is known to be dynamic.
    const common = createCommonOptions();
    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage: vi.fn(() => true),
      dynamicStaleTimeSeconds: 60,
      isProduction: true,
      isRscRequest: true,
      revalidateSeconds: null,
    });
    expect(response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBe("60");
    await expect(response.text()).resolves.toBe("flight-data");
  });

  it("emits the configured dynamic stale time for force-dynamic RSC responses", async () => {
    vi.stubEnv("__NEXT_CLIENT_ROUTER_DYNAMIC_STALETIME", "0");
    const common = createCommonOptions();
    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage: vi.fn(() => false),
      isForceDynamic: true,
      isProduction: true,
      isRscRequest: true,
      revalidateSeconds: null,
    });
    expect(response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBe("0");
    // Force-dynamic renders are never captured for a cache write, so there is
    // no pending cacheLife claim to advertise.
    expect(response.headers.get(VINEXT_STALE_TIME_PENDING_HEADER)).toBeNull();
    await expect(response.text()).resolves.toBe("flight-data");
  });

  it("keeps client reuse metadata for routes that can't be static", async () => {
    // Being ineligible for the server's full-page cache doesn't make a render
    // dynamic for the client router: an explicit full prefetch of a
    // client-only page stays reusable, as in Next.js.
    const common = createCommonOptions();
    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage: vi.fn(() => false),
      dynamicStaleTimeSeconds: 0,
      isProduction: true,
      isRscRequest: true,
      isStaticEligible: false,
      revalidateSeconds: 60,
    });
    expect(response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();
    await expect(response.text()).resolves.toBe("flight-data");
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("omits the dynamic stale time header on static production default-config RSC responses", async () => {
    const common = createCommonOptions();
    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage: vi.fn(() => false),
      dynamicStaleTimeSeconds: 60,
      isProduction: true,
      isRscRequest: true,
      revalidateSeconds: null,
    });
    expect(response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();
    expect(response.headers.get(VINEXT_STALE_TIME_PENDING_HEADER)).toBe("1");
    await expect(response.text()).resolves.toBe("flight-data");
  });

  it("never advertises a resolved cacheLife stale time on a streaming render", async () => {
    // Regression guard for the shape this feature must not take. `use cache`
    // scopes below the page keep resolving while the RSC stream is consumed,
    // long after headers are committed, so any value read here describes the
    // probe rather than the output. A page-level scope declaring `stale: 30`
    // does not license advertising 30s: an unobserved nested scope could still
    // lower the render's minimum, and `cacheLife` aggregation is minimum-wins.
    //
    // The claim is instead persisted onto the cache entry by the write path,
    // which runs after the stream drains, and replayed on cache hits.
    const common = createCommonOptions();
    const response = await renderAppPageLifecycle({
      ...common.options,
      dynamicStaleTimeSeconds: 300,
      isRscRequest: true,
      peekRequestCacheLife() {
        return { stale: 30, revalidate: 1, expire: 60 };
      },
    });

    expect(response.headers.get(NEXT_ROUTER_STALE_TIME_HEADER)).toBeNull();
    // The render has not proven dynamic before its stream is consumed, so the
    // configured dynamic bound is carried in the body metadata and the header
    // remains a conservative pending claim until completion.
    expect(response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();
    expect(response.headers.get(VINEXT_STALE_TIME_PENDING_HEADER)).toBe("1");
    await expect(response.text()).resolves.toBe("flight-data");
  });

  it("advertises the completed render's cacheLife stale in the initial-HTML navigation metadata", async () => {
    // The channel streaming headers cannot be: the done-script metadata getter
    // is invoked by the embed transform's finalize(), which runs only after the
    // RSC stream has fully drained, so the peeked request-scoped cacheLife is
    // the completed render's minimum. This is what closes the first-visit gap —
    // dev and prod, cached or not, no ISR entry required.
    const common = createCommonOptions();
    let capturedMetadataGetter: (() => InitialNavigationCacheMetadata) | undefined;

    const response = await renderAppPageLifecycle({
      ...common.options,
      loadSsrHandler: async () => ({
        async handleSsr(
          _rscStream: ReadableStream<Uint8Array>,
          _navContext: unknown,
          _fontData: unknown,
          options?: {
            getInitialNavigationCacheMetadata?: () => InitialNavigationCacheMetadata;
          },
        ) {
          capturedMetadataGetter = options?.getInitialNavigationCacheMetadata;
          return createStream(["<html>page</html>"]);
        },
      }),
      peekRequestCacheLife() {
        return { stale: 30, revalidate: 1, expire: 60 };
      },
    });

    await expect(response.text()).resolves.toBe("<html>page</html>");
    expect(capturedMetadataGetter?.()).toEqual({ kind: "static", staleTimeSeconds: 30 });
  });

  it("carries both the configured and the cacheLife stale time on a dynamic initial HTML render", async () => {
    // A page that reads request state at the top level but wraps data in
    // `use cache` subtrees produces both signals at once: the config-derived
    // dynamic stale time and the completed render's cacheLife claim. The
    // client combines them by minimum (see resolveRscResponseStaleTimeSeconds),
    // and this is the state that makes that combination rule reachable.
    const common = createCommonOptions();
    let capturedMetadataGetter: (() => InitialNavigationCacheMetadata) | undefined;

    const response = await renderAppPageLifecycle({
      ...common.options,
      dynamicStaleTimeSeconds: 300,
      isForceDynamic: true,
      loadSsrHandler: async () => ({
        async handleSsr(
          _rscStream: ReadableStream<Uint8Array>,
          _navContext: unknown,
          _fontData: unknown,
          options?: {
            getInitialNavigationCacheMetadata?: () => InitialNavigationCacheMetadata;
          },
        ) {
          capturedMetadataGetter = options?.getInitialNavigationCacheMetadata;
          return createStream(["<html>page</html>"]);
        },
      }),
      peekRequestCacheLife() {
        return { stale: 30, revalidate: 1, expire: 60 };
      },
    });

    await expect(response.text()).resolves.toBe("<html>page</html>");
    expect(capturedMetadataGetter?.()).toEqual({
      kind: "dynamic",
      dynamicStaleTimeSeconds: 300,
      staleTimeSeconds: 30,
    });
  });

  it("keeps the dynamic bound when a captured production render turns out dynamic", async () => {
    // A production route eligible for speculative ISR capture that reads
    // request state during the render: the done script reports kind "dynamic",
    // but the RSC-header rule that suppresses the config bound while capturing
    // does not transfer here, because the done script emits the *resolved*
    // cacheLife rather than the pending marker. Without the bound, the only
    // freshness signal on the hydration-seeded entry would be the cacheLife
    // claim, and dynamic output would be reused for its full 300s.
    const common = createCommonOptions();
    let capturedMetadataGetter: (() => InitialNavigationCacheMetadata) | undefined;

    const response = await renderAppPageLifecycle({
      ...common.options,
      dynamicStaleTimeSeconds: 0,
      isProduction: true,
      revalidateSeconds: 60,
      peekRenderObservationState() {
        return { dynamicFetches: [], requestApis: ["searchParams"] };
      },
      loadSsrHandler: async () => ({
        async handleSsr(
          _rscStream: ReadableStream<Uint8Array>,
          _navContext: unknown,
          _fontData: unknown,
          options?: {
            getInitialNavigationCacheMetadata?: () => InitialNavigationCacheMetadata;
          },
        ) {
          capturedMetadataGetter = options?.getInitialNavigationCacheMetadata;
          return createStream(["<html>page</html>"]);
        },
      }),
      peekRequestCacheLife() {
        return { stale: 300, revalidate: 1, expire: 60 };
      },
    });

    await expect(response.text()).resolves.toBe("<html>page</html>");
    expect(capturedMetadataGetter?.()).toEqual({
      kind: "dynamic",
      dynamicStaleTimeSeconds: 0,
      staleTimeSeconds: 300,
    });
  });

  it("streams runtime HTML responses progressively without buffering the body", async () => {
    const common = createCommonOptions();
    const releaseSsr = createDeferred();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isPrerender: false,
      loadSsrHandler: async () => ({
        async handleSsr() {
          const htmlStream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              controller.enqueue(new TextEncoder().encode("<html>part1</html>"));
              await releaseSsr.promise;
              controller.enqueue(new TextEncoder().encode("<html>part2</html>"));
              controller.close();
            },
          });
          return {
            htmlStream,
            metadataReady: Promise.resolve(),
            capturedRscData: null,
          };
        },
      }),
    });

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Expected a response body");
    }

    const { value: chunk1 } = await reader.read();
    expect(new TextDecoder().decode(chunk1)).toBe("<html>part1</html>");

    releaseSsr.resolve();
    const { value: chunk2 } = await reader.read();
    expect(new TextDecoder().decode(chunk2)).toBe("<html>part2</html>");
  });

  it("waits for metadataReady to resolve before returning the response in prerender mode", async () => {
    const common = createCommonOptions();
    let metadataReadyResolved = false;
    const releaseMetadata = createDeferred();

    const responsePromise = renderAppPageLifecycle({
      ...common.options,
      isPrerender: true,
      loadSsrHandler: async () => ({
        async handleSsr() {
          return {
            htmlStream: createStream(["<html>page</html>"]),
            metadataReady: releaseMetadata.promise.then(() => {
              metadataReadyResolved = true;
            }),
            capturedRscData: null,
          };
        },
      }),
    });

    // Verify that the response is NOT returned yet because metadataReady is pending
    await new Promise((resolve) => setTimeout(resolve, 50));
    let responseReturned = false;
    void responsePromise.then(() => {
      responseReturned = true;
    });
    expect(responseReturned).toBe(false);

    // Resolve metadataReady
    releaseMetadata.resolve();
    const response = await responsePromise;
    expect(metadataReadyResolved).toBe(true);
    expect(response.status).toBe(200);
  });

  // As in Next.js, whose prerender writes such a page with the error's status,
  // beside the layout and Suspense fallback it prerendered.
  // Ported from Next.js: test/e2e/prerendered-http-status-codes/index.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/prerendered-http-status-codes/index.test.ts
  it("prerenders a special error a Suspense boundary caught with its status", async () => {
    const common = createCommonOptions();
    const notFoundError = Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_NOT_FOUND" });
    let capturedOnError: ((error: unknown, ...args: unknown[]) => void) | null = null;

    const response = await renderAppPageLifecycle({
      ...common.options,
      isPrerender: true,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navContext, _fontData, options) {
          // The page's notFound() reaches the RSC render's onError, and its
          // Suspense boundary reaches the SSR render's.
          capturedOnError?.(notFoundError, null, null);
          options?.onSsrError?.(notFoundError);
          return {
            htmlStream: createStream(["<html>fallback</html>"]),
            metadataReady: Promise.resolve(),
            capturedRscData: null,
          };
        },
      }),
      renderToReadableStream(_element, opts) {
        capturedOnError = opts.onError;
        return createStream(["flight-data"]);
      },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("location")).toBeNull();
    await expect(response.text()).resolves.toBe("<html>fallback</html>");
    expect(common.renderPageSpecialError).not.toHaveBeenCalled();
  });
});

describe("ISR storage of a page's special error", () => {
  // Next.js stores the render of a special error that escapes the shell under
  // the route's own key: the fallback or redirect document with its status and
  // `location`, and the page's RSC payload carrying the digest.
  const notFoundError = Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_NOT_FOUND" });
  const redirectError = Object.assign(new Error("NEXT_REDIRECT"), {
    digest: "NEXT_REDIRECT;replace;/target;307;",
  });

  function shellRejectingSsrHandler(error: unknown) {
    return async () => ({
      async handleSsr(
        _rscStream: ReadableStream<Uint8Array>,
        _navContext: unknown,
        _fontData: unknown,
        options?: {
          sideStream?: ReadableStream<Uint8Array>;
          capturedRscDataRef?: { value: Promise<ArrayBuffer> | null };
        },
      ): Promise<ReadableStream<Uint8Array>> {
        if (options?.capturedRscDataRef && options.sideStream) {
          options.capturedRscDataRef.value = new Response(options.sideStream).arrayBuffer();
        }
        throw error;
      },
    });
  }

  function readStoredEntries(isrSet: ReturnType<typeof createCommonOptions>["isrSet"]) {
    return Object.fromEntries(
      isrSet.mock.calls.map(([key, value, policy]) => [
        key,
        {
          headers: value.headers,
          html: value.html,
          policy,
          rsc: value.rscData ? new TextDecoder().decode(value.rscData) : undefined,
          status: value.status,
        },
      ]),
    );
  }

  it("stores a page's notFound() that rejects the shell with its status", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(notFoundError),
      renderToReadableStream: () => createStream(["page-flight-with-digest"]),
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(404);
    // Stored with its status, the MISS is sent with the entry's policy, as
    // Next.js 16.4.6 sends a buffered entry (app-page-runtime.ts:2089-2109).
    expect(response.headers.get("cache-control")).toBe("s-maxage=60, stale-while-revalidate");
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    await expect(response.text()).resolves.toBe("page:404");
    await Promise.all(common.waitUntilPromises);

    const policy = { cacheControl: { revalidate: 60 }, tags: ["_N_T_/posts/post"] };
    expect(readStoredEntries(common.isrSet)).toEqual({
      "html:/posts/post": { html: "page:404", policy, status: 404 },
      "rsc:/posts/post": { html: "", policy, rsc: "page-flight-with-digest", status: 404 },
    });
  });

  it("stores a page's redirect() that rejects the shell with its status and location", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(redirectError),
      renderPageSpecialError: async (specialError) =>
        new Response(null, {
          headers: { Location: "/target" },
          status: specialError.statusCode,
        }),
      renderToReadableStream: () => createStream(["page-flight-with-digest"]),
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/target");
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    await expect(response.text()).resolves.toBe("");
    await Promise.all(common.waitUntilPromises);

    const policy = { cacheControl: { revalidate: 60 }, tags: ["_N_T_/posts/post"] };
    const headers = { location: "/target" };
    expect(readStoredEntries(common.isrSet)).toEqual({
      "html:/posts/post": { headers, html: "", policy, status: 307 },
      "rsc:/posts/post": { headers, html: "", policy, rsc: "page-flight-with-digest", status: 307 },
    });
  });

  // As in Next.js's build, a prerender writes the special error that escaped
  // the shell with its status and location. The render records it on the
  // prerender server's ctx, which marks the response for prerender.ts, with
  // the redirect's own location, not the one middleware merged into it.
  const recordPrerenderSpecialErrors = async (render: () => Promise<Response>) => {
    const markers: PrerenderSpecialErrorMarker[] = [];
    const ctx: ExecutionContextLike = {
      recordPrerenderSpecialError: (marker) => markers.push(marker),
      waitUntil() {},
    };
    return { markers, response: await runWithExecutionContext(ctx, render) };
  };

  it.each([
    { name: "notFound()", error: notFoundError, status: 404, headers: {}, body: "page:404" },
    {
      name: "redirect()",
      error: redirectError,
      status: 307,
      headers: { location: "/target" },
      body: "",
    },
  ])(
    "prerenders a page's $name that rejects the shell with its status",
    async ({ error, status, headers, body }) => {
      const common = createCommonOptions();

      const { markers, response } = await recordPrerenderSpecialErrors(() =>
        renderAppPageLifecycle({
          ...common.options,
          isPrerender: true,
          isProduction: true,
          loadSsrHandler: shellRejectingSsrHandler(error),
          renderPageSpecialError: async (specialError) =>
            new Response(
              specialError.kind === "redirect" ? null : `page:${specialError.statusCode}`,
              {
                headers: { Location: "/middleware-location" },
                status: specialError.statusCode,
              },
            ),
          renderToReadableStream: () => createStream(["page-flight-with-digest"]),
          revalidateSeconds: 60,
        }),
      );

      expect(response.status).toBe(status);
      expect(markers).toEqual([{ headers, status }]);
      expect(response.headers.get("cache-control")).toContain("s-maxage=60");
      expect(response.headers.get(NEXT_CACHE_TAGS_HEADER)).toBe("_N_T_/posts/post");
      await expect(response.text()).resolves.toBe(body);
      await Promise.all(common.waitUntilPromises);
      expect(common.isrSet).not.toHaveBeenCalled();
    },
  );

  // As in Next.js's static generation, the shell's special error isn't the
  // only one that decides the status: a redirect wins over an access fallback,
  // and within each the first error the document reported wins. The response
  // is still the shell error's own document.
  // Ported from Next.js: test/e2e/prerendered-http-status-codes/index.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/prerendered-http-status-codes/index.test.ts
  const unauthorizedError = Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;401"), {
    digest: "NEXT_HTTP_ERROR_FALLBACK;401",
  });
  const secondRedirectError = Object.assign(new Error("NEXT_REDIRECT"), {
    digest: "NEXT_REDIRECT;replace;/second;308;",
  });
  function shellRejectingAfterCaughtSsrHandler(caught: unknown, shellError: unknown) {
    return async () => ({
      async handleSsr(
        _rscStream: ReadableStream<Uint8Array>,
        _navContext: unknown,
        _fontData: unknown,
        options?: {
          sideStream?: ReadableStream<Uint8Array>;
          capturedRscDataRef?: { value: Promise<ArrayBuffer> | null };
          onSsrError?: (error: unknown) => unknown;
        },
      ): Promise<ReadableStream<Uint8Array>> {
        if (options?.capturedRscDataRef && options.sideStream) {
          options.capturedRscDataRef.value = new Response(options.sideStream).arrayBuffer();
        }
        // A Suspense boundary caught the first error, then the second
        // rejected the shell. React reports both.
        options?.onSsrError?.(caught);
        options?.onSsrError?.(shellError);
        throw shellError;
      },
    });
  }
  const renderSpecialErrorDocument = async (specialError: {
    kind: string;
    statusCode: number;
  }): Promise<Response> =>
    specialError.kind === "redirect"
      ? new Response(null, { headers: { Location: "/second" }, status: specialError.statusCode })
      : new Response(`page:${specialError.statusCode}`, { status: specialError.statusCode });
  const shellPrecedenceCases = [
    {
      name: "notFound() before unauthorized()",
      caught: notFoundError,
      shellError: unauthorizedError,
      status: 404,
      headers: undefined,
      body: "page:401",
    },
    {
      name: "redirect() before notFound()",
      caught: redirectError,
      shellError: notFoundError,
      status: 307,
      headers: { location: "/target" },
      body: "page:404",
    },
    {
      name: "redirect() before permanentRedirect()",
      caught: redirectError,
      shellError: secondRedirectError,
      status: 307,
      headers: { location: "/target" },
      body: "",
    },
    {
      name: "notFound() before permanentRedirect()",
      caught: notFoundError,
      shellError: secondRedirectError,
      status: 308,
      headers: { location: "/second" },
      body: "",
    },
  ];

  it.each(shellPrecedenceCases)(
    "stores the winning status of a caught $name rejecting the shell",
    async ({ caught, shellError, status, headers, body }) => {
      const common = createCommonOptions();

      const response = await renderAppPageLifecycle({
        ...common.options,
        isProduction: true,
        loadSsrHandler: shellRejectingAfterCaughtSsrHandler(caught, shellError),
        renderPageSpecialError: renderSpecialErrorDocument,
        renderToReadableStream: () => createStream(["page-flight-with-digest"]),
        revalidateSeconds: 60,
      });

      expect(response.status).toBe(status);
      expect(response.headers.get("location")).toBe(headers?.location ?? null);
      await expect(response.text()).resolves.toBe(body);
      await Promise.all(common.waitUntilPromises);

      const policy = { cacheControl: { revalidate: 60 }, tags: ["_N_T_/posts/post"] };
      expect(readStoredEntries(common.isrSet)).toEqual({
        "html:/posts/post": { headers, html: body, policy, status },
        "rsc:/posts/post": { headers, html: "", policy, rsc: "page-flight-with-digest", status },
      });
    },
  );

  it.each(shellPrecedenceCases)(
    "prerenders the winning status of a caught $name rejecting the shell",
    async ({ caught, shellError, status, headers, body }) => {
      const common = createCommonOptions();

      const { markers, response } = await recordPrerenderSpecialErrors(() =>
        renderAppPageLifecycle({
          ...common.options,
          isPrerender: true,
          isProduction: true,
          loadSsrHandler: shellRejectingAfterCaughtSsrHandler(caught, shellError),
          renderPageSpecialError: renderSpecialErrorDocument,
          renderToReadableStream: () => createStream(["page-flight-with-digest"]),
          revalidateSeconds: 60,
        }),
      );

      expect(response.status).toBe(status);
      expect(markers).toEqual([{ headers: headers ?? {}, status }]);
      expect(response.headers.get("location")).toBe(headers?.location ?? null);
      await expect(response.text()).resolves.toBe(body);
    },
  );

  // A render that isn't a static one, as in dev, sends the shell error's own
  // status, as Next.js's request-time render does.
  it("sends the shell's special error's status from a dev render", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: false,
      loadSsrHandler: shellRejectingAfterCaughtSsrHandler(notFoundError, unauthorizedError),
      renderPageSpecialError: renderSpecialErrorDocument,
      renderToReadableStream: () => createStream(["page-flight-with-digest"]),
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe("page:401");
  });

  // A static prerender renders its document whole, so a special error that
  // a Suspense boundary caught sets its status, as in Next.js's build. A
  // speculative prerender waits for its document too, unless it turns dynamic.
  // Ported from Next.js: test/e2e/prerendered-http-status-codes/index.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/prerendered-http-status-codes/index.test.ts
  it.each([
    { name: "notFound()", error: notFoundError, status: 404, headers: {}, speculative: false },
    {
      name: "redirect()",
      error: redirectError,
      status: 307,
      headers: { location: "/target" },
      speculative: false,
    },
    { name: "notFound()", error: notFoundError, status: 404, headers: {}, speculative: true },
  ])(
    "prerenders a $name a Suspense boundary caught with its status (speculative: $speculative)",
    async ({ error, status, headers, speculative }) => {
      const common = createCommonOptions();

      const { markers, response } = await recordPrerenderSpecialErrors(() =>
        renderAppPageLifecycle({
          ...common.options,
          isPrerender: true,
          isProduction: true,
          isSpeculativePrerender: speculative,
          loadSsrHandler: async () => ({
            async handleSsr(_rscStream, _navigationContext, _fontData, ssrOptions) {
              ssrOptions?.onSsrError?.(error);
              return createStream(["<html>layout and fallback</html>"]);
            },
          }),
          renderToReadableStream: () => createStream(["page-flight-with-digest"]),
          revalidateSeconds: 60,
        }),
      );

      expect(response.status).toBe(status);
      expect(response.headers.get("location")).toBe(headers.location ?? null);
      expect(markers).toEqual([{ headers, status }]);
      expect(response.headers.get("cache-control")).toContain("s-maxage=60");
      await expect(response.text()).resolves.toBe("<html>layout and fallback</html>");
      expect(common.renderPageSpecialError).not.toHaveBeenCalled();
    },
  );

  // As on a redirect that rejects the shell, middleware's own Location stays
  // on the response, and the prerender writes the redirect's.
  it("keeps middleware's Location on a prerender whose Suspense boundary caught a redirect()", async () => {
    const common = createCommonOptions();

    const { markers, response } = await recordPrerenderSpecialErrors(() =>
      renderAppPageLifecycle({
        ...common.options,
        isPrerender: true,
        isProduction: true,
        loadSsrHandler: async () => ({
          async handleSsr(_rscStream, _navigationContext, _fontData, ssrOptions) {
            ssrOptions?.onSsrError?.(redirectError);
            return createStream(["<html>layout and fallback</html>"]);
          },
        }),
        middlewareContext: {
          headers: new Headers({ location: "/middleware-location" }),
          status: null,
        },
        renderToReadableStream: () => createStream(["page-flight-with-digest"]),
        revalidateSeconds: 60,
      }),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/middleware-location");
    expect(markers).toEqual([{ headers: { location: "/target" }, status: 307 }]);
    await response.text();
  });

  it("prerenders a page that turns dynamic after a Suspense boundary caught its notFound() as a 200", async () => {
    const common = createCommonOptions();
    let dynamicUsed = false;

    const { markers, response } = await recordPrerenderSpecialErrors(() =>
      renderAppPageLifecycle({
        ...common.options,
        consumeDynamicUsage: () => dynamicUsed,
        isPrerender: true,
        isProduction: true,
        loadSsrHandler: async () => ({
          async handleSsr(_rscStream, _navigationContext, _fontData, ssrOptions) {
            ssrOptions?.onSsrError?.(notFoundError);
            dynamicUsed = true;
            return createStream(["<html>layout and fallback</html>"]);
          },
        }),
        peekDynamicUsage: () => dynamicUsed,
        renderToReadableStream: () => createStream(["page-flight-with-digest"]),
        revalidateSeconds: 60,
      }),
    );

    expect(response.status).toBe(200);
    expect(markers).toEqual([]);
    expect(response.headers.get("cache-control")).toContain("no-store");
    await response.text();
  });

  // The boundary renders as its document streams, so its tagged fetches and
  // cacheLife() are known only once the document has been read.
  it("prerenders a notFound() boundary's tags and cacheLife", async () => {
    const common = createCommonOptions();
    const tags = ["_N_T_/posts/post"];
    let requestCacheLife: { revalidate: number } | null = null;

    const response = await renderAppPageLifecycle({
      ...common.options,
      getPageTags: () => [...tags],
      getRequestCacheLife: () => requestCacheLife,
      isPrerender: true,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(notFoundError),
      peekRequestCacheLife: () => requestCacheLife,
      renderPageSpecialError: async (specialError) =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                tags.push("boundary-tag");
                requestCacheLife = { revalidate: 30 };
                controller.enqueue(new TextEncoder().encode("page:404"));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          { status: specialError.statusCode },
        ),
      renderToReadableStream: () => createStream(["page-flight-with-digest"]),
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(404);
    expect(response.headers.get(NEXT_CACHE_TAGS_HEADER)).toBe("_N_T_/posts/post,boundary-tag");
    expect(response.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER)).toBe('{"revalidate":30}');
    await expect(response.text()).resolves.toBe("page:404");
  });

  // As Next.js's build does, a route without segment config writes its
  // special error too.
  it("marks a special error from a speculative prerender", async () => {
    const common = createCommonOptions();

    const { markers, response } = await recordPrerenderSpecialErrors(() =>
      renderAppPageLifecycle({
        ...common.options,
        isPrerender: true,
        isProduction: true,
        isSpeculativePrerender: true,
        loadSsrHandler: shellRejectingSsrHandler(notFoundError),
        renderToReadableStream: () => createStream(["page-flight-with-digest"]),
      }),
    );

    expect(response.status).toBe(404);
    expect(markers).toEqual([{ headers: {}, status: 404 }]);
    await response.text();
  });

  it("prerenders a special error whose page reads a dynamic API after its shell rejected as no-store", async () => {
    const common = createCommonOptions();
    let dynamicUsed = false;

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage: () => dynamicUsed,
      isPrerender: true,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(notFoundError),
      peekDynamicUsage: () => dynamicUsed,
      renderToReadableStream: () =>
        lateFlightStream(() => {
          dynamicUsed = true;
        }),
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toContain("no-store");
    await response.text();
  });

  // Below a loading boundary the shell renders. Next.js renders a static page
  // whole before it answers, and stores the document with the digest and the
  // page's RSC payload beside it with the error's status. A streamed miss has
  // sent its 200, but stores that status.
  // Ported from Next.js: test/e2e/prerendered-http-status-codes/index.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/prerendered-http-status-codes/index.test.ts
  it.each([
    { name: "notFound()", error: notFoundError, status: 404, headers: undefined },
    { name: "redirect()", error: redirectError, status: 307, headers: { location: "/target" } },
  ])(
    "stores a $name a Suspense boundary caught with its status",
    async ({ error, status, headers }) => {
      const common = createCommonOptions();
      let capturedOnError: ((error: unknown, ...args: unknown[]) => void) | null = null;

      const response = await renderAppPageLifecycle({
        ...common.options,
        isProduction: true,
        loadSsrHandler: async () => ({
          // The SSR handler captures the page's Flight payload for the store.
          async handleSsr(_rscStream, _navigationContext, _fontData, ssrOptions) {
            capturedOnError?.(error, null, null);
            ssrOptions?.onSsrError?.(error);
            if (ssrOptions?.capturedRscDataRef && ssrOptions.sideStream) {
              ssrOptions.capturedRscDataRef.value = new Response(
                ssrOptions.sideStream,
              ).arrayBuffer();
            }
            return {
              htmlStream: createStream(["<html>loading</html>"]),
              metadataReady: Promise.resolve(),
              capturedRscData: ssrOptions?.capturedRscDataRef?.value ?? null,
            };
          },
        }),
        renderToReadableStream(_element, opts) {
          capturedOnError = opts.onError;
          return createStream(["page-flight-with-digest"]);
        },
        revalidateSeconds: 60,
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-vinext-cache")).toBe("MISS");
      await expect(response.text()).resolves.toBe("<html>loading</html>");
      await Promise.all(common.waitUntilPromises);
      expect(common.renderPageSpecialError).not.toHaveBeenCalled();
      const policy = { cacheControl: { revalidate: 60 }, tags: ["_N_T_/posts/post"] };
      expect(readStoredEntries(common.isrSet)).toEqual({
        "html:/posts/post": { headers, html: "<html>loading</html>", policy, status },
        "rsc:/posts/post": { headers, html: "", policy, rsc: "page-flight-with-digest", status },
      });
    },
  );

  it("streams a special error a Suspense boundary caught on a force-dynamic page as a 200", async () => {
    const common = createCommonOptions();
    let capturedOnError: ((error: unknown, ...args: unknown[]) => void) | null = null;

    const response = await renderAppPageLifecycle({
      ...common.options,
      isForceDynamic: true,
      isProduction: true,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, ssrOptions) {
          capturedOnError?.(redirectError, null, null);
          ssrOptions?.onSsrError?.(redirectError);
          return createStream(["<html>loading</html>"]);
        },
      }),
      renderToReadableStream(_element, opts) {
        capturedOnError = opts.onError;
        return createStream(["page-flight-with-digest"]);
      },
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    await expect(response.text()).resolves.toBe("<html>loading</html>");
    await Promise.all(common.waitUntilPromises);
    expect(common.renderPageSpecialError).not.toHaveBeenCalled();
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("does not store a special error from a force-dynamic page", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isForceDynamic: true,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(notFoundError),
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("does not store a special error from a render that used a dynamic API", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage: () => true,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(notFoundError),
      peekDynamicUsage: () => true,
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("renders the special-error document as a cache candidate", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isCacheCandidate: true,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(notFoundError),
      revalidateSeconds: 60,
    });
    await response.text();

    expect(common.renderPageSpecialError).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 404 }),
      { isCacheCandidate: true },
    );
  });

  // A root layout's `<Suspense><Session /></Suspense>` doing
  // `await fetch(); await cookies()` reads cookies() after the page's shell
  // rejected, and after a redirect's response cleared the request context.
  function lateFlightStream(onLateRead: () => void) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("page-flight-with-digest"));
        setTimeout(() => {
          onLateRead();
          controller.close();
        }, 5);
      },
    });
  }

  it("does not store a redirect whose page reads a dynamic API after its shell rejected", async () => {
    const common = createCommonOptions();
    let requestContextCleared = false;
    let dynamicUsed = false;

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage: () => dynamicUsed,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(redirectError),
      peekDynamicUsage: () => dynamicUsed,
      renderPageSpecialError: async (specialError) => {
        requestContextCleared = true;
        return new Response(null, {
          headers: { Location: "/target" },
          status: specialError.statusCode,
        });
      },
      renderToReadableStream: () =>
        lateFlightStream(() => {
          // Without a request context, cookies() rejects instead.
          if (!requestContextCleared) dynamicUsed = true;
        }),
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(307);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(dynamicUsed).toBe(true);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("stores the fetch tags and cacheLife the page resolves after its shell rejected", async () => {
    const common = createCommonOptions();
    let flightEnded = false;

    const response = await renderAppPageLifecycle({
      ...common.options,
      getPageTags: () => (flightEnded ? ["_N_T_/posts/post", "late"] : ["_N_T_/posts/post"]),
      getRequestCacheLife: () => (flightEnded ? { revalidate: 30 } : null),
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(notFoundError),
      renderToReadableStream: () =>
        lateFlightStream(() => {
          flightEnded = true;
        }),
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(404);
    await response.text();
    await Promise.all(common.waitUntilPromises);
    const policy = { cacheControl: { revalidate: 30 }, tags: ["_N_T_/posts/post", "late"] };
    expect(readStoredEntries(common.isrSet)).toEqual({
      "html:/posts/post": { html: "page:404", policy, status: 404 },
      "rsc:/posts/post": { html: "", policy, rsc: "page-flight-with-digest", status: 404 },
    });
  });

  it("sends a special error that SSR alone made dynamic as uncacheable", async () => {
    // SSR's child scope reaches only the render's dynamic latch, which the
    // early policy doesn't read.
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage: () => true,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(notFoundError),
      peekDynamicUsage: () => false,
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it('stores the empty location of a redirect("")', async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(
        Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;;307;" }),
      ),
      renderPageSpecialError: async (specialError) =>
        new Response(null, { headers: { Location: "" }, status: specialError.statusCode }),
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(307);
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet.mock.calls.map(([key, value]) => [key, value.headers])).toEqual([
      ["html:/posts/post", { location: "" }],
      ["rsc:/posts/post", { location: "" }],
    ]);
  });

  it("stores only the renderer's Link when middleware also sets one", async () => {
    const common = createCommonOptions();
    const frameworkLink = "</font.woff2>; rel=preload";

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(notFoundError),
      middlewareContext: { headers: new Headers({ link: "</mw.css>; rel=preload" }), status: null },
      renderPageSpecialError: async (specialError) => {
        // The fallback merges middleware's Link before the renderer's.
        const fallback = new Response("page:404", {
          headers: { link: `</mw.css>; rel=preload, ${frameworkLink}` },
          status: specialError.statusCode,
        });
        markFrameworkLinkHeaders(fallback.headers, frameworkLink);
        return fallback;
      },
      revalidateSeconds: 60,
    });

    expect(response.headers.get("link")).toBe(`</mw.css>; rel=preload, ${frameworkLink}`);
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet.mock.calls.map(([key, value]) => [key, value.headers])).toEqual([
      ["html:/posts/post", { link: frameworkLink }],
      ["rsc:/posts/post", undefined],
    ]);
  });

  it("stores the redirect's own location, not middleware's", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      basePath: "/base",
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(redirectError),
      middlewareContext: { headers: new Headers({ location: "/from-middleware" }), status: null },
      // Middleware's headers merge after the redirect's own Location.
      renderPageSpecialError: async (specialError) =>
        new Response(null, {
          headers: { Location: "/from-middleware" },
          status: specialError.statusCode,
        }),
      revalidateSeconds: 60,
    });

    expect(response.headers.get("location")).toBe("/from-middleware");
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet.mock.calls.map(([key, value]) => [key, value.headers])).toEqual([
      ["html:/posts/post", { location: "/base/target" }],
      ["rsc:/posts/post", { location: "/base/target" }],
    ]);
  });

  it("stores generateMetadata()'s special error that rejects the shell with its status", async () => {
    // As in Next.js, an html-limited bot blocks on metadata, so the error
    // rejects the shell, and the render is stored as a 404 for everyone.
    const common = createCommonOptions();
    const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
    const metadataNotFoundError = Object.assign(new Error(digest), {
      digest,
      [Symbol.for("vinext.appPage.metadataError")]: true,
    });

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      // The shell rejects with SSR's copy of the error, decoded from its
      // Flight digest, without the server-side metadata marker.
      loadSsrHandler: shellRejectingSsrHandler(Object.assign(new Error(digest), { digest })),
      renderToReadableStream(_element, { onError }) {
        onError(metadataNotFoundError, undefined, undefined);
        return createStream(["page-flight-with-digest"]);
      },
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet.mock.calls.map(([key, value]) => [key, value.status])).toEqual([
      ["html:/posts/post", 404],
      ["rsc:/posts/post", 404],
    ]);
  });

  it("keeps the request context for the page's render after generateMetadata()'s redirect", async () => {
    const common = createCommonOptions();
    const digest = "NEXT_REDIRECT;replace;/target;307;";
    let requestContextCleared = false;
    let lateReadSawContext: boolean | null = null;

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(Object.assign(new Error(digest), { digest })),
      renderPageSpecialError: async (specialError) => {
        // The special-error response clears the request context.
        requestContextCleared = true;
        return new Response(null, {
          headers: { Location: "/target" },
          status: specialError.statusCode,
        });
      },
      renderToReadableStream(_element, { onError }) {
        onError(
          Object.assign(new Error(digest), {
            digest,
            [Symbol.for("vinext.appPage.metadataError")]: true,
          }),
          undefined,
          undefined,
        );
        // A sibling server component reads headers() after the shell rejected.
        return lateFlightStream(() => {
          lateReadSawContext = !requestContextCleared;
        });
      },
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(307);
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(lateReadSawContext).toBe(true);
    // As in Next.js, it's stored like the page's redirect.
    expect(common.isrSet.mock.calls.map(([key, value]) => [key, value.status])).toEqual([
      ["html:/posts/post", 307],
      ["rsc:/posts/post", 307],
    ]);
  });

  it("does not store a response the boundary replaced", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      loadSsrHandler: shellRejectingSsrHandler(notFoundError),
      renderPageSpecialError: async () => new Response("boundary failed", { status: 500 }),
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(500);
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  describe("on an RSC request", () => {
    // Next.js renders HTML beside RSC for an ISR entry, so an RSC-first miss
    // stores the status its document's shell gives it, as an HTML miss does.
    // vinext renders that shell from the captured payload.
    async function renderRscMiss(options: {
      flightError: unknown;
      handleSsr: (...args: unknown[]) => Promise<ReadableStream<Uint8Array>>;
      isForceStatic?: boolean;
    }) {
      const common = createCommonOptions();
      const handleSsr = vi.fn(options.handleSsr);
      const response = await renderAppPageLifecycle({
        ...common.options,
        isForceStatic: options.isForceStatic ?? false,
        isProduction: true,
        isRscRequest: true,
        loadSsrHandler: async () => ({ handleSsr }),
        renderToReadableStream(_element, { onError }) {
          onError(options.flightError, undefined, undefined);
          return createStream(["page-flight-with-digest"]);
        },
        revalidateSeconds: 60,
      });
      return { common, handleSsr, response };
    }

    const policy = { cacheControl: { revalidate: 60 }, tags: ["_N_T_/posts/post"] };

    it("stores a notFound() that rejects the shell with its status", async () => {
      const { common, handleSsr, response } = await renderRscMiss({
        flightError: notFoundError,
        handleSsr: async () => {
          throw notFoundError;
        },
      });

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe("page-flight-with-digest");
      await Promise.all(common.waitUntilPromises);
      expect(handleSsr).toHaveBeenCalledOnce();
      expect(handleSsr.mock.calls[0]?.[3]).toMatchObject({ isStaticGeneration: true });
      expect(readStoredEntries(common.isrSet)).toEqual({
        "rsc:/posts/post": { html: "", policy, rsc: "page-flight-with-digest", status: 404 },
      });
    });

    // As the HTML render does, the shell keeps force-static's exemption, so a
    // client component that reads useSearchParams() doesn't bail out.
    it("renders a force-static page's shell as force-static", async () => {
      const { common, response } = await renderRscMiss({
        flightError: notFoundError,
        handleSsr: async (...args) => {
          const ssrOptions = args[3] as { isForceStatic?: boolean };
          if (ssrOptions.isForceStatic !== true) throw new Error("Bail out to client rendering");
          throw notFoundError;
        },
        isForceStatic: true,
      });

      await response.text();
      await Promise.all(common.waitUntilPromises);
      expect(readStoredEntries(common.isrSet)).toEqual({
        "rsc:/posts/post": { html: "", policy, rsc: "page-flight-with-digest", status: 404 },
      });
    });

    it("stores a forbidden() that rejects the shell with its status", async () => {
      const forbiddenError = Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;403"), {
        digest: "NEXT_HTTP_ERROR_FALLBACK;403",
      });
      const { common, response } = await renderRscMiss({
        flightError: forbiddenError,
        handleSsr: async () => {
          throw forbiddenError;
        },
      });

      await response.text();
      await Promise.all(common.waitUntilPromises);
      expect(readStoredEntries(common.isrSet)).toEqual({
        "rsc:/posts/post": { html: "", policy, rsc: "page-flight-with-digest", status: 403 },
      });
    });

    it("stores a redirect() that rejects the shell with its status and location", async () => {
      const { common, response } = await renderRscMiss({
        flightError: redirectError,
        handleSsr: async () => {
          throw redirectError;
        },
      });

      await response.text();
      await Promise.all(common.waitUntilPromises);
      expect(readStoredEntries(common.isrSet)).toEqual({
        "rsc:/posts/post": {
          headers: { location: "/target" },
          html: "",
          policy,
          rsc: "page-flight-with-digest",
          status: 307,
        },
      });
    });

    // Ported from Next.js: test/e2e/prerendered-http-status-codes/index.test.ts
    // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/prerendered-http-status-codes/index.test.ts
    it("stores a special error a Suspense boundary caught with its status", async () => {
      const { common, response } = await renderRscMiss({
        flightError: notFoundError,
        handleSsr: async (...args) => {
          const ssrOptions = args[3] as { onSsrError: (error: unknown) => unknown };
          // The document renders whole: its Suspense boundary catches the
          // error after the shell.
          return new ReadableStream<Uint8Array>({
            pull(controller) {
              ssrOptions.onSsrError(notFoundError);
              controller.close();
            },
          });
        },
      });

      await response.text();
      await Promise.all(common.waitUntilPromises);
      expect(readStoredEntries(common.isrSet)).toEqual({
        "rsc:/posts/post": { html: "", policy, rsc: "page-flight-with-digest", status: 404 },
      });
    });

    it("does not store a render whose shell another error rejected", async () => {
      const { common, response } = await renderRscMiss({
        flightError: notFoundError,
        handleSsr: async () => {
          throw new Error("layout failed");
        },
      });

      await response.text();
      await Promise.all(common.waitUntilPromises);
      expect(common.isrSet).not.toHaveBeenCalled();
    });

    // An html-limited bot's RSC request blocks on metadata, so the error
    // rejects the shell. Next.js stores the 404 document beside the RSC
    // payload, but an RSC miss writes no document, and a later document
    // request that streams metadata would store a 200 beside a 404 payload.
    it("does not store generateMetadata()'s special error that rejects the shell", async () => {
      const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
      const { common, response } = await renderRscMiss({
        flightError: Object.assign(new Error(digest), {
          digest,
          [Symbol.for("vinext.appPage.metadataError")]: true,
        }),
        handleSsr: async () => {
          throw Object.assign(new Error(digest), { digest });
        },
      });

      await response.text();
      await Promise.all(common.waitUntilPromises);
      expect(common.isrSet).not.toHaveBeenCalled();
    });

    it("does not render the shell of a render without a special error", async () => {
      const common = createCommonOptions();

      const response = await renderAppPageLifecycle({
        ...common.options,
        isProduction: true,
        isRscRequest: true,
        revalidateSeconds: 60,
      });

      await response.text();
      await Promise.all(common.waitUntilPromises);
      expect(common.loadSsrHandler).not.toHaveBeenCalled();
      expect(readStoredEntries(common.isrSet)).toEqual({
        "rsc:/posts/post": { html: "", policy, rsc: "flight-data", status: 200 },
      });
    });
  });
});

// Next.js renders an ISR page at runtime as it does in `next build`, so a render
// that reports an error, even one a Suspense boundary caught, throws: Next
// answers with a 500 and stores nothing. vinext streams a live miss, so it
// keeps its 200, but stores nothing either.
// Ported from Next.js: packages/next/src/server/app-render/app-render.tsx
// (renderToHTMLOrFlightImpl's digestErrorsMap and ssrErrors checks)
describe("runtime ISR renders that report an error", () => {
  const encoder = new TextEncoder();
  type SsrOptions = {
    capturedRscDataRef?: { value: Promise<ArrayBuffer> | null };
    onSsrError?: (error: unknown) => unknown;
    sideStream?: ReadableStream<Uint8Array>;
  };

  // A render whose error, if it reports one, comes from a Suspense boundary
  // after the shell: only once the test calls `release()`. Its document closes
  // once it has read the whole Flight stream, as handleSsr's does.
  const lateRender = (reportsError: "flight" | "document" | false = "flight") => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const renderToReadableStream = (
      _element: unknown,
      options?: { onError?: (error: unknown, ...rest: unknown[]) => unknown },
    ) =>
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode("flight-data"));
          await released;
          if (reportsError === "flight") {
            options?.onError?.(new Error("suspended failure"), undefined, undefined);
          }
          controller.close();
        },
      });
    const loadSsrHandler = vi.fn(async () => ({
      async handleSsr(
        rscStream: ReadableStream<Uint8Array>,
        _navContext: unknown,
        _fontData: unknown,
        options?: SsrOptions,
      ) {
        if (options?.capturedRscDataRef && options.sideStream) {
          options.capturedRscDataRef.value = new Response(options.sideStream).arrayBuffer();
        }
        const flight = new Response(rscStream).arrayBuffer();
        return new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode("<html>"));
            await flight;
            // A client component's server-only error, inside Suspense.
            if (reportsError === "document") options?.onSsrError?.(new Error("client failure"));
            controller.enqueue(encoder.encode("page</html>"));
            controller.close();
          },
        });
      },
    }));
    return { loadSsrHandler, release, renderToReadableStream };
  };

  for (const isRscRequest of [false, true]) {
    // Next.js 16.4.6 buffers an SSG page's MISS until its entry is stored, so
    // an error a Suspense boundary reports after the shell still reaches the
    // response: the response cache entry carries it and the page answers a
    // 500 it never stores (build/templates/app-page-runtime.ts:1862, the
    // `'error' in cacheEntry` branch).
    it(`answers a live miss that reports an error with a 500 it never stores (${isRscRequest ? "RSC" : "HTML"})`, async () => {
      const render = async (reportsError: boolean) => {
        const common = createCommonOptions();
        const late = lateRender(reportsError && "flight");
        const responsePromise = renderAppPageLifecycle({
          ...common.options,
          isProduction: true,
          isRscRequest,
          loadSsrHandler: late.loadSsrHandler,
          renderToReadableStream: late.renderToReadableStream,
          revalidateSeconds: 60,
        });
        // The MISS waits for the whole render, so the error is released
        // while it waits.
        late.release();
        const response = await responsePromise;
        await response.arrayBuffer();
        await Promise.all(common.waitUntilPromises);
        return { isrSet: common.isrSet, response };
      };

      const failed = await render(true);
      expect(failed.response.status).toBe(500);
      expect(failed.isrSet).not.toHaveBeenCalled();
      // Only a build's prerender reads the marker.
      expect(failed.response.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
      expect((await render(false)).isrSet).toHaveBeenCalled();
    });
  }

  it.each([
    { name: "HTML", isRscRequest: false },
    { name: "RSC", isRscRequest: true },
    // The payload's own document renders beside it, and only it fails.
    { name: "RSC whose document", isRscRequest: true, reportsError: "document" as const },
    // An edge render without a revalidate export is evaluated, not written,
    // and never gets a lifetime, so only its refusal's reason is checked.
    { name: "edge HTML", isEdgeRuntime: true, isRscRequest: false, revalidateSeconds: null },
  ])(
    "never admits a live $name miss that reports an error to a CDN cache",
    async ({
      isEdgeRuntime,
      isRscRequest,
      reportsError = "flight" as const,
      revalidateSeconds = 60,
    }) => {
      const admit = async (reports: boolean, mode: "admit" | "probe" = "admit") => {
        const common = createCommonOptions();
        const late = lateRender(reports && reportsError);
        const state: RouteCacheabilityState = {
          captureDeadlineAt: Date.now() + 10_000,
          mode,
          route: { kind: "app-page", pattern: "/posts/[slug]" },
        };
        const executionContext: ExecutionContextLike = { waitUntil() {} };
        Reflect.set(executionContext, CACHEABILITY_REQUEST_STATE, state);
        const requestContext = createRequestContext({
          executionContext,
          headersContext: headersContextFromRequest(new Request("https://example.test/posts/post")),
        });
        const response = await runWithRequestContext(requestContext, () =>
          renderAppPageLifecycle({
            ...common.options,
            isCacheCandidate: reportsError === "document",
            isEdgeRuntime,
            isProduction: true,
            isRscRequest,
            loadSsrHandler: late.loadSsrHandler,
            renderToReadableStream: late.renderToReadableStream,
            revalidateSeconds,
          }),
        );
        late.release();
        await response.arrayBuffer();
        return state.completion;
      };

      await expect(admit(true)).resolves.toMatchObject({
        cacheable: false,
        reason: "render reported an error",
      });
      if (revalidateSeconds === null) return;
      await expect(admit(false)).resolves.toMatchObject({ cacheable: true });
      // The deploy probe classifies the route, not this one render.
      await expect(admit(true, "probe")).resolves.toMatchObject({ cacheable: true });
    },
  );

  it("never stores an RSC miss whose stored document reports an error", async () => {
    const render = async (reportsError: boolean) => {
      const common = createCommonOptions();
      const late = lateRender(reportsError && "document");
      const responsePromise = renderAppPageLifecycle({
        ...common.options,
        isCacheCandidate: true,
        isProduction: true,
        isRscRequest: true,
        loadSsrHandler: late.loadSsrHandler,
        renderToReadableStream: late.renderToReadableStream,
        revalidateSeconds: 60,
      });
      // The MISS waits for its store decision (Next.js 16.4.6 buffers an SSG
      // page's MISS), so the render is released while it waits.
      late.release();
      const response = await responsePromise;
      await response.text();
      await Promise.all(common.waitUntilPromises);
      // The document rendered to be stored beside the payload.
      expect(late.loadSsrHandler).toHaveBeenCalledOnce();
      return common.isrSet.mock.calls.map(([key]) => key);
    };

    await expect(render(true)).resolves.toEqual([]);
    // The document first: Next.js writes both parts as one entry
    // (server/response-cache/index.ts, v16.4.6).
    await expect(render(false)).resolves.toEqual(["html:/posts/post", "rsc:/posts/post"]);
  });

  // A render no client waits on is whole before it answers, so the error is
  // released while it waits.
  it("answers a render no client waits on with a 500 it never stores", async () => {
    const common = createCommonOptions();
    const late = lateRender();
    setTimeout(late.release, 10);

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      loadSsrHandler: late.loadSsrHandler,
      renderToReadableStream: late.renderToReadableStream,
      renderWholeDocument: true,
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(response.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("answers a render no client waits on that reports no error with its 200", async () => {
    const common = createCommonOptions();
    const late = lateRender(false);
    setTimeout(late.release, 10);

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      loadSsrHandler: late.loadSsrHandler,
      renderToReadableStream: late.renderToReadableStream,
      renderWholeDocument: true,
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(200);
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).toHaveBeenCalled();
  });

  // Its special error rejects the shell while a Suspense boundary of its
  // Flight render reports an error.
  it.each([
    { name: "notFound()", digest: "NEXT_NOT_FOUND", status: 404 },
    { name: "redirect()", digest: "NEXT_REDIRECT;replace;/target;307;", status: 307 },
  ])(
    "answers a render no client waits on whose $name escaped beside an error with its 500",
    async ({ digest, status }) => {
      const render = async (reportsError: boolean, turnsDynamic = false) => {
        const common = createCommonOptions();
        const late = lateRender(reportsError && "flight");
        setTimeout(late.release, 10);
        // The boundary reads cookies() only as its document streams.
        let boundaryUsedDynamicApi = false;
        const response = await renderAppPageLifecycle({
          ...common.options,
          consumeDynamicUsage: vi.fn(() => boundaryUsedDynamicApi),
          peekDynamicUsage: vi.fn(() => boundaryUsedDynamicApi),
          isProduction: true,
          loadSsrHandler: async () => ({
            async handleSsr(
              _rscStream: ReadableStream<Uint8Array>,
              _navContext: unknown,
              _fontData: unknown,
              options?: SsrOptions,
            ): Promise<ReadableStream<Uint8Array>> {
              if (options?.capturedRscDataRef && options.sideStream) {
                options.capturedRscDataRef.value = new Response(options.sideStream).arrayBuffer();
              }
              throw Object.assign(new Error(digest), { digest });
            },
          }),
          renderPageSpecialError: async (specialError) =>
            new Response(
              new ReadableStream<Uint8Array>({
                async start(controller) {
                  await new Promise((resolve) => setTimeout(resolve, 0));
                  if (turnsDynamic) boundaryUsedDynamicApi = true;
                  controller.enqueue(new TextEncoder().encode("page:special"));
                  controller.close();
                },
              }),
              {
                headers: specialError.kind === "redirect" ? { Location: "/target" } : {},
                status: specialError.statusCode,
              },
            ),
          renderToReadableStream: late.renderToReadableStream,
          renderWholeDocument: true,
          revalidateSeconds: 60,
        });
        await response.text();
        await Promise.all(common.waitUntilPromises);
        return {
          cacheControl: response.headers.get("cache-control"),
          location: response.headers.get("location"),
          status: response.status,
          stored: common.isrSet.mock.calls.length,
        };
      };

      await expect(render(true)).resolves.toEqual({
        cacheControl: "private, no-cache, no-store, max-age=0, must-revalidate",
        location: null,
        status: 500,
        stored: 0,
      });
      await expect(render(false)).resolves.toMatchObject({ status, stored: 2 });
      // As in `next build`, a render that turned dynamic doesn't fail on its error.
      await expect(render(true, true)).resolves.toMatchObject({ status, stored: 0 });
    },
  );

  // As in `next build`, a render that turned dynamic doesn't fail on its error.
  it("keeps the 200 of a render no client waits on when it turned dynamic", async () => {
    const common = createCommonOptions();
    const late = lateRender();
    setTimeout(late.release, 10);

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage: vi.fn(() => true),
      isProduction: true,
      loadSsrHandler: late.loadSsrHandler,
      renderToReadableStream: late.renderToReadableStream,
      renderWholeDocument: true,
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(200);
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).not.toHaveBeenCalled();
  });

  it("stores a render whose only error is a navigation signal", async () => {
    const common = createCommonOptions();
    const notFoundError = Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), {
      digest: "NEXT_HTTP_ERROR_FALLBACK;404",
    });

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      renderToReadableStream(_element, options) {
        options?.onError?.(notFoundError, undefined, undefined);
        return createStream(["flight-data"]);
      },
      revalidateSeconds: 60,
    });

    expect(response.status).toBe(200);
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).toHaveBeenCalled();
  });
});

describe("routes that are not statically generated", () => {
  // Next.js classifies a dynamic-segment route without generateStaticParams as
  // dynamic (ƒ). A page-level "use cache" + cacheLife still reuses its data
  // cache entry, but the page is sent `private, no-store` and never stored.
  for (const isRscRequest of [false, true]) {
    it(`never stores a cacheLife-only render (${isRscRequest ? "RSC" : "HTML"})`, async () => {
      const common = createCommonOptions();

      const response = await renderAppPageLifecycle({
        ...common.options,
        getRequestCacheLife() {
          return { revalidate: 60 };
        },
        isProduction: true,
        isRscRequest,
        isStaticEligible: false,
        revalidateSeconds: null,
      });

      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("x-vinext-cache")).toBeNull();
      await response.arrayBuffer();
      await Promise.all(common.waitUntilPromises);
      expect(common.isrSet).not.toHaveBeenCalled();
    });
  }

  it("never stores a render with a revalidate export", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      isStaticEligible: false,
      revalidateSeconds: 60,
    });

    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet).not.toHaveBeenCalled();
  });
});

describe("static routes under the default revalidate = false", () => {
  // Next.js defaults every static or SSG route to `revalidate = false` and
  // stores both the HTML and RSC payload from one render. A cacheLife that
  // resolves while streaming still lowers the stored lifetime.
  const STATIC_CACHE_CONTROL = "s-maxage=31536000, stale-while-revalidate";

  it("stores HTML and RSC indefinitely when no cacheLife resolves", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      revalidateSeconds: Infinity,
    });

    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet.mock.calls.map(([key, , policy]) => [key, policy.cacheControl])).toEqual([
      ["html:/posts/post", { revalidate: Infinity }],
      ["rsc:/posts/post", { revalidate: Infinity }],
    ]);
  });

  // In a Next.js 16.2.7 build, a static page whose only fetch is force-cache,
  // `revalidate: false` or tags-only keeps `initialRevalidateSeconds: false`;
  // only a numeric fetch revalidate gives it a finite lifetime.
  it.each<{ name: string; init: RequestInit; revalidate: number }>([
    { name: "force-cache", init: { cache: "force-cache" }, revalidate: Infinity },
    { name: "revalidate: false", init: { next: { revalidate: false } }, revalidate: Infinity },
    { name: "tags only", init: { next: { tags: ["page-data"] } }, revalidate: Infinity },
    { name: "revalidate: 60", init: { next: { revalidate: 60 } }, revalidate: 60 },
  ])(
    "stores the lifetime a cached fetch with $name gives the page",
    async ({ init, revalidate }) => {
      const common = createCommonOptions();
      const cleanupFetchCache = withFetchCache();
      setCacheHandler(new MemoryCacheHandler());
      try {
        await runWithRequestContext(createRequestContext(), async () => {
          setCurrentFetchRevalidate(Infinity);
          // The page's data fetch, resolved before its render reads the lifetime.
          await (await fetch("data:text/plain,page-data", init)).text();
          const response = await renderAppPageLifecycle({
            ...common.options,
            getRequestCacheLife: _consumeRequestScopedCacheLife,
            isProduction: true,
            peekRequestCacheLife: _peekRequestScopedCacheLife,
            revalidateSeconds: Infinity,
          });
          await response.text();
          await Promise.all(common.waitUntilPromises);
        });
      } finally {
        cleanupFetchCache();
      }

      expect(common.isrSet.mock.calls.map(([key, , policy]) => [key, policy.cacheControl])).toEqual(
        [
          ["html:/posts/post", { revalidate }],
          ["rsc:/posts/post", { revalidate }],
        ],
      );
    },
  );

  // Next.js pairs expireTime only with a finite revalidate, so the default
  // keeps no expire of its own unless a cacheLife sets one.
  // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/index.ts#L3035-L3058
  it("does not store the route expireTime with the indefinite lifetime", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      expireSeconds: 31_536_000,
      isProduction: true,
      revalidateSeconds: Infinity,
    });

    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet.mock.calls.map(([key, , policy]) => [key, policy.cacheControl])).toEqual([
      ["html:/posts/post", { revalidate: Infinity }],
      ["rsc:/posts/post", { revalidate: Infinity }],
    ]);
  });

  it("keeps a cacheLife expire with the indefinite lifetime", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      expireSeconds: 31_536_000,
      getRequestCacheLife() {
        return { expire: 600 };
      },
      isProduction: true,
      revalidateSeconds: Infinity,
    });

    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet.mock.calls.map(([key, , policy]) => [key, policy.cacheControl])).toEqual([
      ["html:/posts/post", { revalidate: Infinity, expire: 600 }],
      ["rsc:/posts/post", { revalidate: Infinity, expire: 600 }],
    ]);
  });

  it("pairs the route expireTime with a cacheLife that makes the lifetime finite", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      expireSeconds: 31_536_000,
      getRequestCacheLife() {
        return { revalidate: 60 };
      },
      isProduction: true,
      revalidateSeconds: Infinity,
    });

    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet.mock.calls.map(([key, , policy]) => [key, policy.cacheControl])).toEqual([
      ["html:/posts/post", { revalidate: 60, expire: 31_536_000 }],
      ["rsc:/posts/post", { revalidate: 60, expire: 31_536_000 }],
    ]);
  });

  it("lowers the stored lifetime to a cacheLife resolved after headers", async () => {
    const common = createCommonOptions();
    let requestCacheLife: { revalidate: number; expire: number } | null = null;

    const response = await renderAppPageLifecycle({
      ...common.options,
      getRequestCacheLife() {
        return requestCacheLife;
      },
      isProduction: true,
      renderToReadableStream() {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              // Resolves below a Suspense boundary, after headers were sent.
              requestCacheLife = { revalidate: 60, expire: 600 };
              controller.close();
              return;
            }
            sent = true;
            controller.enqueue(new TextEncoder().encode("flight"));
          },
        });
      },
      revalidateSeconds: Infinity,
    });

    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    await response.text();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet.mock.calls.map(([key, , policy]) => [key, policy.cacheControl])).toEqual([
      ["html:/posts/post", { revalidate: 60, expire: 600 }],
      ["rsc:/posts/post", { revalidate: 60, expire: 600 }],
    ]);
  });

  it("stores an RSC-only miss with the cacheLife lifetime", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      getRequestCacheLife() {
        return { revalidate: 60 };
      },
      isProduction: true,
      isRscRequest: true,
      revalidateSeconds: Infinity,
    });

    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    await response.arrayBuffer();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet.mock.calls.map(([key, , policy]) => [key, policy.cacheControl])).toEqual([
      ["rsc:/posts/post", { revalidate: 60 }],
    ]);
  });

  // Next.js 16.4.6 buffers an SSG page's MISS until its entry is stored, so
  // the render can no longer turn dynamic when headers go out, and a
  // `revalidate = false` entry is sent with the one-year policy
  // (build/templates/app-page-runtime.ts:2089-2117, CACHE_ONE_YEAR_SECONDS).
  it("sends static headers on an RSC miss only once its entry is stored", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isProduction: true,
      isRscRequest: true,
      revalidateSeconds: Infinity,
    });

    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    expect(response.headers.get("cache-control")).toBe(STATIC_CACHE_CONTROL);
    await response.arrayBuffer();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet.mock.calls.map(([key]) => key)).toEqual(["rsc:/posts/post"]);
  });

  // The literal route and the `[]` generateStaticParams route both render
  // with revalidate = false. A cacheLife can still lower that lifetime after
  // headers, so the client bounds its reuse, as it does for a route without a
  // revalidate source.
  it("marks the RSC stale time pending", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeDynamicUsage: vi.fn(() => false),
      dynamicStaleTimeSeconds: 60,
      isProduction: true,
      isRscRequest: true,
      revalidateSeconds: Infinity,
    });

    expect(response.headers.get(VINEXT_STALE_TIME_PENDING_HEADER)).toBe("1");
    expect(response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBeNull();
    await response.arrayBuffer();
    await Promise.all(common.waitUntilPromises);
    expect(common.isrSet.mock.calls.map(([key]) => key)).toEqual(["rsc:/posts/post"]);
  });

  it("keeps STATIC RSC headers for force-static routes", async () => {
    const common = createCommonOptions();

    const response = await renderAppPageLifecycle({
      ...common.options,
      isForceStatic: true,
      isProduction: true,
      isRscRequest: true,
      revalidateSeconds: Infinity,
    });

    expect(response.headers.get("cache-control")).toBe(STATIC_CACHE_CONTROL);
    expect(response.headers.get("x-vinext-cache")).toBe("STATIC");
    await response.arrayBuffer();
  });
});

describe("createRuntimePayloadMetadata", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("resolves a runtime prefetch's sorted vary params and floored stale time on finish, like Next.js", async () => {
    // Next.js's staleTimeIterable.close() and finishAccumulatingVaryParams in
    // the task after the runtime prerender's last stage (app-render.tsx:1997-2003).
    const state = {
      abortController: new AbortController(),
      varyParams: new Set(["slug", "?", "id"]),
    };
    let peeks = 0;
    const metadata = createRuntimePayloadMetadata(state, () => {
      peeks++;
      return { stale: 42.9 };
    });
    // Reads after creation still count: nothing resolves before finish.
    state.varyParams.add("lang");
    let settled = false;
    void metadata.varyParams.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    metadata.finish();
    metadata.finish();
    await expect(metadata.varyParams).resolves.toEqual(["?", "id", "lang", "slug"]);
    await expect(metadata.staleTime).resolves.toBe(42);
    expect(peeks).toBe(1);
  });

  it("falls back to staleTimes.static and settles when the render aborts", async () => {
    vi.stubEnv("__NEXT_CLIENT_ROUTER_STATIC_STALETIME", "180");
    const state = { abortController: new AbortController(), varyParams: null };
    const metadata = createRuntimePayloadMetadata(state, () => undefined);
    state.abortController.abort();
    await expect(metadata.varyParams).resolves.toEqual([]);
    await expect(metadata.staleTime).resolves.toBe(180);
  });
});

describe("outgoing RSC payload metadata", () => {
  function createRscOptions(overrides: {
    element?: Record<string, ReactNode>;
    pageTags?: string[];
  }) {
    let capturedElement: Record<string, unknown> | null = null;

    const options = {
      cleanPathname: "/test",
      clearRequestContext: vi.fn(),
      consumeDynamicUsage: vi.fn(() => false),
      createRscOnErrorHandler: () => () => {},
      getDraftModeCookieHeader: () => null,
      getFontLinks: () => [],
      getFontPreloads: () => [],
      getFontStyles: () => [],
      getNavigationContext: () => null,
      getPageTags: () => overrides.pageTags ?? [],
      getRequestCacheLife: () => null,
      handlerStart: 0,
      isDynamicError: false,
      isDraftMode: false,
      isForceDynamic: false,
      isForceStatic: false,
      isStaticEligible: true,
      isProduction: true,
      isRscRequest: true,
      isrHtmlKey: (p: string) => `html:${p}`,
      isrRscKey: (p: string) => `rsc:${p}`,
      isrSet: vi.fn().mockResolvedValue(undefined),
      loadSsrHandler: vi.fn(),
      middlewareContext: { headers: null, status: null },
      navigationParams: {},
      params: {},
      revalidateSeconds: null,
      renderErrorBoundaryResponse: async () => null,
      renderPageSpecialError: async () => new Response("error", { status: 500 }),
      renderToReadableStream(el: ReactNode | AppOutgoingElements) {
        capturedElement = captureRecord(el);
        return createStream(["flight-data"]);
      },
      routePattern: "/test",
      element: overrides.element ?? { "page:/test": "test-page" },
    };

    return {
      options,
      getCapturedElement: (): Record<string, unknown> => {
        if (capturedElement === null) {
          throw new Error("renderToReadableStream was not called");
        }
        return capturedElement;
      },
    };
  }

  // A payload that leaves out the layouts its client holds is that client's
  // alone, whatever the route's own cache policy.
  it("never stores or shares a payload that left out layouts", async () => {
    const render = async (element: Record<string, ReactNode>) => {
      const common = createCommonOptions();
      const response = await renderAppPageLifecycle({
        ...common.options,
        element,
        isCacheCandidate: true,
        isRscRequest: true,
        revalidateSeconds: 60,
      });
      await response.text();
      return response.headers.get("cache-control");
    };

    // These renders run as development, where every whole payload is
    // `no-store` (#2995, vercel/next.js#97505). The partial payload still
    // takes the uncacheable path, which sends its own header.
    expect(await render({ "page:/test": "test-page" })).toBe("no-store");
    expect(
      await render({
        [APP_SKIPPED_LAYOUT_IDS_KEY]: ["layout:/"],
        "page:/test": "test-page",
      }),
    ).toBe("no-store, must-revalidate");
  });

  it("sends a partial payload the header its whole dynamic render sends", async () => {
    const render = async (element: Record<string, ReactNode>) => {
      const common = createCommonOptions();
      const response = await renderAppPageLifecycle({
        ...common.options,
        element,
        isForceDynamic: true,
        isProduction: true,
        isRscRequest: true,
        isStaticEligible: false,
      });
      await response.text();
      return response.headers.get("cache-control");
    };

    const whole = await render({ "page:/test": "test-page" });
    expect(whole).toBe("private, no-cache, no-store, max-age=0, must-revalidate");
    expect(
      await render({
        [APP_SKIPPED_LAYOUT_IDS_KEY]: ["layout:/"],
        "page:/test": "test-page",
      }),
    ).toBe(whole);
  });

  it("injects concrete artifact compatibility metadata from the render boundary", async () => {
    const originalBuildId = process.env.__VINEXT_BUILD_ID;
    process.env.__VINEXT_BUILD_ID = "deploy-test";
    const { options, getCapturedElement } = createRscOptions({
      element: {
        [APP_ROOT_LAYOUT_KEY]: "/!KHNob3Ap",
        "layout:/!KHNob3Ap": "shop-layout",
        "page:/shop": "shop-page",
      },
    });

    try {
      await renderAppPageLifecycle(options);
    } finally {
      if (originalBuildId === undefined) {
        delete process.env.__VINEXT_BUILD_ID;
      } else {
        process.env.__VINEXT_BUILD_ID = originalBuildId;
      }
    }

    expect(getCapturedElement()[APP_ARTIFACT_COMPATIBILITY_KEY]).toEqual({
      schemaVersion: ARTIFACT_COMPATIBILITY_SCHEMA_VERSION,
      graphVersion: createArtifactCompatibilityGraphVersion({
        routePattern: "/test",
        rootBoundaryId: "/!KHNob3Ap",
      }),
      deploymentVersion: "deploy-test",
      appElementsSchemaVersion: APP_ELEMENTS_SCHEMA_VERSION,
      rscPayloadSchemaVersion: RSC_PAYLOAD_SCHEMA_VERSION,
      rootBoundaryId: "/!KHNob3Ap",
      renderEpoch: null,
    });
  });

  it("keeps server-only render observations out of outgoing AppElements payloads", async () => {
    const { options, getCapturedElement } = createRscOptions({
      element: {
        [APP_ROOT_LAYOUT_KEY]: "/",
        "layout:/": "root-layout",
        "page:/test": "test-page",
      },
      pageTags: ["/test", "_N_T_/(marketing)/pricing/page"],
    });

    await renderAppPageLifecycle({
      ...options,
      navigationParams: { id: "123" },
      params: { id: "123" },
      peekRenderObservationState() {
        return {
          dynamicFetches: ["https://api.example.test/posts?token=secret"],
          requestApis: ["headers"],
        };
      },
    });

    const outgoingPayload = getCapturedElement();
    expect(outgoingPayload).not.toHaveProperty("__renderObservation");
    expect(JSON.stringify(outgoingPayload)).not.toContain("_N_T_/(marketing)/pricing/page");
  });
});

describe("dev error reporting for invalid dynamic usage — issue #1195", () => {
  it("does not double-log an uncaught error that React already stamped with a digest", async () => {
    const common = createCommonOptions();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const errorWithDigest = Object.assign(new Error("cookies() inside use cache"), {
      digest: "DYNAMIC_SERVER_USAGE",
    });
    let consumedError: unknown = null;
    const consumeInvalidDynamicUsageError = vi.fn(() => {
      if (consumedError !== null) return null;
      consumedError = errorWithDigest;
      return errorWithDigest;
    });

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeInvalidDynamicUsageError,
      isRscRequest: true,
    });

    expect(response.status).toBe(200);
    await response.text();
    expect(consumeInvalidDynamicUsageError).toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });

  it("logs a caught error that has no digest (React never saw it)", async () => {
    const common = createCommonOptions();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const errorWithoutDigest = new Error("cookies() inside use cache");
    let consumedError: unknown = null;
    const consumeInvalidDynamicUsageError = vi.fn(() => {
      if (consumedError !== null) return null;
      consumedError = errorWithoutDigest;
      return errorWithoutDigest;
    });

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeInvalidDynamicUsageError,
      isRscRequest: true,
    });

    expect(response.status).toBe(200);
    await response.text();
    expect(consumeInvalidDynamicUsageError).toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "[vinext] Invalid dynamic usage:",
      errorWithoutDigest,
    );

    consoleErrorSpy.mockRestore();
  });

  it("does not log when no invalid dynamic usage error was recorded", async () => {
    const common = createCommonOptions();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const consumeInvalidDynamicUsageError = vi.fn(() => null);

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeInvalidDynamicUsageError,
      isRscRequest: true,
    });

    expect(response.status).toBe(200);
    await response.text();
    expect(consumeInvalidDynamicUsageError).toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });

  it("still dedups when the stream is cancelled before full consumption", async () => {
    const common = createCommonOptions();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const errorWithDigest = Object.assign(new Error("cookies() inside use cache"), {
      digest: "DYNAMIC_SERVER_USAGE",
    });
    let consumedError: unknown = null;
    const consumeInvalidDynamicUsageError = vi.fn(() => {
      if (consumedError !== null) return null;
      consumedError = errorWithDigest;
      return errorWithDigest;
    });

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeInvalidDynamicUsageError,
      isRscRequest: true,
    });

    // Cancel the stream before consuming any bytes
    if (response.body) {
      await response.body.cancel("client disconnect");
    }
    expect(consumeInvalidDynamicUsageError).toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });

  it("still dedups when the stream errors during pull", async () => {
    const common = createCommonOptions();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const errorWithDigest = Object.assign(new Error("cookies() inside use cache"), {
      digest: "DYNAMIC_SERVER_USAGE",
    });
    let consumedError: unknown = null;
    const consumeInvalidDynamicUsageError = vi.fn(() => {
      if (consumedError !== null) return null;
      consumedError = errorWithDigest;
      return errorWithDigest;
    });

    const renderToReadableStream = vi.fn(
      () =>
        new ReadableStream<Uint8Array>({
          pull() {
            throw new Error("stream blowup");
          },
        }),
    );

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeInvalidDynamicUsageError,
      isRscRequest: true,
      renderToReadableStream,
    });

    // Attempting to consume the stream will trigger the error
    try {
      await response.text();
    } catch {
      // Expected
    }
    expect(consumeInvalidDynamicUsageError).toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });

  it("does not apply the wrapper in production mode", async () => {
    const common = createCommonOptions();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const errorWithoutDigest = new Error("cookies() inside use cache");
    const consumeInvalidDynamicUsageError = vi.fn(() => errorWithoutDigest);

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeInvalidDynamicUsageError,
      isProduction: true,
      isRscRequest: true,
    });

    expect(response.status).toBe(200);
    await response.text();
    // In production the wrapper is skipped entirely
    expect(consumeInvalidDynamicUsageError).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });

  it("does not apply the wrapper for HTML (non-RSC) requests", async () => {
    const common = createCommonOptions();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const errorWithoutDigest = new Error("cookies() inside use cache");
    const consumeInvalidDynamicUsageError = vi.fn(() => errorWithoutDigest);

    const response = await renderAppPageLifecycle({
      ...common.options,
      consumeInvalidDynamicUsageError,
      isRscRequest: false,
    });

    await response.text();
    // HTML path intentionally defers dev error reporting
    expect(consumeInvalidDynamicUsageError).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });
});

describe("buffered stored MISS", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function render(
    overrides: Partial<
      Omit<Parameters<typeof renderAppPageLifecycle>[0], "element" | "prepareElement">
    > = {},
    ssrHtml = "<html>page</html>",
  ) {
    const common = createCommonOptions();
    return {
      common,
      response: renderAppPageLifecycle({
        ...common.options,
        isProduction: true,
        loadSsrHandler: async () => ({
          async handleSsr() {
            return createStream([ssrHtml]);
          },
        }),
        revalidateSeconds: 60,
        ...overrides,
      }),
    };
  }

  // Next.js stores an ISR MISS before it sends it, and sends the string it
  // stored with its ETag and the entry's policy, answering a matching
  // If-None-Match with a 304 (server/response-cache/utils.ts,
  // server/send-payload.ts).
  it("sends a stored MISS with its ETag and policy, and a 304 when it matches", async () => {
    const plain = render();
    const sent = await plain.response;
    await Promise.all(plain.common.waitUntilPromises.splice(0));
    expect(plain.common.isrSet).toHaveBeenCalled();
    const html = await sent.text();
    const etag = generateETag(html);
    expect(sent.status).toBe(200);
    expect(sent.headers.get("ETag")).toBe(etag);
    expect(sent.headers.get("cache-control")).toBe("s-maxage=60, stale-while-revalidate");
    expect(sent.headers.get("x-vinext-cache")).toBe("MISS");

    const conditional = render({ conditionalRequest: { ifNoneMatch: etag } });
    const notModified = await conditional.response;
    await Promise.all(conditional.common.waitUntilPromises.splice(0));
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("ETag")).toBe(etag);
    expect(await notModified.text()).toBe("");
  });

  // Next.js answers a prerender whose render reported an error after its shell
  // with a 500 carrying the error boundary output it rendered, never stored and
  // without an ETag (build/templates/app-page-runtime.ts, `'error' in
  // cacheEntry`).
  it("answers a stored MISS whose render reported an error with a 500", async () => {
    const failing = render(
      {
        renderToReadableStream(_element, options) {
          // An error past the shell, which error.tsx renders around.
          options?.onError?.(new Error("late failure"), undefined, undefined);
          return createStream(["flight-data"]);
        },
      },
      "<html>error.tsx</html>",
    );
    const response = await failing.response;
    await Promise.all(failing.common.waitUntilPromises.splice(0));

    expect(failing.common.isrSet).not.toHaveBeenCalled();
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(response.headers.has("x-vinext-cache")).toBe(false);
    expect(response.headers.has("ETag")).toBe(false);
    expect(await response.text()).toBe("<html>error.tsx</html>");
  });

  // Next.js buffers a stored MISS whatever generateEtags says; the flag only
  // drops the ETag (server/send-payload.ts).
  it("buffers a stored MISS with generateEtags: false, without an ETag", async () => {
    vi.stubEnv("__VINEXT_GENERATE_ETAGS", "false");
    const plain = render();
    const sent = await plain.response;
    await Promise.all(plain.common.waitUntilPromises.splice(0));
    expect(plain.common.isrSet).toHaveBeenCalled();
    expect(sent.headers.has("ETag")).toBe(false);
    expect(sent.headers.get("cache-control")).toBe("s-maxage=60, stale-while-revalidate");
    await expect(sent.text()).resolves.toBe("<html>page</html>");
  });

  // Next.js stores an RSC MISS before it sends it, and sends the stored payload,
  // a Buffer, with the entry's policy and no ETag (build/templates/
  // app-page-runtime.ts sends `RenderResult.fromStatic(cachedData.rscData)`).
  it("sends a stored RSC MISS with the entry's policy and no ETag", async () => {
    const rsc = render({ isRscRequest: true });
    const sent = await rsc.response;
    await Promise.all(rsc.common.waitUntilPromises.splice(0));
    expect(rsc.common.isrSet).toHaveBeenCalledWith(
      "rsc:/posts/post",
      expect.objectContaining({ kind: "APP_PAGE" }),
      expect.anything(),
    );
    expect(sent.status).toBe(200);
    expect(sent.headers.has("ETag")).toBe(false);
    expect(sent.headers.get("cache-control")).toBe("s-maxage=60, stale-while-revalidate");
    expect(sent.headers.get("x-vinext-cache")).toBe("MISS");
    await expect(sent.text()).resolves.toContain("flight-data");
  });

  // Next.js answers a failed prerender's Flight request with an empty 500, so
  // the router discards it and loads the document instead.
  it("answers a stored RSC MISS whose render reported an error with an empty 500", async () => {
    const failing = render({
      isRscRequest: true,
      renderToReadableStream(_element, options) {
        options?.onError?.(new Error("late failure"), undefined, undefined);
        return createStream(["flight-data"]);
      },
    });
    const response = await failing.response;
    await Promise.all(failing.common.waitUntilPromises.splice(0));

    expect(failing.common.isrSet).not.toHaveBeenCalled();
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(response.headers.has("x-vinext-cache")).toBe(false);
    await expect(response.text()).resolves.toBe("");
  });
});

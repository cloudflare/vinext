import { describe, expect, it, vi } from "vite-plus/test";
import React from "react";
import { renderAppPageCacheArtifacts } from "../packages/vinext/src/server/app-page-cache-render.js";
import { hasQueryInvariantRenderProof } from "../packages/vinext/src/server/cache-proof.js";
import { _setRequestScopedCacheLife } from "../packages/vinext/src/shims/cache-request-state.js";
import { markDynamicUsage } from "../packages/vinext/src/shims/headers.js";
import { runWithNavigationContext } from "../packages/vinext/src/shims/navigation-state.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import { registerFrameworkTracingIntegration } from "../packages/vinext/src/server/tracer.js";
import type {
  FrameworkTracingBackendSpan,
  ResolvedFrameworkSpanDescriptor,
} from "../packages/vinext/src/server/framework-tracer.js";

type RecordedSpan = {
  errors: unknown[];
  status?: string;
  type: string;
};

const recordedSpans: RecordedSpan[] = [];
registerFrameworkTracingIntegration({
  id: "app-page-cache-render-test",
  enterSpan<T>(
    descriptor: ResolvedFrameworkSpanDescriptor,
    callback: (span: FrameworkTracingBackendSpan) => T,
  ): T {
    const recorded: RecordedSpan = { errors: [], type: descriptor.type };
    recordedSpans.push(recorded);
    return callback({
      recordException: (error) => recorded.errors.push(error),
      setAttribute() {},
      setErrorStatus: (message) => {
        recorded.status = message ?? "error";
      },
    });
  },
});

function createStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe("renderAppPageCacheArtifacts", () => {
  it("records a recovered regeneration error on the exact framework span", async () => {
    recordedSpans.length = 0;
    const failure = new TypeError("recovered regeneration failure");

    await renderAppPageCacheArtifacts({
      captureRscData: false,
      cleanPathname: "/posts/post",
      element: React.createElement("div", null, "page"),
      getFontLinks: () => [],
      getFontPreloads: () => [],
      getFontStyles: () => [],
      getNavigationContext: () => null,
      loadSsrHandler: async () => ({
        async handleSsr() {
          return createStream(["<html>error boundary</html>"]);
        },
      }),
      navigationParams: {},
      onError: () => undefined,
      renderToReadableStream(_element, { onError }) {
        onError(failure, undefined, undefined);
        return createStream(["error flight"]);
      },
      route: { pattern: "/posts/[slug]", routeSegments: [] },
    });

    expect(recordedSpans).toContainEqual({
      errors: [failure],
      status: "recovered regeneration failure",
      type: "AppRender.getBodyResult",
    });
  });

  it("records only the kept attempt's error on its span when a Cache Components regeneration renders again", async () => {
    // A discarded attempt's error is neither logged nor reported, so its span
    // isn't marked failed either.
    recordedSpans.length = 0;
    const { renderWithPrerenderRetry } =
      await import("../packages/vinext/src/server/app-page-prerender-retry.js");
    const { notePrerenderAttemptRenderError } =
      await import("../packages/vinext/src/server/prerender-attempt-errors.js");
    const failures = [new TypeError("first attempt"), new TypeError("kept attempt")];
    let renders = 0;
    const render = () => {
      const failure = failures[renders++];
      return renderAppPageCacheArtifacts({
        captureRscData: false,
        cleanPathname: "/posts/post",
        element: React.createElement("div", null, "page"),
        getFontLinks: () => [],
        getFontPreloads: () => [],
        getFontStyles: () => [],
        getNavigationContext: () => null,
        loadSsrHandler: async () => ({
          async handleSsr() {
            return createStream(["<html>error boundary</html>"]);
          },
        }),
        navigationParams: {},
        onError: () => {
          notePrerenderAttemptRenderError();
          return undefined;
        },
        renderToReadableStream(_element, { onError }) {
          onError(failure, undefined, undefined);
          return createStream(["error flight"]);
        },
        route: { pattern: "/posts/[slug]", routeSegments: [] },
      });
    };

    await renderWithPrerenderRetry({
      render,
      resetRenderState() {},
      routePattern: "/posts/[slug]",
    });

    expect(renders).toBe(2);
    expect(recordedSpans.flatMap((span) => span.errors)).toEqual([failures[1]]);
  });

  it("leaves a rejected discarded regeneration attempt's span unmarked", async () => {
    recordedSpans.length = 0;
    const { renderWithPrerenderRetry } =
      await import("../packages/vinext/src/server/app-page-prerender-retry.js");
    const rejection = new TypeError("first attempt's SSR handler failed to load");
    let renders = 0;
    const render = () => {
      const attempt = ++renders;
      return renderAppPageCacheArtifacts({
        captureRscData: false,
        cleanPathname: "/posts/post",
        element: React.createElement("div", null, "page"),
        getFontLinks: () => [],
        getFontPreloads: () => [],
        getFontStyles: () => [],
        getNavigationContext: () => null,
        loadSsrHandler: async () => {
          if (attempt === 1) throw rejection;
          return {
            async handleSsr() {
              return createStream(["<html>page</html>"]);
            },
          };
        },
        navigationParams: {},
        onError: () => undefined,
        renderToReadableStream() {
          return createStream(["flight"]);
        },
        route: { pattern: "/posts/[slug]", routeSegments: [] },
      });
    };

    await renderWithPrerenderRetry({
      render,
      resetRenderState() {},
      routePattern: "/posts/[slug]",
    });

    expect(renders).toBe(2);
    expect(recordedSpans.flatMap((span) => span.errors)).toEqual([]);
    expect(recordedSpans.every((span) => span.status === undefined)).toBe(true);
  });

  it("does not mark well-known SSR control flow as a regeneration failure", async () => {
    recordedSpans.length = 0;

    await renderAppPageCacheArtifacts({
      captureRscData: false,
      cleanPathname: "/posts/post",
      element: React.createElement("div", null, "page"),
      getFontLinks: () => [],
      getFontPreloads: () => [],
      getFontStyles: () => [],
      getNavigationContext: () => null,
      rscErrorTracker: { isCapturedError: () => false, onSsrRenderError: () => {} },
      loadSsrHandler: async () => ({
        async handleSsr(_stream, _navigation, _fontData, options) {
          options?.onSsrError?.({ digest: "NEXT_REDIRECT;replace;%2Ftarget;307" });
          return createStream(["<html>redirect</html>"]);
        },
      }),
      navigationParams: {},
      onError: () => undefined,
      onSsrError: () => undefined,
      renderToReadableStream: () => createStream(["redirect flight"]),
      route: { pattern: "/posts/[slug]", routeSegments: [] },
    });

    expect(recordedSpans).toContainEqual({
      errors: [],
      type: "AppRender.getBodyResult",
    });
  });

  it("marks regenerated HTML as static generation for client navigation hooks", async () => {
    let receivedOptions: { isStaticGeneration?: boolean; isForceStatic?: boolean } | undefined;

    await renderAppPageCacheArtifacts({
      captureRscData: false,
      cleanPathname: "/posts/post",
      element: React.createElement("div", null, "page"),
      getFontLinks: () => [],
      getFontPreloads: () => [],
      getFontStyles: () => [],
      getNavigationContext: () => null,
      isForceStatic: true,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, options) {
          receivedOptions = options;
          return createStream(["<html>page</html>"]);
        },
      }),
      navigationParams: {},
      onError: () => undefined,
      renderToReadableStream: () => createStream(["flight-data"]),
      route: { pattern: "/posts/[slug]", routeSegments: [] },
    });

    expect(receivedOptions).toEqual(
      expect.objectContaining({ isStaticGeneration: true, isForceStatic: true }),
    );
  });

  it("carries the consumed cacheLife stale onto the regenerated cacheControl", async () => {
    // Regression: background regeneration goes through this producer, and its
    // cacheControl feeds resolveRegeneratedAppPageCacheControl. Dropping stale
    // here silently widened client reuse back to the configured fallback after
    // the first regen — the mocked-cacheControl regen tests never caught it
    // because they supplied a `stale` this producer could not emit.
    const result = await renderAppPageCacheArtifacts({
      captureRscData: false,
      cleanPathname: "/posts/post",
      element: React.createElement("div", null, "page"),
      getFontLinks: () => [],
      getFontPreloads: () => [],
      getFontStyles: () => [],
      getNavigationContext: () => null,
      loadSsrHandler: async () => ({
        async handleSsr() {
          // A `use cache` scope resolving during the render.
          _setRequestScopedCacheLife({ stale: 30, revalidate: 1, expire: 60 });
          return createStream(["<html>page</html>"]);
        },
      }),
      navigationParams: {},
      onError: () => undefined,
      renderToReadableStream: () => createStream(["flight-data"]),
      route: { pattern: "/posts/[slug]", routeSegments: [] },
    });

    expect(result.cacheControl).toEqual({ revalidate: 1, expire: 60, stale: 30 });
    expect(result.html).toBe("<html>page</html>");
  });

  it("proves a static regeneration left the query unread, so core stores it", async () => {
    const result = await renderAppPageCacheArtifacts({
      captureRscData: true,
      cleanPathname: "/posts/post",
      element: React.createElement("div", null, "page"),
      getFontLinks: () => [],
      getFontPreloads: () => [],
      getFontStyles: () => [],
      getNavigationContext: () => null,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, options) {
          if (options?.sideStream && options.capturedRscDataRef) {
            options.capturedRscDataRef.value = new Response(options.sideStream).arrayBuffer();
          }
          return createStream(["<html>page</html>"]);
        },
      }),
      navigationParams: {},
      onError: () => undefined,
      renderToReadableStream: () => createStream(["flight-data"]),
      route: { pattern: "/posts/[slug]", routeSegments: [] },
    });

    expect(hasQueryInvariantRenderProof(result.htmlRenderObservation)).toBe(true);
    expect(hasQueryInvariantRenderProof(result.rscRenderObservation)).toBe(true);
    expect(result.usedDynamicApi).toBe(false);
  });

  it("returns a special error that rejects the shell as the regenerated page", async () => {
    const redirectError = { digest: "NEXT_REDIRECT;replace;/target;307;" };
    const result = await renderAppPageCacheArtifacts({
      captureRscData: true,
      cleanPathname: "/posts/post",
      element: React.createElement("div", null, "page"),
      getFontLinks: () => [],
      getFontPreloads: () => [],
      getFontStyles: () => [],
      getNavigationContext: () => null,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, options) {
          if (options?.sideStream && options.capturedRscDataRef) {
            options.capturedRscDataRef.value = new Response(options.sideStream).arrayBuffer();
          }
          throw redirectError;
        },
      }),
      navigationParams: {},
      onError: () => undefined,
      async renderShellSpecialError(error) {
        return error === redirectError
          ? { headers: { location: "/target" }, html: "", status: 307 }
          : null;
      },
      renderToReadableStream: () => createStream(["page-flight-with-digest"]),
      route: { pattern: "/posts/[slug]", routeSegments: [] },
    });

    expect(result).toMatchObject({
      headers: { location: "/target" },
      html: "",
      status: 307,
      usedDynamicApi: false,
    });
    expect(new TextDecoder().decode(result.rscData)).toBe("page-flight-with-digest");
  });

  // A regeneration is a static render, so a special error that a Suspense
  // boundary caught sets its status, beside the layout and fallback it rendered.
  // Ported from Next.js: test/e2e/prerendered-http-status-codes/index.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/prerendered-http-status-codes/index.test.ts
  it("regenerates a page whose Suspense boundary caught its redirect() with the redirect's status", async () => {
    const redirectError = { digest: "NEXT_REDIRECT;replace;/target;307;" };
    const result = await renderAppPageCacheArtifacts({
      basePath: "/docs",
      captureRscData: true,
      cleanPathname: "/posts/post",
      element: React.createElement("div", null, "page"),
      getFontLinks: () => [],
      getFontPreloads: () => [],
      getFontStyles: () => [],
      getNavigationContext: () => null,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, options) {
          if (options?.sideStream && options.capturedRscDataRef) {
            options.capturedRscDataRef.value = new Response(options.sideStream).arrayBuffer();
          }
          options?.onSsrError?.(redirectError);
          return createStream(["<html>layout and fallback</html>"]);
        },
      }),
      navigationParams: {},
      onError: () => undefined,
      renderToReadableStream: () => createStream(["page-flight-with-digest"]),
      route: { pattern: "/posts/[slug]", routeSegments: [] },
    });

    expect(result).toMatchObject({
      headers: { location: "/docs/target" },
      html: "<html>layout and fallback</html>",
      status: 307,
      usedDynamicApi: false,
    });
    expect(new TextDecoder().decode(result.rscData)).toBe("page-flight-with-digest");
  });

  // As in Next.js's static generation, an HTTP error the document reported
  // before the shell's can win the status: here a caught redirect() over the
  // notFound() that rejected the shell, whose document is still stored.
  // Ported from Next.js: test/e2e/prerendered-http-status-codes/index.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/prerendered-http-status-codes/index.test.ts
  it("regenerates a page whose shell's notFound() follows a caught redirect() with the redirect's status", async () => {
    const redirectError = { digest: "NEXT_REDIRECT;replace;/target;307;" };
    const notFoundError = { digest: "NEXT_HTTP_ERROR_FALLBACK;404" };
    const result = await renderAppPageCacheArtifacts({
      basePath: "/docs",
      captureRscData: true,
      cleanPathname: "/posts/post",
      element: React.createElement("div", null, "page"),
      getFontLinks: () => [],
      getFontPreloads: () => [],
      getFontStyles: () => [],
      getNavigationContext: () => null,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, options) {
          if (options?.sideStream && options.capturedRscDataRef) {
            options.capturedRscDataRef.value = new Response(options.sideStream).arrayBuffer();
          }
          options?.onSsrError?.(redirectError);
          options?.onSsrError?.(notFoundError);
          throw notFoundError;
        },
      }),
      navigationParams: {},
      onError: () => undefined,
      async renderShellSpecialError(error) {
        return error === notFoundError ? { html: "<html>not found</html>", status: 404 } : null;
      },
      renderToReadableStream: () => createStream(["page-flight-with-digest"]),
      route: { pattern: "/posts/[slug]", routeSegments: [] },
    });

    expect(result).toMatchObject({
      headers: { location: "/docs/target" },
      html: "<html>not found</html>",
      status: 307,
      usedDynamicApi: false,
    });
    expect(new TextDecoder().decode(result.rscData)).toBe("page-flight-with-digest");
  });

  it("keeps the shell's notFound() status of a regeneration that turned dynamic", async () => {
    const redirectError = { digest: "NEXT_REDIRECT;replace;/target;307;" };
    const notFoundError = { digest: "NEXT_HTTP_ERROR_FALLBACK;404" };
    // Scoped, so the render's dynamic latch doesn't leak into later tests.
    const result = await runWithRequestContext(createRequestContext(), () =>
      renderAppPageCacheArtifacts({
        captureRscData: true,
        cleanPathname: "/posts/post",
        element: React.createElement("div", null, "page"),
        getFontLinks: () => [],
        getFontPreloads: () => [],
        getFontStyles: () => [],
        getNavigationContext: () => null,
        loadSsrHandler: async () => ({
          async handleSsr(_rscStream, _navigationContext, _fontData, options) {
            if (options?.sideStream && options.capturedRscDataRef) {
              options.capturedRscDataRef.value = new Response(options.sideStream).arrayBuffer();
            }
            markDynamicUsage();
            options?.onSsrError?.(redirectError);
            options?.onSsrError?.(notFoundError);
            throw notFoundError;
          },
        }),
        navigationParams: {},
        onError: () => undefined,
        async renderShellSpecialError(error) {
          return error === notFoundError ? { html: "<html>not found</html>", status: 404 } : null;
        },
        renderToReadableStream: () => createStream(["page-flight-with-digest"]),
        route: { pattern: "/posts/[slug]", routeSegments: [] },
      }),
    );

    expect(result.usedDynamicApi).toBe(true);
    expect(result.status).toBe(404);
    expect(result.headers).toBeUndefined();
  });

  it("stores a special error's document that slot boundaries caught it in", async () => {
    const notFoundError = { digest: "NEXT_HTTP_ERROR_FALLBACK;404" };
    const renderShellSpecialError = vi.fn(
      async (error: unknown, caughtDocument?: { html: string; linkHeader?: string }) =>
        error === notFoundError && caughtDocument
          ? { headers: {}, html: caughtDocument.html, status: 404 }
          : null,
    );
    const isStaticGenerationRscError = (error: unknown) => error === "access-error";
    const result = await renderAppPageCacheArtifacts({
      captureRscData: true,
      cleanPathname: "/team/missing",
      isStaticGenerationRscError,
      element: React.createElement("div", null, "page"),
      getFontLinks: () => [],
      getFontPreloads: () => [],
      getFontStyles: () => [],
      getNavigationContext: () => null,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, options) {
          if (options?.sideStream && options.capturedRscDataRef) {
            options.capturedRscDataRef.value = new Response(options.sideStream).arrayBuffer();
          }
          // The regeneration takes the caught document's error shell, as a
          // request render does.
          expect(options?.fallbackToErrorDocumentOnCaughtShellError).toBe(true);
          // A `dynamic = "error"` access error still fails it, not the shell.
          expect(options?.isStaticGenerationError).toBe(isStaticGenerationRscError);
          return {
            htmlStream: createStream(["<html>caught</html>"]),
            metadataReady: Promise.resolve(),
            capturedRscData: null,
            caughtShellError: notFoundError,
          };
        },
      }),
      navigationParams: {},
      onError: () => undefined,
      renderShellSpecialError,
      renderToReadableStream: () => createStream(["page-flight-with-digest"]),
      route: { pattern: "/team/[id]", routeSegments: [] },
    });

    expect(renderShellSpecialError).toHaveBeenCalledWith(notFoundError, {
      html: "<html>caught</html>",
      linkHeader: "",
    });
    expect(result).toMatchObject({ html: "<html>caught</html>", status: 404 });
    expect(new TextDecoder().decode(result.rscData)).toBe("page-flight-with-digest");
  });

  it("fails the regeneration with a shell error that is not a special error", async () => {
    const failure = new Error("shell failed");
    await expect(
      renderAppPageCacheArtifacts({
        captureRscData: false,
        cleanPathname: "/posts/post",
        element: React.createElement("div", null, "page"),
        getFontLinks: () => [],
        getFontPreloads: () => [],
        getFontStyles: () => [],
        getNavigationContext: () => null,
        loadSsrHandler: async () => ({
          async handleSsr() {
            throw failure;
          },
        }),
        navigationParams: {},
        onError: () => undefined,
        renderShellSpecialError: async () => null,
        renderToReadableStream: () => createStream(["flight-data"]),
        route: { pattern: "/posts/[slug]", routeSegments: [] },
      }),
    ).rejects.toBe(failure);
  });

  // A regeneration that turned dynamic, such as one PPR keeps, isn't a static
  // render, so a notFound() a Suspense boundary caught after connection()
  // leaves it a 200, as in Next.js.
  // Ported from Next.js: test/e2e/prerendered-http-status-codes/index.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/prerendered-http-status-codes/index.test.ts
  it("keeps the 200 of a regeneration that turned dynamic before a Suspense boundary caught its notFound()", async () => {
    const notFoundError = { digest: "NEXT_HTTP_ERROR_FALLBACK;404" };
    const result = await renderAppPageCacheArtifacts({
      captureRscData: false,
      cleanPathname: "/posts/post",
      element: React.createElement("div", null, "page"),
      getFontLinks: () => [],
      getFontPreloads: () => [],
      getFontStyles: () => [],
      getNavigationContext: () => null,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, options) {
          markDynamicUsage();
          options?.onSsrError?.(notFoundError);
          return createStream(["<html>layout and fallback</html>"]);
        },
      }),
      navigationParams: {},
      onError: () => undefined,
      renderToReadableStream: () => createStream(["flight-data"]),
      route: { pattern: "/posts/[slug]", routeSegments: [] },
    });

    expect(result.usedDynamicApi).toBe(true);
    expect(result.status).toBeUndefined();
    expect(result.headers).toBeUndefined();
  });

  it("reports a regeneration that used a dynamic API", async () => {
    const result = await renderAppPageCacheArtifacts({
      captureRscData: false,
      cleanPathname: "/posts/post",
      element: React.createElement("div", null, "page"),
      getFontLinks: () => [],
      getFontPreloads: () => [],
      getFontStyles: () => [],
      getNavigationContext: () => null,
      loadSsrHandler: async () => ({
        async handleSsr() {
          markDynamicUsage();
          return createStream(["<html>page</html>"]);
        },
      }),
      navigationParams: {},
      onError: () => undefined,
      renderToReadableStream: () => createStream(["flight-data"]),
      route: { pattern: "/posts/[slug]", routeSegments: [] },
    });

    expect(result.usedDynamicApi).toBe(true);
  });

  it("reports a dynamic API used in SSR's child scope, such as a client page reading searchParams", async () => {
    // SSR runs in a child scope of the render, so its mark reaches the
    // render's dynamic latch but not the render's own flag.
    const result = await runWithRequestContext(createRequestContext(), () =>
      renderAppPageCacheArtifacts({
        captureRscData: false,
        cleanPathname: "/posts/post",
        element: React.createElement("div", null, "page"),
        getFontLinks: () => [],
        getFontPreloads: () => [],
        getFontStyles: () => [],
        getNavigationContext: () => null,
        loadSsrHandler: async () => ({
          handleSsr() {
            return runWithNavigationContext(async () => {
              markDynamicUsage();
              return createStream(["<html>page</html>"]);
            });
          },
        }),
        navigationParams: {},
        onError: () => undefined,
        renderToReadableStream: () => createStream(["flight-data"]),
        route: { pattern: "/posts/[slug]", routeSegments: [] },
      }),
    );

    expect(result.usedDynamicApi).toBe(true);
  });
});

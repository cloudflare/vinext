import { describe, expect, it, vi } from "vite-plus/test";
import React from "react";
import ReactDOMServer from "react-dom/server";
import { createAppFallbackRenderer } from "../packages/vinext/src/server/app-fallback-renderer.js";
import type { AppElements } from "../packages/vinext/src/server/app-elements.js";
import { cookies, headersContextFromRequest } from "../packages/vinext/src/shims/headers.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import { runWithExecutionContext } from "../packages/vinext/src/shims/request-context.js";
import {
  VINEXT_PRERENDER_CACHE_LIFE_HEADER,
  VINEXT_PRERENDER_NOT_FOUND_DYNAMIC,
  VINEXT_PRERENDER_NOT_FOUND_FORCE_DYNAMIC,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_PRERENDER_STATIC_EXPORT_HEADER,
} from "../packages/vinext/src/server/headers.js";

function createStreamFromMarkup(markup: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(markup));
      controller.close();
    },
  });
}

function renderElementToStream(element: React.ReactNode | AppElements): ReadableStream<Uint8Array> {
  if (element !== null && typeof element === "object" && !React.isValidElement(element)) {
    const record = element as Record<string, unknown>;
    const routeId = record.__route;
    if (typeof routeId === "string" && React.isValidElement(record[routeId])) {
      return createStreamFromMarkup(
        ReactDOMServer.renderToStaticMarkup(record[routeId] as React.ReactNode),
      );
    }
    return createStreamFromMarkup(JSON.stringify(element));
  }
  return createStreamFromMarkup(ReactDOMServer.renderToStaticMarkup(element));
}

function createRenderer(overrides?: {
  createRscOnErrorHandler?: (
    request: Request,
    pathname: string,
    routePath: string,
  ) => (error: unknown, requestInfo: unknown, errorContext: unknown) => unknown;
  sanitizeErrorForClient?: (error: Error) => Error;
  globalNotFoundModule?: { default: React.ComponentType<any> } | null;
  globalNotFoundEnabled?: boolean;
  /** Takes precedence over `globalNotFoundModule`, for observing the loader call itself. */
  globalNotFoundLoader?: () => Promise<{ default: React.ComponentType<any> } | null>;
  rootLayoutModules?: readonly ({ default: React.ComponentType<any> } | null | undefined)[];
  rootNotFoundModule?: { default: React.ComponentType<any> } | null;
  appRootSegmentLoaders?: Parameters<typeof createAppFallbackRenderer>[0]["appRootSegmentLoaders"];
  authInterrupts?: boolean;
  hasAppRootLayout?: boolean;
  isrCache?: Parameters<typeof createAppFallbackRenderer>[0]["isrCache"];
  rscRenderer?: (
    element: React.ReactNode | AppElements,
    options: { onError: (error: unknown, requestInfo: unknown, errorContext: unknown) => unknown },
  ) => ReadableStream<Uint8Array>;
}) {
  const clearRequestContext = vi.fn();
  const ssrLoader = vi.fn(async () => ({
    async handleSsr(rscStream: ReadableStream<Uint8Array>) {
      return rscStream;
    },
  }));

  return {
    clearRequestContext,
    renderer: createAppFallbackRenderer({
      clearRequestContext,
      createRscOnErrorHandler: overrides?.createRscOnErrorHandler ?? (() => () => null),
      fontProviders: {
        buildFontLinkHeader(
          preloads: readonly { href: string; type: string }[] | null | undefined,
        ) {
          if (!preloads || preloads.length === 0) return "";
          return preloads.map((p) => `<${p.href}>; rel=preload`).join(", ");
        },
        getFontOwners(route: { pattern?: string } | null, render?: "global-not-found") {
          if (render) return [render];
          return route?.pattern === undefined ? ["routeless"] : [`route:${route.pattern}`];
        },
        getFontLinks() {
          return ["/styles.css"];
        },
        getFontPreloads(owners?: readonly string[] | null) {
          return [{ href: `/font.woff2?owners=${owners?.join(",") ?? "all"}`, type: "font/woff2" }];
        },
        getFontStyles() {
          return [".font { font-family: Test; }"];
        },
      },
      getNavigationContext() {
        return { pathname: "/posts/missing", searchParams: new URLSearchParams(), params: {} };
      },
      globalErrorModule: null,
      appRootSegmentLoaders: overrides?.appRootSegmentLoaders,
      authInterrupts: overrides?.authInterrupts,
      hasAppRootLayout: overrides?.hasAppRootLayout,
      isrCache: overrides?.isrCache,
      globalNotFoundEnabled:
        overrides?.globalNotFoundEnabled ?? overrides?.globalNotFoundModule != null,
      loadGlobalNotFoundModule:
        overrides?.globalNotFoundLoader ??
        (overrides?.globalNotFoundModule
          ? async () => overrides.globalNotFoundModule ?? null
          : null),
      makeThenableParams<T>(params: T) {
        return params;
      },
      metadataRoutes: [],
      resolveChildSegments() {
        return [];
      },
      rootBoundaries: {
        rootForbiddenModule: null,
        rootLayouts: overrides?.rootLayoutModules ?? [],
        rootNotFoundModule: overrides?.rootNotFoundModule ?? null,
        rootUnauthorizedModule: null,
      },
      rscRenderer: overrides?.rscRenderer ?? renderElementToStream,
      sanitizer: overrides?.sanitizeErrorForClient ?? ((error: Error) => error),
      ssrLoader,
    }),
    ssrLoader,
  };
}

function NotFoundBoundary() {
  return React.createElement("p", { "data-boundary": "not-found" }, "Missing page");
}

function RouteErrorBoundary({ error }: { error: Error }) {
  return React.createElement("p", { "data-boundary": "route-error" }, `route:${error.message}`);
}

function ParamsLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: { slug?: string };
}) {
  return React.createElement("div", { "data-params-slug": params.slug ?? "none" }, children);
}

function OverrideLayout({ children }: { children: React.ReactNode }) {
  return React.createElement("div", { "data-layout": "override" }, children);
}

type TestModule = {
  default: React.ComponentType<any>;
};

const notFoundModule = { default: NotFoundBoundary } satisfies TestModule;
const routeErrorModule = { default: RouteErrorBoundary } satisfies TestModule;
const paramsLayoutModule = { default: ParamsLayout } satisfies TestModule;
const overrideLayoutModule = { default: OverrideLayout } satisfies TestModule;

describe("app fallback renderer factory", () => {
  it("constructs once and passes request at call site", async () => {
    const { renderer } = createRenderer();
    const requestA = new Request("https://example.com/a");
    const requestB = new Request("https://example.com/b");

    // Both calls succeed with different requests — proves request is not
    // captured in the factory closure but passed per-call.
    const responseA = await renderer.renderNotFound(
      {
        notFound: notFoundModule,
        params: {},
        pattern: "/a",
      },
      false,
      requestA,
      undefined,
      undefined,
      { headers: null, status: null },
    );
    const responseB = await renderer.renderNotFound(
      {
        notFound: notFoundModule,
        params: {},
        pattern: "/b",
      },
      false,
      requestB,
      undefined,
      undefined,
      { headers: null, status: null },
    );

    expect(responseA?.status).toBe(404);
    expect(responseB?.status).toBe(404);
  });

  // Issue #4810: a fallback render carries the fonts of the route it renders
  // for, or of a render without a matched route.
  it("scopes font preloads to the rendered route", async () => {
    const { renderer } = createRenderer();
    const routeResponse = await renderer.renderNotFound(
      { notFound: notFoundModule, params: {}, pattern: "/posts/[slug]" },
      false,
      new Request("https://example.com/posts/missing"),
      undefined,
      undefined,
      { headers: null, status: null },
    );
    const routelessResponse = await renderer.renderNotFound(
      null,
      false,
      new Request("https://example.com/missing"),
      undefined,
      undefined,
      { headers: null, status: null },
    );
    const errorResponse = await renderer.renderErrorBoundary(
      { error: routeErrorModule, params: {}, pattern: "/broken" },
      new Error("boom"),
      false,
      new Request("https://example.com/broken"),
      undefined,
      undefined,
      { headers: null, status: null },
    );

    expect(routeResponse?.headers.get("link")).toBe(
      "</font.woff2?owners=route:/posts/[slug]>; rel=preload",
    );
    expect(routelessResponse?.headers.get("link")).toBe(
      "</font.woff2?owners=routeless>; rel=preload",
    );
    expect(errorResponse?.headers.get("link")).toBe(
      "</font.woff2?owners=route:/broken>; rel=preload",
    );
  });

  it("delegates renderNotFound to renderHttpAccessFallback with status 404", async () => {
    const { renderer, ssrLoader } = createRenderer();
    const request = new Request("https://example.com/posts/missing");

    const response = await renderer.renderNotFound(
      {
        notFound: notFoundModule,
        params: { slug: "missing" },
        pattern: "/posts/[slug]",
      },
      false,
      request,
      { slug: "missing" },
      undefined,
      { headers: null, status: null },
    );

    expect(response?.status).toBe(404);
    expect(ssrLoader).toHaveBeenCalledTimes(1);

    const html = await response?.text();
    expect(html).toContain('data-boundary="not-found"');
  });

  it("renders error boundaries with sanitized errors", async () => {
    const sanitizer = vi.fn((error: Error) => new Error(`safe:${error.message}`));
    const { renderer, ssrLoader, clearRequestContext } = createRenderer({
      sanitizeErrorForClient: sanitizer,
    });
    const request = new Request("https://example.com/posts/boom");

    const response = await renderer.renderErrorBoundary(
      {
        error: routeErrorModule,
        layouts: [],
        params: { slug: "boom" },
        pattern: "/posts/[slug]",
      },
      new Error("secret"),
      false,
      request,
      { slug: "boom" },
      undefined,
      { headers: null, status: null },
    );

    expect(response?.status).toBe(500);
    expect(sanitizer).toHaveBeenCalledTimes(1);
    expect(ssrLoader).toHaveBeenCalledTimes(1);

    const html = await response?.text();
    // clearRequestContext is deferred until the stream is consumed.
    expect(clearRequestContext).toHaveBeenCalledTimes(1);
    expect(html).toContain('data-boundary="route-error"');
    expect(html).toContain("route:safe:secret");
  });

  it("preserves sibling-intercept source pages in error boundary RSC payloads", async () => {
    const { renderer } = createRenderer({
      rscRenderer(element) {
        return createStreamFromMarkup(JSON.stringify(element));
      },
    });
    const response = await renderer.renderErrorBoundary(
      {
        error: routeErrorModule,
        layouts: [],
        params: {},
        pattern: "/foo/bar",
        routeSegments: ["foo", "bar"],
      },
      new Error("secret"),
      true,
      new Request("https://example.com/hoge"),
      {},
      undefined,
      { headers: null, status: null },
      { sourcePageSegments: ["foo", "bar", "(..)(..)hoge"] },
    );

    const payload = JSON.parse((await response?.text()) ?? "{}") as Record<string, unknown>;
    expect(payload.__srcPage).toEqual(["foo", "bar", "(..)(..)hoge", "page"]);
  });

  it("passes request to createRscOnErrorHandler at call time", async () => {
    const createRscOnErrorHandler = vi.fn(
      (_request: Request, _pathname: string, _routePath: string, _overrides?: unknown) => () =>
        null,
    );
    const { renderer } = createRenderer({ createRscOnErrorHandler });
    const request = new Request("https://example.com/posts/boom");

    await renderer.renderErrorBoundary(
      {
        error: routeErrorModule,
        layouts: [],
        params: { slug: "boom" },
        pattern: "/posts/[slug]",
      },
      new Error("boom"),
      false,
      request,
      { slug: "boom" },
      undefined,
      { headers: null, status: null },
    );

    expect(createRscOnErrorHandler).toHaveBeenCalledTimes(2);
    expect(createRscOnErrorHandler).toHaveBeenNthCalledWith(
      1,
      request,
      "/posts/boom",
      "/posts/[slug]",
      undefined,
    );
    expect(createRscOnErrorHandler).toHaveBeenNthCalledWith(
      2,
      request,
      "/posts/boom",
      "/posts/[slug]",
      { renderSource: "server-rendering" },
    );
  });

  it("uses empty middleware context when none is provided", async () => {
    const { renderer } = createRenderer();
    const request = new Request("https://example.com/posts/missing");

    // Pass undefined middlewareContext — factory should fall back to empty.
    const response = await renderer.renderNotFound(
      {
        notFound: notFoundModule,
        params: { slug: "missing" },
        pattern: "/posts/[slug]",
      },
      false,
      request,
      { slug: "missing" },
      undefined,
      undefined as unknown as { headers: null; status: null },
    );

    expect(response?.status).toBe(404);
  });

  it.each([true, undefined])(
    "renders a page's HTTP fallback with isCacheCandidate %s",
    async (isCacheCandidate) => {
      // A fallback stored as the page's entry must keep the request's query out
      // of its SSR, like a cache candidate's render.
      const { renderer, ssrLoader } = createRenderer();
      let ssrOptions: { isCacheCandidate?: boolean } | undefined;
      ssrLoader.mockImplementation(async () => ({
        async handleSsr(
          rscStream: ReadableStream<Uint8Array>,
          _navigationContext?: unknown,
          _fontData?: unknown,
          options?: { isCacheCandidate?: boolean },
        ) {
          ssrOptions = options;
          return rscStream;
        },
      }));

      const response = await renderer.renderHttpAccessFallback(
        { layouts: [], notFound: notFoundModule, params: {}, pattern: "/posts/[slug]" },
        404,
        false,
        new Request("https://example.com/posts/missing?token=secret"),
        { isCacheCandidate, matchedParams: {} },
        undefined,
        { headers: null, status: null },
      );
      await response?.text();

      expect(response?.status).toBe(404);
      expect(ssrOptions?.isCacheCandidate).toBe(isCacheCandidate);
    },
  );

  it("falls back matchedParams to route.params when not provided", async () => {
    const { renderer } = createRenderer();
    const request = new Request("https://example.com/posts/missing");

    // Call without matchedParams in opts — factory should fall back to route.params.
    // Provide routeSegments + layoutTreePositions so the layout receives the slug param.
    const response = await renderer.renderHttpAccessFallback(
      {
        layouts: [paramsLayoutModule],
        layoutTreePositions: [1],
        notFound: notFoundModule,
        params: { slug: "from-route" },
        pattern: "/[slug]",
        routeSegments: ["[slug]"],
      },
      404,
      false,
      request,
      {}, // no matchedParams, no boundaryComponent override
      undefined,
      { headers: null, status: null },
    );

    const html = await response?.text();
    expect(html).toContain('data-params-slug="from-route"');
    expect(html).toContain('data-boundary="not-found"');
  });

  it("preserves sibling-intercept source pages in HTTP fallback RSC payloads", async () => {
    const { renderer } = createRenderer({
      rscRenderer(element) {
        return createStreamFromMarkup(JSON.stringify(element));
      },
    });
    const response = await renderer.renderHttpAccessFallback(
      {
        layouts: [],
        notFound: notFoundModule,
        params: {},
        pattern: "/foo/bar",
        routeSegments: ["foo", "bar"],
      },
      404,
      true,
      new Request("https://example.com/hoge"),
      { matchedParams: {} },
      undefined,
      { headers: null, status: null },
      { sourcePageSegments: ["foo", "bar", "(..)(..)hoge"] },
    );

    const payload = JSON.parse((await response?.text()) ?? "{}") as Record<string, unknown>;
    expect(payload.__srcPage).toEqual(["foo", "bar", "(..)(..)hoge", "page"]);
  });

  it("uses opts.layouts override instead of route.layouts", async () => {
    const { renderer } = createRenderer();
    const request = new Request("https://example.com/posts/missing");

    const response = await renderer.renderHttpAccessFallback(
      {
        layouts: [paramsLayoutModule], // route layout — should NOT appear
        layoutTreePositions: [1],
        notFound: notFoundModule,
        params: { slug: "missing" },
        pattern: "/[slug]",
        routeSegments: ["[slug]"],
      },
      404,
      false,
      request,
      {
        layouts: [overrideLayoutModule], // override — SHOULD appear
        matchedParams: { slug: "missing" },
      },
      undefined,
      { headers: null, status: null },
    );

    const html = await response?.text();
    expect(html).toContain('data-layout="override"');
    expect(html).not.toContain("data-params-slug");
    expect(html).toContain('data-boundary="not-found"');
  });
});

// Ported from Next.js: test/e2e/app-dir/default-error-page-ui/default-error-page-ui.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/default-error-page-ui/default-error-page-ui.test.ts
//
// When the app does not define `error.tsx`, `global-error.tsx`, etc., vinext
// must still render the same default error UI Next.js ships, including the
// 32x32 warning icon, the "This page couldn't load" heading, a "Reload"
// button, a "Back" button (client errors only), and an "ERROR <digest>"
// footer (server errors only). Without this, the renderer used to return
// null and the request bubbled up as a generic 500.
describe("app fallback renderer default global error UI", () => {
  it("renders the built-in default global error UI for client errors", async () => {
    const { renderer } = createRenderer();
    const request = new Request("https://example.com/trigger-error");

    const response = await renderer.renderErrorBoundary(
      {
        // No `error` module on the route — falls back to the default global error.
        layouts: [],
        params: {},
        pattern: "/trigger-error",
      },
      new Error("Test client error"),
      false,
      request,
      {},
      undefined,
      { headers: null, status: null },
    );

    expect(response?.status).toBe(500);
    expect(response?.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    const html = await response?.text();

    // 32x32 SVG warning icon (matches the test's `expect width/height === 32`).
    expect(html).toContain('width="32"');
    expect(html).toContain('height="32"');
    // Heading + curly apostrophe ("couldn’t").
    expect(html).toContain("<h1");
    expect(html).toContain("This page couldn’t load");
    // Client error message + "Reload" + "Back" buttons.
    expect(html).toContain("Reload to try again, or go back");
    expect(html).toContain(">Reload<");
    expect(html).toContain(">Back<");
    // Theme CSS is inlined so the test's color assertions still resolve.
    expect(html).toContain("--next-error-title");
    // No digest -> no "ERROR <digest>" footer.
    expect(html).not.toMatch(/ERROR\s+\w+/);
  });

  it("renders the server error variant with an ERROR <digest> footer", async () => {
    const { renderer } = createRenderer();
    const request = new Request("https://example.com/server-error");

    // Use a sanitizer that preserves the digest so the footer is emitted.
    const serverError = Object.assign(new Error("Test server error"), {
      digest: "1234567890",
    });

    const response = await renderer.renderErrorBoundary(
      {
        layouts: [],
        params: {},
        pattern: "/server-error",
      },
      serverError,
      false,
      request,
      {},
      undefined,
      { headers: null, status: null },
    );

    expect(response?.status).toBe(500);
    expect(response?.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    const html = await response?.text();
    // Server errors still render the same heading.
    expect(html).toContain("This page couldn’t load");
    // Server error variant of the message.
    expect(html).toContain("A server error occurred");
    // Server errors do not render the "Back" button.
    expect(html).not.toContain(">Back<");
    // Digest footer "ERROR <digest>" — the test uses /ERROR \w+/.
    expect(html).toMatch(/ERROR\s+1234567890/);
  });

  it("prefers a user-defined global error module over the default", async () => {
    function UserGlobalError({ error }: { error: { message?: string } }) {
      return React.createElement(
        "html",
        null,
        React.createElement(
          "body",
          null,
          React.createElement(
            "h1",
            { "data-user-global-error": "true" },
            `user-global-error:${error.message ?? ""}`,
          ),
        ),
      );
    }
    const userGlobalErrorModule = { default: UserGlobalError } satisfies TestModule;

    const { renderer } = createRenderer();
    // Re-create the renderer with a user-supplied global error module. The
    // createRenderer helper does not expose globalErrorModule directly, so
    // call createAppFallbackRenderer here instead via the same overrides path.
    // We instead test by inspecting that the default UI is replaced when a
    // user module is configured. Since the helper does not currently allow
    // overriding globalErrorModule, this assertion is encoded by re-creating
    // the renderer locally.
    const { createAppFallbackRenderer } =
      await import("../packages/vinext/src/server/app-fallback-renderer.js");
    const localRenderer = createAppFallbackRenderer({
      basePath: "",
      clearRequestContext() {},
      createRscOnErrorHandler: () => () => null,
      fontProviders: {
        buildFontLinkHeader: () => "",
        getFontOwners: () => null,
        getFontLinks: () => [],
        getFontPreloads: () => [],
        getFontStyles: () => [],
      },
      getNavigationContext: () => ({
        pathname: "/server-error",
        searchParams: new URLSearchParams(),
        params: {},
      }),
      globalErrorModule: userGlobalErrorModule,
      loadGlobalNotFoundModule: null,
      makeThenableParams: (p) => p,
      metadataRoutes: [],
      resolveChildSegments: () => [],
      rootBoundaries: {
        rootForbiddenModule: null,
        rootLayouts: [],
        rootNotFoundModule: null,
        rootUnauthorizedModule: null,
      },
      rscRenderer: renderElementToStream,
      sanitizer: (error) => error,
      ssrLoader: async () => ({
        async handleSsr(rscStream: ReadableStream<Uint8Array>) {
          return rscStream;
        },
      }),
    });

    void renderer;

    const request = new Request("https://example.com/server-error");
    const response = await localRenderer.renderErrorBoundary(
      {
        layouts: [],
        params: {},
        pattern: "/server-error",
      },
      new Error("from-user"),
      false,
      request,
      {},
      undefined,
      { headers: null, status: null },
    );

    const html = await response?.text();
    expect(html).toContain('data-user-global-error="true"');
    expect(html).toContain("user-global-error:from-user");
    // The default UI must NOT leak through.
    expect(html).not.toContain("This page couldn’t load");
  });
});

// Regression for #1454 — default App Router 404 must match Next.js's built-in
// not-found component ("This page could not be found." with trailing period).
describe("app fallback renderer default not-found UI", () => {
  it("renders the canonical 'This page could not be found.' body when no not-found.tsx exists", async () => {
    const { renderer } = createRenderer();
    const request = new Request("https://example.com/missing");

    const response = await renderer.renderNotFound(null, false, request, undefined, undefined, {
      headers: null,
      status: null,
    });

    expect(response?.status).toBe(404);
    const html = await response?.text();
    // Canonical message must contain the trailing period to match Next.js
    // (see .nextjs-ref/packages/next/src/client/components/builtin/not-found.tsx).
    expect(html).toContain("This page could not be found.");
    // Status code is surfaced as the <h1>.
    expect(html).toContain("404");
    // Old vinext default ("404 - Page not found") must NOT leak through.
    expect(html).not.toContain("404 - Page not found");
  });

  it("prefers a user-defined root not-found.tsx over the default", async () => {
    const { renderer } = createRenderer({ rootNotFoundModule: notFoundModule });
    const request = new Request("https://example.com/missing");

    const response = await renderer.renderNotFound(null, false, request, undefined, undefined, {
      headers: null,
      status: null,
    });

    expect(response?.status).toBe(404);
    const html = await response?.text();
    // The user-defined boundary wins.
    expect(html).toContain('data-boundary="not-found"');
    expect(html).toContain("Missing page");
    // The default not-found body must NOT leak through.
    expect(html).not.toContain("This page could not be found.");
  });
});

// Mirrors Next.js 16 experimental.globalNotFound behavior.
// Ported from Next.js: test/e2e/app-dir/global-not-found/{basic,both-present,not-present}.
// Source: https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/global-not-found
// In Next.js, `app/global-not-found.tsx` replaces the root layout for
// route-miss 404s — see createNotFoundLoaderTree in
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx#L495-L520
describe("app fallback renderer with globalNotFoundModule", () => {
  function RootLayout({ children }: { children: React.ReactNode }) {
    return React.createElement("html", { lang: "en" }, React.createElement("body", null, children));
  }
  const rootLayoutModule = { default: RootLayout } satisfies TestModule;

  function GlobalNotFound() {
    return React.createElement(
      "html",
      { "data-global-not-found": "true" },
      React.createElement(
        "body",
        null,
        React.createElement("h1", { id: "global-error-title" }, "global-not-found"),
      ),
    );
  }
  const globalNotFoundModule = { default: GlobalNotFound } satisfies TestModule;

  it("renders global-not-found for route-miss 404 without root layout wrapping", async () => {
    // Mirrors test/e2e/app-dir/global-not-found/basic:
    //   visiting /does-not-exist should produce global-not-found's own
    //   <html data-global-not-found="true"> document, not the root layout's.
    const { renderer } = createRenderer({
      globalNotFoundModule,
      rootLayoutModules: [rootLayoutModule],
    });
    const request = new Request("https://example.com/does-not-exist");

    // route = null mirrors the route-miss path in app-rsc-handler.ts:504.
    const response = await renderer.renderNotFound(null, false, request, undefined, undefined, {
      headers: null,
      status: null,
    });

    expect(response?.status).toBe(404);
    const html = await response?.text();
    expect(html).toContain('data-global-not-found="true"');
    expect(html).toContain('id="global-error-title"');
    expect(html).toContain("global-not-found");
    // Root layout was NOT applied — it would have rendered <html lang="en">.
    expect(html).not.toContain('lang="en"');
    // Nor its fonts: the render reads global-not-found's own (issue #4810).
    expect(response?.headers.get("link")).toBe(
      "</font.woff2?owners=global-not-found>; rel=preload",
    );
  });

  it("keeps the request that starts the global-not-found import alive until it settles", async () => {
    // The import is shared by every later route miss in the worker, and
    // workerd drops a canceled request's pending I/O.
    let releaseImport: () => void = () => {};
    const imported = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });
    const { renderer } = createRenderer({
      globalNotFoundEnabled: true,
      globalNotFoundLoader: async () => {
        await imported;
        return globalNotFoundModule;
      },
      rootLayoutModules: [rootLayoutModule],
    });
    const request = new Request("https://example.com/does-not-exist");
    const creator = { waitUntil: vi.fn() };

    const rendering = runWithExecutionContext(creator, () =>
      renderer.renderNotFound(null, false, request, undefined, undefined, {
        headers: null,
        status: null,
      }),
    );
    await vi.waitFor(() => expect(creator.waitUntil).toHaveBeenCalledOnce());
    releaseImport();
    expect((await rendering)?.status).toBe(404);
  });

  it("loads global-not-found outside the request context that triggered the 404", async () => {
    // The module is imported once per worker and cached, so if its top-level
    // scope could read the 404-triggering request, that first visitor's data
    // would be baked in for everyone after them.
    let moduleScopeCookieAccess = "loader-not-called";
    const { renderer } = createRenderer({
      globalNotFoundEnabled: true,
      globalNotFoundLoader: async () => {
        moduleScopeCookieAccess = await cookies().then(
          (jar) => `read:${jar.get("session")?.value ?? "none"}`,
          () => "rejected-no-request-context",
        );
        return globalNotFoundModule;
      },
      rootLayoutModules: [rootLayoutModule],
    });
    const request = new Request("https://example.com/does-not-exist", {
      headers: { cookie: "session=victim-secret" },
    });
    const requestContext = createRequestContext({
      headersContext: headersContextFromRequest(request),
    });

    const liveCookie = await runWithRequestContext(requestContext, async () => {
      // Read first: proves the request context really is active around the
      // 404 render, so the assertion below is isolation, not an absent context.
      const live = (await cookies()).get("session")?.value;
      await renderer.renderNotFound(null, false, request, undefined, undefined, {
        headers: null,
        status: null,
      });
      return live;
    });

    expect(liveCookie).toBe("victim-secret");
    expect(moduleScopeCookieAccess).toBe("rejected-no-request-context");
  });

  it("uses the route's not-found.tsx boundary when notFound() is called from a page", async () => {
    // Mirrors test/e2e/app-dir/global-not-found/basic, /call-not-found case:
    //   when notFound() is called inside a matched page, the regular
    //   not-found.tsx boundary should render inside the root layout, NOT the
    //   global-not-found.tsx document.
    const { renderer } = createRenderer({
      globalNotFoundModule,
      rootLayoutModules: [rootLayoutModule],
      rootNotFoundModule: notFoundModule,
    });
    const request = new Request("https://example.com/call-not-found");

    // route is non-null: simulates a matched page that called notFound().
    const response = await renderer.renderNotFound(
      {
        layouts: [rootLayoutModule],
        notFound: notFoundModule,
        params: {},
        pattern: "/call-not-found",
      },
      false,
      request,
      undefined,
      undefined,
      { headers: null, status: null },
    );

    expect(response?.status).toBe(404);
    const html = await response?.text();
    // Should render the regular not-found boundary inside the root layout.
    expect(html).toContain('data-boundary="not-found"');
    expect(html).toContain('lang="en"');
    // Should NOT render the global-not-found document.
    expect(html).not.toContain('data-global-not-found="true"');
  });

  it("falls back to default not-found when global-not-found is absent and route is null", async () => {
    // Mirrors test/e2e/app-dir/global-not-found/not-present: when the user
    // opted into experimental.globalNotFound but never created the file,
    // route-miss 404s should still serve the default 404 response, even when
    // the app defines a root not-found.tsx for explicit notFound() calls.
    const { renderer } = createRenderer({
      globalNotFoundModule: null,
      globalNotFoundEnabled: true,
      rootLayoutModules: [rootLayoutModule],
      rootNotFoundModule: notFoundModule,
    });
    const request = new Request("https://example.com/does-not-exist");

    const response = await renderer.renderNotFound(null, false, request, undefined, undefined, {
      headers: null,
      status: null,
    });

    expect(response?.status).toBe(404);
    const html = await response?.text();
    expect(html).toContain("This page could not be found.");
    expect(html).not.toContain('data-boundary="not-found"');
    expect(html).not.toContain('lang="en"');
    expect((html?.match(/<html/gi) ?? []).length).toBe(1);
    expect((html?.match(/<body/gi) ?? []).length).toBe(1);
    // It renders without the root layout, so without its fonts either: it
    // reads the global-not-found render's owners, not the routeless ones.
    expect(response?.headers.get("link")).toBe(
      "</font.woff2?owners=global-not-found>; rel=preload",
    );
  });

  it("keeps root not-found for explicit notFound when global-not-found is absent", async () => {
    const { renderer } = createRenderer({
      globalNotFoundEnabled: true,
      rootLayoutModules: [rootLayoutModule],
      rootNotFoundModule: notFoundModule,
    });
    const request = new Request("https://example.com/call-not-found");

    const response = await renderer.renderNotFound(
      {
        layouts: [rootLayoutModule],
        notFound: notFoundModule,
        params: {},
        pattern: "/call-not-found",
      },
      false,
      request,
      undefined,
      undefined,
      { headers: null, status: null },
    );

    expect(response?.status).toBe(404);
    const html = await response?.text();
    expect(html).toContain('data-boundary="not-found"');
    expect(html).toContain('lang="en"');
  });

  it("does not use global-not-found for non-404 access fallbacks (403, 401)", async () => {
    // global-not-found only applies to 404. Other HTTP access fallbacks
    // (forbidden / unauthorized) keep their normal behavior.
    function ForbiddenBoundary() {
      return React.createElement("p", { "data-boundary": "forbidden" }, "Forbidden");
    }
    const forbiddenModule = { default: ForbiddenBoundary } satisfies TestModule;

    const { renderer } = createRenderer({
      globalNotFoundModule,
      rootLayoutModules: [rootLayoutModule],
    });
    const request = new Request("https://example.com/admin");

    // statusCode 403 with route = null. Should NOT trigger global-not-found.
    // With no boundary configured, the renderer returns null.
    const response = await renderer.renderHttpAccessFallback(
      null,
      403,
      false,
      request,
      { boundaryComponent: forbiddenModule.default },
      undefined,
      { headers: null, status: null },
    );

    expect(response?.status).toBe(403);
    const html = await response?.text();
    expect(html).toContain('data-boundary="forbidden"');
    // 403 wraps in the root layout (not global-not-found).
    expect(html).toContain('lang="en"');
    expect(html).not.toContain('data-global-not-found="true"');
  });
});

// Ported from Next.js: packages/next/src/build/webpack/loaders/next-app-loader/index.ts
// (the /_not-found root segment holds every file of the app directory) and
// packages/next/src/server/app-render/create-component-tree.tsx (its checks).
describe("app fallback renderer route miss without a component default export", () => {
  const missingDefault = { a: 1 } as unknown as TestModule;
  const loaders = (overrides: {
    layout?: TestModule;
    error?: TestModule;
    forbidden?: TestModule;
  }) => ({
    layout: overrides.layout ? async () => overrides.layout! : null,
    error: overrides.error ? async () => overrides.error! : null,
    loading: null,
    forbidden: overrides.forbidden ? async () => overrides.forbidden! : null,
    unauthorized: null,
  });
  const renderRouteMiss = async (options: Parameters<typeof createRenderer>[0]) => {
    const { renderer } = createRenderer(options);
    const response = await renderer.renderNotFound(
      null,
      false,
      new Request("https://example.com/missing"),
      undefined,
      undefined,
      { headers: null, status: null },
    );
    return {
      status: response?.status,
      marker: response?.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER),
      body: (await response?.text()) ?? "",
    };
  };

  // The build's prerender answers the not-found page's own error with a 500
  // marked `not-found`, its body the error.
  it("checks the app directory's error file", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      expect(
        await renderRouteMiss({ appRootSegmentLoaders: loaders({ error: missingDefault }) }),
      ).toEqual({
        status: 500,
        marker: "not-found",
        body: 'Error: The default export is not a React Component in "/_not-found/error"',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // An app directory file whose module throws fails the 404's prerender too,
  // as it fails next build's /_not-found.
  it("fails the prerender when an app directory file's module throws", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      expect(
        await renderRouteMiss({
          appRootSegmentLoaders: {
            error: async () => {
              throw new Error("module evaluation failed");
            },
            loading: null,
            forbidden: null,
            unauthorized: null,
          },
        }),
      ).toEqual({
        status: 500,
        marker: "not-found",
        body: "Error: module evaluation failed",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Without app/layout, the root forbidden file is the app directory's own,
  // checked only with authInterrupts.
  it("checks the app directory's forbidden file without app/layout, with authInterrupts", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      const options = {
        appRootSegmentLoaders: loaders({ forbidden: missingDefault }),
        hasAppRootLayout: false,
      };
      expect(await renderRouteMiss({ ...options, authInterrupts: true })).toEqual({
        status: 500,
        marker: "not-found",
        body: 'Error: The default export is not a React Component in "/_not-found/forbidden"',
      });
      expect((await renderRouteMiss(options)).status).toBe(404);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  // app/layout is scanned on its own: an app whose routes list no layout (one
  // without a page, say) leaves rootLayouts empty, but Next.js's /_not-found
  // root segment holds app/layout all the same. global-not-found replaces it.
  it("checks the scanned app/layout when no route lists it", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      const options = {
        appRootSegmentLoaders: loaders({ layout: missingDefault }),
        hasAppRootLayout: false,
      };
      expect(await renderRouteMiss(options)).toEqual({
        status: 500,
        marker: "not-found",
        body: 'Error: The default export is not a React Component in "/_not-found/layout"',
      });
      expect(
        (
          await renderRouteMiss({
            ...options,
            globalNotFoundEnabled: true,
            globalNotFoundModule: { default: () => React.createElement("html") },
          })
        ).status,
      ).toBe(404);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // global-not-found holds the root segment in place of the root layout, so a
  // module that throws fails the 404's prerender as the other root files do.
  it("fails the prerender when global-not-found's module throws", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      expect(
        await renderRouteMiss({
          globalNotFoundEnabled: true,
          globalNotFoundLoader: async () => {
            throw new Error("global-not-found evaluation failed");
          },
        }),
      ).toEqual({
        status: 500,
        marker: "not-found",
        body: "Error: global-not-found evaluation failed",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Like global-not-found's, the import runs outside the request that
  // triggered the 404, so the module's scope can't read that request.
  it("loads the app directory's files outside the request context", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    let moduleScopeCookieAccess = "loader-not-called";
    try {
      const { renderer } = createRenderer({
        appRootSegmentLoaders: {
          error: async () => {
            moduleScopeCookieAccess = await cookies().then(
              (jar) => `read:${jar.get("session")?.value ?? "none"}`,
              () => "rejected-no-request-context",
            );
            return routeErrorModule;
          },
          loading: null,
          forbidden: null,
          unauthorized: null,
        },
      });
      const request = new Request("https://example.com/missing", {
        headers: { cookie: "session=victim-secret" },
      });
      const requestContext = createRequestContext({
        headersContext: headersContextFromRequest(request),
      });
      const liveCookie = await runWithRequestContext(requestContext, async () => {
        const live = (await cookies()).get("session")?.value;
        await renderer.renderNotFound(null, false, request, undefined, undefined, {
          headers: null,
          status: null,
        });
        return live;
      });
      expect(liveCookie).toBe("victim-secret");
      expect(moduleScopeCookieAccess).toBe("rejected-no-request-context");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// Next.js's build never prerenders a dynamic /_not-found page: one whose
// layout or page segment (the root layout and the not-found file, or
// global-not-found alone) exports `revalidate = 0` or `dynamic =
// "force-dynamic"` (build/index.ts, reduceAppConfig). The build's prerender
// leaves it to runtime without rendering it.
describe("app fallback renderer route miss with a dynamic segment config", () => {
  function ThrowingLayout(): never {
    throw new Error("layout error");
  }
  const revalidateZeroLayout = { default: ThrowingLayout, revalidate: 0 };
  const forceDynamicLayout = { default: ThrowingLayout, dynamic: "force-dynamic" };
  const renderRouteMiss = async (
    options: Parameters<typeof createRenderer>[0],
    { staticExport = false } = {},
  ) => {
    const { renderer } = createRenderer(options);
    const response = await renderer.renderNotFound(
      null,
      false,
      new Request("https://example.com/missing", {
        headers: staticExport ? { [VINEXT_PRERENDER_STATIC_EXPORT_HEADER]: "1" } : {},
      }),
      undefined,
      undefined,
      { headers: null, status: null },
    );
    return {
      status: response?.status,
      cacheLife: response?.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER) ?? null,
      marker: response?.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER) ?? null,
      body: (await response?.text()) ?? "",
    };
  };
  const leftToRuntime = {
    status: 404,
    cacheLife: null,
    marker: VINEXT_PRERENDER_NOT_FOUND_DYNAMIC,
    body: "",
  };
  it.each([
    ["revalidate = 0", revalidateZeroLayout],
    ['dynamic = "force-dynamic"', forceDynamicLayout],
  ])("leaves the 404 to runtime under a root layout with %s", async (_, layout) => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      expect(await renderRouteMiss({ rootLayoutModules: [layout] })).toEqual(leftToRuntime);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("leaves the 404 to runtime when the not-found file has revalidate = 0", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      expect(
        await renderRouteMiss({
          rootLayoutModules: [overrideLayoutModule],
          rootNotFoundModule: { default: NotFoundBoundary, revalidate: 0 } as TestModule,
        }),
      ).toEqual(leftToRuntime);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Next.js never prerenders it, so its files aren't checked either.
  it("leaves the 404 to runtime before checking the not-found file's default export", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      expect(
        await renderRouteMiss({
          rootLayoutModules: [forceDynamicLayout],
          rootNotFoundModule: { a: 1 } as unknown as TestModule,
        }),
      ).toEqual(leftToRuntime);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Next.js decides from the layout and page config alone, so the root
  // boundary files never load, and one whose module throws can't fail it.
  it("leaves the 404 to runtime without loading the root boundary files", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    const boundaryLoader = vi.fn(async (): Promise<TestModule> => {
      throw new Error("module evaluation failed");
    });
    try {
      expect(
        await renderRouteMiss({
          rootLayoutModules: [revalidateZeroLayout],
          authInterrupts: true,
          appRootSegmentLoaders: {
            template: boundaryLoader,
            error: boundaryLoader,
            loading: boundaryLoader,
            forbidden: boundaryLoader,
            unauthorized: boundaryLoader,
          },
        }),
      ).toEqual(leftToRuntime);
      expect(boundaryLoader).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The reduced config takes each segment's last `dynamic` and `revalidate`,
  // so a not-found file that overrides the root layout's gets prerendered.
  // The render loads the root boundary files, then bails out at the dynamic
  // root layout (createComponentTreeInternal), so a throwing boundary module
  // still fails it.
  describe.each([
    [
      'dynamic = "force-dynamic" under a force-static not-found file',
      forceDynamicLayout,
      { default: NotFoundBoundary, dynamic: "force-static" },
    ],
    [
      "revalidate = 0 under a not-found file with revalidate = 60",
      revalidateZeroLayout,
      { default: NotFoundBoundary, revalidate: 60 },
    ],
  ])("a root layout with %s", (_, layout, notFound) => {
    it("leaves the 404 to runtime once the root boundary files load", async () => {
      vi.stubEnv("VINEXT_PRERENDER", "1");
      const errorLoader = vi.fn(async () => routeErrorModule);
      try {
        expect(
          await renderRouteMiss({
            rootLayoutModules: [layout],
            rootNotFoundModule: notFound as TestModule,
            appRootSegmentLoaders: {
              error: errorLoader,
              loading: null,
              forbidden: null,
              unauthorized: null,
            },
          }),
        ).toEqual(leftToRuntime);
        expect(errorLoader).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    // Next.js loads the root template before the boundary files and before
    // it reads the layout's config, so a template that fails, even slowly,
    // fails it before the boundary files run.
    it("fails the prerender when the root template's module throws", async () => {
      vi.stubEnv("VINEXT_PRERENDER", "1");
      const errorLoader = vi.fn(async (): Promise<TestModule> => {
        throw new Error("error boundary evaluation failed");
      });
      try {
        expect(
          await renderRouteMiss({
            rootLayoutModules: [layout],
            rootNotFoundModule: notFound as TestModule,
            appRootSegmentLoaders: {
              template: async () => {
                await new Promise((resolve) => setTimeout(resolve, 10));
                throw new Error("template evaluation failed");
              },
              error: errorLoader,
              loading: null,
              forbidden: null,
              unauthorized: null,
            },
          }),
        ).toEqual({
          status: 500,
          cacheLife: null,
          marker: "not-found",
          body: "Error: template evaluation failed",
        });
        expect(errorLoader).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("fails the prerender when a root boundary file's module throws", async () => {
      vi.stubEnv("VINEXT_PRERENDER", "1");
      try {
        expect(
          await renderRouteMiss({
            rootLayoutModules: [layout],
            rootNotFoundModule: notFound as TestModule,
            appRootSegmentLoaders: {
              error: async () => {
                throw new Error("module evaluation failed");
              },
              loading: null,
              forbidden: null,
              unauthorized: null,
            },
          }),
        ).toEqual({
          status: 500,
          cacheLife: null,
          marker: "not-found",
          body: "Error: module evaluation failed",
        });
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  // global-not-found replaces the root layout in the /_not-found tree, so only
  // its own segment config counts.
  it("reads global-not-found's segment config in place of the root layout's", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      const globalNotFound = { default: () => React.createElement("html", null, "global") };
      const staticGlobalNotFound = await renderRouteMiss({
        rootLayoutModules: [forceDynamicLayout],
        globalNotFoundModule: globalNotFound,
      });
      expect(staticGlobalNotFound.status).toBe(404);
      expect(staticGlobalNotFound.cacheLife).toBeNull();
      expect(staticGlobalNotFound.body).toContain("global");
      expect(
        await renderRouteMiss({
          rootLayoutModules: [overrideLayoutModule],
          globalNotFoundModule: { ...globalNotFound, revalidate: 0 } as TestModule,
        }),
      ).toEqual(leftToRuntime);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Ported from Next.js: test/production/segment-config-precedence/segment-config-precedence-global-not-found.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/production/segment-config-precedence/segment-config-precedence-global-not-found.test.ts
  it("ignores deployment-only exports on global-not-found while preserving revalidate during prerender", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      const globalNotFound = {
        default: () => React.createElement("html", null, "global-404"),
        runtime: "edge",
        preferredRegion: "sfo1",
        maxDuration: 67,
        revalidate: 37,
      } as TestModule;
      const { renderer } = createRenderer({
        rootLayoutModules: [forceDynamicLayout],
        globalNotFoundModule: globalNotFound,
      });
      const response = await renderer.renderNotFound(
        null,
        false,
        new Request("https://example.com/missing"),
        undefined,
        undefined,
        { headers: null, status: null },
        { isEdgeRuntime: true },
      );

      expect(response?.status).toBe(404);
      expect(response?.headers.get("x-edge-runtime")).toBeNull();
      expect(response?.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER)).toBe(
        JSON.stringify({ revalidate: 37 }),
      );
      expect(await response?.text()).toContain("global-404");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("caches and revalidates global-not-found in production without marking it edge", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      let renders = 0;
      const globalNotFound = {
        default: () => {
          renders += 1;
          return React.createElement("html", null, `render-${renders}`);
        },
        runtime: "edge",
        preferredRegion: "sfo1",
        maxDuration: 67,
        revalidate: 37,
      } as TestModule;

      const store = new Map<
        string,
        {
          value: any;
          cacheControl: any;
          tags?: string[];
          isStale?: boolean;
        }
      >();
      const scheduledRegenerations: Promise<void>[] = [];

      const { renderer } = createRenderer({
        globalNotFoundModule: globalNotFound,
        isrCache: {
          draftModeSecret: "",
          expireSeconds: 31536000,
          async isrGet(key) {
            const entry = store.get(key);
            if (!entry) return null;
            return {
              value: {
                value: entry.value,
                cacheControl: entry.cacheControl,
                lastModified: Date.now(),
              },
              isStale: entry.isStale === true,
            };
          },
          isrHtmlKey: () => "app:/404:html",
          async isrSet(key, data, policy) {
            store.set(key, {
              value: data,
              cacheControl: policy.cacheControl,
              tags: policy.tags,
              isStale: false,
            });
          },
          scheduleBackgroundRegeneration(_key, renderFn) {
            scheduledRegenerations.push(renderFn());
          },
        },
      });

      const first = await renderer.renderNotFound(
        null,
        false,
        new Request("https://example.com/missing-1"),
        undefined,
        undefined,
        { headers: null, status: null },
        { isEdgeRuntime: true },
      );
      expect(first?.status).toBe(404);
      expect(first?.headers.get("x-edge-runtime")).toBeNull();
      expect(first?.headers.get("x-nextjs-cache")).toBe("MISS");
      expect(await first?.text()).toContain("render-1");
      expect(store.get("app:/404:html")?.cacheControl).toEqual({
        revalidate: 37,
        expire: 31536000,
      });

      const second = await renderer.renderNotFound(
        null,
        false,
        new Request("https://example.com/missing-2"),
        undefined,
        undefined,
        { headers: null, status: null },
      );
      expect(second?.status).toBe(404);
      expect(second?.headers.get("x-edge-runtime")).toBeNull();
      expect(second?.headers.get("x-nextjs-cache")).toBe("HIT");
      expect(await second?.text()).toContain("render-1");
      expect(renders).toBe(1);

      store.get("app:/404:html")!.isStale = true;
      const stale = await renderer.renderNotFound(
        null,
        false,
        new Request("https://example.com/missing-3"),
        undefined,
        undefined,
        { headers: null, status: null },
      );
      expect(stale?.status).toBe(404);
      expect(stale?.headers.get("x-edge-runtime")).toBeNull();
      expect(stale?.headers.get("x-nextjs-cache")).toBe("STALE");
      expect(await stale?.text()).toContain("render-1");
      expect(scheduledRegenerations).toHaveLength(1);
      await Promise.all(scheduledRegenerations);

      const revalidated = await renderer.renderNotFound(
        null,
        false,
        new Request("https://example.com/missing-4"),
        undefined,
        undefined,
        { headers: null, status: null },
      );
      expect(revalidated?.status).toBe(404);
      expect(revalidated?.headers.get("x-edge-runtime")).toBeNull();
      expect(revalidated?.headers.get("x-nextjs-cache")).toBe("HIT");
      expect(await revalidated?.text()).toContain("render-2");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // A static export renders every page it doesn't prerender
  // (export/index.ts), so the render loads the root template and boundary
  // files, then bails out at the first dynamic segment from the root down
  // (createComponentTreeInternal): at a force-dynamic one it fails the export,
  // so the 404 is marked; at revalidate = 0 it only leaves the page out.
  describe("in a static export", () => {
    const leftToRuntimeForceDynamic = {
      ...leftToRuntime,
      marker: VINEXT_PRERENDER_NOT_FOUND_FORCE_DYNAMIC,
    };
    const forceDynamicNotFound = { default: NotFoundBoundary, dynamic: "force-dynamic" };
    const boundaryLoaders = (error: () => Promise<TestModule>) => ({
      template: null,
      error,
      loading: null,
      forbidden: null,
      unauthorized: null,
    });

    it.each([
      ["a root layout with revalidate = 0", revalidateZeroLayout, undefined, leftToRuntime],
      [
        'a root layout with dynamic = "force-dynamic"',
        forceDynamicLayout,
        undefined,
        leftToRuntimeForceDynamic,
      ],
      [
        "a force-dynamic not-found file",
        overrideLayoutModule,
        forceDynamicNotFound,
        leftToRuntimeForceDynamic,
      ],
      [
        "a force-dynamic not-found file under a root layout with revalidate = 0",
        { ...overrideLayoutModule, revalidate: 0 },
        forceDynamicNotFound,
        leftToRuntime,
      ],
      [
        "a not-found file with revalidate = 0",
        overrideLayoutModule,
        { default: NotFoundBoundary, revalidate: 0 },
        leftToRuntime,
      ],
    ])(
      "leaves the 404 out at %s once the root boundary files load",
      async (_, layout, notFound, expected) => {
        vi.stubEnv("VINEXT_PRERENDER", "1");
        const errorLoader = vi.fn(async () => routeErrorModule);
        try {
          expect(
            await renderRouteMiss(
              {
                rootLayoutModules: [layout as TestModule],
                ...(notFound ? { rootNotFoundModule: notFound as TestModule } : {}),
                appRootSegmentLoaders: boundaryLoaders(errorLoader),
              },
              { staticExport: true },
            ),
          ).toEqual(expected);
          expect(errorLoader).toHaveBeenCalledOnce();
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );

    it.each([
      ["revalidate = 0", revalidateZeroLayout],
      ['dynamic = "force-dynamic"', forceDynamicLayout],
    ])(
      "fails the 404 when the root template's module throws under a root layout with %s",
      async (_, layout) => {
        vi.stubEnv("VINEXT_PRERENDER", "1");
        try {
          expect(
            await renderRouteMiss(
              {
                rootLayoutModules: [layout],
                appRootSegmentLoaders: {
                  ...boundaryLoaders(async () => routeErrorModule),
                  template: async () => {
                    throw new Error("template evaluation failed");
                  },
                },
              },
              { staticExport: true },
            ),
          ).toEqual({
            status: 500,
            cacheLife: null,
            marker: "not-found",
            body: "Error: template evaluation failed",
          });
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );

    // Next.js awaits each root segment file before it starts the next, so a
    // slow error file that throws fails it before the later files load.
    it("loads the root boundary files one at a time", async () => {
      vi.stubEnv("VINEXT_PRERENDER", "1");
      const laterLoader = vi.fn(async (): Promise<TestModule> => {
        throw new Error("later boundary evaluation failed");
      });
      try {
        expect(
          await renderRouteMiss(
            {
              rootLayoutModules: [forceDynamicLayout],
              authInterrupts: true,
              appRootSegmentLoaders: {
                template: null,
                error: async () => {
                  await new Promise((resolve) => setTimeout(resolve, 10));
                  throw new Error("error boundary evaluation failed");
                },
                loading: laterLoader,
                forbidden: laterLoader,
                unauthorized: laterLoader,
              },
            },
            { staticExport: true },
          ),
        ).toEqual({
          status: 500,
          cacheLife: null,
          marker: "not-found",
          body: "Error: error boundary evaluation failed",
        });
        expect(laterLoader).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("renders a static 404", async () => {
      vi.stubEnv("VINEXT_PRERENDER", "1");
      try {
        const response = await renderRouteMiss(
          { rootLayoutModules: [overrideLayoutModule] },
          { staticExport: true },
        );
        expect(response.status).toBe(404);
        expect(response.cacheLife).toBeNull();
        expect(response.body).toContain("data-layout");
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("renders the 404 outside the build's prerender", async () => {
    const response = await renderRouteMiss({
      rootLayoutModules: [{ ...overrideLayoutModule, revalidate: 0 } as TestModule],
    });
    expect(response.status).toBe(404);
    expect(response.cacheLife).toBeNull();
    expect(response.body).toContain("data-layout");
  });
});

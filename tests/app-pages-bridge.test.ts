import {
  CACHEABILITY_REQUEST_STATE,
  readRouteCacheabilityState,
} from "../packages/vinext/src/shims/cacheability-classification.js";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  matchPagesFallbackRoute,
  renderPagesFallback,
  type PagesEntry,
} from "../packages/vinext/src/server/app-pages-bridge.js";
import type { AppMiddlewareContext } from "../packages/vinext/src/server/app-middleware.js";
import { handlePagesApiRoute } from "../packages/vinext/src/server/pages-api-route.js";
import { VINEXT_PAGES_NO_FALLBACK_HEADER } from "../packages/vinext/src/server/headers.js";
import { pagesNoFallbackHeaderValue } from "../packages/vinext/src/server/pages-no-fallback.js";
import { isLocaleRedirect } from "../packages/vinext/src/server/pages-i18n.js";
import {
  DefaultCdnCacheAdapter,
  setCdnCacheAdapter,
  type CdnCacheAdapter,
  type CdnResponseHeaders,
} from "../packages/vinext/src/shims/cdn-cache.js";
import {
  runWithExecutionContext,
  type ExecutionContextLike,
} from "../packages/vinext/src/shims/request-context.js";

// A CDN adapter that, like the Cloudflare one, clears the provider policy and
// tags it owns for a non-cacheable policy.
const providerClearingAdapter: CdnCacheAdapter = {
  buildResponseHeaders: ({ cacheControl }): CdnResponseHeaders =>
    /no-store|private/.test(cacheControl ?? "")
      ? {
          "Cache-Control": cacheControl ?? null,
          "Cloudflare-CDN-Cache-Control": null,
          "Cache-Tag": null,
        }
      : { "Cache-Control": cacheControl ?? null, "Cloudflare-CDN-Cache-Control": "max-age=60" },
  ownsBackgroundRevalidation: false,
  async get() {
    return null;
  },
  async revalidateTag() {},
  async set() {},
};

describe("matchPagesFallbackRoute", () => {
  const request = new Request("https://example.test/fr/about", {
    headers: { "accept-language": "fr" },
  });
  const pageMatch = { route: { isDynamic: false, pattern: "/about" } };
  const apiMatch = { route: { isDynamic: true, pattern: "/api/:slug" } };

  // The request-stage Pages entry exports only the matchers.
  it("matches with a matchers-only entry", () => {
    const matchPageRoute = vi.fn(() => pageMatch);
    const matchApiRoute = vi.fn(() => apiMatch);
    const pagesEntry: PagesEntry = { matchApiRoute, matchPageRoute };

    expect(matchPagesFallbackRoute(pagesEntry, "/fr/about", request)).toBe(pageMatch);
    expect(matchPageRoute).toHaveBeenCalledWith("/fr/about", request);
    expect(matchPagesFallbackRoute(pagesEntry, "/api/users", request)).toBe(apiMatch);
    expect(matchApiRoute).toHaveBeenCalledWith("/api/users", request);
    expect(matchPageRoute).toHaveBeenCalledOnce();
  });

  it("matches API paths only against API routes", () => {
    const pagesEntry: PagesEntry = {
      matchApiRoute: () => null,
      matchPageRoute: () => pageMatch,
    };

    expect(matchPagesFallbackRoute(pagesEntry, "/api", request)).toBeNull();
    expect(matchPagesFallbackRoute(pagesEntry, "/api/users", request)).toBeNull();
    expect(matchPagesFallbackRoute(pagesEntry, "/apis", request)).toBe(pageMatch);
  });

  // renderPagesFallback renders a path no App route matches for an entry
  // without matchers, and leaves it to routing when that render answers 404.
  it("reports an entry without matchers as leaving each unmatched path to its render", () => {
    const pagesEntry: PagesEntry = {
      handleApiRoute: () => new Response("api"),
      renderPage: () => new Response("page"),
    };

    expect(matchPagesFallbackRoute(pagesEntry, "/about", request)).toBe("indeterminate");
    expect(matchPagesFallbackRoute(pagesEntry, "/api/users", request)).toBe("indeterminate");
    expect(matchPagesFallbackRoute({}, "/about", request)).toBeNull();
    expect(matchPagesFallbackRoute({}, "/api/users", request)).toBeNull();
  });
});

describe("renderPagesFallback", () => {
  const defaultDeps = {
    loadPagesEntry: () => ({}) as PagesEntry,
    buildRequestHeaders: (reqHeaders: Headers, mwHeaders: Headers) => {
      const merged = new Headers(reqHeaders);
      for (const [k, v] of mwHeaders) {
        merged.set(k, v);
      }
      return merged;
    },
    applyRouteHandlerMiddlewareContext: (res: Response, mwCtx: AppMiddlewareContext) => {
      const mergedHeaders = new Headers(res.headers);
      if (mwCtx.headers) {
        for (const [k, v] of mwCtx.headers) {
          mergedHeaders.set(k, v);
        }
      }
      return new Response(res.body, {
        status: mwCtx.status ?? res.status,
        headers: mergedHeaders,
      });
    },
    getDraftModeCookieHeader: (): string | null | undefined => null,
  };

  async function renderHybridEdgeApiResponse(hostRuntime: "node" | "worker") {
    const text = "Example Domain";
    const encodedBody = gzipSync(text);
    const handlerResponse =
      hostRuntime === "node"
        ? new Response(text, {
            headers: {
              "content-encoding": "gzip",
              "content-length": String(encodedBody.byteLength),
              "content-type": "text/plain",
              "transfer-encoding": "chunked",
            },
          })
        : new Response(encodedBody, {
            headers: {
              "content-encoding": "gzip",
              "content-length": String(encodedBody.byteLength),
              "content-type": "text/plain",
              "transfer-encoding": "chunked",
            },
          });
    const observedRuntimes: Array<"node" | "worker"> = [];
    const handleApiRoute: NonNullable<PagesEntry["handleApiRoute"]> = (
      request,
      url,
      _ctx,
      trustedRevalidateOrigin,
      edgeRuntime,
    ) => {
      observedRuntimes.push(edgeRuntime);
      return handlePagesApiRoute({
        edgeRuntime,
        match: {
          params: {},
          route: {
            pattern: "/api/proxy",
            module: {
              config: { runtime: "edge" },
              default: () => handlerResponse,
            },
          },
        },
        request,
        trustedRevalidateOrigin,
        url,
      });
    };
    const executionContext: ExecutionContextLike = {
      hostRuntime,
      waitUntil(_promise) {},
    };
    const request = new Request("http://localhost/api/proxy");
    const response = await runWithExecutionContext(executionContext, () =>
      renderPagesFallback(
        {
          isRscRequest: false,
          middlewareContext: { headers: null, requestHeaders: null, status: null },
          request,
          url: new URL(request.url),
        },
        {
          ...defaultDeps,
          loadPagesEntry: () => ({ handleApiRoute }),
        },
      ),
    );

    return { encodedBody, observedRuntimes, response };
  }

  it("passes cacheability execution context into the separate Pages renderer", async () => {
    const context = { waitUntil() {} };
    const request = new Request("https://example.com/page");
    const renderPage = vi.fn(async (_request, _url, _manifest, receivedContext) => {
      expect(receivedContext).toBe(context);
      return new Response("page");
    });
    const response = await runWithExecutionContext(context, () =>
      renderPagesFallback(
        {
          isRscRequest: false,
          request,
          url: new URL(request.url),
          middlewareContext: { headers: null, requestHeaders: null, status: null },
        },
        { ...defaultDeps, loadPagesEntry: () => ({ renderPage }) },
      ),
    );
    expect(renderPage).toHaveBeenCalledOnce();
    await expect(response?.text()).resolves.toBe("page");
  });

  // A page the build found static can still run a getInitialProps that reads
  // the request, so an entry every host shares cannot store its render.
  // A Workers Cache probe classifies the same render, so it sees it as dynamic.
  it.each([
    ["admit", true, "initial", "getInitialProps render shares a cache entry across hosts"],
    ["probe", true, "initial", "getInitialProps render shares a cache entry across hosts"],
    ["admit", true, "static", undefined],
    ["admit", false, "initial", undefined],
  ] as const)(
    "marks the render dynamic in %s mode when shared across hosts is %s and the page is %s",
    async (mode, sharedAcrossHosts, runtimeDataKind, reason) => {
      const context = { waitUntil() {}, [CACHEABILITY_REQUEST_STATE]: { mode } };
      const request = new Request("https://example.com/page");
      const getRuntimePageDataKind = vi.fn(() => runtimeDataKind);
      await runWithExecutionContext(context, () =>
        renderPagesFallback(
          {
            isRscRequest: false,
            request,
            sharedAcrossHosts,
            url: new URL(request.url),
            middlewareContext: { headers: null, requestHeaders: null, status: null },
          },
          {
            ...defaultDeps,
            loadPagesEntry: () => ({
              getRuntimePageDataKind,
              matchPageRoute: () => ({ route: { isDynamic: false, pattern: "/page" } }),
              renderPage: async () => new Response("page"),
            }),
          },
        ),
      );
      const state = context[CACHEABILITY_REQUEST_STATE] as { forcedDynamicReason?: string };
      expect(state.forcedDynamicReason).toBe(reason);
      expect(getRuntimePageDataKind).toHaveBeenCalledTimes(sharedAcrossHosts ? 1 : 0);
    },
  );

  it("passes cacheability context and ownership into the separate Pages API renderer", async () => {
    const context = { waitUntil() {}, [CACHEABILITY_REQUEST_STATE]: { mode: "admit" as const } };
    const request = new Request("https://example.com/api/page");
    const handleApiRoute = vi.fn(async (_request, _url, receivedContext) => {
      expect(receivedContext).toBe(context);
      expect(readRouteCacheabilityState()?.route).toEqual({
        kind: "pages-api",
        pattern: "/api/page",
      });
      return new Response("api");
    });
    const response = await runWithExecutionContext(context, () =>
      renderPagesFallback(
        {
          isRscRequest: false,
          request,
          url: new URL(request.url),
          middlewareContext: { headers: null, requestHeaders: null, status: null },
        },
        {
          ...defaultDeps,
          loadPagesEntry: () => ({
            handleApiRoute,
            matchApiRoute: () => ({ route: { isDynamic: false, pattern: "/api/page" } }),
          }),
        },
      ),
    );
    expect(handleApiRoute).toHaveBeenCalledOnce();
    await expect(response?.text()).resolves.toBe("api");
  });

  it("passes staged response headers to Pages API and GSSP user code", async () => {
    // Ported from Next.js:
    // test/e2e/middleware-custom-matchers/app/pages/index.js
    // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-custom-matchers/app/pages/index.js
    const initialResponseHeaders = new Headers({
      "x-config-variant": "preview",
      "x-from-middleware": "present",
    });
    const apiRequest = new Request("http://localhost/api/headers");
    const handleApiRoute = vi.fn<NonNullable<PagesEntry["handleApiRoute"]>>(
      (_request, _url, _ctx, _origin, _runtime, headers) => {
        expect(headers).toEqual(initialResponseHeaders);
        return new Response("api");
      },
    );
    await renderPagesFallback(
      {
        initialResponseHeaders,
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        request: apiRequest,
        url: new URL(apiRequest.url),
      },
      { ...defaultDeps, loadPagesEntry: () => ({ handleApiRoute }) },
    );

    const pageRequest = new Request("http://localhost/page");
    const renderPage = vi.fn<NonNullable<PagesEntry["renderPage"]>>(
      (_request, _url, _query, _parsedUrl, _middlewareHeaders, _options, headers) => {
        expect(headers).toEqual(initialResponseHeaders);
        return new Response("page");
      },
    );
    await renderPagesFallback(
      {
        initialResponseHeaders,
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        request: pageRequest,
        url: new URL(pageRequest.url),
      },
      { ...defaultDeps, loadPagesEntry: () => ({ renderPage }) },
    );

    expect(handleApiRoute).toHaveBeenCalledOnce();
    expect(renderPage).toHaveBeenCalledOnce();
  });

  it("keeps the request body for the App Router when no Pages route matches", async () => {
    const body = new FormData();
    body.set("message", "hello");
    const request = new Request("http://localhost/contact", { method: "POST", body });
    const matchPageRoute = vi.fn<NonNullable<PagesEntry["matchPageRoute"]>>(() => null);
    const renderPage = vi.fn<NonNullable<PagesEntry["renderPage"]>>(() => new Response("page"));

    const response = await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: {
          headers: null,
          requestHeaders: new Headers({ "x-from-middleware": "1" }),
          status: null,
        },
        request,
        url: new URL(request.url),
      },
      { ...defaultDeps, loadPagesEntry: () => ({ matchPageRoute, renderPage }) },
    );

    expect(response).toBeNull();
    expect(matchPageRoute.mock.calls[0]?.[1].headers.get("x-from-middleware")).toBe("1");
    expect(renderPage).not.toHaveBeenCalled();
    expect(request.bodyUsed).toBe(false);
    expect((await request.formData()).get("message")).toBe("hello");
  });

  it("passes the request body and middleware headers to a matched Pages route", async () => {
    const request = new Request("http://localhost/contact", { method: "POST", body: "hello" });
    const renderPage = vi.fn<NonNullable<PagesEntry["renderPage"]>>(async (pagesRequest) => {
      expect(pagesRequest.headers.get("x-from-middleware")).toBe("1");
      return new Response(await pagesRequest.text());
    });

    const response = await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: {
          headers: null,
          requestHeaders: new Headers({ "x-from-middleware": "1" }),
          status: null,
        },
        request,
        url: new URL(request.url),
      },
      {
        ...defaultDeps,
        loadPagesEntry: () => ({
          matchPageRoute: () => ({ params: {}, route: { isDynamic: false, pattern: "/contact" } }),
          renderPage,
        }),
      },
    );

    expect(await response?.text()).toBe("hello");
    expect(renderPage).toHaveBeenCalledOnce();
  });

  it("returns null for RSC requests and does not call the Pages loader", async () => {
    const loadPagesEntry = vi.fn(() => ({}) as PagesEntry);
    const res = await renderPagesFallback(
      {
        isRscRequest: true,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        request: new Request("http://localhost/about"),
        url: new URL("http://localhost/about"),
      },
      {
        ...defaultDeps,
        loadPagesEntry,
      },
    );
    expect(res).toBeNull();
    expect(loadPagesEntry).not.toHaveBeenCalled();
  });

  it("allows middleware-rewritten RSC requests to return a Pages document", async () => {
    const renderPage = vi.fn(
      () => new Response("pages", { headers: { "content-type": "text/html" } }),
    );
    const response = await renderPagesFallback(
      {
        allowRscDocumentFallback: true,
        isRscRequest: true,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        pathname: "/pages",
        request: new Request("http://localhost/source"),
        url: new URL("http://localhost/source"),
      },
      { ...defaultDeps, loadPagesEntry: () => ({ renderPage }) },
    );

    expect(await response!.text()).toBe("pages");
  });

  // Next.js's /404 page check counts a request as RSC with `RSC: 1` before or
  // after middleware, so a render request whose `RSC` middleware's override
  // removed or added still renders the /404 page, and the page handler gets
  // the classification when the render request no longer says it.
  it.each([
    [true, {}, { isRscRequest: true }, "<html>404</html>"],
    [false, { rsc: "1" }, undefined, "<html>404</html>"],
    [false, {}, undefined, "Not Found"],
  ])(
    "classifies a /404 rewrite by the RSC request before or after middleware (%s, %o)",
    async (isRscRequest, renderHeaders, renderOptions, body) => {
      const renderPage = vi.fn(
        (
          _req: Request,
          _url: string,
          _query: unknown,
          _ctx: unknown,
          _mw: unknown,
          _opts?: unknown,
        ) =>
          // A /404 render, with the page handler's marker.
          new Response("<html>404</html>", {
            status: 404,
            headers: { "content-type": "text/html", "x-vinext-pages-not-found-render": "page" },
          }),
      );
      const response = await renderPagesFallback(
        {
          allowRscDocumentFallback: true,
          isRscRequest,
          middlewareContext: { headers: null, requestHeaders: null, status: null },
          pathname: "/404",
          request: new Request("http://localhost/source", {
            headers: { "sec-fetch-dest": "image", ...renderHeaders },
          }),
          url: new URL("http://localhost/source"),
        },
        {
          ...defaultDeps,
          loadPagesEntry: () => ({
            matchPageRoute: () => ({ route: { isDynamic: false, pattern: "/404" } }),
            renderPage,
          }),
        },
      );

      expect(renderPage.mock.calls[0][5]).toEqual(renderOptions);
      expect(response?.status).toBe(404);
      expect(await response!.text()).toBe(body);
    },
  );

  // Next.js answers a getStaticProps or getServerSideProps `notFound` with
  // render404(), whose base-server.ts `is404Page` check sets the status after
  // middleware's. The page handler's marker names that 404, a stored one too;
  // the App request handler strips it later.
  // Next.js's `is404Page` branch answers before the page renders and only
  // overwrites the status, Cache-Control and Content-Type: the page handler's
  // plain-text 404 keeps the headers it set (getServerSideProps's own), and
  // a stored 404 page's validators don't carry over, while a Link the source
  // page set before it returned notFound does.
  it.each([
    ["page", 404, 404, "Not Found"],
    [null, 404, 201, "<html>404</html>"],
    ["1", 404, 201, "<html>404</html>"],
    // A response-stage cache answers If-None-Match for a stored 404 page with
    // a 304 that keeps its headers.
    ["page", 304, 404, "Not Found"],
    ["plain-text", 404, 404, "Not Found"],
  ] as const)(
    "answers a subresource request for a notFound 404 (marker: %s, rendered %s)",
    async (marker, renderStatus, status, body) => {
      const response = await renderPagesFallback(
        {
          isRscRequest: false,
          middlewareContext: {
            headers: new Headers({ "content-type": "image/png", "x-mw-seen": "1" }),
            requestHeaders: null,
            status: 201,
          },
          pathname: "/gsp-not-found",
          request: new Request("http://localhost/gsp-not-found", {
            headers: { "sec-fetch-dest": "image" },
          }),
          url: new URL("http://localhost/gsp-not-found"),
        },
        {
          ...defaultDeps,
          loadPagesEntry: () => ({
            matchPageRoute: () => ({
              route: { dataKind: "static" as const, isDynamic: false, pattern: "/gsp-not-found" },
            }),
            renderPage: () =>
              new Response(
                renderStatus === 304
                  ? null
                  : marker === "plain-text"
                    ? "Not Found"
                    : "<html>404</html>",
                {
                  status: renderStatus,
                  headers: {
                    ...(renderStatus === 304
                      ? {}
                      : {
                          "content-type":
                            marker === "plain-text"
                              ? "text/plain; charset=utf-8"
                              : "text/html; charset=utf-8",
                        }),
                    etag: '"etag"',
                    "last-modified": "Wed, 16 Dec 2026 00:00:00 GMT",
                    link: "</source.css>; rel=preload; as=style",
                    ...(marker ? { "x-vinext-pages-not-found-render": marker } : {}),
                  },
                },
              ),
          }),
        },
      );

      expect(response?.status).toBe(status);
      expect(response?.headers.get("x-mw-seen")).toBe("1");
      if (status === 404) {
        expect(response?.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        const keepsValidators = marker === "plain-text";
        expect(response?.headers.get("etag")).toBe(keepsValidators ? '"etag"' : null);
        expect(response?.headers.has("last-modified")).toBe(keepsValidators);
        expect(response?.headers.get("link")).toBe("</source.css>; rel=preload; as=style");
      }
      expect(await response!.text()).toBe(body);
    },
  );

  // Next.js sets the notFound 404 after middleware's status
  // (resolve-routes.ts, then pages-handler.ts) for any request, so a document
  // or RSC request gets the 404 page with 404. A copy of the marker isn't one.
  it.each([
    ["a document request", { "sec-fetch-dest": "document" }, "page", 404],
    ["an RSC image request", { "sec-fetch-dest": "image", rsc: "1" }, "page", 404],
    ["a copy of the marker", { "sec-fetch-dest": "document" }, "1", 201],
  ] as const)(
    "keeps a marked notFound 404 page's status over middleware's for %s",
    async (_name, headers, marker, status) => {
      const response = await renderPagesFallback(
        {
          isRscRequest: false,
          middlewareContext: {
            headers: new Headers({ "x-mw-seen": "1" }),
            requestHeaders: null,
            status: 201,
          },
          pathname: "/gsp-not-found",
          request: new Request("http://localhost/gsp-not-found", { headers }),
          url: new URL("http://localhost/gsp-not-found"),
        },
        {
          ...defaultDeps,
          loadPagesEntry: () => ({
            matchPageRoute: () => ({
              route: { dataKind: "static" as const, isDynamic: false, pattern: "/gsp-not-found" },
            }),
            renderPage: () =>
              new Response("<html>404</html>", {
                status: 404,
                headers: {
                  "content-type": "text/html; charset=utf-8",
                  "x-vinext-pages-not-found-render": marker,
                },
              }),
          }),
        },
      );

      expect(response?.status).toBe(status);
      expect(response?.headers.get("x-mw-seen")).toBe("1");
      expect(await response!.text()).toBe("<html>404</html>");
    },
  );

  // The plain-text 404 is no-store, so the CDN adapter clears the provider
  // policy and tags a stored render or middleware carried.
  it("clears the adapter's provider cache headers on the plain-text 404", async () => {
    setCdnCacheAdapter(providerClearingAdapter);
    try {
      const response = await renderPagesFallback(
        {
          isRscRequest: false,
          middlewareContext: {
            headers: new Headers({
              "cloudflare-cdn-cache-control": "max-age=300",
              "x-mw-seen": "1",
            }),
            requestHeaders: null,
            status: null,
          },
          pathname: "/gsp-not-found",
          request: new Request("http://localhost/gsp-not-found", {
            headers: { "sec-fetch-dest": "image" },
          }),
          url: new URL("http://localhost/gsp-not-found"),
        },
        {
          ...defaultDeps,
          loadPagesEntry: () => ({
            matchPageRoute: () => ({ route: { isDynamic: false, pattern: "/gsp-not-found" } }),
            renderPage: () =>
              new Response("<html>404</html>", {
                status: 404,
                headers: {
                  "cache-tag": "page-tag",
                  "cloudflare-cdn-cache-control": "max-age=31536000",
                  "x-vinext-pages-not-found-render": "page",
                },
              }),
          }),
        },
      );

      expect(response?.status).toBe(404);
      expect(response?.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response?.headers.has("cloudflare-cdn-cache-control")).toBe(false);
      expect(response?.headers.has("cache-tag")).toBe(false);
      expect(response?.headers.get("x-mw-seen")).toBe("1");
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    }
  });

  // Next.js makes the `is404Page` check before the page runs, so a redirect
  // a response-stage cache stored from a document request for a marked
  // render (/404, or a `notFound` whose 404 page redirected) never answers an
  // image. The page handler marks every such render, so an unmarked redirect
  // is any other page's.
  it.each([
    ["/404", true, "image", 404, "Not Found"],
    ["/404", true, "document", 307, ""],
    ["/gsp-not-found", true, "image", 404, "Not Found"],
    ["/redirecting", false, "image", 307, ""],
  ])(
    "answers a stored redirect for %s (marked: %s, %s)",
    async (pattern, marked, secFetchDest, status, body) => {
      const response = await renderPagesFallback(
        {
          isRscRequest: false,
          middlewareContext: {
            headers: new Headers({ "x-mw-seen": "1" }),
            requestHeaders: null,
            status: null,
          },
          pathname: pattern,
          request: new Request(`http://localhost${pattern}`, {
            headers: { "sec-fetch-dest": secFetchDest },
          }),
          url: new URL(`http://localhost${pattern}`),
        },
        {
          ...defaultDeps,
          loadPagesEntry: () => ({
            matchPageRoute: () => ({
              route: { dataKind: "static" as const, isDynamic: false, pattern },
            }),
            renderPage: () =>
              new Response(null, {
                status: 307,
                headers: {
                  location: "/elsewhere",
                  refresh: "0;url=/elsewhere",
                  ...(marked ? { "x-vinext-pages-not-found-render": "page" } : {}),
                },
              }),
          }),
        },
      );

      expect(response?.status).toBe(status);
      expect(response?.headers.get("x-mw-seen")).toBe("1");
      if (status === 404) {
        expect(response?.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        // The stored redirect's target doesn't describe the plain-text 404.
        expect(response?.headers.has("location")).toBe(false);
        expect(response?.headers.has("refresh")).toBe(false);
      } else {
        expect(response?.headers.get("location")).toBe("/elsewhere");
      }
      expect(await response!.text()).toBe(body);
    },
  );

  // The page handler decides the `_next/data` exemption from the loaded /404
  // module and marks only a render the check applies to, so the bridge goes
  // by the marker, not the route's build-time dataKind (which misses
  // `export { loader as getStaticProps }`).
  it.each([
    [null, 200, '{"pageProps":{}}'],
    ["page", 404, "Not Found"],
  ] as const)(
    "answers a /404 data request with a non-HTML dest by the page handler's marker (%s)",
    async (marker, status, body) => {
      const request = new Request("http://localhost/404", {
        headers: { "sec-fetch-dest": "image", "x-nextjs-data": "1" },
      });
      const response = await renderPagesFallback(
        {
          isDataRequest: true,
          isRscRequest: false,
          middlewareContext: { headers: null, requestHeaders: null, status: null },
          pathname: "/404",
          request,
          url: new URL(request.url),
        },
        {
          ...defaultDeps,
          loadPagesEntry: () => ({
            matchPageRoute: () => ({
              route: { dataKind: "none" as const, isDynamic: false, pattern: "/404" },
            }),
            renderPage: () =>
              new Response(marker ? "<html>404</html>" : '{"pageProps":{}}', {
                status,
                headers: {
                  "content-type": marker ? "text/html" : "application/json",
                  ...(marker ? { "x-vinext-pages-not-found-render": marker } : {}),
                },
              }),
          }),
        },
      );

      expect(response?.status).toBe(status);
      expect(await response!.text()).toBe(body);
    },
  );

  it("renders a Pages route with the request's basePath removed once", async () => {
    let renderedRequestUrl: string | null = null;
    const renderPage = vi.fn((renderedRequest: Request) => {
      renderedRequestUrl = renderedRequest.url;
      return new Response("page");
    });
    const request = new Request("http://localhost/docs/docs/guide?x=1");

    await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        pathname: "/docs/guide?x=1",
        request,
        requestBasePath: "/docs",
        url: new URL(request.url),
      },
      {
        ...defaultDeps,
        loadPagesEntry: () => ({
          matchPageRoute: () => ({
            params: {},
            route: { isDynamic: false, pattern: "/docs/guide" },
          }),
          renderPage,
        }),
      },
    );

    expect(renderedRequestUrl).toBe("http://localhost/docs/guide?x=1");
  });

  it("matches hybrid Pages data requests against their normalized page pathname", async () => {
    const matchPageRoute = vi.fn(() => ({
      route: { isDynamic: false, pattern: "/pages-dir/search" },
    }));
    let renderedRequestUrl: string | null = null;
    const renderPage = vi.fn((renderedRequest: Request) => {
      renderedRequestUrl = renderedRequest.url;
      return new Response('{"pageProps":{"query":"search"}}', {
        headers: { "content-type": "application/json" },
      });
    });
    const pagesDataRequest = new Request(
      "http://localhost/_next/data/build-id/pages-dir/search.json?query=search",
    );
    const request = new Request("http://localhost/pages-dir/search?query=search");

    const response = await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        pagesDataRequest,
        request,
        url: new URL(request.url),
      },
      {
        ...defaultDeps,
        loadPagesEntry: () => ({ matchPageRoute, renderPage }),
      },
    );

    expect(matchPageRoute).toHaveBeenCalledWith("/pages-dir/search?query=search", request);
    expect(renderedRequestUrl).toBe(pagesDataRequest.url);
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/pages-dir/search?query=search",
      {},
      undefined,
      null,
    );
    expect(response?.headers.get("content-type")).toContain("application/json");
  });

  it("preserves header-recognized Pages data intent after URL normalization", async () => {
    const renderPage = vi.fn(
      () =>
        new Response('{"pageProps":{"query":"search"}}', {
          headers: { "content-type": "application/json" },
        }),
    );
    const request = new Request("http://localhost/pages-dir/search?query=search", {
      headers: { "x-nextjs-data": "1" },
    });

    await renderPagesFallback(
      {
        isDataRequest: true,
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        request,
        url: new URL(request.url),
      },
      { ...defaultDeps, loadPagesEntry: () => ({ renderPage }) },
    );

    expect(renderPage).toHaveBeenCalledWith(
      request,
      "/pages-dir/search?query=search",
      {},
      undefined,
      null,
      { isDataReq: true },
    );
  });

  it("forwards the basePath-stripped Pages data request after App pipeline normalization", async () => {
    const matchPageRoute = vi.fn(() => ({
      route: { isDynamic: false, pattern: "/pages-dir/search" },
    }));
    let renderedRequestUrl: string | null = null;
    const renderPage = vi.fn((renderedRequest: Request) => {
      renderedRequestUrl = renderedRequest.url;
      return new Response("data");
    });
    const pagesDataRequest = new Request(
      "http://localhost/_next/data/build-id/pages-dir/search.json?query=search",
    );
    const request = new Request("http://localhost/pages-dir/search?query=search");

    await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        pagesDataRequest,
        request,
        url: new URL(request.url),
      },
      {
        ...defaultDeps,
        loadPagesEntry: () => ({ matchPageRoute, renderPage }),
      },
    );

    expect(matchPageRoute).toHaveBeenCalledWith("/pages-dir/search?query=search", request);
    expect(renderedRequestUrl).toBe(
      "http://localhost/_next/data/build-id/pages-dir/search.json?query=search",
    );
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/pages-dir/search?query=search",
      {},
      undefined,
      null,
    );
  });

  it("applies middleware request headers to Pages data renders", async () => {
    let renderedHeader: string | null = null;
    let renderedCf: unknown;
    const renderPage = vi.fn((renderedRequest: Request) => {
      renderedHeader = renderedRequest.headers.get("x-middleware");
      renderedCf = (renderedRequest as Request & { cf?: unknown }).cf;
      return new Response("data");
    });
    const pagesDataRequest = new Request(
      "http://localhost/_next/data/build-id/pages-dir/search.json?query=search",
    );
    const request = new Request("http://localhost/pages-dir/search?query=search");
    const cf = { colo: "LHR" };
    Object.defineProperty(request, "cf", { value: cf, enumerable: true });

    await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: {
          headers: null,
          requestHeaders: new Headers({ "x-middleware": "injected" }),
          status: null,
        },
        pagesDataRequest,
        request,
        url: new URL(request.url),
      },
      {
        ...defaultDeps,
        loadPagesEntry: () => ({ renderPage }),
      },
    );

    expect(renderedHeader).toBe("injected");
    expect(renderedCf).toBe(cf);
  });

  it("applies middleware response headers to Pages data renders", async () => {
    const renderPage = vi.fn(
      () =>
        new Response('{"pageProps":{"ok":true}}', {
          headers: [
            ["cache-control", "private, no-cache, no-store, max-age=0, must-revalidate"],
            ["content-length", "25"],
            ["content-type", "application/json"],
            ["set-cookie", "session=fresh; Path=/"],
          ],
        }),
    );
    const request = new Request("http://localhost/pages-dir/search");

    const response = await renderPagesFallback(
      {
        isDataRequest: true,
        isRscRequest: false,
        middlewareContext: {
          headers: new Headers([
            ["cache-control", "public, max-age=3600"],
            ["content-length", "999"],
            ["set-cookie", "session=stale; Path=/"],
            ["x-middleware-response", "present"],
          ]),
          requestHeaders: null,
          status: null,
        },
        request,
        url: new URL(request.url),
      },
      {
        ...defaultDeps,
        loadPagesEntry: () => ({ renderPage }),
      },
    );

    expect(response?.headers.get("x-middleware-response")).toBe("present");
    expect(response?.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(response?.headers.get("content-length")).toBe("25");
    expect(response?.headers.getSetCookie()).toEqual([
      "session=stale; Path=/",
      "session=fresh; Path=/",
    ]);
  });

  it.each([204, 205, 304])(
    "drops the Pages response body when middleware overrides its status to %s",
    async (status) => {
      const renderPage = vi.fn(
        () =>
          new Response("page body", {
            headers: {
              "content-encoding": "gzip",
              "content-length": "9",
              "content-type": "text/plain",
              "transfer-encoding": "chunked",
            },
          }),
      );
      const request = new Request("http://localhost/pages-dir/search");

      const response = await renderPagesFallback(
        {
          isDataRequest: true,
          isRscRequest: false,
          middlewareContext: { headers: null, requestHeaders: null, status },
          request,
          url: new URL(request.url),
        },
        {
          ...defaultDeps,
          loadPagesEntry: () => ({ renderPage }),
        },
      );

      expect(response?.status).toBe(status);
      expect(await response?.text()).toBe("");
      expect(response?.headers.get("content-encoding")).toBeNull();
      expect(response?.headers.get("content-length")).toBeNull();
      expect(response?.headers.get("content-type")).toBeNull();
      expect(response?.headers.get("transfer-encoding")).toBeNull();
    },
  );

  // Next.js keeps the JSON content type on a getServerSideProps 204 data
  // response under pass-through middleware, but its HTML ETag 304 has none,
  // and `/500` answers a data URL with its HTML document.
  it("keeps a bodyless response's own content type only on Pages data renders", async () => {
    const render = async (
      status: number,
      contentType: string,
      isDataRequest: boolean,
      pattern = "/pages-dir/search",
      withMatcher = true,
    ) => {
      const request = new Request(`http://localhost${pattern}`);
      return renderPagesFallback(
        {
          isDataRequest,
          isRscRequest: false,
          middlewareContext: {
            headers: new Headers([["x-middleware-response", "present"]]),
            requestHeaders: null,
            status: null,
          },
          request,
          url: new URL(request.url),
        },
        {
          ...defaultDeps,
          loadPagesEntry: () => ({
            ...(withMatcher
              ? { matchPageRoute: vi.fn(() => ({ route: { isDynamic: false, pattern } })) }
              : {}),
            renderPage: vi.fn(
              () => new Response(null, { status, headers: { "content-type": contentType } }),
            ),
          }),
        },
      );
    };

    const noContent = await render(204, "application/json", true);
    expect(noContent?.status).toBe(204);
    expect(noContent?.headers.get("x-middleware-response")).toBe("present");
    expect(noContent?.headers.get("content-type")).toBe("application/json");

    // An entry without a matcher renders as "indeterminate"; the data render
    // is judged from its response.
    const unmatchedNoContent = await render(204, "application/json", true, undefined, false);
    expect(unmatchedNoContent?.status).toBe(204);
    expect(unmatchedNoContent?.headers.get("x-middleware-response")).toBe("present");
    expect(unmatchedNoContent?.headers.get("content-type")).toBe("application/json");

    const notModified = await render(304, "text/html; charset=utf-8", false);
    expect(notModified?.status).toBe(304);
    expect(notModified?.headers.get("x-middleware-response")).toBe("present");
    expect(notModified?.headers.get("content-type")).toBeNull();

    const errorPageNotModified = await render(304, "text/html; charset=utf-8", true, "/500");
    expect(errorPageNotModified?.status).toBe(304);
    expect(errorPageNotModified?.headers.get("content-type")).toBeNull();
  });

  it("matches rewritten Pages data requests against the rewritten destination", async () => {
    const matchPageRoute = vi.fn(() => ({
      route: { isDynamic: false, pattern: "/rewritten-search" },
    }));
    const renderPage = vi.fn(() => new Response("rewritten"));
    const request = new Request(
      "http://localhost/_next/data/build-id/pages-dir/search.json?query=search",
    );

    const response = await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        pathname: "/rewritten-search?query=search",
        request,
        url: new URL(request.url),
      },
      {
        ...defaultDeps,
        loadPagesEntry: () => ({ matchPageRoute, renderPage }),
      },
    );

    expect(matchPageRoute).toHaveBeenCalledWith("/rewritten-search?query=search", request);
    expect(renderPage).toHaveBeenCalledWith(
      request,
      "/rewritten-search?query=search",
      {},
      undefined,
      null,
    );
    expect(await response?.text()).toBe("rewritten");
  });

  it("rebuilds request when middleware request headers are present", async () => {
    const handleApiRoute = vi.fn((_req: Request, _url: string) => new Response("api"));
    const deps = {
      ...defaultDeps,
      loadPagesEntry: () => ({ handleApiRoute }) as PagesEntry,
    };

    const request = new Request("http://localhost/api/test", {
      headers: { "x-original": "value" },
    });
    const url = new URL("http://localhost/api/test");

    const mwRequestHeaders = new Headers({ "x-middleware": "injected" });

    await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: mwRequestHeaders, status: null },
        request,
        url,
      },
      deps,
    );

    expect(handleApiRoute).toHaveBeenCalledTimes(1);
    const forwardedReq = handleApiRoute.mock.calls[0][0];
    expect(forwardedReq.headers.get("x-original")).toBe("value");
    expect(forwardedReq.headers.get("x-middleware")).toBe("injected");
  });

  it("forwards the original request unchanged when buildRequestHeaders returns null", async () => {
    const handleApiRoute = vi.fn((_req: Request, _url: string) => new Response("api"));
    const buildRequestHeaders = vi.fn((_req: Headers, _mw: Headers): Headers | null => null);
    const deps = {
      ...defaultDeps,
      buildRequestHeaders,
      loadPagesEntry: () => ({ handleApiRoute }) as PagesEntry,
    };

    const request = new Request("http://localhost/api/test", {
      headers: { "x-original": "value" },
    });
    const url = new URL("http://localhost/api/test");
    const mwRequestHeaders = new Headers({ "x-middleware": "injected" });

    await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: mwRequestHeaders, status: null },
        request,
        url,
      },
      deps,
    );

    expect(buildRequestHeaders).toHaveBeenCalledTimes(1);
    expect(handleApiRoute).toHaveBeenCalledTimes(1);
    // The original request object is forwarded as-is (not rebuilt).
    expect(handleApiRoute.mock.calls[0][0]).toBe(request);
    const forwardedReq = handleApiRoute.mock.calls[0][0];
    expect(forwardedReq.headers.get("x-original")).toBe("value");
    expect(forwardedReq.headers.get("x-middleware")).toBeNull();
  });

  it("preserves method, body, and duplex for non-GET/HEAD requests", async () => {
    const handleApiRoute = vi.fn((_req: Request, _url: string) => new Response("api"));
    const deps = {
      ...defaultDeps,
      loadPagesEntry: () => ({ handleApiRoute }) as PagesEntry,
    };

    const request = new Request("http://localhost/api/test", {
      method: "POST",
      headers: { "x-original": "value" },
      body: "test-body",
    });
    const url = new URL("http://localhost/api/test");
    const mwRequestHeaders = new Headers({ "x-middleware": "injected" });

    await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: mwRequestHeaders, status: null },
        request,
        url,
      },
      deps,
    );

    expect(handleApiRoute).toHaveBeenCalledTimes(1);
    const forwardedReq = handleApiRoute.mock.calls[0][0];
    expect(forwardedReq.method).toBe("POST");
    expect(await forwardedReq.text()).toBe("test-body");
  });

  it("routes /api and /api/* through handleApiRoute and applies middleware context", async () => {
    const handleApiRoute = vi.fn((_req: Request, _url: string) => new Response("api-response"));
    const mwHeaders = new Headers({ "x-res-mw": "value" });
    const deps = {
      ...defaultDeps,
      loadPagesEntry: () => ({ handleApiRoute }) as PagesEntry,
    };

    const request = new Request("http://localhost/api/foo/bar");
    const url = new URL("http://localhost/api/foo/bar");

    const res = await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: mwHeaders, requestHeaders: null, status: 201 },
        request,
        url,
      },
      deps,
    );

    expect(handleApiRoute).toHaveBeenCalledTimes(1);
    expect(handleApiRoute.mock.calls[0][1]).toBe("/api/foo/bar");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(201);
    expect(res!.headers.get("x-res-mw")).toBe("value");
    expect(await res!.text()).toBe("api-response");
  });

  it("strips decoded response headers for hybrid Node API fallbacks", async () => {
    const { observedRuntimes, response } = await renderHybridEdgeApiResponse("node");

    expect(observedRuntimes).toEqual(["node"]);
    expect(response?.headers.get("content-encoding")).toBeNull();
    expect(response?.headers.get("content-length")).toBeNull();
    expect(response?.headers.get("transfer-encoding")).toBeNull();
    await expect(response?.text()).resolves.toBe("Example Domain");
  });

  it("preserves encoded response headers for hybrid Worker API fallbacks", async () => {
    const { encodedBody, observedRuntimes, response } = await renderHybridEdgeApiResponse("worker");

    expect(observedRuntimes).toEqual(["worker"]);
    expect(response?.headers.get("content-encoding")).toBe("gzip");
    expect(response?.headers.get("content-length")).toBe(String(encodedBody.byteLength));
    expect(response?.headers.get("transfer-encoding")).toBe("chunked");
    expect(Buffer.from(await response!.arrayBuffer())).toEqual(encodedBody);
  });

  it("routes normal paths through renderPage and passes the raw pathname + search", async () => {
    const renderPage = vi.fn((_req: Request, _url: string) => new Response("page-response"));
    const deps = {
      ...defaultDeps,
      loadPagesEntry: () => ({ renderPage }) as PagesEntry,
    };

    const request = new Request("http://localhost/about%20us?foo=bar");
    const url = new URL("http://localhost/about%20us?foo=bar");

    const res = await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        request,
        url,
      },
      deps,
    );

    expect(renderPage).toHaveBeenCalledTimes(1);
    expect(renderPage.mock.calls[0][1]).toBe("/about%20us?foo=bar");
    expect(res).not.toBeNull();
    expect(await res!.text()).toBe("page-response");
  });

  // Next.js answers the locale-detection redirect on every request, before any
  // page or response cache (router-server.ts, `getLocaleRedirect`). In a
  // multi-stage Worker, renderPage dispatches to a shared response stage that
  // can answer a stored `/` without running the page handler.
  it("answers the locale-detection redirect for / without calling renderPage", async () => {
    const renderPage = vi.fn(() => new Response("stored default-locale page"));
    const pagesEntry: PagesEntry = {
      matchPageRoute: () => ({ route: { isDynamic: false, pattern: "/" } }),
      renderPage,
      vinextConfig: {
        basePath: "",
        i18n: { defaultLocale: "en", locales: ["en", "fr", "es"], localeDetection: true },
        trailingSlash: false,
      },
    };
    const render = (headers: Record<string, string>) => {
      const request = new Request("http://localhost/", { headers });
      return renderPagesFallback(
        {
          isRscRequest: false,
          middlewareContext: { headers: null, requestHeaders: null, status: null },
          request,
          url: new URL(request.url),
        },
        { ...defaultDeps, loadPagesEntry: () => pagesEntry },
      );
    };

    for (const [headers, location] of [
      [{ "accept-language": "fr" }, "/fr"],
      [{ cookie: "NEXT_LOCALE=es" }, "/es"],
      [{ "accept-language": "es-ES,es;q=0.9" }, "/es"],
    ] as const) {
      const res = await render(headers);
      expect(res?.status).toBe(307);
      expect(res?.headers.get("Location")).toBe(location);
      expect(isLocaleRedirect(res!)).toBe(true);
    }
    expect(renderPage).not.toHaveBeenCalled();

    const plain = await render({});
    expect(await plain?.text()).toBe("stored default-locale page");
    expect(renderPage).toHaveBeenCalledOnce();
  });

  it("filters static and dynamic Pages matches by ownership phase", async () => {
    const renderPage = vi.fn(() => new Response("page"));
    const request = new Request("http://localhost/blog/hello");
    const url = new URL(request.url);
    const deps = {
      ...defaultDeps,
      loadPagesEntry: () => ({
        matchPageRoute: () => ({ route: { isDynamic: true, pattern: "/blog/:slug" } }),
        renderPage,
      }),
    };

    expect(
      await renderPagesFallback(
        {
          isRscRequest: false,
          matchKind: "static",
          middlewareContext: { headers: null, requestHeaders: null, status: null },
          request,
          url,
        },
        deps,
      ),
    ).toBeNull();
    expect(
      await renderPagesFallback(
        {
          isRscRequest: false,
          matchKind: "dynamic",
          middlewareContext: { headers: null, requestHeaders: null, status: null },
          request,
          url,
        },
        deps,
      ),
    ).not.toBeNull();
  });

  describe("fallback: false rejection", () => {
    const closed = { route: { isDynamic: true, pattern: "/closed/:id" } };
    const rest = { route: { isDynamic: true, pattern: "/closed/:rest+" } };
    const rejection = () =>
      new Response(null, {
        status: 404,
        headers: {
          [VINEXT_PAGES_NO_FALLBACK_HEADER]: pagesNoFallbackHeaderValue(closed.route.pattern),
        },
      });
    const entry = (renderPage: NonNullable<PagesEntry["renderPage"]>) => ({
      ...defaultDeps,
      loadPagesEntry: (): PagesEntry => ({
        matchPageRoute: (_url, _request, excluded) =>
          excluded?.has(closed.route.pattern) ? rest : closed,
        renderPage,
      }),
    });
    const request = new Request("http://localhost/closed/unlisted");
    const baseOptions = {
      isRscRequest: false,
      matchKind: "dynamic" as const,
      middlewareContext: { headers: null, requestHeaders: null, status: null },
      request,
      url: new URL(request.url),
    };

    // Next.js routes the request on to the next matching route of either
    // router (router-server.ts, NoFallbackError).
    it("renders the next matching Pages route", async () => {
      const renderPage = vi.fn<NonNullable<PagesEntry["renderPage"]>>(
        (_request, _url, _query, _ctx, _middlewareHeaders, renderOptions) =>
          renderOptions?.noFallbackRoutes?.includes(closed.route.pattern)
            ? new Response("rest")
            : rejection(),
      );
      const noFallbackRoutes = new Set<string>();

      const response = await renderPagesFallback(
        { ...baseOptions, noFallbackRoutes },
        entry(renderPage),
      );

      await expect(response?.text()).resolves.toBe("rest");
      expect(renderPage.mock.calls.map((call) => call[5])).toEqual([
        { reportNoFallback: true },
        { reportNoFallback: true, noFallbackRoutes: ["/closed/:id"] },
      ]);
      expect([...noFallbackRoutes]).toEqual(["/closed/:id"]);
    });

    it("classifies the host-shared render of the next matching Pages route", async () => {
      const context = { waitUntil() {}, [CACHEABILITY_REQUEST_STATE]: { mode: "admit" as const } };
      const getRuntimePageDataKind = vi.fn<NonNullable<PagesEntry["getRuntimePageDataKind"]>>(
        (_url, _request, excluded) => (excluded?.has(closed.route.pattern) ? "initial" : "static"),
      );
      const { loadPagesEntry, ...deps } = entry(
        (_request, _url, _query, _ctx, _middlewareHeaders, renderOptions) =>
          renderOptions?.noFallbackRoutes?.includes(closed.route.pattern)
            ? new Response("rest")
            : rejection(),
      );

      await runWithExecutionContext(context, () =>
        renderPagesFallback(
          { ...baseOptions, noFallbackRoutes: new Set(), sharedAcrossHosts: true },
          { ...deps, loadPagesEntry: () => ({ ...loadPagesEntry(), getRuntimePageDataKind }) },
        ),
      );

      const state = context[CACHEABILITY_REQUEST_STATE] as { forcedDynamicReason?: string };
      expect(state.forcedDynamicReason).toBe(
        "getInitialProps render shares a cache entry across hosts",
      );
    });

    it("leaves the path to an App route that ranks below the rejecting page", async () => {
      const renderPage = vi.fn(rejection);
      const noFallbackRoutes = new Set<string>();

      const response = await renderPagesFallback(
        {
          ...baseOptions,
          // Ranks below `/closed/:id` and above `/closed/:rest+`.
          appRouteMatch: { route: { isDynamic: true, pattern: "/closed/:a/:rest*" } },
          noFallbackRoutes,
        },
        entry(renderPage),
      );

      expect(response).toBeNull();
      expect(renderPage).toHaveBeenCalledOnce();
      expect([...noFallbackRoutes]).toEqual(["/closed/:id"]);
    });

    it("returns the rejection to a request stage that routes on itself", async () => {
      const renderPage = vi.fn(rejection);

      const response = await renderPagesFallback(
        { ...baseOptions, noFallbackRoutes: new Set(), returnNoFallbackRejection: true },
        entry(renderPage),
      );

      expect(response?.status).toBe(404);
      expect(response?.headers.get(VINEXT_PAGES_NO_FALLBACK_HEADER)).toBe(
        pagesNoFallbackHeaderValue(closed.route.pattern),
      );
      expect(renderPage).toHaveBeenCalledOnce();
    });

    it("leaves the request body to the route that answers past the rejection", async () => {
      const renderPage = vi.fn<NonNullable<PagesEntry["renderPage"]>>(
        async (pagesRequest, _url, _query, _ctx, _middlewareHeaders, renderOptions) => {
          // A remote transport reads the body while sending the render.
          const body = await pagesRequest.text();
          return renderOptions?.noFallbackRoutes?.includes(closed.route.pattern)
            ? new Response(`rest: ${body}`)
            : rejection();
        },
      );
      const postRequest = new Request("http://localhost/closed/unlisted", {
        body: "payload",
        method: "POST",
      });

      const response = await renderPagesFallback(
        {
          ...baseOptions,
          middlewareContext: {
            headers: null,
            requestHeaders: new Headers({ "x-mw-request": "1" }),
            status: null,
          },
          noFallbackRoutes: new Set(),
          request: postRequest,
          url: new URL(postRequest.url),
        },
        entry(renderPage),
      );

      await expect(response?.text()).resolves.toBe("rest: payload");
      // The answering page read its copy, so the original body is released.
      await expect(postRequest.body?.getReader().read()).resolves.toEqual({
        done: true,
        value: undefined,
      });
    });

    it("routes on when the rejecting page leaves the request body unread", async () => {
      const renderPage = vi.fn<NonNullable<PagesEntry["renderPage"]>>(
        async (pagesRequest, _url, _query, _ctx, _middlewareHeaders, renderOptions) =>
          renderOptions?.noFallbackRoutes?.includes(closed.route.pattern)
            ? new Response(`rest: ${await pagesRequest.text()}`)
            : rejection(),
      );
      const postRequest = new Request("http://localhost/closed/unlisted", {
        body: "payload",
        method: "POST",
      });

      const response = await renderPagesFallback(
        {
          ...baseOptions,
          noFallbackRoutes: new Set(),
          request: postRequest,
          url: new URL(postRequest.url),
        },
        entry(renderPage),
      );

      await expect(response?.text()).resolves.toBe("rest: payload");
    });

    it("releases both body branches when the answering page leaves its copy unread", async () => {
      const seen: Request[] = [];
      const renderPage = vi.fn<NonNullable<PagesEntry["renderPage"]>>((pagesRequest) => {
        seen.push(pagesRequest);
        return new Response("closed");
      });
      const postRequest = new Request("http://localhost/closed/listed", {
        body: "payload",
        method: "POST",
      });

      const response = await renderPagesFallback(
        {
          ...baseOptions,
          noFallbackRoutes: new Set(),
          request: postRequest,
          url: new URL(postRequest.url),
        },
        entry(renderPage),
      );

      await expect(response?.text()).resolves.toBe("closed");
      const done = { done: true, value: undefined };
      await expect(postRequest.body?.getReader().read()).resolves.toEqual(done);
      await expect(seen[0]!.body?.getReader().read()).resolves.toEqual(done);
    });

    it("releases the request body when it returns the rejection to the request stage", async () => {
      const postRequest = new Request("http://localhost/closed/unlisted", {
        body: "payload",
        method: "POST",
      });

      const response = await renderPagesFallback(
        {
          ...baseOptions,
          noFallbackRoutes: new Set(),
          request: postRequest,
          returnNoFallbackRejection: true,
          url: new URL(postRequest.url),
        },
        entry(vi.fn(rejection)),
      );

      expect(response?.headers.has(VINEXT_PAGES_NO_FALLBACK_HEADER)).toBe(true);
      // The request stage routes on with its own copy of the body.
      await expect(postRequest.body?.getReader().read()).resolves.toEqual({
        done: true,
        value: undefined,
      });
    });

    // The Pages request pipeline drops the same marker from staged headers.
    it("keeps a middleware-staged marker off an ordinary 404", async () => {
      const renderPage = vi.fn(() => new Response("not found", { status: 404 }));

      const response = await renderPagesFallback(
        {
          ...baseOptions,
          middlewareContext: {
            headers: new Headers({
              [VINEXT_PAGES_NO_FALLBACK_HEADER]: pagesNoFallbackHeaderValue(closed.route.pattern),
              "x-mw": "1",
            }),
            requestHeaders: null,
            status: null,
          },
          noFallbackRoutes: new Set(),
          returnNoFallbackRejection: true,
        },
        entry(renderPage),
      );

      expect(response?.status).toBe(404);
      expect(response?.headers.get("x-mw")).toBe("1");
      expect(response?.headers.has(VINEXT_PAGES_NO_FALLBACK_HEADER)).toBe(false);
    });

    // A cacheability probe then classifies the last rejecting page, as it
    // does the rejecting page's own 404 in a Pages app.
    it("hands the request back to the last rejecting page when no Pages route is left", async () => {
      const context = { waitUntil() {}, [CACHEABILITY_REQUEST_STATE]: { mode: "probe" as const } };
      const renderPage = vi.fn(rejection);

      const response = await runWithExecutionContext(context, async () => {
        const result = await renderPagesFallback(
          { ...baseOptions, noFallbackRoutes: new Set() },
          {
            ...defaultDeps,
            loadPagesEntry: (): PagesEntry => ({
              matchPageRoute: (_url, _request, excluded) =>
                excluded?.has(closed.route.pattern) ? null : closed,
              renderPage,
            }),
          },
        );
        return { result, route: readRouteCacheabilityState()?.route };
      });

      expect(response.result).toBeNull();
      expect(response.route).toEqual({ kind: "pages-page", pattern: "/closed/:id" });
    });
  });

  it("filters static and dynamic Pages API matches by ownership phase", async () => {
    const handleApiRoute = vi.fn(() => new Response("api"));
    const request = new Request("http://localhost/api/posts/hello");
    const url = new URL(request.url);
    const deps = {
      ...defaultDeps,
      loadPagesEntry: () => ({
        handleApiRoute,
        matchApiRoute: () => ({ route: { isDynamic: true, pattern: "/api/posts/:slug" } }),
      }),
    };

    expect(
      await renderPagesFallback(
        {
          isRscRequest: false,
          matchKind: "static",
          middlewareContext: { headers: null, requestHeaders: null, status: null },
          request,
          url,
        },
        deps,
      ),
    ).toBeNull();
    expect(handleApiRoute).not.toHaveBeenCalled();

    expect(
      await renderPagesFallback(
        {
          isRscRequest: false,
          matchKind: "dynamic",
          middlewareContext: { headers: null, requestHeaders: null, status: null },
          request,
          url,
        },
        deps,
      ),
    ).not.toBeNull();
    expect(handleApiRoute).toHaveBeenCalledTimes(1);
  });

  it("keeps rewritten page paths raw for Pages matching", async () => {
    const matchPageRoute = vi.fn(() => ({
      route: { isDynamic: false, pattern: "/café" },
    }));
    const renderPage = vi.fn(() => new Response("page"));
    const request = new Request("http://localhost/legacy?original=1");
    const url = new URL(request.url);

    await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        pathname: "/caf%C3%A9?value=hello%20world",
        request,
        url,
      },
      {
        ...defaultDeps,
        loadPagesEntry: () => ({ matchPageRoute, renderPage }),
      },
    );

    expect(matchPageRoute).toHaveBeenCalledWith("/caf%C3%A9?value=hello%20world", request);
    expect(renderPage).toHaveBeenCalledWith(
      request,
      "/caf%C3%A9?value=hello%20world",
      {},
      undefined,
      null,
    );
  });

  it("keeps rewritten API paths raw for Pages matching", async () => {
    const matchApiRoute = vi.fn(() => ({
      route: { isDynamic: false, pattern: "/api/café" },
    }));
    const handleApiRoute = vi.fn(() => new Response("api"));
    const request = new Request("http://localhost/api/legacy?original=1");
    const url = new URL(request.url);

    await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        pathname: "/api/caf%C3%A9?value=hello%20world",
        request,
        url,
      },
      {
        ...defaultDeps,
        loadPagesEntry: () => ({ handleApiRoute, matchApiRoute }),
      },
    );

    expect(matchApiRoute).toHaveBeenCalledWith("/api/caf%C3%A9?value=hello%20world", request);
    expect(handleApiRoute).toHaveBeenCalledWith(
      request,
      "/api/caf%C3%A9?value=hello%20world",
      undefined,
      undefined,
      "node",
    );
  });

  it("appends the middleware draft cookie to an API fallback response (#1520)", async () => {
    const handleApiRoute = vi.fn((_req: Request, _url: string) => new Response("api-response"));
    const deps = {
      ...defaultDeps,
      loadPagesEntry: () => ({ handleApiRoute }) as PagesEntry,
      getDraftModeCookieHeader: () => "__prerender_bypass=secret; Path=/; HttpOnly",
    };

    const request = new Request("http://localhost/api/draft");
    const url = new URL("http://localhost/api/draft");

    const res = await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        request,
        url,
      },
      deps,
    );

    expect(res).not.toBeNull();
    const setCookies = res!.headers.getSetCookie();
    expect(setCookies.some((c) => c.includes("__prerender_bypass"))).toBe(true);
  });

  it("does not append a draft cookie when middleware did not enable draft mode", async () => {
    const handleApiRoute = vi.fn((_req: Request, _url: string) => new Response("api-response"));
    const deps = {
      ...defaultDeps,
      loadPagesEntry: () => ({ handleApiRoute }) as PagesEntry,
      getDraftModeCookieHeader: () => null,
    };

    const res = await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        request: new Request("http://localhost/api/draft"),
        url: new URL("http://localhost/api/draft"),
      },
      deps,
    );

    expect(res).not.toBeNull();
    expect(res!.headers.has("set-cookie")).toBe(false);
  });

  it("appends the middleware draft cookie to a renderPage fallback response (#1520)", async () => {
    const renderPage = vi.fn((_req: Request, _url: string) => new Response("page-response"));
    const deps = {
      ...defaultDeps,
      loadPagesEntry: () => ({ renderPage }) as PagesEntry,
      getDraftModeCookieHeader: () => "__prerender_bypass=secret; Path=/; HttpOnly",
    };

    const res = await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        request: new Request("http://localhost/page"),
        url: new URL("http://localhost/page"),
      },
      deps,
    );

    expect(res).not.toBeNull();
    expect(res!.headers.getSetCookie().some((c) => c.includes("__prerender_bypass"))).toBe(true);
  });

  it("returns null when Pages renderPage returns 404 status", async () => {
    const renderPage = vi.fn(
      (_req: Request, _url: string) => new Response("not found", { status: 404 }),
    );
    const deps = {
      ...defaultDeps,
      loadPagesEntry: () => ({ renderPage }) as PagesEntry,
    };

    const request = new Request("http://localhost/nonexistent");
    const url = new URL("http://localhost/nonexistent");

    const res = await renderPagesFallback(
      {
        isRscRequest: false,
        middlewareContext: { headers: null, requestHeaders: null, status: null },
        request,
        url,
      },
      deps,
    );

    expect(renderPage).toHaveBeenCalledTimes(1);
    expect(res).toBeNull();
  });
});

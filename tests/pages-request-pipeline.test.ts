import { afterEach, describe, it, expect, vi } from "vite-plus/test";
import { CloudflareCdnCacheAdapter } from "../packages/cloudflare/src/cache/cdn-adapter.runtime.js";
import {
  runPagesRequest,
  wrapMiddlewareWithBasePath,
  type PagesPipelineDeps,
  type MiddlewareResult,
  type PagesRenderOptions,
} from "../packages/vinext/src/server/pages-request-pipeline.js";
import {
  MIDDLEWARE_SKIP_HEADER,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_PRERENDER_RESUMED_ROUTE_HEADER,
  VINEXT_PRERENDER_REWRITTEN_HEADER,
  VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER,
  VINEXT_ROUTE_MISS_HEADER,
  VINEXT_SPECIAL_ERROR_STATUS_HEADER,
} from "../packages/vinext/src/server/headers.js";
import {
  DefaultCdnCacheAdapter,
  setCdnCacheAdapter,
  type CdnCacheAdapter,
  type CdnResponseHeaders,
} from "../packages/vinext/src/shims/cdn-cache.js";
import { PRERENDER_REVALIDATE_HEADER } from "../packages/vinext/src/utils/protocol-headers.js";
import { runWithExecutionContext } from "../packages/vinext/src/shims/request-context.js";
import { NextRequest } from "../packages/vinext/src/shims/server.js";
import {
  beginRouteCacheability,
  CACHEABILITY_REQUEST_STATE,
  type RouteCacheabilityState,
} from "../packages/vinext/src/shims/cacheability-classification.js";

// Helpers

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

function makeRequest(pathname: string, headers?: Record<string, string>): Request {
  return new Request(`http://localhost${pathname}`, { headers });
}

function baseDeps(overrides?: Partial<PagesPipelineDeps>): PagesPipelineDeps {
  return {
    basePath: "",
    trailingSlash: false,
    i18nConfig: null,
    configRedirects: [],
    configRewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
    configHeaders: [],
    hadBasePath: true,
    isDataReq: false,
    isDataRequest: false,
    hasMiddleware: false,
    ...overrides,
  };
}

function makeMiddleware(result: Partial<MiddlewareResult>) {
  return vi.fn(async (_req: Request, _ctx: unknown, _opts: { isDataRequest: boolean }) => ({
    continue: true,
    ...result,
  }));
}

function makeRenderPage(status = 200, body = "ok") {
  return vi.fn(
    async (_req: Request, _url: string, _opts?: PagesRenderOptions) =>
      new Response(body, { status }),
  );
}

async function cacheabilityReasonFor(
  request: Request,
  overrides: Partial<PagesPipelineDeps>,
): Promise<string | undefined> {
  const state: RouteCacheabilityState = {
    captureDeadlineAt: Date.now() + 1_000,
    mode: "probe",
  };
  const context = {
    [CACHEABILITY_REQUEST_STATE]: state,
    waitUntil() {},
  };
  await runWithExecutionContext(context, () =>
    runPagesRequest(request, baseDeps({ renderPage: makeRenderPage(), ...overrides })),
  );
  return state.forcedDynamicReason;
}

// Ported from Next.js: test/e2e/invalid-static-asset-404-pages
// https://github.com/vercel/next.js/tree/canary/test/e2e/invalid-static-asset-404-pages
describe("missing static assets after routing", () => {
  it("does not cache missing assets outside basePath", async () => {
    const result = await runPagesRequest(
      makeRequest("/cdn/_next/static/missing.js"),
      baseDeps({
        basePath: "/app",
        assetPrefix: "/cdn",
        hadBasePath: false,
      }),
    );
    if (result.type !== "response") throw new Error("expected response");
    expect(result.response.status).toBe(404);
    expect(result.response.headers.get("cache-control")).toContain("no-store");
  });
  // Next.js's router-server.ts renders /404 for a document outside the
  // basePath, which the development server sends with `no-store` over a
  // next.config Cache-Control. A subresource keeps the never-cache policy.
  it.each([
    ["the render adapter", true, undefined, "no-store"],
    ["the dev intent path", false, undefined, "no-store"],
    ["a subresource", true, "image", "private, no-cache, no-store, max-age=0, must-revalidate"],
  ])(
    "sends a development 404 outside basePath with its Cache-Control (%s)",
    async (_name, render, dest, expected) => {
      const result = await runPagesRequest(
        makeRequest("/outside", dest ? { "sec-fetch-dest": dest } : undefined),
        baseDeps({
          isDev: true,
          basePath: "/app",
          hadBasePath: false,
          configHeaders: [
            {
              source: "/:path*",
              headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
            },
          ],
          renderPage: render ? makeRenderPage() : undefined,
        }),
      );
      if (result.type !== "response") throw new Error("expected response");
      expect(result.response.status).toBe(404);
      expect(result.response.headers.get("cache-control")).toBe(expected);
    },
  );
  it.each([false, true])(
    "preserves terminal middleware 404s (render adapter: %s)",
    async (render) => {
      const result = await runPagesRequest(
        makeRequest("/_next/static/missing.js"),
        baseDeps({
          renderPage: render ? makeRenderPage(404, "custom page") : undefined,
          runMiddleware: makeMiddleware({
            continue: false,
            response: Response.json({ missing: true }, { status: 404 }),
          }),
        }),
      );
      expect(result.type).toBe("response");
      if (result.type !== "response") throw new Error("expected response");
      expect(result.response.status).toBe(404);
      expect(await result.response.json()).toEqual({ missing: true });
    },
  );

  it.each(["", "/assets", "https://cdn.example.test/assets"])(
    "classifies middleware rewrite destinations with assetPrefix %s",
    async (assetPrefix) => {
      const prefix = assetPrefix ? "/assets" : "";
      for (const render of [false, true]) {
        for (const [source, destination, staticMiss] of [
          [`${prefix}/_next/static/to-page`, "/missing-page", false],
          ["/to-asset", `${prefix}/_next/static/missing.js`, true],
        ] as const) {
          const result = await runPagesRequest(
            makeRequest(source),
            baseDeps({
              assetPrefix,
              matchPageRoute: () => null,
              renderPage: render ? makeRenderPage(404, "custom page") : undefined,
              runMiddleware: makeMiddleware({
                rewriteUrl: destination,
                responseHeaders: [["x-middleware", "kept"]],
              }),
            }),
          );
          if (!render) {
            expect(result.type).toBe("render");
            if (result.type === "render") expect(result.resolvedUrl).toBe(destination);
            continue;
          }
          expect(result.type).toBe("response");
          if (result.type !== "response") throw new Error("expected response");
          expect(result.response.status).toBe(404);
          expect(result.response.headers.get("x-middleware")).toBe("kept");
          expect(await result.response.text()).toBe(staticMiss ? "Not Found" : "custom page");
        }
      }
    },
  );

  it("preserves a matched page's intentional 404 under an asset-shaped URL", async () => {
    const result = await runPagesRequest(
      makeRequest("/_next/static/custom"),
      baseDeps({
        matchPageRoute: () => ({ route: { isDynamic: false } }),
        renderPage: makeRenderPage(404, "owned by page"),
      }),
    );
    if (result.type !== "response") throw new Error("expected response");
    expect(await result.response.text()).toBe("owned by page");
  });
});

describe("on-demand revalidation middleware bypass", () => {
  it("uses the runtime adapter's authoritative credential verifier", async () => {
    const runMiddleware = makeMiddleware({});
    const authorizeOnDemandRevalidate = vi.fn((value: string | null) => value === "build-secret");
    const request = makeRequest("/revalidate-target", {
      [PRERENDER_REVALIDATE_HEADER]: "build-secret",
    });

    const result = await runPagesRequest(
      request,
      baseDeps({
        authorizeOnDemandRevalidate,
        hasMiddleware: true,
        renderPage: makeRenderPage(),
        runMiddleware,
      }),
    );

    expect(result.type).toBe("response");
    expect(authorizeOnDemandRevalidate).toHaveBeenCalledWith("build-secret");
    expect(runMiddleware).not.toHaveBeenCalled();
  });

  it("does not bypass middleware when the authoritative verifier rejects the header", async () => {
    const runMiddleware = makeMiddleware({});
    const authorizeOnDemandRevalidate = vi.fn(() => false);
    const request = makeRequest("/revalidate-target", {
      [PRERENDER_REVALIDATE_HEADER]: "forged-secret",
    });

    await runPagesRequest(
      request,
      baseDeps({
        authorizeOnDemandRevalidate,
        hasMiddleware: true,
        renderPage: makeRenderPage(),
        runMiddleware,
      }),
    );

    expect(runMiddleware).toHaveBeenCalledOnce();
  });
});

// 1. Trailing-slash: /foo/ with trailingSlash: false → {type:"response"} with status 308
describe("trailing slash normalization", () => {
  it("redirects /foo/ to /foo when trailingSlash is false", async () => {
    const req = makeRequest("/foo/");
    const result = await runPagesRequest(req, baseDeps({ trailingSlash: false }));
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(308);
    expect(result.response.headers.get("Location")).toBe("/foo");
  });

  it("does not redirect /foo when trailingSlash is false", async () => {
    const req = makeRequest("/foo");
    const result = await runPagesRequest(req, baseDeps({ renderPage: makeRenderPage() }));
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
  });

  it("preserves raw encoded spelling in trailing-slash redirects", async () => {
    const result = await runPagesRequest(
      makeRequest("/%61bout"),
      baseDeps({ trailingSlash: true }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(308);
    expect(result.response.headers.get("Location")).toBe("/%61bout/");
  });
});

// Ported from Next.js: test/e2e/skip-trailing-slash-redirect/index.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/skip-trailing-slash-redirect/index.test.ts
describe("skipTrailingSlashRedirect", () => {
  it.each([
    { trailingSlash: false, pathname: "/foo/" },
    { trailingSlash: true, pathname: "/foo" },
  ])(
    "renders $pathname without a redirect (trailingSlash: $trailingSlash)",
    async ({ trailingSlash, pathname }) => {
      const renderPage = makeRenderPage();
      const result = await runPagesRequest(
        makeRequest(pathname),
        baseDeps({ trailingSlash, skipTrailingSlashRedirect: true, renderPage }),
      );
      expect(result.type).toBe("response");
      if (result.type !== "response") return;
      expect(result.response.status).toBe(200);
      expect(renderPage).toHaveBeenCalledOnce();
    },
  );
});

// 2. Config redirect: permanent redirect → status 308 with Location
describe("config redirects", () => {
  it("fails probing closed when an unkeyed redirect condition misses", async () => {
    expect(
      await cacheabilityReasonFor(makeRequest("/conditional"), {
        configRedirects: [
          {
            source: "/conditional",
            destination: "/private",
            permanent: false,
            has: [{ type: "cookie", key: "variant", value: "private" }],
          },
        ],
      }),
    ).toBe("next.config redirect depends on request headers, cookies, or hostnames");
  });

  it("permanent redirect returns 308", async () => {
    const req = makeRequest("/old");
    const result = await runPagesRequest(
      req,
      baseDeps({
        configRedirects: [{ source: "/old", destination: "/new", permanent: true }],
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(308);
    expect(result.response.headers.get("Location")).toBe("/new");
  });

  // 3. Config redirect: non-permanent → status 307
  it("non-permanent redirect returns 307", async () => {
    const req = makeRequest("/old");
    const result = await runPagesRequest(
      req,
      baseDeps({
        configRedirects: [{ source: "/old", destination: "/new", permanent: false }],
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(307);
    expect(result.response.headers.get("Location")).toBe("/new");
  });

  it("keeps the real redirect status for trusted data requests", async () => {
    // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/middleware-general/test/index.test.ts
    const result = await runPagesRequest(
      makeRequest("/old"),
      baseDeps({
        configRedirects: [{ source: "/old", destination: "/new", permanent: true }],
        isDataReq: true,
        isDataRequest: true,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(308);
    expect(result.response.headers.get("Location")).toBe("/new");
    expect(result.response.headers.get("x-nextjs-redirect")).toBeNull();
  });

  it("does not use the soft redirect protocol for forged data headers", async () => {
    const result = await runPagesRequest(
      makeRequest("/old", { "x-nextjs-data": "1" }),
      baseDeps({
        configRedirects: [{ source: "/old", destination: "/new", permanent: true }],
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(308);
    expect(result.response.headers.get("Location")).toBe("/new");
    expect(result.response.headers.get("x-nextjs-redirect")).toBeNull();
  });

  it("does not match when source does not match", async () => {
    const req = makeRequest("/other");
    const result = await runPagesRequest(
      req,
      baseDeps({
        configRedirects: [{ source: "/old", destination: "/new", permanent: false }],
        renderPage: makeRenderPage(),
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
  });

  it("uses raw request identity and captures for config redirects", async () => {
    const encodedAlias = await runPagesRequest(
      makeRequest("/old"),
      baseDeps({
        configMatchPathname: "/%6Fld",
        configRedirects: [{ source: "/old", destination: "/new", permanent: false }],
        renderPage: makeRenderPage(),
      }),
    );

    expect(encodedAlias.type).toBe("response");
    if (encodedAlias.type !== "response") return;
    expect(encodedAlias.response.status).toBe(200);
    expect(encodedAlias.response.headers.get("Location")).toBeNull();

    const rawCapture = await runPagesRequest(
      makeRequest("/repeat/a%2Fb"),
      baseDeps({
        configMatchPathname: "/repeat/a%252Fb",
        configRedirects: [
          {
            source: "/repeat/:id",
            destination: "/target/:id/:id",
            permanent: false,
          },
        ],
      }),
    );

    expect(rawCapture.type).toBe("response");
    if (rawCapture.type !== "response") return;
    expect(rawCapture.response.headers.get("Location")).toBe("/target/a%252Fb/a%252Fb");
  });
});

// 4. Middleware redirect short-circuit → {type:"response"} status 307
describe("middleware", () => {
  it("fails cacheability closed for a middleware-eligible pathname", async () => {
    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "admit",
    };
    const context = {
      [CACHEABILITY_REQUEST_STATE]: state,
      waitUntil() {},
    };

    await runWithExecutionContext(context, () =>
      runPagesRequest(
        makeRequest("/conditional"),
        baseDeps({
          hasMiddleware: true,
          renderPage: makeRenderPage(),
          runMiddleware: makeMiddleware({ continue: true, pathnameEligible: true }),
        }),
      ),
    );

    expect(state.forcedDynamicReason).toBe("middleware can match this pathname");
  });

  it("can present the raw data URL to middleware while routing the normalized page", async () => {
    // Ported from Next.js: packages/next/src/server/next-server.ts
    // (`skipProxyUrlNormalize` selects request meta `initURL` for middleware).
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/next-server.ts
    const runMiddleware = makeMiddleware({ continue: true });
    const renderPage = makeRenderPage();
    await runPagesRequest(
      makeRequest("/journal?x=1"),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        middlewareRequest: makeRequest("/_next/data/build-id/journal.json?x=1"),
        runMiddleware,
        matchPageRoute: vi.fn().mockReturnValue({ route: { isDynamic: false } }),
        renderPage,
      }),
    );

    expect(runMiddleware.mock.calls[0]?.[0].url).toBe(
      "http://localhost/_next/data/build-id/journal.json?x=1",
    );
    expect(renderPage.mock.calls[0]?.[1]).toBe("/journal?x=1");
  });

  it("lets raw data middleware intercept a stale build ID before the JSON 404", async () => {
    const runMiddleware = makeMiddleware({
      continue: false,
      response: Response.json({ hardNavTo: "/journal?x=1" }),
    });
    const result = await runPagesRequest(
      makeRequest("/_next/data/stale/journal.json?x=1"),
      baseDeps({
        dataNotFoundResponse: new Response("{}", { status: 404 }),
        isDataReq: true,
        isDataRequest: true,
        runMiddleware,
      }),
    );

    // Next.js matches a stale data URL raw, so the runtime needs to know.
    expect(runMiddleware.mock.calls[0]?.[2]).toEqual({
      isDataRequest: true,
      isStaleDataRequest: true,
    });
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    await expect(result.response.json()).resolves.toEqual({ hardNavTo: "/journal?x=1" });
  });

  it("returns the deferred data 404 when raw middleware continues", async () => {
    const result = await runPagesRequest(
      makeRequest("/_next/data/stale/journal.json"),
      baseDeps({
        dataNotFoundResponse: new Response("{}", { status: 404 }),
        isDataReq: true,
        isDataRequest: true,
        runMiddleware: makeMiddleware({
          continue: true,
          responseHeaders: [["x-mw-seen", "1"]],
        }),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(404);
    expect(result.response.headers.get("x-mw-seen")).toBe("1");
  });

  // router-server.ts's 404 case sets its never-cache policy after middleware,
  // and with middleware answers the data request before /404 renders, so the
  // development `no-store` the deferred miss carries doesn't apply.
  it("sends a development deferred data 404 with middleware the never-cache policy", async () => {
    const result = await runPagesRequest(
      makeRequest("/_next/data/stale/journal.json"),
      baseDeps({
        isDev: true,
        hasMiddleware: true,
        dataNotFoundResponse: new Response("{}", {
          status: 404,
          headers: { "cache-control": "no-store" },
        }),
        isDataReq: true,
        isDataRequest: true,
        runMiddleware: makeMiddleware({
          continue: true,
          responseHeaders: [["cache-control", "public, max-age=3600"]],
        }),
      }),
    );

    if (result.type !== "response") throw new Error("expected response");
    expect(result.response.status).toBe(404);
    expect(result.response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
  });

  // Next.js routes a stale data URL through middleware to router-server.ts's
  // 404 case, which reads `Sec-Fetch-Dest` from the request as middleware
  // left it (`isNonHtmlSecFetchDest()`), and sets its status and content type
  // after middleware's.
  it("chooses the deferred data 404 from middleware's request header overrides", async () => {
    const added = await runPagesRequest(
      makeRequest("/_next/data/stale/journal.json"),
      baseDeps({
        dataNotFoundResponse: new Response("{}", { status: 404 }),
        isDataReq: true,
        isDataRequest: true,
        runMiddleware: makeMiddleware({
          continue: true,
          status: 201,
          responseHeaders: [
            ["x-middleware-override-headers", "sec-fetch-dest"],
            ["x-middleware-request-sec-fetch-dest", "image"],
            ["content-type", "image/png"],
            ["x-mw-seen", "1"],
          ],
        }),
      }),
    );
    expect(added.type).toBe("response");
    if (added.type !== "response") return;
    expect(added.response.status).toBe(404);
    expect(added.response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(added.response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(added.response.headers.get("x-mw-seen")).toBe("1");
    await expect(added.response.text()).resolves.toBe("Not Found");

    const deleted = await runPagesRequest(
      makeRequest("/_next/data/stale/journal.json", { "Sec-Fetch-Dest": "image" }),
      baseDeps({
        dataNotFoundResponse: new Response("Not Found", { status: 404 }),
        isDataReq: true,
        isDataRequest: true,
        runMiddleware: makeMiddleware({
          continue: true,
          status: 201,
          // The override list leaves Sec-Fetch-Dest out, which deletes it.
          responseHeaders: [
            ["x-middleware-override-headers", "accept"],
            ["x-middleware-request-accept", "*/*"],
          ],
        }),
      }),
    );
    expect(deleted.type).toBe("response");
    if (deleted.type !== "response") return;
    expect(deleted.response.status).toBe(404);
    expect(deleted.response.headers.get("content-type")).toBe("application/json");
    await expect(deleted.response.text()).resolves.toBe("{}");
  });

  // Next.js's /404 page check reads the `isRSCRequest` metadata, which
  // handleRSCRequest (base-server.ts) sets before middleware and again on the
  // render pass, so an override that removes or adds `RSC` doesn't make the
  // RSC request a subresource 404. The render still sees the header as
  // middleware left it. Middleware can only remove `RSC` under
  // `skipProxyUrlNormalize`; otherwise Next.js re-adds the flight headers.
  it.each([
    ["removes RSC", { RSC: "1" }, false, null, true, "<html>404</html>"],
    ["adds RSC", {}, true, "1", undefined, "<html>404</html>"],
    ["leaves RSC out", {}, false, null, undefined, "Not Found"],
  ])(
    "classifies a /404 rewrite by the RSC header before or after middleware (%s)",
    async (name, rscHeader, addsRsc, renderedRsc, isRscRequest, body) => {
      // A /404 render a response-stage cache stored, with the page handler's marker.
      const renderPage = vi.fn(
        async (_request: Request, _url: string, _options?: PagesRenderOptions) =>
          new Response("<html>404</html>", {
            status: 404,
            headers: { "x-vinext-pages-not-found-render": "page" },
          }),
      );
      const result = await runPagesRequest(
        makeRequest("/mw-override-404", { ...rscHeader, "Sec-Fetch-Dest": "image" }),
        baseDeps({
          hasMiddleware: true,
          skipProxyUrlNormalize: name === "removes RSC",
          runMiddleware: makeMiddleware({
            continue: true,
            rewriteUrl: "/404",
            responseHeaders: [
              ["x-middleware-override-headers", addsRsc ? "sec-fetch-dest,rsc" : "sec-fetch-dest"],
              ["x-middleware-request-sec-fetch-dest", "image"],
              ...(addsRsc ? [["x-middleware-request-rsc", "1"] as [string, string]] : []),
            ],
          }),
          matchPageRoute: vi.fn().mockReturnValue({ route: { isDynamic: false, pattern: "/404" } }),
          renderPage,
        }),
      );
      expect(renderPage).toHaveBeenCalledTimes(1);
      const [rendered, , options] = renderPage.mock.calls[0];
      expect(rendered.headers.get("rsc")).toBe(renderedRsc);
      expect(options?.isRscRequest).toBe(isRscRequest);
      expect(result.type).toBe("response");
      if (result.type !== "response") return;
      expect(result.response.status).toBe(404);
      await expect(result.response.text()).resolves.toBe(body);
    },
  );

  // Next.js re-adds the request's flight headers to a non-empty request-header
  // override (server/web/adapter.ts: "Flight headers are not overridable /
  // removable so they are applied at the end"), except under
  // `skipProxyUrlNormalize`, where middleware sees them and its override
  // applies as given.
  it.each([
    ["keeps", false, "1", "1"],
    ["applies the override to", true, null, null],
  ])(
    "%s flight headers in a middleware request-header override (skipProxyUrlNormalize: %s)",
    async (_name, skipProxyUrlNormalize, renderedRsc, renderedPrefetch) => {
      const renderPage = makeRenderPage();
      const result = await runPagesRequest(
        makeRequest("/flight", {
          RSC: "1",
          "Next-Router-Prefetch": "1",
          Authorization: "Bearer secret",
        }),
        baseDeps({
          hasMiddleware: true,
          skipProxyUrlNormalize,
          runMiddleware: makeMiddleware({
            continue: true,
            responseHeaders: [
              ["x-middleware-override-headers", "x-from-middleware"],
              ["x-middleware-request-x-from-middleware", "rebuilt"],
              ["x-mw-seen", "1"],
            ],
          }),
          matchPageRoute: vi
            .fn()
            .mockReturnValue({ route: { isDynamic: false, pattern: "/flight" } }),
          renderPage,
        }),
      );
      expect(renderPage).toHaveBeenCalledTimes(1);
      const [rendered] = renderPage.mock.calls[0];
      expect(rendered.headers.get("rsc")).toBe(renderedRsc);
      expect(rendered.headers.get("next-router-prefetch")).toBe(renderedPrefetch);
      expect(rendered.headers.get("x-from-middleware")).toBe("rebuilt");
      expect(rendered.headers.get("authorization")).toBeNull();
      expect(result.type).toBe("response");
      if (result.type !== "response") return;
      // Middleware's ordinary response header still applies, and its
      // request-header protocol stays internal.
      expect(result.response.headers.get("x-mw-seen")).toBe("1");
      expect(result.response.headers.get("x-middleware-override-headers")).toBeNull();
      expect(result.response.headers.get("x-middleware-request-rsc")).toBeNull();
    },
  );

  // A Pages Worker returns the pipeline's Response as built, and its response
  // stage has already dropped the page handler's HEAD body.
  it.each([
    [
      "a stale data URL",
      "/_next/data/stale/journal.json",
      { dataNotFoundResponse: new Response("{}", { status: 404 }), isDataReq: true },
    ],
    ["a path outside the basePath", "/missing.png", { basePath: "/app", hadBasePath: false }],
    [
      "an unmatched path",
      "/missing.png",
      { renderPage: vi.fn(async () => new Response(null, { status: 404 })) },
    ],
  ])("answers a subresource HEAD for %s without a body", async (_name, pathname, overrides) => {
    const result = await runPagesRequest(
      new Request(`http://localhost${pathname}`, {
        headers: { "Sec-Fetch-Dest": "image" },
        method: "HEAD",
      }),
      baseDeps({
        ...overrides,
        runMiddleware: makeMiddleware({
          continue: true,
          status: 201,
          responseHeaders: [["x-mw-seen", "1"]],
        }),
      }),
    );
    if (result.type !== "response") throw new Error("expected response");
    expect(result.response.status).toBe(404);
    expect(result.response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(result.response.headers.get("x-mw-seen")).toBe("1");
    expect(result.response.body).toBeNull();
  });

  // Next.js answers a getStaticProps or getServerSideProps `notFound` with
  // render404(), whose base-server.ts `is404Page` check runs after its
  // response cache and sets the status after middleware's. The page handler
  // marks that 404, so a 404 page a response-stage cache stored from a
  // document request still becomes the plain-text 404 for a subresource.
  it.each([
    ["an image request", { "Sec-Fetch-Dest": "image" }, "page", 404, 404, "Not Found"],
    // Next.js sets the notFound 404 after middleware's status too
    // (pages-handler.ts), whatever the request's destination.
    ["a document request", { "Sec-Fetch-Dest": "document" }, "page", 404, 404, "<html>404</html>"],
    [
      "an RSC image request",
      { "Sec-Fetch-Dest": "image", RSC: "1" },
      "page",
      404,
      404,
      "<html>404</html>",
    ],
    ["an unmarked 404", { "Sec-Fetch-Dest": "image" }, null, 404, 201, "<html>404</html>"],
    ["a copy of the marker", { "Sec-Fetch-Dest": "image" }, "1", 404, 201, "<html>404</html>"],
    // A response-stage cache answers If-None-Match for a stored 404 page with
    // a 304 that keeps its headers, before the pipeline sees it.
    [
      "an image request a stored 404 page's 304 answers",
      { "Sec-Fetch-Dest": "image", "If-None-Match": '"html-404"' },
      "page",
      304,
      404,
      "Not Found",
    ],
  ] as const)(
    "answers a marked notFound 404 page for %s",
    async (_name, headers, marked, renderStatus, status, body) => {
      const result = await runPagesRequest(
        makeRequest("/gsp-not-found", headers),
        baseDeps({
          hasMiddleware: true,
          runMiddleware: makeMiddleware({
            continue: true,
            status: 201,
            responseHeaders: [
              ["content-type", "image/png"],
              ["x-mw-seen", "1"],
            ],
          }),
          matchPageRoute: vi.fn().mockReturnValue({
            route: { dataKind: "static", isDynamic: false, pattern: "/gsp-not-found" },
          }),
          renderPage: vi.fn(
            async () =>
              new Response(renderStatus === 304 ? null : "<html>404</html>", {
                status: renderStatus,
                headers: {
                  ...(renderStatus === 304 ? {} : { "content-type": "text/html; charset=utf-8" }),
                  etag: '"html-404"',
                  "last-modified": "Wed, 16 Dec 2026 00:00:00 GMT",
                  link: "</source.css>; rel=preload; as=style",
                  "x-nextjs-cache": "HIT",
                  ...(marked ? { "x-vinext-pages-not-found-render": marked } : {}),
                },
              }),
          ),
        }),
      );
      if (result.type !== "response") throw new Error("expected response");
      expect(result.response.status).toBe(status);
      expect(result.response.headers.get("x-mw-seen")).toBe("1");
      expect(result.response.headers.get("x-nextjs-cache")).toBe("HIT");
      expect(result.response.headers.has("x-vinext-pages-not-found-render")).toBe(false);
      if (body === "Not Found") {
        expect(result.response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        expect(result.response.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        // Next.js answers before the page renders (base-server.ts), so the
        // stored 404 page's validators don't carry over. A Link the source
        // page set before it returned notFound stays, as in Next.js.
        expect(result.response.headers.has("etag")).toBe(false);
        expect(result.response.headers.has("last-modified")).toBe(false);
        expect(result.response.headers.get("link")).toBe("</source.css>; rel=preload; as=style");
      }
      await expect(result.response.text()).resolves.toBe(body);
    },
  );

  // The page handler decides the `_next/data` exemption from the loaded /404
  // module and marks only a render the check applies to. The pipeline goes by
  // that marker, not the route's build-time dataKind, which misses
  // `export { loader as getStaticProps }`.
  it.each([
    ["an unmarked page data response", null, 200, "application/json", '{"pageProps":{}}'],
    ["a marked /404 render", "page", 404, "text/plain; charset=utf-8", "Not Found"],
  ] as const)(
    "answers a /404 data request with a non-HTML dest by the page handler's marker (%s)",
    async (_name, marker, status, contentType, body) => {
      const result = await runPagesRequest(
        makeRequest("/404", { "Sec-Fetch-Dest": "image" }),
        baseDeps({
          isDataReq: true,
          isDataRequest: true,
          matchPageRoute: vi.fn().mockReturnValue({
            route: { dataKind: "none", isDynamic: false, pattern: "/404" },
          }),
          renderPage: vi.fn(
            async () =>
              new Response(marker ? "<html>404</html>" : '{"pageProps":{}}', {
                status: marker ? 404 : 200,
                headers: {
                  "content-type": marker ? "text/html; charset=utf-8" : "application/json",
                  ...(marker ? { "x-vinext-pages-not-found-render": marker } : {}),
                },
              }),
          ),
        }),
      );
      if (result.type !== "response") throw new Error("expected response");
      expect(result.response.status).toBe(status);
      expect(result.response.headers.get("content-type")).toBe(contentType);
      expect(result.response.headers.has("x-vinext-pages-not-found-render")).toBe(false);
      await expect(result.response.text()).resolves.toBe(body);
    },
  );

  // The plain-text 404 is no-store, so the CDN adapter clears the provider
  // policy and tags a stored render or middleware carried, which a CDN would
  // otherwise honour over Cache-Control.
  it("clears the adapter's provider cache headers on the plain-text 404", async () => {
    setCdnCacheAdapter(providerClearingAdapter);
    try {
      const result = await runPagesRequest(
        makeRequest("/gsp-not-found", { "Sec-Fetch-Dest": "image" }),
        baseDeps({
          hasMiddleware: true,
          runMiddleware: makeMiddleware({
            continue: true,
            responseHeaders: [
              ["cloudflare-cdn-cache-control", "max-age=300"],
              ["x-mw-seen", "1"],
            ],
          }),
          matchPageRoute: vi.fn().mockReturnValue({
            route: { dataKind: "static", isDynamic: false, pattern: "/gsp-not-found" },
          }),
          renderPage: vi.fn(
            async () =>
              new Response("<html>404</html>", {
                status: 404,
                headers: {
                  "cache-tag": "page-tag",
                  "cloudflare-cdn-cache-control": "max-age=31536000",
                  "x-vinext-pages-not-found-render": "page",
                },
              }),
          ),
        }),
      );
      if (result.type !== "response") throw new Error("expected response");
      expect(result.response.status).toBe(404);
      expect(result.response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(result.response.headers.has("cloudflare-cdn-cache-control")).toBe(false);
      expect(result.response.headers.has("cache-tag")).toBe(false);
      expect(result.response.headers.get("x-mw-seen")).toBe("1");
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    }
  });

  // Next.js makes the check before the page runs, so a redirect a
  // response-stage cache stored for a marked render never answers an image.
  it("answers an image request with the plain-text 404 over a marked stored redirect", async () => {
    const result = await runPagesRequest(
      makeRequest("/404", { "Sec-Fetch-Dest": "image" }),
      baseDeps({
        matchPageRoute: vi.fn().mockReturnValue({
          route: { dataKind: "static", isDynamic: false, pattern: "/404" },
        }),
        renderPage: vi.fn(
          async () =>
            new Response(null, {
              status: 307,
              headers: {
                location: "/elsewhere",
                refresh: "0;url=/elsewhere",
                "x-vinext-pages-not-found-render": "page",
              },
            }),
        ),
      }),
    );
    if (result.type !== "response") throw new Error("expected response");
    expect(result.response.status).toBe(404);
    expect(result.response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(result.response.headers.has("location")).toBe(false);
    expect(result.response.headers.has("refresh")).toBe(false);
    await expect(result.response.text()).resolves.toBe("Not Found");
  });

  // The page handler answers a subresource request for a getServerSideProps
  // `notFound` with the plain-text 404 itself, keeping the headers
  // getServerSideProps set, as Next.js's `is404Page` branch only overwrites
  // the status, Cache-Control and Content-Type. The pipeline keeps the status
  // and content type over middleware's, and those headers too.
  it("keeps the headers on the page handler's plain-text notFound 404", async () => {
    const result = await runPagesRequest(
      makeRequest("/gssp-not-found", { "Sec-Fetch-Dest": "image" }),
      baseDeps({
        hasMiddleware: true,
        runMiddleware: makeMiddleware({
          continue: true,
          status: 201,
          responseHeaders: [
            ["content-type", "image/png"],
            ["x-mw-seen", "1"],
          ],
        }),
        matchPageRoute: vi.fn().mockReturnValue({
          route: { dataKind: "server", isDynamic: false, pattern: "/gssp-not-found" },
        }),
        renderPage: vi.fn(
          async () =>
            new Response("Not Found", {
              status: 404,
              headers: {
                "content-type": "text/plain; charset=utf-8",
                etag: '"gssp"',
                "last-modified": "Wed, 16 Dec 2026 00:00:00 GMT",
                location: "/gssp-location",
                "x-vinext-pages-not-found-render": "plain-text",
              },
            }),
        ),
      }),
    );
    if (result.type !== "response") throw new Error("expected response");
    expect(result.response.status).toBe(404);
    expect(result.response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(result.response.headers.get("x-mw-seen")).toBe("1");
    expect(result.response.headers.get("etag")).toBe('"gssp"');
    expect(result.response.headers.get("last-modified")).toBe("Wed, 16 Dec 2026 00:00:00 GMT");
    expect(result.response.headers.get("location")).toBe("/gssp-location");
    expect(result.response.headers.has("x-vinext-pages-not-found-render")).toBe(false);
    await expect(result.response.text()).resolves.toBe("Not Found");
  });

  it("drops a notFound marker middleware or config headers stage", async () => {
    const renderPage = vi.fn(async () => new Response("page"));
    const result = await runPagesRequest(
      makeRequest("/page"),
      baseDeps({
        hasMiddleware: true,
        runMiddleware: makeMiddleware({
          continue: true,
          responseHeaders: new Headers({ "x-vinext-pages-not-found-render": "1" }),
        }),
        configHeaders: [
          {
            source: "/:path*",
            headers: [{ key: "X-Vinext-Pages-Not-Found-Render", value: "1" }],
          },
        ],
        matchPageRoute: vi.fn().mockReturnValue({
          route: { isDynamic: false, pattern: "/page" },
        }),
        renderPage,
      }),
    );

    if (result.type !== "response") throw new Error("expected response");
    await expect(result.response.text()).resolves.toBe("page");
    expect(result.response.headers.has("x-vinext-pages-not-found-render")).toBe(false);
    for (const call of renderPage.mock.calls) {
      expect((call as unknown[])[3]).not.toSatisfy(
        (headers: unknown) =>
          headers instanceof Headers && headers.has("x-vinext-pages-not-found-render"),
      );
    }
  });

  it("adds the final matched path to rewritten data responses", async () => {
    const result = await runPagesRequest(
      makeRequest("/ssr-page"),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        runMiddleware: makeMiddleware({ rewriteUrl: "/ssr-page-2" }),
        matchPageRoute: vi
          .fn()
          .mockReturnValue({ route: { isDynamic: false, pattern: "/ssr-page-2" } }),
        renderPage: makeRenderPage(),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("x-nextjs-rewrite")).toBe("/ssr-page-2");
    expect(result.response.headers.get("x-nextjs-matched-path")).toBe("/ssr-page-2");
  });

  it("locale-prefixes the final matched path on i18n data responses", async () => {
    const result = await runPagesRequest(
      makeRequest("/ssr-page"),
      baseDeps({
        i18nConfig: { locales: ["en", "fr"], defaultLocale: "en" },
        isDataReq: true,
        isDataRequest: true,
        runMiddleware: makeMiddleware({ rewriteUrl: "/ssr-page-2" }),
        matchPageRoute: vi
          .fn()
          .mockReturnValue({ route: { isDynamic: false, pattern: "/ssr-page-2" } }),
        renderPage: makeRenderPage(),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("x-nextjs-matched-path")).toBe("/en/ssr-page-2");
  });

  it("preserves an explicit locale on dynamic data responses", async () => {
    const result = await runPagesRequest(
      makeRequest("/fr/source"),
      baseDeps({
        i18nConfig: { locales: ["en", "fr"], defaultLocale: "en" },
        isDataReq: true,
        isDataRequest: true,
        runMiddleware: makeMiddleware({ rewriteUrl: "/fr/blog/example" }),
        matchPageRoute: vi
          .fn()
          .mockReturnValue({ route: { isDynamic: true, pattern: "/blog/:slug" } }),
        renderPage: makeRenderPage(),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("x-nextjs-matched-path")).toBe("/fr/blog/[slug]");
  });

  it("canonicalizes a mixed-case explicit locale on data responses", async () => {
    // Next.js detects the locale case-insensitively and reports the configured
    // casing (base-server's `/${locale}${pathname}`), not the default locale.
    const result = await runPagesRequest(
      makeRequest("/FR/source"),
      baseDeps({
        i18nConfig: { locales: ["en", "fr"], defaultLocale: "en" },
        isDataReq: true,
        isDataRequest: true,
        runMiddleware: makeMiddleware({ rewriteUrl: "/FR/blog/example" }),
        matchPageRoute: vi
          .fn()
          .mockReturnValue({ route: { isDynamic: true, pattern: "/blog/:slug" } }),
        renderPage: makeRenderPage(),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("x-nextjs-matched-path")).toBe("/fr/blog/[slug]");
  });

  it("does not add matched-path routing metadata to HTML responses", async () => {
    const result = await runPagesRequest(
      makeRequest("/ssr-page"),
      baseDeps({
        runMiddleware: makeMiddleware({ rewriteUrl: "/ssr-page-2" }),
        matchPageRoute: vi.fn().mockReturnValue({ route: { isDynamic: false } }),
        renderPage: makeRenderPage(),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("x-nextjs-matched-path")).toBeNull();
  });

  it("returns middleware data misses as JSON with the requested matched path", async () => {
    const result = await runPagesRequest(
      makeRequest("/unknown"),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        hasMiddleware: true,
        runMiddleware: makeMiddleware({ continue: true }),
        matchPageRoute: vi.fn().mockReturnValue(null),
        renderPage: makeRenderPage(404, "not found"),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get("content-type")).toContain("application/json");
    expect(result.response.headers.get("x-nextjs-matched-path")).toBe("/unknown");
    expect(await result.response.text()).toBe("{}");
  });

  // Next.js's router-server.ts sets its never-cache 404 policy, then answers
  // the middleware data soft miss before any page renders, so the development
  // `no-store` of a rendered page never reaches it.
  it("sends a development middleware data miss with the never-cache policy", async () => {
    const result = await runPagesRequest(
      makeRequest("/unknown"),
      baseDeps({
        isDev: true,
        isDataReq: true,
        isDataRequest: true,
        hasMiddleware: true,
        runMiddleware: makeMiddleware({
          continue: true,
          responseHeaders: new Headers({ "cache-control": "public, max-age=3600" }),
        }),
        matchPageRoute: vi.fn().mockReturnValue(null),
        renderPage: vi.fn(
          async () =>
            new Response("not found", { status: 404, headers: { "cache-control": "no-store" } }),
        ),
      }),
    );

    if (result.type !== "response") throw new Error("expected response");
    expect(await result.response.text()).toBe("{}");
    expect(result.response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
  });

  it("keeps data misses as JSON 404 when generated wiring provides a no-op middleware", async () => {
    const result = await runPagesRequest(
      makeRequest("/unknown"),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        hasMiddleware: false,
        runMiddleware: makeMiddleware({ continue: true }),
        matchPageRoute: vi.fn().mockReturnValue(null),
        renderPage: makeRenderPage(404, "{}"),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(404);
    expect(result.response.headers.get("x-nextjs-matched-path")).toBeNull();
  });

  it("skips middleware data prefetches for matched non-SSG pages", async () => {
    // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/test/index.test.ts
    const renderPage = makeRenderPage(200, '{"pageProps":{"message":"from gssp"}}');
    const result = await runPagesRequest(
      makeRequest("/ssr", { "x-middleware-prefetch": "1" }),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        hasMiddleware: true,
        runMiddleware: makeMiddleware({ continue: true }),
        matchPageRoute: vi
          .fn()
          .mockReturnValue({ route: { isDynamic: false, pattern: "/ssr", dataKind: "server" } }),
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(renderPage).not.toHaveBeenCalled();
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get("content-type")).toBe("application/json");
    expect(result.response.headers.get("x-matched-path")).toBe("/ssr");
    expect(result.response.headers.get(MIDDLEWARE_SKIP_HEADER)).toBe("1");
    expect(await result.response.json()).toEqual({});
  });

  it("falls back to normal data handling when route data kind is unknown", async () => {
    const renderPage = makeRenderPage(200, '{"pageProps":{"message":"from gssp"}}');
    const result = await runPagesRequest(
      makeRequest("/ssr", { "x-middleware-prefetch": "1" }),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        hasMiddleware: true,
        runMiddleware: makeMiddleware({ continue: true }),
        matchPageRoute: vi.fn().mockReturnValue({ route: { isDynamic: false, pattern: "/ssr" } }),
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(renderPage).toHaveBeenCalledOnce();
    expect(result.response.headers.get(MIDDLEWARE_SKIP_HEADER)).toBeNull();
    expect(await result.response.text()).toBe('{"pageProps":{"message":"from gssp"}}');
  });

  it("does not skip middleware data prefetches for unexpected route data kinds", async () => {
    const renderPage = makeRenderPage(200, '{"pageProps":{"message":"from gssp"}}');
    const result = await runPagesRequest(
      makeRequest("/ssr", { "x-middleware-prefetch": "1" }),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        hasMiddleware: true,
        runMiddleware: makeMiddleware({ continue: true }),
        matchPageRoute: vi
          .fn()
          .mockReturnValue({ route: { isDynamic: false, pattern: "/ssr", dataKind: "none" } }),
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(renderPage).toHaveBeenCalledOnce();
    expect(result.response.headers.get(MIDDLEWARE_SKIP_HEADER)).toBeNull();
    expect(await result.response.text()).toBe('{"pageProps":{"message":"from gssp"}}');
  });

  it("does not skip middleware data prefetches for matched SSG pages", async () => {
    const renderPage = makeRenderPage(200, '{"pageProps":{"message":"from gsp"}}');
    const result = await runPagesRequest(
      makeRequest("/ssg", { "x-middleware-prefetch": "1" }),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        hasMiddleware: true,
        runMiddleware: makeMiddleware({
          continue: true,
          responseHeaders: [["x-middleware-cache", "no-cache"]],
        }),
        matchPageRoute: vi
          .fn()
          .mockReturnValue({ route: { isDynamic: false, pattern: "/ssg", dataKind: "static" } }),
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(renderPage).toHaveBeenCalledOnce();
    expect(result.response.headers.get(MIDDLEWARE_SKIP_HEADER)).toBeNull();
    expect(result.response.headers.get("x-middleware-cache")).toBe("no-cache");
    expect(result.response.headers.get("x-nextjs-matched-path")).toBe("/ssg");
    expect(await result.response.text()).toBe('{"pageProps":{"message":"from gsp"}}');
  });

  it("uses the matched route pattern for dynamic data responses", async () => {
    const result = await runPagesRequest(
      makeRequest("/source"),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        runMiddleware: makeMiddleware({ rewriteUrl: "/blog/example" }),
        matchPageRoute: vi
          .fn()
          .mockReturnValue({ route: { isDynamic: true, pattern: "/blog/:slug" } }),
        renderPage: makeRenderPage(),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("x-nextjs-matched-path")).toBe("/blog/[slug]");
  });

  // Next.js decides the header in the route module's `prepare`, before the
  // page renders, so a failed render keeps it.
  it("keeps matched-path routing metadata on failed data responses", async () => {
    const result = await runPagesRequest(
      makeRequest("/ssr-page"),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        runMiddleware: makeMiddleware({ rewriteUrl: "/ssr-page-2" }),
        matchPageRoute: vi
          .fn()
          .mockReturnValue({ route: { isDynamic: false, pattern: "/ssr-page-2" } }),
        renderPage: makeRenderPage(500, "failed"),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(500);
    expect(result.response.headers.get("x-nextjs-matched-path")).toBe("/ssr-page-2");
  });

  // Next.js's `sendRenderResult` returns on an ETag 304 before it sets the
  // page's content type, but a getServerSideProps 204 data response keeps the
  // JSON one it was given. `/500` answers a data URL with its HTML document.
  it("keeps a bodyless response's own content type only on page data responses", async () => {
    const run = (
      status: number,
      contentType: string,
      isDataReq: boolean,
      pattern = "/ssr-page",
      withMatcher = true,
    ) =>
      runPagesRequest(
        makeRequest(pattern),
        baseDeps({
          isDataReq,
          isDataRequest: isDataReq,
          matchPageRoute: withMatcher
            ? vi.fn().mockReturnValue({ route: { isDynamic: false, pattern } })
            : undefined,
          renderPage: vi.fn(
            async () => new Response(null, { status, headers: { "content-type": contentType } }),
          ),
        }),
      );

    const notModified = await run(304, "text/html; charset=utf-8", false);
    expect(notModified.type).toBe("response");
    if (notModified.type !== "response") return;
    expect(notModified.response.status).toBe(304);
    expect(notModified.response.headers.get("content-type")).toBeNull();

    const noContent = await run(204, "application/json", true);
    expect(noContent.type).toBe("response");
    if (noContent.type !== "response") return;
    expect(noContent.response.status).toBe(204);
    expect(noContent.response.headers.get("content-type")).toBe("application/json");

    // The route matcher is optional; the data render is judged from its response.
    const unmatchedNoContent = await run(204, "application/json", true, "/ssr-page", false);
    expect(unmatchedNoContent.type).toBe("response");
    if (unmatchedNoContent.type !== "response") return;
    expect(unmatchedNoContent.response.status).toBe(204);
    expect(unmatchedNoContent.response.headers.get("content-type")).toBe("application/json");

    const errorPageNotModified = await run(304, "text/html; charset=utf-8", true, "/500");
    expect(errorPageNotModified.type).toBe("response");
    if (errorPageNotModified.type !== "response") return;
    expect(errorPageNotModified.response.status).toBe(304);
    expect(errorPageNotModified.response.headers.get("content-type")).toBeNull();
  });

  // Next.js's base-server.ts sets the matched path while the status is still
  // 200, before it gives a direct `/404` or `/500` request its status, so
  // their data requests get it, staged and after render.
  it.each([
    ["/404", "/404"],
    ["/500", "/500"],
  ])("stages the matched path for a %s data request as %s", async (pattern, expected) => {
    const renderPage = vi.fn(
      async (_request: Request, _url: string, _options: unknown, staged?: Headers) =>
        new Response(staged?.get("x-nextjs-matched-path") ?? "", {
          status: pattern === "/404" ? 404 : 500,
        }),
    );
    const result = await runPagesRequest(
      makeRequest(pattern),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        matchPageRoute: vi.fn().mockReturnValue({ route: { isDynamic: false, pattern } }),
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(await result.response.text()).toBe(expected);
    expect(result.response.headers.get("x-nextjs-matched-path")).toBe(expected);
  });

  it("does not add matched-path metadata when middleware overrides the response status", async () => {
    const result = await runPagesRequest(
      makeRequest("/ssr-page"),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        runMiddleware: makeMiddleware({
          rewriteUrl: "/ssr-page-2",
          status: 418,
        }),
        matchPageRoute: vi
          .fn()
          .mockReturnValue({ route: { isDynamic: false, pattern: "/ssr-page-2" } }),
        renderPage: makeRenderPage(),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(418);
    expect(result.response.headers.get("x-nextjs-matched-path")).toBeNull();
  });

  it("middleware redirect short-circuits with 307", async () => {
    const req = makeRequest("/foo");
    const result = await runPagesRequest(
      req,
      baseDeps({
        runMiddleware: makeMiddleware({
          continue: false,
          redirectUrl: "http://localhost/bar",
          redirectStatus: 307,
        }),
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(307);
    expect(result.response.headers.get("Location")).toBe("http://localhost/bar");
  });

  it("middleware redirect uses default 307 when no redirectStatus given", async () => {
    const req = makeRequest("/foo");
    const result = await runPagesRequest(
      req,
      baseDeps({
        runMiddleware: makeMiddleware({ continue: false, redirectUrl: "http://localhost/bar" }),
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(307);
  });

  it("preserves unconsumed request-header values on middleware redirects", async () => {
    const result = await runPagesRequest(
      makeRequest("/foo"),
      baseDeps({
        runMiddleware: makeMiddleware({
          continue: false,
          redirectUrl: "http://localhost/bar",
          redirectStatus: 307,
          responseHeaders: new Headers({
            "x-middleware-request-x-added": "forged-by-middleware",
          }),
        }),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("x-middleware-request-x-added")).toBe(
      "forged-by-middleware",
    );
  });

  // Next.js stages matching headers() rules before middleware and retains them
  // on terminal middleware responses.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-utils/resolve-routes.ts
  it("preserves matching config headers on terminal middleware redirects", async () => {
    const result = await runPagesRequest(
      makeRequest("/foo"),
      baseDeps({
        configHeaders: [{ source: "/foo", headers: [{ key: "x-config", value: "config" }] }],
        runMiddleware: makeMiddleware({
          continue: false,
          redirectUrl: "http://localhost/bar",
          responseHeaders: new Headers({ "x-middleware": "middleware" }),
        }),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("x-config")).toBe("config");
    expect(result.response.headers.get("x-middleware")).toBe("middleware");
  });

  it("preserves matching config headers on terminal middleware bodies", async () => {
    const result = await runPagesRequest(
      makeRequest("/foo"),
      baseDeps({
        configHeaders: [{ source: "/foo", headers: [{ key: "x-config", value: "config" }] }],
        runMiddleware: makeMiddleware({
          continue: false,
          response: new Response("blocked", { headers: { "x-config": "middleware" } }),
        }),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(await result.response.text()).toBe("blocked");
    expect(result.response.headers.get("x-config")).toBe("middleware");
  });

  // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-general/test/index.test.ts
  it("does not classify a normal request as data from x-nextjs-data alone", async () => {
    const runMiddleware = vi.fn(async () => ({
      continue: false,
      redirectUrl: "http://localhost/somewhere",
      redirectStatus: 307,
    }));

    const result = await runPagesRequest(
      makeRequest("/redirect-to-somewhere", { "x-nextjs-data": "1" }),
      baseDeps({ runMiddleware }),
    );

    expect(runMiddleware).toHaveBeenCalledWith(expect.any(Request), null, {
      isDataRequest: false,
      isStaleDataRequest: false,
    });
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(307);
    expect(result.response.headers.get("Location")).toBe("http://localhost/somewhere");
    expect(result.response.headers.get("x-nextjs-redirect")).toBeNull();
  });

  // 5. Middleware rewrite: resolvedUrl changes, pipeline continues
  it("middleware rewrite changes resolved URL, pipeline continues to render", async () => {
    const renderPage = makeRenderPage(200, "rewrite target");
    const req = makeRequest("/foo");
    const result = await runPagesRequest(
      req,
      baseDeps({
        runMiddleware: makeMiddleware({ continue: true, rewriteUrl: "/bar" }),
        renderPage,
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    // renderPage should have been called with the rewritten URL
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/bar",
      undefined,
      expect.any(Headers),
    );
  });

  it.each([
    { i18nConfig: null, requestPath: "/ssr-page", rewritePath: "/ssr-page-2" },
    {
      i18nConfig: { locales: ["en", "fr"], defaultLocale: "en" },
      requestPath: "/en/ssr-page",
      rewritePath: "/en/ssr-page-2",
    },
  ])(
    "exposes the middleware rewrite target on real Pages data responses ($requestPath)",
    async ({ i18nConfig, requestPath, rewritePath }) => {
      const result = await runPagesRequest(
        makeRequest(requestPath),
        baseDeps({
          isDataReq: true,
          isDataRequest: true,
          i18nConfig,
          runMiddleware: makeMiddleware({
            continue: true,
            rewriteUrl: rewritePath,
          }),
          renderPage: makeRenderPage(200, '{"pageProps":{"message":"Bye Cruel World"}}'),
        }),
      );

      expect(result.type).toBe("response");
      if (result.type !== "response") return;
      expect(result.response.headers.get("x-nextjs-rewrite")).toBe(rewritePath);
      expect(result.response.headers.get("x-middleware-rewrite")).toBeNull();
    },
  );

  it("does not expose the middleware rewrite target on HTML responses", async () => {
    const result = await runPagesRequest(
      makeRequest("/to-blog/post"),
      baseDeps({
        runMiddleware: makeMiddleware({
          continue: true,
          rewriteUrl: "/fallback-true-blog/post",
        }),
        renderPage: makeRenderPage(200),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("x-nextjs-rewrite")).toBeNull();
  });

  it("exposes the final config rewrite URL with appended source params", async () => {
    const result = await runPagesRequest(
      makeRequest("/config-rewrite-to-dynamic-static/post-2"),
      baseDeps({
        isDataRequest: true,
        configRewrites: {
          beforeFiles: [
            {
              source: "/config-rewrite-to-dynamic-static/:rewriteSlug",
              destination: "/ssg",
            },
          ],
          afterFiles: [],
          fallback: [],
        },
        renderPage: makeRenderPage(200),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("x-nextjs-rewrite")).toBe("/ssg?rewriteSlug=post-2");
  });

  // 6. Middleware response short-circuit → {type:"response"} with middleware response
  it("middleware response short-circuit returns the middleware response", async () => {
    const middlewareResponse = new Response("blocked", { status: 403 });
    const req = makeRequest("/foo");
    const result = await runPagesRequest(
      req,
      baseDeps({
        runMiddleware: makeMiddleware({ continue: false, response: middlewareResponse }),
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response).toBe(middlewareResponse);
    expect(result.response.status).toBe(403);
    // Passthrough response: no content-type default → Node sends it verbatim.
    expect(result.defaultContentType).toBeUndefined();
  });

  // 18. middlewareStatus reconciliation: result.status takes priority over result.rewriteStatus
  it("middlewareStatus: result.status takes priority over result.rewriteStatus", async () => {
    const renderPage = makeRenderPage(200);
    const req = makeRequest("/foo");
    const result = await runPagesRequest(
      req,
      baseDeps({
        runMiddleware: makeMiddleware({ continue: true, status: 404, rewriteStatus: 403 }),
        renderPage,
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    // middlewareStatus=404 from result.status should override rewriteStatus=403
    expect(result.response.status).toBe(404);
  });

  // 20. Multi-value Set-Cookie accumulation from middleware response headers
  it("accumulates multiple Set-Cookie headers from middleware", async () => {
    const renderPage = makeRenderPage(200);
    const req = makeRequest("/foo");
    const responseHeaders = new Headers();
    responseHeaders.append("set-cookie", "a=1");
    responseHeaders.append("set-cookie", "b=2");

    const result = await runPagesRequest(
      req,
      baseDeps({
        runMiddleware: vi.fn(async () => ({
          continue: true,
          responseHeaders: [...responseHeaders.entries()],
        })),
        renderPage,
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    const cookies = result.response.headers.getSetCookie?.() ?? [];
    expect(cookies).toContain("a=1");
    expect(cookies).toContain("b=2");
  });
});

// 7. Config headers staged
describe("config headers", () => {
  it("stages config headers into middleware headers", async () => {
    const renderPage = makeRenderPage(200);
    const req = makeRequest("/foo");
    const result = await runPagesRequest(
      req,
      baseDeps({
        configHeaders: [{ source: "/foo", headers: [{ key: "X-Custom", value: "test" }] }],
        renderPage,
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("X-Custom")).toBe("test");
  });

  it("does not match percent-encoded static aliases", async () => {
    const result = await runPagesRequest(
      makeRequest("/%61bout"),
      baseDeps({
        configHeaders: [{ source: "/about", headers: [{ key: "X-Custom", value: "test" }] }],
        renderPage: makeRenderPage(),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("X-Custom")).toBeNull();
  });
});

// 8. External proxy after middleware rewrite
describe("external proxy", () => {
  it("proxies to external URL when middleware rewrites to external", async () => {
    const req = makeRequest("/proxy-me");
    // Use fetchMock or just observe isExternalUrl → proxyExternalRequest
    // Since proxyExternalRequest will actually fetch, we mock globalThis.fetch
    const mockFetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("external response", { status: 200 }));

    const result = await runPagesRequest(
      req,
      baseDeps({
        runMiddleware: makeMiddleware({
          continue: true,
          rewriteUrl: "https://example.com/proxied",
        }),
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    mockFetch.mockRestore();
  });

  // Every adapter (Node, dev, Workers) proxies through this pipeline. Next.js
  // proxies a next.config external rewrite without the headers it staged, and
  // sets the upstream's headers over a middleware rewrite's, keeping
  // middleware's cookies ahead of the upstream's.
  it.each([
    {
      rewrite: "config",
      middlewareCookie: true,
      cookies: ["middleware-cookie=1", "upstream-cookie=1"],
      configHeader: null,
      middlewareHeader: null,
    },
    {
      rewrite: "middleware",
      middlewareCookie: true,
      cookies: ["middleware-cookie=1", "upstream-cookie=1"],
      configHeader: "1",
      middlewareHeader: "1",
    },
    {
      rewrite: "middleware",
      middlewareCookie: false,
      cookies: ["upstream-cookie=1"],
      configHeader: "1",
      middlewareHeader: "1",
    },
  ])(
    "applies staged headers to a $rewrite external rewrite like Next.js (middleware cookie: $middlewareCookie)",
    async ({ rewrite, middlewareCookie, ...expected }) => {
      const upstreamHeaders = new Headers({
        "cache-control": "public, max-age=60",
        "set-cookie": "upstream-cookie=1",
      });
      const result = await runPagesRequest(
        makeRequest("/proxy-me"),
        baseDeps({
          configHeaders: [
            {
              source: "/proxy-me",
              headers: [
                { key: "Set-Cookie", value: "config-cookie=1" },
                { key: "x-config-header", value: "1" },
              ],
            },
          ],
          configRewrites: {
            beforeFiles:
              rewrite === "config"
                ? [{ source: "/proxy-me", destination: "https://upstream.example/" }]
                : [],
            afterFiles: [],
            fallback: [],
          },
          proxyExternal: async () => new Response("upstream", { headers: upstreamHeaders }),
          runMiddleware: makeMiddleware({
            continue: true,
            responseHeaders: new Headers([
              ["cache-control", "private, max-age=7"],
              ["x-mw-response-header", "1"],
              ...(middlewareCookie
                ? [["set-cookie", "middleware-cookie=1"] as [string, string]]
                : []),
            ]),
            ...(rewrite === "middleware" ? { rewriteUrl: "https://upstream.example/" } : {}),
          }),
        }),
      );

      expect(result.type).toBe("response");
      if (result.type !== "response") return;
      expect({
        cacheControl: result.response.headers.get("cache-control"),
        cookies: result.response.headers.getSetCookie(),
        configHeader: result.response.headers.get("x-config-header"),
        middlewareHeader: result.response.headers.get("x-mw-response-header"),
      }).toEqual({ cacheControl: "public, max-age=60", ...expected });
    },
  );

  // The build's Pages prerender takes x-vinext-prerender-rewritten: "0" as the
  // page's own render for this exact URL and writes it as a static page, so a
  // proxied upstream can't set it or vinext's other internal response markers,
  // as next.config headers and middleware can't.
  it.each(["beforeFiles", "afterFiles", "fallback", "middleware"] as const)(
    "drops vinext's internal response markers from a %s external rewrite's upstream during prerender",
    async (rewrite) => {
      vi.stubEnv("VINEXT_PRERENDER", "1");
      try {
        const destination = "https://upstream.example/";
        const configRewrite = [{ source: "/proxy-me", destination }];
        const result = await runPagesRequest(
          makeRequest("/proxy-me"),
          baseDeps({
            configRewrites: {
              beforeFiles: rewrite === "beforeFiles" ? configRewrite : [],
              afterFiles: rewrite === "afterFiles" ? configRewrite : [],
              fallback: rewrite === "fallback" ? configRewrite : [],
            },
            matchPageRoute: () => null,
            renderPage: makeRenderPage(404, "not found"),
            proxyExternal: async () =>
              new Response("upstream html", {
                headers: {
                  "content-type": "text/html",
                  "x-upstream-header": "1",
                  [VINEXT_PRERENDER_RENDER_ERROR_HEADER]: "pages-data-methods",
                  [VINEXT_PRERENDER_REWRITTEN_HEADER]: "0",
                  [VINEXT_PRERENDER_RESUMED_ROUTE_HEADER]: "/proxy-me",
                  [VINEXT_SPECIAL_ERROR_STATUS_HEADER]: "404",
                  [VINEXT_ROUTE_MISS_HEADER]: "1",
                  [VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER]: "1",
                },
              }),
            ...(rewrite === "middleware"
              ? { runMiddleware: makeMiddleware({ rewriteUrl: destination }) }
              : {}),
          }),
        );

        expect(result.type).toBe("response");
        if (result.type !== "response") return;
        expect(await result.response.text()).toBe("upstream html");
        expect(result.response.headers.get("x-upstream-header")).toBe("1");
        expect(
          [
            VINEXT_PRERENDER_RENDER_ERROR_HEADER,
            VINEXT_PRERENDER_REWRITTEN_HEADER,
            VINEXT_PRERENDER_RESUMED_ROUTE_HEADER,
            VINEXT_SPECIAL_ERROR_STATUS_HEADER,
            VINEXT_ROUTE_MISS_HEADER,
            VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER,
          ].filter((name) => result.response.headers.has(name)),
        ).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("drops vinext's internal response markers middleware stages on its external rewrite during prerender", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      const result = await runPagesRequest(
        makeRequest("/proxy-me"),
        baseDeps({
          proxyExternal: async () => new Response("upstream html"),
          runMiddleware: makeMiddleware({
            rewriteUrl: "https://upstream.example/",
            responseHeaders: new Headers({
              "x-mw-response-header": "1",
              [VINEXT_PRERENDER_RENDER_ERROR_HEADER]: "pages-data-methods",
              [VINEXT_PRERENDER_REWRITTEN_HEADER]: "0",
              [VINEXT_PRERENDER_RESUMED_ROUTE_HEADER]: "/proxy-me",
              [VINEXT_SPECIAL_ERROR_STATUS_HEADER]: "404",
              [VINEXT_ROUTE_MISS_HEADER]: "1",
              [VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER]: "1",
            }),
          }),
        }),
      );

      expect(result.type).toBe("response");
      if (result.type !== "response") return;
      expect(await result.response.text()).toBe("upstream html");
      expect(result.response.headers.get("x-mw-response-header")).toBe("1");
      expect(
        [
          VINEXT_PRERENDER_RENDER_ERROR_HEADER,
          VINEXT_PRERENDER_REWRITTEN_HEADER,
          VINEXT_PRERENDER_RESUMED_ROUTE_HEADER,
          VINEXT_SPECIAL_ERROR_STATUS_HEADER,
          VINEXT_ROUTE_MISS_HEADER,
          VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER,
        ].filter((name) => result.response.headers.has(name)),
      ).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("drops vinext's internal response markers a config header stages on a middleware external rewrite during prerender", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      const result = await runPagesRequest(
        makeRequest("/proxy-me"),
        baseDeps({
          configHeaders: [
            {
              source: "/proxy-me",
              headers: [
                { key: "x-config-header", value: "1" },
                { key: VINEXT_PRERENDER_RENDER_ERROR_HEADER, value: "pages-data-methods" },
                { key: VINEXT_PRERENDER_REWRITTEN_HEADER, value: "0" },
                { key: VINEXT_PRERENDER_RESUMED_ROUTE_HEADER, value: "/proxy-me" },
                { key: VINEXT_SPECIAL_ERROR_STATUS_HEADER, value: "404" },
                { key: VINEXT_ROUTE_MISS_HEADER, value: "1" },
                { key: VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER, value: "1" },
              ],
            },
          ],
          proxyExternal: async () => new Response("upstream html"),
          runMiddleware: makeMiddleware({ rewriteUrl: "https://upstream.example/" }),
        }),
      );

      expect(result.type).toBe("response");
      if (result.type !== "response") return;
      expect(await result.response.text()).toBe("upstream html");
      expect(result.response.headers.get("x-config-header")).toBe("1");
      expect(
        [
          VINEXT_PRERENDER_RENDER_ERROR_HEADER,
          VINEXT_PRERENDER_REWRITTEN_HEADER,
          VINEXT_PRERENDER_RESUMED_ROUTE_HEADER,
          VINEXT_SPECIAL_ERROR_STATUS_HEADER,
          VINEXT_ROUTE_MISS_HEADER,
          VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER,
        ].filter((name) => result.response.headers.has(name)),
      ).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// 9. beforeFiles rewrite with external URL → {type:"response"} from proxy
describe("beforeFiles rewrites", () => {
  it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "fails probing closed when an unkeyed %s rewrite condition misses",
    async (phase) => {
      const rewrite = {
        source: "/conditional",
        destination: "/private",
        has: [{ type: "header" as const, key: "x-variant", value: "private" }],
      };
      const reason = await cacheabilityReasonFor(makeRequest("/conditional"), {
        configRewrites: {
          beforeFiles: phase === "beforeFiles" ? [rewrite] : [],
          afterFiles: phase === "afterFiles" ? [rewrite] : [],
          fallback: phase === "fallback" ? [rewrite] : [],
        },
        ...(phase === "afterFiles"
          ? { matchPageRoute: vi.fn().mockReturnValue({ route: { isDynamic: true } }) }
          : phase === "fallback"
            ? {
                matchPageRoute: vi.fn().mockReturnValue(null),
                renderPage: makeRenderPage(404, "not found"),
              }
            : {}),
      });

      expect(reason).toBe("next.config rewrite depends on request headers, cookies, or hostnames");
    },
  );

  it("marks build-time renders whose URL a rewrite changed", async () => {
    const deps = baseDeps({
      configRewrites: {
        beforeFiles: [
          { source: "/account", destination: "/login", missing: [{ type: "cookie", key: "s" }] },
        ],
        afterFiles: [],
        fallback: [],
      },
      renderPage: makeRenderPage(),
    });
    const markerFor = async (pathname: string) => {
      const result = await runPagesRequest(makeRequest(pathname), deps);
      if (result.type !== "response") throw new Error("Expected a response");
      return result.response.headers.get("x-vinext-prerender-rewritten");
    };

    expect(await markerFor("/account")).toBeNull();
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      expect(await markerFor("/account")).toBe("1");
      expect(await markerFor("/about")).toBe("0");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not match decoded literal aliases from the normalized route pathname", async () => {
    const renderPage = makeRenderPage();
    const result = await runPagesRequest(
      makeRequest("/alias"),
      baseDeps({
        configMatchPathname: "/%61lias",
        configRewrites: {
          beforeFiles: [{ source: "/alias", destination: "/about" }],
          afterFiles: [],
          fallback: [],
        },
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/alias",
      undefined,
      expect.any(Headers),
    );
  });

  it("beforeFiles external rewrite proxies the request", async () => {
    const req = makeRequest("/proxy-me");
    const mockFetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("from proxy", { status: 200 }));

    const result = await runPagesRequest(
      req,
      baseDeps({
        configRewrites: {
          beforeFiles: [{ source: "/proxy-me", destination: "https://example.com/proxied" }],
          afterFiles: [],
          fallback: [],
        },
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    mockFetch.mockRestore();
  });

  it("proxies basePath:false afterFiles external rewrites before rejecting outside basePath", async () => {
    // Ported from Next.js: test/e2e/basepath/redirect-and-rewrite.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/basepath/redirect-and-rewrite.test.ts
    const req = makeRequest("/rewrite-no-basePath");
    const proxyExternal = vi.fn(async () => new Response("from external rewrite", { status: 200 }));

    const result = await runPagesRequest(
      req,
      baseDeps({
        basePath: "/docs",
        hadBasePath: false,
        configRewrites: {
          beforeFiles: [],
          afterFiles: [
            {
              source: "/rewrite-no-basepath",
              destination: "https://example.vercel.sh",
              basePath: false,
            },
          ],
          fallback: [],
        },
        proxyExternal,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    expect(await result.response.text()).toBe("from external rewrite");
    expect(proxyExternal).toHaveBeenCalledWith(expect.any(Request), "https://example.vercel.sh");
  });

  it("applies default afterFiles rewrites for requests inside basePath", async () => {
    // Ported from Next.js: test/e2e/basepath/redirect-and-rewrite.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/basepath/redirect-and-rewrite.test.ts
    const renderPage = makeRenderPage(200, "getServerSideProps");
    const matchPageRoute = vi.fn((pathname: string) =>
      pathname === "/rewrite-1"
        ? { route: { isDynamic: true, pattern: "/:slug" } }
        : pathname === "/gssp"
          ? { route: { isDynamic: false, pattern: "/gssp" } }
          : null,
    );

    const result = await runPagesRequest(
      makeRequest("/rewrite-1"),
      baseDeps({
        basePath: "/docs",
        hadBasePath: true,
        configRewrites: {
          beforeFiles: [],
          afterFiles: [{ source: "/rewrite-1", destination: "/gssp" }],
          fallback: [],
        },
        matchPageRoute,
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/gssp",
      undefined,
      expect.any(Headers),
    );
    expect(matchPageRoute).toHaveBeenCalledWith("/gssp", expect.any(Request));
  });

  it("does not apply basePath:false afterFiles rewrites for requests inside basePath", async () => {
    // Ported from Next.js: test/e2e/basepath/redirect-and-rewrite.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/basepath/redirect-and-rewrite.test.ts
    const renderPage = makeRenderPage(200, "slug");
    const matchPageRoute = vi.fn((pathname: string) =>
      pathname === "/rewrite-no-basePath"
        ? { route: { isDynamic: true, pattern: "/:slug" } }
        : null,
    );
    const proxyExternal = vi.fn(async () => new Response("from external rewrite", { status: 200 }));

    const result = await runPagesRequest(
      makeRequest("/rewrite-no-basePath"),
      baseDeps({
        basePath: "/docs",
        hadBasePath: true,
        configRewrites: {
          beforeFiles: [],
          afterFiles: [
            {
              source: "/rewrite-no-basepath",
              destination: "https://example.vercel.sh",
              basePath: false,
            },
          ],
          fallback: [],
        },
        matchPageRoute,
        proxyExternal,
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/rewrite-no-basePath",
      { reportNoFallback: true },
      expect.any(Headers),
    );
    expect(proxyExternal).not.toHaveBeenCalled();
  });

  it("beforeFiles rewrite changes resolved URL", async () => {
    const renderPage = makeRenderPage(200);
    const req = makeRequest("/from");

    const result = await runPagesRequest(
      req,
      baseDeps({
        configRewrites: {
          beforeFiles: [{ source: "/from", destination: "/to" }],
          afterFiles: [],
          fallback: [],
        },
        renderPage,
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/to",
      undefined,
      expect.any(Headers),
    );
  });

  it("applies chained beforeFiles rewrites with accumulated query conditions", async () => {
    const renderPage = makeRenderPage(200);
    const result = await runPagesRequest(
      makeRequest("/from?keep=1"),
      baseDeps({
        configRewrites: {
          beforeFiles: [
            { source: "/from", destination: "/middle?stage=1" },
            {
              source: "/middle",
              destination: "/to",
              has: [{ type: "query", key: "stage", value: "1" }],
            },
          ],
          afterFiles: [],
          fallback: [],
        },
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/to?keep=1&stage=1",
      undefined,
      expect.any(Headers),
    );
  });

  it("applies every matching beforeFiles rewrite in sequence", async () => {
    const renderPage = makeRenderPage(200);
    const result = await runPagesRequest(
      makeRequest("/start"),
      baseDeps({
        isDataRequest: true,
        configRewrites: {
          beforeFiles: [
            { source: "/start", destination: "/middle?first=1" },
            { source: "/middle", destination: "/destination?second=2" },
          ],
          afterFiles: [],
          fallback: [],
        },
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/destination?first=1&second=2",
      undefined,
      expect.any(Headers),
    );
    expect(result.response.headers.get("x-nextjs-rewrite")).toBe("/destination?first=1&second=2");
  });

  it("excludes beforeFiles fragments from Pages route matching", async () => {
    const matchPageRoute = vi.fn((pathname: string) =>
      pathname === "/to" ? { route: { isDynamic: false } } : null,
    );
    await runPagesRequest(
      makeRequest("/from"),
      baseDeps({
        configRewrites: {
          beforeFiles: [{ source: "/from", destination: "/to#section" }],
          afterFiles: [],
          fallback: [],
        },
        matchPageRoute,
        renderPage: makeRenderPage(200),
      }),
    );

    expect(matchPageRoute).toHaveBeenCalledWith("/to", expect.any(Request));
    expect(matchPageRoute).not.toHaveBeenCalledWith("/to#section", expect.any(Request));
  });
});

// 10. Out-of-basePath reject when basePath: "/base" and hadBasePath: false and no configRewrite fired
describe("out-of-basePath rejection", () => {
  it("rejects requests outside basePath with 404 when no rewrite fires", async () => {
    const req = makeRequest("/outside/page");
    const result = await runPagesRequest(
      req,
      baseDeps({
        basePath: "/base",
        hadBasePath: false,
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(404);
  });

  // Next.js rejects this config when it loads it. At runtime, the destination
  // is outside the basePath, so like Next.js' resolve-routes it resolves nothing.
  it("rejects requests a basePath: false rewrite keeps outside basePath", async () => {
    const renderPage = makeRenderPage(200);
    const req = makeRequest("/outside");
    const result = await runPagesRequest(
      req,
      baseDeps({
        basePath: "/base",
        hadBasePath: false,
        configRewrites: {
          beforeFiles: [{ source: "/outside", destination: "/inside", basePath: false }],
          afterFiles: [],
          fallback: [],
        },
        renderPage,
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(404);
    expect(renderPage).not.toHaveBeenCalled();
  });

  // The middleware rewrite destination's basePath decides, not the request's.
  it.each([
    { hadBasePath: false, rewriteHadBasePath: true, expectedStatus: 200 },
    { hadBasePath: true, rewriteHadBasePath: false, expectedStatus: 404 },
  ])(
    "returns $expectedStatus when middleware rewrites a request (hadBasePath: $hadBasePath) to a destination with rewriteHadBasePath: $rewriteHadBasePath",
    async ({ hadBasePath, rewriteHadBasePath, expectedStatus }) => {
      const renderPage = makeRenderPage(200);
      const matchApiRoute = vi.fn(async () => null);
      const result = await runPagesRequest(
        makeRequest("/source"),
        baseDeps({
          basePath: "/base",
          hadBasePath,
          hasMiddleware: true,
          matchApiRoute,
          runMiddleware: makeMiddleware({ rewriteUrl: "/inside", rewriteHadBasePath }),
          renderPage,
        }),
      );
      expect(result.type).toBe("response");
      if (result.type !== "response") return;
      expect(result.response.status).toBe(expectedStatus);
      expect(renderPage).toHaveBeenCalledTimes(expectedStatus === 200 ? 1 : 0);
    },
  );
});

// 11. API route with renderPage absent → {type:"api"} intent
describe("API routes", () => {
  it("emits api intent when handleApi absent", async () => {
    const req = makeRequest("/api/users");
    const result = await runPagesRequest(req, baseDeps());
    expect(result.type).toBe("api");
    if (result.type !== "api") return;
    expect(result.apiUrl).toBe("/api/users");
    expect(result.configRewriteFired).toBe(false);
  });

  it("distinguishes locale-normalized API lookup from a config rewrite", async () => {
    const result = await runPagesRequest(
      makeRequest("/fr/api/users"),
      baseDeps({
        i18nConfig: {
          defaultLocale: "en",
          locales: ["en", "fr"],
        },
      }),
    );

    expect(result.type).toBe("api");
    if (result.type !== "api") return;
    expect(result.apiUrl).toBe("/api/users");
    expect(result.configRewriteFired).toBe(false);
  });

  it("marks API intents reached through config rewrites", async () => {
    const result = await runPagesRequest(
      makeRequest("/legacy/users"),
      baseDeps({
        configRewrites: {
          beforeFiles: [{ source: "/legacy/:path*", destination: "/api/:path*" }],
          afterFiles: [],
          fallback: [],
        },
      }),
    );

    expect(result.type).toBe("api");
    if (result.type !== "api") return;
    expect(result.apiUrl).toBe("/api/users");
    expect(result.configRewriteFired).toBe(true);
  });

  // The middleware rewrite destination's basePath decides, not the request's.
  it.each([
    { hadBasePath: false, rewriteHadBasePath: true, reachesApi: true },
    { hadBasePath: true, rewriteHadBasePath: false, reachesApi: false },
  ])(
    "reaches API routes when middleware rewrites (hadBasePath: $hadBasePath, rewriteHadBasePath: $rewriteHadBasePath): $reachesApi",
    async ({ hadBasePath, rewriteHadBasePath, reachesApi }) => {
      const result = await runPagesRequest(
        makeRequest("/source"),
        baseDeps({
          basePath: "/base",
          hadBasePath,
          hasMiddleware: true,
          runMiddleware: makeMiddleware({ rewriteUrl: "/api/users", rewriteHadBasePath }),
        }),
      );

      if (reachesApi) {
        expect(result.type).toBe("api");
        if (result.type !== "api") return;
        expect(result.apiUrl).toBe("/api/users");
      } else {
        expect(result.type).toBe("response");
        if (result.type !== "response") return;
        expect(result.response.status).toBe(404);
      }
    },
  );

  // 12. API route with handleApi present → {type:"response"}
  it("returns response when handleApi present", async () => {
    const req = makeRequest("/api/users");
    const handleApi = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    const result = await runPagesRequest(req, baseDeps({ handleApi }));
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    expect(handleApi).toHaveBeenCalledWith(
      expect.any(Request),
      "/api/users",
      null,
      expect.any(Headers),
    );
    // API responses default a missing content-type to octet-stream, not text/html.
    expect(result.defaultContentType).toBe("application/octet-stream");
  });

  it("re-adds the basePath to an API URL whose first segment equals it", async () => {
    // basePath "/api" and pages/api/users: `/api/api/users` was stripped once.
    const handleApi = vi.fn(async (request: Request) => Response.json({ url: request.url }));
    const result = await runPagesRequest(
      makeRequest("/api/users"),
      baseDeps({ basePath: "/api", hadBasePath: true, handleApi }),
    );
    expect(result.type).toBe("response");
    expect(handleApi.mock.calls[0][0].url).toBe("http://localhost/api/api/users");
  });

  it("passes staged middleware and config response headers to API dispatch", async () => {
    const handleApi = vi.fn(
      async (_request: Request, _apiUrl: string, _ctx: unknown, stagedHeaders: Headers) => {
        expect(stagedHeaders.get("cache-control")).toBe("private, no-store");
        expect(stagedHeaders.get("x-visitor-id")).toBe("visitor-a");
        return new Response("api", { headers: { "x-inner": "kept" } });
      },
    );

    const result = await runPagesRequest(
      makeRequest("/api/users"),
      baseDeps({
        configHeaders: [
          {
            source: "/api/users",
            headers: [{ key: "Cache-Control", value: "private, no-store" }],
          },
        ],
        handleApi,
        hasMiddleware: true,
        runMiddleware: makeMiddleware({
          responseHeaders: [["x-visitor-id", "visitor-a"]],
        }),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.headers.get("cache-control")).toBe("private, no-store");
    expect(result.response.headers.get("x-visitor-id")).toBe("visitor-a");
    expect(result.response.headers.get("x-inner")).toBe("kept");
  });

  it("continues to fallback rewrites when an API path has no route match", async () => {
    const matchApiRoute = vi.fn().mockReturnValue(null);
    const proxyExternal = vi.fn(async () => new Response("upstream"));
    const result = await runPagesRequest(
      makeRequest("/api/session?client=vinext", { "x-use-fallback": "yes" }),
      baseDeps({
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [
            {
              source: "/api/:path*",
              has: [{ type: "header", key: "x-use-fallback", value: "yes" }],
              destination: "https://upstream.example/auth/:path*?from=config",
            },
          ],
        },
        matchApiRoute,
        proxyExternal,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    await expect(result.response.text()).resolves.toBe("upstream");
    expect(matchApiRoute).toHaveBeenCalledWith("/api/session?client=vinext", expect.any(Request));
    expect(proxyExternal).toHaveBeenCalledWith(
      expect.any(Request),
      "https://upstream.example/auth/session?from=config",
    );
  });

  it("does not apply fallback rewrites when an API route matches", async () => {
    const matchApiRoute = vi.fn().mockReturnValue({
      route: { isDynamic: false, pattern: "/api/session" },
    });
    const handleApi = vi.fn(async () => new Response("local api"));
    const proxyExternal = vi.fn(async () => new Response("upstream"));
    const result = await runPagesRequest(
      makeRequest("/api/session"),
      baseDeps({
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [
            {
              source: "/api/:path*",
              destination: "https://upstream.example/:path*",
            },
          ],
        },
        handleApi,
        matchApiRoute,
        proxyExternal,
      }),
    );

    expect(result.type).toBe("response");
    expect(handleApi).toHaveBeenCalledOnce();
    expect(proxyExternal).not.toHaveBeenCalled();
  });

  it("tags page renders with a text/html content-type default", async () => {
    const req = makeRequest("/page");
    const result = await runPagesRequest(req, baseDeps({ renderPage: makeRenderPage(200) }));
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.defaultContentType).toBe("text/html; charset=utf-8");
  });

  it("matches /api exactly", async () => {
    const req = makeRequest("/api");
    const result = await runPagesRequest(req, baseDeps());
    expect(result.type).toBe("api");
  });
});

// Filesystem/static route serving supplied by each runtime adapter.
describe("serveFilesystemRoute", () => {
  it("returns {type:'handled'} when serveFilesystemRoute serves the request", async () => {
    const renderPage = makeRenderPage(200);
    const serveFilesystemRoute = vi.fn(async () => true);
    const req = makeRequest("/favicon.ico");
    const result = await runPagesRequest(req, baseDeps({ serveFilesystemRoute, renderPage }));
    expect(result.type).toBe("handled");
    // The static file short-circuits — the renderer is never invoked.
    expect(renderPage).not.toHaveBeenCalled();
  });

  it("strips stale middleware body headers from static 405 responses", async () => {
    const serveFilesystemRoute = vi.fn(
      async () =>
        new Response("Method Not Allowed", {
          status: 405,
          headers: { Allow: "GET, HEAD" },
        }),
    );
    const middleware = makeMiddleware({
      status: 404,
      responseHeaders: [
        ["content-encoding", "gzip"],
        ["content-length", "999"],
        ["content-type", "application/wrong"],
        ["transfer-encoding", "chunked"],
        ["x-from-middleware", "1"],
      ],
    });

    const result = await runPagesRequest(
      new Request("https://example.com/file.txt", { method: "POST" }),
      baseDeps({ serveFilesystemRoute, runMiddleware: middleware }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(405);
    expect(result.response.headers.get("allow")).toBe("GET, HEAD");
    expect(result.response.headers.get("content-encoding")).toBeNull();
    expect(result.response.headers.get("content-length")).toBeNull();
    expect(result.response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(result.response.headers.get("transfer-encoding")).toBeNull();
    expect(result.response.headers.get("x-from-middleware")).toBe("1");
  });

  it.each([
    { status: 206, headers: [["content-range", "bytes 0-2/10"]] as [string, string][] },
    { status: 304, headers: [] as [string, string][] },
  ])("keeps a $status public-file status over a middleware status", async ({ status, headers }) => {
    const serveFilesystemRoute = vi.fn(
      async () => new Response(status === 304 ? null : "abc", { status, headers }),
    );
    const result = await runPagesRequest(
      new Request("https://example.com/file.txt"),
      baseDeps({
        serveFilesystemRoute,
        runMiddleware: makeMiddleware({
          status: 403,
          responseHeaders: [["x-from-middleware", "1"]],
        }),
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(status);
    expect(result.response.headers.get("x-from-middleware")).toBe("1");
  });

  it("applies a middleware status to a full public-file response", async () => {
    const result = await runPagesRequest(
      new Request("https://example.com/file.txt"),
      baseDeps({
        serveFilesystemRoute: vi.fn(async () => new Response("file")),
        runMiddleware: makeMiddleware({ status: 403 }),
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(403);
  });

  // Next.js's static file server sets a Cache-Control only when none is
  // present, while its image optimizer sets its own after middleware's.
  // An empty value leaves the file's default in place.
  for (const [pathname, middlewareValue, served, expected] of [
    ["/file.txt", "private, no-store", "public, max-age=0, must-revalidate", "private, no-store"],
    ["/file.txt", "", "public, max-age=0, must-revalidate", null],
    [
      "/_next/image?url=%2Ffoo.png&w=828&q=75",
      "private, no-store",
      "public, max-age=60, must-revalidate",
      null,
    ],
  ] as const) {
    it(`merges middleware's Cache-Control "${middlewareValue}" into ${pathname} like Next.js`, async () => {
      for (const status of [200, 304]) {
        const result = await runPagesRequest(
          makeRequest(pathname),
          baseDeps({
            serveFilesystemRoute: vi.fn(
              async () =>
                new Response(status === 304 ? null : "body", {
                  status,
                  headers: { "cache-control": served },
                }),
            ),
            runMiddleware: makeMiddleware({
              responseHeaders: [["cache-control", middlewareValue]],
            }),
          }),
        );
        expect(result.type).toBe("response");
        if (result.type !== "response") return;
        expect(result.response.status).toBe(status);
        expect(result.response.headers.get("cache-control")).toBe(expected ?? served);
      }
    });
  }

  it("falls through to render when serveFilesystemRoute returns false", async () => {
    const renderPage = makeRenderPage(200);
    const serveFilesystemRoute = vi.fn(async () => false);
    const req = makeRequest("/page");
    const result = await runPagesRequest(req, baseDeps({ serveFilesystemRoute, renderPage }));
    expect(serveFilesystemRoute).toHaveBeenCalledTimes(1);
    expect(result.type).toBe("response");
    expect(renderPage).toHaveBeenCalled();
  });

  it("passes the original (pre-rewrite) pathname and staged headers", async () => {
    const serveFilesystemRoute = vi.fn(async () => true);
    const middleware = makeMiddleware({ responseHeaders: [["set-cookie", "a=1"]] });
    const req = makeRequest("/robots.txt");
    await runPagesRequest(req, baseDeps({ serveFilesystemRoute, runMiddleware: middleware }));
    expect(serveFilesystemRoute).toHaveBeenCalledWith(
      "/robots.txt",
      { "set-cookie": ["a=1"] },
      "direct",
      "/robots.txt",
      expect.any(Request),
      true,
    );
  });

  it("passes the request with middleware's header overrides", async () => {
    const serveFilesystemRoute = vi.fn(
      async (..._args: Parameters<NonNullable<PagesPipelineDeps["serveFilesystemRoute"]>>) => true,
    );
    const middleware = makeMiddleware({
      responseHeaders: [
        ["x-middleware-override-headers", "if-none-match"],
        ["x-middleware-request-if-none-match", '"override"'],
      ],
    });
    await runPagesRequest(
      makeRequest("/file.txt", { Range: "bytes=0-1", "If-None-Match": '"original"' }),
      baseDeps({ serveFilesystemRoute, runMiddleware: middleware }),
    );
    const filesystemRequest = serveFilesystemRoute.mock.calls[0][4];
    expect(filesystemRequest.headers.get("if-none-match")).toBe('"override"');
    expect(filesystemRequest.headers.get("range")).toBeNull();
  });

  // Next.js only serves filesystem items whose resolved pathname carries the
  // basePath (filesystem.ts getItem), so adapters gate the image endpoint on it.
  it.each([
    [
      "a middleware rewrite into basePath",
      false,
      { rewriteUrl: "/_next/image", rewriteHadBasePath: true },
      [],
      true,
    ],
    [
      "a middleware rewrite outside basePath",
      true,
      { rewriteUrl: "/_next/image", rewriteHadBasePath: false },
      [],
      false,
    ],
    [
      "a default beforeFiles rewrite",
      true,
      {},
      [{ source: "/legacy", destination: "/_next/image" }],
      true,
    ],
    [
      "a basePath: false beforeFiles rewrite",
      false,
      {},
      [{ source: "/legacy", destination: "/_next/image", basePath: false as const }],
      false,
    ],
    [
      "a default beforeFiles rewrite after a middleware rewrite outside basePath",
      true,
      { rewriteUrl: "/outside", rewriteHadBasePath: false },
      [{ source: "/outside", destination: "/_next/image" }],
      false,
    ],
    [
      "a default beforeFiles rewrite after a middleware rewrite into basePath",
      false,
      { rewriteUrl: "/legacy", rewriteHadBasePath: true },
      [{ source: "/legacy", destination: "/_next/image" }],
      true,
    ],
  ])(
    "reports whether %s keeps the basePath",
    async (_name, hadBasePath, middlewareResult, beforeFiles, expected) => {
      const serveFilesystemRoute = vi.fn(
        async (..._args: Parameters<NonNullable<PagesPipelineDeps["serveFilesystemRoute"]>>) =>
          true,
      );
      await runPagesRequest(
        makeRequest("/legacy"),
        baseDeps({
          basePath: "/docs",
          hadBasePath,
          runMiddleware: makeMiddleware(middlewareResult),
          configRewrites: { beforeFiles, afterFiles: [], fallback: [] },
          serveFilesystemRoute,
        }),
      );
      // Rules that don't match the current basePath state never reach the image endpoint.
      const imageCall = serveFilesystemRoute.mock.calls.find((call) => call[0] === "/_next/image");
      expect(imageCall?.[5] ?? false).toBe(expected);
    },
  );

  it.each([
    ["beforeFiles", null],
    ["middleware", "/_next/image?url=%2Ffoo.png&w=828&q=75"],
  ])("preserves image query parameters after a %s rewrite", async (_kind, middlewareRewrite) => {
    const destination = "/_next/image?url=%2Ffoo.png&w=828&q=75";
    const serveFilesystemRoute = vi.fn(async () => true);
    const result = await runPagesRequest(
      makeRequest("/image-alias"),
      baseDeps({
        configRewrites: middlewareRewrite
          ? { beforeFiles: [], afterFiles: [], fallback: [] }
          : {
              beforeFiles: [{ source: "/image-alias", destination }],
              afterFiles: [],
              fallback: [],
            },
        runMiddleware: middlewareRewrite
          ? makeMiddleware({ rewriteUrl: middlewareRewrite })
          : undefined,
        serveFilesystemRoute,
      }),
    );

    expect(result.type).toBe("handled");
    expect(serveFilesystemRoute).toHaveBeenCalledWith(
      "/_next/image",
      {},
      "beforeFiles",
      destination,
      expect.any(Request),
      true,
    );
  });

  it("runs after middleware — a middleware redirect wins over a public file", async () => {
    const serveFilesystemRoute = vi.fn(async () => true);
    const middleware = makeMiddleware({
      continue: false,
      redirectUrl: "/elsewhere",
      redirectStatus: 307,
    });
    const req = makeRequest("/favicon.ico");
    const result = await runPagesRequest(
      req,
      baseDeps({ serveFilesystemRoute, runMiddleware: middleware }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(307);
    expect(result.response.headers.get("Location")).toBe("/elsewhere");
    expect(serveFilesystemRoute).not.toHaveBeenCalled();
  });

  // Ported from Next.js: test/e2e/i18n-ignore-rewrite-source-locale/rewrites.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/i18n-ignore-rewrite-source-locale/rewrites.test.ts
  it("re-enters filesystem matching after a locale:false beforeFiles rewrite", async () => {
    const serveFilesystemRoute = vi.fn(async (pathname: string) => pathname === "/file.txt");
    const result = await runPagesRequest(
      makeRequest("/sv/rewrite-files/file.txt"),
      baseDeps({
        i18nConfig: { locales: ["en", "sv", "nl"], defaultLocale: "en" },
        configRewrites: {
          beforeFiles: [
            {
              source: "/:locale/rewrite-files/:path*",
              destination: "/:path*",
              locale: false,
            },
          ],
          afterFiles: [],
          fallback: [],
        },
        serveFilesystemRoute,
      }),
    );

    expect(result.type).toBe("handled");
    expect(serveFilesystemRoute).toHaveBeenCalledOnce();
    expect(serveFilesystemRoute).toHaveBeenCalledWith(
      "/file.txt",
      {},
      "beforeFiles",
      "/file.txt",
      expect.any(Request),
      true,
    );
  });

  // Next.js runs beforeFiles rewrites before check_fs:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-utils/resolve-routes.ts
  it("lets a beforeFiles rewrite move a mutation away from an existing public file", async () => {
    const serveFilesystemRoute = vi.fn(async (pathname: string) =>
      pathname === "/asset.txt"
        ? new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "GET, HEAD" },
          })
        : false,
    );
    const handleApi = vi.fn(async () => new Response("rewritten api", { status: 201 }));

    const result = await runPagesRequest(
      new Request("http://localhost/asset.txt", { method: "POST" }),
      baseDeps({
        configRewrites: {
          beforeFiles: [{ source: "/asset.txt", destination: "/api/rewritten" }],
          afterFiles: [],
          fallback: [],
        },
        handleApi,
        serveFilesystemRoute,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(201);
    await expect(result.response.text()).resolves.toBe("rewritten api");
    expect(serveFilesystemRoute).toHaveBeenCalledOnce();
    expect(serveFilesystemRoute).toHaveBeenCalledWith(
      "/api/rewritten",
      {},
      "beforeFiles",
      "/api/rewritten",
      expect.any(Request),
      true,
    );
    expect(handleApi).toHaveBeenCalledWith(
      expect.any(Request),
      "/api/rewritten",
      null,
      expect.any(Headers),
    );
  });

  it("lets a middleware rewrite move a mutation away from an existing public file", async () => {
    const serveFilesystemRoute = vi.fn(async (pathname: string) =>
      pathname === "/asset.txt"
        ? new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "GET, HEAD" },
          })
        : false,
    );
    const handleApi = vi.fn(async () => new Response("middleware api", { status: 202 }));

    const result = await runPagesRequest(
      new Request("http://localhost/asset.txt", { method: "POST" }),
      baseDeps({
        handleApi,
        runMiddleware: makeMiddleware({ rewriteUrl: "/api/from-middleware" }),
        serveFilesystemRoute,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(202);
    await expect(result.response.text()).resolves.toBe("middleware api");
    expect(serveFilesystemRoute).toHaveBeenCalledOnce();
    expect(serveFilesystemRoute).toHaveBeenCalledWith(
      "/api/from-middleware",
      {},
      "beforeFiles",
      "/api/from-middleware",
      expect.any(Request),
      true,
    );
    expect(handleApi).toHaveBeenCalledWith(
      expect.any(Request),
      "/api/from-middleware",
      null,
      expect.any(Headers),
    );
  });

  it("re-enters filesystem matching after a middleware rewrite", async () => {
    const serveFilesystemRoute = vi.fn(async (pathname: string, _headers, phase) =>
      pathname === "/asset.txt" && phase === "beforeFiles"
        ? new Response("rewritten asset")
        : false,
    );

    const result = await runPagesRequest(
      makeRequest("/source"),
      baseDeps({
        runMiddleware: makeMiddleware({ rewriteUrl: "/asset.txt" }),
        serveFilesystemRoute,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    await expect(result.response.text()).resolves.toBe("rewritten asset");
    expect(serveFilesystemRoute).toHaveBeenCalledOnce();
    expect(serveFilesystemRoute).toHaveBeenCalledWith(
      "/asset.txt",
      {},
      "beforeFiles",
      "/asset.txt",
      expect.any(Request),
      true,
    );
  });

  it("returns a Worker-style asset response after a beforeFiles rewrite", async () => {
    const serveFilesystemRoute = vi.fn(async (pathname: string) =>
      pathname === "/file.txt"
        ? new Response("worker asset", { headers: { "content-type": "text/plain" } })
        : false,
    );
    const result = await runPagesRequest(
      makeRequest("/en/rewrite-files/file.txt"),
      baseDeps({
        i18nConfig: { locales: ["en", "sv", "nl"], defaultLocale: "en" },
        configRewrites: {
          beforeFiles: [
            {
              source: "/:locale/rewrite-files/:path*",
              destination: "/:path*",
              locale: false,
            },
          ],
          afterFiles: [],
          fallback: [],
        },
        serveFilesystemRoute,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    await expect(result.response.text()).resolves.toBe("worker asset");
  });

  it("continues rewritten API and page routing when no filesystem target exists", async () => {
    const serveFilesystemRoute = vi.fn(async () => false);
    const handleApi = vi.fn(async () => new Response("api"));
    const renderPage = makeRenderPage(200, "page");
    const rewrites = {
      beforeFiles: [
        { source: "/rewrite-api/:path*", destination: "/api/:path*" },
        { source: "/rewrite-page", destination: "/about" },
      ],
      afterFiles: [],
      fallback: [],
    };

    const apiResult = await runPagesRequest(
      makeRequest("/rewrite-api/hello"),
      baseDeps({ configRewrites: rewrites, serveFilesystemRoute, handleApi, renderPage }),
    );
    const pageResult = await runPagesRequest(
      makeRequest("/rewrite-page"),
      baseDeps({ configRewrites: rewrites, serveFilesystemRoute, handleApi, renderPage }),
    );

    expect(apiResult.type).toBe("response");
    expect(handleApi).toHaveBeenCalledWith(
      expect.any(Request),
      "/api/hello",
      null,
      expect.any(Headers),
    );
    expect(pageResult.type).toBe("response");
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/about",
      undefined,
      expect.any(Headers),
    );
  });
});

// 13. afterFiles rewrite: dynamic page match is re-queried
describe("afterFiles rewrites", () => {
  it("re-enters Worker assets after afterFiles rewrites", async () => {
    const serveFilesystemRoute = vi.fn(async (pathname: string, _headers, phase) =>
      pathname === "/file.txt" && phase === "afterFiles"
        ? new Response("worker afterFiles asset")
        : false,
    );
    const result = await runPagesRequest(
      makeRequest("/sv/after-files/file.txt"),
      baseDeps({
        i18nConfig: { locales: ["en", "sv", "nl"], defaultLocale: "en" },
        matchPageRoute: vi.fn().mockReturnValue(null),
        configRewrites: {
          beforeFiles: [],
          afterFiles: [
            {
              source: "/:locale/after-files/:path*",
              destination: "/:path*",
              locale: false,
            },
          ],
          fallback: [],
        },
        serveFilesystemRoute,
        renderPage: makeRenderPage(404),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    await expect(result.response.text()).resolves.toBe("worker afterFiles asset");
    expect(serveFilesystemRoute).toHaveBeenLastCalledWith(
      "/file.txt",
      {},
      "afterFiles",
      "/file.txt",
      expect.any(Request),
      true,
    );
  });

  it("does not run afterFiles filesystem re-entry when a static page matches", async () => {
    const serveFilesystemRoute = vi.fn(async () => false);
    const renderPage = makeRenderPage(200, "page wins");
    const result = await runPagesRequest(
      makeRequest("/after-control"),
      baseDeps({
        matchPageRoute: vi.fn().mockReturnValue({ route: { isDynamic: false } }),
        configRewrites: {
          beforeFiles: [],
          afterFiles: [{ source: "/after-control", destination: "/file.txt" }],
          fallback: [],
        },
        serveFilesystemRoute,
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    expect(serveFilesystemRoute).toHaveBeenCalledOnce();
    expect(serveFilesystemRoute).toHaveBeenCalledWith(
      "/after-control",
      {},
      "direct",
      "/after-control",
      expect.any(Request),
      true,
    );
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/after-control",
      undefined,
      expect.any(Headers),
    );
  });

  it("dispatches rewritten API routes after afterFiles filesystem misses", async () => {
    const serveFilesystemRoute = vi.fn(async () => false);
    const handleApi = vi.fn(async () => new Response("worker afterFiles api"));
    const result = await runPagesRequest(
      makeRequest("/sv/after-files/api/hello"),
      baseDeps({
        i18nConfig: { locales: ["en", "sv", "nl"], defaultLocale: "en" },
        matchPageRoute: vi.fn().mockReturnValue(null),
        configRewrites: {
          beforeFiles: [],
          afterFiles: [
            {
              source: "/:locale/after-files/:path*",
              destination: "/:path*",
              locale: false,
            },
          ],
          fallback: [],
        },
        serveFilesystemRoute,
        handleApi,
      }),
    );

    expect(result.type).toBe("response");
    expect(handleApi).toHaveBeenCalledWith(
      expect.any(Request),
      "/api/hello",
      null,
      expect.any(Headers),
    );
  });

  it("applies afterFiles rewrite when page match is dynamic", async () => {
    const renderPage = makeRenderPage(200);
    const req = makeRequest("/dynamic-route");
    const result = await runPagesRequest(
      req,
      baseDeps({
        matchPageRoute: vi.fn().mockReturnValue({ route: { isDynamic: true } }),
        configRewrites: {
          beforeFiles: [],
          afterFiles: [{ source: "/dynamic-route", destination: "/rewritten" }],
          fallback: [],
        },
        renderPage,
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/rewritten",
      undefined,
      expect.any(Headers),
    );
  });

  it("skips afterFiles rewrite when static page match exists", async () => {
    const renderPage = makeRenderPage(200);
    const req = makeRequest("/static-page");
    const result = await runPagesRequest(
      req,
      baseDeps({
        matchPageRoute: vi.fn().mockReturnValue({ route: { isDynamic: false } }),
        configRewrites: {
          beforeFiles: [],
          afterFiles: [{ source: "/static-page", destination: "/rewritten" }],
          fallback: [],
        },
        renderPage,
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    // Should be called with original URL, not rewritten
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/static-page",
      undefined,
      expect.any(Headers),
    );
  });

  it("serializes rewrite destinations in every rewrite phase", async () => {
    // Next.js parses every rewrite destination as a URL, so a literal `é`
    // reaches route matching as `%C3%A9`, the same as the raw request pathname.
    for (const phase of ["beforeFiles", "afterFiles", "fallback"] as const) {
      const renderPage = vi.fn(
        async (_req: Request, url: string, _opts?: PagesRenderOptions) =>
          new Response("page", { status: url.startsWith("/source") ? 404 : 200 }),
      );
      const matchPageRoute = vi.fn((pathname: string) =>
        pathname === "/caf%C3%A9" ? { route: { isDynamic: false } } : null,
      );
      await runPagesRequest(
        makeRequest("/source?q=1"),
        baseDeps({
          matchPageRoute,
          configRewrites: {
            beforeFiles: [],
            afterFiles: [],
            fallback: [],
            [phase]: [{ source: "/source", destination: "/café" }],
          },
          renderPage,
        }),
      );
      expect(renderPage, phase).toHaveBeenLastCalledWith(
        expect.any(Request),
        "/caf%C3%A9?q=1",
        undefined,
        expect.any(Headers),
      );
    }
  });

  it("continues afterFiles rewrites until a Pages destination resolves", async () => {
    const renderPage = makeRenderPage(200);
    const matchPageRoute = vi.fn((pathname: string) =>
      pathname === "/resolved" ? { route: { isDynamic: false } } : null,
    );
    await runPagesRequest(
      makeRequest("/from"),
      baseDeps({
        configRewrites: {
          beforeFiles: [],
          afterFiles: [
            { source: "/from", destination: "/missing" },
            { source: "/missing", destination: "/resolved#section" },
          ],
          fallback: [],
        },
        matchPageRoute,
        renderPage,
      }),
    );

    expect(matchPageRoute).toHaveBeenCalledWith("/resolved", expect.any(Request));
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/resolved#section",
      undefined,
      expect.any(Headers),
    );
  });

  it("classifies middleware prefetches after afterFiles rewrites to SSG pages", async () => {
    // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/test/index.test.ts
    const renderPage = makeRenderPage(200, '{"pageProps":{"message":"from gsp"}}');
    const matchPageRoute = vi.fn((pathname: string) => {
      if (pathname === "/article/first") {
        return {
          route: { isDynamic: true, pattern: "/article/[slug]", dataKind: "server" as const },
        };
      }
      if (pathname === "/ssg") {
        return { route: { isDynamic: false, pattern: "/ssg", dataKind: "static" as const } };
      }
      return null;
    });

    const result = await runPagesRequest(
      makeRequest("/article/first", { "x-middleware-prefetch": "1" }),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        hasMiddleware: true,
        runMiddleware: makeMiddleware({ continue: true }),
        configRewrites: {
          beforeFiles: [],
          afterFiles: [{ source: "/article/:slug", destination: "/ssg" }],
          fallback: [],
        },
        matchPageRoute,
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/ssg?slug=first",
      { isDataReq: true },
      expect.any(Headers),
    );
    expect(result.response.headers.get(MIDDLEWARE_SKIP_HEADER)).toBeNull();
    expect(result.response.headers.get("x-nextjs-matched-path")).toBe("/ssg");
  });

  it("skips middleware prefetches after afterFiles rewrites to non-SSG pages", async () => {
    const renderPage = makeRenderPage(200, '{"pageProps":{"message":"from gssp"}}');
    const matchPageRoute = vi.fn((pathname: string) =>
      pathname === "/ssr"
        ? { route: { isDynamic: false, pattern: "/ssr", dataKind: "server" as const } }
        : null,
    );

    const result = await runPagesRequest(
      makeRequest("/afterfiles-ssr", { "x-middleware-prefetch": "1" }),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        hasMiddleware: true,
        runMiddleware: makeMiddleware({ continue: true }),
        configRewrites: {
          beforeFiles: [],
          afterFiles: [{ source: "/afterfiles-ssr", destination: "/ssr" }],
          fallback: [],
        },
        matchPageRoute,
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(renderPage).not.toHaveBeenCalled();
    expect(result.response.headers.get("x-matched-path")).toBe("/ssr");
    expect(result.response.headers.get(MIDDLEWARE_SKIP_HEADER)).toBe("1");
    expect(await result.response.json()).toEqual({});
  });
});

// 14. Render intent when renderPage absent → {type:"render"}
describe("render intent", () => {
  it("emits render intent when renderPage absent", async () => {
    const req = makeRequest("/page");
    const result = await runPagesRequest(req, baseDeps());
    expect(result.type).toBe("render");
    if (result.type !== "render") return;
    expect(result.resolvedUrl).toBe("/page");
    expect(result.isDataReq).toBe(false);
  });

  it("emits render intent with isDataReq when isDataReq is true", async () => {
    const req = makeRequest("/page");
    const result = await runPagesRequest(req, baseDeps({ isDataReq: true }));
    expect(result.type).toBe("render");
    if (result.type !== "render") return;
    expect(result.isDataReq).toBe(true);
    expect(result.renderOptions).toEqual({ isDataReq: true });
  });

  it("stages the final dev fallback rewrite target for data navigation", async () => {
    const result = await runPagesRequest(
      makeRequest("/to-blog/post"),
      baseDeps({
        isDataReq: true,
        matchPageRoute: () => null,
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [
            {
              source: "/to-blog/:slug",
              destination: "/fallback-true-blog/:slug",
            },
          ],
        },
      }),
    );

    expect(result.type).toBe("render");
    if (result.type !== "render") return;
    expect(result.resolvedUrl).toBe("/fallback-true-blog/post");
    expect(result.stagedHeaders["x-nextjs-rewrite"]).toBe("/fallback-true-blog/post");
  });
});

// 15. {type:"response"} from renderPage (happy path)
describe("render via renderPage callback", () => {
  it("returns response from renderPage", async () => {
    const renderPage = makeRenderPage(200, "Hello World");
    const req = makeRequest("/about");
    const result = await runPagesRequest(req, baseDeps({ renderPage }));
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
  });
});

// 16. shouldDeferErrorPageOnMiss: 404 → fallback rewrite → re-render
describe("fallback rewrites on 404", () => {
  it("re-enters Worker assets after fallback rewrites", async () => {
    const serveFilesystemRoute = vi.fn(async (pathname: string, _headers, phase) =>
      pathname === "/file.txt" && phase === "fallback"
        ? new Response("worker fallback asset")
        : false,
    );
    const result = await runPagesRequest(
      makeRequest("/sv/fallback-files/file.txt"),
      baseDeps({
        i18nConfig: { locales: ["en", "sv", "nl"], defaultLocale: "en" },
        matchPageRoute: vi.fn().mockReturnValue(null),
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [
            {
              source: "/:locale/fallback-files/:path*",
              destination: "/:path*",
              locale: false,
            },
          ],
        },
        serveFilesystemRoute,
        renderPage: makeRenderPage(404),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    await expect(result.response.text()).resolves.toBe("worker fallback asset");
    expect(serveFilesystemRoute).toHaveBeenLastCalledWith(
      "/file.txt",
      {},
      "fallback",
      "/file.txt",
      expect.any(Request),
      true,
    );
  });

  it("dispatches rewritten API routes after fallback filesystem misses", async () => {
    const serveFilesystemRoute = vi.fn(async () => false);
    const handleApi = vi.fn(async () => new Response("worker fallback api"));
    const result = await runPagesRequest(
      makeRequest("/sv/fallback-files/api/hello"),
      baseDeps({
        i18nConfig: { locales: ["en", "sv", "nl"], defaultLocale: "en" },
        matchPageRoute: vi.fn().mockReturnValue(null),
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [
            {
              source: "/:locale/fallback-files/:path*",
              destination: "/:path*",
              locale: false,
            },
          ],
        },
        serveFilesystemRoute,
        handleApi,
        matchApiRoute: (url) =>
          url === "/api/hello" ? { route: { isDynamic: false, pattern: "/api/hello" } } : null,
        renderPage: makeRenderPage(404),
      }),
    );

    expect(result.type).toBe("response");
    expect(handleApi).toHaveBeenCalledWith(
      expect.any(Request),
      "/api/hello",
      null,
      expect.any(Headers),
    );
  });

  it("uses fallback rewrite when page misses and renders 404", async () => {
    let callCount = 0;
    const renderPage = vi.fn(async (_req: Request, url: string) => {
      callCount++;
      if (callCount === 1) {
        // First call: return 404
        return new Response("not found", { status: 404 });
      }
      // After fallback rewrite: return 200
      return new Response(`ok ${url}`, { status: 200 });
    });

    const req = makeRequest("/missing-page");
    const result = await runPagesRequest(
      req,
      baseDeps({
        matchPageRoute: vi.fn().mockReturnValue(null), // no page match
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [{ source: "/missing-page", destination: "/fallback" }],
        },
        renderPage,
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    expect(callCount).toBe(2);
  });

  it("continues fallback rewrites after an unresolved destination", async () => {
    const renderPage = vi.fn(
      async (_req: Request, resolvedUrl: string) =>
        new Response(resolvedUrl, { status: resolvedUrl.startsWith("/resolved") ? 200 : 404 }),
    );
    const result = await runPagesRequest(
      makeRequest("/from"),
      baseDeps({
        matchPageRoute: vi.fn().mockReturnValue(null),
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [
            { source: "/from", destination: "/missing" },
            { source: "/missing", destination: "/resolved#section" },
          ],
        },
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    expect(renderPage).toHaveBeenLastCalledWith(
      expect.any(Request),
      "/resolved#section",
      undefined,
      expect.any(Headers),
    );
  });
});

// 17. shouldDeferErrorPageOnMiss: 404 → no fallback → deferred error page re-render
describe("deferred error page re-render on 404", () => {
  it("re-renders without renderErrorPageOnMiss when no fallback matches", async () => {
    let callCount = 0;
    const renderPage = vi.fn(async (_req: Request, _url: string, opts?: PagesRenderOptions) => {
      callCount++;
      if (opts?.renderErrorPageOnMiss === false) {
        // Initial deferred call: return 404
        return new Response("not found", { status: 404 });
      }
      // Second call: render actual error page
      return new Response("error page", { status: 404 });
    });

    const req = makeRequest("/missing-page");
    const result = await runPagesRequest(
      req,
      baseDeps({
        matchPageRoute: vi.fn().mockReturnValue(null), // no page match
        renderPage,
      }),
    );
    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(404);
    expect(callCount).toBe(2);
    // Second call should NOT have renderErrorPageOnMiss: false
    expect(renderPage.mock.calls[1][2]).toBeUndefined();
  });

  it("does not defer or run fallback rewrites for a data request (x-nextjs-data, worker path)", async () => {
    // Worker scenario: it never normalizes /_next/data paths (isDataReq stays
    // false) but flags the request via the x-nextjs-data header (isDataRequest).
    // A data-request miss must render once directly, not defer + run fallback.
    const renderPage = makeRenderPage(404, "not found");
    const fallback = [{ source: "/missing-page", destination: "/fallback" }];
    const req = makeRequest("/missing-page");
    const result = await runPagesRequest(
      req,
      baseDeps({
        isDataReq: false,
        isDataRequest: true,
        matchPageRoute: vi.fn().mockReturnValue(null), // no page match
        configRewrites: { beforeFiles: [], afterFiles: [], fallback },
        renderPage,
      }),
    );
    expect(result.type).toBe("response");
    // Rendered exactly once with no defer option, and the fallback never fired.
    expect(renderPage).toHaveBeenCalledTimes(1);
    expect(renderPage.mock.calls[0][2]).toBeUndefined();
  });

  it("resolves fallback rewrites before rendering a production data request", async () => {
    const renderPage = vi.fn(
      async (_request: Request, url: string) => new Response(`data ${url}`, { status: 200 }),
    );
    const matchPageRoute = vi.fn((pathname: string) =>
      pathname === "/fallback-target" ? ({ route: { isDynamic: false } } as any) : null,
    );

    const result = await runPagesRequest(
      makeRequest("/missing-page"),
      baseDeps({
        isDataRequest: true,
        matchPageRoute,
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [{ source: "/missing-page", destination: "/fallback-target?from=fallback" }],
        },
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(renderPage).toHaveBeenCalledOnce();
    expect(renderPage).toHaveBeenCalledWith(
      expect.any(Request),
      "/fallback-target?from=fallback",
      undefined,
      expect.any(Headers),
    );
    expect(result.response.headers.get("x-nextjs-rewrite")).toBe("/fallback-target?from=fallback");
  });
});

// A `fallback: false` page that rejects the path hands routing on to the next
// matching route, then to fallback rewrites, as Next.js does on
// `NoFallbackError` (router-server.ts, resolve-routes.ts `invokedOutputs`).
describe("fallback: false resumption", () => {
  const SLUG = { route: { isDynamic: true, pattern: "/:slug" } };
  const CATCH_ALL = { route: { isDynamic: true, pattern: "/:path*" } };
  const ANOTHER = { route: { isDynamic: false, pattern: "/another" } };

  type TestRoute = {
    pattern: string;
    isDynamic: boolean;
    test: RegExp;
    rejects?: boolean;
    dataKind?: "server" | "static";
  };

  // Routes in match order, with a renderer that answers like the page handler:
  // a rejecting `fallback: false` page reports a bodiless marked 404 when asked
  // to, and renders its own 404 page otherwise.
  function makeApp(routes: TestRoute[], status = 200) {
    const match = (pathname: string, excluded?: ReadonlySet<string>) =>
      routes.find((route) => route.test.test(pathname) && !excluded?.has(route.pattern));
    const matchPageRoute = vi.fn(
      (pathname: string, _request: Request, excluded?: ReadonlySet<string>) => {
        const route = match(pathname, excluded);
        return route
          ? {
              route: {
                isDynamic: route.isDynamic,
                pattern: route.pattern,
                dataKind: route.dataKind,
              },
            }
          : null;
      },
    );
    const renderPage = vi.fn(
      async (_req: Request, url: string, opts?: PagesRenderOptions, _staged?: Headers) => {
        const route = match(url.split("?")[0], new Set(opts?.noFallbackRoutes));
        if (!route) return new Response("missing", { status: 404 });
        if (route.rejects) {
          if (opts?.reportNoFallback && opts.noFallbackRejected !== route.pattern) {
            return new Response(null, {
              status: 404,
              headers: { "x-vinext-pages-no-fallback": encodeURIComponent(route.pattern) },
            });
          }
          return new Response(`404 page for ${route.pattern}`, { status: 404 });
        }
        return new Response(`rendered ${route.pattern} ${url}`, { status });
      },
    );
    return { matchPageRoute, renderPage };
  }

  const slug: TestRoute = { pattern: "/:slug", isDynamic: true, test: /^\/[^/]+$/, rejects: true };
  const catchAll: TestRoute = { pattern: "/:path*", isDynamic: true, test: /^\// };
  const another: TestRoute = { pattern: "/another", isDynamic: false, test: /^\/another$/ };

  it("renders the next matching route without the rejecting one", async () => {
    const app = makeApp([slug, catchAll]);
    const result = await runPagesRequest(
      makeRequest("/unlisted"),
      baseDeps({ isDataReq: true, ...app }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    await expect(result.response.text()).resolves.toBe("rendered /:path* /unlisted");
    expect(result.response.headers.has("x-vinext-pages-no-fallback")).toBe(false);
    // The client learns which route answered.
    expect(result.response.headers.get("x-nextjs-matched-path")).toBe("/[[...path]]");
    expect(app.renderPage.mock.calls.map((call) => call[2])).toEqual([
      { isDataReq: true, reportNoFallback: true },
      { isDataReq: true, noFallbackRoutes: ["/:slug"], reportNoFallback: true },
    ]);
  });

  it("resumes past a rejecting page whose pattern is not header-safe", async () => {
    // `pages/日本/[slug].tsx`, reported with its pattern percent-encoded.
    const japanese: TestRoute = {
      pattern: "/日本/:slug",
      isDynamic: true,
      test: /^\/%E6%97%A5%E6%9C%AC\/[^/]+$/,
      rejects: true,
    };
    const app = makeApp([japanese, catchAll]);
    const result = await runPagesRequest(
      makeRequest("/%E6%97%A5%E6%9C%AC/unlisted"),
      baseDeps(app),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    await expect(result.response.text()).resolves.toBe(
      "rendered /:path* /%E6%97%A5%E6%9C%AC/unlisted",
    );
    expect(app.renderPage.mock.calls[1]?.[2]).toMatchObject({ noFallbackRoutes: ["/日本/:slug"] });
  });

  it("renders the rejecting page's own 404 when no route remains", async () => {
    const app = makeApp([slug]);
    const result = await runPagesRequest(makeRequest("/unlisted"), baseDeps(app));

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(404);
    await expect(result.response.text()).resolves.toBe("404 page for /:slug");
    expect(result.response.headers.has("x-vinext-pages-no-fallback")).toBe(false);
    expect(app.renderPage.mock.calls.map((call) => call[2])).toEqual([
      { reportNoFallback: true },
      { noFallbackRejected: "/:slug" },
    ]);
  });

  it("ignores a marker header the rendered page did not report for itself", async () => {
    const renderPage = vi.fn(
      async () =>
        new Response("user page", { headers: { "x-vinext-pages-no-fallback": "/:other" } }),
    );
    const result = await runPagesRequest(
      makeRequest("/unlisted"),
      baseDeps({ matchPageRoute: () => SLUG, renderPage }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    await expect(result.response.text()).resolves.toBe("user page");
    expect(result.response.headers.has("x-vinext-pages-no-fallback")).toBe(false);
    expect(renderPage).toHaveBeenCalledOnce();
  });

  it("drops a marker middleware or config headers stage", async () => {
    const app = makeApp([slug, catchAll]);
    const result = await runPagesRequest(
      makeRequest("/unlisted"),
      baseDeps({
        hasMiddleware: true,
        runMiddleware: makeMiddleware({
          continue: true,
          responseHeaders: new Headers({ "x-vinext-pages-no-fallback": "/:slug" }),
        }),
        configHeaders: [
          {
            source: "/:path*",
            headers: [{ key: "X-Vinext-Pages-No-Fallback", value: "/:path*" }],
          },
        ],
        ...app,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    await expect(result.response.text()).resolves.toBe("rendered /:path* /unlisted");
    expect(result.response.headers.has("x-vinext-pages-no-fallback")).toBe(false);
    for (const call of app.renderPage.mock.calls) {
      expect(call[3]?.has("x-vinext-pages-no-fallback")).not.toBe(true);
    }
  });

  it("drops a build prerender render-error marker middleware or config headers stage", async () => {
    // The prerender fails the build for a page response carrying it, so a
    // healthy page must never get it from middleware or next.config.
    const renderPage = vi.fn(
      async (_req: Request, _url: string, _manifest: unknown, staged?: Headers | null) => {
        const response = new Response("user page");
        staged?.forEach((value, key) => response.headers.set(key, value));
        return response;
      },
    );
    const result = await runPagesRequest(
      makeRequest("/listed"),
      baseDeps({
        hasMiddleware: true,
        runMiddleware: makeMiddleware({
          continue: true,
          responseHeaders: new Headers({ "x-vinext-prerender-render-error": "page-render" }),
        }),
        configHeaders: [
          {
            source: "/:path*",
            headers: [{ key: "X-Vinext-Prerender-Render-Error", value: "page-render" }],
          },
        ],
        matchPageRoute: () => SLUG,
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    await expect(result.response.text()).resolves.toBe("user page");
    expect(result.response.headers.has("x-vinext-prerender-render-error")).toBe(false);
    expect(renderPage).toHaveBeenCalledOnce();
  });

  it("keeps the pipeline's rewritten marker over one a config header stages", async () => {
    // The page response's own headers win the final merge, so a staged config
    // copy of the marker would make the build skip a failed page as dynamic.
    const renderPage = vi.fn(
      async (_req: Request, _url: string, _manifest: unknown, staged?: Headers | null) => {
        const response = new Response("page failed", {
          status: 500,
          headers: { "x-vinext-prerender-render-error": "page-render" },
        });
        staged?.forEach((value, key) => response.headers.set(key, value));
        return response;
      },
    );
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      const result = await runPagesRequest(
        makeRequest("/listed"),
        baseDeps({
          configHeaders: [
            {
              source: "/:path*",
              headers: [{ key: "X-Vinext-Prerender-Rewritten", value: "1" }],
            },
          ],
          matchPageRoute: () => SLUG,
          renderPage,
        }),
      );

      expect(result.type).toBe("response");
      if (result.type !== "response") return;
      await result.response.body?.cancel();
      expect(result.response.headers.get("x-vinext-prerender-rewritten")).toBe("0");
      expect(result.response.headers.get("x-vinext-prerender-render-error")).toBe("page-render");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not reroute a successful page that sets the marker to its own pattern", async () => {
    const renderPage = vi.fn(
      async () =>
        new Response("user page", { headers: { "x-vinext-pages-no-fallback": "/:slug" } }),
    );
    const result = await runPagesRequest(
      makeRequest("/listed"),
      baseDeps({
        matchPageRoute: (_p, _r, excluded) => (excluded ? CATCH_ALL : SLUG),
        renderPage,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    await expect(result.response.text()).resolves.toBe("user page");
    expect(result.response.headers.has("x-vinext-pages-no-fallback")).toBe(false);
    expect(renderPage).toHaveBeenCalledOnce();
  });

  // Ported from Next.js: test/e2e/fallback-false-rewrite/fallback-false-rewrite.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/fallback-false-rewrite/fallback-false-rewrite.test.ts
  it("applies fallback rewrites once no page matches", async () => {
    const result = await runPagesRequest(
      makeRequest("/unlisted"),
      baseDeps({
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [{ source: "/:path*", destination: "/another" }],
        },
        ...makeApp([another, slug]),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    await expect(result.response.text()).resolves.toBe("rendered /another /another?path=unlisted");
  });

  it("continues with the remaining fallback rewrites when a rewritten page rejects", async () => {
    const dyn: TestRoute = {
      pattern: "/dyn/:id",
      isDynamic: true,
      test: /^\/dyn\/[^/]+$/,
      rejects: true,
    };
    const result = await runPagesRequest(
      makeRequest("/unlisted"),
      baseDeps({
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [
            { source: "/:path*", destination: "/dyn/x" },
            { source: "/:path*", destination: "/another" },
          ],
        },
        ...makeApp([another, dyn, slug]),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    await expect(result.response.text()).resolves.toMatch(/^rendered \/another /);
  });

  it("continues with the remaining afterFiles rewrites when a rewritten page rejects", async () => {
    // Next.js reruns routing: the rewritten page is skipped once invoked, and
    // the next afterFiles rule (`check: true`) applies to the rewritten path.
    const dyn: TestRoute = {
      pattern: "/dyn/:id",
      isDynamic: true,
      test: /^\/dyn\/[^/]+$/,
      rejects: true,
    };
    const result = await runPagesRequest(
      makeRequest("/start"),
      baseDeps({
        configRewrites: {
          beforeFiles: [],
          afterFiles: [
            { source: "/start", destination: "/dyn/x" },
            { source: "/dyn/:id", destination: "/another" },
          ],
          fallback: [],
        },
        ...makeApp([another, dyn]),
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(200);
    await expect(result.response.text()).resolves.toMatch(/^rendered \/another /);
  });

  it("answers a route miss at the rewritten URL when a resumed rewrite reaches no route", async () => {
    // Next.js keeps the rewritten `parsedUrl` once routing is exhausted, so the
    // 404 renders for the rewrite destination rather than the rejecting page.
    const dyn: TestRoute = {
      pattern: "/dyn/:id",
      isDynamic: true,
      test: /^\/dyn\/[^/]+$/,
      rejects: true,
    };
    const app = makeApp([dyn]);
    const result = await runPagesRequest(
      makeRequest("/dyn/x"),
      baseDeps({
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [{ source: "/dyn/:id", destination: "/still/missing" }],
        },
        ...app,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(result.response.status).toBe(404);
    await expect(result.response.text()).resolves.toBe("missing");
    expect(app.renderPage.mock.calls.map((call) => [call[1].split("?")[0], call[2]])).toEqual([
      ["/dyn/x", { reportNoFallback: true }],
      ["/still/missing", { noFallbackRoutes: ["/dyn/:id"] }],
    ]);
  });

  it("skips a middleware prefetch when the resumed route has getServerSideProps", async () => {
    // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/test/index.test.ts
    // The retried request reaches the final route's prefetch guard (base-server.ts).
    const app = makeApp([
      { ...slug, dataKind: "static" },
      { ...catchAll, dataKind: "server" },
    ]);
    const result = await runPagesRequest(
      makeRequest("/unlisted", { "x-middleware-prefetch": "1" }),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        hasMiddleware: true,
        runMiddleware: makeMiddleware({ continue: true }),
        ...app,
      }),
    );

    expect(result.type).toBe("response");
    if (result.type !== "response") return;
    expect(app.renderPage).toHaveBeenCalledOnce();
    expect(result.response.headers.get(MIDDLEWARE_SKIP_HEADER)).toBe("1");
    expect(result.response.headers.get("x-matched-path")).toBe("/[[...path]]");
    expect(await result.response.json()).toEqual({});
  });

  it("drops the rejecting page's route state when a fallback rewrite serves a file", async () => {
    const state: RouteCacheabilityState = { captureDeadlineAt: Date.now() + 1_000, mode: "admit" };
    const app = makeApp([slug]);
    const renderPage: typeof app.renderPage = vi.fn(async (req, url, opts) => {
      // The page handler starts classifying the route it renders.
      beginRouteCacheability("pages-page", "/:slug");
      return app.renderPage(req, url, opts);
    });
    const serveFilesystemRoute = vi.fn(async (pathname: string) => pathname === "/file.txt");
    const context = { [CACHEABILITY_REQUEST_STATE]: state, waitUntil() {} };
    const result = await runWithExecutionContext(context, () =>
      runPagesRequest(
        makeRequest("/unlisted"),
        baseDeps({
          configRewrites: {
            beforeFiles: [],
            afterFiles: [],
            fallback: [{ source: "/:path*", destination: "/file.txt" }],
          },
          matchPageRoute: app.matchPageRoute,
          renderPage,
          serveFilesystemRoute,
        }),
      ),
    );

    expect(result.type).toBe("handled");
    expect(renderPage).toHaveBeenCalledOnce();
    expect(state.route).toBeUndefined();
  });

  it("leaves a render past a rejecting page to runtime during prerender", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      const resumed = await runPagesRequest(
        makeRequest("/unlisted"),
        baseDeps(makeApp([slug, catchAll])),
      );
      if (resumed.type !== "response") throw new Error("expected a response");
      expect(resumed.response.headers.get("x-vinext-prerender-rewritten")).toBe("1");

      // So are its getStaticProps redirect and `notFound`.
      for (const status of [307, 404]) {
        const terminal = await runPagesRequest(
          makeRequest("/unlisted"),
          baseDeps(makeApp([slug, catchAll], status)),
        );
        if (terminal.type !== "response") throw new Error("expected a response");
        expect(terminal.response.headers.get("x-vinext-prerender-rewritten")).toBe("1");
      }

      // So does a status middleware sets on a continuing response.
      const middlewareForbidden = await runPagesRequest(
        makeRequest("/unlisted"),
        baseDeps({
          ...makeApp([slug, catchAll]),
          runMiddleware: makeMiddleware({ continue: true, status: 403 }),
        }),
      );
      if (middlewareForbidden.type !== "response") throw new Error("expected a response");
      expect(middlewareForbidden.response.status).toBe(403);
      expect(middlewareForbidden.response.headers.get("x-vinext-prerender-rewritten")).toBe("0");

      // Any other status past the rejecting page still reaches the build.
      for (const status of [403, 500]) {
        const failed = await runPagesRequest(
          makeRequest("/unlisted"),
          baseDeps(makeApp([slug, catchAll], status)),
        );
        if (failed.type !== "response") throw new Error("expected a response");
        expect(failed.response.status).toBe(status);
        expect(failed.response.headers.get("x-vinext-prerender-rewritten")).toBe("0");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("resumes a dev render intent past the rejecting page", async () => {
    const result = await runPagesRequest(
      makeRequest("/unlisted"),
      baseDeps({
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [{ source: "/:path*", destination: "/another" }],
        },
        matchPageRoute: (pathname, _request, excluded) =>
          pathname === "/another"
            ? excluded?.has("/another")
              ? null
              : ANOTHER
            : excluded?.has("/:path*")
              ? null
              : excluded
                ? CATCH_ALL
                : SLUG,
      }),
    );
    if (result.type !== "render" || !result.resumeAfterNoFallback) {
      throw new Error("expected a resumable render intent");
    }
    expect(result.renderOptions).toBeUndefined();

    const next = await result.resumeAfterNoFallback("/:slug");
    if (next?.type !== "render") throw new Error("expected a render intent");
    expect(next.resolvedUrl).toBe("/unlisted");
    expect(next.renderOptions).toEqual({ noFallbackRoutes: ["/:slug"] });

    const rewritten = await next.resumeAfterNoFallback?.("/:path*");
    if (rewritten?.type !== "render") throw new Error("expected a render intent");
    expect(rewritten.resolvedUrl).toBe("/another?path=unlisted");
    expect(rewritten.renderOptions).toEqual({ noFallbackRoutes: ["/:slug", "/:path*"] });

    // Fallback rewrites apply once; with nothing left the last 404 answers.
    await expect(rewritten.resumeAfterNoFallback?.("/another")).resolves.toBeNull();
  });
  it("skips a dev middleware prefetch when the resumed route has getServerSideProps", async () => {
    const app = makeApp([
      { ...slug, dataKind: "static" },
      { ...catchAll, dataKind: "server" },
    ]);
    const result = await runPagesRequest(
      makeRequest("/unlisted", { "x-middleware-prefetch": "1" }),
      baseDeps({
        isDataReq: true,
        isDataRequest: true,
        hasMiddleware: true,
        runMiddleware: makeMiddleware({ continue: true }),
        matchPageRoute: app.matchPageRoute,
      }),
    );
    if (result.type !== "render" || !result.resumeAfterNoFallback) {
      throw new Error("expected a resumable render intent");
    }

    const resumed = await result.resumeAfterNoFallback("/:slug");
    if (resumed?.type !== "response") throw new Error("expected a prefetch skip response");
    expect(resumed.response.headers.get(MIDDLEWARE_SKIP_HEADER)).toBe("1");
    expect(await resumed.response.json()).toEqual({});
  });
});

// 19. Credential headers on external rewrites follow the middleware override list
describe("external rewrite credential headers", () => {
  it("forwards credentials when middleware sends no override list", async () => {
    // No `x-middleware-override-headers` means middleware left the request
    // headers alone, so Authorization reaches the external upstream.
    const mockFetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("proxied", { status: 200 }));

    const req = makeRequest("/internal", { Authorization: "Bearer token" });
    const result = await runPagesRequest(
      req,
      baseDeps({
        runMiddleware: makeMiddleware({
          continue: true,
          rewriteUrl: "https://external.com/api",
          responseHeaders: [["x-middleware-request-authorization", "Bearer token"]],
        }),
      }),
    );
    expect(result.type).toBe("response");
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer token");
    mockFetch.mockRestore();
  });

  it("does not forward credentials the middleware deleted from the override list", async () => {
    const mockFetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("proxied", { status: 200 }));

    const req = makeRequest("/internal", { Authorization: "Bearer token", Cookie: "session=abc" });
    const result = await runPagesRequest(
      req,
      baseDeps({
        runMiddleware: makeMiddleware({
          continue: true,
          rewriteUrl: "https://external.com/api",
          responseHeaders: [
            ["x-middleware-override-headers", "x-added"],
            ["x-middleware-request-x-added", "1"],
          ],
        }),
      }),
    );
    expect(result.type).toBe("response");
    const headers = new Headers((mockFetch.mock.calls[0][1] as RequestInit).headers);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("x-added")).toBe("1");
    mockFetch.mockRestore();
  });
});

// 20. wrapMiddlewareWithBasePath: shared adapter helper that re-adds the basePath
// to the middleware request URL. Used by prod-server.ts and the generated worker
// entry (deploy.ts) so middleware sees the original (pre-stripping) URL.
describe("wrapMiddlewareWithBasePath", () => {
  it("passes through unchanged when hadBasePath is false (out-of-basePath request)", async () => {
    const runMiddleware = makeMiddleware({ continue: true });
    const wrapped = wrapMiddlewareWithBasePath(runMiddleware, "/root", false);
    // Out-of-basePath requests stay bare so middleware sees nextUrl.basePath === "" (#1830).
    expect(wrapped).toBe(runMiddleware);
    await wrapped(makeRequest("/dashboard"), null, { isDataRequest: false });
    expect(runMiddleware.mock.calls[0][0].url).toBe("http://localhost/dashboard");
  });

  it("passes through unchanged when basePath is empty", () => {
    const runMiddleware = makeMiddleware({ continue: true });
    expect(wrapMiddlewareWithBasePath(runMiddleware, "", true)).toBe(runMiddleware);
  });

  it("re-adds the basePath to the request URL when hadBasePath is true", async () => {
    const runMiddleware = makeMiddleware({ continue: true });
    const wrapped = wrapMiddlewareWithBasePath(runMiddleware, "/root", true);
    expect(wrapped).not.toBe(runMiddleware);
    const result = await wrapped(makeRequest("/dashboard?q=1", { "x-test": "kept" }), "ctx", {
      isDataRequest: true,
    });
    expect(result.continue).toBe(true);
    const [mwReq, ctx, opts] = runMiddleware.mock.calls[0];
    expect(mwReq.url).toBe("http://localhost/root/dashboard?q=1");
    // Headers, ctx, and opts are forwarded untouched.
    expect(mwReq.headers.get("x-test")).toBe("kept");
    expect(ctx).toBe("ctx");
    expect(opts).toEqual({ isDataRequest: true });
  });

  it("keeps Workers cf metadata on the middleware request", async () => {
    const runMiddleware = makeMiddleware({ continue: true });
    const wrapped = wrapMiddlewareWithBasePath(runMiddleware, "/root", true);
    const cf = { country: "AU" };
    const request = makeRequest("/dashboard", { "cf-connecting-ip": "203.0.113.10" });
    Object.defineProperty(request, "cf", { value: cf, enumerable: true, configurable: true });
    await wrapped(request, null, { isDataRequest: false });
    const [mwReq] = runMiddleware.mock.calls[0];
    expect(Reflect.get(mwReq, "cf")).toBe(cf);
    const middlewareRequest = new NextRequest(mwReq);
    expect(middlewareRequest.ip).toBe("203.0.113.10");
    expect(middlewareRequest.geo?.country).toBe("AU");
  });

  it("re-adds the basePath to a stripped pathname whose first segment equals it", async () => {
    // `/root/root/dashboard` was stripped once to `/root/dashboard`.
    const runMiddleware = makeMiddleware({ continue: true });
    const wrapped = wrapMiddlewareWithBasePath(runMiddleware, "/root", true);
    await wrapped(makeRequest("/root/dashboard"), null, { isDataRequest: false });
    expect(runMiddleware.mock.calls[0][0].url).toBe("http://localhost/root/root/dashboard");
  });

  it("re-adds the basePath to the stripped root as the bare basePath", async () => {
    const runMiddleware = makeMiddleware({ continue: true });
    const wrapped = wrapMiddlewareWithBasePath(runMiddleware, "/root", true);
    await wrapped(makeRequest("/"), null, { isDataRequest: false });
    expect(runMiddleware.mock.calls[0][0].url).toBe("http://localhost/root");
  });
});

// The development policies of early responses go through the CDN adapter, so
// a cacheable provider-specific header that next.config or middleware staged,
// which outranks Cache-Control at the edge, doesn't survive them.
describe("development early responses with CDN-scoped cache headers", () => {
  afterEach(() => setCdnCacheAdapter(new DefaultCdnCacheAdapter()));

  const NEVER_CACHE = "private, no-cache, no-store, max-age=0, must-revalidate";
  const cdnConfigHeaders = [
    {
      source: "/:path*",
      headers: [
        { key: "Cache-Control", value: "public, max-age=3600" },
        { key: "CDN-Cache-Control", value: "public, max-age=3600" },
        { key: "Cloudflare-CDN-Cache-Control", value: "public, max-age=3600" },
      ],
    },
  ];
  const expectNoCdnPolicy = (response: Response): void => {
    expect(response.headers.get("cdn-cache-control")).toBeNull();
    expect(response.headers.get("cloudflare-cdn-cache-control")).toBeNull();
  };

  it("clears them on a 404 outside basePath", async () => {
    setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
    const result = await runPagesRequest(
      makeRequest("/outside"),
      baseDeps({
        isDev: true,
        basePath: "/app",
        hadBasePath: false,
        // Only a `basePath: false` rule matches outside the basePath.
        configHeaders: cdnConfigHeaders.map((rule) => ({ ...rule, basePath: false as const })),
        renderPage: makeRenderPage(),
      }),
    );
    if (result.type !== "response") throw new Error("expected response");
    expect(result.response.status).toBe(404);
    expect(result.response.headers.get("cache-control")).toBe("no-store");
    expectNoCdnPolicy(result.response);
  });

  // The deferred miss is answered before next.config headers are staged, so
  // only middleware's headers reach it.
  it("clears them on a deferred data 404 with middleware", async () => {
    setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
    const result = await runPagesRequest(
      makeRequest("/_next/data/stale/journal.json"),
      baseDeps({
        isDev: true,
        hasMiddleware: true,
        dataNotFoundResponse: new Response("{}", {
          status: 404,
          headers: { "cache-control": "no-store" },
        }),
        isDataReq: true,
        isDataRequest: true,
        runMiddleware: makeMiddleware({
          continue: true,
          responseHeaders: [
            ["cdn-cache-control", "public, max-age=60"],
            ["cloudflare-cdn-cache-control", "public, max-age=60"],
          ],
        }),
      }),
    );
    if (result.type !== "response") throw new Error("expected response");
    expect(result.response.status).toBe(404);
    expect(result.response.headers.get("cache-control")).toBe(NEVER_CACHE);
    expectNoCdnPolicy(result.response);
  });

  it("clears them on a middleware data soft miss", async () => {
    setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
    const result = await runPagesRequest(
      makeRequest("/unknown"),
      baseDeps({
        isDev: true,
        isDataReq: true,
        isDataRequest: true,
        hasMiddleware: true,
        configHeaders: cdnConfigHeaders,
        runMiddleware: makeMiddleware({
          continue: true,
          responseHeaders: new Headers({ "cdn-cache-control": "public, max-age=60" }),
        }),
        matchPageRoute: vi.fn().mockReturnValue(null),
        renderPage: vi.fn(
          async () =>
            new Response("not found", { status: 404, headers: { "cache-control": "no-store" } }),
        ),
      }),
    );
    if (result.type !== "response") throw new Error("expected response");
    expect(await result.response.text()).toBe("{}");
    expect(result.response.headers.get("cache-control")).toBe(NEVER_CACHE);
    expectNoCdnPolicy(result.response);
  });
});

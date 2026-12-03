import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  matchAppRouteRawPathname,
  type AppRoute,
} from "../packages/vinext/src/routing/app-router.js";
import { createAppRscHandler } from "../packages/vinext/src/server/app-rsc-combined-handler.js";
import {
  isFetchForbiddenMethod,
  resolveFetchForbiddenAppRouteMethodResponse,
  type FetchForbiddenAppRouteMatch,
} from "../packages/vinext/src/server/app-route-handler-forbidden-method.js";
import {
  resolvePublicFileUrlPathname,
  publicFileRouteKey,
} from "../packages/vinext/src/utils/public-file-path.js";
import { buildFetchForbiddenRequestUrl } from "../packages/vinext/src/server/fetch-forbidden-method.js";

const ROUTES = new Map<string, FetchForbiddenAppRouteMatch>([
  ["/api/hello", { isDynamic: false, isRouteHandler: true, pattern: "/api/hello" }],
  ["/api/items/42", { isDynamic: true, isRouteHandler: true, pattern: "/api/items/:id" }],
  ["/about", { isDynamic: false, isRouteHandler: false, pattern: "/about" }],
]);

const matchTestAppRoute = (pathname: string): FetchForbiddenAppRouteMatch | null =>
  ROUTES.get(pathname) ?? null;

describe("Fetch-forbidden route-handler method resolution", () => {
  it("recognizes Fetch-forbidden HTTP methods case-insensitively", () => {
    expect(isFetchForbiddenMethod("TRACE")).toBe(true);
    expect(isFetchForbiddenMethod("TRACK")).toBe(true);
    expect(isFetchForbiddenMethod("CONNECT")).toBe(true);
    expect(isFetchForbiddenMethod("trace")).toBe(true);
    expect(isFetchForbiddenMethod("track")).toBe(true);
    expect(isFetchForbiddenMethod("connect")).toBe(true);

    expect(isFetchForbiddenMethod(undefined)).toBe(false);
    expect(isFetchForbiddenMethod("GET")).toBe(false);
    expect(isFetchForbiddenMethod("POST")).toBe(false);
    expect(isFetchForbiddenMethod("DELETE")).toBe(false);
    expect(isFetchForbiddenMethod("PROPFIND")).toBe(false);
    expect(isFetchForbiddenMethod("HEADER")).toBe(false);
  });

  it.each(["TRACE", "TRACK", "CONNECT", "trace", "track", "connect"])(
    "returns 405 with empty body and no Allow header for %s on App Router Route Handlers",
    async (method) => {
      const staticResponse = await resolveFetchForbiddenAppRouteMethodResponse(
        {
          headers: new Headers(),
          method,
          url: "https://example.com/api/hello",
        },
        { matchAppRoute: matchTestAppRoute },
      );

      expect(staticResponse).not.toBeNull();
      expect(staticResponse!.status).toBe(405);
      expect(staticResponse!.headers.get("allow")).toBeNull();
      await expect(staticResponse!.text()).resolves.toBe("");

      const dynamicResponse = await resolveFetchForbiddenAppRouteMethodResponse(
        {
          headers: new Headers(),
          method,
          url: "https://example.com/api/items/42",
        },
        { matchAppRoute: matchTestAppRoute },
      );

      expect(dynamicResponse).not.toBeNull();
      expect(dynamicResponse!.status).toBe(405);
      expect(dynamicResponse!.headers.get("allow")).toBeNull();
      await expect(dynamicResponse!.text()).resolves.toBe("");
    },
  );

  it("applies matching next.config headers without adding Allow", async () => {
    const response = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/hello",
      },
      {
        configHeaders: [
          {
            source: "/api/:path*",
            headers: [
              { key: "x-api", value: "first" },
              { key: "x-api", value: "second" },
              { key: "vary", value: "Origin" },
              { key: "vary", value: "Accept-Encoding" },
              { key: "set-cookie", value: "a=1" },
              { key: "set-cookie", value: "b=2" },
            ],
          },
        ],
        matchAppRoute: matchTestAppRoute,
      },
    );

    expect(response).not.toBeNull();
    expect(response!.status).toBe(405);
    expect(response!.headers.get("allow")).toBeNull();
    expect(response!.headers.get("x-api")).toBe("second");
    expect(response!.headers.get("vary")).toBe("Origin, Accept-Encoding");
    expect(response!.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
  });

  it("respects basePath, basePath: false rewrites, and trailingSlash", async () => {
    const outsideBasePath = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/hello",
      },
      {
        basePath: "/docs",
        matchAppRoute: matchTestAppRoute,
      },
    );
    expect(outsideBasePath).toBeNull();

    const insideBasePath = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACK",
        url: "https://example.com/docs/api/hello",
      },
      {
        basePath: "/docs",
        matchAppRoute: matchTestAppRoute,
      },
    );
    expect(insideBasePath?.status).toBe(405);

    const rewrittenIntoBasePath = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "CONNECT",
        url: "https://example.com/legacy-api",
      },
      {
        basePath: "/docs",
        configRewrites: {
          beforeFiles: [{ source: "/legacy-api", destination: "/docs/api/hello", basePath: false }],
        },
        matchAppRoute: matchTestAppRoute,
      },
    );
    expect(rewrittenIntoBasePath?.status).toBe(405);

    const trailingSlashRedirect = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/hello",
      },
      {
        matchAppRoute: matchTestAppRoute,
        trailingSlash: true,
      },
    );
    expect(trailingSlashRedirect?.status).toBe(308);
    expect(trailingSlashRedirect?.headers.get("location")).toBe("/api/hello/");

    const skippedTrailingSlashRedirect = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/hello",
      },
      {
        matchAppRoute: matchTestAppRoute,
        skipTrailingSlashRedirect: true,
        trailingSlash: true,
      },
    );
    expect(skippedTrailingSlashRedirect?.status).toBe(405);
  });

  it("evaluates beforeFiles, afterFiles, fallback rewrites and skips public files or external rewrites", async () => {
    const afterFilesRewritten = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/alias-after",
      },
      {
        configRewrites: {
          afterFiles: [{ source: "/alias-after", destination: "/api/hello" }],
        },
        matchAppRoute: matchTestAppRoute,
      },
    );
    expect(afterFilesRewritten?.status).toBe(405);

    const fallbackRewritten = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACK",
        url: "https://example.com/alias-fallback",
      },
      {
        configRewrites: {
          fallback: [{ source: "/alias-fallback", destination: "/api/hello" }],
        },
        matchAppRoute: matchTestAppRoute,
      },
    );
    expect(fallbackRewritten?.status).toBe(405);

    const externalRewrite = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/hello",
      },
      {
        configRewrites: {
          beforeFiles: [{ source: "/api/hello", destination: "https://other.example/api" }],
        },
        matchAppRoute: matchTestAppRoute,
      },
    );
    expect(externalRewrite).toBeNull();

    const publicFile = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/hello",
      },
      {
        matchAppRoute: matchTestAppRoute,
        publicFiles: new Set(["/api/hello"]),
      },
    );
    expect(publicFile).toBeNull();
  });

  it("returns null for App Pages, unmatched paths, higher-priority Pages routes, and non-forbidden methods", async () => {
    const appPage = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/about",
      },
      { matchAppRoute: matchTestAppRoute },
    );
    expect(appPage).toBeNull();

    const unmatched = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/missing",
      },
      { matchAppRoute: matchTestAppRoute },
    );
    expect(unmatched).toBeNull();

    const pagesPriority = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/hello",
      },
      {
        hasHigherPriorityPagesRoute: () => true,
        matchAppRoute: matchTestAppRoute,
      },
    );
    expect(pagesPriority).toBeNull();

    for (const method of ["DELETE", "PROPFIND", "HEADER"]) {
      const nonForbidden = await resolveFetchForbiddenAppRouteMethodResponse(
        {
          headers: new Headers(),
          method,
          url: "https://example.com/api/hello",
        },
        { matchAppRoute: matchTestAppRoute },
      );
      expect(nonForbidden).toBeNull();
    }
  });

  it("handles malformed percent-encoding and protocol-relative URLs safely", async () => {
    const malformed = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/%E0%A4%A",
      },
      { matchAppRoute: matchTestAppRoute },
    );
    expect(malformed?.status).toBe(400);

    const protocolRelative = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com//evil.com/api/hello",
      },
      { matchAppRoute: matchTestAppRoute },
    );
    expect(protocolRelative?.status).toBe(308);
    expect(protocolRelative?.headers.get("location")).toBe("/evil.com/api/hello");
  });

  it("short-circuits in createAppRscHandler before Request cloning or handler execution", async () => {
    const dispatchMatchedRouteHandler = vi.fn(async () => new Response("should not execute"));
    const dispatchMatchedPage = vi.fn(async () => new Response("should not execute"));
    const lazyLoadRouteHandler = vi.fn(async () => ({ GET: () => new Response("ok") }));

    const rscHandler = createAppRscHandler({
      basePath: "",
      buildId: "test-build",
      clearRequestContext() {},
      configHeaders: [{ source: "/api/:path*", headers: [{ key: "x-from-config", value: "yes" }] }],
      configRedirects: [],
      configRewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
      dispatchMatchedPage,
      dispatchMatchedRouteHandler,
      draftModeSecret: "test-secret",
      i18nConfig: null,
      isDev: false,
      hasInterceptionId: () => false,
      matchRoute: (pathname) =>
        pathname === "/api/lazy"
          ? {
              params: {},
              route: {
                __loadRouteHandler: lazyLoadRouteHandler,
                isDynamic: false,
                layouts: [],
                page: null,
                params: [],
                pattern: "/api/lazy",
                routeHandler: null,
                routeSegments: ["api", "lazy"],
              },
            }
          : null,
      publicFiles: new Set(),
      registerCacheAdapters() {},
      renderNotFound: async () => null,
      setNavigationContext() {},
      staticParamsMap: {},
      trailingSlash: false,
    });

    for (const method of ["TRACE", "TRACK", "CONNECT"]) {
      const hostLikeRequest = {
        headers: new Headers(),
        method,
        url: "https://example.com/api/lazy",
      } as unknown as Request;
      const response = await rscHandler(hostLikeRequest, { waitUntil() {} });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBeNull();
      expect(response.headers.get("x-from-config")).toBe("yes");
      await expect(response.text()).resolves.toBe("");
    }

    expect(dispatchMatchedRouteHandler).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
    expect(lazyLoadRouteHandler).not.toHaveBeenCalled();
  });

  it("keeps fetch-forbidden-method zero-dependency and config-matchers behind lazy imports and HAS_CONFIG guards", () => {
    const predicateSource = fs.readFileSync(
      path.resolve(import.meta.dirname, "../packages/vinext/src/server/fetch-forbidden-method.ts"),
      "utf-8",
    );
    expect(predicateSource).not.toMatch(/^\s*import\s+(?!type\b)/m);

    const resolverSource = fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        "../packages/vinext/src/server/app-route-handler-forbidden-method.ts",
      ),
      "utf-8",
    );
    expect(resolverSource).not.toMatch(/^\s*import\s+(?!type\b)[^;]*config-matchers/m);
    expect(resolverSource).toContain("HAS_CONFIG_REDIRECTS");
    expect(resolverSource).toContain("HAS_CONFIG_REWRITES");
    expect(resolverSource).toContain("HAS_CONFIG_HEADERS");
  });

  it("matches raw still-encoded pathnames for %2F params, encoded static literals, and public files", async () => {
    const rawAppRoutes = [
      {
        isDynamic: false,
        layouts: [],
        pagePath: null,
        params: [],
        pattern: "/api/hello",
        patternParts: ["api", "hello"],
        routePath: "/app/api/hello/route.ts",
        routeSegments: ["api", "hello"],
        templates: [],
      },
      {
        isDynamic: true,
        layouts: [],
        pagePath: null,
        params: ["id"],
        pattern: "/api/items/:id",
        patternParts: ["api", "items", ":id"],
        routePath: "/app/api/items/[id]/route.ts",
        routeSegments: ["api", "items", "[id]"],
        templates: [],
      },
    ] as unknown as AppRoute[];

    const matchRaw = (candidatePathname: string): FetchForbiddenAppRouteMatch | null => {
      const matched = matchAppRouteRawPathname(candidatePathname, rawAppRoutes);
      if (!matched) return null;
      return {
        isDynamic: matched.route.isDynamic,
        isRouteHandler: matched.route.routePath !== null,
        pattern: matched.route.pattern,
      };
    };

    // %2F inside a dynamic parameter stays a single segment and matches /api/items/:id.
    const encodedSlashDynamic = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/items/a%2Fb",
      },
      { matchAppRoute: matchRaw },
    );
    expect(encodedSlashDynamic?.status).toBe(405);
    expect(encodedSlashDynamic?.headers.get("allow")).toBeNull();
    await expect(encodedSlashDynamic?.text()).resolves.toBe("");

    // Encoded static segment /api/%68ello must NOT match /api/hello or its config rules.
    const encodedStaticAlias = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/%68ello",
      },
      {
        configHeaders: [
          { source: "/api/hello", headers: [{ key: "x-should-not-match", value: "1" }] },
        ],
        matchAppRoute: matchRaw,
      },
    );
    expect(encodedStaticAlias).toBeNull();

    // Public file matching does not double-decode double-encoded segments.
    const publicFiles = new Set([publicFileRouteKey("/a b.txt")]);
    expect(resolvePublicFileUrlPathname("/a%20b.txt")?.routeKey).toBe(
      publicFileRouteKey("/a b.txt"),
    );
    const directPublic = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/a%20b.txt",
      },
      {
        matchAppRoute: () => ({ isDynamic: true, isRouteHandler: true, pattern: "/:slug+" }),
        publicFiles,
      },
    );
    expect(directPublic).toBeNull();

    const doubleEncodedToCatchAll = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/a%2520b.txt",
      },
      {
        matchAppRoute: () => ({ isDynamic: true, isRouteHandler: true, pattern: "/:slug+" }),
        publicFiles,
      },
    );
    expect(doubleEncodedToCatchAll?.status).toBe(405);
  });

  it("clears stale dynamic route matches when afterFiles rewrites to an unmatched path or runs fallback", async () => {
    const dynamicRoutes = new Map<string, FetchForbiddenAppRouteMatch>([
      ["/api/hello", { isDynamic: false, isRouteHandler: true, pattern: "/api/hello" }],
      ["/api/gone", { isDynamic: true, isRouteHandler: true, pattern: "/api/:slug*" }],
      ["/api/to-fallback", { isDynamic: true, isRouteHandler: true, pattern: "/api/:slug*" }],
    ]);

    const unmatchedAfterFiles = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/gone",
      },
      {
        configRewrites: {
          afterFiles: [{ source: "/api/gone", destination: "/no-such-route" }],
        },
        matchAppRoute: (pathname) => dynamicRoutes.get(pathname) ?? null,
      },
    );
    expect(unmatchedAfterFiles).toBeNull();

    const fallbackAfterClearedDynamic = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACK",
        url: "https://example.com/api/to-fallback",
      },
      {
        configRewrites: {
          afterFiles: [{ source: "/api/to-fallback", destination: "/unmatched-interim" }],
          fallback: [{ source: "/unmatched-interim", destination: "/api/hello" }],
        },
        matchAppRoute: (pathname) => dynamicRoutes.get(pathname) ?? null,
      },
    );
    expect(fallbackAfterClearedDynamic?.status).toBe(405);

    const appPageAfterFiles = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "CONNECT",
        url: "https://example.com/docs/api/gone",
      },
      {
        basePath: "/docs",
        configRewrites: {
          afterFiles: [{ source: "/api/gone", destination: "/about" }],
        },
        matchAppRoute: (pathname) =>
          pathname === "/about"
            ? { isDynamic: false, isRouteHandler: false, pattern: "/about" }
            : (dynamicRoutes.get(pathname) ?? null),
      },
    );
    expect(appPageAfterFiles).toBeNull();
  });

  it("applies configRedirects and enforces validateDevRequestOrigin before short-circuiting", async () => {
    const configRedirectResponse = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/hello?from=test",
      },
      {
        configRedirects: [
          {
            destination: "/api/moved",
            permanent: true,
            source: "/api/hello",
          },
        ],
        matchAppRoute: matchTestAppRoute,
      },
    );
    expect(configRedirectResponse?.status).toBe(308);
    expect(configRedirectResponse?.headers.get("location")).toBe("/api/moved?from=test");

    const trailingSlashBeforeRedirect = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/hello",
      },
      {
        configRedirects: [
          {
            destination: "/api/moved",
            permanent: false,
            source: "/api/hello",
          },
        ],
        matchAppRoute: matchTestAppRoute,
        trailingSlash: true,
      },
    );
    expect(trailingSlashBeforeRedirect?.status).toBe(308);
    expect(trailingSlashBeforeRedirect?.headers.get("location")).toBe("/api/hello/");

    const rscHandler = createAppRscHandler({
      basePath: "",
      buildId: "test-build",
      clearRequestContext() {},
      configHeaders: [],
      configRedirects: [],
      configRewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
      dispatchMatchedPage: async () => new Response("unused"),
      dispatchMatchedRouteHandler: async () => new Response("unused"),
      draftModeSecret: "test-secret",
      i18nConfig: null,
      isDev: true,
      hasInterceptionId: () => false,
      matchRoute: (pathname) =>
        pathname === "/api/lazy"
          ? {
              params: {},
              route: {
                isDynamic: false,
                layouts: [],
                page: null,
                params: [],
                pattern: "/api/lazy",
                routeHandler: { GET: () => new Response("ok") },
                routeSegments: ["api", "lazy"],
              },
            }
          : null,
      publicFiles: new Set(),
      registerCacheAdapters() {},
      renderNotFound: async () => null,
      setNavigationContext() {},
      staticParamsMap: {},
      trailingSlash: false,
      validateDevRequestOrigin: () => new Response("Forbidden", { status: 403 }),
    });

    const blockedResponse = await rscHandler(
      {
        headers: new Headers({ origin: "https://evil.example" }),
        method: "TRACE",
        url: "http://localhost:3000/api/lazy",
      } as unknown as Request,
      { waitUntil() {} },
    );
    expect(blockedResponse.status).toBe(403);
  });

  it("handles malformed Host/URL safely and triggers onMatchedRoute only after trailingSlash redirect", async () => {
    expect(buildFetchForbiddenRequestUrl("/api/hello", "http", "bad host:99999")).toBe(
      "http://localhost/api/hello",
    );

    const invalidUrlResponse = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "not-a-valid-url",
      },
      { matchAppRoute: matchTestAppRoute },
    );
    expect(invalidUrlResponse?.status).toBe(400);

    const onMatchedRoute = vi.fn();
    const trailingSlashResponse = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/hello",
      },
      {
        matchAppRoute: matchTestAppRoute,
        onMatchedRoute,
        trailingSlash: true,
      },
    );
    expect(trailingSlashResponse?.status).toBe(308);
    expect(onMatchedRoute).not.toHaveBeenCalled();

    const forbiddenResponse = await resolveFetchForbiddenAppRouteMethodResponse(
      {
        headers: new Headers(),
        method: "TRACE",
        url: "https://example.com/api/hello",
      },
      {
        matchAppRoute: matchTestAppRoute,
        onMatchedRoute,
      },
    );
    expect(forbiddenResponse?.status).toBe(405);
    expect(onMatchedRoute).toHaveBeenCalledWith("/api/hello");
  });
});

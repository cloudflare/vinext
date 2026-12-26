import { describe, expect, it, vi } from "vite-plus/test";
import {
  routeStaticParamSets,
  validateDiscoveredParams,
} from "../packages/vinext/src/build/prerender.js";
import { handleAppPrerenderEndpoint } from "../packages/vinext/src/server/app-prerender-endpoints.js";
import { createAppPrerenderStaticParamsResolver } from "../packages/vinext/src/server/app-prerender-static-params.js";
import { PrerenderPageDataError } from "../packages/vinext/src/server/prerender-error-log.js";
import {
  paramsToJson,
  staticParamsFromJson,
  staticParamsToJson,
  staticPathsFromJson,
} from "../packages/vinext/src/server/prerender-static-params-json.js";
import { getRootParam } from "../packages/vinext/src/shims/root-params.js";

type TestPageRoute = {
  pattern: string;
  module?: {
    getStaticPaths?: (opts: { locales: string[]; defaultLocale: string }) => unknown;
    getStaticProps?: () => unknown;
  };
};

// A page with getStaticPaths needs getStaticProps, or Next.js refuses it.
const getStaticProps = () => ({ props: {} });

describe("App prerender endpoint helpers", () => {
  it("composes layout and page generateStaticParams sources top-down", async () => {
    // Ported from Next.js: test/e2e/app-dir/app-root-params-getters/generate-static-params.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-root-params-getters/generate-static-params.test.ts
    const layoutGenerateStaticParams = vi.fn(() => [
      { lang: "en", locale: "us" },
      { lang: "es", locale: "es" },
    ]);
    const pageGenerateStaticParams = vi.fn(({ params }) => [{ slug: `${params.lang}-post` }]);
    const resolveStaticParams = createAppPrerenderStaticParamsResolver([
      layoutGenerateStaticParams,
      pageGenerateStaticParams,
    ]);

    await expect(resolveStaticParams?.({ params: {} })).resolves.toEqual([
      { lang: "en", locale: "us", slug: "en-post" },
      { lang: "es", locale: "es", slug: "es-post" },
    ]);
    expect(pageGenerateStaticParams).toHaveBeenCalledWith({
      params: { lang: "en", locale: "us" },
    });
    expect(pageGenerateStaticParams).toHaveBeenCalledWith({
      params: { lang: "es", locale: "es" },
    });
  });

  it("filters non-root params from root param scope in resolver while preserving them in params argument", async () => {
    const layoutGenerateStaticParams = vi.fn(() => [{ lang: "en", locale: "us" }]);
    const pageGenerateStaticParams = vi.fn(async ({ params }) => {
      const rootLang = await getRootParam("lang");
      // `locale` is not a root param here, so it is not in the scope.
      expect(() => getRootParam("locale")).toThrow(
        "the `locale` parameter was not provided by a parent `generateStaticParams`",
      );
      return [{ rootLang, slug: `${params.lang}-post` }];
    });
    const resolveStaticParams = createAppPrerenderStaticParamsResolver(
      [layoutGenerateStaticParams, pageGenerateStaticParams],
      ["lang"],
    );

    await expect(resolveStaticParams?.({ params: {} })).resolves.toEqual([
      { lang: "en", locale: "us", rootLang: "en", slug: "en-post" },
    ]);
    expect(pageGenerateStaticParams).toHaveBeenCalledWith({
      params: { lang: "en", locale: "us" },
    });
  });

  it("preserves incoming non-root parent params in the resolver", async () => {
    const first = vi.fn(async ({ params }) => {
      expect(params).toEqual({ lang: "en", category: "docs" });
      expect(await getRootParam("lang")).toBe("en");
      expect(() => getRootParam("category")).toThrow(
        "the `category` parameter was not provided by a parent `generateStaticParams`",
      );
      return [{ slug: `${params.category}-post` }];
    });

    const second = vi.fn(({ params }) => [{ final: params.slug }]);

    const resolve = createAppPrerenderStaticParamsResolver([first, second], ["lang"]);

    await expect(resolve?.({ params: { lang: "en", category: "docs" } })).resolves.toEqual([
      { lang: "en", category: "docs", slug: "docs-post", final: "docs-post" },
    ]);
  });

  it("rejects composed generateStaticParams when a source returns a non-array", async () => {
    const malformedLayoutGenerateStaticParams = vi.fn(() => undefined);
    const pageGenerateStaticParams = vi.fn(() => [{ slug: "unused" }]);
    const resolveStaticParams = createAppPrerenderStaticParamsResolver([
      malformedLayoutGenerateStaticParams,
      pageGenerateStaticParams,
    ]);

    await expect(resolveStaticParams?.({ params: {} })).rejects.toThrow(
      "generateStaticParams must return an array",
    );
    expect(pageGenerateStaticParams).not.toHaveBeenCalled();
  });

  // Next.js rejects malformed output in every mode (build/static-paths/app.ts
  // callGenerateStaticParams), so the endpoint must not report it as [].
  it("fails the static params endpoint on malformed output outside path discovery", async () => {
    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/static-params?pattern=layouts%3A%5Blang%5D"),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: {
          "layouts:[lang]": createAppPrerenderStaticParamsResolver([() => [null]]),
        },
      },
    );

    expect(response?.status).toBe(500);
    await expect(response?.json()).resolves.toEqual({
      error: "Error: generateStaticParams must return an array of objects",
      stack: expect.stringContaining("Error: generateStaticParams must return an array of objects"),
    });
  });

  // Next.js names its work store's route, the page being built, in a root
  // param error (server/request/root-params.ts), not the layout's segment.
  it("names the requested route in a shared layout's root param error", async () => {
    const response = await handleAppPrerenderEndpoint(
      new Request(
        "http://localhost/__vinext/prerender/static-params?" +
          new URLSearchParams({
            pattern: "layouts:[lang]/[locale]",
            route: "/:lang/:locale/other/:slug",
          }),
      ),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        rootParamNamesByPattern: { "/:lang/:locale": ["lang", "locale"] },
        staticParamsMap: {
          "layouts:[lang]/[locale]": createAppPrerenderStaticParamsResolver(
            [
              async () => {
                await getRootParam("lang");
                return [{ lang: "en", locale: "us" }];
              },
            ],
            ["lang", "locale"],
          ),
        },
      },
    );

    expect(response?.status).toBe(500);
    await expect(response?.json()).resolves.toEqual({
      error: expect.stringContaining(
        "Route /[lang]/[locale]/other/[slug] used `import('next/root-params').lang()` inside `generateStaticParams`",
      ),
      stack: expect.any(String),
    });
  });

  // Next.js passes each parent set through a later generateStaticParams that
  // returns no params, and calls it once with `{}` while no parent sets exist
  // (build/static-paths/app.ts generateRouteStaticParams).
  it("passes parents through an empty composed source and calls the next one with no params", async () => {
    const pageGenerateStaticParams = vi.fn(() => [{ slug: "post" }]);
    const resolveStaticParams = createAppPrerenderStaticParamsResolver([
      () => [],
      pageGenerateStaticParams,
    ]);

    await expect(resolveStaticParams?.({ params: { lang: "en" } })).resolves.toEqual([
      { lang: "en", slug: "post" },
    ]);
    expect(pageGenerateStaticParams).toHaveBeenLastCalledWith({ params: { lang: "en" } });

    await expect(resolveStaticParams?.({ params: {} })).resolves.toEqual([{ slug: "post" }]);
    expect(pageGenerateStaticParams).toHaveBeenLastCalledWith({ params: {} });

    await expect(
      createAppPrerenderStaticParamsResolver([() => [], () => []])?.({ params: { lang: "en" } }),
    ).resolves.toEqual([{ lang: "en" }]);
  });

  // Under `output: "export"` and Cache Components, Next.js fails the build on
  // any empty result, so the resolver hands it back for the caller to reject.
  it("returns an empty composed result when the endpoint asks to reject empty results", async () => {
    const pageGenerateStaticParams = vi.fn(() => [{ slug: "post" }]);
    const response = await handleAppPrerenderEndpoint(
      new Request(
        "http://localhost/__vinext/prerender/static-params?pattern=%2F%3Alang%2F%3Aslug" +
          `&parentParams=${encodeURIComponent(JSON.stringify({ lang: "en" }))}&rejectEmptyResults=1`,
      ),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: {
          "/:lang/:slug": createAppPrerenderStaticParamsResolver([
            () => [],
            pageGenerateStaticParams,
          ]),
        },
      },
    );

    await expect(response?.json()).resolves.toEqual([]);
    expect(pageGenerateStaticParams).not.toHaveBeenCalled();
  });

  it("treats lazy missing page generateStaticParams exports as absent", async () => {
    const layoutGenerateStaticParams = vi.fn(() => [{ category: "docs" }]);
    const loadMissingPageModule = vi.fn(async () => ({ default: () => null }));
    const resolveStaticParams = createAppPrerenderStaticParamsResolver([
      layoutGenerateStaticParams,
      { load: loadMissingPageModule },
    ]);

    await expect(resolveStaticParams?.({ params: {} })).resolves.toEqual([{ category: "docs" }]);
    expect(loadMissingPageModule).toHaveBeenCalledTimes(1);

    const resolveMissingOnly = createAppPrerenderStaticParamsResolver([
      { load: loadMissingPageModule },
    ]);
    await expect(resolveMissingOnly?.({ params: {} })).resolves.toBeNull();
  });

  it("falls through for non-prerender requests", async () => {
    const response = await handleAppPrerenderEndpoint(new Request("http://localhost/blog/post"), {
      isPrerenderEnabled: () => true,
      pathname: "/blog/post",
      staticParamsMap: {},
    });

    expect(response).toBeNull();
  });

  it("returns 404 for prerender endpoints outside prerender mode", async () => {
    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/static-params?pattern=/blog/:slug"),
      {
        isPrerenderEnabled: () => false,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: {
          "/blog/:slug": () => [{ slug: "hello" }],
        },
      },
    );

    expect(response?.status).toBe(404);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    await expect(response?.text()).resolves.toBe("This page could not be found");
  });

  it("asks for prerender or warm-up metadata routes by the request's query", async () => {
    const getMetadataRoutePaths = vi.fn(async (request: unknown) => [request]);
    const request = (search: string) =>
      handleAppPrerenderEndpoint(
        new Request(`http://localhost/__vinext/prerender/metadata-routes${search}`),
        {
          getMetadataRoutePaths,
          isPrerenderEnabled: () => true,
          pathname: "/__vinext/prerender/metadata-routes",
          staticParamsMap: {},
        },
      );

    await expect((await request(""))?.json()).resolves.toEqual([
      { enumerateDynamicPaths: true, warm: false },
    ]);
    await expect((await request("?warm=1"))?.json()).resolves.toEqual([
      { enumerateDynamicPaths: true, warm: true },
    ]);
    await expect((await request("?warm=1&dynamicPaths=0"))?.json()).resolves.toEqual([
      { enumerateDynamicPaths: false, warm: true },
    ]);
  });

  it("answers with the error envelope when a thrown value's coercion throws", async () => {
    // String(error) runs user code; its failure must not escape the endpoint.
    const unprintable = {
      toString() {
        throw new Error("toString failed");
      },
    };
    const staticParamsResponse = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/static-params?pattern=/blog/:slug"),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: {
          "/blog/:slug": () => {
            throw unprintable;
          },
        },
      },
    );
    expect(staticParamsResponse?.status).toBe(500);
    await expect(staticParamsResponse?.json()).resolves.toEqual({ error: "[object Object]" });

    // A metadata route's page is kept, even when its generator's error has a
    // `message` getter that throws.
    const badMessage = Object.defineProperty(new Error("boom"), "message", {
      get() {
        throw new Error("message getter failed");
      },
    });
    const metadataResponse = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/metadata-routes"),
      {
        getMetadataRoutePaths: async () => {
          throw new PrerenderPageDataError("/[slug]/icon", badMessage);
        },
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/metadata-routes",
        staticParamsMap: {},
      },
    );
    expect(metadataResponse?.status).toBe(500);
    await expect(metadataResponse?.json()).resolves.toEqual({
      error: "[object Object]",
      page: "/[slug]/icon",
    });
  });

  it("lists no metadata routes for a build without any", async () => {
    // Discovery asks every staged App Worker; page routing would otherwise
    // answer, e.g. with a trailingSlash redirect.
    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/metadata-routes?warm=1"),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/metadata-routes",
        staticParamsMap: {},
      },
    );

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toEqual([]);
  });

  it("calls generateStaticParams with object parent params and serializes the result", async () => {
    const generateStaticParams = vi.fn(({ params }) => [
      { category: params.category, slug: "hello" },
    ]);

    const response = await handleAppPrerenderEndpoint(
      new Request(
        "http://localhost/__vinext/prerender/static-params?pattern=/blog/:slug&parentParams=%7B%22category%22%3A%22docs%22%7D",
      ),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: {
          "/blog/:slug": generateStaticParams,
        },
      },
    );

    expect(generateStaticParams).toHaveBeenCalledWith({
      params: { category: "docs" },
      route: "/blog/:slug",
    });
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    await expect(response?.json()).resolves.toEqual([{ category: "docs", slug: "hello" }]);
  });

  it("names the route in fetch errors while calling generateStaticParams", async () => {
    // Next.js runs generateStaticParams with a work store whose route its
    // fetch errors name ("Invalid revalidate value ... on /blog/[slug]").
    const { getCurrentFetchRoute } =
      await import("../packages/vinext/src/shims/fetch-cache-state.js");
    const { createRequestContext, runWithRequestContext } =
      await import("../packages/vinext/src/shims/unified-request-context.js");
    let route: string | null | undefined;
    const generateStaticParams = vi.fn(() => {
      route = getCurrentFetchRoute();
      return [{ slug: "hello" }];
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      handleAppPrerenderEndpoint(
        new Request("http://localhost/__vinext/prerender/static-params?pattern=/blog/:slug"),
        {
          isPrerenderEnabled: () => true,
          pathname: "/__vinext/prerender/static-params",
          staticParamsMap: { "/blog/:slug": generateStaticParams },
        },
      ),
    );

    expect(response?.status).toBe(200);
    expect(route).toBe("/blog/[slug]");
  });

  it("runs each generator under its segment's fetchCache, as Next.js's work store does", async () => {
    // Next.js starts generateStaticParams with no fetchCache and applies each
    // segment's own before its generator, for it and the ones after it, so a
    // no-store generator's invalid revalidate validates as 0.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/static-paths/app.ts
    const { getFetchCacheState } =
      await import("../packages/vinext/src/shims/fetch-cache-state.js");
    const { setCurrentFetchCacheMode } =
      await import("../packages/vinext/src/shims/fetch-cache.js");
    const { createRequestContext, runWithRequestContext } =
      await import("../packages/vinext/src/shims/unified-request-context.js");
    const modes: Record<string, unknown> = {};
    const resolver = createAppPrerenderStaticParamsResolver([
      {
        load: async () => ({
          fetchCache: "force-no-store",
          generateStaticParams: () => {
            modes.layout = getFetchCacheState().currentFetchCacheMode;
            return [{ category: "docs" }];
          },
        }),
      },
      {
        load: async () => ({
          generateStaticParams: () => {
            modes.page = getFetchCacheState().currentFetchCacheMode;
            return [{ slug: "hello" }];
          },
        }),
      },
    ]);

    const response = await runWithRequestContext(createRequestContext(), () => {
      // A mode left from elsewhere in the request doesn't apply.
      setCurrentFetchCacheMode("force-cache");
      return handleAppPrerenderEndpoint(
        new Request("http://localhost/__vinext/prerender/static-params?pattern=/:category/:slug"),
        {
          isPrerenderEnabled: () => true,
          pathname: "/__vinext/prerender/static-params",
          staticParamsMap: { "/:category/:slug": resolver },
        },
      );
    });

    expect(response?.status).toBe(200);
    expect(modes).toEqual({ layout: "force-no-store", page: "force-no-store" });
  });

  it("starts generateStaticParams without a fetchCache", async () => {
    const { getFetchCacheState } =
      await import("../packages/vinext/src/shims/fetch-cache-state.js");
    const { setCurrentFetchCacheMode } =
      await import("../packages/vinext/src/shims/fetch-cache.js");
    const { createRequestContext, runWithRequestContext } =
      await import("../packages/vinext/src/shims/unified-request-context.js");
    let mode: unknown;
    const resolver = createAppPrerenderStaticParamsResolver([
      {
        load: async () => ({
          generateStaticParams: () => {
            mode = getFetchCacheState().currentFetchCacheMode;
            return [{ slug: "hello" }];
          },
        }),
      },
    ]);

    await runWithRequestContext(createRequestContext(), () => {
      setCurrentFetchCacheMode("force-no-store");
      return handleAppPrerenderEndpoint(
        new Request("http://localhost/__vinext/prerender/static-params?pattern=/blog/:slug"),
        {
          isPrerenderEnabled: () => true,
          pathname: "/__vinext/prerender/static-params",
          staticParamsMap: { "/blog/:slug": resolver },
        },
      );
    });

    expect(mode).toBeNull();
  });

  it("keeps a parent layout generator's fetchCache for a child resolved in its own request", async () => {
    // The build resolves a parent layout's generator in a request of its own.
    // Next.js walks every segment in one work store, so the child generator
    // still runs under the parent's fetchCache. A parent without a generator
    // doesn't set it (generateRouteStaticParams skips that segment).
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/static-paths/app.ts
    const { getFetchCacheState } =
      await import("../packages/vinext/src/shims/fetch-cache-state.js");
    const { createRequestContext, runWithRequestContext } =
      await import("../packages/vinext/src/shims/unified-request-context.js");
    const parentGenerator = vi.fn(() => [{ category: "docs" }]);
    let mode: unknown;
    const resolver = createAppPrerenderStaticParamsResolver(
      [
        {
          load: async () => ({
            generateStaticParams: () => {
              mode = getFetchCacheState().currentFetchCacheMode;
              return [{ slug: "hello" }];
            },
          }),
        },
      ],
      [],
      [
        {
          load: async () => ({
            fetchCache: "force-no-store",
            generateStaticParams: parentGenerator,
          }),
        },
        { load: async () => ({ fetchCache: "force-cache" }) },
      ],
    );

    const response = await runWithRequestContext(createRequestContext(), () =>
      handleAppPrerenderEndpoint(
        new Request(
          `http://localhost/__vinext/prerender/static-params?pattern=/:category/:slug&parentParams=${encodeURIComponent(
            JSON.stringify({ category: "docs" }),
          )}`,
        ),
        {
          isPrerenderEnabled: () => true,
          pathname: "/__vinext/prerender/static-params",
          staticParamsMap: { "/:category/:slug": resolver },
        },
      ),
    );

    expect(response?.status).toBe(200);
    expect(mode).toBe("force-no-store");
    expect(parentGenerator).not.toHaveBeenCalled();
  });

  it("imports lazy generateStaticParams modules outside the generators' work store", async () => {
    // Next.js loads a route's segment modules (collectSegments) before
    // buildAppStaticPaths enters the work store, so a module's top-level
    // fetch isn't validated.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/utils.ts
    const { isInsideWorkStoreScope } =
      await import("../packages/vinext/src/shims/internal/work-store-scope.js");
    const scopes: Record<string, boolean> = {};
    const resolver = createAppPrerenderStaticParamsResolver(
      [
        {
          load: async () => {
            scopes.load = isInsideWorkStoreScope();
            return {
              generateStaticParams: () => {
                scopes.generator = isInsideWorkStoreScope();
                return [{ slug: "hello" }];
              },
            };
          },
        },
      ],
      [],
      [
        {
          load: async () => {
            scopes.parentLoad = isInsideWorkStoreScope();
            return {};
          },
        },
      ],
    );

    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/static-params?pattern=/blog/:slug"),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: { "/blog/:slug": resolver },
      },
    );

    expect(response?.status).toBe(200);
    expect(scopes).toEqual({ generator: true, load: false, parentLoad: false });
  });

  it("seeds root params while calling generateStaticParams", async () => {
    const generateStaticParams = vi.fn(async ({ params }) => [
      { locale: await getRootParam("locale"), slug: params.slug },
    ]);

    const response = await handleAppPrerenderEndpoint(
      new Request(
        "http://localhost/__vinext/prerender/static-params?pattern=/:locale/blog/:slug&parentParams=%7B%22locale%22%3A%22en%22%2C%22slug%22%3A%22hello%22%7D",
      ),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        rootParamNamesByPattern: {
          "/:locale/blog/:slug": ["locale"],
        },
        staticParamsMap: {
          "/:locale/blog/:slug": generateStaticParams,
        },
      },
    );

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toEqual([{ locale: "en", slug: "hello" }]);
    await expect(getRootParam("locale")).resolves.toBeUndefined();
  });

  it("passes empty parent params when static param input is not an object", async () => {
    const generateStaticParams = vi.fn(() => []);

    const response = await handleAppPrerenderEndpoint(
      new Request(
        "http://localhost/__vinext/prerender/static-params?pattern=/blog/:slug&parentParams=5",
      ),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: {
          "/blog/:slug": generateStaticParams,
        },
      },
    );

    expect(generateStaticParams).toHaveBeenCalledWith({ params: {}, route: "/blog/:slug" });
    expect(response?.status).toBe(200);
  });

  it("loads Pages Router routes lazily and calls getStaticPaths", async () => {
    const getStaticPaths = vi.fn(() => ({
      fallback: false,
      paths: [{ params: { id: "first" } }],
    }));
    const pageRoutes: TestPageRoute[] = [
      {
        module: { getStaticPaths, getStaticProps },
        pattern: "/posts/:id",
      },
    ];

    const response = await handleAppPrerenderEndpoint(
      new Request(
        "http://localhost/__vinext/prerender/pages-static-paths?pattern=/posts/:id&locales=%5B%22en%22%5D&defaultLocale=en",
      ),
      {
        isPrerenderEnabled: () => true,
        loadPagesRoutes: async () => pageRoutes,
        pathname: "/__vinext/prerender/pages-static-paths",
        staticParamsMap: {},
      },
    );

    expect(getStaticPaths).toHaveBeenCalledWith({ defaultLocale: "en", locales: ["en"] });
    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toEqual({
      fallback: false,
      paths: [{ params: { id: "first" } }],
    });
  });

  // `next build` rejects a non-dynamic getStaticProps page with getStaticPaths
  // in isPageStatic (build/utils.ts), with that check's wording.
  it("fails a non-dynamic getStaticProps page with getStaticPaths as next build does", async () => {
    const getStaticPaths = vi.fn(() => ({ fallback: false, paths: [] }));
    const pageRoutes: Array<TestPageRoute & { isDynamic: boolean }> = [
      { isDynamic: false, module: { getStaticPaths, getStaticProps }, pattern: "/about" },
    ];

    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/pages-static-paths?pattern=/about"),
      {
        isPrerenderEnabled: () => true,
        loadPagesRoutes: async () => pageRoutes,
        pathname: "/__vinext/prerender/pages-static-paths",
        staticParamsMap: {},
      },
    );

    expect(getStaticPaths).not.toHaveBeenCalled();
    expect(response?.status).toBe(500);
    await expect(response?.json()).resolves.toEqual(
      expect.objectContaining({
        error: expect.stringContaining(
          "getStaticPaths can only be used with dynamic pages, not '/about'.",
        ),
      }),
    );
  });

  // Next.js reads a present undefined optional catch-all as the root path but
  // a missing one as not provided (build/static-paths/pages.ts and app.ts
  // validateParams), so JSON must not drop the key.
  it("keeps a present undefined param through JSON and leaves a missing one out", async () => {
    const pageRoutes: TestPageRoute[] = [
      {
        module: {
          getStaticPaths: () => ({
            fallback: false,
            paths: ["/posts", { params: { slug: undefined }, locale: "fr" }, { params: {} }],
          }),
          getStaticProps,
        },
        pattern: "/posts/:slug*",
      },
    ];
    const pagesResponse = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/pages-static-paths?pattern=/posts/:slug*"),
      {
        isPrerenderEnabled: () => true,
        loadPagesRoutes: async () => pageRoutes,
        pathname: "/__vinext/prerender/pages-static-paths",
        staticParamsMap: {},
      },
    );
    const pagesResult = staticPathsFromJson(await pagesResponse?.json()) as {
      paths: [string, { params: object }, { params: object }];
    };
    expect(pagesResult).toEqual({
      fallback: false,
      paths: ["/posts", { params: { slug: undefined }, locale: "fr" }, { params: {} }],
    });
    expect(pagesResult.paths[1].params).toHaveProperty("slug");
    expect(pagesResult.paths[2].params).not.toHaveProperty("slug");

    const appResponse = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/static-params?pattern=/:locale/:slug*"),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: {
          "/:locale/:slug*": () => [{ locale: "en", slug: undefined }, { locale: "fr" }],
        },
      },
    );
    const appResult = staticParamsFromJson(await appResponse?.json()) as object[];
    expect(appResult).toEqual([{ locale: "en", slug: undefined }, { locale: "fr" }]);
    expect(appResult[0]).toHaveProperty("slug");
    expect(appResult[1]).not.toHaveProperty("slug");
  });

  it("reads every object param value back as an invalid object", async () => {
    // An object is never a valid param value, so Next.js rejects it. Through
    // JSON it must stay an object: not an undefined param (a valid root path)
    // and not whatever its toJSON returns.
    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/static-params?pattern=/:slug*"),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: {
          "/:slug*": () => [
            { slug: { __vinextParam: "undefined" } },
            { slug: { toJSON: () => undefined } },
            { slug: { toJSON: (key: string) => (key === "slug" ? { invalid: true } : "a") } },
          ],
        },
      },
    );
    expect(staticParamsFromJson(await response?.json())).toEqual([
      { slug: {} },
      { slug: {} },
      { slug: {} },
    ]);
  });

  // Next.js 16.2.7 build/static-paths/app.ts: `paramName in params` holds for
  // a function, symbol or bigint value, so validateParams throws "A required
  // parameter (slug) was not provided as a string received <type>". Through
  // JSON the value must keep its type, not be dropped as a missing param.
  for (const [type, value] of [
    ["function", () => "a"],
    ["symbol", Symbol("a")],
    ["bigint", 1n],
  ] as const) {
    it(`reads a ${type} param value back so the build rejects it`, async () => {
      const appResponse = await handleAppPrerenderEndpoint(
        new Request("http://localhost/__vinext/prerender/static-params?pattern=/posts/:slug"),
        {
          isPrerenderEnabled: () => true,
          pathname: "/__vinext/prerender/static-params",
          staticParamsMap: { "/posts/:slug": () => [{ slug: value }] },
        },
      );
      // The build reads the endpoint body as text (build/prerender-paths.ts).
      const sets = staticParamsFromJson(JSON.parse(await appResponse!.text())) as object[];
      expect(sets).toHaveLength(1);
      expect(typeof (sets[0] as { slug: unknown }).slug).toBe(type);
      expect(() => routeStaticParamSets({ pattern: "/posts/:slug" }, sets)).toThrow(
        `A required parameter (slug) was not provided as a string received ${type} in generateStaticParams for /posts/[slug]`,
      );

      const pagesResponse = await handleAppPrerenderEndpoint(
        new Request("http://localhost/__vinext/prerender/pages-static-paths?pattern=/posts/:slug"),
        {
          isPrerenderEnabled: () => true,
          loadPagesRoutes: async () => [
            {
              module: {
                getStaticPaths: () => ({ fallback: false, paths: [{ params: { slug: value } }] }),
                getStaticProps,
              },
              pattern: "/posts/:slug",
            },
          ],
          pathname: "/__vinext/prerender/pages-static-paths",
          staticParamsMap: {},
        },
      );
      const pagesResult = staticPathsFromJson(JSON.parse(await pagesResponse!.text())) as {
        paths: [{ params: object }];
      };
      expect(() =>
        validateDiscoveredParams(pagesResult.paths[0].params, "/posts/:slug", "getStaticPaths"),
      ).toThrow(
        `A required parameter (slug) was not provided as a string received ${type} in getStaticPaths for /posts/[slug]`,
      );
    });
  }

  it("keeps a bigint param's value", () => {
    expect(
      staticParamsFromJson(JSON.parse(JSON.stringify(staticParamsToJson([{ id: 0n }])))),
    ).toEqual([{ id: 0n }]);
  });

  it("reads each getStaticPaths result property once", async () => {
    let reads = 0;
    const result = {
      fallback: false,
      get paths() {
        if (++reads > 1) throw new Error("read twice");
        return [{ params: { slug: undefined } }];
      },
    };
    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/pages-static-paths?pattern=/:slug*"),
      {
        isPrerenderEnabled: () => true,
        loadPagesRoutes: async () => [
          { module: { getStaticPaths: () => result, getStaticProps }, pattern: "/:slug*" },
        ],
        pathname: "/__vinext/prerender/pages-static-paths",
        staticParamsMap: {},
      },
    );
    expect(response?.status).toBe(200);
    expect(staticPathsFromJson(await response?.json())).toEqual({
      fallback: false,
      paths: [{ params: { slug: undefined } }],
    });
  });

  // Next.js passes a layout's own undefined param to the child
  // generateStaticParams (build/static-paths/app.ts generateRouteStaticParams).
  it("passes a parent's own undefined param to generateStaticParams", async () => {
    const generateStaticParams = vi.fn((_input: { params: object }) => []);
    const search = new URLSearchParams({
      pattern: "/:locale/:slug",
      parentParams: JSON.stringify(paramsToJson({ locale: undefined })),
    });
    await handleAppPrerenderEndpoint(
      new Request(`http://localhost/__vinext/prerender/static-params?${search}`),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: { "/:locale/:slug": generateStaticParams },
      },
    );
    expect(generateStaticParams).toHaveBeenCalledWith({
      params: { locale: undefined },
      route: "/:locale/:slug",
    });
    expect(generateStaticParams.mock.calls[0]?.[0]).toHaveProperty("params.locale");
  });

  // Next.js passes a layout's params to the child generateStaticParams as
  // they are, valid or not (build/static-paths/app.ts
  // generateRouteStaticParams), and validateParams then rejects the composed
  // set. A value JSON can't carry reaches the child as one of the same type.
  for (const [type, value] of [
    ["function", () => "en"],
    ["symbol", Symbol("en")],
    ["bigint", 1n],
    ["object", { lang: "en" }],
  ] as const) {
    it(`passes a parent's ${type} param to generateStaticParams`, async () => {
      const generateStaticParams = vi.fn((_input: { params: Record<string, unknown> }) => [
        { slug: "a" },
      ]);
      const parentParams = staticParamsFromJson(
        JSON.parse(JSON.stringify(staticParamsToJson([{ lang: value }]))),
      ) as [Record<string, unknown>];
      const search = new URLSearchParams({
        pattern: "/:lang/:slug",
        parentParams: JSON.stringify(paramsToJson(parentParams[0])),
      });
      const response = await handleAppPrerenderEndpoint(
        new Request(`http://localhost/__vinext/prerender/static-params?${search}`),
        {
          isPrerenderEnabled: () => true,
          pathname: "/__vinext/prerender/static-params",
          staticParamsMap: { "/:lang/:slug": generateStaticParams },
        },
      );
      expect(typeof generateStaticParams.mock.calls[0]?.[0].params.lang).toBe(type);
      const childSets = staticParamsFromJson(JSON.parse(await response!.text())) as object[];
      expect(() =>
        routeStaticParamSets(
          { pattern: "/:lang/:slug" },
          childSets.map((childParams) => ({ ...parentParams[0], ...childParams })),
        ),
      ).toThrow(
        `A required parameter (lang) was not provided as a string received ${type} in generateStaticParams for /[lang]/[slug]`,
      );
    });
  }

  it("returns no content when the requested prerender function is absent", async () => {
    const staticParamsResponse = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/static-params?pattern=/missing"),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: {},
      },
    );
    const pagesResponse = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/pages-static-paths?pattern=/missing"),
      {
        isPrerenderEnabled: () => true,
        loadPagesRoutes: async () => [],
        pathname: "/__vinext/prerender/pages-static-paths",
        staticParamsMap: {},
      },
    );

    expect(staticParamsResponse?.status).toBe(204);
    expect(staticParamsResponse?.headers.get("cache-control")).toBe("no-store");
    await expect(staticParamsResponse?.text()).resolves.toBe("");
    expect(pagesResponse?.status).toBe(204);
    await expect(pagesResponse?.text()).resolves.toBe("");
  });

  // Next.js refuses to render these pages (render.tsx) and never calls their
  // getStaticPaths; `next build` fails for them.
  it("fails a Pages route whose getStaticPaths and getStaticProps don't go together", async () => {
    const getStaticPaths = vi.fn(() => ({ fallback: false, paths: [] }));
    const request = (pattern: string) =>
      handleAppPrerenderEndpoint(
        new Request(`http://localhost/__vinext/prerender/pages-static-paths?pattern=${pattern}`),
        {
          isPrerenderEnabled: () => true,
          loadPagesRoutes: async () => [
            { isDynamic: true, module: { getStaticPaths }, pattern: "/:slug" },
            { isDynamic: true, module: { getStaticProps }, pattern: "/ssg/:id" },
          ],
          pathname: "/__vinext/prerender/pages-static-paths",
          staticParamsMap: {},
        },
      );

    const withoutProps = await request("/:slug");
    expect(withoutProps?.status).toBe(500);
    await expect(withoutProps?.json()).resolves.toEqual({
      error:
        "Error: getStaticPaths was added without a getStaticProps in /[slug]. Without getStaticProps, getStaticPaths does nothing",
      stack: expect.stringContaining(
        "Error: getStaticPaths was added without a getStaticProps in /[slug].",
      ),
    });
    expect(getStaticPaths).not.toHaveBeenCalled();

    const withoutPaths = await request("/ssg/:id");
    expect(withoutPaths?.status).toBe(500);
    await expect(withoutPaths?.json()).resolves.toEqual({
      error:
        "Error: getStaticPaths is required for dynamic SSG pages and is missing for '/ssg/[id]'.\nRead more: https://nextjs.org/docs/messages/invalid-getstaticpaths-value",
      stack: expect.stringContaining(
        "Error: getStaticPaths is required for dynamic SSG pages and is missing for '/ssg/[id]'.",
      ),
    });
  });

  // Without a custom /404, `next build` renders `_error` as the static 404
  // (build/index.ts), so its data methods are checked like a page's. `_error`
  // isn't routable, so it comes from its own loader, not the page routes.
  it("checks the `_error` page from its own loader", async () => {
    const getStaticPaths = vi.fn(() => ({ fallback: false, paths: [] }));
    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/pages-static-paths?pattern=/_error"),
      {
        isPrerenderEnabled: () => true,
        loadPagesErrorPageRoute: async () => ({
          isDynamic: false,
          module: { getStaticPaths },
          pattern: "/_error",
        }),
        loadPagesRoutes: async () => [],
        pathname: "/__vinext/prerender/pages-static-paths",
        staticParamsMap: {},
      },
    );

    expect(response?.status).toBe(500);
    await expect(response?.json()).resolves.toMatchObject({
      error:
        "Error: getStaticPaths is only allowed for dynamic SSG pages and was found on '/_error'.\nRead more: https://nextjs.org/docs/messages/non-dynamic-getstaticpaths-usage",
    });
    expect(getStaticPaths).not.toHaveBeenCalled();
  });

  // `next build` doesn't prerender an edge page, or a page with getInitialProps
  // of its own or a custom `_app`'s (build/index.ts), so getStaticPaths without
  // getStaticProps builds there: only a request for the page throws.
  it("leaves a Pages route without getStaticProps to runtime where next build doesn't prerender it", async () => {
    const getStaticPaths = vi.fn(() => ({ fallback: false, paths: [] }));
    class BaseApp {
      static getInitialProps = () => ({});
      static origGetInitialProps = BaseApp.getInitialProps;
    }
    class InheritingApp extends BaseApp {}
    class CustomApp extends BaseApp {
      static override getInitialProps = () => ({ pageProps: {} });
    }
    const Page = Object.assign(() => null, { getInitialProps: () => ({}) });
    // `next build` tests these exports for truthiness (build/utils.ts).
    const PageWithValue = Object.assign(() => null, { getInitialProps: {} });
    const AppWithValue = Object.assign(() => null, { getInitialProps: {} });
    const request = (pattern: string, appComponent: unknown = null) =>
      handleAppPrerenderEndpoint(
        new Request(`http://localhost/__vinext/prerender/pages-static-paths?pattern=${pattern}`),
        {
          isPrerenderEnabled: () => true,
          loadPagesAppComponent: async () => appComponent,
          loadPagesRoutes: async () => [
            { isDynamic: true, module: { getStaticPaths }, pattern: "/:slug" },
            {
              isDynamic: true,
              module: { config: { runtime: "experimental-edge" }, getStaticPaths },
              pattern: "/edge/:slug",
            },
            {
              isDynamic: true,
              module: { default: Page, getStaticPaths },
              pattern: "/initial-props/:slug",
            },
            {
              isDynamic: true,
              module: { config: { runtime: "experimental-edge" }, getStaticProps },
              pattern: "/edge-ssg/:id",
            },
            {
              isDynamic: true,
              module: { getServerSideProps: {}, getStaticPaths },
              pattern: "/server-value/:slug",
            },
            {
              isDynamic: true,
              module: { default: PageWithValue, getStaticPaths },
              pattern: "/initial-props-value/:slug",
            },
            {
              isDynamic: true,
              // Next.js counts any truthy export (build/utils.ts `!!getStaticProps`).
              module: { config: { runtime: "experimental-edge" }, getStaticProps: {} },
              pattern: "/edge-ssg-value/:id",
            },
          ],
          pathname: "/__vinext/prerender/pages-static-paths",
          staticParamsMap: {},
        },
      );

    for (const [pattern, appComponent] of [
      ["/edge/:slug", null],
      ["/initial-props/:slug", null],
      ["/:slug", CustomApp],
      ["/server-value/:slug", null],
      ["/initial-props-value/:slug", null],
      ["/:slug", AppWithValue],
    ] as const) {
      const response = await request(pattern, appComponent);
      expect(response?.status).toBe(204);
      await expect(response?.text()).resolves.toBe("");
    }
    expect(getStaticPaths).not.toHaveBeenCalled();

    // An `_app` inheriting App.getInitialProps doesn't count, and the edge
    // runtime doesn't exempt a getStaticProps page (build/utils.ts).
    expect((await request("/:slug", InheritingApp))?.status).toBe(500);
    expect((await request("/edge-ssg/:id"))?.status).toBe(500);
    expect((await request("/edge-ssg-value/:id"))?.status).toBe(500);
  });

  it("returns no content when a lazy App route resolves without a generator", async () => {
    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/static-params?pattern=/dynamic/:slug"),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: { "/dynamic/:slug": async () => null },
      },
    );

    expect(response?.status).toBe(204);
    await expect(response?.text()).resolves.toBe("");
  });

  it("returns no content when the Pages Router loader returns a non-route shape", async () => {
    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/pages-static-paths?pattern=/missing"),
      {
        isPrerenderEnabled: () => true,
        loadPagesRoutes: async () => ({ pageRoutes: [] }),
        pathname: "/__vinext/prerender/pages-static-paths",
        staticParamsMap: {},
      },
    );

    expect(response?.status).toBe(204);
    await expect(response?.text()).resolves.toBe("");
  });

  // Every runtime's Pages build, the Node production server's included,
  // answers getStaticPaths requests here.
  it("checks each Pages route on its own and sends a thrown getStaticPaths as the JSON error", async () => {
    const pathname = "/__vinext/prerender/pages-static-paths";
    const getStaticPaths = vi.fn(() => ({ fallback: false, paths: [] }));
    const pageRoutes = [
      // A malformed entry doesn't hide the routes after it.
      { pattern: "/broken/:id", module: "not a module" },
      { pattern: "/posts/:id", module: { getStaticPaths, getStaticProps } },
      {
        pattern: "/throws/:id",
        module: {
          getStaticPaths: () => {
            throw new Error("boom from getStaticPaths");
          },
          getStaticProps,
        },
      },
    ];
    const request = (query: string) =>
      handleAppPrerenderEndpoint(new Request(`http://localhost${pathname}${query}`), {
        isPrerenderEnabled: () => true,
        loadPagesRoutes: async () => pageRoutes,
        pathname,
        staticParamsMap: {},
      });

    const found = await request(`?pattern=/posts/:id&locales=${encodeURIComponent('["en",1]')}`);
    expect(found?.status).toBe(200);
    expect(found?.headers.get("cache-control")).toBe("no-store");
    // Only the string locales reach getStaticPaths.
    expect(getStaticPaths).toHaveBeenCalledWith({ defaultLocale: "", locales: ["en"] });

    const broken = await request("?pattern=/broken/:id");
    expect(broken?.status).toBe(204);

    const missingPattern = await request("");
    expect(missingPattern?.status).toBe(400);
    expect(missingPattern?.headers.get("cache-control")).toBe("no-store");
    await expect(missingPattern?.text()).resolves.toBe("missing pattern");

    const thrown = await request("?pattern=/throws/:id");
    expect(thrown?.status).toBe(500);
    expect(thrown?.headers.get("content-type")).toBe("application/json");
    await expect(thrown?.json()).resolves.toEqual({
      error: "Error: boom from getStaticPaths",
      stack: expect.stringMatching(/^Error: boom from getStaticPaths\n\s+at /),
    });
  });

  it("returns explicit endpoint errors for missing query fields and thrown user functions", async () => {
    const missingPatternResponse = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/static-params"),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: {},
      },
    );
    const thrownResponse = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/static-params?pattern=/blog/:slug"),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: {
          "/blog/:slug": () => {
            throw new Error("boom");
          },
        },
      },
    );

    expect(missingPatternResponse?.status).toBe(400);
    expect(missingPatternResponse?.headers.get("cache-control")).toBe("no-store");
    await expect(missingPatternResponse?.text()).resolves.toBe("missing pattern");
    expect(thrownResponse?.status).toBe(500);
    // A `stack` getter that throws still gets the JSON error envelope.
    const thrownGetterResponse = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/static-params?pattern=/blog/:slug"),
      {
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/static-params",
        staticParamsMap: {
          "/blog/:slug": () => {
            throw Object.defineProperty(new Error("boom"), "stack", {
              get() {
                throw new Error("getter failed");
              },
            });
          },
        },
      },
    );
    expect(thrownGetterResponse?.status).toBe(500);
    await expect(thrownGetterResponse?.json()).resolves.toEqual({ error: "Error: boom" });
    // The stack goes along, so the build prints it as `next build` does.
    await expect(thrownResponse?.json()).resolves.toEqual({
      error: "Error: boom",
      stack: expect.stringMatching(/^Error: boom\n\s+at /),
    });
  });
});

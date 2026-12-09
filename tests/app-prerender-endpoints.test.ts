import { describe, expect, it, vi } from "vite-plus/test";
import {
  routeStaticParamSets,
  validateDiscoveredParams,
} from "../packages/vinext/src/build/prerender.js";
import { handleAppPrerenderEndpoint } from "../packages/vinext/src/server/app-prerender-endpoints.js";
import { createAppPrerenderStaticParamsResolver } from "../packages/vinext/src/server/app-prerender-static-params.js";
import {
  paramsToJson,
  staticParamsFromJson,
  staticParamsToJson,
  staticPathsFromJson,
} from "../packages/vinext/src/server/prerender-static-params-json.js";
import { getRootParam } from "../packages/vinext/src/shims/root-params.js";
import { resolveAppParamMatchingPolicies } from "../packages/vinext/src/server/app-param-matching.js";

type TestPageRoute = {
  pattern: string;
  module?: {
    getStaticPaths?: (opts: { locales: string[]; defaultLocale: string }) => unknown;
  };
};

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
    // The stack comes along for the build to print the user's frame.
    await expect(response?.json()).resolves.toEqual({
      error: "Error: generateStaticParams must return an array of objects",
      stack: expect.stringContaining("generateStaticParams must return an array of objects"),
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
      stack: expect.stringContaining("at getRootParam"),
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

  it("passes concrete Flight bytes to the build-time prefetch hint collector", async () => {
    const collectPrefetchHints = vi.fn(async () => ({
      name: "",
      param: null,
      prefetchHints: 0,
      slots: null,
    }));
    const response = await handleAppPrerenderEndpoint(
      new Request(
        "http://localhost/__vinext/prerender/prefetch-hints?pathname=%2Fblog%2Fhello&pattern=%2Fblog%2F%3Aslug",
        { body: new Uint8Array([1, 2, 3]), method: "POST" },
      ),
      {
        collectPrefetchHints,
        isPrerenderEnabled: () => true,
        pathname: "/__vinext/prerender/prefetch-hints",
        staticParamsMap: {},
      },
    );

    expect(collectPrefetchHints).toHaveBeenCalledWith({
      pathname: "/blog/hello",
      pattern: "/blog/:slug",
      rscData: new Uint8Array([1, 2, 3]),
    });
    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({ name: "", prefetchHints: 0 });
  });

  it("answers 404 for a path the collector does not match, and 400 without its route", async () => {
    const collectPrefetchHints = vi.fn(async () => null);
    const options = {
      collectPrefetchHints,
      isPrerenderEnabled: () => true,
      pathname: "/__vinext/prerender/prefetch-hints",
      staticParamsMap: {},
    };

    const unmatched = await handleAppPrerenderEndpoint(
      new Request(
        "http://localhost/__vinext/prerender/prefetch-hints?pathname=%2Fapi&pattern=%2Fapi",
        { body: new Uint8Array([1]), method: "POST" },
      ),
      options,
    );
    expect(unmatched?.status).toBe(404);

    const missing = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/prefetch-hints", { method: "POST" }),
      options,
    );
    expect(missing?.status).toBe(400);
    expect(collectPrefetchHints).toHaveBeenCalledTimes(1);
  });

  it("keeps the prefetch-hints endpoint closed outside prerendering", async () => {
    const collectPrefetchHints = vi.fn();
    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/prefetch-hints?pathname=%2F&pattern=%2F", {
        body: new Uint8Array([1]),
        method: "POST",
      }),
      {
        collectPrefetchHints,
        isPrerenderEnabled: () => false,
        pathname: "/__vinext/prerender/prefetch-hints",
        staticParamsMap: {},
      },
    );

    expect(response?.status).toBe(404);
    expect(collectPrefetchHints).not.toHaveBeenCalled();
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
        module: { getStaticPaths },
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
          { module: { getStaticPaths: () => result }, pattern: "/:slug*" },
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
    await expect(thrownResponse?.json()).resolves.toEqual({
      error: "Error: boom",
      stack: expect.stringMatching(/^Error: boom\n\s+at /),
    });
  });

  // Ported from Next.js: test/production/app-dir/param-matching-not-found/param-matching-not-found.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/production/app-dir/param-matching-not-found/param-matching-not-found.test.ts
  describe("parameter matching endpoint", () => {
    const page = (segments: string[], mod: Record<string, unknown>) => ({
      layouts: [{}],
      layoutTreePositions: [0],
      page: mod,
      params: segments.filter((segment) => segment.startsWith("[")).map((s) => s.slice(1, -1)),
      pattern: "/" + segments.map((s) => (s.startsWith("[") ? `:${s.slice(1, -1)}` : s)).join("/"),
      routeSegments: segments,
    });

    it("resolves every page route's policy, including routes without one", async () => {
      const ensureRouteLoaded = vi.fn();
      const routes = [
        page(["[lang]", "a"], { unstable_paramMatching: { lang: "not-found" } }),
        page(["[lang]", "b"], {
          async unstable_generateParamMatching() {
            return { lang: "not-found" };
          },
        }),
        page(["blog", "[slug]"], {}),
      ];
      const response = await handleAppPrerenderEndpoint(
        new Request("http://localhost/__vinext/prerender/param-matching"),
        {
          isPrerenderEnabled: () => true,
          pathname: "/__vinext/prerender/param-matching",
          resolveParamMatchingPolicies: () =>
            resolveAppParamMatchingPolicies(routes, { cacheComponents: true, ensureRouteLoaded }),
          staticParamsMap: {},
        },
      );

      expect(ensureRouteLoaded).toHaveBeenCalledTimes(3);
      expect(response?.status).toBe(200);
      await expect(response?.json()).resolves.toEqual({
        "/:lang/a": { lang: "not-found" },
        "/:lang/b": { lang: "not-found" },
        "/blog/:slug": null,
      });
    });

    it("fails on a parameter that is not explicitly closed in every route", async () => {
      const routes = [
        page(["[lang]", "a"], { unstable_paramMatching: { lang: "not-found" } }),
        page(["[lang]", "b"], {}),
      ];
      const response = await handleAppPrerenderEndpoint(
        new Request("http://localhost/__vinext/prerender/param-matching"),
        {
          isPrerenderEnabled: () => true,
          pathname: "/__vinext/prerender/param-matching",
          resolveParamMatchingPolicies: () =>
            resolveAppParamMatchingPolicies(routes, { cacheComponents: true }),
          staticParamsMap: {},
        },
      );

      expect(response?.status).toBe(500);
      const { error } = (await response!.json()) as { error: string };
      expect(error).toContain('Parameter "lang"');
      expect(error).toContain('must explicitly configure "not-found"');
      expect(error).toContain("/:lang/b");
    });

    it("rejects parameter matching exported by a route handler", async () => {
      await expect(
        resolveAppParamMatchingPolicies(
          [
            {
              layouts: [],
              params: ["lang"],
              pattern: "/:lang/api",
              routeHandler: { unstable_paramMatching: { lang: "not-found" } },
              routeSegments: ["[lang]", "api"],
            },
          ],
          { cacheComponents: true },
        ),
      ).rejects.toThrow(
        "cannot export parameter matching. It is only supported in layouts and pages",
      );
    });

    it("returns 404 outside prerender mode", async () => {
      const response = await handleAppPrerenderEndpoint(
        new Request("http://localhost/__vinext/prerender/param-matching"),
        {
          isPrerenderEnabled: () => false,
          pathname: "/__vinext/prerender/param-matching",
          resolveParamMatchingPolicies: async () => ({}),
          staticParamsMap: {},
        },
      );
      expect(response?.status).toBe(404);
    });
  });
});

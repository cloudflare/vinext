import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vite-plus/test";
import { revalidatePath } from "../packages/vinext/src/shims/cache.js";
import { resolveAppPageSpecialError } from "../packages/vinext/src/server/app-page-execution.js";
import {
  assertAppPageStaticParamsNotEmpty,
  buildAppPageElement,
  resolveAppPageActionRerenderTarget,
  resolveAppPageIntercept,
  resolveAppPageInterceptionRerenderTarget,
  isAppPageParamsGenerated,
  resolveAppPageGenerateStaticParamsSources,
  resolveAppPageGeneratedStaticParams,
  resolveAppPageGeneratedStaticParamsFor,
  validateAppPageDynamicParams,
  type GeneratedStaticParamsMemo,
  checkAppPageRouteDynamicParams,
  resolveAppPageClosedParamNames,
  validateAppPageRouteDynamicParams,
} from "../packages/vinext/src/server/app-page-request.js";
import {
  cookies,
  headersContextFromRequest,
  runStaticParamsCheckDetached,
} from "../packages/vinext/src/shims/headers.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import { getRootParam } from "../packages/vinext/src/shims/root-params.js";

describe("app page request helpers", () => {
  it("keeps an on-demand revalidation from refreshing generateStaticParams' cached data", async () => {
    let hits = 0;
    const server = createServer((_request, response) => {
      hits += 1;
      response.end(String(hits));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/slugs`;
    try {
      for (const isOnDemandRevalidate of [false, true]) {
        const response = await runWithRequestContext(
          createRequestContext({ isOnDemandRevalidate }),
          () =>
            runStaticParamsCheckDetached(() =>
              validateAppPageRouteDynamicParams({
                dynamicParamsConfig: false,
                hasGenerateStaticParams: true,
                async generateStaticParams() {
                  await (await fetch(url, { cache: "force-cache" })).text();
                  return [{ slug: "known" }];
                },
                isDynamicRoute: true,
                isProduction: true,
                params: { slug: "unknown" },
                pathname: "/posts/unknown",
                routePattern: "/posts/:slug",
              }),
            ),
        );
        expect(response?.status).toBe(404);
      }
      // Next.js runs generateStaticParams outside the revalidation, so the
      // generator reads its cached fetch.
      expect(hits).toBe(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("runs a route's generateStaticParams with its fetchCache, as Next.js does", async () => {
    let hits = 0;
    const server = createServer((_request, response) => {
      hits += 1;
      response.end(String(hits));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/slugs`;
    try {
      for (let request = 0; request < 2; request++) {
        const response = await runWithRequestContext(createRequestContext(), () =>
          runStaticParamsCheckDetached(() =>
            validateAppPageRouteDynamicParams({
              dynamicParamsConfig: false,
              hasGenerateStaticParams: true,
              fetchCache: "force-no-store",
              async generateStaticParams() {
                await (await fetch(url, { cache: "force-cache" })).text();
                return [{ slug: "known" }];
              },
              isDynamicRoute: true,
              isProduction: true,
              params: { slug: "unknown" },
              pathname: "/posts/unknown",
              routePattern: "/posts/:slug",
            }),
          ),
        );
        expect(response?.status).toBe(404);
      }
      // force-no-store keeps the generator's force-cache fetch out of the cache.
      expect(hits).toBe(2);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // Next.js prerenders a route whose last dynamic segment has no generator
  // only when every generated row has every param. vinext reads only the rows
  // the request's parent params generate, so a miss runs no generator for the
  // other parents.
  it("decides a miss from the rows the request's parent params generate", async () => {
    const ids = vi.fn(async ({ params }: { params: Record<string, unknown> }) =>
      params.slug === "acme" ? [{ id: "1" }] : [],
    );
    const check = (params: { id: string; slug: string }) =>
      runWithRequestContext(createRequestContext(), () =>
        runStaticParamsCheckDetached(() =>
          validateAppPageRouteDynamicParams({
            dynamicParamsConfig: false,
            generateStaticParams: [
              {
                chained: true,
                generateStaticParams: async () => [{ slug: "acme" }, { slug: "other" }],
                parentParamNames: [],
              },
              { chained: true, generateStaticParams: ids, parentParamNames: ["slug"] },
            ],
            hasGenerateStaticParams: false,
            isDynamicRoute: true,
            isProduction: true,
            params,
            pathname: `/club/${params.slug}/pics/${params.id}`,
            routePattern: "/club/:slug/pics/:id",
            routeSegments: ["club", "[slug]", "(group)", "pics", "[id]"],
          }),
        ),
      );

    // `acme`'s rows all have `id`, so its miss is a 404 without running the
    // generator for `other`, whose row lacks `id`.
    expect((await check({ id: "2", slug: "acme" }))?.status).toBe(404);
    expect(ids).toHaveBeenCalledTimes(1);
    expect(ids).toHaveBeenLastCalledWith({ params: { slug: "acme" } });
    // `other` keeps a row without `id`, so its params render.
    expect(await check({ id: "2", slug: "other" })).toBeNull();
  });

  // A route vinext stores only when Next.js prerenders it: every parent's rows
  // have every param. A match confirms that by running the other parents'
  // generators once, reusing the request's results.
  it("confirms every parent's rows have every param for a match", async () => {
    const ids = vi.fn(async ({ params }: { params: Record<string, unknown> }) =>
      params.slug === "acme" ? [{ id: "1" }] : params.slug === "beta" ? [{ id: "3" }] : [],
    );
    const check = (
      params: { id: string; slug: string },
      slugs: readonly Record<string, string>[],
      confirmEveryParamGenerated = true,
    ) =>
      runWithRequestContext(createRequestContext(), () =>
        runStaticParamsCheckDetached(() =>
          checkAppPageRouteDynamicParams({
            confirmEveryParamGenerated,
            dynamicParamsConfig: false,
            generateStaticParams: [
              {
                chained: true,
                generateStaticParams: async () => slugs,
                parentParamNames: [],
              },
              { chained: true, generateStaticParams: ids, parentParamNames: ["slug"] },
            ],
            hasGenerateStaticParams: false,
            isDynamicRoute: true,
            isProduction: true,
            params,
            pathname: `/club/${params.slug}/pics/${params.id}`,
            routePattern: "/club/:slug/pics/:id",
            routeSegments: ["club", "[slug]", "(group)", "pics", "[id]"],
          }),
        ),
      );

    const complete = await check({ id: "1", slug: "acme" }, [{ slug: "acme" }, { slug: "beta" }]);
    expect(complete).toEqual({ response: null, generatesEveryParam: true });
    expect(ids.mock.calls.map(([{ params }]) => params.slug)).toEqual(["acme", "beta"]);

    // `other` generates a row without `id`, so Next.js prerenders nothing.
    ids.mockClear();
    const mixed = await check({ id: "1", slug: "acme" }, [{ slug: "acme" }, { slug: "other" }]);
    expect(mixed).toEqual({ response: null, generatesEveryParam: false });

    // A miss is a 404 from the request's rows alone.
    ids.mockClear();
    const miss = await check({ id: "2", slug: "acme" }, [{ slug: "acme" }, { slug: "beta" }]);
    expect(miss.response?.status).toBe(404);
    expect(miss.generatesEveryParam).toBe(false);
    expect(ids).toHaveBeenCalledTimes(1);

    // Without the option, a match runs only the request's generators.
    ids.mockClear();
    const unconfirmed = await check(
      { id: "1", slug: "acme" },
      [{ slug: "acme" }, { slug: "beta" }],
      false,
    );
    expect(unconfirmed).toEqual({ response: null, generatesEveryParam: false });
    expect(ids).toHaveBeenCalledTimes(1);

    // Another parent's generator failing leaves the match to render uncached.
    ids.mockClear();
    ids.mockImplementation(async ({ params }) => {
      if (params.slug === "beta") throw new Error("beta failed");
      return [{ id: "1" }];
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failed = await check({ id: "1", slug: "acme" }, [{ slug: "acme" }, { slug: "beta" }]);
      expect(failed).toEqual({ response: null, generatesEveryParam: false });
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  // Next.js 16.4.6 runs every slot's generators in one chain, and a parent a
  // later generator returns nothing for passes through without that param
  // (build/static-paths/app.ts `generateRouteStaticParams`, 789-799). A row
  // missing a param means not every param was generated
  // (`hadAllParamsGenerated`, 1122-1124), so no path is built, and with no
  // generator on the last dynamic segment `prerenderedRoutes` stays undefined
  // (1425-1433): the route isn't SSG, has no prerender-manifest entry, and
  // its `fallback: false` never applies (build/index.ts 2710-2721,
  // templates/app-page-runtime.ts 1229-1240). Any params render.
  it("never confirms a route whose parallel route slots export generators", async () => {
    const check = (params: { a: string; b: string }) =>
      runWithRequestContext(createRequestContext(), () =>
        runStaticParamsCheckDetached(() =>
          checkAppPageRouteDynamicParams({
            confirmEveryParamGenerated: true,
            dynamicParamsConfig: false,
            generateStaticParams: [
              {
                generateStaticParams: async () => [{ a: "x" }, { a: "y" }],
                independentChain: 0,
                parentParamNames: [],
              },
              {
                generateStaticParams: async ({ params: parent }) =>
                  parent.a === "x" ? [{ b: "1" }] : [],
                independentChain: 1,
                parentParamNames: ["a"],
              },
            ],
            hasGenerateStaticParams: false,
            isDynamicRoute: true,
            isProduction: true,
            params,
            pathname: `/${params.a}/${params.b}`,
            routePattern: "/:a/:b",
            routeSegments: ["[a]", "[b]"],
          }),
        ),
      );

    expect(await check({ a: "x", b: "1" })).toEqual({
      response: null,
      generatesEveryParam: false,
    });
    // `{ a: "y" }` comes out without `b`, so the route builds no paths and
    // an ungenerated `b` renders too.
    expect(await check({ a: "x", b: "2" })).toEqual({
      response: null,
      generatesEveryParam: false,
    });
  });

  it("decides a miss under a parent no generator gives from every parent's rows", async () => {
    const check = (slugs: string[], otherIds: Record<string, string>[]) => {
      const ids = vi.fn(async ({ params }: { params: Record<string, unknown> }) =>
        params.slug === "acme" ? [{ id: "1" }] : otherIds,
      );
      const response = runWithRequestContext(createRequestContext(), () =>
        runStaticParamsCheckDetached(() =>
          validateAppPageRouteDynamicParams({
            dynamicParamsConfig: false,
            generateStaticParams: [
              {
                chained: true,
                generateStaticParams: async () => slugs.map((slug) => ({ slug })),
                parentParamNames: [],
              },
              { chained: true, generateStaticParams: ids, parentParamNames: ["slug"] },
            ],
            hasGenerateStaticParams: false,
            isDynamicRoute: true,
            isProduction: true,
            params: { id: "1", slug: "zzz" },
            pathname: "/club/zzz/pics/1",
            routePattern: "/club/:slug/pics/:id",
            routeSegments: ["club", "[slug]", "(group)", "pics", "[id]"],
          }),
        ),
      );
      return { ids, response };
    };

    // `other` keeps a row without `id`, so the route renders any params,
    // whichever parent comes first.
    for (const slugs of [
      ["acme", "other"],
      ["other", "acme"],
    ]) {
      const { ids, response } = check(slugs, []);
      expect(await response).toBeNull();
      expect(ids).toHaveBeenCalledTimes(2);
    }
    expect((await check(["acme", "other"], [{ id: "2" }]).response)?.status).toBe(404);
  });

  it("calls only the request's generators when a generated row lacks a param", async () => {
    const regions = vi.fn(async () => [{ region: "EU" }, { region: "US" }]);
    const langs = vi.fn(async () => [{ lang: "en" }]);
    const response = await runWithRequestContext(createRequestContext(), () =>
      runStaticParamsCheckDetached(() =>
        validateAppPageRouteDynamicParams({
          dynamicParamsConfig: false,
          generateStaticParams: [
            { chained: true, generateStaticParams: regions, parentParamNames: [] },
            { chained: true, generateStaticParams: langs, parentParamNames: ["region"] },
          ],
          hasGenerateStaticParams: false,
          isDynamicRoute: true,
          isProduction: true,
          params: { lang: "fr", region: "EU", slug: "post" },
          pathname: "/EU/fr/post",
          routePattern: "/:region/:lang/:slug",
          routeSegments: ["[region]", "[lang]", "[slug]"],
        }),
      ),
    );

    // The rows lack `slug`, so the route renders any params, and `langs`
    // runs for `EU` alone.
    expect(response).toBeNull();
    expect(regions).toHaveBeenCalledTimes(1);
    expect(langs).toHaveBeenCalledTimes(1);
  });

  // Next.js merges every slot's rows into one chain before it checks them.
  it("checks the rows of two slots' generators together", async () => {
    const check = (params: { a: string; b: string }) =>
      runWithRequestContext(createRequestContext(), () =>
        runStaticParamsCheckDetached(() =>
          validateAppPageRouteDynamicParams({
            dynamicParamsConfig: false,
            generateStaticParams: [
              {
                generateStaticParams: async () => [{ a: "x" }],
                independentChain: 0,
                parentParamNames: [],
              },
              {
                generateStaticParams: async () => [{ b: "1" }],
                independentChain: 1,
                parentParamNames: [],
              },
            ],
            hasGenerateStaticParams: false,
            isDynamicRoute: true,
            isProduction: true,
            params,
            pathname: `/${params.a}/${params.b}`,
            routePattern: "/:a/:b",
            routeSegments: ["[a]", "[b]"],
          }),
        ),
      );

    expect(await check({ a: "x", b: "1" })).toBeNull();
    expect((await check({ a: "x", b: "2" }))?.status).toBe(404);
    expect((await check({ a: "y", b: "1" }))?.status).toBe(404);
  });

  it("matches a slot's generated path beside a slot that generates none", async () => {
    const check = (params: { a: string; b: string }) =>
      runWithRequestContext(createRequestContext(), () =>
        runStaticParamsCheckDetached(() =>
          validateAppPageRouteDynamicParams({
            dynamicParamsConfig: false,
            generateStaticParams: [
              {
                generateStaticParams: async () => [{ a: "x", b: "1" }],
                independentChain: 0,
                parentParamNames: [],
              },
              { generateStaticParams: async () => [], independentChain: 1, parentParamNames: [] },
            ],
            hasGenerateStaticParams: false,
            isDynamicRoute: true,
            isProduction: true,
            params,
            pathname: `/${params.a}/${params.b}`,
            routePattern: "/:a/:b",
            routeSegments: ["[a]", "[b]"],
          }),
        ),
      );

    expect(await check({ a: "x", b: "1" })).toBeNull();
    expect((await check({ a: "x", b: "2" }))?.status).toBe(404);
  });

  it("keeps an export's written paths for a revalidate = 0 route", async () => {
    vi.stubEnv("__NEXT_CONFIG_OUTPUT", "export");
    try {
      const response = await runWithRequestContext(createRequestContext(), () =>
        runStaticParamsCheckDetached(() =>
          validateAppPageRouteDynamicParams({
            dynamicParamsConfig: false,
            generateStaticParams: async () => [{ id: "1" }],
            hasGenerateStaticParams: true,
            isDynamicRoute: true,
            isProduction: true,
            params: { id: "2" },
            pathname: "/posts/2",
            revalidateSeconds: 0,
            routePattern: "/posts/:id",
            routeSegments: ["posts", "[id]"],
          }),
        ),
      );
      expect(response?.status).toBe(404);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // A route runs its parallel chains after its children's, out of Next's
  // breadth-first order, so it keeps its tree-wide fetchCache; a breadth-first
  // chain, as an interception's, gives each source its segment's.
  it("gives sources their segment's fetchCache only for a breadth-first chain", () => {
    const generateStaticParams = async () => [];
    const options = {
      layouts: [{ fetchCache: "force-cache", generateStaticParams }],
      page: { fetchCache: "force-no-store", generateStaticParams },
      parallelBranches: [{ page: { fetchCache: "only-cache", generateStaticParams } }],
      routeSegments: ["[slug]"],
    };

    expect(
      resolveAppPageGenerateStaticParamsSources(options).map((source) => source.fetchCache),
    ).toEqual([undefined, undefined, undefined]);
    expect(
      resolveAppPageGenerateStaticParamsSources({
        ...options,
        fetchCachePerSource: true,
      }).map((source) => source.fetchCache),
    ).toEqual(["force-cache", "force-no-store", "only-cache"]);
  });

  it("tags generateStaticParams' fetches with the route's implicit tags, as Next.js does", async () => {
    let hits = 0;
    const server = createServer((_request, response) => {
      hits += 1;
      response.end(String(hits));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/slugs`;
    const check = () =>
      runWithRequestContext(createRequestContext(), () =>
        runStaticParamsCheckDetached(() =>
          validateAppPageRouteDynamicParams({
            dynamicParamsConfig: false,
            hasGenerateStaticParams: true,
            async generateStaticParams() {
              await (await fetch(url, { cache: "force-cache" })).text();
              return [{ slug: "known" }];
            },
            isDynamicRoute: true,
            isProduction: true,
            params: { slug: "unknown" },
            pathname: "/tagged-posts/unknown",
            routePattern: "/tagged-posts/:slug",
            routeSegments: ["tagged-posts", "[slug]"],
          }),
        ),
      );
    try {
      await check();
      revalidatePath("/tagged-posts/[slug]", "page");
      await check();
      // revalidatePath() expires the cached fetch through the page's tag.
      expect(hits).toBe(2);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("returns 404 when dynamicParams=false receives unknown params", async () => {
    const response = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      async generateStaticParams() {
        return [{ slug: "known-post" }];
      },
      isDynamicRoute: true,
      params: { slug: "missing-post" },
    });

    expect(response?.status).toBe(404);
    await expect(response?.text()).resolves.toBe("This page could not be found");
  });

  it("returns 404 when dynamicParams=false has no static params sources", async () => {
    const response = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      generateStaticParams: undefined,
      isDynamicRoute: true,
      params: { slug: "anything" },
    });

    expect(response?.status).toBe(404);
    await expect(response?.text()).resolves.toBe("This page could not be found");
  });

  it.each([
    ["incomplete", () => [{ slug: "public" }]],
    ["non-array", () => null],
  ])("returns 404 when complete static params are required but results are %s", async (_, fn) => {
    const response = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      generateStaticParams: fn,
      isDynamicRoute: true,
      params: { team: "private", slug: "public" },
      requiredParamNames: ["team", "slug"],
    });

    expect(response?.status).toBe(404);
  });

  it.each([undefined, null, false, []])(
    "allows explicit %s for an empty required optional catch-all",
    async (path) => {
      const response = await validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams: () => [{ path }],
        isDynamicRoute: true,
        optionalCatchAllParamNames: ["path"],
        params: {},
        requiredParamNames: ["path"],
      });

      expect(response).toBeNull();
    },
  );

  it("rejects an omitted required optional catch-all", async () => {
    const response = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      generateStaticParams: () => [{}],
      isDynamicRoute: true,
      optionalCatchAllParamNames: ["path"],
      params: {},
      requiredParamNames: ["path"],
    });

    expect(response?.status).toBe(404);
  });

  it("rejects generated params that omit a route param", async () => {
    const response = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      async generateStaticParams() {
        return [{ item: "shoe" }];
      },
      isDynamicRoute: true,
      params: { category: "fashion", item: "shoe" },
    });

    expect(response?.status).toBe(404);
  });

  it("allows canonical encoded App Page params from generateStaticParams", async () => {
    const response = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      async generateStaticParams() {
        return [{ id: "sticks & stones", path: ["a/b", "%61"] }];
      },
      isDynamicRoute: true,
      params: {
        id: "sticks%20%26%20stones",
        path: ["a%2Fb", "%2561"],
      },
    });

    expect(response).toBeNull();
  });

  it("does not treat an encoded delimiter as an alias for a literal static value", async () => {
    const generateStaticParams = async () => [{ id: "a%2Fb" }];

    const encodedLiteral = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      generateStaticParams,
      isDynamicRoute: true,
      params: { id: "a%252Fb" },
    });
    expect(encodedLiteral).toBeNull();

    const delimiterAlias = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      generateStaticParams,
      isDynamicRoute: true,
      params: { id: "a%2Fb" },
    });
    expect(delimiterAlias?.status).toBe(404);
  });

  it("requires every segment generateStaticParams source to allow the params", async () => {
    const layoutGenerateStaticParams = async () => [{ category: "docs" }];
    const pageGenerateStaticParams = async () => [{ slug: "intro" }];

    const response = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      generateStaticParams: [layoutGenerateStaticParams, pageGenerateStaticParams],
      isDynamicRoute: true,
      params: { category: "docs", slug: "missing" },
    });

    expect(response?.status).toBe(404);
  });

  it("passes parent-only params to each generateStaticParams source", async () => {
    const categoryGenerateStaticParams = vi.fn(() => [{ category: "docs" }]);
    const itemGenerateStaticParams = vi.fn(
      ({ params }: { params: Record<string, string | string[]> }) => {
        if (params.category !== "docs" || params.slug !== undefined) {
          return [];
        }
        return [{ slug: "intro" }];
      },
    );

    const response = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      generateStaticParams: resolveAppPageGenerateStaticParamsSources({
        layouts: [null, { generateStaticParams: categoryGenerateStaticParams }],
        layoutTreePositions: [0, 1],
        page: { generateStaticParams: itemGenerateStaticParams },
        routeSegments: ["[category]", "[slug]"],
      }),
      isDynamicRoute: true,
      params: { category: "docs", slug: "intro" },
    });

    expect(response).toBeNull();
    expect(categoryGenerateStaticParams).toHaveBeenCalledWith({ params: {} });
    expect(itemGenerateStaticParams).toHaveBeenCalledWith({ params: { category: "docs" } });
  });

  it("resolves the generated params agreeing with a fallback shell's kept params", async () => {
    const localeGenerateStaticParams = vi.fn(() => [{ locale: "en" }, { locale: "de" }]);
    const slugGenerateStaticParams = vi.fn(({ params }: { params: Record<string, unknown> }) => [
      { slug: `${String(params.locale)}-post` },
    ]);
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [{ generateStaticParams: localeGenerateStaticParams }],
      layoutTreePositions: [1],
      page: { generateStaticParams: slugGenerateStaticParams },
      routeSegments: ["[locale]", "blog", "[slug]"],
    });

    await expect(
      resolveAppPageGeneratedStaticParamsFor({
        generateStaticParams,
        params: { locale: "de" },
        paramNames: ["locale"],
      }),
    ).resolves.toEqual([{ locale: "de", slug: "de-post" }]);
    // Only the kept locale's slugs are generated.
    expect(slugGenerateStaticParams).toHaveBeenCalledTimes(1);
    await expect(
      resolveAppPageGeneratedStaticParamsFor({
        generateStaticParams,
        params: { locale: "fr" },
        paramNames: ["locale"],
      }),
    ).resolves.toEqual([]);
    // A plain generator isn't known to be the route's whole chain.
    await expect(
      resolveAppPageGeneratedStaticParamsFor({
        generateStaticParams: () => [{ locale: "en", slug: "a" }],
        params: {},
        paramNames: [],
      }),
    ).resolves.toBeNull();
  });

  // Next.js runs each generator with its parent params as root params
  // (build/static-paths/app.ts), so a page generator under a [lang] root
  // layout reads the layout's lang. Parameter matching, ensureStatic and the
  // fallback shells resolve generated params through these helpers too.
  it("gives generators their parent params as root params when resolving generated params", async () => {
    const seen: unknown[] = [];
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [{ generateStaticParams: () => [{ lang: "fr" }] }],
      layoutTreePositions: [1],
      page: {
        async generateStaticParams() {
          seen.push(await getRootParam("lang"));
          return [{ slug: "a" }];
        },
      },
      routeSegments: ["[lang]", "[slug]"],
    });

    await expect(
      resolveAppPageGeneratedStaticParams({
        generateStaticParams,
        params: { lang: "fr", slug: "a" },
        rootParamNames: ["lang"],
      }),
    ).resolves.toEqual({ isGenerated: true, staticParams: [{ lang: "fr", slug: "a" }] });
    await expect(
      resolveAppPageGeneratedStaticParamsFor({
        generateStaticParams,
        params: { lang: "fr" },
        paramNames: ["lang"],
        rootParamNames: ["lang"],
      }),
    ).resolves.toEqual([{ lang: "fr", slug: "a" }]);
    expect(seen).toEqual(["fr", "fr"]);
  });

  it("matches a request leaving an optional catch-all out only against an empty generated value", async () => {
    const routeParamNames = { optionalCatchAllParamNames: ["path"], paramNames: ["path"] };
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      page: { generateStaticParams: () => [{ path: ["generated"] }] },
      routeSegments: ["shop", "[[...path]]"],
    });

    await expect(
      resolveAppPageGeneratedStaticParams({ generateStaticParams, params: {}, routeParamNames }),
    ).resolves.toMatchObject({ isGenerated: false });
    // A generator outside the route's chain, as a parallel route's is.
    await expect(
      resolveAppPageGeneratedStaticParams({
        generateStaticParams: () => [{ path: ["generated"] }],
        params: {},
        routeParamNames,
      }),
    ).resolves.toMatchObject({ isGenerated: false });
    expect(isAppPageParamsGenerated({}, [{ path: ["generated"] }], routeParamNames)).toBe(false);
    expect(isAppPageParamsGenerated({}, [{ path: [] }], routeParamNames)).toBe(true);
    expect(
      isAppPageParamsGenerated({ path: ["generated"] }, [{ path: ["generated"] }], routeParamNames),
    ).toBe(true);
  });

  it("calls each generator once per parent across concurrent lookups sharing a memo", async () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    const localeGenerateStaticParams = vi.fn(async () => {
      await settle();
      return [{ locale: "en" }, { locale: "de" }];
    });
    const slugGenerateStaticParams = vi.fn(
      async ({ params }: { params: Record<string, unknown> }) => {
        await settle();
        return [{ slug: `${String(params.locale)}-post` }];
      },
    );
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [{ generateStaticParams: localeGenerateStaticParams }],
      layoutTreePositions: [1],
      page: { generateStaticParams: slugGenerateStaticParams },
      routeSegments: ["[locale]", "blog", "[slug]"],
    });
    const memo: GeneratedStaticParamsMemo = new Map();

    const [request, shell] = await Promise.all([
      resolveAppPageGeneratedStaticParams({
        generateStaticParams,
        memo,
        params: { locale: "de", slug: "de-post" },
      }),
      resolveAppPageGeneratedStaticParamsFor({
        generateStaticParams,
        memo,
        params: { locale: "de" },
        paramNames: ["locale"],
      }),
    ]);

    expect(request?.isGenerated).toBe(true);
    expect(shell).toEqual([{ locale: "de", slug: "de-post" }]);
    expect(localeGenerateStaticParams).toHaveBeenCalledTimes(1);
    expect(slugGenerateStaticParams.mock.calls).toEqual([[{ params: { locale: "de" } }]]);
  });

  it("calls a generator that throws synchronously once across concurrent lookups sharing a memo", async () => {
    const localeGenerateStaticParams = vi.fn((): Record<string, unknown>[] => {
      throw new Error("generator failed");
    });
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [{ generateStaticParams: localeGenerateStaticParams }],
      layoutTreePositions: [1],
      page: { generateStaticParams: () => [{ slug: "post" }] },
      routeSegments: ["[locale]", "blog", "[slug]"],
    });
    const memo: GeneratedStaticParamsMemo = new Map();

    const results = await Promise.allSettled([
      resolveAppPageGeneratedStaticParams({
        generateStaticParams,
        memo,
        params: { locale: "de", slug: "post" },
      }),
      resolveAppPageGeneratedStaticParamsFor({
        generateStaticParams,
        memo,
        params: { locale: "de" },
        paramNames: ["locale"],
      }),
    ]);

    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(localeGenerateStaticParams).toHaveBeenCalledTimes(1);
  });

  it("ignores route groups when finding a layout generateStaticParams boundary", async () => {
    const generateStaticParams = vi.fn(() => [{ region: "SE" }]);
    const response = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      generateStaticParams: resolveAppPageGenerateStaticParamsSources({
        layouts: [null, { generateStaticParams }],
        layoutTreePositions: [0, 2],
        routeSegments: ["[region]", "(default)", "static-prefetch"],
      }),
      isDynamicRoute: true,
      params: { region: "SE" },
    });

    expect(response).toBeNull();
    expect(generateStaticParams).toHaveBeenCalledWith({ params: {} });
  });

  it("chains parent layout params through a route-group layout", async () => {
    const regionGenerateStaticParams = vi.fn(() => [{ region: "EU" }]);
    const languageGenerateStaticParams = vi.fn(
      ({ params }: { params: Record<string, string | string[]> }) =>
        params.region === "EU" ? [{ lang: "En" }] : [],
    );
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [
        null,
        { generateStaticParams: regionGenerateStaticParams },
        { generateStaticParams: languageGenerateStaticParams },
      ],
      layoutTreePositions: [0, 1, 2],
      routeSegments: ["[region]", "(group)", "[lang]"],
    });

    await expect(
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { region: "EU", lang: "En" },
      }),
    ).resolves.toBeNull();
    expect(regionGenerateStaticParams).toHaveBeenCalledWith({ params: {} });
    expect(languageGenerateStaticParams).toHaveBeenCalledWith({ params: { region: "EU" } });

    await expect(
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { region: "EU", lang: "en" },
      }),
    ).resolves.toMatchObject({ status: 404 });
  });

  it("skips child generators for parent params that disagree with the request", async () => {
    const categoryGenerateStaticParams = vi.fn(() =>
      Array.from({ length: 50 }, (_, index) => ({ category: `c${index}` })),
    );
    // Echoing the parent's own value is not a rewrite.
    const slugGenerateStaticParams = vi.fn(
      ({ params }: { params: Record<string, string | string[]> }) => [
        { category: params.category, slug: `${String(params.category)}-post` },
      ],
    );
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [null, { generateStaticParams: categoryGenerateStaticParams }],
      layoutTreePositions: [0, 1],
      page: { generateStaticParams: slugGenerateStaticParams },
      routeSegments: ["[category]", "[slug]"],
    });
    const validate = (category: string, slug: string) =>
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { category, slug },
      });

    await expect(validate("c3", "c3-post")).resolves.toBeNull();
    expect(slugGenerateStaticParams).toHaveBeenCalledTimes(1);
    expect(slugGenerateStaticParams).toHaveBeenCalledWith({ params: { category: "c3" } });

    slugGenerateStaticParams.mockClear();
    await expect(validate("c3", "attacker")).resolves.toMatchObject({ status: 404 });
    expect(slugGenerateStaticParams).toHaveBeenCalledTimes(1);

    slugGenerateStaticParams.mockClear();
    await expect(validate("nope", "x")).resolves.toMatchObject({ status: 404 });
    expect(slugGenerateStaticParams).toHaveBeenCalledTimes(1);
  });

  it("expands every parent when a child generator rewrites parent params", async () => {
    // Next merges each child result over its parent combination, so a child
    // can list a parent value its parent never generated.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/static-paths/app.ts
    const categoryGenerateStaticParams = vi.fn(() => [
      { category: "docs" },
      { category: "guides" },
    ]);
    const slugGenerateStaticParams = vi.fn(() => [
      { category: "docs", slug: "intro" },
      { category: "blog", slug: "hello" },
    ]);
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [null, { generateStaticParams: categoryGenerateStaticParams }],
      layoutTreePositions: [0, 1],
      page: { generateStaticParams: slugGenerateStaticParams },
      routeSegments: ["[category]", "[slug]"],
    });
    const validate = (category: string, slug: string) =>
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { category, slug },
      });

    await expect(validate("blog", "hello")).resolves.toBeNull();
    // The rerun over every parent reuses the results the first pass returned.
    expect(categoryGenerateStaticParams).toHaveBeenCalledTimes(1);
    expect(slugGenerateStaticParams).toHaveBeenCalledTimes(2);
    await expect(validate("docs", "intro")).resolves.toBeNull();
    await expect(validate("guides", "intro")).resolves.toMatchObject({ status: 404 });
  });

  it("expands every combination when a deeper generator rewrites an ancestor param", async () => {
    const langGenerateStaticParams = vi.fn(() => [{ lang: "en" }, { lang: "fr" }]);
    const sectionGenerateStaticParams = vi.fn(
      ({ params }: { params: Record<string, string | string[]> }) => [
        { section: params.lang === "en" ? "a" : "b" },
      ],
    );
    const slugGenerateStaticParams = vi.fn(() => [{ lang: "de", slug: "x" }]);
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [
        null,
        { generateStaticParams: langGenerateStaticParams },
        { generateStaticParams: sectionGenerateStaticParams },
      ],
      layoutTreePositions: [0, 1, 2],
      page: { generateStaticParams: slugGenerateStaticParams },
      routeSegments: ["[lang]", "[section]", "[slug]"],
    });
    const validate = (lang: string, section: string, slug: string) =>
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { lang, section, slug },
      });

    await expect(validate("de", "b", "x")).resolves.toBeNull();
    expect(langGenerateStaticParams).toHaveBeenCalledTimes(1);
    expect(sectionGenerateStaticParams).toHaveBeenCalledTimes(2);
    expect(slugGenerateStaticParams).toHaveBeenCalledTimes(2);
    await expect(validate("de", "a", "x")).resolves.toBeNull();
    await expect(validate("fr", "b", "x")).resolves.toMatchObject({ status: 404 });
    await expect(validate("de", "c", "x")).resolves.toMatchObject({ status: 404 });
  });

  it("runs a child generator once for each duplicate parent row", async () => {
    const categoryGenerateStaticParams = vi.fn(() => [{ category: "docs" }, { category: "docs" }]);
    const slugs = ["intro", "advanced"];
    let slugCalls = 0;
    const slugGenerateStaticParams = vi.fn(() => [{ slug: slugs[slugCalls++ % slugs.length] }]);
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [null, { generateStaticParams: categoryGenerateStaticParams }],
      layoutTreePositions: [0, 1],
      page: { generateStaticParams: slugGenerateStaticParams },
      routeSegments: ["[category]", "[slug]"],
    });

    await expect(
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { category: "docs", slug: "advanced" },
      }),
    ).resolves.toBeNull();
    expect(slugGenerateStaticParams).toHaveBeenCalledTimes(2);
  });

  it("gives parallel slot generators every primary combination", async () => {
    const localeGenerateStaticParams = vi.fn(() => [{ locale: "en" }, { locale: "fr" }]);
    const slugGenerateStaticParams = vi.fn(
      ({ params }: { params: Record<string, string | string[]> }) => [
        { slug: `${String(params.locale)}-main` },
      ],
    );
    const parallelGenerateStaticParams = vi.fn(() => [{ locale: "en" }]);
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [null, { generateStaticParams: localeGenerateStaticParams }],
      layoutTreePositions: [0, 1],
      page: { generateStaticParams: slugGenerateStaticParams },
      parallelBranches: [
        {
          configLayouts: [null, { generateStaticParams: parallelGenerateStaticParams }],
          configLayoutTreePositions: [1, 2],
          paramNames: ["locale", "slug"],
          patternParts: [":locale", "ownership", "stories", ":slug"],
          routeSegments: ["stories", "[slug]"],
        },
      ],
      routePatternParts: [":locale", "ownership", "stories", ":slug"],
      routeSegments: ["[locale]", "ownership", "stories", "[slug]"],
    });

    await expect(
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { locale: "en", slug: "en-main" },
      }),
    ).resolves.toBeNull();
    expect(slugGenerateStaticParams).toHaveBeenCalledTimes(2);
  });

  it("validates chained and parallel branch params independently", async () => {
    const localeGenerateStaticParams = vi.fn(() => [{ locale: "en" }]);
    const slugGenerateStaticParams = vi.fn(() => [{ slug: "static-123" }]);
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [null, { generateStaticParams: localeGenerateStaticParams }],
      layoutTreePositions: [0, 1],
      parallelBranches: [
        {
          configLayouts: [null, { generateStaticParams: slugGenerateStaticParams }],
          configLayoutTreePositions: [1, 2],
          paramNames: ["locale", "slug"],
          patternParts: [":locale", "gsp", "stories", ":slug"],
          routeSegments: ["stories", "[slug]"],
        },
      ],
      routePatternParts: [":locale", "gsp", "stories", ":slug"],
      routeSegments: ["[locale]", "gsp", "stories", "[slug]"],
    });
    const validate = (locale: string, slug: string) =>
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { locale, slug },
      });

    await expect(validate("en", "static-123")).resolves.toBeNull();
    await expect(validate("fr", "static-123")).resolves.toMatchObject({ status: 404 });
    await expect(validate("en", "dynamic-123")).resolves.toMatchObject({ status: 404 });
  });

  it("keeps primary params when a parallel generator omits that key", async () => {
    const localeGenerateStaticParams = vi.fn(() => [{ locale: "en" }]);
    const slugGenerateStaticParams = vi.fn(() => [{ slug: "main" }]);
    const parallelGenerateStaticParams = vi.fn(() => [{ locale: "en" }]);
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [null, { generateStaticParams: localeGenerateStaticParams }],
      layoutTreePositions: [0, 1],
      page: { generateStaticParams: slugGenerateStaticParams },
      parallelBranches: [
        {
          configLayouts: [null, { generateStaticParams: parallelGenerateStaticParams }],
          configLayoutTreePositions: [1, 2],
          paramNames: ["locale", "slug"],
          patternParts: [":locale", "ownership", "stories", ":slug"],
          routeSegments: ["stories", "[slug]"],
        },
      ],
      routePatternParts: [":locale", "ownership", "stories", ":slug"],
      routeSegments: ["[locale]", "ownership", "stories", "[slug]"],
    });
    const validate = (slug: string) =>
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { locale: "en", slug },
      });

    await expect(validate("main")).resolves.toBeNull();
    await expect(validate("other")).resolves.toMatchObject({ status: 404 });
    expect(parallelGenerateStaticParams).toHaveBeenCalledWith({ params: { locale: "en" } });
  });

  it("preserves ownership for each parallel generator result", async () => {
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [null, { generateStaticParams: () => [{ locale: "en" }] }],
      layoutTreePositions: [0, 1],
      page: { generateStaticParams: () => [{ slug: "main" }] },
      parallelBranches: [
        {
          configLayouts: [null, { generateStaticParams: () => [{}, { slug: "parallel" }] }],
          configLayoutTreePositions: [1, 2],
          paramNames: ["locale", "slug"],
          patternParts: [":locale", "ownership", "stories", ":slug"],
          routeSegments: ["stories", "[slug]"],
        },
      ],
      routePatternParts: [":locale", "ownership", "stories", ":slug"],
      routeSegments: ["[locale]", "ownership", "stories", "[slug]"],
    });
    const validate = (slug: string) =>
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { locale: "en", slug },
      });

    await expect(validate("main")).resolves.toBeNull();
    await expect(validate("parallel")).resolves.toBeNull();
    await expect(validate("other")).resolves.toMatchObject({ status: 404 });
  });

  it("preserves primary params when a parallel generator returns no results", async () => {
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [null, { generateStaticParams: () => [{ locale: "en" }] }],
      layoutTreePositions: [0, 1],
      page: { generateStaticParams: () => [{ slug: "main" }] },
      parallelBranches: [
        {
          configLayouts: [null, { generateStaticParams: () => [] }],
          configLayoutTreePositions: [1, 2],
          paramNames: ["locale", "slug"],
          patternParts: [":locale", "empty-ownership", "stories", ":slug"],
          routeSegments: ["stories", "[slug]"],
        },
      ],
      routePatternParts: [":locale", "empty-ownership", "stories", ":slug"],
      routeSegments: ["[locale]", "empty-ownership", "stories", "[slug]"],
    });
    const validate = (slug: string) =>
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { locale: "en", slug },
      });

    await expect(validate("main")).resolves.toBeNull();
    await expect(validate("other")).resolves.toMatchObject({ status: 404 });
  });

  it("rejects a parallel result that omits a param an empty ancestor generator owns", async () => {
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [null, { generateStaticParams: () => [] }],
      layoutTreePositions: [0, 1],
      parallelBranches: [
        {
          page: { generateStaticParams: () => [{ slug: "public" }] },
          paramNames: ["team", "slug"],
          patternParts: [":team", ":slug"],
          routeSegments: ["[slug]"],
        },
      ],
      routePatternParts: [":team", ":slug"],
      routeSegments: ["[team]", "[slug]"],
    });

    await expect(
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { team: "acme", slug: "public" },
      }),
    ).resolves.toMatchObject({ status: 404 });
  });

  it("accepts parallel results that supply the params of an empty primary generator", async () => {
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [null, { generateStaticParams: () => [] }],
      layoutTreePositions: [0, 1],
      parallelBranches: [
        {
          page: { generateStaticParams: () => [{ team: "acme", slug: "public" }] },
          paramNames: ["team", "slug"],
          patternParts: [":team", ":slug"],
          routeSegments: ["[slug]"],
        },
      ],
      routePatternParts: [":team", ":slug"],
      routeSegments: ["[team]", "[slug]"],
    });
    const validate = (team: string) =>
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { team, slug: "public" },
      });

    await expect(validate("acme")).resolves.toBeNull();
    await expect(validate("other")).resolves.toMatchObject({ status: 404 });
  });

  it("feeds each parallel branch's results to the next branch", async () => {
    const slot = (generateStaticParams: () => Record<string, string>[]) => ({
      page: { generateStaticParams },
      paramNames: ["team", "slug"],
      patternParts: [":team", ":slug"],
      routeSegments: ["[slug]"],
    });
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [null, { generateStaticParams: () => [] }],
      layoutTreePositions: [0, 1],
      parallelBranches: [slot(() => [{ team: "acme", slug: "x" }]), slot(() => [{ slug: "x" }])],
      routePatternParts: [":team", ":slug"],
      routeSegments: ["[team]", "[slug]"],
    });
    const validate = (team: string, slug: string) =>
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { team, slug },
      });

    await expect(validate("acme", "x")).resolves.toBeNull();
    await expect(validate("other", "x")).resolves.toMatchObject({ status: 404 });
    await expect(validate("acme", "y")).resolves.toMatchObject({ status: 404 });
  });

  it("chains multiple generators within one parallel branch", async () => {
    const firstGenerateStaticParams = vi.fn(() => [{ slug: "a" }]);
    const secondGenerateStaticParams = vi.fn(() => [{ slug: "b" }]);
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      layouts: [null, { generateStaticParams: () => [{ locale: "en" }] }],
      layoutTreePositions: [0, 1],
      page: { generateStaticParams: () => [{ slug: "main" }] },
      parallelBranches: [
        {
          configLayouts: [null, { generateStaticParams: firstGenerateStaticParams }],
          configLayoutTreePositions: [1, 2],
          page: { generateStaticParams: secondGenerateStaticParams },
          paramNames: ["locale", "slug"],
          patternParts: [":locale", "sequential-ownership", "stories", ":slug"],
          routeSegments: ["stories", "[slug]"],
        },
      ],
      routePatternParts: [":locale", "sequential-ownership", "stories", ":slug"],
      routeSegments: ["[locale]", "sequential-ownership", "stories", "[slug]"],
    });
    const validate = (slug: string) =>
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { locale: "en", slug },
      });

    await expect(validate("b")).resolves.toBeNull();
    await expect(validate("a")).resolves.toMatchObject({ status: 404 });
    await expect(validate("main")).resolves.toMatchObject({ status: 404 });
    expect(firstGenerateStaticParams).toHaveBeenCalledWith({ params: { locale: "en" } });
    expect(secondGenerateStaticParams).toHaveBeenCalledWith({
      params: { locale: "en", slug: "a" },
    });
  });

  it("enforces generateStaticParams from a parallel page", async () => {
    const response = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      generateStaticParams: resolveAppPageGenerateStaticParamsSources({
        parallelBranches: [
          {
            page: { generateStaticParams: () => [{ slug: "static-123" }] },
            paramNames: ["locale", "slug"],
            patternParts: [":locale", "gsp", "stories", ":slug"],
            routeSegments: ["stories", "[slug]"],
          },
        ],
        routePatternParts: [":locale", "gsp", "stories", ":slug"],
        routeSegments: ["[locale]", "gsp", "stories", "[slug]"],
      }),
      isDynamicRoute: true,
      params: { locale: "en", slug: "dynamic-123" },
    });

    expect(response?.status).toBe(404);
  });

  it("remaps parallel page params before validating generateStaticParams", async () => {
    const generateStaticParams = vi.fn(() => [{ name: "post" }]);
    const response = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      generateStaticParams: resolveAppPageGenerateStaticParamsSources({
        parallelBranches: [
          {
            page: { generateStaticParams },
            paramNames: ["name"],
            patternParts: [":name"],
            routeSegments: ["[name]"],
          },
        ],
        routePatternParts: [":id"],
        routeSegments: ["[id]"],
      }),
      isDynamicRoute: true,
      params: { id: "post" },
    });

    expect(response).toBeNull();
    expect(generateStaticParams).toHaveBeenCalledWith({ params: {} });
  });

  it("collects generateStaticParams from active parallel layouts", async () => {
    const rootLayoutGenerateStaticParams = vi.fn(() => [{ locale: "en" }]);
    const nestedLayoutGenerateStaticParams = vi.fn(() => [{ slug: "static-123" }]);
    const generateStaticParams = resolveAppPageGenerateStaticParamsSources({
      parallelBranches: [
        {
          layout: { generateStaticParams: rootLayoutGenerateStaticParams },
          configLayouts: [null, { generateStaticParams: nestedLayoutGenerateStaticParams }],
          configLayoutTreePositions: [1, 2],
          paramNames: ["locale", "slug"],
          patternParts: [":locale", "gsp", "stories", ":slug"],
          routeSegments: ["stories", "[slug]"],
        },
      ],
      routePatternParts: [":locale", "gsp", "stories", ":slug"],
      routeSegments: ["[locale]", "gsp", "stories", "[slug]"],
    });
    const validate = (slug: string) =>
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams,
        isDynamicRoute: true,
        params: { locale: "en", slug },
      });

    await expect(validate("static-123")).resolves.toBeNull();
    await expect(validate("dynamic-123")).resolves.toMatchObject({ status: 404 });
    expect(rootLayoutGenerateStaticParams).toHaveBeenCalledWith({ params: { locale: "en" } });
    expect(nestedLayoutGenerateStaticParams).toHaveBeenCalledWith({ params: { locale: "en" } });
  });

  // Ported from Next.js: packages/next/src/build/static-paths/app.test.ts
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/static-paths/app.test.ts
  it("throws when generateStaticParams throws", async () => {
    const error = new Error("boom");

    await expect(
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        async generateStaticParams() {
          throw error;
        },
        isDynamicRoute: true,
        params: { slug: "post" },
      }),
    ).rejects.toThrow(error);
  });

  // Ported from Next.js: packages/next/src/build/static-paths/app.test.ts
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/static-paths/app.test.ts
  it("throws when generateStaticParams rejects", async () => {
    const error = new Error("async boom");

    await expect(
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        async generateStaticParams() {
          return Promise.reject(error);
        },
        isDynamicRoute: true,
        params: { slug: "post" },
      }),
    ).rejects.toThrow(error);
  });

  // Ported from Next.js: packages/next/src/build/static-paths/app.test.ts
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/static-paths/app.test.ts
  it("does not check remaining sources when an earlier generateStaticParams source throws", async () => {
    const throwsSource = vi.fn(() => {
      throw new Error("source 1 failed");
    });
    const rejectsSource = vi.fn(async () => [{ slug: "other" }]);

    await expect(
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams: [throwsSource, rejectsSource],
        isDynamicRoute: true,
        params: { slug: "target" },
      }),
    ).rejects.toThrow("source 1 failed");

    expect(throwsSource).toHaveBeenCalledTimes(1);
    expect(rejectsSource).not.toHaveBeenCalled();
  });

  it("returns 404 when generateStaticParams excludes the requested params", async () => {
    const response = await validateAppPageDynamicParams({
      enforceStaticParamsOnly: true,
      generateStaticParams: async () => [{ slug: "other" }],
      isDynamicRoute: true,
      params: { slug: "target" },
    });

    expect(response?.status).toBe(404);
  });

  it("renders intercepted source routes on RSC navigations", async () => {
    const setNavigationContext = vi.fn();
    const buildPageElementMock = vi.fn(async () => ({ type: "intercept-element" }));
    const renderInterceptResponse = vi.fn(async () => new Response("intercepted"));
    const currentRoute = { params: ["id"], pattern: "/photos/[id]" };
    const sourceRoute = { params: ["locale", "tab"], pattern: "/[locale]/feed/[tab]" };

    const result = await resolveAppPageIntercept({
      buildPageElement: buildPageElementMock,
      cleanPathname: "/photos/123",
      currentRoute,
      findIntercept() {
        return {
          matchedParams: { locale: "en", id: "123" },
          sourceMatchedParams: { locale: "en", tab: "recent" },
          page: { default: "modal-page" },
          slotKey: "modal@app/feed/@modal",
          sourceRouteIndex: 0,
        };
      },
      getRouteParamNames(route) {
        return route.params;
      },
      getSourceRoute() {
        return sourceRoute;
      },
      isRscRequest: true,
      resolveNavigationParams(_route, params) {
        return { ...params, catchAll: ["photos", "123"] };
      },
      renderInterceptResponse,
      searchParams: new URLSearchParams("from=feed"),
      setNavigationContext,
      toInterceptOpts(intercept) {
        return {
          interceptPage: intercept.page,
          interceptParams: intercept.matchedParams,
          interceptSlotKey: intercept.slotKey,
        };
      },
    });

    expect(result.interceptOpts).toBeUndefined();
    expect(result.response).toBeInstanceOf(Response);
    expect(setNavigationContext).toHaveBeenCalledWith({
      params: {
        locale: "en",
        tab: "recent",
        id: "123",
        catchAll: ["photos", "123"],
      },
      pathname: "/photos/123",
      searchParams: new URLSearchParams("from=feed"),
    });
    expect(buildPageElementMock).toHaveBeenCalledWith(
      sourceRoute,
      { locale: "en", tab: "recent" },
      {
        interceptPage: { default: "modal-page" },
        interceptParams: { locale: "en", id: "123" },
        interceptSlotKey: "modal@app/feed/@modal",
        // The source route renders only the intercepting tree.
        rendersInterceptionSource: true,
      },
      new URLSearchParams("from=feed"),
    );
    expect(renderInterceptResponse).toHaveBeenCalledTimes(1);
    // The response carries the same params for the client's useParams().
    expect(renderInterceptResponse).toHaveBeenCalledWith(
      sourceRoute,
      { type: "intercept-element" },
      { locale: "en", tab: "recent", id: "123", catchAll: ["photos", "123"] },
    );
  });

  it("returns intercept opts when the source route is the current route", async () => {
    const currentRoute = { params: ["id"], pattern: "/photos/[id]" };

    const result = await resolveAppPageIntercept({
      async buildPageElement() {
        throw new Error("should not build a separate intercept element");
      },
      cleanPathname: "/photos/123",
      currentRoute,
      findIntercept() {
        return {
          matchedParams: { id: "123" },
          page: { default: "modal-page" },
          slotKey: "modal@app/feed/@modal",
          sourceRouteIndex: 0,
        };
      },
      getRouteParamNames(route) {
        return route.params;
      },
      getSourceRoute() {
        return currentRoute;
      },
      isRscRequest: true,
      resolveNavigationParams(_route, params) {
        return params;
      },
      async renderInterceptResponse() {
        throw new Error("should not render a separate intercept response");
      },
      searchParams: new URLSearchParams(),
      setNavigationContext() {},
      toInterceptOpts(intercept) {
        return {
          interceptPage: intercept.page,
          interceptParams: intercept.matchedParams,
          interceptSlotKey: intercept.slotKey,
        };
      },
    });

    expect(result.response).toBeNull();
    expect(result.interceptOpts).toEqual({
      interceptPage: { default: "modal-page" },
      interceptParams: { id: "123" },
      interceptSlotKey: "modal@app/feed/@modal",
      rendersInterceptionSource: true,
    });
  });

  it("returns special-error responses from page builds", async () => {
    const result = await buildAppPageElement({
      async buildPageElement() {
        throw { digest: "NEXT_REDIRECT;replace;%2Ftarget;308" };
      },
      async renderErrorBoundaryPage() {
        throw new Error("should not render boundary for special errors");
      },
      async renderSpecialError(specialError) {
        return new Response(`${specialError.kind}:${specialError.statusCode}`);
      },
      resolveSpecialError: resolveAppPageSpecialError,
    });

    expect(result.element).toBeNull();
    await expect(result.response?.text()).resolves.toBe("redirect:308");
  });

  it("falls back to error boundaries for non-special build failures", async () => {
    const boundaryResponse = new Response("boundary", { status: 200 });

    const result = await buildAppPageElement({
      async buildPageElement() {
        throw new Error("boom");
      },
      async renderErrorBoundaryPage(error) {
        expect(error).toBeInstanceOf(Error);
        return boundaryResponse;
      },
      async renderSpecialError() {
        throw new Error("should not handle as a special error");
      },
      resolveSpecialError: resolveAppPageSpecialError,
    });

    expect(result.element).toBeNull();
    expect(result.response).toBe(boundaryResponse);
  });
});

describe("resolveAppPageInterceptionRerenderTarget intercept loading", () => {
  const sourceRoute = { params: [], pattern: "/feed" };
  const currentRoute = { params: ["id"], pattern: "/photos/[id]" };

  const toInterceptOpts = (intercept: {
    matchedParams: Record<string, string | string[]>;
    page: unknown;
    slotKey: string;
  }) => ({
    interceptPage: intercept.page,
    interceptParams: intercept.matchedParams,
    interceptSlotKey: intercept.slotKey,
  });

  it("returns the source route, params, navigation params, and intercept options", async () => {
    const matchedParams = { id: "123" };
    const intercept = {
      matchedParams,
      page: { default: "modal-page" },
      slotKey: "modal@app/feed/@modal",
      sourceRouteIndex: 0,
    };

    const result = await resolveAppPageInterceptionRerenderTarget({
      cleanPathname: "/photos/123",
      currentParams: matchedParams,
      currentRoute,
      findIntercept: () => intercept,
      getRouteParamNames: (route) => route.params,
      getSourceRoute: () => sourceRoute,
      isRscRequest: true,
      toInterceptOpts,
    });

    expect(result.route).toBe(sourceRoute);
    expect(result.navigationParams).toEqual(matchedParams);
    // sourceParams keeps only the params declared by the source route.
    // /feed has no dynamic params, so the slice is empty.
    expect(result.params).toEqual({});
    expect(result.interceptOpts).toEqual({
      ...toInterceptOpts(intercept),
      rendersInterceptionSource: true,
    });
  });

  it("deduplicates concurrent intercept page and layout loads", async () => {
    const interceptPage = { default: "modal-page" };
    const interceptLayout = { default: "modal-layout" };
    const __pageLoader = vi.fn(async () => interceptPage);
    const __loadInterceptLayout = vi.fn(async () => interceptLayout);
    const sharedLoadState = {
      page: null as unknown,
      pageLoading: null as Promise<unknown> | null,
      interceptLayoutsLoading: null as Promise<readonly unknown[]> | null,
    };
    const intercept = {
      interceptLayouts: [null],
      __loadInterceptLayouts: [__loadInterceptLayout],
      matchedParams: { id: "123" },
      page: null,
      __pageLoader,
      __loadState: sharedLoadState,
      slotKey: "modal@app/feed/@modal",
      sourceRouteIndex: 0,
    };
    const options = {
      cleanPathname: "/photos/123",
      currentParams: { id: "123" },
      currentRoute,
      findIntercept: () => ({ ...intercept, page: sharedLoadState.page }),
      getRouteParamNames: (route: { params: string[] }) => route.params,
      getSourceRoute: () => sourceRoute,
      isRscRequest: true,
      toInterceptOpts,
    };

    await Promise.all([
      resolveAppPageInterceptionRerenderTarget(options),
      resolveAppPageInterceptionRerenderTarget(options),
    ]);

    expect(__pageLoader).toHaveBeenCalledTimes(1);
    expect(__loadInterceptLayout).toHaveBeenCalledTimes(1);
    expect(sharedLoadState.page).toBe(interceptPage);
    expect(intercept.interceptLayouts).toEqual([interceptLayout]);
  });

  it("evaluates intercept page and not-found modules outside the request context", async () => {
    // Intercept modules are cached on the intercept for the isolate's lifetime
    // just like route modules, so the first navigation that matches an
    // intercept must not be able to leak into their module scope.
    const reads: Record<string, string> = {};
    const readCookieAtModuleScope = (label: string) => async () => {
      reads[label] = await cookies().then(
        (jar) => `read:${jar.get("session")?.value ?? "none"}`,
        () => "rejected-no-request-context",
      );
      return { default: label };
    };
    const intercept = {
      interceptLayouts: [null],
      __loadInterceptLayouts: [readCookieAtModuleScope("layout")],
      matchedParams: { id: "123" },
      page: null,
      __pageLoader: readCookieAtModuleScope("page"),
      notFound: null,
      __loadNotFound: readCookieAtModuleScope("notFound"),
      slotKey: "modal@app/feed/@modal",
      sourceRouteIndex: 0,
    };
    const request = new Request("https://example.com/photos/123", {
      headers: { cookie: "session=victim-secret" },
    });
    const requestContext = createRequestContext({
      headersContext: headersContextFromRequest(request),
    });

    const liveCookie = await runWithRequestContext(requestContext, async () => {
      const live = (await cookies()).get("session")?.value;
      await resolveAppPageInterceptionRerenderTarget({
        cleanPathname: "/photos/123",
        currentParams: { id: "123" },
        currentRoute,
        findIntercept: () => intercept,
        getRouteParamNames: (route: { params: string[] }) => route.params,
        getSourceRoute: () => sourceRoute,
        isRscRequest: true,
        toInterceptOpts,
      });
      return live;
    });

    expect(liveCookie).toBe("victim-secret");
    expect(reads).toEqual({
      page: "rejected-no-request-context",
      notFound: "rejected-no-request-context",
      layout: "rejected-no-request-context",
    });
  });

  it("slices source params down to the source route's declared params", async () => {
    const categorySourceRoute = { params: ["category"], pattern: "/feed/[category]" };
    const matchedParams = { category: "nature", id: "123" };

    const result = await resolveAppPageInterceptionRerenderTarget({
      cleanPathname: "/photos/123",
      currentParams: matchedParams,
      currentRoute,
      findIntercept: () => ({
        matchedParams,
        sourceMatchedParams: { category: "nature", tab: "recent" },
        page: { default: "modal-page" },
        slotKey: "modal@app/feed/[category]/@modal",
        sourceRouteIndex: 0,
      }),
      getRouteParamNames: (route) => route.params,
      getSourceRoute: () => categorySourceRoute,
      isRscRequest: true,
      toInterceptOpts,
    });

    expect(result.params).toEqual({ category: "nature" });
    expect(result.navigationParams).toEqual({ category: "nature", tab: "recent", id: "123" });
  });
});

describe("resolveAppPageActionRerenderTarget", () => {
  const sourceRoute = { params: [], pattern: "/feed" };
  const currentRoute = { params: ["id"], pattern: "/photos/[id]" };

  const toInterceptOpts = (intercept: {
    matchedParams: Record<string, string | string[]>;
    page: unknown;
    slotKey: string;
  }) => ({
    interceptPage: intercept.page,
    interceptParams: intercept.matchedParams,
    interceptSlotKey: intercept.slotKey,
  });

  it("falls through to the current route on non-RSC requests", async () => {
    const result = await resolveAppPageActionRerenderTarget({
      cleanPathname: "/photos/123",
      currentParams: { id: "123" },
      currentRoute,
      findIntercept() {
        throw new Error("should not look up intercepts on non-RSC requests");
      },
      getRouteParamNames: (route) => route.params,
      getSourceRoute: () => sourceRoute,
      isRscRequest: false,
      toInterceptOpts,
    });

    expect(result).toEqual({
      interceptOpts: undefined,
      navigationParams: { id: "123" },
      params: { id: "123" },
      route: currentRoute,
    });
  });

  it("falls through to the current route when no intercept matches", async () => {
    const result = await resolveAppPageActionRerenderTarget({
      cleanPathname: "/photos/123",
      currentParams: { id: "123" },
      currentRoute,
      findIntercept: () => null,
      getRouteParamNames: (route) => route.params,
      getSourceRoute: () => sourceRoute,
      isRscRequest: true,
      toInterceptOpts,
    });

    expect(result).toEqual({
      interceptOpts: undefined,
      navigationParams: { id: "123" },
      params: { id: "123" },
      route: currentRoute,
    });
  });

  it("looks up the intercept once when the source route is the current route", async () => {
    const findIntercept = vi.fn(() => ({
      matchedParams: { id: "123" },
      page: { default: "modal-page" },
      slotKey: "modal@app/feed/@modal",
      sourceRouteIndex: 0,
    }));

    const result = await resolveAppPageActionRerenderTarget({
      cleanPathname: "/photos/123",
      currentParams: { id: "123" },
      currentRoute,
      findIntercept,
      getRouteParamNames: (route) => route.params,
      getSourceRoute: () => currentRoute,
      isRscRequest: true,
      toInterceptOpts,
    });

    expect(result).toEqual({
      interceptOpts: {
        interceptPage: { default: "modal-page" },
        interceptParams: { id: "123" },
        interceptSlotKey: "modal@app/feed/@modal",
        rendersInterceptionSource: true,
      },
      navigationParams: { id: "123" },
      params: { id: "123" },
      route: currentRoute,
    });
    expect(findIntercept).toHaveBeenCalledTimes(1);
  });

  // `/photos/1` to `/photos/2` beside `@modal/(.)[id]`: Next.js keeps the
  // `/photos/1` page beneath the modal, while the client reads the target's
  // params.
  it("renders a current-route interception beneath the source's params", async () => {
    const result = await resolveAppPageActionRerenderTarget({
      cleanPathname: "/photos/2",
      currentParams: { id: "2" },
      currentRoute,
      findIntercept: () => ({
        matchedParams: { id: "2" },
        page: { default: "modal-page" },
        slotKey: "modal@app/feed/@modal",
        sourceMatchedParams: { id: "1" },
        sourceRouteIndex: 0,
      }),
      getRouteParamNames: (route) => route.params,
      getSourceRoute: () => currentRoute,
      isRscRequest: true,
      toInterceptOpts,
    });

    expect(result).toEqual({
      interceptOpts: {
        interceptPage: { default: "modal-page" },
        interceptParams: { id: "2" },
        interceptSlotKey: "modal@app/feed/@modal",
        rendersInterceptionSource: true,
      },
      navigationParams: { id: "2" },
      params: { id: "1" },
      route: currentRoute,
    });
  });

  it("renders a current-route interception whole when its source names no route", async () => {
    const result = await resolveAppPageActionRerenderTarget({
      cleanPathname: "/photos/2",
      currentParams: { id: "2" },
      currentRoute,
      findIntercept: () => ({
        matchedParams: { id: "2" },
        page: { default: "modal-page" },
        slotKey: "modal@app/feed/@modal",
        sourceMatchedParams: {},
        sourceRouteIndex: 0,
        sourceRouteIsConcrete: false,
      }),
      getRouteParamNames: (route) => route.params,
      getSourceRoute: () => currentRoute,
      isRscRequest: true,
      toInterceptOpts,
    });

    expect(result).toEqual({
      interceptOpts: {
        interceptPage: { default: "modal-page" },
        interceptParams: { id: "2" },
        interceptSlotKey: "modal@app/feed/@modal",
      },
      navigationParams: { id: "2" },
      params: { id: "2" },
      route: currentRoute,
    });
  });

  it("preserves current-route intercept opts when action rerender stays on the direct route", async () => {
    const result = await resolveAppPageActionRerenderTarget({
      cleanPathname: "/photos/123",
      currentParams: { id: "123" },
      currentRoute,
      findIntercept: () => ({
        matchedParams: { id: "123" },
        page: { default: "modal-page" },
        slotKey: "modal@app/feed/@modal",
        sourceRouteIndex: 0,
      }),
      getRouteParamNames: (route) => route.params,
      getSourceRoute: () => currentRoute,
      isRscRequest: true,
      toInterceptOpts,
    });

    expect(result).toEqual({
      interceptOpts: {
        interceptPage: { default: "modal-page" },
        interceptParams: { id: "123" },
        interceptSlotKey: "modal@app/feed/@modal",
        rendersInterceptionSource: true,
      },
      navigationParams: { id: "123" },
      params: { id: "123" },
      route: currentRoute,
    });
  });

  it("rerenders the intercepted source route when an intercept match applies", async () => {
    const descendantSourceRoute = {
      params: ["locale", "tab"],
      pattern: "/[locale]/feed/[tab]",
    };
    const result = await resolveAppPageActionRerenderTarget({
      cleanPathname: "/photos/123",
      currentParams: { id: "123" },
      currentRoute,
      findIntercept: () => ({
        matchedParams: { locale: "en", id: "123" },
        sourceMatchedParams: { locale: "en", tab: "recent" },
        page: { default: "modal-page" },
        slotKey: "modal@app/feed/@modal",
        sourceRouteIndex: 0,
      }),
      getRouteParamNames: (route) => route.params,
      getSourceRoute: () => descendantSourceRoute,
      isRscRequest: true,
      toInterceptOpts,
    });

    expect(result).toEqual({
      interceptOpts: {
        interceptPage: { default: "modal-page" },
        interceptParams: { locale: "en", id: "123" },
        interceptSlotKey: "modal@app/feed/@modal",
        rendersInterceptionSource: true,
      },
      navigationParams: { locale: "en", tab: "recent", id: "123" },
      params: { locale: "en", tab: "recent" },
      route: descendantSourceRoute,
    });
  });
});

// Next.js stamps PrefetchHint.IsClosedParam on every param of a route its
// build gives `fallback: false`, and on each `not-found` param matching
// closes (vercel/next.js#98889). Cases from
// test/e2e/app-dir/segment-cache-dynamic-params and
// segment-cache-closed-params, v16.4.6.
describe("resolveAppPageClosedParamNames", () => {
  const base = { isProduction: true, routeParamNames: ["lang", "slug"] };

  it("closes every param of a dynamicParams = false route", () => {
    expect(resolveAppPageClosedParamNames({ ...base, dynamicParamsConfig: false })).toEqual([
      "lang",
      "slug",
    ]);
    // Dev advertises them too.
    expect(
      resolveAppPageClosedParamNames({ ...base, dynamicParamsConfig: false, isProduction: false }),
    ).toEqual(["lang", "slug"]);
  });

  it("leaves an open route's params open", () => {
    expect(resolveAppPageClosedParamNames(base)).toEqual([]);
    expect(resolveAppPageClosedParamNames({ ...base, dynamicParamsConfig: true })).toEqual([]);
  });

  it("closes only the params a not-found param matching closes", () => {
    expect(resolveAppPageClosedParamNames({ ...base, paramMatchingClosedNames: ["slug"] })).toEqual(
      ["slug"],
    );
  });

  it.each([
    { label: "production force-dynamic", dynamicConfig: "force-dynamic" },
    { label: "production revalidate = 0", revalidateSeconds: 0 },
    { label: "edge runtime", isStaticGenerationEdgeRuntime: true },
  ])("leaves a $label route open, as its params are never enforced", (config) => {
    expect(
      resolveAppPageClosedParamNames({ ...base, dynamicParamsConfig: false, ...config }),
    ).toEqual([]);
  });
});

// Ported from Next.js: test/e2e/app-dir/empty-generate-static-params (dev
// redbox) and build/static-paths/app.ts:739-819, which throws the
// compiler-injected `__next_create_empty_gsp_error` of the first generator
// that returns no result for a parent combination.
describe("assertAppPageStaticParamsNotEmpty", () => {
  const anchored = (name: string) => () => {
    const error = new Error("When using Cache Components");
    error.name = name;
    return error;
  };
  const check = (options: Parameters<typeof resolveAppPageGenerateStaticParamsSources>[0]) =>
    assertAppPageStaticParamsNotEmpty({
      generateStaticParams: resolveAppPageGenerateStaticParamsSources(options),
      routePattern: "/:lang/:slug",
    });

  it("throws the page's own anchored error for an empty result", async () => {
    await expect(
      check({
        page: {
          generateStaticParams: async () => [],
          __next_create_empty_gsp_error: anchored("PageError"),
        } as never,
        routeSegments: ["[slug]"],
      }),
    ).rejects.toMatchObject({ name: "PageError" });
  });

  it("names the child whose result is empty for one of its parents", async () => {
    await expect(
      check({
        layouts: [
          {
            generateStaticParams: async () => [{ lang: "en" }, { lang: "de" }],
            __next_create_empty_gsp_error: anchored("LayoutError"),
          } as never,
        ],
        layoutTreePositions: [1],
        page: {
          generateStaticParams: async ({ params }: { params: Record<string, unknown> }) =>
            params.lang === "de" ? [] : [{ slug: "a" }],
          __next_create_empty_gsp_error: anchored("PageError"),
        } as never,
        routeSegments: ["[lang]", "[slug]"],
      }),
    ).rejects.toMatchObject({ name: "PageError" });
  });

  it("throws Next.js's message when the segment has no factory", async () => {
    await expect(
      check({ page: { generateStaticParams: async () => [] }, routeSegments: ["[slug]"] }),
    ).rejects.toThrow(
      "When using Cache Components, all `generateStaticParams` functions must return at least one result.",
    );
  });

  it("passes generators that each return a result", async () => {
    await expect(
      check({
        page: { generateStaticParams: async () => [{ slug: "a" }] },
        routeSegments: ["[slug]"],
      }),
    ).resolves.toBeUndefined();
  });
});

// Ported from Next.js: test/e2e/app-dir/next-after-app-static/
// generate-static-params-error (dev). Next.js's dev server generates a
// dynamic App route's static paths on each request (next-dev-server.ts
// getStaticPaths), so an after() that throws in generateStaticParams fails
// the first request, which the overlay shows.
describe("dev static paths", () => {
  it("fails a dev request whose generateStaticParams after() task throws", async () => {
    const { after } = await import("../packages/vinext/src/shims/server.js");
    const message = 'My cool error thrown inside after on route "/callback/[myParam]"';
    const check = runWithRequestContext(createRequestContext({}), () =>
      checkAppPageRouteDynamicParams({
        hasGenerateStaticParams: true,
        async generateStaticParams() {
          after(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            throw new Error(message);
          });
          return [{ myParam: "a" }, { myParam: "b" }];
        },
        isDynamicRoute: true,
        isProduction: false,
        params: { myParam: "1" },
        pathname: "/callback/1",
        routePattern: "/callback/:myParam/dev-after-error",
      }),
    );
    await expect(check).rejects.toThrow(message);
  });

  it("awaits the first run, then refreshes in the background and only logs a failure", async () => {
    const { runDevStaticPaths } = await import("../packages/vinext/src/server/app-page-request.js");
    const route = "/posts/:slug/dev-refresh";
    let calls = 0;
    await runDevStaticPaths(route, async () => {
      calls += 1;
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let rejectRefresh!: (error: Error) => void;
      const refresh = runDevStaticPaths(
        route,
        () =>
          new Promise((_resolve, reject) => {
            calls += 1;
            rejectRefresh = reject;
          }),
      );
      // A run already succeeded, so the request doesn't wait for this one.
      await expect(refresh).resolves.toBeUndefined();
      rejectRefresh(new Error("refresh failed"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(error).toHaveBeenCalledWith(
        "Failed to generate static paths for /posts/[slug]/dev-refresh:",
      );
      expect(calls).toBe(2);
      // The failure cleared the generated state: the next run is awaited again.
      await expect(
        runDevStaticPaths(route, async () => {
          throw new Error("first again");
        }),
      ).rejects.toThrow("first again");
    } finally {
      error.mockRestore();
    }
  });
});

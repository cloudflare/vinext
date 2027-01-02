import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  headers,
  draftMode,
  getDraftModeCookieHeader,
  headersContextFromRequest,
  markDynamicUsage,
} from "../packages/vinext/src/shims/headers.js";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  getPrerenderableMetadataRoutePaths,
  getWarmableMetadataRoutes,
  handleMetadataRouteRequest,
} from "../packages/vinext/src/server/metadata-route-response.js";
import type { MetadataFileRoute } from "../packages/vinext/src/server/metadata-routes.js";
import { routePatternParts } from "../packages/vinext/src/routing/route-pattern.js";
import { withEnvVar } from "./env-test-helpers.js";
import {
  DefaultCdnCacheAdapter,
  getCdnCacheAdapter,
  setCdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";
import { addCollectedRequestTags } from "../packages/vinext/src/shims/fetch-cache.js";
import {
  getDataCacheHandler,
  setDataCacheHandler,
} from "../packages/vinext/src/shims/cache-handler.js";
import { _setRequestScopedCacheLife } from "../packages/vinext/src/shims/cache-request-state.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import { unstable_cache } from "../packages/vinext/src/shims/cache.js";
import { getRootParam } from "../packages/vinext/src/shims/root-params.js";
import { runWithNavigationContext } from "../packages/vinext/src/shims/navigation-state.js";
import { connection } from "../packages/vinext/src/shims/server.js";
import { createWorkerCacheabilityAdmissionContext } from "../packages/vinext/src/server/cacheability-request.js";
import {
  CACHEABILITY_REQUEST_STATE,
  type RouteCacheabilityState,
} from "../packages/vinext/src/shims/cacheability-classification.js";

type MetadataRuntimeRoute = MetadataFileRoute & {
  fileDataBase64?: string;
};

function makeThenableParams(params: Record<string, string | string[]>): unknown {
  return Object.assign(Promise.resolve(params), params);
}

function markUseCache<T extends (...args: never[]) => unknown>(fn: T): T {
  Reflect.set(fn, Symbol.for("vinext.useCacheFunction"), true);
  return fn;
}

describe("handleMetadataRouteRequest", () => {
  it("enumerates generated metadata routes for build prerendering without use cache", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/metadata-dynamic-routes/index.test.ts
    // ("should contain generated routes in prerender manifest")
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-dynamic-routes/index.test.ts
    // A plain metadata function is prerendered, as a "use cache" one is
    // (test/e2e/app-dir/use-cache-metadata-route-handler).
    const generateSitemaps = vi.fn(async () => [{ id: 0 }, { id: "one" }]);
    const routes = [
      {
        type: "sitemap",
        isDynamic: true,
        filePath: "/tmp/app/sitemap.ts",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/sitemap.xml",
        contentType: "application/xml",
        module: { default: markUseCache(async () => []) },
      },
      {
        type: "sitemap",
        isDynamic: true,
        filePath: "/tmp/app/products/sitemap.ts",
        routePrefix: "/products",
        routeSegments: ["products"],
        servedUrl: "/products/sitemap.xml",
        contentType: "application/xml",
        module: {
          generateSitemaps,
          default: async () => [],
        },
      },
      {
        type: "robots",
        isDynamic: true,
        filePath: "/tmp/app/robots.ts",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/robots.txt",
        contentType: "text/plain",
        module: { default: async () => ({}) },
      },
      {
        type: "manifest",
        isDynamic: true,
        filePath: "/tmp/app/manifest.ts",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/manifest.webmanifest",
        contentType: "application/manifest+json",
        module: { default: async () => ({}) },
      },
      {
        type: "icon",
        isDynamic: true,
        filePath: "/tmp/app/icon.tsx",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/icon",
        contentType: "image/png",
        module: { default: async () => new Response("icon") },
      },
    ] satisfies MetadataFileRoute[];

    await expect(getPrerenderableMetadataRoutePaths(routes)).resolves.toEqual([
      { path: "/sitemap.xml", routePattern: "/sitemap.xml", routeSegments: [] },
      {
        path: "/products/sitemap/0.xml",
        routePattern: "/products/sitemap.xml",
        routeSegments: ["products"],
      },
      {
        path: "/products/sitemap/one.xml",
        routePattern: "/products/sitemap.xml",
        routeSegments: ["products"],
      },
      { path: "/robots.txt", routePattern: "/robots.txt", routeSegments: [] },
      {
        path: "/manifest.webmanifest",
        routePattern: "/manifest.webmanifest",
        routeSegments: [],
      },
      { path: "/icon", routePattern: "/icon", routeSegments: [] },
    ]);
    // Next.js' generated generateStaticParams calls generateSitemaps() with no arguments.
    expect(generateSitemaps).toHaveBeenCalledWith();
  });

  it("lists the metadata routes a Next.js build prerenders for CDN warming", async () => {
    // Probed on next@16.2.7 (webpack and Turbopack): `next build` prerenders
    // app/sitemap.js and app/robots.js, app/blog/[slug]/opengraph-image.js per
    // its own generateStaticParams, app/gallery/opengraph-image.js per
    // generateImageMetadata id and app/products/sitemap.js per
    // generateSitemaps id. It leaves force-dynamic routes, an opengraph-image
    // whose only params come from its page's generateStaticParams, and
    // generateImageMetadata below a dynamic segment to request time.
    const route = (
      servedUrl: string,
      type: string,
      module: Record<string, unknown>,
      patternParts?: string[],
    ): MetadataFileRoute => ({
      type,
      isDynamic: true,
      filePath: `/tmp/app${servedUrl}.tsx`,
      routePrefix: "",
      routeSegments: [],
      servedUrl,
      contentType: type === "sitemap" ? "application/xml" : "image/png",
      module,
      ...(patternParts ? { patternParts } : {}),
    });
    const image = async () => new Response("image");
    const generateSitemaps = vi.fn(async () => [{ id: 0 }, { id: "one" }]);
    const generateImageMetadata = vi.fn(() => [{ id: "small" }, { id: "large" }, { id: "a/b" }]);
    const generateStaticParams = vi.fn(() => [{ slug: "first" }, { slug: "second" }]);
    const routes = [
      {
        ...route("/shop/-/icon.png", "icon", {}),
        contentHash: "built-icon-hash",
        isDynamic: false,
      },
      route("/sitemap.xml", "sitemap", { default: () => [] }),
      route("/robots.txt", "robots", { default: () => ({}), revalidate: 60 }),
      route("/twitter-image", "twitter-image", { default: image, dynamic: "force-dynamic" }),
      route("/icon", "icon", { default: image, revalidate: 0 }),
      route("/products/sitemap.xml", "sitemap", { default: () => [], generateSitemaps }),
      {
        ...route("/gallery/opengraph-image", "opengraph-image", {
          default: image,
          generateImageMetadata,
        }),
        contentHash: "gallery-hash",
      },
      route(
        "/blog/[slug]/opengraph-image",
        "opengraph-image",
        { default: image, generateStaticParams },
        ["blog", ":slug", "opengraph-image"],
      ),
      route("/docs/[slug]/opengraph-image", "opengraph-image", { default: image }, [
        "docs",
        ":slug",
        "opengraph-image",
      ]),
      route(
        "/news/[slug]/opengraph-image",
        "opengraph-image",
        { default: image, generateStaticParams: () => undefined },
        ["news", ":slug", "opengraph-image"],
      ),
      route(
        "/shop/[id]/opengraph-image",
        "opengraph-image",
        { default: image, generateImageMetadata },
        ["shop", ":id", "opengraph-image"],
      ),
    ];

    await expect(
      getWarmableMetadataRoutes(routes, { enumerateDynamicPaths: true }),
    ).resolves.toEqual([
      // A static file is linked with the hash of the file this build embeds.
      { paths: ["/shop/-/icon.png"], routePattern: "/shop/-/icon.png", search: "?built-icon-hash" },
      { paths: ["/sitemap.xml"], routePattern: "/sitemap.xml" },
      { paths: ["/robots.txt"], routePattern: "/robots.txt" },
      {
        paths: ["/products/sitemap/0.xml", "/products/sitemap/one.xml"],
        routePattern: "/products/sitemap.xml",
      },
      {
        paths: ["/gallery/opengraph-image/small", "/gallery/opengraph-image/large"],
        routePattern: "/gallery/opengraph-image",
        // Pages link an image with its content hash.
        search: "?gallery-hash",
      },
      {
        routePattern: "/blog/:slug/opengraph-image",
        staticParams: [{ slug: "first" }, { slug: "second" }],
      },
      // Discovery reports that generateStaticParams must return an array.
      { routePattern: "/news/:slug/opengraph-image", staticParams: null },
    ]);
    // Next.js runs it for /shop/[id] too, but lists none of its ids.
    expect(generateImageMetadata).toHaveBeenCalledTimes(2);
    expect(generateImageMetadata).toHaveBeenCalledWith({ params: {} });
    expect(generateStaticParams).toHaveBeenCalledWith({ params: {} });
    expect(generateSitemaps).toHaveBeenCalledWith();

    // Build prerendering lists the same code-generated routes; static files
    // are embedded in the build instead.
    generateImageMetadata.mockClear();
    await expect(getPrerenderableMetadataRoutePaths(routes)).resolves.toEqual([
      { path: "/sitemap.xml", routePattern: "/sitemap.xml", routeSegments: [] },
      { path: "/robots.txt", routePattern: "/robots.txt", routeSegments: [] },
      { path: "/products/sitemap/0.xml", routePattern: "/products/sitemap.xml", routeSegments: [] },
      {
        path: "/products/sitemap/one.xml",
        routePattern: "/products/sitemap.xml",
        routeSegments: [],
      },
      {
        path: "/gallery/opengraph-image/small",
        routePattern: "/gallery/opengraph-image",
        routeSegments: [],
      },
      {
        path: "/gallery/opengraph-image/large",
        routePattern: "/gallery/opengraph-image",
        routeSegments: [],
      },
      {
        routePattern: "/blog/:slug/opengraph-image",
        routeSegments: [],
        staticParams: [{ slug: "first" }, { slug: "second" }],
      },
      { routePattern: "/news/:slug/opengraph-image", routeSegments: [], staticParams: null },
    ]);
    expect(generateImageMetadata).toHaveBeenCalledTimes(2);

    generateSitemaps.mockClear();
    generateImageMetadata.mockClear();
    generateStaticParams.mockClear();
    // Without enumeration (traffic-aware warming), only one-URL routes are
    // listed and no generator runs.
    await expect(
      getWarmableMetadataRoutes(routes, { enumerateDynamicPaths: false }),
    ).resolves.toEqual([
      { paths: ["/shop/-/icon.png"], routePattern: "/shop/-/icon.png", search: "?built-icon-hash" },
      { paths: ["/sitemap.xml"], routePattern: "/sitemap.xml" },
      { paths: ["/robots.txt"], routePattern: "/robots.txt" },
    ]);
    expect(generateSitemaps).not.toHaveBeenCalled();
    expect(generateImageMetadata).not.toHaveBeenCalled();
    expect(generateStaticParams).not.toHaveBeenCalled();
  });

  it("runs discovery generators without the discovery request's headers", async () => {
    // No Next.js test port applies: Next.js runs these generators at build
    // time through the generateStaticParams its metadata loader adds, where
    // request APIs throw.
    const readHeaders = async () => {
      await headers();
      return [{ id: "a", slug: "a" }];
    };
    const route = (
      servedUrl: string,
      type: string,
      module: Record<string, unknown>,
      patternParts?: string[],
    ): MetadataFileRoute => ({
      type,
      isDynamic: true,
      filePath: `/tmp/app${servedUrl}.tsx`,
      routePrefix: "",
      routeSegments: [],
      servedUrl,
      contentType: type === "sitemap" ? "application/xml" : "image/png",
      module,
      ...(patternParts ? { patternParts } : {}),
    });
    const image = async () => new Response("image");
    const routes = [
      route("/sitemap.xml", "sitemap", {
        default: async () => [],
        generateSitemaps: readHeaders,
      }),
      route("/gallery/opengraph-image", "opengraph-image", {
        default: image,
        generateImageMetadata: readHeaders,
      }),
      route(
        "/blog/[slug]/opengraph-image",
        "opengraph-image",
        { default: image, generateStaticParams: readHeaders },
        ["blog", ":slug", "opengraph-image"],
      ),
    ];
    const discover = (fn: () => Promise<unknown>) =>
      runWithRequestContext(
        createRequestContext({
          headersContext: {
            cookies: new Map(),
            headers: new Headers({ "x-vinext-prerender-secret": "secret" }),
          },
        }),
        fn,
      );

    for (const listed of routes) {
      await expect(
        discover(() => getWarmableMetadataRoutes([listed], { enumerateDynamicPaths: true })),
      ).rejects.toThrow("used a request API such as `headers()`");
      await expect(discover(() => getPrerenderableMetadataRoutePaths([listed]))).rejects.toThrow(
        "used a request API such as `headers()`",
      );
    }
  });

  it("names the generated metadata route in a discovery generator's cache-scope errors", async () => {
    // Next.js runs generateSitemaps through the generateStaticParams its
    // metadata loader gives /sitemap/[__metadata_id__], so its work store, and
    // revalidate.ts's error, name that route.
    const { revalidateTag } = await import("../packages/vinext/src/shims/cache.js");
    const route = {
      type: "sitemap",
      isDynamic: true,
      filePath: "/tmp/app/sitemap.ts",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/sitemap.xml",
      contentType: "application/xml",
      module: {
        default: markUseCache(async () => []),
        generateSitemaps: async () => {
          revalidateTag("sitemaps");
          return [{ id: 0 }];
        },
      },
    } satisfies MetadataFileRoute;

    await expect(
      runWithRequestContext(createRequestContext(), () =>
        getWarmableMetadataRoutes([route], { enumerateDynamicPaths: true }),
      ),
    ).rejects.toThrow(
      'Route "/sitemap/[__metadata_id__]": `revalidateTag("sitemaps")` can\'t be called inside `generateStaticParams`.',
    );
  });

  it("fails discovery when a generator reads a root param", async () => {
    // Next.js runs these generators through the generateStaticParams its
    // metadata loader adds, in a generate-static-params work unit with no
    // parent params (server/request/root-params.ts, E1142).
    const readLang = async () => {
      await getRootParam("lang");
      return [{ id: "a", slug: "a" }];
    };
    const route = (
      servedUrl: string,
      type: string,
      module: Record<string, unknown>,
      patternParts?: string[],
    ): MetadataFileRoute => ({
      type,
      isDynamic: true,
      filePath: `/tmp/app${servedUrl}.tsx`,
      routePrefix: "",
      routeSegments: [],
      servedUrl,
      contentType: type === "sitemap" ? "application/xml" : "image/png",
      module,
      ...(patternParts ? { patternParts } : {}),
    });
    const image = async () => new Response("image");
    const sitemap = route("/sitemap.xml", "sitemap", {
      default: async () => [],
      generateSitemaps: readLang,
    });
    // A generated metadata route is named as Next.js names its route handler
    // (lib/metadata/get-metadata-route.ts normalizeMetadataPageToRoute).
    const listed: [MetadataFileRoute, string][] = [
      [sitemap, "/sitemap/[__metadata_id__]"],
      [
        route("/gallery/opengraph-image", "opengraph-image", {
          default: image,
          generateImageMetadata: readLang,
        }),
        "/gallery/opengraph-image/[__metadata_id__]",
      ],
      [
        route(
          "/blog/[slug]/opengraph-image",
          "opengraph-image",
          { default: image, generateStaticParams: readLang },
          ["blog", ":slug", "opengraph-image"],
        ),
        "/blog/[slug]/opengraph-image",
      ],
    ];
    const unprovided = (routeName: string) =>
      `Route ${routeName} used \`import('next/root-params').lang()\` inside \`generateStaticParams\`, but the \`lang\` parameter was not provided`;

    for (const [metadataRoute, routeName] of listed) {
      await expect(
        getWarmableMetadataRoutes([metadataRoute], { enumerateDynamicPaths: true }),
      ).rejects.toThrow(unprovided(routeName));
      await expect(getPrerenderableMetadataRoutePaths([metadataRoute])).rejects.toThrow(
        unprovided(routeName),
      );
    }
  });

  it("fails discovery when a generator result isn't iterable", async () => {
    // No Next.js test port applies: the generateStaticParams Next.js' metadata
    // loader adds iterates these results, so `next build` fails on them.
    const route = (servedUrl: string, type: string, module: Record<string, unknown>) =>
      ({
        type,
        isDynamic: true,
        filePath: `/tmp/app${servedUrl}.tsx`,
        routePrefix: "",
        routeSegments: [],
        servedUrl,
        contentType: type === "sitemap" ? "application/xml" : "image/png",
        module,
      }) satisfies MetadataFileRoute;
    const sitemap = route("/sitemap.xml", "sitemap", {
      default: async () => [],
      generateSitemaps: async () => ({ id: "a" }),
    });
    const image = route("/opengraph-image", "opengraph-image", {
      default: async () => new Response("image"),
      generateImageMetadata: () => undefined,
    });

    await expect(
      getWarmableMetadataRoutes([sitemap], { enumerateDynamicPaths: true }),
    ).rejects.toThrow("generateSitemaps() must return an array");
    await expect(getPrerenderableMetadataRoutePaths([sitemap])).rejects.toThrow(
      "generateSitemaps() must return an array",
    );
    await expect(
      getWarmableMetadataRoutes([image], { enumerateDynamicPaths: true }),
    ).rejects.toThrow("generateImageMetadata() must return an array");
    await expect(getPrerenderableMetadataRoutePaths([image])).rejects.toThrow(
      "generateImageMetadata() must return an array",
    );
    // An iterable result is read like Next.js' for...of.
    await expect(
      getWarmableMetadataRoutes(
        [
          {
            ...sitemap,
            module: { ...sitemap.module, generateSitemaps: async () => new Set([{ id: "a" }]) },
          },
        ],
        { enumerateDynamicPaths: true },
      ),
    ).resolves.toEqual([{ paths: ["/sitemap/a.xml"], routePattern: "/sitemap.xml" }]);
  });

  it("runs generateSitemaps and generateImageMetadata below a dynamic segment", async () => {
    // Next.js 16.2.7's metadata loader gives these routes a generateStaticParams
    // that calls the generator (next-metadata-route-loader.ts), and
    // buildAppStaticPaths calls it with `{}` when no parent provides params, so
    // anything it throws fails `next build`, even below `[lang]`.
    const route = (
      servedUrl: string,
      type: string,
      module: Record<string, unknown>,
      patternParts: string[],
    ): MetadataFileRoute => ({
      type,
      isDynamic: true,
      filePath: `/tmp/app${servedUrl}.tsx`,
      routePrefix: "",
      routeSegments: [],
      servedUrl,
      contentType: type === "sitemap" ? "application/xml" : "image/png",
      module,
      patternParts,
    });
    const image = async () => new Response("image");
    const imageRoute = (generateImageMetadata: unknown) =>
      route(
        "/[lang]/opengraph-image",
        "opengraph-image",
        { default: image, generateImageMetadata },
        [":lang", "opengraph-image"],
      );
    const sitemapRoute = (generateSitemaps: unknown) =>
      route("/[lang]/sitemap.xml", "sitemap", { default: () => [], generateSitemaps }, [
        ":lang",
        "sitemap.xml",
      ]);
    const discover = (metadataRoute: MetadataFileRoute) =>
      getWarmableMetadataRoutes([metadataRoute], { enumerateDynamicPaths: true });

    const failingImageMetadata = vi.fn(() => {
      throw new Error("generateImageMetadata failed");
    });
    await expect(discover(imageRoute(failingImageMetadata))).rejects.toThrow(
      "generateImageMetadata failed",
    );
    expect(failingImageMetadata).toHaveBeenCalledWith({ params: {} });

    const failingSitemaps = vi.fn(async () => {
      throw new Error("generateSitemaps failed");
    });
    await expect(discover(sitemapRoute(failingSitemaps))).rejects.toThrow(
      "generateSitemaps failed",
    );
    // Next.js' generated generateStaticParams calls it with no arguments.
    expect(failingSitemaps).toHaveBeenCalledWith();

    await expect(discover(imageRoute(() => undefined))).rejects.toThrow(
      "generateImageMetadata() must return an array",
    );
    await expect(discover(sitemapRoute(async () => [{}]))).rejects.toThrow(
      "id property is required for every item returned from generateSitemaps",
    );

    // A valid result still lists no paths: its ids lack the segment's params.
    await expect(discover(imageRoute(() => [{ id: "small" }]))).resolves.toEqual([]);
    await expect(discover(sitemapRoute(async () => [{ id: 0 }]))).resolves.toEqual([]);
    // Next.js only checks and stringifies the ids here (buildAppStaticPaths
    // builds no path), so an id no URL can encode doesn't fail discovery.
    await expect(discover(sitemapRoute(async () => [{ id: "\uD800" }]))).resolves.toEqual([]);
  });

  it("runs metadata generators of routes with dynamic config", async () => {
    // Probed on next@16.2.7 (webpack and Turbopack): `dynamic = "force-dynamic"`
    // and `revalidate = 0` don't stop isPageStatic from calling
    // buildAppStaticPaths, so a throwing generator still fails `next build`
    // (`Failed to collect page data for /[lang]/opengraph-image/[__metadata_id__]`).
    const discover = (servedUrl: string, type: string, module: Record<string, unknown>) =>
      getWarmableMetadataRoutes(
        [
          {
            type,
            isDynamic: true,
            filePath: `/tmp/app${servedUrl}.tsx`,
            routePrefix: "",
            routeSegments: [],
            servedUrl,
            contentType: type === "sitemap" ? "application/xml" : "image/png",
            module,
            ...(servedUrl.startsWith("/[lang]")
              ? { patternParts: servedUrl.slice(1).replace("[lang]", ":lang").split("/") }
              : {}),
          },
        ],
        { enumerateDynamicPaths: true },
      );
    const image = async () => new Response("image");

    for (const config of [{ dynamic: "force-dynamic" }, { revalidate: 0 }]) {
      // The route's own generateStaticParams runs too (`Failed to collect page
      // data for /[lang]/icon`), and the build checks its params without
      // warming their paths.
      const generateStaticParams = vi.fn(() => {
        throw new Error("generateStaticParams failed");
      });
      await expect(
        discover("/[lang]/icon", "icon", { ...config, default: image, generateStaticParams }),
      ).rejects.toThrow("generateStaticParams failed");
      expect(generateStaticParams).toHaveBeenCalledWith({ params: {} });
      await expect(
        discover("/[lang]/icon", "icon", {
          ...config,
          default: image,
          generateStaticParams: () => [{ lang: "en" }],
        }),
      ).resolves.toEqual([
        { routePattern: "/:lang/icon", staticParams: [{ lang: "en" }], validateOnly: true },
      ]);

      for (const servedUrl of ["/[lang]/opengraph-image", "/gallery/opengraph-image"]) {
        const generateImageMetadata = vi.fn(() => {
          throw new Error("generateImageMetadata failed");
        });
        await expect(
          discover(servedUrl, "opengraph-image", {
            ...config,
            default: image,
            generateImageMetadata,
          }),
        ).rejects.toThrow("generateImageMetadata failed");
        expect(generateImageMetadata).toHaveBeenCalledWith({ params: {} });
        await expect(
          discover(servedUrl, "opengraph-image", {
            ...config,
            default: image,
            generateImageMetadata: () => [{}],
          }),
        ).rejects.toThrow(
          "id property is required for every item returned from generateImageMetadata",
        );
        // A valid result is still not a warm target.
        await expect(
          discover(servedUrl, "opengraph-image", {
            ...config,
            default: image,
            generateImageMetadata: () => [{ id: "small" }],
          }),
        ).resolves.toEqual([]);
        // At a static prefix, buildAppStaticPaths encodes each id's path
        // (encodeURIComponent) before the config drops it, so an id no URL
        // can encode fails; below `[lang]` it builds no path.
        const loneSurrogate = discover(servedUrl, "opengraph-image", {
          ...config,
          default: image,
          generateImageMetadata: () => [{ id: "\uD800" }],
        });
        if (servedUrl.startsWith("/[lang]")) await expect(loneSurrogate).resolves.toEqual([]);
        else await expect(loneSurrogate).rejects.toThrow("URI malformed");
      }

      for (const servedUrl of ["/[lang]/sitemap.xml", "/products/sitemap.xml"]) {
        const generateSitemaps = vi.fn(async () => {
          throw new Error("generateSitemaps failed");
        });
        await expect(
          discover(servedUrl, "sitemap", { ...config, default: () => [], generateSitemaps }),
        ).rejects.toThrow("generateSitemaps failed");
        expect(generateSitemaps).toHaveBeenCalledWith();
        await expect(
          discover(servedUrl, "sitemap", {
            ...config,
            default: () => [],
            generateSitemaps: async () => undefined,
          }),
        ).rejects.toThrow("generateSitemaps() must return an array");
        await expect(
          discover(servedUrl, "sitemap", {
            ...config,
            default: () => [],
            generateSitemaps: async () => [{ id: 0 }],
          }),
        ).resolves.toEqual([]);
        // The same holds for an id the served paths leave out (`/`).
        const loneSurrogate = discover(servedUrl, "sitemap", {
          ...config,
          default: () => [],
          generateSitemaps: async () => [{ id: "a/\uD800" }],
        });
        if (servedUrl.startsWith("/[lang]")) await expect(loneSurrogate).resolves.toEqual([]);
        else await expect(loneSurrogate).rejects.toThrow("URI malformed");
      }
    }
  });

  it("rejects edge metadata routes with a generator before running it", async () => {
    // Next.js 16.2.7's collectAppRouteSegments throws `Edge runtime is not
    // supported with \`generateStaticParams\`` for a route module with a
    // generateStaticParams (its own or the metadata loader's), before
    // buildAppStaticPaths runs it. Probed with webpack and Turbopack, below
    // `[lang]` and at `/products/sitemap`: the build fails, the generator
    // never runs. An edge `/gallery/icon` with its own generateStaticParams
    // fails both builds too.
    const discover = (
      servedUrl: string,
      type: string,
      module: Record<string, unknown>,
      enumerateDynamicPaths = true,
    ) =>
      getWarmableMetadataRoutes(
        [
          {
            type,
            isDynamic: true,
            filePath: `/tmp/app${servedUrl}.tsx`,
            routePrefix: "",
            routeSegments: [],
            servedUrl,
            contentType: type === "sitemap" ? "application/xml" : "image/png",
            module: { runtime: "edge", ...module },
            ...(servedUrl.startsWith("/[lang]")
              ? { patternParts: servedUrl.slice(1).replace("[lang]", ":lang").split("/") }
              : {}),
          },
        ],
        { enumerateDynamicPaths },
      );
    const image = async () => new Response("image");
    const message = "Edge runtime is not supported with `generateStaticParams`.";

    // The check reads config only, so traffic-aware warming (no enumeration)
    // rejects these routes too; `experimental-edge` is vinext's edge alias.
    for (const enumerateDynamicPaths of [true, false]) {
      for (const runtime of ["edge", "experimental-edge"]) {
        for (const servedUrl of ["/[lang]/opengraph-image", "/gallery/opengraph-image"]) {
          const generateImageMetadata = vi.fn(() => [{ id: "small" }]);
          await expect(
            discover(
              servedUrl,
              "opengraph-image",
              { runtime, default: image, generateImageMetadata },
              enumerateDynamicPaths,
            ),
          ).rejects.toThrow(message);
          expect(generateImageMetadata).not.toHaveBeenCalled();
        }
        for (const servedUrl of ["/[lang]/sitemap.xml", "/products/sitemap.xml"]) {
          const generateSitemaps = vi.fn(async () => [{ id: 0 }]);
          await expect(
            discover(
              servedUrl,
              "sitemap",
              { runtime, default: () => [], generateSitemaps },
              enumerateDynamicPaths,
            ),
          ).rejects.toThrow(message);
          expect(generateSitemaps).not.toHaveBeenCalled();
        }
        // The route's own generateStaticParams, below `[lang]` or at a static
        // prefix (the metadata loader re-exports it).
        for (const servedUrl of ["/[lang]/icon", "/icon"]) {
          const generateStaticParams = vi.fn(() => [{ lang: "en" }]);
          await expect(
            discover(
              servedUrl,
              "icon",
              { runtime, default: image, generateStaticParams },
              enumerateDynamicPaths,
            ),
          ).rejects.toThrow(message);
          expect(generateStaticParams).not.toHaveBeenCalled();
        }
      }
    }

    // Build prerendering rejects them too, whether or not the default export
    // is `"use cache"`, below `[lang]` or at a static prefix.
    const prerender = (servedUrl: string, type: string, module: Record<string, unknown>) =>
      getPrerenderableMetadataRoutePaths([
        {
          type,
          isDynamic: true,
          filePath: `/tmp/app${servedUrl}.tsx`,
          routePrefix: "",
          routeSegments: [],
          servedUrl,
          contentType: type === "sitemap" ? "application/xml" : "image/png",
          module: { runtime: "edge", ...module },
        },
      ]);
    for (const cached of [true, false]) {
      const wrap = <T extends () => unknown>(fn: T) => (cached ? markUseCache(fn) : fn);
      for (const prefix of ["", "/[lang]"]) {
        const generateSitemaps = vi.fn(async () => [{ id: 0 }]);
        await expect(
          prerender(`${prefix}/sitemap.xml`, "sitemap", {
            default: wrap(async () => []),
            generateSitemaps,
          }),
        ).rejects.toThrow(message);
        expect(generateSitemaps).not.toHaveBeenCalled();
        const generateImageMetadata = vi.fn(() => [{ id: "small" }]);
        await expect(
          prerender(`${prefix}/icon`, "icon", { default: wrap(image), generateImageMetadata }),
        ).rejects.toThrow(message);
        expect(generateImageMetadata).not.toHaveBeenCalled();
        const generateStaticParams = vi.fn(() => [{ lang: "en" }]);
        await expect(
          prerender(`${prefix}/robots.txt`, "robots", {
            default: wrap(async () => ({})),
            generateStaticParams,
          }),
        ).rejects.toThrow(message);
        expect(generateStaticParams).not.toHaveBeenCalled();
      }
    }

    // The Node.js runtime still runs them.
    const nodeIcon = { runtime: "nodejs", default: image, generateStaticParams: () => [] };
    await expect(
      discover("/[lang]/icon", "icon", {
        ...nodeIcon,
        generateStaticParams: () => [{ lang: "en" }],
      }),
    ).resolves.toEqual([{ routePattern: "/:lang/icon", staticParams: [{ lang: "en" }] }]);
    await expect(discover("/icon", "icon", nodeIcon)).resolves.toEqual([
      { routePattern: "/icon", paths: ["/icon"] },
    ]);
  });

  it("does not list edge metadata routes without a generator, which Next.js never prerenders", async () => {
    // next@16.2.7 build/index.ts sets `isStatic = false; isSSG = false` for an
    // app route on the edge runtime ("Using edge runtime on a page currently
    // disables static generation for that page"). Probed with webpack and
    // Turbopack: an edge `app/robots.js` builds as `ƒ /robots.txt` and leaves
    // no robots.txt.body.
    const route = (
      servedUrl: string,
      type: string,
      contentType: string,
      runtime: string,
      defaultExport: () => unknown,
    ): MetadataFileRoute => ({
      type,
      isDynamic: true,
      filePath: `/tmp/app${servedUrl}.tsx`,
      routePrefix: "",
      routeSegments: [],
      servedUrl,
      contentType,
      module: { runtime, default: defaultExport },
    });
    const routes = (runtime: string) => [
      route("/icon", "icon", "image/png", runtime, async () => new Response("icon")),
      route("/sitemap.xml", "sitemap", "application/xml", runtime, async () => []),
      route("/robots.txt", "robots", "text/plain", runtime, async () => ({})),
    ];

    for (const runtime of ["edge", "experimental-edge"]) {
      for (const enumerateDynamicPaths of [true, false]) {
        await expect(
          getWarmableMetadataRoutes(routes(runtime), { enumerateDynamicPaths }),
        ).resolves.toEqual([]);
      }
      // Nor are they prerendered at build.
      await expect(getPrerenderableMetadataRoutePaths(routes(runtime))).resolves.toEqual([]);
    }

    // The Node.js runtime still lists them.
    await expect(
      getWarmableMetadataRoutes(routes("nodejs"), { enumerateDynamicPaths: false }),
    ).resolves.toEqual([
      { routePattern: "/icon", paths: ["/icon"] },
      { routePattern: "/sitemap.xml", paths: ["/sitemap.xml"] },
      { routePattern: "/robots.txt", paths: ["/robots.txt"] },
    ]);
    await expect(getPrerenderableMetadataRoutePaths(routes("nodejs"))).resolves.toEqual([
      { path: "/icon", routePattern: "/icon", routeSegments: [] },
      { path: "/sitemap.xml", routePattern: "/sitemap.xml", routeSegments: [] },
      { path: "/robots.txt", routePattern: "/robots.txt", routeSegments: [] },
    ]);
  });

  it("serves the sitemap children an iterable generateSitemaps result lists", async () => {
    // Next.js' generated sitemap GET reads generateSitemaps() with for...of,
    // as its generateStaticParams does.
    const route = {
      type: "sitemap",
      isDynamic: true,
      filePath: "/tmp/app/sitemap.ts",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/sitemap.xml",
      contentType: "application/xml",
      module: {
        default: () => [{ url: "https://example.com/a" }],
        generateSitemaps: vi.fn(async () => new Set([{ id: "a" }, { id: "b" }])),
      },
    } satisfies MetadataFileRoute;
    const request = (cleanPathname: string) =>
      handleMetadataRouteRequest({ cleanPathname, makeThenableParams, metadataRoutes: [route] });

    expect((await request("/sitemap/b.xml"))?.status).toBe(200);
    // Next.js' generated GET calls generateSitemaps() with no arguments.
    expect(route.module.generateSitemaps).toHaveBeenCalledWith();
    expect((await request("/sitemap/c.xml"))?.status).toBe(404);
    await expect(
      handleMetadataRouteRequest({
        cleanPathname: "/sitemap/a.xml",
        makeThenableParams,
        metadataRoutes: [
          { ...route, module: { ...route.module, generateSitemaps: async () => ({ id: "a" }) } },
        ],
      }),
    ).rejects.toThrow("generateSitemaps() must return an array");
  });

  it("stamps the adapter's build identity on metadata route responses", async () => {
    // No Next.js test port applies: deploy warm-up checks this vinext header
    // against the staged Worker version, as it does for Route Handlers.
    const previousAdapter = getCdnCacheAdapter();
    setCdnCacheAdapter(new DefaultCdnCacheAdapter("build-a"));
    try {
      const response = await handleMetadataRouteRequest({
        cleanPathname: "/robots.txt",
        makeThenableParams,
        metadataRoutes: [
          {
            type: "robots",
            isDynamic: true,
            filePath: "/tmp/app/robots.ts",
            routePrefix: "",
            routeSegments: [],
            servedUrl: "/robots.txt",
            contentType: "text/plain",
            module: { default: () => ({ rules: { userAgent: "*" } }) },
          },
        ],
      });

      expect(response?.status).toBe(200);
      expect(response?.headers.get("X-Vinext-Build-Id")).toBe("build-a");
    } finally {
      setCdnCacheAdapter(previousAdapter);
    }
  });

  it("publishes collected cache tags and cache life for prerender seeding", async () => {
    const response = await withEnvVar("VINEXT_PRERENDER", "1", () =>
      runWithRequestContext(createRequestContext(), () =>
        handleMetadataRouteRequest({
          cleanPathname: "/robots.txt",
          makeThenableParams,
          metadataRoutes: [
            {
              type: "robots",
              isDynamic: true,
              filePath: "/tmp/app/robots.ts",
              routePrefix: "",
              routeSegments: [],
              servedUrl: "/robots.txt",
              contentType: "text/plain",
              module: {
                default: markUseCache(async () => {
                  addCollectedRequestTags(["metadata-user-tag"]);
                  _setRequestScopedCacheLife({ revalidate: 60, expire: 300, stale: 30 });
                  return { rules: { userAgent: "*" } };
                }),
              },
            },
          ],
        }),
      ),
    );

    expect(response?.headers.get("x-next-cache-tags")).toBe("metadata-user-tag");
    expect(response?.headers.get("x-vinext-prerender-cache-life")).toBe(
      '{"revalidate":60,"expire":300,"stale":30}',
    );
  });

  it("does not replay an unrelated cached App Route response as metadata", async () => {
    const response = await handleMetadataRouteRequest({
      cleanPathname: "/api/cached",
      isrRouteKey: (pathname) => pathname,
      async isrGet() {
        throw new Error("unrelated paths must not query the metadata cache");
      },
      makeThenableParams,
      metadataRoutes: [
        {
          type: "robots",
          isDynamic: true,
          filePath: "/tmp/app/robots.ts",
          routePrefix: "",
          routeSegments: [],
          servedUrl: "/robots.txt",
          contentType: "text/plain",
          module: { default: async () => ({ rules: { userAgent: "*" } }) },
        },
      ],
    });

    expect(response).toBeNull();
  });

  it("replays a matched cached response without invoking the metadata function", async () => {
    const response = await handleMetadataRouteRequest({
      cleanPathname: "/robots.txt",
      isrRouteKey: (pathname) => pathname,
      async isrGet(key) {
        expect(key).toBe("/robots.txt");
        return {
          isStale: false,
          value: {
            lastModified: 1,
            value: {
              kind: "APP_ROUTE",
              body: new TextEncoder().encode("User-Agent: *\nAllow: /buildtime\n").buffer,
              headers: {
                "content-type": "text/plain",
                "x-next-cache-tags": "private-tag",
                "x-vinext-metadata-route-cache": "1",
              },
              status: 200,
            },
          },
        };
      },
      makeThenableParams,
      metadataRoutes: [
        {
          type: "robots",
          isDynamic: true,
          filePath: "/tmp/app/robots.ts",
          routePrefix: "",
          routeSegments: [],
          servedUrl: "/robots.txt",
          contentType: "text/plain",
          module: {
            default: async () => {
              throw new Error("cached metadata must not execute at runtime");
            },
          },
        },
      ],
    });

    expect(await response?.text()).toContain("/buildtime");
    expect(response?.headers.get("x-next-cache-tags")).toBeNull();
    expect(response?.headers.has("x-vinext-metadata-route-cache")).toBe(false);
  });

  // Next.js's ResponseCache doesn't resolve the previous entry for an
  // on-demand revalidation, so the metadata function runs and is stored.
  it.each([
    { isStale: false, name: "fresh" },
    { isStale: true, name: "stale" },
  ])("regenerates a $name cached response for an on-demand revalidation", async ({ isStale }) => {
    const isrGet = vi.fn(async () => ({
      isStale,
      value: {
        lastModified: 1,
        value: {
          kind: "APP_ROUTE" as const,
          body: new TextEncoder().encode("User-Agent: *\nAllow: /stored\n").buffer,
          headers: {
            "content-type": "text/plain",
            "x-vinext-metadata-route-cache": "1",
          },
          status: 200,
        },
      },
    }));
    const isrSet = vi.fn(async () => {});
    const scheduleBackgroundRegeneration = vi.fn();

    const response = await runWithRequestContext(
      createRequestContext({ isOnDemandRevalidate: true }),
      () =>
        handleMetadataRouteRequest({
          cleanPathname: "/robots.txt",
          isrRouteKey: (pathname) => pathname,
          isrGet,
          isrSet,
          makeThenableParams,
          metadataRoutes: [
            {
              type: "robots",
              isDynamic: true,
              filePath: "/tmp/app/robots.ts",
              routePrefix: "",
              routeSegments: [],
              servedUrl: "/robots.txt",
              contentType: "text/plain",
              module: {
                default: async () => ({ rules: { userAgent: "*", allow: "/regenerated" } }),
              },
            },
          ],
          scheduleBackgroundRegeneration,
        }),
    );

    expect(await response?.text()).toContain("/regenerated");
    expect(isrGet).not.toHaveBeenCalled();
    expect(scheduleBackgroundRegeneration).not.toHaveBeenCalled();
    expect(isrSet).toHaveBeenCalledTimes(1);
  });

  // Next.js's ResponseCache stores an on-demand revalidation's response,
  // whatever its status.
  it.each([400, 500])("stores a %s response from an on-demand revalidation", async (status) => {
    const isrSet = vi.fn(async () => {});
    const response = await runWithRequestContext(
      createRequestContext({ isOnDemandRevalidate: true }),
      () =>
        handleMetadataRouteRequest({
          cleanPathname: "/icon",
          isrRouteKey: (pathname) => pathname,
          isrGet: async () => null,
          isrSet,
          makeThenableParams,
          metadataRoutes: [
            {
              type: "icon",
              isDynamic: true,
              filePath: "/tmp/app/icon.tsx",
              routePrefix: "",
              routeSegments: [],
              servedUrl: "/icon",
              contentType: "image/png",
              module: { default: async () => new Response("failed", { status }) },
            },
          ],
        }),
    );

    expect(response?.status).toBe(status);
    expect(isrSet).toHaveBeenCalledTimes(1);
  });

  // Next.js batches ResponseCache work by its key and isOnDemandRevalidate, so
  // concurrent on-demand revalidations of one metadata route share a render.
  it("shares one render between concurrent on-demand revalidations", async () => {
    let renders = 0;
    let releaseRender!: () => void;
    const renderReleased = new Promise<void>((resolve) => {
      releaseRender = resolve;
    });
    const isrSet = vi.fn(async () => {});
    const revalidate = () =>
      runWithRequestContext(createRequestContext({ isOnDemandRevalidate: true }), () =>
        handleMetadataRouteRequest({
          cleanPathname: "/robots.txt",
          isrRouteKey: (pathname) => pathname,
          isrGet: async () => null,
          isrSet,
          makeThenableParams,
          metadataRoutes: [
            {
              type: "robots",
              isDynamic: true,
              filePath: "/tmp/app/robots.ts",
              routePrefix: "",
              routeSegments: [],
              servedUrl: "/robots.txt",
              contentType: "text/plain",
              module: {
                default: async () => {
                  renders++;
                  await renderReleased;
                  return { rules: { userAgent: "*", allow: "/regenerated" } };
                },
              },
            },
          ],
        }),
      );

    const pending = [revalidate(), revalidate()];
    await vi.waitFor(() => expect(renders).toBe(1));
    releaseRender();
    const responses = await Promise.all(pending);

    expect(renders).toBe(1);
    expect(isrSet).toHaveBeenCalledTimes(1);
    for (const response of responses) {
      expect(await response?.text()).toContain("/regenerated");
    }
  });

  it("rejects excluded dynamic metadata images without rendering or storing them", async () => {
    let cacheWrites = 0;
    const response = await handleMetadataRouteRequest({
      cleanPathname: "/drafts/private/twitter-image",
      isrRouteKey: (pathname) => pathname,
      async isrGet() {
        return null;
      },
      async isrSet() {
        cacheWrites++;
      },
      makeThenableParams,
      metadataRoutes: [
        {
          type: "twitter-image",
          isDynamic: true,
          filePath: "/tmp/app/drafts/[slug]/twitter-image.tsx",
          routePrefix: "/drafts/[slug]",
          routeSegments: ["drafts", "[slug]"],
          servedUrl: "/drafts/[slug]/twitter-image",
          patternParts: ["drafts", ":slug", "twitter-image"],
          contentType: "image/png",
          module: {
            dynamicParams: false,
            generateStaticParams: () => [{ slug: "public" }],
            default: () => {
              throw new Error("excluded metadata routes must not render");
            },
          },
        },
      ],
    });

    expect(response?.status).toBe(404);
    expect(cacheWrites).toBe(0);
  });

  it("keeps double-encoded metadata params distinct from generated params", async () => {
    const response = await handleMetadataRouteRequest({
      cleanPathname: "/drafts/public%20post/twitter-image",
      makeThenableParams,
      metadataRoutes: [
        {
          type: "twitter-image",
          isDynamic: true,
          filePath: "/tmp/app/drafts/[slug]/twitter-image.tsx",
          routePrefix: "/drafts/[slug]",
          routeSegments: ["drafts", "[slug]"],
          servedUrl: "/drafts/[slug]/twitter-image",
          patternParts: ["drafts", ":slug", "twitter-image"],
          contentType: "image/png",
          module: {
            dynamicParams: false,
            generateStaticParams: () => [{ slug: "public post" }],
            default: () => new Response("encoded alias"),
          },
        },
      ],
      routePathname: "/drafts/public%2520post/twitter-image",
    });

    expect(response?.status).toBe(404);
  });

  // Next.js selects a metadata route by the pathname as sent, so `/%62log/icon`
  // reaches `[lang]/icon`. The decoded cache key belongs to `blog/icon`, so the
  // encoded request neither reads nor writes that entry.
  it("keeps a raw-selected metadata route out of the decoded route's cache entry", async () => {
    const isrGet = vi.fn(async () => null);
    const isrSet = vi.fn(async () => {});
    const metadataRoutes: MetadataRuntimeRoute[] = [
      {
        type: "icon",
        isDynamic: true,
        filePath: "/tmp/app/blog/icon.tsx",
        routePrefix: "/blog",
        routeSegments: ["blog"],
        servedUrl: "/blog/icon",
        contentType: "image/png",
        module: { default: () => new Response("blog icon") },
      },
      {
        type: "icon",
        isDynamic: true,
        filePath: "/tmp/app/[lang]/icon.tsx",
        routePrefix: "/[lang]",
        routeSegments: ["[lang]"],
        servedUrl: "/[lang]/icon",
        patternParts: [":lang", "icon"],
        contentType: "image/png",
        module: {
          default: async ({ params }: { params: Promise<{ lang: string }> }) =>
            new Response(`lang ${(await params).lang}`),
        },
      },
    ];
    const request = (routePathname: string) =>
      handleMetadataRouteRequest({
        cleanPathname: "/blog/icon",
        isrRouteKey: (pathname) => pathname,
        isrGet,
        isrSet,
        makeThenableParams,
        metadataRoutes,
        routePathname,
      });

    await expect((await request("/%62log/icon"))?.text()).resolves.toBe("lang blog");
    expect(isrGet).not.toHaveBeenCalled();
    expect(isrSet).not.toHaveBeenCalled();

    await expect((await request("/blog/icon"))?.text()).resolves.toBe("blog icon");
    expect(isrGet).toHaveBeenCalledWith("/blog/icon");
    expect(isrSet).toHaveBeenCalledOnce();
  });

  it.each([
    ["public%20post", "public%2520post"],
    ["public%2Fpost", "public%252Fpost"],
  ])("uses one decoded param identity for %s", async (generatedSlug, requestSlug) => {
    const response = await handleMetadataRouteRequest({
      cleanPathname: `/drafts/${generatedSlug}/twitter-image`,
      makeThenableParams,
      metadataRoutes: [
        {
          type: "twitter-image",
          isDynamic: true,
          filePath: "/tmp/app/drafts/[slug]/twitter-image.tsx",
          routePrefix: "/drafts/[slug]",
          routeSegments: ["drafts", "[slug]"],
          servedUrl: "/drafts/[slug]/twitter-image",
          patternParts: ["drafts", ":slug", "twitter-image"],
          contentType: "image/png",
          module: {
            dynamicParams: false,
            generateStaticParams: () => [{ slug: generatedSlug }],
            default: async ({ params }: { params: Promise<{ slug: string }> }) =>
              new Response((await params).slug),
          },
        },
      ],
      routePathname: `/drafts/${requestSlug}/twitter-image`,
    });

    expect(response?.status).toBe(200);
    await expect(response?.text()).resolves.toBe(generatedSlug);
  });

  it.each([
    ["undefined", undefined, 200],
    ["null", null, 200],
    ["false", false, 200],
    ["empty array", [], 200],
    ["omitted", Symbol("omitted"), 404],
  ])("handles %s optional catch-all static params", async (_label, value, status) => {
    const staticParams =
      typeof value === "symbol" ? [{}] : [{ path: value as undefined | null | false | never[] }];
    const response = await handleMetadataRouteRequest({
      cleanPathname: "/docs/twitter-image",
      makeThenableParams,
      metadataRoutes: [
        {
          type: "twitter-image",
          isDynamic: true,
          filePath: "/tmp/app/docs/[[...path]]/twitter-image.tsx",
          routePrefix: "/docs/[[...path]]",
          routeSegments: ["docs", "[[...path]]"],
          servedUrl: "/docs/[[...path]]/twitter-image",
          patternParts: ["docs", ":path*", "twitter-image"],
          contentType: "image/png",
          module: {
            dynamicParams: false,
            generateStaticParams: () => staticParams,
            default: () => new Response("empty optional"),
          },
        },
      ],
    });

    expect(response?.status).toBe(status);
  });

  it.each([
    ["incomplete", () => [{ slug: "public" }]],
    ["non-array", () => null],
  ])("rejects %s metadata static params", async (_label, generateStaticParams) => {
    let cacheWrites = 0;
    const response = await handleMetadataRouteRequest({
      cleanPathname: "/teams/private/public/opengraph-image",
      async isrGet() {
        return null;
      },
      async isrSet() {
        cacheWrites++;
      },
      isrRouteKey: (pathname) => pathname,
      makeThenableParams,
      metadataRoutes: [
        {
          type: "opengraph-image",
          isDynamic: true,
          filePath: "/tmp/app/teams/[team]/[slug]/opengraph-image.tsx",
          routePrefix: "/teams/[team]/[slug]",
          routeSegments: ["teams", "[team]", "[slug]"],
          servedUrl: "/teams/[team]/[slug]/opengraph-image",
          patternParts: ["teams", ":team", ":slug", "opengraph-image"],
          contentType: "image/png",
          module: {
            dynamicParams: false,
            generateStaticParams,
            default: () => new Response("private team"),
          },
        },
      ],
    });

    expect(response?.status).toBe(404);
    expect(cacheWrites).toBe(0);
  });

  it("does not add an outer metadata cache around shared use-cache functions in development", async () => {
    let metadataCalls = 0;
    let outerReads = 0;
    let outerWrites = 0;
    const responses = await withEnvVar("NODE_ENV", "development", async () => {
      const defaultExport = registerCachedFunction(async () => {
        metadataCalls++;
        return { rules: { userAgent: "*", allow: `/runtime-${metadataCalls}` } };
      }, "test:metadata-dev-bypass");
      const route = {
        type: "robots",
        isDynamic: true,
        filePath: "/tmp/app/robots.ts",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/robots.txt",
        contentType: "text/plain",
        module: { default: defaultExport },
      } satisfies MetadataFileRoute;
      const request = () =>
        runWithRequestContext(createRequestContext(), () =>
          handleMetadataRouteRequest({
            cleanPathname: "/robots.txt",
            async isrGet() {
              outerReads++;
              return null;
            },
            isrRouteKey: (pathname) => pathname,
            async isrSet() {
              outerWrites++;
            },
            makeThenableParams,
            metadataRoutes: [route],
            scheduleBackgroundRegeneration() {
              throw new Error("development metadata must not schedule ISR regeneration");
            },
          }),
        );
      return [await request(), await request()];
    });

    expect(metadataCalls).toBe(2);
    expect(outerReads).toBe(0);
    expect(outerWrites).toBe(0);
    expect(await responses[0]?.text()).toContain("/runtime-1");
    expect(await responses[1]?.text()).toContain("/runtime-2");
  });

  for (const cacheControl of ["no-store", "no-cache"]) {
    it(`stores static metadata independently of browser Cache-Control: ${cacheControl}`, async () => {
      let outerWrites = 0;
      const response = await handleMetadataRouteRequest({
        cleanPathname: "/icon",
        async isrGet() {
          return null;
        },
        isrRouteKey: (pathname) => pathname,
        async isrSet() {
          outerWrites++;
        },
        makeThenableParams,
        metadataRoutes: [
          {
            type: "icon",
            isDynamic: true,
            filePath: "/tmp/app/icon.tsx",
            routePrefix: "",
            routeSegments: [],
            servedUrl: "/icon",
            contentType: "image/png",
            module: {
              default: markUseCache(
                async () =>
                  new Response("dynamic image", {
                    headers: { "cache-control": cacheControl, "content-type": "image/png" },
                  }),
              ),
            },
          },
        ],
      });

      expect(response?.headers.get("cache-control")).toBe(cacheControl);
      expect(await response?.text()).toBe("dynamic image");
      expect(outerWrites).toBe(1);
    });
  }

  it("does not replay a colliding unmarked App Route cache entry", async () => {
    let metadataCalls = 0;
    const response = await handleMetadataRouteRequest({
      cleanPathname: "/robots.txt",
      isrRouteKey: (pathname) => pathname,
      async isrGet() {
        return {
          isStale: false,
          value: {
            lastModified: 1,
            value: {
              kind: "APP_ROUTE",
              body: new TextEncoder().encode("unrelated app route").buffer,
              headers: { "content-type": "text/plain" },
              status: 200,
            },
          },
        };
      },
      makeThenableParams,
      metadataRoutes: [
        {
          type: "robots",
          isDynamic: true,
          filePath: "/tmp/app/robots.ts",
          routePrefix: "",
          routeSegments: [],
          servedUrl: "/robots.txt",
          contentType: "text/plain",
          module: {
            default: async () => {
              metadataCalls++;
              return { rules: { userAgent: "*", allow: "/runtime" } };
            },
          },
        },
      ],
    });

    expect(metadataCalls).toBe(1);
    expect(await response?.text()).toContain("/runtime");
  });

  it("serves stale metadata while regenerating its value and invalidation tags", async () => {
    let metadataCalls = 0;
    let regenerate: (() => Promise<void>) | undefined;
    const writes: Array<{
      key: string;
      policy: { cacheControl?: unknown; tags?: string[] };
      value: { headers: Record<string, string | string[]>; body: ArrayBuffer };
    }> = [];
    const defaultExport = markUseCache(async () => {
      metadataCalls++;
      _setRequestScopedCacheLife({ revalidate: 60, expire: 300, stale: 30 });
      addCollectedRequestTags(["metadata-user-tag"]);
      return { rules: { userAgent: "*", allow: "/regenerated" } };
    });

    const response = await handleMetadataRouteRequest({
      cleanPathname: "/robots.txt",
      isrRouteKey: (pathname) => `metadata:${pathname}`,
      async isrGet() {
        return {
          isStale: true,
          value: {
            lastModified: 1,
            cacheControl: { revalidate: 60, expire: 300, stale: 30 },
            value: {
              kind: "APP_ROUTE",
              body: new TextEncoder().encode("User-Agent: *\nAllow: /stale\n").buffer,
              headers: {
                "content-type": "text/plain",
                "x-vinext-metadata-route-cache": "1",
              },
              status: 200,
            },
          },
        };
      },
      async isrSet(key, value, policy) {
        writes.push({ key, value, policy });
      },
      makeThenableParams,
      metadataRoutes: [
        {
          type: "robots",
          isDynamic: true,
          filePath: "/tmp/app/robots.ts",
          routePrefix: "",
          routeSegments: ["robots"],
          servedUrl: "/robots.txt",
          contentType: "text/plain",
          module: { default: defaultExport },
        },
      ],
      scheduleBackgroundRegeneration(_key, renderFn) {
        regenerate = renderFn;
      },
    });

    expect(metadataCalls).toBe(0);
    expect(await response?.text()).toContain("/stale");
    expect(regenerate).toBeTypeOf("function");

    await regenerate?.();
    expect(metadataCalls).toBe(1);
    expect(writes).toHaveLength(1);
    expect(writes[0].key).toBe("metadata:/robots.txt");
    expect(writes[0].policy.cacheControl).toEqual({
      revalidate: 60,
      expire: 300,
      stale: 30,
    });
    expect(writes[0].policy.tags).toEqual(
      expect.arrayContaining([
        "/robots.txt",
        "_N_T_/robots.txt",
        "_N_T_/layout",
        "_N_T_/robots/route",
        "metadata-user-tag",
      ]),
    );
    expect(writes[0].value.headers["x-vinext-metadata-route-cache"]).toBe("1");
    expect(new TextDecoder().decode(writes[0].value.body)).toContain("/regenerated");
  });

  // Next.js regenerates a metadata route as an App route handler, under a
  // prerender store, so patch-fetch waits for fresh data when a stale fetch
  // entry is read and the regenerated entry stores the fresh response.
  it("refetches a stale fetch entry in the foreground during metadata route regeneration", async () => {
    let hits = 0;
    const server = createServer((_request, response) => {
      hits += 1;
      response.end(`/fresh-${hits}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/data`;
    const previousHandler = getDataCacheHandler();
    setDataCacheHandler({
      async get(_key, ctx) {
        if (ctx?.kind !== "FETCH") return null;
        return {
          lastModified: Date.now() - 120_000,
          cacheState: "stale",
          value: {
            kind: "FETCH",
            data: { headers: {}, body: Buffer.from("/stale-data").toString("base64"), url },
            revalidate: 60,
          },
        };
      },
      async set() {},
      async revalidateTag() {},
    });
    let regenerate: (() => Promise<void>) | undefined;
    const writes: Array<{ body: ArrayBuffer }> = [];

    try {
      await handleMetadataRouteRequest({
        cleanPathname: "/robots.txt",
        isrRouteKey: (pathname) => `metadata:${pathname}`,
        async isrGet() {
          return {
            isStale: true,
            value: {
              lastModified: 1,
              cacheControl: { revalidate: 60 },
              value: {
                kind: "APP_ROUTE",
                body: new TextEncoder().encode("User-Agent: *\nAllow: /stale\n").buffer,
                headers: {
                  "content-type": "text/plain",
                  "x-vinext-metadata-route-cache": "1",
                },
                status: 200,
              },
            },
          };
        },
        async isrSet(_key, value) {
          writes.push(value as { body: ArrayBuffer });
        },
        makeThenableParams,
        metadataRoutes: [
          {
            type: "robots",
            isDynamic: true,
            filePath: "/tmp/app/robots.ts",
            routePrefix: "",
            routeSegments: ["robots"],
            servedUrl: "/robots.txt",
            contentType: "text/plain",
            module: {
              revalidate: 60,
              async default() {
                const upstream = await fetch(url, { next: { revalidate: 60 } });
                return { rules: { userAgent: "*", allow: await upstream.text() } };
              },
            },
          },
        ],
        scheduleBackgroundRegeneration(_key, renderFn) {
          regenerate = renderFn;
        },
      });

      expect(regenerate).toBeTypeOf("function");
      await regenerate?.();

      expect(writes).toHaveLength(1);
      expect(new TextDecoder().decode(writes[0].body)).toContain("/fresh-1");
    } finally {
      setDataCacheHandler(previousHandler);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.each([
    [307, true],
    [404, true],
    [400, false],
    [500, false],
  ] as const)(
    "handles metadata regeneration status %s consistently with static admission",
    async (status, cacheable) => {
      let metadataCalls = 0;
      let regenerate: (() => Promise<void>) | undefined;
      const writes: unknown[] = [];
      const defaultExport = markUseCache(async () => {
        metadataCalls++;
        return new Response("replacement", { status });
      });

      const response = await handleMetadataRouteRequest({
        cleanPathname: "/icon",
        isrRouteKey: (pathname) => `metadata:${pathname}`,
        async isrGet() {
          return {
            isStale: true,
            value: {
              lastModified: 1,
              cacheControl: { revalidate: 60 },
              value: {
                kind: "APP_ROUTE",
                body: new TextEncoder().encode("stale icon").buffer,
                headers: {
                  "content-type": "image/png",
                  "x-vinext-metadata-route-cache": "1",
                },
                status: 200,
              },
            },
          };
        },
        async isrSet(...args) {
          writes.push(args);
        },
        makeThenableParams,
        metadataRoutes: [
          {
            type: "icon",
            isDynamic: true,
            filePath: "/tmp/app/icon.tsx",
            routePrefix: "",
            routeSegments: ["icon"],
            servedUrl: "/icon",
            contentType: "image/png",
            module: { default: defaultExport },
          },
        ],
        scheduleBackgroundRegeneration(_key, renderFn) {
          regenerate = renderFn;
        },
      });

      expect(metadataCalls).toBe(0);
      expect(response?.status).toBe(200);
      await expect(response?.text()).resolves.toBe("stale icon");
      expect(regenerate).toBeTypeOf("function");

      await regenerate?.();
      expect(metadataCalls).toBe(1);
      expect(writes).toHaveLength(cacheable ? 1 : 0);
    },
  );

  it("does not inspect generateSitemaps on non-sitemap metadata routes", async () => {
    let generateSitemapsReads = 0;
    const route = {
      type: "icon",
      isDynamic: true,
      filePath: "/tmp/app/icon.tsx",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/icon",
      contentType: "image/png",
      module: {
        get generateSitemaps() {
          generateSitemapsReads++;
          return () => [];
        },
        default: () => new Response("icon", { headers: { "Content-Type": "image/png" } }),
      },
    } satisfies MetadataFileRoute;

    const response = await handleMetadataRouteRequest({
      metadataRoutes: [route],
      cleanPathname: "/icon",
      makeThenableParams,
    });

    expect(response?.status).toBe(200);
    expect(generateSitemapsReads).toBe(0);
  });

  it("drops the framing headers of a metadata route's returned Response", async () => {
    // A metadata image route can return a fetch() Response whose body Node
    // decoded while keeping the upstream Content-Length and Content-Encoding.
    const route = {
      type: "icon",
      isDynamic: true,
      filePath: "/tmp/app/icon.tsx",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/icon",
      contentType: "image/png",
      module: {
        default: () =>
          new Response("decoded icon", {
            headers: {
              "Content-Type": "image/png",
              "Content-Encoding": "gzip",
              "Content-Length": "4",
            },
          }),
      },
    } satisfies MetadataFileRoute;

    const response = await handleMetadataRouteRequest({
      metadataRoutes: [route],
      cleanPathname: "/icon",
      makeThenableParams,
    });

    expect(response?.headers.get("content-type")).toBe("image/png");
    expect(response?.headers.has("content-encoding")).toBe(false);
    expect(response?.headers.has("content-length")).toBe(false);
    await expect(response?.text()).resolves.toBe("decoded icon");
  });

  // Next.js strips the framing headers only when sending, so the stored entry
  // keeps them and each replay drops them again.
  it("stores a metadata route's framing headers and drops them from the response and replays", async () => {
    const isrSet = vi.fn<NonNullable<Parameters<typeof handleMetadataRouteRequest>[0]["isrSet"]>>(
      async () => {},
    );
    const route = {
      type: "icon",
      isDynamic: true,
      filePath: "/tmp/app/icon.tsx",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/icon",
      contentType: "image/png",
      module: {
        default: () =>
          new Response("decoded icon", {
            headers: { "Content-Type": "image/png", "Content-Encoding": "gzip" },
          }),
      },
    } satisfies MetadataFileRoute;

    const response = await runWithRequestContext(
      createRequestContext({ isOnDemandRevalidate: true }),
      () =>
        handleMetadataRouteRequest({
          cleanPathname: "/icon",
          isrRouteKey: (pathname) => pathname,
          isrGet: async () => null,
          isrSet,
          makeThenableParams,
          metadataRoutes: [route],
        }),
    );

    expect(response?.headers.has("content-encoding")).toBe(false);
    await expect(response?.text()).resolves.toBe("decoded icon");
    expect(isrSet).toHaveBeenCalledTimes(1);
    const stored = isrSet.mock.calls[0]![1];
    expect(stored.kind === "APP_ROUTE" && stored.headers["content-encoding"]).toBe("gzip");

    const replayed = await handleMetadataRouteRequest({
      cleanPathname: "/icon",
      isrRouteKey: (pathname) => pathname,
      isrGet: async () => ({ isStale: false, value: { lastModified: 1, value: stored } }),
      makeThenableParams,
      metadataRoutes: [route],
    });

    expect(replayed?.headers.get("content-type")).toBe("image/png");
    expect(replayed?.headers.has("content-encoding")).toBe(false);
    await expect(replayed?.text()).resolves.toBe("decoded icon");
  });

  it("serves matched static metadata route file data", async () => {
    const route = {
      type: "icon",
      isDynamic: false,
      filePath: "/tmp/app/icon.png",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/icon.png",
      contentType: "image/png",
      fileDataBase64: btoa("icon-bytes"),
    } satisfies MetadataRuntimeRoute;

    const response = await handleMetadataRouteRequest({
      metadataRoutes: [route],
      cleanPathname: "/icon.png",
      makeThenableParams,
    });

    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toBe("image/png");
    expect(response?.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(
      Array.from(new Uint8Array((await response?.arrayBuffer()) ?? new ArrayBuffer(0))),
    ).toEqual([105, 99, 111, 110, 45, 98, 121, 116, 101, 115]);
  });

  it("keeps static image metadata route cache control stable in development", async () => {
    await withEnvVar("NODE_ENV", "development", async () => {
      const route = {
        type: "apple-icon",
        isDynamic: false,
        filePath: "/tmp/app/apple-icon.png",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/apple-icon.png",
        contentType: "image/png",
        fileDataBase64: btoa("icon-bytes"),
      } satisfies MetadataRuntimeRoute;

      const response = await handleMetadataRouteRequest({
        metadataRoutes: [route],
        cleanPathname: "/apple-icon.png",
        makeThenableParams,
      });

      expect(response?.status).toBe(200);
      expect(response?.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    });
  });

  it("caches metadata route module function lookups", async () => {
    let generateImageMetadataReads = 0;
    const route = {
      type: "icon",
      isDynamic: true,
      filePath: "/tmp/app/icon.tsx",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/icon",
      contentType: "image/png",
      module: {
        get generateImageMetadata() {
          generateImageMetadataReads++;
          return () => [{ id: "small" }];
        },
        default: () => new Response("icon"),
      },
    } satisfies MetadataFileRoute;

    const firstResponse = await handleMetadataRouteRequest({
      metadataRoutes: [route],
      cleanPathname: "/icon/small",
      makeThenableParams,
    });
    const secondResponse = await handleMetadataRouteRequest({
      metadataRoutes: [route],
      cleanPathname: "/icon/small",
      makeThenableParams,
    });

    expect(firstResponse?.status).toBe(200);
    expect(secondResponse?.status).toBe(200);
    expect(generateImageMetadataReads).toBe(1);
  });

  it("checks generateSitemaps once when skipping the generated sitemap base URL", async () => {
    let generateSitemapsReads = 0;
    const route = {
      type: "sitemap",
      isDynamic: true,
      filePath: "/tmp/app/products/sitemap.ts",
      routePrefix: "/products",
      routeSegments: ["products"],
      servedUrl: "/products/sitemap.xml",
      contentType: "application/xml",
      module: {
        get generateSitemaps() {
          generateSitemapsReads++;
          return () => [{ id: 0 }];
        },
        default: () => [{ url: "https://example.com/products/0" }],
      },
    } satisfies MetadataFileRoute;

    const response = await handleMetadataRouteRequest({
      metadataRoutes: [route],
      cleanPathname: "/products/sitemap.xml",
      makeThenableParams,
    });

    expect(response).toBeNull();
    expect(generateSitemapsReads).toBe(1);
  });

  it("passes generated sitemap id as a thenable URL string id", async () => {
    let receivedPromise = false;
    let receivedSyncId: string | undefined;
    let receivedPrimitiveId: string | undefined;
    const route = {
      type: "sitemap",
      isDynamic: true,
      filePath: "/tmp/app/products/sitemap.ts",
      routePrefix: "/products",
      routeSegments: ["products"],
      servedUrl: "/products/sitemap.xml",
      contentType: "application/xml",
      module: {
        generateSitemaps: () => [{ id: 0 }],
        default: async ({
          id,
        }: {
          id: Promise<string | undefined> & {
            toString(): string;
            [Symbol.toPrimitive](): string;
          };
        }) => {
          receivedPromise = id instanceof Promise;
          receivedSyncId = id.toString();
          receivedPrimitiveId = String(id);
          return [{ url: `https://example.com/products/${await id}` }];
        },
      },
    } satisfies MetadataFileRoute;

    const response = await handleMetadataRouteRequest({
      metadataRoutes: [route],
      cleanPathname: "/products/sitemap/0.xml",
      makeThenableParams,
    });

    expect(response?.status).toBe(200);
    expect(receivedPromise).toBe(true);
    expect(receivedSyncId).toBe("0");
    expect(receivedPrimitiveId).toBe("0");
    expect(response?.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(await response?.text()).toContain("https://example.com/products/0");
  });

  it("names the metadata route in cache-scope errors, as Next.js names its work store", async () => {
    // Next.js: use-cache-messages.ts, with the route a metadata route's work
    // store gets from normalizeMetadataPageToRoute (get-metadata-route.ts).
    const connectInCache = registerCachedFunction(async () => {
      await connection();
      return "connected";
    }, "test:metadata-route-connection");
    const messages: string[] = [];
    const readConnection = async () => {
      messages.push(
        await connectInCache().then(
          () => "stored",
          (error: Error) => error.message,
        ),
      );
      return [{ url: "https://example.com/" }];
    };
    const plain = {
      type: "sitemap",
      isDynamic: true,
      filePath: "/tmp/app/blog/sitemap.ts",
      routePrefix: "/blog",
      routeSegments: ["blog"],
      servedUrl: "/blog/sitemap.xml",
      contentType: "application/xml",
      module: { default: readConnection },
    } satisfies MetadataFileRoute;
    const generated = {
      ...plain,
      filePath: "/tmp/app/products/sitemap.ts",
      routePrefix: "/products",
      routeSegments: ["products"],
      servedUrl: "/products/sitemap.xml",
      module: { generateSitemaps: () => [{ id: 0 }], default: readConnection },
    } satisfies MetadataFileRoute;

    await runWithRequestContext(createRequestContext(), async () => {
      for (const cleanPathname of ["/blog/sitemap.xml", "/products/sitemap/0.xml"]) {
        const response = await handleMetadataRouteRequest({
          metadataRoutes: [plain, generated],
          cleanPathname,
          makeThenableParams,
        });
        expect(response?.status).toBe(200);
      }
    });

    const message = (route: string) =>
      `Route "${route}": \`connection()\` can't be called inside \`"use cache"\` because cached functions may run during prerendering, without an incoming request. Call it outside the cached function.\nLearn more: https://nextjs.org/docs/messages/next-request-in-use-cache`;
    expect(messages).toEqual([
      message("/blog/sitemap.xml"),
      message("/products/sitemap/[__metadata_id__]"),
    ]);
  });

  it("throws when matched static metadata route data is missing", async () => {
    const route = {
      type: "icon",
      isDynamic: false,
      filePath: "/tmp/app/icon.png",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/icon.png",
      contentType: "image/png",
    } satisfies MetadataFileRoute;

    await expect(
      handleMetadataRouteRequest({
        metadataRoutes: [route],
        cleanPathname: "/icon.png",
        makeThenableParams,
      }),
    ).rejects.toThrow("Static metadata route /icon.png is missing embedded file data");
  });

  it("throws when matched static metadata route data is corrupt", async () => {
    const route = {
      type: "icon",
      isDynamic: false,
      filePath: "/tmp/app/icon.png",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/icon.png",
      contentType: "image/png",
      fileDataBase64: "%%%",
    } satisfies MetadataRuntimeRoute;

    await expect(
      handleMetadataRouteRequest({
        metadataRoutes: [route],
        cleanPathname: "/icon.png",
        makeThenableParams,
      }),
    ).rejects.toThrow("Failed to decode embedded metadata route file data for /icon.png");
  });

  it("sets explicit cache control on generated metadata route responses", async () => {
    const route = {
      type: "robots",
      isDynamic: true,
      filePath: "/tmp/app/robots.ts",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/robots.txt",
      contentType: "text/plain",
      module: {
        default: () => ({ rules: { userAgent: "*" } }),
      },
    } satisfies MetadataFileRoute;

    const response = await handleMetadataRouteRequest({
      metadataRoutes: [route],
      cleanPathname: "/robots.txt",
      makeThenableParams,
    });

    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
  });

  it("throws the route contract error when robots returns an array", async () => {
    const route = {
      type: "robots",
      isDynamic: true,
      filePath: "/tmp/app/robots.ts",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/robots.txt",
      contentType: "text/plain",
      module: {
        default: () => [],
      },
    } satisfies MetadataFileRoute;

    await expect(
      handleMetadataRouteRequest({
        metadataRoutes: [route],
        cleanPathname: "/robots.txt",
        makeThenableParams,
      }),
    ).rejects.toThrow("Metadata robots routes must return an object.");
  });

  it("throws the route contract error when manifest returns an array", async () => {
    const route = {
      type: "manifest",
      isDynamic: true,
      filePath: "/tmp/app/manifest.ts",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/manifest.webmanifest",
      contentType: "application/manifest+json",
      module: {
        default: () => [],
      },
    } satisfies MetadataFileRoute;

    await expect(
      handleMetadataRouteRequest({
        metadataRoutes: [route],
        cleanPathname: "/manifest.webmanifest",
        makeThenableParams,
      }),
    ).rejects.toThrow("Metadata manifest routes must return an object.");
  });

  it("throws when generateSitemaps returns an entry without id", async () => {
    const route = {
      type: "sitemap",
      isDynamic: true,
      filePath: "/tmp/app/products/sitemap.ts",
      routePrefix: "/products",
      routeSegments: ["products"],
      servedUrl: "/products/sitemap.xml",
      contentType: "application/xml",
      module: {
        generateSitemaps: () => [{}],
        default: () => [{ url: "https://example.com/products/0" }],
      },
    } satisfies MetadataFileRoute;

    await expect(
      handleMetadataRouteRequest({
        metadataRoutes: [route],
        cleanPathname: "/products/sitemap/0.xml",
        makeThenableParams,
      }),
    ).rejects.toThrow("id property is required for every item returned from generateSitemaps");
  });

  it("serves dynamic generated image metadata routes by matched id", async () => {
    let receivedId: Promise<string | undefined> | null = null;
    let receivedSyncId: string | undefined;
    let receivedSlug: string | undefined;
    const route = {
      type: "opengraph-image",
      isDynamic: true,
      filePath: "/tmp/app/blog/[slug]/opengraph-image.tsx",
      routePrefix: "/blog/[slug]",
      routeSegments: ["blog", "[slug]"],
      servedUrl: "/blog/[slug]/opengraph-image",
      patternParts: ["blog", ":slug", "opengraph-image"],
      contentType: "image/png",
      module: {
        generateImageMetadata: async ({ params }: { params: Promise<{ slug: string }> }) => [
          { id: `${(await params).slug}-small` },
        ],
        default: async ({
          id,
          params,
        }: {
          id: Promise<string | undefined> & { toString(): string };
          params: Promise<{ slug: string }> & { slug?: string };
        }) => {
          receivedId = id;
          receivedSyncId = id.toString();
          receivedSlug = params.slug;
          return new Response(`image:${await id}`, {
            headers: { "Content-Type": "image/png" },
          });
        },
      },
    } satisfies MetadataFileRoute;

    const response = await handleMetadataRouteRequest({
      metadataRoutes: [route],
      cleanPathname: "/blog/post/opengraph-image/post-small",
      makeThenableParams,
    });

    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toBe("image/png");
    expect(receivedId).toBeInstanceOf(Promise);
    expect(receivedSyncId).toBe("post-small");
    expect(receivedSlug).toBe("post");
    expect(await response?.text()).toBe("image:post-small");
  });

  // Next.js serves a metadata file below a marker-prefixed dynamic segment at
  // the URL that keeps the marker, its param the rest of the URL segment.
  it("serves a dynamic image below a marker-prefixed dynamic segment", async () => {
    const route = {
      type: "opengraph-image",
      isDynamic: true,
      filePath: "/tmp/app/feed/@modal/(.)[id]/opengraph-image.tsx",
      routePrefix: "/feed/(.)[id]",
      routeSegments: ["feed", "@modal", "(.)[id]"],
      servedUrl: "/feed/(.)[id]/opengraph-image-abc",
      patternParts: routePatternParts("/feed/(.)[id]/opengraph-image-abc"),
      contentType: "image/png",
      module: {
        default: async ({ params }: { params: Promise<{ id: string }> }) =>
          new Response(`image:${(await params).id}`, {
            headers: { "Content-Type": "image/png" },
          }),
      },
    } satisfies MetadataFileRoute;
    const request = (cleanPathname: string) =>
      handleMetadataRouteRequest({ metadataRoutes: [route], cleanPathname, makeThenableParams });

    const response = await request("/feed/(.)a%20b/opengraph-image-abc");
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe("image:a b");
    expect(await request("/feed/a%20b/opengraph-image-abc")).toBeNull();
  });

  it("serves only generated params below a marker-prefixed dynamic segment with dynamicParams = false", async () => {
    const route = {
      type: "opengraph-image",
      isDynamic: true,
      filePath: "/tmp/app/feed/@modal/(.)[id]/opengraph-image.tsx",
      routePrefix: "/feed/(.)[id]",
      routeSegments: ["feed", "@modal", "(.)[id]"],
      servedUrl: "/feed/(.)[id]/opengraph-image-abc",
      patternParts: routePatternParts("/feed/(.)[id]/opengraph-image-abc"),
      contentType: "image/png",
      module: {
        dynamicParams: false,
        generateStaticParams: () => [{ id: "1" }],
        default: async ({ params }: { params: Promise<{ id: string }> }) =>
          new Response(`image:${(await params).id}`, {
            headers: { "Content-Type": "image/png" },
          }),
      },
    } satisfies MetadataFileRoute;
    const request = (cleanPathname: string) =>
      handleMetadataRouteRequest({ metadataRoutes: [route], cleanPathname, makeThenableParams });

    const generated = await request("/feed/(.)1/opengraph-image-abc");
    expect(generated?.status).toBe(200);
    expect(await generated?.text()).toBe("image:1");
    expect((await request("/feed/(.)999/opengraph-image-abc"))?.status).toBe(404);
  });

  it("uses framework cache control for a raw metadata Response without authored policy", async () => {
    // Ported from Next.js: test/e2e/app-dir/metadata-dynamic-routes/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-dynamic-routes/index.test.ts
    const route = {
      type: "opengraph-image",
      isDynamic: true,
      filePath: "/tmp/app/opengraph-image.tsx",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/opengraph-image",
      contentType: "image/png",
      module: {
        default: () => new Response("image", { headers: { "Content-Type": "image/png" } }),
      },
    } satisfies MetadataFileRoute;

    const response = await handleMetadataRouteRequest({
      metadataRoutes: [route],
      cleanPathname: "/opengraph-image",
      makeThenableParams,
    });

    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toBe("image/png");
    expect(response?.headers.get("cache-control")).toBe(
      "s-maxage=31536000, stale-while-revalidate",
    );
  });

  it("returns 404 for unknown or invalid generated image ids", async () => {
    const route = {
      type: "icon",
      isDynamic: true,
      filePath: "/tmp/app/icon.tsx",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/icon",
      contentType: "image/png",
      module: {
        generateImageMetadata: async () => [{ id: "small" }],
        default: () => new Response("icon"),
      },
    } satisfies MetadataFileRoute;

    const unknownResponse = await handleMetadataRouteRequest({
      metadataRoutes: [route],
      cleanPathname: "/icon/large",
      makeThenableParams,
    });
    const invalidResponse = await handleMetadataRouteRequest({
      metadataRoutes: [route],
      cleanPathname: "/icon/bad/id",
      makeThenableParams,
    });

    expect(unknownResponse?.status).toBe(404);
    expect(invalidResponse).toBeNull();
  });

  it("throws when dynamic image metadata routes return non-Response values", async () => {
    const route = {
      type: "opengraph-image",
      isDynamic: true,
      filePath: "/tmp/app/opengraph-image.tsx",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/opengraph-image",
      contentType: "image/png",
      module: {
        default: () => ({ broken: true }),
      },
    } satisfies MetadataFileRoute;

    await expect(
      handleMetadataRouteRequest({
        metadataRoutes: [route],
        cleanPathname: "/opengraph-image",
        makeThenableParams,
      }),
    ).rejects.toThrow(
      "Dynamic metadata opengraph-image route /opengraph-image must return a Response.",
    );
  });
});

// Under Cache Components, Next.js prerenders a metadata route as an App Route
// after a prospective pass whose errors it ignores, at build and when it
// regenerates the route (route-modules/app-route/module.ts,
// prerenderToResponse).
describe("metadata route prospective errors under Cache Components", () => {
  function robotsThrowingFirstCall(onCall?: (call: number) => void) {
    const state = { calls: 0 };
    const route: MetadataRuntimeRoute = {
      type: "robots",
      isDynamic: true,
      filePath: "/tmp/app/robots.ts",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/robots.txt",
      contentType: "text/plain",
      module: {
        default: async () => {
          state.calls += 1;
          onCall?.(state.calls);
          if (state.calls === 1) throw new Error("BOOM (first call)");
          return { rules: { userAgent: "*", allow: `/call-${state.calls}` } };
        },
      },
    };
    return { route, state };
  }

  async function revalidateOnDemand(
    route: MetadataRuntimeRoute,
    options: { cacheComponents?: boolean; draftModeSecret?: string; request?: Request } = {},
  ) {
    const isrSet = vi.fn(async (_key: string, _value: unknown, _policy: unknown) => {});
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await runWithRequestContext(
        createRequestContext({
          isOnDemandRevalidate: true,
          ...(options.request
            ? {
                headersContext: {
                  ...headersContextFromRequest(options.request),
                  draftModeSecret: options.draftModeSecret,
                },
              }
            : {}),
        }),
        () =>
          handleMetadataRouteRequest({
            cacheComponents: options.cacheComponents,
            cleanPathname: "/robots.txt",
            isrRouteKey: (pathname) => pathname,
            isrGet: async () => null,
            isrSet,
            makeThenableParams,
            metadataRoutes: [route],
          }),
      );
      return { consoleError: [...consoleError.mock.calls], isrSet, response };
    } finally {
      consoleError.mockRestore();
    }
  }

  it("calls an on-demand revalidation's route again when its first call throws", async () => {
    const { route, state } = robotsThrowingFirstCall();
    const result = await revalidateOnDemand(route, { cacheComponents: true });

    expect(state.calls).toBe(2);
    expect(await result.response?.text()).toContain("/call-2");
    expect(result.isrSet).toHaveBeenCalledTimes(1);
    expect(result.consoleError).toEqual([]);
  });

  it("keeps a discarded call's tags and cache life out of the stored entry", async () => {
    const { route } = robotsThrowingFirstCall((call) => {
      addCollectedRequestTags([call === 1 ? "discarded-call" : "kept-call"]);
      _setRequestScopedCacheLife({ revalidate: call === 1 ? 5 : 60 });
    });
    const result = await revalidateOnDemand(route, { cacheComponents: true });

    const policy = result.isrSet.mock.calls[0]?.[2] as {
      cacheControl: { revalidate: number };
      tags: string[];
    };
    expect(policy.tags).toContain("kept-call");
    expect(policy.tags).not.toContain("discarded-call");
    expect(policy.cacheControl.revalidate).toBe(60);
  });

  it("calls an on-demand revalidation's route once when its first call succeeds", async () => {
    const state = { calls: 0 };
    const route: MetadataRuntimeRoute = {
      ...robotsThrowingFirstCall().route,
      module: {
        default: async () => {
          state.calls += 1;
          return { rules: { userAgent: "*", allow: "/once" } };
        },
      },
    };
    const result = await revalidateOnDemand(route, { cacheComponents: true });

    expect(state.calls).toBe(1);
    expect(await result.response?.text()).toContain("/once");
  });

  it("keeps an on-demand revalidation's first call that read the live request", async () => {
    // At runtime a request API resolves with the request's own values. A
    // second call could return what the first read without reading it
    // again, and be stored as static, so the first call is kept, as before.
    const { route, state } = robotsThrowingFirstCall((call) => {
      if (call === 1) markDynamicUsage();
    });
    await expect(revalidateOnDemand(route, { cacheComponents: true })).rejects.toThrow(
      "BOOM (first call)",
    );
    expect(state.calls).toBe(1);
  });

  it("keeps the live request from a discarded call's queued work", async () => {
    // Work the first call queued runs after it is discarded, while the
    // retry waits for its cache reads. Reading the request there could leave
    // request data in module state for the second call to store as static.
    let lateRead: Promise<string | null> | undefined;
    const { route, state } = robotsThrowingFirstCall((call) => {
      if (call !== 1) return;
      setTimeout(() => {
        lateRead = headers().then(
          (requestHeaders) => requestHeaders.get("x-secret"),
          () => "rejected",
        );
      }, 0);
    });
    const result = await revalidateOnDemand(route, {
      cacheComponents: true,
      request: new Request("https://example.test/robots.txt", { headers: { "x-secret": "s" } }),
    });

    expect(state.calls).toBe(2);
    expect(await result.response?.text()).toContain("/call-2");
    expect(await lateRead).toBe("rejected");
  });

  it("keeps the live request from queued work of a nested scope the discarded call opened", async () => {
    // A nested unified scope copies the context it starts in. Work it queued
    // before the call was discarded must not read the request either.
    let lateRead: Promise<string | null> | undefined;
    const { route, state } = robotsThrowingFirstCall((call) => {
      if (call !== 1) return;
      void runWithNavigationContext(() => {
        setTimeout(() => {
          lateRead = headers().then(
            (requestHeaders) => requestHeaders.get("x-secret"),
            () => "rejected",
          );
        }, 0);
      });
    });
    const result = await revalidateOnDemand(route, {
      cacheComponents: true,
      request: new Request("https://example.test/robots.txt", { headers: { "x-secret": "s" } }),
    });

    expect(state.calls).toBe(2);
    expect(await result.response?.text()).toContain("/call-2");
    expect(await lateRead).toBe("rejected");
  });

  it("keeps a discarded draft-mode call's queued cache work out of the data cache", async () => {
    // The discarded call's queued work can no longer read the request, but it
    // is still draft mode, so an unstable_cache call there must not store
    // preview data in the shared cache.
    const dataCacheSet = vi.spyOn(getDataCacheHandler(), "set");
    let lateCall: Promise<string> | undefined;
    const { route, state } = robotsThrowingFirstCall((call) => {
      if (call !== 1) return;
      setTimeout(() => {
        lateCall = unstable_cache(async () => "preview", ["discarded-draft-mode-call"])();
      }, 0);
    });
    try {
      const result = await revalidateOnDemand(route, {
        cacheComponents: true,
        draftModeSecret: "secret",
        request: new Request("https://example.test/robots.txt", {
          headers: { cookie: "__prerender_bypass=secret" },
        }),
      });

      expect(state.calls).toBe(2);
      expect(await result.response?.text()).toContain("/call-2");
      expect(await lateCall).toBe("preview");
      expect(dataCacheSet).not.toHaveBeenCalled();
    } finally {
      dataCacheSet.mockRestore();
    }
  });

  it("calls the route again when its first call throws while regenerating an expired entry", async () => {
    // An expired entry is regenerated in the foreground, which Next.js
    // prerenders as it does a background regeneration.
    const { route, state } = robotsThrowingFirstCall();
    const isrSet = vi.fn(async (_key: string, _value: unknown, _policy: unknown) => {});
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await runWithRequestContext(createRequestContext(), () =>
        handleMetadataRouteRequest({
          cacheComponents: true,
          cleanPathname: "/robots.txt",
          isrRouteKey: (pathname) => pathname,
          async isrGet() {
            return {
              isExpired: true,
              isStale: true,
              value: {
                lastModified: 1,
                cacheControl: { revalidate: 60, expire: 300 },
                value: {
                  kind: "APP_ROUTE",
                  body: new TextEncoder().encode("User-Agent: *\nAllow: /expired\n").buffer,
                  headers: { "content-type": "text/plain", "x-vinext-metadata-route-cache": "1" },
                  status: 200,
                },
              },
            };
          },
          isrSet,
          makeThenableParams,
          metadataRoutes: [route],
        }),
      );

      expect(state.calls).toBe(2);
      expect(await response?.text()).toContain("/call-2");
      expect(isrSet).toHaveBeenCalledTimes(1);
      expect(consoleError.mock.calls.flat().map(String).join("\n")).not.toContain(
        "BOOM (first call)",
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it("calls an on-demand revalidation's route once without Cache Components", async () => {
    const { route, state } = robotsThrowingFirstCall();
    await expect(revalidateOnDemand(route)).rejects.toThrow("BOOM (first call)");
    expect(state.calls).toBe(1);
  });

  it("calls a background regeneration's route again when its first call throws", async () => {
    const { route, state } = robotsThrowingFirstCall();
    let regenerate: (() => Promise<void>) | undefined;
    const writes: Array<{ key: string; body: string }> = [];
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await handleMetadataRouteRequest({
        cacheComponents: true,
        cleanPathname: "/robots.txt",
        isrRouteKey: (pathname) => `metadata:${pathname}`,
        async isrGet() {
          return {
            isStale: true,
            value: {
              lastModified: 1,
              cacheControl: { revalidate: 60 },
              value: {
                kind: "APP_ROUTE",
                body: new TextEncoder().encode("User-Agent: *\nAllow: /stale\n").buffer,
                headers: {
                  "content-type": "text/plain",
                  "x-vinext-metadata-route-cache": "1",
                },
                status: 200,
              },
            },
          };
        },
        async isrSet(key, value) {
          writes.push({ key, body: new TextDecoder().decode(value.body) });
        },
        makeThenableParams,
        metadataRoutes: [route],
        scheduleBackgroundRegeneration(_key, renderFn) {
          regenerate = renderFn;
        },
      });
      expect(await response?.text()).toContain("/stale");

      await regenerate?.();
      expect(state.calls).toBe(2);
      expect(writes).toEqual([
        { key: "metadata:/robots.txt", body: expect.stringContaining("/call-2") },
      ]);
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("calls the route once for a request it doesn't prerender", async () => {
    // A plain cache miss renders as before: no client-facing request pays
    // for a second call.
    const { route, state } = robotsThrowingFirstCall();
    await expect(
      handleMetadataRouteRequest({
        cacheComponents: true,
        cleanPathname: "/robots.txt",
        makeThenableParams,
        metadataRoutes: [route],
      }),
    ).rejects.toThrow("BOOM (first call)");
    expect(state.calls).toBe(1);
  });
});

describe("metadata route cacheability registration", () => {
  it("applies development metadata defaults to immutable Response headers", async () => {
    await withEnvVar("NODE_ENV", "development", async () => {
      const { response } = await handleWithAdmission("/event/london/42/opengraph-image", [
        dynamicImageRoute(() => Response.redirect("https://example.com/image.png", 307)),
      ]);
      expect(response?.status).toBe(307);
      expect(response?.headers.get("Location")).toBe("https://example.com/image.png");
      expect(response?.headers.get("Cache-Control")).toBe("no-cache, no-store");
      expect(response?.body).toBeNull();
    });
  });

  async function handleWithAdmission(
    cleanPathname: string,
    metadataRoutes: MetadataRuntimeRoute[],
    options: Partial<Parameters<typeof handleMetadataRouteRequest>[0]> = {},
  ): Promise<{ response: Response | null; state: RouteCacheabilityState }> {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request(`https://example.com${cleanPathname}`),
      null,
      "build-a",
      true,
    );
    const response = await runWithRequestContext(
      createRequestContext({
        executionContext: context,
        headersContext: { headers: new Headers({ "x-visitor": "alice" }), cookies: new Map() },
      }),
      () =>
        handleMetadataRouteRequest({
          cleanPathname,
          makeThenableParams,
          metadataRoutes,
          ...options,
        }),
    );
    return {
      response,
      state: Reflect.get(context, CACHEABILITY_REQUEST_STATE) as RouteCacheabilityState,
    };
  }

  function dynamicImageRoute(response: () => Response): MetadataRuntimeRoute {
    return {
      type: "opengraph-image",
      isDynamic: true,
      filePath: "/tmp/app/event/[city]/[eventId]/opengraph-image.tsx",
      routePrefix: "/event/[city]/[eventId]",
      routeSegments: ["event", "[city]", "[eventId]"],
      servedUrl: "/event/[city]/[eventId]/opengraph-image",
      patternParts: ["event", ":city", ":eventId", "opengraph-image"],
      contentType: "image/png",
      // Next.js stores a metadata route under a dynamic segment only when
      // it generates its params.
      module: { default: response, generateStaticParams: () => [] },
    };
  }

  it.each([
    [undefined, "private, max-age=300"],
    ["public, max-age=1", "private, max-age=300"],
    ["public, max-age=1", undefined],
  ])(
    "captures metadata stream policy from %s to %s after EOF",
    async (initialPolicy, finalPolicy) => {
      const write = vi.fn();
      const route = dynamicImageRoute(() => {
        const response = new Response(
          new ReadableStream(
            {
              pull(controller) {
                if (finalPolicy) response.headers.set("Cache-Control", finalPolicy);
                else response.headers.delete("Cache-Control");
                controller.enqueue(new TextEncoder().encode("image"));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: initialPolicy ? { "Cache-Control": initialPolicy } : {} },
        );
        return response;
      });
      route.module!.revalidate = 2;
      const { response, state } = await handleWithAdmission(
        "/event/london/42/opengraph-image",
        [route],
        { isrSet: write, isrRouteKey: (path) => path },
      );
      if (finalPolicy) expect(response?.headers.get("Cache-Control")).toBe(finalPolicy);
      else expect(response?.headers.get("Cache-Control")).toContain("s-maxage=2");
      expect(write).toHaveBeenCalledOnce();
      expect(write.mock.calls[0][1].headers["cache-control"]).toBe(finalPolicy);
      expect(state.explicitResponseCachePolicy === true).toBe(finalPolicy !== undefined);
    },
  );

  it.each([
    [307, true],
    [404, true],
    [400, false],
    [500, false],
  ] as const)(
    "classifies metadata status %s consistently for framework and edge storage",
    async (status, cacheable) => {
      const write = vi.fn();
      const { response, state } = await handleWithAdmission(
        "/event/london/42/opengraph-image",
        [
          dynamicImageRoute(
            () =>
              new Response("not an image", {
                status,
                headers: { "Cache-Control": "public, max-age=300" },
              }),
          ),
        ],
        { isrSet: write, isrRouteKey: (path) => path },
      );
      expect(response?.status).toBe(status);
      expect(response?.headers.get("Cache-Control")).toBe("public, max-age=300");
      expect(state.outcome?.cacheable).toBe(cacheable);
      expect(write).toHaveBeenCalledTimes(cacheable ? 1 : 0);
    },
  );

  // Probed against next@16.2.7 (webpack and Turbopack): under a dynamic
  // segment, Next.js stores a metadata route only when static generation is
  // enabled for its own module.
  it.each([
    ["without generateStaticParams", {}, "/event/london/42/opengraph-image", false],
    ["with revalidate alone", { revalidate: 60 }, "/event/london/42/opengraph-image", false],
    ["with revalidate = false", { revalidate: false }, "/event/london/42/opengraph-image", false],
    [
      "with generateStaticParams",
      { generateStaticParams: () => [] },
      "/event/london/42/opengraph-image",
      true,
    ],
    [
      "with generateImageMetadata",
      { generateImageMetadata: () => [{ id: "small" }] },
      "/event/london/42/opengraph-image/small",
      true,
    ],
    [
      "with dynamic = force-static",
      { dynamic: "force-static" },
      "/event/london/42/opengraph-image",
      true,
    ],
    ["with dynamic = error", { dynamic: "error" }, "/event/london/42/opengraph-image", true],
  ] as const)(
    "stores a dynamic-segment metadata route %s like Next.js",
    async (_label, config, pathname, cacheable) => {
      const route = dynamicImageRoute(() => new Response("image"));
      delete route.module!.generateStaticParams;
      Object.assign(route.module!, config);
      const write = vi.fn();
      const read = vi.fn(async () => null);
      const { response, state } = await handleWithAdmission(pathname, [route], {
        isrGet: read,
        isrSet: write,
        isrRouteKey: (path) => path,
      });
      expect(response?.status).toBe(200);
      expect(state.outcome?.cacheable).toBe(cacheable);
      expect(read).toHaveBeenCalledTimes(cacheable ? 1 : 0);
      expect(write).toHaveBeenCalledTimes(cacheable ? 1 : 0);
      if (!cacheable) expect(response?.headers.get("Cache-Control")).toContain("no-store");
    },
  );

  it.each([
    ["with dynamicParams = false", { dynamicParams: false }, false],
    ["with generateStaticParams", { generateStaticParams: () => [] }, true],
  ] as const)(
    "stores a dynamic-segment sitemap %s like Next.js",
    async (_label, config, cacheable) => {
      const route: MetadataRuntimeRoute = {
        type: "sitemap",
        isDynamic: true,
        filePath: "/tmp/app/event/[city]/sitemap.ts",
        routePrefix: "/event/[city]",
        routeSegments: ["event", "[city]"],
        servedUrl: "/event/[city]/sitemap.xml",
        patternParts: ["event", ":city", "sitemap.xml"],
        contentType: "application/xml",
        module: { default: () => [], ...config },
      };
      const write = vi.fn();
      const read = vi.fn(async () => null);
      const { response, state } = await handleWithAdmission("/event/london/sitemap.xml", [route], {
        isrGet: read,
        isrSet: write,
        isrRouteKey: (path) => path,
      });
      expect(response?.status).toBe(200);
      expect(state.outcome?.cacheable).toBe(cacheable);
      expect(read).toHaveBeenCalledTimes(cacheable ? 1 : 0);
      expect(write).toHaveBeenCalledTimes(cacheable ? 1 : 0);
    },
  );

  it.each(["auto", "force-static"])(
    "observes late metadata request reads in %s mode",
    async (dynamic) => {
      const route = dynamicImageRoute(
        () =>
          new Response(
            new ReadableStream({
              async pull(controller) {
                const visitor = (await headers()).get("x-visitor") ?? "anonymous";
                controller.enqueue(new TextEncoder().encode(visitor));
                controller.close();
              },
            }),
            { headers: { "Cache-Control": "private, max-age=300" } },
          ),
      );
      route.module!.dynamic = dynamic;
      const writes = vi.fn();
      const { response, state } = await runWithRequestContext(
        createRequestContext({
          headersContext: { headers: new Headers({ "x-visitor": "alice" }), cookies: new Map() },
        }),
        () =>
          handleWithAdmission("/event/london/42/opengraph-image", [route], {
            isrGet: async () => null,
            isrSet: writes,
            isrRouteKey: (path) => path,
          }),
      );
      expect(state.outcome?.cacheable).toBe(dynamic === "force-static");
      expect(writes).toHaveBeenCalledTimes(dynamic === "force-static" ? 1 : 0);
      await expect(response?.text()).resolves.toBe(
        dynamic === "force-static" ? "anonymous" : "alice",
      );
    },
  );

  it("does not read or write metadata ISR in draft mode", async () => {
    const read = vi.fn(async () => null);
    const write = vi.fn();
    const response = await runWithRequestContext(
      createRequestContext({
        headersContext: { headers: new Headers(), cookies: new Map(), draftModeEnabled: true },
      }),
      () =>
        handleMetadataRouteRequest({
          cleanPathname: "/event/london/42/opengraph-image",
          makeThenableParams,
          metadataRoutes: [
            dynamicImageRoute(
              () => new Response("draft", { headers: { "Cache-Control": "public, max-age=300" } }),
            ),
          ],
          isrGet: read,
          isrSet: write,
          isrRouteKey: (path) => path,
        }),
    );
    await expect(response?.text()).resolves.toBe("draft");
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("preserves cookie-derived draft mode under force-static metadata", async () => {
    const read = vi.fn(async () => null);
    const write = vi.fn();
    const route = dynamicImageRoute(() => new Response("draft"));
    route.module!.dynamic = "force-static";
    const response = await runWithRequestContext(
      createRequestContext({
        headersContext: {
          headers: new Headers(),
          get cookies() {
            return new Map([["__prerender_bypass", "secret"]]);
          },
          draftModeSecret: "secret",
        },
      }),
      () =>
        handleMetadataRouteRequest({
          cleanPathname: "/event/london/42/opengraph-image",
          makeThenableParams,
          metadataRoutes: [route],
          isrGet: read,
          isrSet: write,
          isrRouteKey: (path) => path,
        }),
    );
    await expect(response?.text()).resolves.toBe("draft");
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each(["before", "body"])(
    "preserves a draft disable cookie set %s metadata rendering",
    async (when) => {
      const read = vi.fn(async () => null);
      const write = vi.fn();
      await runWithRequestContext(
        createRequestContext({
          headersContext: {
            headers: new Headers(),
            cookies: new Map(),
            draftModeEnabled: true,
            draftModeSecret: "secret",
          },
        }),
        async () => {
          if (when === "before") (await draftMode()).disable();
          const response = await handleMetadataRouteRequest({
            cleanPathname: "/event/london/42/opengraph-image",
            makeThenableParams,
            metadataRoutes: [
              dynamicImageRoute(
                () =>
                  new Response(
                    new ReadableStream({
                      async pull(controller) {
                        if (when === "body") (await draftMode()).disable();
                        controller.enqueue(new TextEncoder().encode("disabled"));
                        controller.close();
                      },
                    }),
                  ),
              ),
            ],
            isrGet: read,
            isrSet: write,
            isrRouteKey: (path) => path,
          });
          await expect(response?.text()).resolves.toBe("disabled");
          expect(getDraftModeCookieHeader()).toContain("__prerender_bypass=");
        },
      );
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    },
  );

  it("does not write metadata ISR after a handler enables draft mode", async () => {
    const write = vi.fn();
    const route = dynamicImageRoute(
      () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              (await draftMode()).enable();
              controller.enqueue(new TextEncoder().encode("draft"));
              controller.close();
            },
          }),
          { headers: { "Cache-Control": "no-store" } },
        ),
    );
    const response = await runWithRequestContext(
      createRequestContext({
        headersContext: {
          headers: new Headers(),
          cookies: new Map(),
          draftModeEnabled: false,
          draftModeSecret: "secret",
        },
      }),
      () =>
        handleMetadataRouteRequest({
          cleanPathname: "/event/london/42/opengraph-image",
          makeThenableParams,
          metadataRoutes: [route],
          isrGet: async () => null,
          isrSet: write,
          isrRouteKey: (path) => path,
        }),
    );
    await expect(response?.text()).resolves.toBe("draft");
    expect(write).not.toHaveBeenCalled();
  });

  it.each([0, 1, 60])(
    "caps metadata cacheLife %s by the route's revalidate",
    async (revalidate) => {
      const write = vi.fn();
      const route = dynamicImageRoute(() => {
        _setRequestScopedCacheLife({ revalidate, expire: 300 });
        return new Response("image", { headers: { "Cache-Control": "public, max-age=3600" } });
      });
      route.module!.revalidate = 2;
      const { response, state } = await handleWithAdmission(
        "/event/london/42/opengraph-image",
        [route],
        {
          isrGet: async () => null,
          isrSet: write,
          isrRouteKey: (path) => path,
        },
      );
      expect(state.outcome?.cacheable).toBe(revalidate > 0);
      if (revalidate > 0) {
        expect(write.mock.calls[0]?.[2].cacheControl).toEqual({
          revalidate: Math.min(2, revalidate),
          expire: 300,
        });
        expect(state.outcome?.cacheControl).toContain(`s-maxage=${Math.min(2, revalidate)}`);
        expect(state.outcome?.tags).toContain("_N_T_/event/london/42/opengraph-image");
      } else expect(write).not.toHaveBeenCalled();
      await response?.body?.cancel();
    },
  );

  it("registers the route pattern rather than the concrete path", async () => {
    const { state } = await handleWithAdmission("/event/london/42/opengraph-image", [
      dynamicImageRoute(() => new Response("png")),
    ]);

    expect(state.route).toEqual({
      kind: "app-route",
      pattern: "/event/:city/:eventId/opengraph-image",
    });
  });

  it("registers generated sitemaps under their base route", async () => {
    const { state } = await handleWithAdmission("/products/sitemap/0.xml", [
      {
        type: "sitemap",
        isDynamic: true,
        filePath: "/tmp/app/products/sitemap.ts",
        routePrefix: "/products",
        routeSegments: ["products"],
        servedUrl: "/products/sitemap.xml",
        contentType: "application/xml",
        module: {
          generateSitemaps: () => [{ id: 0 }],
          default: async () => [],
        },
      },
    ]);

    expect(state.route).toEqual({ kind: "app-route", pattern: "/products/sitemap.xml" });
  });

  it("does not register a request that matches no metadata route", async () => {
    const { response, state } = await handleWithAdmission("/event/london/42/twitter-image", [
      dynamicImageRoute(() => new Response("png")),
    ]);

    expect(response).toBeNull();
    expect(state.route).toBeUndefined();
  });

  it.each(["public, max-age=31536000", "no-store", "private, max-age=300"])(
    "records authored %s independently of shared admission",
    async (policy) => {
      const { response, state } = await handleWithAdmission("/event/london/42/opengraph-image", [
        dynamicImageRoute(() => new Response("png", { headers: { "Cache-Control": policy } })),
      ]);

      expect(response?.headers.get("cache-control")).toBe(policy);
      expect(state.explicitResponseCachePolicy).toBe(true);
    },
  );

  it("does not record the framework default as an explicit policy", async () => {
    const { state } = await handleWithAdmission("/event/london/42/opengraph-image", [
      dynamicImageRoute(() => new Response("png")),
    ]);

    expect(state.route?.kind).toBe("app-route");
    expect(state.explicitResponseCachePolicy).toBeUndefined();
  });

  it("does not record serialized or static metadata as an explicit policy", async () => {
    const robots = await handleWithAdmission("/robots.txt", [
      {
        type: "robots",
        isDynamic: true,
        filePath: "/tmp/app/robots.ts",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/robots.txt",
        contentType: "text/plain",
        module: { default: () => ({ rules: { userAgent: "*", allow: "/" } }) },
      },
    ]);
    const favicon = await handleWithAdmission("/favicon.ico", [
      {
        type: "favicon",
        isDynamic: false,
        filePath: "/tmp/app/favicon.ico",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/favicon.ico",
        contentType: "image/x-icon",
        fileDataBase64: btoa("icon"),
      },
    ]);

    expect(robots.state.route).toEqual({ kind: "app-route", pattern: "/robots.txt" });
    expect(robots.state.explicitResponseCachePolicy).toBeUndefined();
    expect(favicon.state.route).toEqual({ kind: "app-route", pattern: "/favicon.ico" });
    expect(favicon.state.explicitResponseCachePolicy).toBeUndefined();
  });

  it("does not record a replayed use-cache entry as an explicit policy", async () => {
    const { response, state } = await handleWithAdmission(
      "/robots.txt",
      [
        {
          type: "robots",
          isDynamic: true,
          filePath: "/tmp/app/robots.ts",
          routePrefix: "",
          routeSegments: [],
          servedUrl: "/robots.txt",
          contentType: "text/plain",
          module: {
            default: markUseCache(async () => {
              throw new Error("cached metadata must not execute at runtime");
            }),
          },
        },
      ],
      {
        isrRouteKey: (pathname) => pathname,
        async isrGet() {
          return {
            isStale: false,
            value: {
              lastModified: 1,
              value: {
                kind: "APP_ROUTE",
                body: new TextEncoder().encode("User-Agent: *\n").buffer,
                headers: {
                  "content-type": "text/plain",
                  "x-vinext-metadata-route-cache": "1",
                },
                status: 200,
              },
            },
          };
        },
      },
    );

    expect(await response?.text()).toBe("User-Agent: *\n");
    expect(state.route).toEqual({ kind: "app-route", pattern: "/robots.txt" });
    expect(state.explicitResponseCachePolicy).toBeUndefined();
  });
});

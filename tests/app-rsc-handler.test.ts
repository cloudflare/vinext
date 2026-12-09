import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  computeRscCacheBustingSearchParam,
  createRscRequestHeaders,
  createRscRequestUrl,
  VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM,
  VINEXT_RSC_VARY_HEADER,
} from "../packages/vinext/src/server/app-rsc-cache-busting.js";
import { createAppRscHandler } from "../packages/vinext/src/server/app-rsc-combined-handler.js";
import {
  renderPagesFallback as renderPagesBridge,
  type PagesEntry,
} from "../packages/vinext/src/server/app-pages-bridge.js";
import {
  VINEXT_PAGES_NO_FALLBACK_HEADER,
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  RSC_HEADER,
  VINEXT_CACHE_HEADER,
  VINEXT_INTERCEPTION_ID_HEADER,
  VINEXT_MW_CTX_HEADER,
  VINEXT_PARAMS_HEADER,
  VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
  VINEXT_ROUTE_MISS_HEADER,
  VINEXT_PRERENDER_NOT_FOUND_PATH,
  VINEXT_PRERENDER_NOT_FOUND_RENDER_ERROR,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_PRERENDER_SECRET_HEADER,
  VINEXT_PRERENDER_SEGMENT_DATA_HEADER,
  VINEXT_PRERENDER_SEGMENT_DATA_PATH,
  VINEXT_SPECIAL_ERROR_STATUS_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { pagesNoFallbackHeaderValue } from "../packages/vinext/src/server/pages-no-fallback.js";
import { createTrackedAppRouteRequest } from "../packages/vinext/src/server/app-route-handler-runtime.js";
import { readActionFormDataWithLimit } from "../packages/vinext/src/server/app-server-action-execution.js";
import { getRequestContext } from "../packages/vinext/src/shims/unified-request-context.js";
import { cacheForRequest } from "../packages/vinext/src/shims/cache-for-request.js";
import { captureFrameworkRequestRoute } from "../packages/vinext/src/server/request-tracing.js";
import { markRouteMissResponse } from "../packages/vinext/src/server/route-miss-response.js";
import {
  addPregeneratedConcretePath,
  addPregeneratedRoute,
  clearPregeneratedConcretePaths,
} from "../packages/vinext/src/server/pregenerated-concrete-paths.js";
import { traceCachedResponseStart } from "../packages/vinext/src/server/response-start-tracing.js";
import {
  APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
  type AppWorkerResponseStageProps,
  type DispatchAppWorkerResponseStage,
} from "../packages/vinext/src/server/app-worker-stages.js";
import { PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER } from "../packages/vinext/src/server/worker-stages.js";
import { VINEXT_CACHE_IDENTITY_ORIGIN } from "../packages/vinext/src/server/multi-stage.js";
import type { PagesRouteDataKind } from "../packages/vinext/src/server/pages-route-data-kind.js";
import type { NextRewrite } from "../packages/vinext/src/config/next-config.js";
import { createAppRscRouteMatcher } from "../packages/vinext/src/server/app-rsc-route-matching.js";
import type { AppRscHandlerRoute } from "../packages/vinext/src/server/app-rsc-handler.js";
import { applyAppMiddleware } from "../packages/vinext/src/server/app-middleware.js";
import { markLocaleRedirect } from "../packages/vinext/src/server/pages-i18n.js";
import { mergeMiddlewareResponseHeaders } from "../packages/vinext/src/server/middleware-response-headers.js";
import { sealForwardedMiddlewareContext } from "../packages/vinext/src/server/forwarded-middleware-context.js";
import { applyLocaleToRoutes } from "../packages/vinext/src/config/config-matchers.js";
import { NextResponse, type NextRequest } from "../packages/vinext/src/shims/server.js";
import {
  handleMetadataRouteRequest,
  isMetadataRouteRequestPath,
  metadataRouteAnswersRewrittenPath,
  type MetadataRuntimeRoute,
} from "../packages/vinext/src/server/metadata-route-response.js";
import type { MiddlewareModule } from "../packages/vinext/src/server/middleware-runtime.js";
import { makeThenableParams } from "../packages/vinext/src/shims/thenable-params.js";
import {
  appIsrRscKey,
  getRevalidateSecret,
  PRERENDER_REVALIDATE_HEADER,
  PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER,
} from "../packages/vinext/src/server/isr-cache.js";
import {
  cookies as requestCookies,
  draftMode,
  getHeadersContext,
  headers as requestHeaders,
} from "../packages/vinext/src/shims/headers.js";
import { readStaticFileSignal } from "../packages/vinext/src/server/static-file-signal.js";
import { readImageOptimizationSignal } from "../packages/vinext/src/server/image-optimization.js";
import { _isOnDemandRevalidate } from "../packages/vinext/src/shims/cache-request-state.js";
import { publicFileRouteKey } from "../packages/vinext/src/utils/public-file-path.js";
import {
  runWithExecutionContext,
  type ExecutionContextLike,
} from "../packages/vinext/src/shims/request-context.js";
import {
  beginRouteCacheability,
  CACHEABILITY_REQUEST_STATE,
  type RouteCacheabilityState,
} from "../packages/vinext/src/shims/cacheability-classification.js";
import {
  DefaultCdnCacheAdapter,
  setCdnCacheAdapter,
  type CdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";
import {
  markEdgeRouteHandlerLinkHeaders,
  markFrameworkLinkHeaders,
  serializeResponseStageLinkProvenance,
  serializeResponseStageRouteHandlerCachePolicy,
} from "../packages/vinext/src/server/app-response-header-provenance.js";
import { dispatchAppRouteHandler } from "../packages/vinext/src/server/app-route-handler-dispatch.js";
import {
  cacheabilityManifestPageState,
  cacheabilityManifestRouteKey,
  projectCacheabilityManifestForRequestStage,
  type CacheabilityManifest,
  type CacheabilityManifestRoute,
  type CacheabilityRepresentation,
} from "../packages/vinext/src/server/cacheability-manifest.js";
import { createWorkerCacheabilityAdmissionContext } from "../packages/vinext/src/server/cacheability-request.js";
import { registerFrameworkTracingIntegration } from "../packages/vinext/src/server/tracer.js";
import type { ResolvedFrameworkSpanDescriptor } from "../packages/vinext/src/server/framework-tracer.js";
import { workUnitAsyncStorage } from "../packages/vinext/src/shims/internal/work-unit-async-storage.js";
import { getServerActionNotFoundMessage } from "../packages/vinext/src/server/server-action-not-found.js";

/** A Next.js router state tree that refetches from the root. */
const FLIGHT_REFETCH_TREE = encodeURIComponent(JSON.stringify(["", {}, null, "refetch"]));

const capturedFindPageComponentsSpans: ResolvedFrameworkSpanDescriptor[] = [];
let captureFindPageComponentsSpans = false;
const capturedNotFoundSpans: Array<{
  descriptor: ResolvedFrameworkSpanDescriptor;
  parentType: string | undefined;
}> = [];
let captureNotFoundSpans = false;
let activeCapturedSpan: ResolvedFrameworkSpanDescriptor | undefined;
registerFrameworkTracingIntegration({
  id: "app-rsc-handler-find-page-components-test",
  enterSpan(descriptor, callback) {
    if (captureFindPageComponentsSpans && descriptor.type === "NextNodeServer.findPageComponents") {
      capturedFindPageComponentsSpans.push(descriptor);
    }
    return callback({ setAttribute() {} });
  },
});
registerFrameworkTracingIntegration({
  id: "app-rsc-handler-not-found-test",
  enterSpan(descriptor, callback) {
    if (!captureNotFoundSpans) return callback({ setAttribute() {} });
    const parent = activeCapturedSpan;
    capturedNotFoundSpans.push({ descriptor, parentType: parent?.type });
    activeCapturedSpan = descriptor;
    const result = callback({ setAttribute() {} });
    if (result instanceof Promise) {
      return result.finally(() => {
        activeCapturedSpan = parent;
      }) as typeof result;
    }
    activeCapturedSpan = parent;
    return result;
  },
});

type TestRoute = {
  __loadPage?: unknown;
  __loadRouteHandler?: unknown;
  canUseCanonicalLoadingShell?: boolean;
  forceDynamic?: boolean;
  isDynamic: boolean;
  layouts?: readonly unknown[];
  layoutTreePositions?: readonly number[];
  params?: readonly string[];
  page?: { default?: unknown } | null;
  pattern: string;
  rootParamNames?: readonly string[];
  routeHandler?: { GET?: () => Response; runtime?: string } | null;
  routeSegments: readonly string[];
  slots?: AppRscHandlerRoute["slots"];
};

type HandlerOptions = Parameters<typeof createAppRscHandler<TestRoute>>[0];
type TestHandlerOptions = HandlerOptions & {
  metadataRoutes?: readonly MetadataRuntimeRoute[];
  middlewareFilePath?: string | null;
  isMiddlewareProxy?: boolean;
  middlewareModule?: MiddlewareModule | null;
};
type DispatchMatchedPage = HandlerOptions["dispatchMatchedPage"];
type DispatchMatchedRouteHandler = HandlerOptions["dispatchMatchedRouteHandler"];

function createPageRoute(overrides: Partial<TestRoute> = {}): TestRoute {
  return {
    __loadPage() {},
    isDynamic: false,
    page: { default() {} },
    pattern: "/about",
    routeSegments: ["about"],
    ...overrides,
  };
}

const TEST_FORWARDED_MW_CTX_KEY = "test-forwarded-mw-ctx-key";

function sealedForwardedContext(context: Record<string, unknown>): string {
  return sealForwardedMiddlewareContext(TEST_FORWARDED_MW_CTX_KEY, JSON.stringify(context));
}

function createHandler(overrides: Partial<TestHandlerOptions> = {}) {
  const route = createPageRoute();

  return createAppRscHandler<TestRoute>({
    assetPrefix: overrides.assetPrefix,
    basePath: overrides.basePath ?? "/docs",
    buildId: overrides.buildId ?? "build-id",
    cacheabilityRequestProjection: overrides.cacheabilityRequestProjection,
    clearRequestContext: overrides.clearRequestContext ?? (() => {}),
    collectPrefetchHints: overrides.collectPrefetchHints,
    configHeaders: overrides.configHeaders ?? [
      {
        source: "/about",
        headers: [{ key: "x-test-header", value: "applied" }],
      },
    ],
    configRedirects: overrides.configRedirects ?? [],
    configRewrites: overrides.configRewrites ?? {
      afterFiles: [],
      beforeFiles: [],
      fallback: [],
    },
    createPprFallbackShells: overrides.createPprFallbackShells,
    readRouteTreeSkeleton: overrides.readRouteTreeSkeleton,
    draftModeSecret: overrides.draftModeSecret ?? "test-draft-secret",
    devForwardedMiddlewareContextKey:
      overrides.devForwardedMiddlewareContextKey ?? TEST_FORWARDED_MW_CTX_KEY,
    dispatchMatchedPage:
      overrides.dispatchMatchedPage ??
      (async () => new Response("page", { status: 200, headers: { "x-from-dispatch": "page" } })),
    dispatchMatchedRouteHandler:
      overrides.dispatchMatchedRouteHandler ?? (async () => new Response("route", { status: 200 })),
    ensureRouteLoaded: overrides.ensureRouteLoaded,
    ensureInstrumentation: overrides.ensureInstrumentation,
    isDynamicParamsMiss: overrides.isDynamicParamsMiss,
    handleProgressiveActionRequest:
      "handleProgressiveActionRequest" in overrides
        ? overrides.handleProgressiveActionRequest
        : async () => null,
    handleMetadataRouteRequest:
      overrides.handleMetadataRouteRequest ??
      (overrides.metadataRoutes
        ? (cleanPathname, routePathname) =>
            handleMetadataRouteRequest({
              metadataRoutes: overrides.metadataRoutes!,
              cleanPathname,
              makeThenableParams,
              routePathname,
            })
        : undefined),
    handleServerActionRequest:
      "handleServerActionRequest" in overrides
        ? overrides.handleServerActionRequest
        : async () => null,
    isMetadataRoutePath:
      overrides.isMetadataRoutePath ??
      (overrides.metadataRoutes
        ? (cleanPathname) => isMetadataRouteRequestPath(overrides.metadataRoutes!, cleanPathname)
        : undefined),
    i18nConfig: overrides.i18nConfig ?? null,
    imageConfig: overrides.imageConfig,
    isMetadataRoute: overrides.isMetadataRoute,
    metadataRouteAnswersPath:
      overrides.metadataRouteAnswersPath ??
      (overrides.metadataRoutes
        ? (pathname) => metadataRouteAnswersRewrittenPath(overrides.metadataRoutes!, pathname)
        : undefined),
    isDev: overrides.isDev ?? true,
    hasInterceptionId: overrides.hasInterceptionId ?? (() => false),
    matchInterceptRoute: overrides.matchInterceptRoute,
    matchPagesRoute: overrides.matchPagesRoute,
    matchRoute:
      overrides.matchRoute ??
      ((pathname: string) =>
        pathname === "/about"
          ? {
              params: {},
              route,
            }
          : null),
    matchRequestRoute: overrides.matchRequestRoute,
    matchRawRequestRoute: overrides.matchRawRequestRoute,
    runMiddleware:
      overrides.runMiddleware ??
      (overrides.middlewareModule
        ? (options) =>
            applyAppMiddleware({
              basePath: "/docs",
              ...options,
              filePath: overrides.middlewareFilePath ?? undefined,
              i18nConfig: overrides.i18nConfig ?? null,
              isProxy: overrides.isMiddlewareProxy ?? false,
              module: overrides.middlewareModule!,
              skipTrailingSlashRedirect: overrides.skipTrailingSlashRedirect,
              trailingSlash: overrides.trailingSlash ?? false,
            })
        : undefined),
    publicFiles: overrides.publicFiles ?? new Set<string>(),
    registerCacheAdapters: () => {},
    renderNotFound: overrides.renderNotFound ?? (async () => null),
    renderPagesFallback: overrides.renderPagesFallback,
    renderPagesNotFound: overrides.renderPagesNotFound,
    renderResponseStageLocally: overrides.renderResponseStageLocally,
    rootParamNamesByPattern: overrides.rootParamNamesByPattern,
    setNavigationContext: overrides.setNavigationContext ?? (() => {}),
    skipTrailingSlashRedirect: overrides.skipTrailingSlashRedirect,
    skipProxyUrlNormalize: overrides.skipProxyUrlNormalize,
    staticParamsMap: overrides.staticParamsMap ?? {},
    trailingSlash: overrides.trailingSlash ?? false,
    validateDevRequestOrigin: overrides.validateDevRequestOrigin ?? (() => null),
  });
}

function prerenderRouteParamsHeader(payload: unknown): string {
  return encodeURIComponent(JSON.stringify(payload));
}

function cacheabilityContext(state: RouteCacheabilityState): ExecutionContextLike {
  const context: ExecutionContextLike = { waitUntil() {} };
  Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
  return context;
}

function useSplitPolicyAdapter(): void {
  setCdnCacheAdapter({
    buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
    ownsBackgroundRevalidation: false,
    responsePolicy: {
      isHeader: (name) => name.toLowerCase() === "cdn-cache-control",
      readCacheControl: (headers) =>
        headers.get("CDN-Cache-Control") ?? headers.get("Cache-Control"),
      hasExplicitNonCacheablePolicy: () => false,
    },
    async get() {
      return null;
    },
    async revalidateTag() {},
    async set() {},
  });
}

afterEach(() => setCdnCacheAdapter(new DefaultCdnCacheAdapter()));

describe("createAppRscHandler", () => {
  // Next.js inserts the default locale into the request pathname only; later
  // rules match a config rewrite's destination as-is (resolve-routes.ts).
  describe("i18n rewrite chains", () => {
    const i18nConfig = { locales: ["en", "fr"], defaultLocale: "en" };
    const routes = new Map(
      ["/middle", "/final"].map((pattern) => [
        pattern,
        createPageRoute({ pattern, routeSegments: [pattern.slice(1)] }),
      ]),
    );

    async function renderedPatternFor(
      configRewrites: HandlerOptions["configRewrites"],
      init?: RequestInit,
      url = "https://example.test/docs/start",
    ) {
      const handler = createHandler({
        configHeaders: [],
        configRewrites,
        dispatchMatchedPage: async (options) => new Response(options.route.pattern),
        i18nConfig,
        matchRoute: (pathname: string) => {
          const route = routes.get(pathname);
          return route ? { params: {}, route } : null;
        },
      });
      const response = await handler(new Request(url, init), null);
      return response.status === 200 ? await response.text() : response.status;
    }

    const localized = (rewrites: NextRewrite[]) =>
      applyLocaleToRoutes<NextRewrite>(rewrites, i18nConfig, "rewrite");

    it("does not continue a locale:false destination through a later ordinary rule", async () => {
      expect(
        await renderedPatternFor({
          afterFiles: [],
          beforeFiles: [
            { source: "/en/start", destination: "/middle", locale: false },
            ...localized([{ source: "/middle", destination: "/final" }]),
          ],
          fallback: [],
        }),
      ).toBe("/middle");
    });

    it.each(["afterFiles", "fallback"] as const)(
      "continues a %s locale:false chain through the unprefixed destination",
      async (phase) => {
        const configRewrites: HandlerOptions["configRewrites"] = {
          afterFiles: [],
          beforeFiles: [],
          fallback: [],
        };
        configRewrites[phase].push(
          { source: "/en/start", destination: "/missing", locale: false },
          { source: "/missing", destination: "/final", locale: false },
        );
        expect(await renderedPatternFor(configRewrites)).toBe("/final");
      },
    );

    it.each(["afterFiles", "fallback"] as const)(
      "routes a server action outside basePath through a %s locale:false chain like a page request",
      async (phase) => {
        // Next.js routes an action POST as it routes the page: it has no
        // action-only pass over the late rewrites. A `basePath: false`
        // destination without the basePath reaches no filesystem route
        // (resolve-routes.ts:303-308 and router-utils/filesystem.ts:705-716,
        // v16.4.6), so the chain ends in a 404 rather than at `/final`.
        const configRewrites: HandlerOptions["configRewrites"] = {
          afterFiles: [],
          beforeFiles: [],
          fallback: [],
        };
        configRewrites[phase].push(
          { source: "/en/start", destination: "/missing", locale: false, basePath: false },
          { source: "/missing", destination: "/final", locale: false, basePath: false },
        );
        expect(
          await renderedPatternFor(
            configRewrites,
            { method: "POST", headers: { "next-action": "action-id" } },
            "https://example.test/start",
          ),
        ).toBe(404);
      },
    );

    // A `basePath: false` destination that spells the basePath is under it:
    // Next.js decides by the destination's prefix, then routes it with the
    // basePath removed (resolve-routes.ts:303-308, router-utils/filesystem.ts:
    // 705-716, v16.4.6).
    it.each([
      ["beforeFiles", "GET"],
      ["afterFiles", "GET"],
      ["fallback", "GET"],
      ["beforeFiles", "a server action"],
      ["afterFiles", "a server action"],
      ["fallback", "a server action"],
    ] as const)(
      "serves a %s basePath:false destination that includes the basePath for %s outside basePath",
      async (phase, kind) => {
        const configRewrites: HandlerOptions["configRewrites"] = {
          afterFiles: [],
          beforeFiles: [],
          fallback: [],
        };
        configRewrites[phase].push(
          { source: "/en/start", destination: "/missing", locale: false, basePath: false },
          { source: "/missing", destination: "/docs/final", locale: false, basePath: false },
        );
        expect(
          await renderedPatternFor(
            configRewrites,
            kind === "GET"
              ? undefined
              : { method: "POST", headers: { "next-action": "action-id" } },
            "https://example.test/start",
          ),
        ).toBe("/final");
      },
    );

    it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
      "answers 404 for a %s basePath:false destination outside the basePath",
      async (phase) => {
        const configRewrites: HandlerOptions["configRewrites"] = {
          afterFiles: [],
          beforeFiles: [],
          fallback: [],
        };
        configRewrites[phase].push({
          source: "/en/start",
          destination: "/final",
          locale: false,
          basePath: false,
        });
        expect(
          await renderedPatternFor(configRewrites, undefined, "https://example.test/start"),
        ).toBe(404);
      },
    );

    it("continues a locale:false chain through the unprefixed destination", async () => {
      expect(
        await renderedPatternFor({
          afterFiles: [],
          beforeFiles: [
            { source: "/en/start", destination: "/middle", locale: false },
            { source: "/middle", destination: "/final", locale: false },
          ],
          fallback: [],
        }),
      ).toBe("/final");
    });
  });

  it.each([
    ["/docs/", false, "/docs/other/"],
    ["/docs/", true, null],
    ["/docs", false, "/docs/"],
  ])(
    "matches the i18n trailingSlash root redirect for raw %s (skipProxyUrlNormalize: %s)",
    async (rawPathname, skipProxyUrlNormalize, location) => {
      // resolve-routes.ts re-adds the root slash (`maybeAddTrailingSlash`)
      // only when the raw request pathname, basePath included, ends with `/`
      // and proxy URL normalization is on. So the locale root rule never
      // matches a raw `/docs`; Next.js's internal basePath root redirect
      // (`/docs` → `/docs/`, load-custom-routes.ts:822-831, v16.4.6) does,
      // because resolve-routes.ts:367-400 folds `/docs/en` back to `/docs`
      // for internal routes.
      const i18nConfig = { locales: ["en", "fr"], defaultLocale: "en" };
      const handler = createHandler({
        configRedirects: applyLocaleToRoutes(
          [{ source: "/", destination: "/other/", permanent: false }],
          i18nConfig,
          "redirect",
          { trailingSlash: true },
        ),
        i18nConfig,
        skipProxyUrlNormalize,
        trailingSlash: true,
      });

      const response = await handler(new Request(`https://example.test${rawPathname}`), null);

      expect(response.headers.get("location")).toBe(location);
    },
  );

  // App routes own explicit locale segments and match the literal pathname,
  // but the default locale config matching splices into a locale-less
  // request must not reach them through a generated `/:nextInternalLocale`
  // destination (cloudflare/vinext#4463). Without the fix, `/old/123` on the
  // `nl-NL` domain was routed as `/nl-NL/plain/123` and the `[lang]`
  // catch-all claimed it instead of `app/plain/[id]`.
  // Ported from Next.js: test/e2e/app-dir/i18n-app-pages-domain-routing
  // (vercel/next.js#98726).
  describe.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "App routing through a Pages i18n %s config rewrite",
    (phase) => {
      const i18nConfig = {
        locales: ["en-US", "nl-NL"],
        defaultLocale: "en-US",
        domains: [
          { domain: "en.example.test", defaultLocale: "en-US", http: true as const },
          { domain: "nl.example.test", defaultLocale: "nl-NL", http: true as const },
        ],
      };
      const plainRoute = createPageRoute({
        isDynamic: true,
        pattern: "/plain/:id",
        routeSegments: ["plain", "[id]"],
      });
      const langRoute = createPageRoute({
        isDynamic: true,
        pattern: "/:lang/:slug+",
        routeSegments: ["[lang]", "[...slug]"],
      });
      const createI18nRewriteHandler = () => {
        const rewrites = applyLocaleToRoutes(
          [
            { source: "/old/:id", destination: "/plain/:id" },
            { source: "/nl-NL/explicit/:id", destination: "/en-US/plain/:id", locale: false },
          ],
          i18nConfig,
          "rewrite",
          { basePath: "" },
        );
        const matchRoute = (pathname: string) => {
          if (/^\/plain\/[^/]+$/.test(pathname)) return { params: {}, route: plainRoute };
          // Only rewrite destinations reach the catch-all here, so a request
          // such as `/nl-NL/old/123` still takes the fallback rewrites.
          if (/^\/(?:en-US|nl-NL)\/plain\/[^/]+$/.test(pathname)) {
            return { params: {}, route: langRoute };
          }
          return null;
        };
        return createHandler({
          basePath: "",
          configHeaders: [],
          configRewrites: {
            afterFiles: phase === "afterFiles" ? rewrites : [],
            beforeFiles: phase === "beforeFiles" ? rewrites : [],
            fallback: phase === "fallback" ? rewrites : [],
          },
          dispatchMatchedPage: async ({ cleanPathname, route }) =>
            new Response(`${route.pattern} ${cleanPathname}`),
          i18nConfig,
          matchRequestRoute: matchRoute,
          matchRoute,
        });
      };

      it.each([
        ["en.example.test", "/old/123", "/plain/:id /plain/123"],
        ["nl.example.test", "/old/123", "/plain/:id /plain/123"],
        // An explicit locale in the request survives the generated rewrite.
        ["nl.example.test", "/nl-NL/old/123", "/:lang/:slug+ /nl-NL/plain/123"],
        ["en.example.test", "/en-US/old/123", "/:lang/:slug+ /en-US/plain/123"],
        // So does one the destination names itself.
        ["nl.example.test", "/explicit/123", "/:lang/:slug+ /en-US/plain/123"],
      ])("routes %s%s to %s", async (host, pathname, rendered) => {
        const response = await createI18nRewriteHandler()(
          new Request(`http://${host}${pathname}`),
          null,
        );

        expect(response.status).toBe(200);
        await expect(response.text()).resolves.toBe(rendered);
      });
    },
  );

  it.each([
    [true, "/docs?q=1", "/docs/?q=1"],
    [true, "/DOCS", "/docs/"],
    [false, "/docs/?q=1", "/docs?q=1"],
    [false, "/DOCS/", "/docs"],
  ])(
    "redirects the basePath root before config redirects (trailingSlash: %s, %s)",
    async (trailingSlash, requestPath, location) => {
      // Next.js's priority basePath root redirect (load-custom-routes.ts) runs
      // before custom redirects and matches case-insensitively.
      const handler = createHandler({
        configRedirects: [{ source: "/", destination: "/other", permanent: false }],
        trailingSlash,
      });

      const response = await handler(new Request(`https://example.test${requestPath}`), null);

      expect(response.status).toBe(308);
      expect(response.headers.get("location")).toBe(location);
    },
  );

  it.each([
    [true, "/docs/en", "/docs/", false],
    [true, "/docs/en/", null, false],
    [true, "/docs/en/", "/docs/", true],
    [false, "/docs/", null, false],
  ])(
    "matches the basePath root redirect like Next.js with i18n (trailingSlash: %s, %s → %s, skipProxyUrlNormalize: %s)",
    async (trailingSlash, requestPath, location, skipProxyUrlNormalize) => {
      // Observed against real Next.js 16.2.7: internal routes see the root
      // after the default locale is inserted and stripped again.
      const handler = createHandler({
        i18nConfig: { locales: ["en", "fr"], defaultLocale: "en" },
        renderNotFound: async () => new Response("root", { status: 404 }),
        skipProxyUrlNormalize,
        trailingSlash,
      });

      const response = await handler(new Request(`https://example.test${requestPath}`), null);

      expect(response.headers.get("location")).toBe(location);
      if (location) expect(response.status).toBe(308);
    },
  );

  it("does not redirect a hybrid Pages root data request to the basePath root", async () => {
    // The data URL is rebuilt as the bare basePath before App routing.
    const renderPagesFallback = vi.fn(async () => new Response("data"));
    const handler = createHandler({
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback,
      trailingSlash: true,
    });

    const response = await handler(
      new Request("https://example.test/docs/_next/data/build-id/index.json"),
      null,
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("data");
    expect(renderPagesFallback).toHaveBeenCalledOnce();
  });

  it("keeps the request query on a domain default-locale redirect", async () => {
    const i18nConfig = {
      locales: ["en", "fr"],
      defaultLocale: "en",
      domains: [{ domain: "example.fr", defaultLocale: "fr", http: true as const }],
    };
    const handler = createHandler({
      configRedirects: applyLocaleToRoutes(
        [{ source: "/old", destination: "/new", permanent: false }],
        i18nConfig,
        "redirect",
        { basePath: "/docs" },
      ),
      i18nConfig,
    });

    const documentResponse = await handler(
      new Request("https://example.test/docs/fr/old?x=1"),
      null,
    );
    expect(documentResponse.status).toBe(307);
    expect(documentResponse.headers.get("location")).toBe("http://example.fr/docs/new?x=1");

    // An RSC navigation keeps the whole query, `_rsc` included, as Next.js
    // does (test/e2e/app-dir/rsc-query-routing).
    const headers = createRscRequestHeaders();
    const rscUrl = new URL(
      await createRscRequestUrl("/docs/fr/old?x=1", headers),
      "https://example.test",
    );
    const rscResponse = await handler(new Request(rscUrl, { headers }), null);
    expect(rscResponse.status).toBe(307);
    const rscLocation = new URL(rscResponse.headers.get("location")!);
    expect(`${rscLocation.origin}${rscLocation.pathname}`).toBe("http://example.fr/docs/new");
    expect([...rscLocation.searchParams]).toEqual([...rscUrl.searchParams]);
    expect(rscLocation.searchParams.get("x")).toBe("1");
    expect(rscLocation.searchParams.has("_rsc")).toBe(true);
  });

  // Ported from Next.js: test/e2e/invalid-static-asset-404-app
  // https://github.com/vercel/next.js/tree/canary/test/e2e/invalid-static-asset-404-app
  it.each(["", "/assets", "https://cdn.example.test/assets"])(
    "returns static misses before rendering not-found with assetPrefix %s",
    async (assetPrefix) => {
      const renderNotFound = vi.fn(async () => {
        throw new Error("the custom not-found page must not render for an asset miss");
      });
      const handler = createHandler({ assetPrefix, renderNotFound });
      const prefix = assetPrefix ? "/assets" : "";
      const response = await handler(
        new Request(`https://example.test${prefix || "/docs"}/_next/static/missing.js`),
        null,
      );
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.text()).toBe("Not Found");
      expect(renderNotFound).not.toHaveBeenCalled();
    },
  );

  it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "classifies the unmatched destination of %s rewrites",
    async (phase) => {
      const handler = createHandler({
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [],
          [phase]: [
            { source: "/_next/static/to-page", destination: "/missing-page" },
            { source: "/to-asset", destination: "/_next/static/missing.js" },
          ],
        },
        renderNotFound: async () =>
          new Response("custom not found", {
            status: 404,
            headers: { "content-type": "text/html" },
          }),
      });
      const page = await handler(
        new Request("https://example.test/docs/_next/static/to-page"),
        null,
      );
      expect(page.headers.get("content-type")).toBe("text/html");
      expect(await page.text()).toBe("custom not found");
      const asset = await handler(new Request("https://example.test/docs/to-asset"), null);
      expect(asset.status).toBe(404);
      expect(await asset.text()).toBe("Not Found");
    },
  );

  // Ported from Next.js: test/e2e/app-dir/not-found-non-document{,-dynamic}
  // https://github.com/vercel/next.js/tree/v16.4.6/test/e2e/app-dir/not-found-non-document-dynamic
  describe("subresource requests to unknown paths", () => {
    const renderedNotFound = async () =>
      new Response("custom not found page", {
        status: 404,
        headers: { "content-type": "text/html; charset=utf-8" },
      });

    it.each(["image", "font", "manifest", "script", "style"])(
      "answers sec-fetch-dest %s with a plain-text 404 without rendering not-found",
      async (dest) => {
        const renderNotFound = vi.fn(renderedNotFound);
        const handler = createHandler({ renderNotFound });
        const response = await handler(
          new Request("https://example.test/docs/web-app-manifest-192x192.png", {
            headers: {
              "sec-fetch-dest": dest,
              "sec-fetch-mode": "no-cors",
              "sec-fetch-site": "same-origin",
            },
          }),
          null,
        );
        expect(response.status).toBe(404);
        expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        expect(response.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(await response.text()).toBe("Not Found");
        expect(renderNotFound).not.toHaveBeenCalled();
      },
    );

    it.each([
      { name: "document", headers: { "sec-fetch-dest": "document" } },
      { name: "fetch (empty)", headers: { "sec-fetch-dest": "empty" } },
      { name: "missing sec-fetch-dest", headers: {} as Record<string, string> },
    ])("still renders the not-found page for a $name request", async ({ headers }) => {
      const renderNotFound = vi.fn(renderedNotFound);
      const handler = createHandler({ renderNotFound });
      const response = await handler(
        new Request("https://example.test/docs/does-not-exist", { headers }),
        null,
      );
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(await response.text()).toBe("custom not found page");
      expect(renderNotFound).toHaveBeenCalledTimes(1);
    });

    it("renders the not-found page for a non-GET subresource request", async () => {
      const renderNotFound = vi.fn(renderedNotFound);
      const handler = createHandler({ renderNotFound });
      const response = await handler(
        new Request("https://example.test/docs/does-not-exist", {
          method: "POST",
          headers: { "sec-fetch-dest": "image" },
        }),
        null,
      );
      expect(response.status).toBe(404);
      expect(renderNotFound).toHaveBeenCalledTimes(1);
      await response.text();
    });
  });

  // Next.js sends every 404 of a route it couldn't match with its never-cache
  // policy, even when a next.config rule sets a matching Cache-Control.
  describe("an unmatched route's 404", () => {
    const NEVER_CACHE = "private, no-cache, no-store, max-age=0, must-revalidate";
    const cacheableConfigHeaders = [
      {
        source: "/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
      },
      {
        source: "/:path*",
        basePath: false as const,
        headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
      },
    ];

    it.each([
      {
        name: "rendered not-found page",
        renderNotFound: async () => new Response("rendered not found", { status: 404 }),
        url: "https://example.test/docs/missing",
      },
      {
        name: "plain fallback",
        renderNotFound: async () => null,
        url: "https://example.test/docs/missing",
      },
      {
        // A basePath: false rewrite lets the request reach routing.
        name: "unrewritten request outside the basePath",
        renderNotFound: async () => null,
        url: "https://example.test/elsewhere",
      },
    ])("sends the $name with the never-cache policy", async ({ renderNotFound, url }) => {
      const handler = createHandler({
        configHeaders: cacheableConfigHeaders,
        configRewrites: {
          beforeFiles: [
            { source: "/outside", destination: "https://upstream.example/about", basePath: false },
          ],
          afterFiles: [],
          fallback: [],
        },
        renderNotFound,
      });

      const response = await handler(new Request(url), null);

      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe(NEVER_CACHE);
      await response.text();
    });

    it.each([
      { name: "dispatched directly", staged: false },
      { name: "dispatched through the response stage", staged: true },
    ])(
      "sends a route handler's unlisted-param 404 $name like an unmatched route's",
      async ({ staged }) => {
        const route = createPageRoute({
          isDynamic: true,
          params: ["slug"],
          pattern: "/:slug",
          rootParamNames: ["slug"],
          routeHandler: { GET: () => new Response("route") },
        });
        const setNavigationContext = vi.fn();
        let renderContext: unknown = null;
        const handler = createHandler({
          configHeaders: [
            ...cacheableConfigHeaders,
            { source: "/:path*", headers: [{ key: "Set-Cookie", value: "config=1" }] },
          ],
          async dispatchMatchedRouteHandler({ renderNotFound }) {
            // Dispatch marks the 404 it rebuilds as a routing-level miss.
            return markRouteMissResponse(await renderNotFound());
          },
          matchRoute: (pathname) =>
            pathname === "/unlisted" ? { params: { slug: "unlisted" }, route } : null,
          async renderNotFound() {
            const { getCurrentRootParams } =
              await import("../packages/vinext/src/shims/root-params.js");
            renderContext = {
              navigationParams: setNavigationContext.mock.lastCall?.[0].params,
              rootParams: getCurrentRootParams(),
            };
            return new Response("rendered not found", { status: 404 });
          },
          setNavigationContext,
        });

        const { result: response, route: tracedRoute } = await captureFrameworkRequestRoute(() =>
          handler(
            new Request("https://example.test/docs/unlisted"),
            null,
            false,
            staged
              ? (stageRequest: Request, props: AppWorkerResponseStageProps) =>
                  handler.handleResponseStage(stageRequest, null, props)
              : undefined,
          ),
        );

        expect(response.status).toBe(404);
        expect(response.headers.get("cache-control")).toBe(NEVER_CACHE);
        expect(response.headers.has(VINEXT_ROUTE_MISS_HEADER)).toBe(false);
        expect(response.headers.getSetCookie()).toEqual(["config=1"]);
        // Traced as the unmatched route, not the rejected route handler.
        expect(tracedRoute).toBe("/404");
        expect(await response.text()).toBe("rendered not found");
        expect(renderContext).toEqual({ navigationParams: {}, rootParams: {} });
      },
    );

    it.each([
      { name: "dispatched directly", staged: false },
      { name: "dispatched through the response stage", staged: true },
    ])(
      "applies config headers to a redirect from a route handler's unlisted-param 404 $name",
      async ({ staged }) => {
        const route = createPageRoute({
          isDynamic: true,
          params: ["slug"],
          pattern: "/:slug",
          routeHandler: { GET: () => new Response("route") },
        });
        const handler = createHandler({
          configHeaders: [{ source: "/:path*", headers: [{ key: "X-Config", value: "1" }] }],
          async dispatchMatchedRouteHandler({ renderNotFound }) {
            return markRouteMissResponse(await renderNotFound());
          },
          matchRoute: (pathname) =>
            pathname === "/unlisted" ? { params: { slug: "unlisted" }, route } : null,
          // The root layout redirects while the not-found renders.
          renderNotFound: async () =>
            new Response(null, { headers: { Location: "/login" }, status: 307 }),
        });

        const response = await handler(
          new Request("https://example.test/docs/unlisted"),
          null,
          false,
          staged
            ? (stageRequest: Request, props: AppWorkerResponseStageProps) =>
                handler.handleResponseStage(stageRequest, null, props)
            : undefined,
        );

        expect(response.status).toBe(307);
        // Application code produced the redirect, so config headers apply.
        expect(response.headers.get("x-config")).toBe("1");
      },
    );

    it("sends a staged not-found page with the never-cache policy", async () => {
      const handler = createHandler({
        configHeaders: cacheableConfigHeaders,
        renderNotFound: async () => new Response("styled-not-found", { status: 404 }),
      });

      const response = await handler(
        new Request("https://example.test/docs/missing"),
        null,
        false,
        (stageRequest: Request, props: AppWorkerResponseStageProps) =>
          handler.handleResponseStage(stageRequest, null, props),
      );

      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe(NEVER_CACHE);
      expect(await response.text()).toBe("styled-not-found");
    });
  });

  it("traces direct App route misses through the internal /404 render", async () => {
    const handler = createHandler({
      renderNotFound: async () => new Response("not found", { status: 404 }),
    });
    capturedNotFoundSpans.length = 0;
    captureNotFoundSpans = true;
    try {
      const response = await handler(new Request("https://example.test/docs/missing"), null, false);
      expect(response.status).toBe(404);
      await response.text();
    } finally {
      captureNotFoundSpans = false;
      activeCapturedSpan = undefined;
    }

    expect(
      capturedNotFoundSpans.filter(
        ({ descriptor }) => descriptor.type === "AppRender.getBodyResult",
      ),
    ).toEqual([
      {
        descriptor: expect.objectContaining({
          attributes: expect.objectContaining({ "next.route": "/404" }),
          name: "render route (app) /404",
          type: "AppRender.getBodyResult",
        }),
        parentType: "BaseServer.handleRequest",
      },
    ]);
  });

  // Like `next build` prerendering `/_not-found`, the build's 404 renders
  // without routing, so no middleware or catch-all route answers for it.
  it("renders the prerender not-found endpoint without routing", async () => {
    const catchAll = createPageRoute({ isDynamic: true, pattern: "/:path+" });
    const matchRoute = vi.fn((pathname: string) => ({
      params: { path: pathname.slice(1).split("/") },
      route: catchAll,
    }));
    const runMiddleware = vi.fn(async ({ cleanPathname }: { cleanPathname: string }) => ({
      kind: "continue" as const,
      cleanPathname,
      rewritten: false,
      search: null,
    }));
    const renderNotFound = vi.fn(
      async (_options: Parameters<HandlerOptions["renderNotFound"]>[0]) =>
        new Response("not found page", { status: 404 }),
    );
    const setNavigationContext = vi.fn();
    const handler = createHandler({
      matchRoute,
      runMiddleware,
      renderNotFound,
      setNavigationContext,
    });
    const request = () => new Request(`https://example.test${VINEXT_PRERENDER_NOT_FOUND_PATH}`);
    const prefixedUrl = `https://example.test/docs${VINEXT_PRERENDER_NOT_FOUND_PATH}`;

    const expectRouted = async (url: string) => {
      runMiddleware.mockClear();
      matchRoute.mockClear();
      const response = await handler(new Request(url), null);
      expect(await response.text()).toBe("page");
      expect(runMiddleware).toHaveBeenCalled();
      expect(matchRoute).toHaveBeenCalled();
      expect(renderNotFound).not.toHaveBeenCalled();
    };

    try {
      vi.stubEnv("VINEXT_PRERENDER", "1");
      // The build requests it without the basePath, as its other endpoints.
      const response = await handler(request(), null);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("not found page");
      expect(renderNotFound).toHaveBeenCalledOnce();
      expect(renderNotFound.mock.calls[0][0]).toMatchObject({ isRscRequest: false, route: null });
      expect(new URL(renderNotFound.mock.calls[0][0].request.url).pathname).toBe("/docs/404");
      expect(setNavigationContext).toHaveBeenCalledWith(
        expect.objectContaining({ pathname: "/404", params: {} }),
      );
      expect(runMiddleware).not.toHaveBeenCalled();
      expect(matchRoute).not.toHaveBeenCalled();
      renderNotFound.mockClear();

      // The prerender server's secret gate only checks the unprefixed form.
      await expectRouted(prefixedUrl);
    } finally {
      vi.unstubAllEnvs();
    }

    // Outside the prerender, the path is an ordinary request.
    await expectRouted(prefixedUrl);
    const outsideBasePath = await handler(request(), null);
    expect(outsideBasePath.status).toBe(404);
    expect(renderNotFound).not.toHaveBeenCalled();
  });

  // Like `next build`, which in a hybrid build still prerenders the Pages
  // Router's `/404` on its own, `router=pages` renders it without routing,
  // and its throw is the 404 page's own render error.
  it("renders a hybrid build's Pages 404 page at the prerender endpoint without routing", async () => {
    const matchRoute = vi.fn(() => null);
    const runMiddleware = vi.fn(async ({ cleanPathname }: { cleanPathname: string }) => ({
      kind: "continue" as const,
      cleanPathname,
      rewritten: false,
      search: null,
    }));
    const renderNotFound = vi.fn(async () => new Response("app not found", { status: 404 }));
    const renderPagesNotFound = vi.fn(
      async (_request: Request, _pagesUrl: string) => new Response("pages 404", { status: 404 }),
    );
    const handler = createHandler({
      i18nConfig: { defaultLocale: "en", locales: ["en", "fr"] },
      matchRoute,
      runMiddleware,
      renderNotFound,
      renderPagesNotFound,
    });
    const endpoint = (search: string) =>
      new Request(`https://example.test${VINEXT_PRERENDER_NOT_FOUND_PATH}${search}`, {
        headers: { [VINEXT_PRERENDER_SECRET_HEADER]: "secret" },
      });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      vi.stubEnv("VINEXT_PRERENDER", "1");
      for (const [search, pagesUrl] of [
        ["?router=pages&locale=fr", "/fr/404"],
        ["?router=pages&locale=en", "/404"],
        ["?router=pages", "/404"],
      ]) {
        renderPagesNotFound.mockClear();
        const response = await handler(endpoint(search), null);
        expect(response.status).toBe(404);
        expect(await response.text()).toBe("pages 404");
        expect(renderPagesNotFound).toHaveBeenCalledOnce();
        const [pagesRequest, renderedUrl] = renderPagesNotFound.mock.calls[0];
        expect(renderedUrl).toBe(pagesUrl);
        expect(new URL(pagesRequest.url).pathname).toBe(pagesUrl);
        expect(pagesRequest.headers.get(VINEXT_PRERENDER_SECRET_HEADER)).toBeNull();
      }
      expect(runMiddleware).not.toHaveBeenCalled();
      expect(matchRoute).not.toHaveBeenCalled();
      expect(renderNotFound).not.toHaveBeenCalled();

      expect((await handler(endpoint("?router=pages&locale=de"), null)).status).toBe(400);

      renderPagesNotFound.mockRejectedValueOnce(new Error("pages 404 failed"));
      const failed = await handler(endpoint("?router=pages"), null);
      expect(failed.status).toBe(500);
      expect(failed.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(
        VINEXT_PRERENDER_NOT_FOUND_RENDER_ERROR,
      );

      // Without `router=pages` it stays the App Router's not-found page.
      renderPagesNotFound.mockClear();
      expect(await (await handler(endpoint(""), null)).text()).toBe("app not found");
      expect(renderPagesNotFound).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
      vi.unstubAllEnvs();
    }

    // Outside the prerender, the path is an ordinary request.
    const response = await handler(endpoint("?router=pages"), null);
    expect(response.status).toBe(404);
    expect(runMiddleware).toHaveBeenCalled();
    expect(renderPagesNotFound).not.toHaveBeenCalled();
  });

  // Ported from Next.js: test/e2e/opentelemetry/instrumentation/opentelemetry.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/opentelemetry/instrumentation/opentelemetry.test.ts
  it("traces App route component resolution before dispatch", async () => {
    const ensureRouteLoaded = vi.fn();
    const handler = createHandler({ ensureRouteLoaded });
    capturedFindPageComponentsSpans.length = 0;
    captureFindPageComponentsSpans = true;
    try {
      const response = await handler(new Request("https://example.test/docs/about"), null, false);
      expect(response.status).toBe(200);
    } finally {
      captureFindPageComponentsSpans = false;
    }

    expect(ensureRouteLoaded).toHaveBeenCalledOnce();
    expect(capturedFindPageComponentsSpans).toEqual([
      expect.objectContaining({
        attributes: expect.objectContaining({ "next.route": "/about" }),
        name: "resolve page components",
        type: "NextNodeServer.findPageComponents",
      }),
    ]);
  });

  it("traces App route component resolution in the split response stage", async () => {
    const ensureRouteLoaded = vi.fn();
    const handler = createHandler({ ensureRouteLoaded });
    capturedFindPageComponentsSpans.length = 0;
    captureFindPageComponentsSpans = true;
    try {
      const response = await handler.handleResponseStage(
        new Request("https://example.test/docs/about"),
        null,
        {
          kind: "app-page",
          buildId: "build-id",
          cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/about" },
          bypassInterceptionContextCache: false,
          cachePathname: "/about",
          canUseCanonicalLoadingShell: false,
          canonicalPathname: "/about",
          cleanPathname: "/about",
          draftModeCookie: null,
          interceptionContext: null,
          interceptionId: null,
          isRscRequest: false,
          matchKind: "resolved",
          middlewareCookieOverlay: null,
          mountedSlotsHeader: null,
          params: {},
          protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
          requestOrigin: "https://example.test",
          renderMode: "navigation",
          resolvedUrl: "/about",
          routePattern: "/about",
          routePathname: "/about",
          scriptNonce: null,
        },
      );
      expect(response.status).toBe(200);
    } finally {
      captureFindPageComponentsSpans = false;
    }

    expect(ensureRouteLoaded).toHaveBeenCalledOnce();
    expect(capturedFindPageComponentsSpans).toEqual([
      expect.objectContaining({
        attributes: expect.objectContaining({ "next.route": "/about" }),
        name: "resolve page components",
        type: "NextNodeServer.findPageComponents",
      }),
    ]);
  });

  // Ported from Next.js: test/e2e/app-dir/otel-middleware-trace/otel-middleware-trace.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/otel-middleware-trace/otel-middleware-trace.test.ts
  it("traces App route module loading and preparation like Next.js", async () => {
    const handler = createHandler({ ensureRouteLoaded: vi.fn() });
    capturedNotFoundSpans.length = 0;
    captureNotFoundSpans = true;
    try {
      const response = await handler(new Request("https://example.test/docs/about"), null, false);
      expect(response.status).toBe(200);
      await response.text();
    } finally {
      captureNotFoundSpans = false;
      activeCapturedSpan = undefined;
    }

    expect(
      capturedNotFoundSpans
        .filter(({ descriptor }) =>
          [
            "LoadComponents.loadRouteModule",
            "NextNodeServer.findPageComponents",
            "RouteModule.prepare",
          ].includes(descriptor.type),
        )
        .map(({ descriptor, parentType }) => [descriptor.name, descriptor.type, parentType]),
    ).toEqual([
      ["resolve page components", "NextNodeServer.findPageComponents", "BaseServer.handleRequest"],
      ["load route module", "LoadComponents.loadRouteModule", "NextNodeServer.findPageComponents"],
      ["prepare route module", "RouteModule.prepare", "BaseServer.handleRequest"],
    ]);
  });

  it("traces App route module loading and preparation in the split response stage", async () => {
    const handler = createHandler({ ensureRouteLoaded: vi.fn() });
    capturedNotFoundSpans.length = 0;
    captureNotFoundSpans = true;
    try {
      const response = await handler.handleResponseStage(
        new Request("https://example.test/docs/about"),
        null,
        {
          kind: "app-page",
          buildId: "build-id",
          cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/about" },
          bypassInterceptionContextCache: false,
          cachePathname: "/about",
          canUseCanonicalLoadingShell: false,
          canonicalPathname: "/about",
          cleanPathname: "/about",
          draftModeCookie: null,
          interceptionContext: null,
          interceptionId: null,
          isRscRequest: false,
          matchKind: "resolved",
          middlewareCookieOverlay: null,
          mountedSlotsHeader: null,
          params: {},
          protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
          requestOrigin: "https://example.test",
          renderMode: "navigation",
          resolvedUrl: "/about",
          routePattern: "/about",
          routePathname: "/about",
          scriptNonce: null,
        },
      );
      expect(response.status).toBe(200);
      await response.text();
    } finally {
      captureNotFoundSpans = false;
      activeCapturedSpan = undefined;
    }

    // The split stage runs beneath the request span of the stage that
    // dispatched it, so its spans have no parent here.
    expect(
      capturedNotFoundSpans
        .filter(({ descriptor }) =>
          [
            "LoadComponents.loadRouteModule",
            "NextNodeServer.findPageComponents",
            "RouteModule.prepare",
          ].includes(descriptor.type),
        )
        .map(({ descriptor, parentType }) => [descriptor.type, parentType]),
    ).toEqual([
      ["NextNodeServer.findPageComponents", undefined],
      ["LoadComponents.loadRouteModule", "NextNodeServer.findPageComponents"],
      ["RouteModule.prepare", undefined],
    ]);
  });

  async function captureRouteModuleSpans(run: () => Promise<void>) {
    capturedNotFoundSpans.length = 0;
    captureNotFoundSpans = true;
    try {
      await run();
    } finally {
      captureNotFoundSpans = false;
      activeCapturedSpan = undefined;
    }
    return capturedNotFoundSpans
      .filter(({ descriptor }) =>
        [
          "LoadComponents.loadRouteModule",
          "NextNodeServer.findPageComponents",
          "RouteModule.prepare",
        ].includes(descriptor.type),
      )
      .map(({ descriptor, parentType }) => [descriptor.type, parentType]);
  }

  it("prepares a route tree prefetch's route module once", async () => {
    const handler = createHandler({ ensureRouteLoaded: vi.fn() });
    const headers = createRscRequestHeaders();
    headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
    headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
    const rscUrl = await createRscRequestUrl("/docs/about", headers);
    const spans = await captureRouteModuleSpans(async () => {
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );
      expect(response.status).toBe(200);
      await response.text();
    });

    expect(spans).toEqual([
      ["NextNodeServer.findPageComponents", "BaseServer.handleRequest"],
      ["LoadComponents.loadRouteModule", "NextNodeServer.findPageComponents"],
      ["RouteModule.prepare", "BaseServer.handleRequest"],
    ]);
  });

  it("looks up and prepares a Server Action's route without loading its modules first", async () => {
    const order: string[] = [];
    const ensureRouteLoaded = vi.fn(() => {
      order.push("load");
    });
    const handler = createHandler({
      ensureRouteLoaded,
      handleServerActionRequest: async () => {
        order.push("action");
        return new Response("action");
      },
    });
    const spans = await captureRouteModuleSpans(async () => {
      const response = await handler(
        new Request("https://example.test/docs/about", {
          method: "POST",
          headers: { "next-action": "action-id", "content-type": "text/plain" },
        }),
        null,
        false,
      );
      expect(await response.text()).toBe("action");
    });

    // Like Next.js, the page's modules stay unloaded until a render needs
    // them, so a forwarded action never runs them.
    expect(order).toEqual(["action"]);
    expect(spans).toEqual([
      ["NextNodeServer.findPageComponents", "BaseServer.handleRequest"],
      ["LoadComponents.loadRouteModule", "NextNodeServer.findPageComponents"],
      ["RouteModule.prepare", "BaseServer.handleRequest"],
    ]);
  });

  it.each([
    ["answers", async () => new Response("progressive-action"), false],
    [
      "returns form state",
      async () => ({
        draftCookie: null,
        formState: null,
        kind: "form-state" as const,
        pendingCookies: [],
        revalidationKind: 0,
      }),
      true,
    ],
  ])(
    "looks up and prepares a progressive Server Action's route once when it %s",
    async (_outcome, handleProgressiveActionRequest, rendersPage) => {
      const order: string[] = [];
      const handler = createHandler({
        ensureRouteLoaded: vi.fn(() => {
          order.push("load");
        }),
        handleProgressiveActionRequest: async () => {
          order.push("action");
          return handleProgressiveActionRequest();
        },
      });
      const spans = await captureRouteModuleSpans(async () => {
        const response = await handler(
          new Request("https://example.test/docs/about", {
            method: "POST",
            headers: { "content-type": "multipart/form-data; boundary=vinext" },
          }),
          null,
          false,
        );
        await response.text();
      });

      // The page's modules load only for the render that follows a
      // form-state result, never before a (possibly forwarded) action.
      expect(order).toEqual(rendersPage ? ["action", "load"] : ["action"]);
      expect(spans).toEqual([
        ["NextNodeServer.findPageComponents", "BaseServer.handleRequest"],
        ["LoadComponents.loadRouteModule", "NextNodeServer.findPageComponents"],
        ["RouteModule.prepare", "BaseServer.handleRequest"],
      ]);
    },
  );

  // A build without Server Actions answers an unrecognized action as
  // action-handler.ts:694-702 (v16.4.6) does: 400 for an id that cannot be a
  // server reference ("action-id" has no `#<export>`), 409 for no id at all.
  it.each([
    [
      "header-based",
      { "next-action": "action-id", "content-type": "text/plain" },
      { handleServerActionRequest: undefined },
      400,
    ],
    [
      "progressive",
      { "content-type": "multipart/form-data; boundary=vinext" },
      { handleProgressiveActionRequest: undefined },
      409,
    ],
  ])(
    "looks up and prepares the page of a %s Server Action in a build without Server Actions",
    async (_kind, headers, noActions, status) => {
      const ensureRouteLoaded = vi.fn();
      const handler = createHandler({ ensureRouteLoaded, ...noActions });
      const spans = await captureRouteModuleSpans(async () => {
        const response = await handler(
          new Request("https://example.test/docs/about", { method: "POST", headers }),
          null,
          false,
        );
        expect(response.status).toBe(status);
        await response.text();
      });

      // An invalid action never imports the page.
      expect(ensureRouteLoaded).not.toHaveBeenCalled();
      expect(spans).toEqual([
        ["NextNodeServer.findPageComponents", "BaseServer.handleRequest"],
        ["LoadComponents.loadRouteModule", "NextNodeServer.findPageComponents"],
        ["RouteModule.prepare", "BaseServer.handleRequest"],
      ]);
    },
  );

  // Next.js's edge route handler template (build/templates/edge-app-route.ts)
  // doesn't prepare its route module; its Node one does.
  it.each([
    { name: "Node", runtime: undefined, prepares: true },
    { name: "edge", runtime: "edge", prepares: false },
  ])(
    "prepares a $name route handler's route module like Next.js",
    async ({ runtime, prepares }) => {
      const route = createPageRoute({
        page: null,
        pattern: "/api/inspect",
        routeHandler: { GET: () => new Response("route"), runtime },
        routeSegments: ["api", "inspect"],
      });
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedRouteHandler: async () => new Response("route"),
        ensureRouteLoaded: vi.fn(),
        matchRoute: (pathname: string) =>
          pathname === "/api/inspect" ? { params: {}, route } : null,
      });
      const spans = await captureRouteModuleSpans(async () => {
        const response = await handler(new Request("https://example.test/docs/api/inspect"), null);
        expect(await response.text()).toBe("route");
      });

      expect(spans.some(([type]) => type === "RouteModule.prepare")).toBe(prepares);
    },
  );

  it("leaves preparing the route module to the response stage it dispatches", async () => {
    const responseHandler = createHandler({ ensureRouteLoaded: vi.fn() });
    // The request stage holds no route modules.
    const requestHandler = createHandler({ configHeaders: [] });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>((stageRequest, props) =>
      responseHandler.handleResponseStage(stageRequest, null, props),
    );
    const spans = await captureRouteModuleSpans(async () => {
      const response = await requestHandler(
        new Request("https://example.test/docs/about"),
        null,
        false,
        dispatchResponseStage,
      );
      expect(response.status).toBe(200);
      await response.text();
    });

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(spans.map(([type]) => type)).toEqual([
      "NextNodeServer.findPageComponents",
      "LoadComponents.loadRouteModule",
      "RouteModule.prepare",
    ]);
  });

  it("establishes the Cache Components request work unit in the split response stage", async () => {
    let workUnitType: string | undefined;
    const handler = createHandler({
      createPprFallbackShells: () => [],
      dispatchMatchedPage: async () => {
        workUnitType = workUnitAsyncStorage.getStore()?.type;
        return new Response("page");
      },
    });

    const response = await handler.handleResponseStage(
      new Request("https://example.test/docs/about"),
      null,
      {
        kind: "app-page",
        buildId: "build-id",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/about" },
        bypassInterceptionContextCache: false,
        cachePathname: "/about",
        canUseCanonicalLoadingShell: false,
        canonicalPathname: "/about",
        cleanPathname: "/about",
        draftModeCookie: null,
        interceptionContext: null,
        interceptionId: null,
        isRscRequest: false,
        matchKind: "resolved",
        middlewareCookieOverlay: null,
        mountedSlotsHeader: null,
        params: {},
        protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestOrigin: "https://example.test",
        renderMode: "navigation",
        resolvedUrl: "/about",
        routePattern: "/about",
        routePathname: "/about",
        scriptNonce: null,
      },
    );

    expect(response.status).toBe(200);
    expect(workUnitType).toBe("request");
  });

  it.each([
    {
      name: "an authorized on-demand revalidation",
      secret: () => getRevalidateSecret(),
      expected: true,
    },
    { name: "a wrong revalidation secret", secret: () => "wrong-secret", expected: false },
  ])("marks the split response stage's data caches for $name", async ({ secret, expected }) => {
    let isOnDemandRevalidate: boolean | undefined;
    const handler = createHandler({
      dispatchMatchedPage: async () => {
        isOnDemandRevalidate = _isOnDemandRevalidate();
        return new Response("page");
      },
    });

    const response = await handler.handleResponseStage(
      new Request("https://example.test/docs/about", {
        headers: { [PRERENDER_REVALIDATE_HEADER]: secret() },
      }),
      null,
      {
        kind: "app-page",
        buildId: "build-id",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/about" },
        bypassInterceptionContextCache: false,
        cachePathname: "/about",
        canUseCanonicalLoadingShell: false,
        canonicalPathname: "/about",
        cleanPathname: "/about",
        draftModeCookie: null,
        interceptionContext: null,
        interceptionId: null,
        isRscRequest: false,
        matchKind: "resolved",
        middlewareCookieOverlay: null,
        mountedSlotsHeader: null,
        params: {},
        protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestOrigin: "https://example.test",
        renderMode: "navigation",
        resolvedUrl: "/about",
        routePattern: "/about",
        routePathname: "/about",
        scriptNonce: null,
      },
    );

    expect(response.status).toBe(200);
    expect(isOnDemandRevalidate).toBe(expected);
  });

  it("carries route-identity cache bypass into split route-handler execution", async () => {
    const route = createPageRoute({
      __loadPage: undefined,
      isDynamic: true,
      page: null,
      params: ["slug"],
      pattern: "/:slug+",
      routeHandler: { GET: () => new Response("route") },
      routeSegments: ["[...slug]"],
    });
    const dispatchMatchedRouteHandler = vi.fn(async () => new Response("route"));
    const handler = createHandler({
      dispatchMatchedRouteHandler,
      matchRequestRoute: (pathname) =>
        pathname === "/%61bout" ? { params: { slug: ["about"] }, route } : null,
    });

    const response = await handler.handleResponseStage(
      new Request("https://example.test/docs/%61bout"),
      null,
      {
        kind: "app-route-handler",
        buildId: "build-id",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/about" },
        bypassInterceptionContextCache: true,
        cachePathname: "/about",
        canUseCanonicalLoadingShell: false,
        canonicalPathname: "/about",
        cleanPathname: "/about",
        draftModeCookie: null,
        interceptionContext: null,
        interceptionId: null,
        isRscRequest: false,
        matchKind: "request",
        middlewareCookieOverlay: null,
        mountedSlotsHeader: null,
        params: { slug: ["about"] },
        protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestOrigin: "https://example.test",
        renderMode: "navigation",
        resolvedUrl: "/about",
        routePattern: "/:slug+",
        routePathname: "/%61bout",
        scriptNonce: null,
      },
    );

    expect(response.status).toBe(200);
    expect(dispatchMatchedRouteHandler).toHaveBeenCalledWith(
      expect.objectContaining({ bypassInterceptionContextCache: true, cleanPathname: "/about" }),
    );
  });

  it("keeps a split route handler's request.signal following the inbound signal after GC", async () => {
    // Undici's Request follows its input's signal through a WeakRef, so the
    // response stage's request clones are weak links to the inbound signal.
    const v8 = await import("node:v8");
    const vm = await import("node:vm");
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc") as () => void;

    const route = createPageRoute({
      __loadPage: undefined,
      page: null,
      routeHandler: { GET: () => new Response("route") },
      routeSegments: ["about"],
    });
    let dispatched = false;
    let aborted = false;
    const handler = createHandler({
      // Builds the handler's request the way dispatchAppRouteHandler does.
      dispatchMatchedRouteHandler: async ({ request }) => {
        dispatched = true;
        const signal = getRequestContext().requestSignal ?? undefined;
        const tracked = createTrackedAppRouteRequest(request, { signal });
        tracked.request.signal.addEventListener("abort", () => {
          aborted = true;
        });
        return new Response("route");
      },
      matchRequestRoute: (pathname) => (pathname === "/about" ? { params: {}, route } : null),
    });

    // The platform holds the inbound request (and its signal) for its lifetime.
    const inbound = new AbortController();
    const inboundRequest = new Request("https://example.test/about", { signal: inbound.signal });
    const response = await handler.handleResponseStage(inboundRequest, null, {
      kind: "app-route-handler",
      buildId: "build-id",
      cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/about" },
      bypassInterceptionContextCache: false,
      cachePathname: "/about",
      canUseCanonicalLoadingShell: false,
      canonicalPathname: "/about",
      cleanPathname: "/about",
      draftModeCookie: null,
      interceptionContext: null,
      interceptionId: null,
      isRscRequest: false,
      matchKind: "request",
      middlewareCookieOverlay: null,
      mountedSlotsHeader: null,
      params: {},
      protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
      requestOrigin: "https://example.test",
      renderMode: "navigation",
      resolvedUrl: "/about",
      routePattern: "/about",
      routePathname: "/about",
      scriptNonce: null,
    });
    expect(response.status).toBe(200);
    expect(dispatched).toBe(true);
    for (let round = 0; round < 3; round += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      gc();
    }

    inbound.abort(new Error("client disconnected"));
    expect(inboundRequest.signal.aborted).toBe(true);
    expect(aborted).toBe(true);
  });

  // Issue #4702: deploy warming reads X-Vinext-Cache, and a response that
  // middleware answers in the request stage never reaches the shared cache.
  it.each([
    ["a redirect", false, () => Response.redirect("https://example.test/login", 307)],
    [
      "an external rewrite",
      true,
      // Another deployment's cache status and RSC identity must not pass for this one's.
      () =>
        new Response("upstream", {
          headers: { "CF-Cache-Status": "HIT", "X-Vinext-RSC-Build-Id": "upstream-rsc-build" },
          status: 200,
        }),
    ],
  ])("labels %s that middleware answers itself BYPASS", async (_name, externalRewrite, create) => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      async () => new Response("unused"),
    );
    const runMiddleware = async () => ({
      externalRewrite,
      kind: "response" as const,
      matched: true,
      pathnameEligible: true,
      response: create(),
    });
    const handler = createHandler({ runMiddleware });

    const staged = await handler(
      new Request("https://example.test/docs/about"),
      null,
      false,
      dispatchResponseStage,
    );
    expect(dispatchResponseStage).not.toHaveBeenCalled();
    expect(staged.headers.get("X-Vinext-Cache")).toBe("BYPASS");
    expect(staged.headers.get("CF-Cache-Status")).toBeNull();
    expect(staged.headers.get("X-Vinext-RSC-Build-Id")).toBeNull();

    // A single-stage handler has no uncached request stage to label.
    const local = await handler(new Request("https://example.test/docs/about"), null);
    expect(local.headers.get("X-Vinext-Cache")).toBeNull();
    if (externalRewrite) expect(local.headers.get("CF-Cache-Status")).toBe("HIT");
  });

  // Issue #4705: a next.config redirect also answers in the request stage.
  it("labels a next.config redirect BYPASS only in a staged handler", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      async () => new Response("unused"),
    );
    const handler = createHandler({
      configRedirects: [{ source: "/about", destination: "/login", permanent: false }],
    });

    const staged = await handler(
      new Request("https://example.test/docs/about"),
      null,
      false,
      dispatchResponseStage,
    );
    expect(dispatchResponseStage).not.toHaveBeenCalled();
    expect(staged.status).toBe(307);
    expect(staged.headers.get("Location")).toBe("/docs/login");
    expect(staged.headers.get("X-Vinext-Cache")).toBe("BYPASS");

    const local = await handler(new Request("https://example.test/docs/about"), null);
    expect(local.status).toBe(307);
    expect(local.headers.get("X-Vinext-Cache")).toBeNull();
  });

  // Issue #4705: each phase's external rewrite proxies in the request stage.
  it.each([
    ["beforeFiles", "/about"],
    ["afterFiles", "/missing"],
    ["fallback", "/missing"],
  ] as const)(
    "labels a next.config %s external rewrite BYPASS only in a staged handler",
    async (phase, source) => {
      // A real loopback upstream, as the fetch instrumentation reinstalls its
      // own `fetch` during request handling.
      const server = createServer((_req, res) => {
        // Another deployment's cache status and RSC identity.
        res.writeHead(200, {
          "CF-Cache-Status": "HIT",
          "Content-Type": "text/plain",
          "X-Vinext-RSC-Build-Id": "upstream-rsc-build",
        });
        res.end("upstream");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      try {
        const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
          async () => new Response("unused"),
        );
        const handler = createHandler({
          configHeaders: [],
          configRewrites: {
            afterFiles: [],
            beforeFiles: [],
            fallback: [],
            [phase]: [{ source, destination: `http://127.0.0.1:${port}/upstream` }],
          },
          renderNotFound: async () => null,
        });

        const staged = await handler(
          new Request(`https://example.test/docs${source}`),
          null,
          false,
          dispatchResponseStage,
        );
        expect(dispatchResponseStage).not.toHaveBeenCalled();
        expect(await staged.text()).toBe("upstream");
        expect(staged.headers.get("X-Vinext-Cache")).toBe("BYPASS");
        expect(staged.headers.get("CF-Cache-Status")).toBeNull();
        expect(staged.headers.get("X-Vinext-RSC-Build-Id")).toBeNull();

        const local = await handler(new Request(`https://example.test/docs${source}`), null);
        expect(await local.text()).toBe("upstream");
        expect(local.headers.get("X-Vinext-Cache")).toBeNull();
        expect(local.headers.get("CF-Cache-Status")).toBe("HIT");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("normalizes a direct contextual RSC request before shared response-stage dispatch", async () => {
    const route = createPageRoute();
    const matchRoute = (pathname: string) => (pathname === "/about" ? { params: {}, route } : null);
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("rsc")),
    );
    const handler = createHandler({ matchRequestRoute: matchRoute, matchRoute });
    const headers = createRscRequestHeaders({
      nextUrl: "/source",
      routerState: { pathAndSearch: "/source", routeId: "route:/source" },
    });
    const contextualUrl = await createRscRequestUrl("/docs/about?tab=latest", headers);

    await handler(
      new Request(new URL(contextualUrl, "https://example.test"), { headers }),
      null,
      false,
      dispatchResponseStage,
    );

    const [request, props, options] = dispatchResponseStage.mock.calls[0]!;
    const url = new URL(request.url);
    expect(`${url.pathname}${url.search}`).toBe("/docs/about?tab=latest&_rsc");
    expect(request.headers.get("next-router-state-tree")).toBeNull();
    expect(request.headers.get("next-url")).toBeNull();
    expect(props).toMatchObject({
      canUseCanonicalLoadingShell: false,
      kind: "app-page",
      matchKind: "request",
    });
    expect(options).toEqual({ cache: "shared" });
  });

  it("renders a navigation whole when a next.config provider policy can store it", async () => {
    // The policy can store an otherwise dynamic render under the shared key,
    // so the render can't leave out the layouts one client holds.
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("rsc")),
    );
    const handler = createHandler({
      configHeaders: [
        {
          source: "/about",
          headers: [{ key: "Cache-Control", value: "public, s-maxage=60" }],
        },
      ],
    });
    const headers = createRscRequestHeaders({});
    // The client's router state tree names the layouts it holds.
    headers.set("Next-Router-State-Tree", FLIGHT_REFETCH_TREE);
    const url = await createRscRequestUrl("/docs/about", headers);

    await handler(
      new Request(new URL(url, "https://example.test"), { headers }),
      null,
      false,
      dispatchResponseStage,
    );

    const [request, props, options] = dispatchResponseStage.mock.calls[0]!;
    expect(options.cache).toBe("shared");
    expect(props.cacheability.policyHeaders).toEqual([["Cache-Control", "public, s-maxage=60"]]);
    expect(request.headers.get("next-router-state-tree")).toBeNull();
  });

  it("normalizes only eligible main-tree loading-shell RSC requests", async () => {
    const route = createPageRoute({ canUseCanonicalLoadingShell: true });
    const matchRoute = (pathname: string) => (pathname === "/about" ? { params: {}, route } : null);
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("loading")),
    );
    const handler = createHandler({ matchRequestRoute: matchRoute, matchRoute });
    const headers = createRscRequestHeaders({
      nextUrl: "/source",
      prefetchRouterState: { pathAndSearch: "/source", routeId: "route:/source" },
      renderMode: "prefetch-loading-shell",
    });
    headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_full");
    const contextualUrl = await createRscRequestUrl("/docs/about", headers);

    await handler(
      new Request(new URL(contextualUrl, "https://example.test"), { headers }),
      null,
      false,
      dispatchResponseStage,
    );

    const [request, props] = dispatchResponseStage.mock.calls[0]!;
    expect(request.headers.get(NEXT_ROUTER_PREFETCH_HEADER)).toBe("1");
    expect(request.headers.get(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER)).toBe("1");
    expect(request.headers.get("next-router-state-tree")).toBeNull();
    expect(request.headers.get("next-url")).toBeNull();
    expect(new URL(request.url).searchParams.get("_rsc")).not.toBe("");
    expect(props).toMatchObject({ canUseCanonicalLoadingShell: true, matchKind: "request" });
  });

  // Next.js answers a Link's segment prefetch of a page whose notFound(),
  // forbidden() or unauthorized() it stored with a 200, so its router renders
  // the fallback without loading the document.
  describe("a stored special error's status", () => {
    const route = createPageRoute();
    const matchRoute = (pathname: string) => (pathname === "/about" ? { params: {}, route } : null);

    async function rscRequest(segmentPrefetch: boolean): Promise<Request> {
      const headers = createRscRequestHeaders({
        prefetchRouterState: segmentPrefetch
          ? { pathAndSearch: "/source", routeId: "route:/source" }
          : undefined,
      });
      if (segmentPrefetch) headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_full");
      const url = await createRscRequestUrl("/docs/about", headers);
      return new Request(new URL(url, "https://example.test"), { headers });
    }

    function storedResponse(status: number, marked = true): Response {
      return new Response("rsc", {
        status,
        headers: marked ? { [VINEXT_SPECIAL_ERROR_STATUS_HEADER]: String(status) } : {},
      });
    }

    it.each([401, 403, 404])(
      "is a 200 for a segment prefetch the shared response stage served a stored %s",
      async (status) => {
        const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
          storedResponse(status),
        );
        const handler = createHandler({ matchRequestRoute: matchRoute, matchRoute });

        const response = await handler(await rscRequest(true), null, false, dispatchResponseStage);

        // The shared stage gives the prefetch the navigation's response.
        const [request, , options] = dispatchResponseStage.mock.calls[0]!;
        expect(options.cache).toBe("shared");
        expect(request.headers.has(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER)).toBe(false);
        expect(response.status).toBe(200);
        expect(response.headers.has(VINEXT_SPECIAL_ERROR_STATUS_HEADER)).toBe(false);
        expect(await response.text()).toBe("rsc");
      },
    );

    it("keeps its status for a navigation", async () => {
      const handler = createHandler({ matchRequestRoute: matchRoute, matchRoute });

      const response = await handler(await rscRequest(false), null, false, async () =>
        storedResponse(404),
      );

      expect(response.status).toBe(404);
      expect(response.headers.has(VINEXT_SPECIAL_ERROR_STATUS_HEADER)).toBe(false);
    });

    it("is a 200 for a segment prefetch the page's dispatch served", async () => {
      const handler = createHandler({
        dispatchMatchedPage: async () => storedResponse(404),
        matchRequestRoute: matchRoute,
        matchRoute,
      });

      const prefetch = await handler(await rscRequest(true), null);
      expect(prefetch.status).toBe(200);
      expect(prefetch.headers.has(VINEXT_SPECIAL_ERROR_STATUS_HEADER)).toBe(false);

      const navigation = await handler(await rscRequest(false), null);
      expect(navigation.status).toBe(404);
      expect(navigation.headers.has(VINEXT_SPECIAL_ERROR_STATUS_HEADER)).toBe(false);
    });

    // As in Next.js, only a prefetch carries a segment prefetch.
    it.each([401, 403, 404])(
      "keeps a stored %s for a segment header without Next-Router-Prefetch",
      async (status) => {
        const headers = createRscRequestHeaders();
        headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_full");
        const url = await createRscRequestUrl("/docs/about", headers);
        const handler = createHandler({ matchRequestRoute: matchRoute, matchRoute });

        const response = await handler(
          new Request(new URL(url, "https://example.test"), { headers }),
          null,
          false,
          async () => storedResponse(status),
        );

        expect(response.status).toBe(status);
        expect(response.headers.has(VINEXT_SPECIAL_ERROR_STATUS_HEADER)).toBe(false);
      },
    );

    // As on a fresh render, middleware can't override the page's own status.
    it("keeps its status behind a middleware status for a navigation", async () => {
      const handler = createHandler({
        matchRequestRoute: matchRoute,
        matchRoute,
        middlewareModule: {
          default() {
            return new Response(null, { headers: { "x-middleware-next": "1" }, status: 202 });
          },
        },
      });
      const dispatchResponseStage = async () => storedResponse(404);

      const navigation = await handler(await rscRequest(false), null, false, dispatchResponseStage);
      expect(navigation.status).toBe(404);
      expect(navigation.headers.has(VINEXT_SPECIAL_ERROR_STATUS_HEADER)).toBe(false);

      const prefetch = await handler(await rscRequest(true), null, false, dispatchResponseStage);
      expect(prefetch.status).toBe(200);
    });

    it.each(["middleware", "a config header"])("ignores a marker that %s sets", async (source) => {
      const marker = { key: VINEXT_SPECIAL_ERROR_STATUS_HEADER, value: "404" };
      const handler =
        source === "middleware"
          ? createHandler({
              matchRequestRoute: matchRoute,
              matchRoute,
              middlewareModule: {
                default() {
                  return new Response(null, {
                    headers: { "x-middleware-next": "1", [marker.key]: marker.value },
                  });
                },
              },
            })
          : createHandler({
              configHeaders: [{ source: "/about", headers: [marker] }],
              matchRequestRoute: matchRoute,
              matchRoute,
            });

      const response = await handler(await rscRequest(true), null, false, async () =>
        storedResponse(404, false),
      );

      expect(response.status).toBe(404);
      expect(response.headers.has(VINEXT_SPECIAL_ERROR_STATUS_HEADER)).toBe(false);
    });

    it.each(["middleware", "a config header"])(
      "drops a prerender render error marker that %s sets",
      async (source) => {
        const marker = { key: VINEXT_PRERENDER_RENDER_ERROR_HEADER, value: "1" };
        const handler =
          source === "middleware"
            ? createHandler({
                matchRequestRoute: matchRoute,
                matchRoute,
                middlewareModule: {
                  default() {
                    return new Response(null, {
                      headers: { "x-middleware-next": "1", [marker.key]: marker.value },
                    });
                  },
                },
              })
            : createHandler({
                configHeaders: [{ source: "/about", headers: [marker] }],
                matchRequestRoute: matchRoute,
                matchRoute,
              });

        const response = await handler(
          await rscRequest(true),
          null,
          false,
          async () => new Response("rsc", { status: 200 }),
        );

        expect(response.status).toBe(200);
        expect(response.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
      },
    );

    it("ignores a marker without a special error's status", async () => {
      const handler = createHandler({ matchRequestRoute: matchRoute, matchRoute });

      const response = await handler(
        await rscRequest(true),
        null,
        false,
        async () =>
          new Response("rsc", {
            headers: { [VINEXT_SPECIAL_ERROR_STATUS_HEADER]: "1" },
            status: 404,
          }),
      );

      expect(response.status).toBe(404);
      expect(response.headers.has(VINEXT_SPECIAL_ERROR_STATUS_HEADER)).toBe(false);
    });

    // A dynamicParams = false miss is a 404 for a segment prefetch in Next.js.
    it("leaves any other 404 to a segment prefetch alone", async () => {
      const handler = createHandler({ matchRequestRoute: matchRoute, matchRoute });

      const response = await handler(await rscRequest(true), null, false, async () =>
        storedResponse(404, false),
      );

      expect(response.status).toBe(404);
    });
  });

  it("canonicalizes rewritten RSC requests and keeps mounted-slot ones contextual", async () => {
    const route = createPageRoute();
    const matchRoute = (pathname: string) => (pathname === "/about" ? { params: {}, route } : null);
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("rsc")),
    );
    const handler = createHandler({
      configRewrites: {
        afterFiles: [],
        beforeFiles: [{ source: "/source", destination: "/about" }],
        fallback: [],
      },
      matchRequestRoute: matchRoute,
      matchRoute,
    });
    const rewrittenHeaders = createRscRequestHeaders({ nextUrl: "/source" });
    const rewrittenUrl = await createRscRequestUrl("/docs/source", rewrittenHeaders);

    await handler(
      new Request(new URL(rewrittenUrl, "https://example.test"), { headers: rewrittenHeaders }),
      null,
      false,
      dispatchResponseStage,
    );

    const [rewrittenRequest, rewrittenProps] = dispatchResponseStage.mock.calls[0]!;
    // The rewrite target is in the props, so the per-navigation selectors are
    // canonicalized away and every navigation shares one cache entry.
    expect(rewrittenRequest.headers.get("next-url")).toBeNull();
    expect(new URL(rewrittenRequest.url).searchParams.get("_rsc")).toBe("");
    expect(rewrittenProps).toMatchObject({ matchKind: "resolved" });

    dispatchResponseStage.mockClear();
    const mountedHeaders = createRscRequestHeaders({
      mountedSlotsHeader: "slot:modal:/",
      nextUrl: "/source",
    });
    const mountedUrl = await createRscRequestUrl("/docs/about", mountedHeaders);
    await handler(
      new Request(new URL(mountedUrl, "https://example.test"), { headers: mountedHeaders }),
      null,
      false,
      dispatchResponseStage,
    );

    const [mountedRequest] = dispatchResponseStage.mock.calls[0]!;
    expect(mountedRequest.headers.get("next-url")).toBe("/source");
    expect(new URL(mountedRequest.url).searchParams.get("_rsc")).not.toBe("");
  });

  // The shell renders the page with an empty query, as Next.js's static
  // prefetch of a page segment never varies on search params, so it shares
  // the query-free page's navigation entry (issue #4496).
  it("dispatches a search-param shell prefetch as its page's canonical navigation", async () => {
    const route = createPageRoute();
    const matchRoute = (pathname: string) => (pathname === "/about" ? { params: {}, route } : null);
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("rsc")),
    );
    const handler = createHandler({ matchRequestRoute: matchRoute, matchRoute });
    const shellRequest = async (headersInit: Parameters<typeof createRscRequestHeaders>[0]) => {
      const headers = createRscRequestHeaders({
        nextUrl: "/",
        prefetchRouterState: { pathAndSearch: "/", routeId: "route:/" },
        renderMode: "prefetch-dynamic-shell",
        ...headersInit,
      });
      headers.set("Next-Router-Segment-Prefetch", "1");
      const url = await createRscRequestUrl("/docs/about?tab=1", headers);
      return new Request(new URL(url, "https://example.test"), { headers });
    };

    await handler(await shellRequest({}), null, false, dispatchResponseStage);

    const [shell, shellProps] = dispatchResponseStage.mock.calls[0]!;
    expect([...new URL(shell.url).searchParams]).toEqual([["_rsc", ""]]);
    for (const name of [
      "next-router-prefetch",
      "next-router-segment-prefetch",
      "next-router-state-tree",
      "next-url",
      "x-vinext-rsc-render-mode",
      "x-vinext-rsc-state-fingerprint",
    ]) {
      expect(shell.headers.get(name)).toBeNull();
    }
    expect(shellProps).toMatchObject({ renderMode: "navigation", resolvedUrl: "/about" });

    // Interception and mounted-slot payloads stay contextual.
    for (const contextual of [
      { mountedSlotsHeader: "slot:modal:/" },
      { interceptionContext: "/feed" },
    ]) {
      dispatchResponseStage.mockClear();
      await handler(await shellRequest(contextual), null, false, dispatchResponseStage);

      const [request, props] = dispatchResponseStage.mock.calls[0]!;
      expect(new URL(request.url).searchParams.get("tab")).toBe("1");
      expect(request.headers.get("x-vinext-rsc-render-mode")).toBe("prefetch-dynamic-shell");
      expect(props).toMatchObject({ renderMode: "prefetch-dynamic-shell" });
    }
  });

  it("marks build-time hybrid Pages renders whose URL a rewrite changed", async () => {
    const handler = createHandler({
      configRewrites: {
        afterFiles: [],
        beforeFiles: [
          {
            source: "/account",
            missing: [{ type: "cookie", key: "session" }],
            destination: "/login",
          },
        ],
        fallback: [],
      },
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async () => new Response("page"),
    });
    const marker = async (pathname: string) =>
      (await handler(new Request(`https://example.test/docs${pathname}`), null)).headers.get(
        "x-vinext-prerender-rewritten",
      );

    try {
      expect(await marker("/account")).toBeNull();
      vi.stubEnv("VINEXT_PRERENDER", "1");
      expect(await marker("/account")).toBe("1");
      expect(await marker("/about")).toBe("0");
      // The URL parser encodes these characters; that alone is no rewrite.
      expect(await marker("/blog/café")).toBe("0");
      expect(await marker("/blog/a b")).toBe("0");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe("shared cache identity", () => {
    function useQueryFreeIdentityAdapter(
      overrides: Partial<
        Pick<CdnCacheAdapter, "requiresCompletedResponseAdmission" | "responseStageCacheIdentity">
      > = {},
    ): void {
      setCdnCacheAdapter({
        buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
        ownsBackgroundRevalidation: false,
        requiresCompletedResponseAdmission: true,
        responseStageCacheIdentity: "query-free",
        async get() {
          return null;
        },
        async revalidateTag() {},
        async set() {},
        ...overrides,
      });
    }

    function pathAndSearch(url: string): string {
      const parsed = new URL(url);
      return `${parsed.pathname}${parsed.search}`;
    }

    it("strips the user query from shared HTML identities while dispatching the real query", async () => {
      useQueryFreeIdentityAdapter();
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("page"),
      );
      const handler = createHandler({ configHeaders: [] });

      for (const method of ["GET", "HEAD"]) {
        dispatchResponseStage.mockClear();
        await handler(
          new Request("https://example.test/docs/about?tab=latest&utm_source=x", { method }),
          null,
          false,
          dispatchResponseStage,
        );

        const [request, props, options] = dispatchResponseStage.mock.calls[0]!;
        expect(pathAndSearch(request.url)).toBe("/docs/about?tab=latest&utm_source=x");
        expect(props).toMatchObject({
          kind: "app-page",
          resolvedUrl: "/about?tab=latest&utm_source=x",
        });
        expect(options.cache).toBe("shared");
        expect(options.cacheIdentity?.request.url).toBe(
          `${VINEXT_CACHE_IDENTITY_ORIGIN}/docs/about`,
        );
        expect(options.cacheIdentity?.request.method).toBe("GET");
        expect(options.cacheIdentity?.queryFree).toBe(true);
        expect(options.cacheIdentity?.props).toEqual({
          ...props,
          requestOrigin: VINEXT_CACHE_IDENTITY_ORIGIN,
          resolvedUrl: "/about",
        });
      }
    });

    it("drops _rsc from HTML identities, where it selects no representation", async () => {
      useQueryFreeIdentityAdapter();
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("page"),
      );
      const handler = createHandler({ configHeaders: [] });

      await handler(
        new Request(`https://example.test/docs/about?_rsc=${crypto.randomUUID()}&tab=latest`),
        null,
        false,
        dispatchResponseStage,
      );

      const [request, props, options] = dispatchResponseStage.mock.calls[0]!;
      expect(props).toMatchObject({ isRscRequest: false, kind: "app-page" });
      expect(new URL(request.url).searchParams.has("_rsc")).toBe(true);
      expect(options.cacheIdentity?.request.url).toBe(`${VINEXT_CACHE_IDENTITY_ORIGIN}/docs/about`);
    });

    it("drops RSC selector headers from HTML identities, which never read them", async () => {
      useQueryFreeIdentityAdapter();
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("page"),
      );
      const handler = createHandler({ configHeaders: [] });
      const rscSelectors = {
        "Next-Router-Prefetch": "1",
        "Next-Router-Segment-Prefetch": "/_full",
        "Next-Router-State-Tree": crypto.randomUUID(),
        "Next-Url": `/${crypto.randomUUID()}`,
        RSC: "0",
        "X-Vinext-Interception-Context": "/feed",
        "X-Vinext-Mounted-Slots": "!!!",
        "X-Vinext-Rsc-Render-Mode": "prefetch-loading-shell",
        "X-Vinext-Rsc-State-Fingerprint": crypto.randomUUID(),
      };

      await handler(
        new Request("https://example.test/docs/about", {
          headers: { ...rscSelectors, Accept: "text/html", "X-Custom": "kept" },
        }),
        null,
        false,
        dispatchResponseStage,
      );

      const [request, props, options] = dispatchResponseStage.mock.calls[0]!;
      expect(props).toMatchObject({
        interceptionContext: null,
        isRscRequest: false,
        mountedSlotsHeader: null,
        renderMode: "navigation",
      });
      const identityHeaders = options.cacheIdentity!.request.headers;
      for (const name of Object.keys(rscSelectors)) {
        expect(request.headers.has(name)).toBe(true);
        expect(identityHeaders.has(name)).toBe(false);
      }
      expect(identityHeaders.get("Accept")).toBe("text/html");
      expect(identityHeaders.get("X-Custom")).toBe("kept");
    });

    it("keeps only the validated _rsc value in contextual RSC identities", async () => {
      useQueryFreeIdentityAdapter();
      const route = createPageRoute();
      const matchRoute = (pathname: string) =>
        pathname === "/about" ? { params: {}, route } : null;
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("rsc"),
      );
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          afterFiles: [],
          beforeFiles: [{ source: "/source", destination: "/about" }],
          fallback: [],
        },
        matchRequestRoute: matchRoute,
        matchRoute,
      });
      const headers = createRscRequestHeaders({ nextUrl: "/source" });
      const rscUrl = await createRscRequestUrl("/docs/source?tab=latest", headers);
      const hash = new URL(rscUrl, "https://example.test").searchParams.get("_rsc");
      expect(hash).toBeTruthy();

      await handler(
        new Request(new URL(`${rscUrl}&_rsc=ignored&%5Frsc=encoded`, "https://example.test"), {
          headers,
        }),
        null,
        false,
        dispatchResponseStage,
      );

      const [request, props, options] = dispatchResponseStage.mock.calls[0]!;
      // Rewritten RSC requests are canonicalized like direct ones, so the
      // per-navigation hash and the user's `_rsc` pairs leave the identity.
      expect(props).toMatchObject({ isRscRequest: true, matchKind: "resolved" });
      expect(new URL(request.url).searchParams.getAll("_rsc")).toEqual([""]);
      expect(pathAndSearch(options.cacheIdentity!.request.url)).toBe("/docs/source?_rsc");
    });

    it("keeps _rsc and the render mode in shared RSC identities", async () => {
      useQueryFreeIdentityAdapter();
      const route = createPageRoute({ canUseCanonicalLoadingShell: true });
      const matchRoute = (pathname: string) =>
        pathname === "/about" ? { params: {}, route } : null;
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("rsc"),
      );
      const handler = createHandler({
        configHeaders: [],
        matchRequestRoute: matchRoute,
        matchRoute,
      });

      const navigationHeaders = createRscRequestHeaders({
        nextUrl: "/source",
        routerState: { pathAndSearch: "/source", routeId: "route:/source" },
      });
      await handler(
        new Request(
          new URL(
            await createRscRequestUrl("/docs/about?tab=latest", navigationHeaders),
            "https://example.test",
          ),
          { headers: navigationHeaders },
        ),
        null,
        false,
        dispatchResponseStage,
      );
      let [request, props, options] = dispatchResponseStage.mock.calls[0]!;
      expect(pathAndSearch(request.url)).toBe("/docs/about?tab=latest&_rsc");
      expect(props).toMatchObject({ renderMode: "navigation", resolvedUrl: "/about?tab=latest" });
      expect(pathAndSearch(options.cacheIdentity!.request.url)).toBe("/docs/about?_rsc");
      expect(options.cacheIdentity!.request.headers.get(RSC_HEADER)).toBe("1");
      expect(options.cacheIdentity!.props).toEqual({
        ...props,
        requestOrigin: VINEXT_CACHE_IDENTITY_ORIGIN,
        resolvedUrl: "/about",
      });

      dispatchResponseStage.mockClear();
      const shellHeaders = createRscRequestHeaders({
        prefetchRouterState: { pathAndSearch: "/source", routeId: "route:/source" },
        renderMode: "prefetch-loading-shell",
      });
      await handler(
        new Request(
          new URL(
            await createRscRequestUrl("/docs/about?tab=latest", shellHeaders),
            "https://example.test",
          ),
          { headers: shellHeaders },
        ),
        null,
        false,
        dispatchResponseStage,
      );
      [request, props, options] = dispatchResponseStage.mock.calls[0]!;
      const shellHash = new URL(request.url).searchParams.get("_rsc");
      expect(shellHash).toBeTruthy();
      expect(new URL(request.url).searchParams.get("tab")).toBe("latest");
      expect(props).toMatchObject({ renderMode: "prefetch-loading-shell" });
      expect(pathAndSearch(options.cacheIdentity!.request.url)).toBe(
        `/docs/about?_rsc=${shellHash}`,
      );
      expect(options.cacheIdentity!.request.headers.get("x-vinext-rsc-render-mode")).toBe(
        "prefetch-loading-shell",
      );
      expect(options.cacheIdentity!.props).toEqual({
        ...props,
        requestOrigin: VINEXT_CACHE_IDENTITY_ORIGIN,
        resolvedUrl: "/about",
      });
    });

    it("is absent unless the adapter declares it behind completed-response admission", async () => {
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("page"),
      );
      const handler = createHandler({ configHeaders: [] });
      const request = () => new Request("https://example.test/docs/about?tab=latest");

      await handler(request(), null, false, dispatchResponseStage);
      useQueryFreeIdentityAdapter({ requiresCompletedResponseAdmission: false });
      await handler(request(), null, false, dispatchResponseStage);

      expect(dispatchResponseStage.mock.calls.map((call) => call[2])).toEqual([
        { cache: "shared" },
        { cache: "shared" },
      ]);
    });

    it("is absent for bypassed, probe and non-GET dispatches", async () => {
      useQueryFreeIdentityAdapter();
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("page"),
      );
      const handler = createHandler({ configHeaders: [] });

      await handler(
        new Request("https://example.test/docs/about?tab=latest", {
          headers: { Cookie: "__prerender_bypass=test-draft-secret" },
        }),
        null,
        false,
        dispatchResponseStage,
      );
      await handler(
        new Request("https://example.test/docs/about?tab=latest"),
        null,
        false,
        dispatchResponseStage,
        "probe",
      );
      await handler(
        new Request("https://example.test/docs/about?tab=latest", { method: "POST" }),
        null,
        false,
        dispatchResponseStage,
      );

      expect(dispatchResponseStage.mock.calls.map((call) => call[2])).toEqual([
        { cache: "bypass" },
        { cache: "bypass" },
        { cache: "bypass" },
      ]);
    });

    it("is absent when a next.config public cache policy applies", async () => {
      useQueryFreeIdentityAdapter();
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("page"),
      );
      const handler = createHandler({
        configHeaders: [
          { source: "/about", headers: [{ key: "Cache-Control", value: "public, s-maxage=60" }] },
        ],
      });

      await handler(
        new Request("https://example.test/docs/about?tab=latest"),
        null,
        false,
        dispatchResponseStage,
      );

      const [request, props, options] = dispatchResponseStage.mock.calls[0]!;
      expect(props.cacheability.policyHeaders).toEqual([["Cache-Control", "public, s-maxage=60"]]);
      // The policy is cached per URL, so the identity keeps the query and
      // drops only the host.
      expect(options.cacheIdentity?.request.url).toBe(
        `${VINEXT_CACHE_IDENTITY_ORIGIN}/docs/about?tab=latest`,
      );
      expect(options.cacheIdentity?.queryFree).toBeUndefined();
      expect(options.cacheIdentity?.props).toEqual({
        ...props,
        requestOrigin: VINEXT_CACHE_IDENTITY_ORIGIN,
      });
      expect(new URL(request.url).origin).toBe("https://example.test");
    });

    it("keeps the query and contextual selectors in mounted-slot and interception identities", async () => {
      useQueryFreeIdentityAdapter();
      const pageRoute = createPageRoute();
      const sourceRoute = createPageRoute({ pattern: "/feed", routeSegments: ["feed"] });
      const matchRoute = (pathname: string) => {
        if (pathname === "/about") return { params: {}, route: pageRoute };
        if (pathname === "/feed") return { params: {}, route: sourceRoute };
        return null;
      };
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("payload"),
      );
      const handler = createHandler({
        configHeaders: [],
        matchInterceptRoute: (pathname, sourcePathname) =>
          pathname === "/photo" && sourcePathname === "/feed"
            ? { params: {}, route: sourceRoute }
            : null,
        matchRequestRoute: matchRoute,
        matchRoute,
      });

      const mountedHeaders = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
      await handler(
        new Request(
          new URL(
            await createRscRequestUrl("/docs/about?tab=latest", mountedHeaders),
            "https://example.test",
          ),
          { headers: mountedHeaders },
        ),
        null,
        false,
        dispatchResponseStage,
      );
      const interceptionHeaders = createRscRequestHeaders({ interceptionContext: "/feed" });
      await handler(
        new Request(
          new URL(
            await createRscRequestUrl("/docs/photo?tab=latest", interceptionHeaders),
            "https://example.test",
          ),
          { headers: interceptionHeaders },
        ),
        null,
        false,
        dispatchResponseStage,
      );

      for (const [request, props, options] of dispatchResponseStage.mock.calls) {
        expect(options.cache).toBe("shared");
        expect(options.cacheIdentity?.request.url).toBe(
          `${VINEXT_CACHE_IDENTITY_ORIGIN}${pathAndSearch(request.url)}`,
        );
        expect([...options.cacheIdentity!.request.headers]).toEqual([...request.headers]);
        expect(options.cacheIdentity?.queryFree).toBeUndefined();
        expect(options.cacheIdentity?.props).toEqual({
          ...props,
          requestOrigin: VINEXT_CACHE_IDENTITY_ORIGIN,
        });
      }
      expect(
        dispatchResponseStage.mock.calls.map(([, props]) => [
          props.kind,
          "matchKind" in props ? props.matchKind : null,
        ]),
      ).toEqual([
        ["app-page", "request"],
        ["app-page", "interception"],
      ]);
    });

    // Next.js keys a route handler by its pathname. Nothing the query or an
    // RSC selector names reaches a handler or a metadata route, and a handler
    // that reads the request is dynamic, so neither belongs in the identity.
    it("keeps only the method, path and route props in route-handler and metadata identities", async () => {
      useQueryFreeIdentityAdapter();
      const handlerRoute = createPageRoute({
        __loadPage: undefined,
        __loadRouteHandler() {},
        page: null,
        pattern: "/route",
        routeHandler: { GET: () => new Response("get") },
        routeSegments: ["route"],
      });
      const matchRoute = (pathname: string) =>
        pathname === "/route" ? { params: {}, route: handlerRoute } : null;
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("payload"),
      );
      const handler = createHandler({
        configHeaders: [],
        isMetadataRoute: (pathname) => pathname === "/robots.txt",
        matchRequestRoute: matchRoute,
        matchRoute,
      });
      const selectorNames = VINEXT_RSC_VARY_HEADER.split(",").map((name) => name.trim());
      const rscHeaders = createRscRequestHeaders({
        mountedSlotsHeader: "slot:modal:/",
        nextUrl: `/${crypto.randomUUID()}`,
        routerState: { pathAndSearch: `/${crypto.randomUUID()}`, routeId: "route:/source" },
      });
      rscHeaders.set("Accept", "application/json");

      for (const pathname of ["/docs/route", "/docs/robots.txt"]) {
        const variants: Array<[string, HeadersInit]> = [
          [pathname, { Accept: "application/json" }],
          [`${pathname}?tab=latest`, { Accept: "application/json" }],
          [
            `${pathname}?junk=${crypto.randomUUID()}`,
            {
              Accept: "application/json",
              "Next-Router-State-Tree": crypto.randomUUID(),
              "Next-Url": `/${crypto.randomUUID()}`,
              "X-Vinext-Mounted-Slots": "slot:modal:/",
            },
          ],
          [await createRscRequestUrl(`${pathname}?tab=latest`, rscHeaders), rscHeaders],
        ];
        const identities = [];
        for (const [requestPath, headers] of variants) {
          dispatchResponseStage.mockClear();
          await handler(
            new Request(`https://example.test${requestPath}`, { headers }),
            null,
            false,
            dispatchResponseStage,
          );
          const [request, props, options] = dispatchResponseStage.mock.calls[0]!;
          expect(pathAndSearch(request.url)).toBe(requestPath);
          expect(props.kind).toBe(
            pathname === "/docs/route" ? "app-route-handler" : "app-metadata",
          );
          expect(options.cache).toBe("shared");
          expect(options.cacheIdentity?.request.url).toBe(
            `${VINEXT_CACHE_IDENTITY_ORIGIN}${pathname}`,
          );
          expect(options.cacheIdentity?.queryFree).toBe(true);
          const identityHeaders = options.cacheIdentity!.request.headers;
          for (const name of selectorNames) expect(identityHeaders.has(name)).toBe(false);
          expect(identityHeaders.get("Accept")).toBe("application/json");
          identities.push({
            dispatched: props,
            method: options.cacheIdentity!.request.method,
            props: options.cacheIdentity!.props,
            url: options.cacheIdentity!.request.url,
          });
        }
        // The RSC request is dispatched as one; its identity is the plain one.
        expect(identities[3]!.dispatched).toMatchObject({
          isRscRequest: true,
          mountedSlotsHeader: "slot:modal:/",
        });
        expect(identities[0]!.props).toEqual({
          ...identities[0]!.dispatched,
          requestOrigin: VINEXT_CACHE_IDENTITY_ORIGIN,
        });
        for (const identity of identities.slice(1)) {
          expect({ ...identity, dispatched: null }).toEqual({
            ...identities[0],
            dispatched: null,
          });
        }
      }
    });

    // Next.js keys its response cache by pathname, so every host an app
    // serves shares one entry.
    it("names one origin for every host, whatever the dispatch kind", async () => {
      useQueryFreeIdentityAdapter();
      const pageRoute = createPageRoute();
      const handlerRoute = createPageRoute({
        __loadPage: undefined,
        __loadRouteHandler() {},
        page: null,
        pattern: "/route",
        routeHandler: { GET: () => new Response("get") },
        routeSegments: ["route"],
      });
      const matchRoute = (pathname: string) => {
        if (pathname === "/about") return { params: {}, route: pageRoute };
        if (pathname === "/route") return { params: {}, route: handlerRoute };
        return null;
      };
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("payload"),
      );
      const handler = createHandler({
        configHeaders: [],
        matchRequestRoute: matchRoute,
        matchRoute,
      });

      const identities = [];
      for (const pathname of ["/docs/about?tab=latest", "/docs/route?tab=latest"]) {
        const perHost = [];
        for (const origin of ["https://tenant-a.example", "http://tenant-b.example:8080"]) {
          dispatchResponseStage.mockClear();
          await handler(new Request(`${origin}${pathname}`), null, false, dispatchResponseStage);
          const [request, props, options] = dispatchResponseStage.mock.calls[0]!;
          expect(new URL(request.url).origin).toBe(origin);
          expect(props.requestOrigin).toBe(origin);
          perHost.push({
            method: options.cacheIdentity!.request.method,
            props: options.cacheIdentity!.props,
            url: options.cacheIdentity!.request.url,
          });
        }
        expect(perHost[0]).toEqual(perHost[1]);
        identities.push(perHost[0]);
      }
      expect(identities.map(({ url }) => url)).toEqual([
        `${VINEXT_CACHE_IDENTITY_ORIGIN}/docs/about`,
        `${VINEXT_CACHE_IDENTITY_ORIGIN}/docs/route`,
      ]);
    });

    // Workers Cache keys the dispatched path and query, so its identity only
    // names one origin, and the dispatch keeps the query for the render.
    it("keeps the query and selector headers in a host-free page identity", async () => {
      useQueryFreeIdentityAdapter({ responseStageCacheIdentity: "host-free" });
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("page"),
      );
      const handler = createHandler({ configHeaders: [] });

      const identities = [];
      for (const origin of ["https://tenant-a.example", "http://tenant-b.example:8080"]) {
        dispatchResponseStage.mockClear();
        await handler(
          new Request(`${origin}/docs/about?tab=latest`, { headers: { "Next-Url": "/feed" } }),
          null,
          false,
          dispatchResponseStage,
        );
        const [request, props, options] = dispatchResponseStage.mock.calls[0]!;
        expect(request.url).toBe(`${origin}/docs/about?tab=latest`);
        expect(props).toMatchObject({ requestOrigin: origin, resolvedUrl: "/about?tab=latest" });
        expect(options.cacheIdentity!.props).toEqual({
          ...props,
          requestOrigin: VINEXT_CACHE_IDENTITY_ORIGIN,
        });
        expect(options.cacheIdentity!.request.headers.get("Next-Url")).toBe("/feed");
        identities.push({
          method: options.cacheIdentity!.request.method,
          props: options.cacheIdentity!.props,
          url: options.cacheIdentity!.request.url,
        });
      }
      expect(identities[0]).toEqual(identities[1]);
      expect(identities[0]!.url).toBe(`${VINEXT_CACHE_IDENTITY_ORIGIN}/docs/about?tab=latest`);
    });

    // Next.js keys a static Pages page by its path, while vinext's Pages ISR
    // key keeps a configured i18n domain.
    it("names one origin for every host of a static hybrid Pages page", async () => {
      useQueryFreeIdentityAdapter();
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("payload"),
      );
      let dataKind: PagesRouteDataKind = "static";
      let runsInitialProps = false;
      const handler = createHandler({
        configHeaders: [],
        i18nConfig: {
          defaultLocale: "en",
          domains: [{ defaultLocale: "fr", domain: "example.fr", http: true }],
          locales: ["en", "fr"],
        },
        matchRequestRoute: () => null,
        matchRoute: () => null,
        renderPagesFallback: async (options) =>
          options.dispatchPagesResponseStage?.(
            options.request,
            "page",
            dataKind,
            false,
            runsInitialProps,
          ) ?? null,
      });
      const dispatch = async (url: string) => {
        dispatchResponseStage.mockClear();
        await handler(new Request(url), null, false, dispatchResponseStage);
        const [request, props, options] = dispatchResponseStage.mock.calls[0]!;
        expect(request.url).toBe(url);
        expect(props).toMatchObject({ requestOrigin: new URL(url).origin, requestUrl: url });
        return { props, options };
      };

      for (const kind of ["static", "none"] as const) {
        dataKind = kind;
        const identities = [];
        for (const url of [
          "https://tenant-a.example/docs/pages?tab=latest",
          "http://tenant-b.example:8080/docs/pages?tab=latest",
        ]) {
          const { props, options } = await dispatch(url);
          expect(props).toMatchObject({ kind: "hybrid-pages", sharedAcrossHosts: true });
          expect(options.cacheIdentity!.regenerateFromDispatch).toBe(true);
          identities.push({
            props: options.cacheIdentity!.props,
            url: options.cacheIdentity!.request.url,
          });
        }
        expect(identities[0]).toEqual(identities[1]);
        expect(identities[0]).toMatchObject({
          props: {
            requestOrigin: VINEXT_CACHE_IDENTITY_ORIGIN,
            requestUrl: `${VINEXT_CACHE_IDENTITY_ORIGIN}/docs/pages?tab=latest`,
            sharedAcrossHosts: true,
          },
          url: `${VINEXT_CACHE_IDENTITY_ORIGIN}/docs/pages?tab=latest`,
        });

        const { options } = await dispatch("https://example.fr:8443/docs/pages");
        expect(options.cacheIdentity!.request.url).toBe("http://example.fr/docs/pages");
        expect(options.cacheIdentity!.props).toMatchObject({
          requestOrigin: "http://example.fr",
          requestUrl: "http://example.fr/docs/pages",
        });
      }

      // A getServerSideProps page, or one whose getInitialProps runs, renders
      // per request and keeps the host in its key.
      for (const [kind, initialProps] of [
        ["server", false],
        ["none", true],
      ] as const) {
        dataKind = kind;
        runsInitialProps = initialProps;
        const { props, options } = await dispatch("https://tenant-a.example/docs/pages");
        expect(props).toMatchObject({ sharedAcrossHosts: false });
        expect(options).toEqual({ cache: "shared" });
      }
    });
  });

  describe("Workers Cache query-free dispatch", () => {
    const aboutRoute: CacheabilityManifestRoute = {
      kind: "app-page",
      pattern: "/about",
      state: "runtime-check",
      staticPaths: { html: ["/about"], "rsc-full": ["/about"], "rsc-loading-shell": ["/about"] },
    };
    const productsRoute: CacheabilityManifestRoute = {
      kind: "app-page",
      pattern: "/products/:id",
      pathPrefix: "/products/",
      runtimePaths: ["dynamic"],
      state: "runtime-check",
      staticPaths: { html: ["static"] },
    };

    function manifest(...routes: CacheabilityManifestRoute[]): CacheabilityManifest {
      return {
        buildId: "build-id",
        routes: Object.fromEntries(
          routes.map((route) => [cacheabilityManifestRouteKey(route.kind, route.pattern), route]),
        ),
        version: 1,
      };
    }

    function projection(...routes: CacheabilityManifestRoute[]): string {
      return JSON.stringify(manifest(...routes));
    }

    function pathAndSearch(url: string): string {
      const parsed = new URL(url);
      return `${parsed.pathname}${parsed.search}`;
    }

    function createProductsHandler(overrides: Partial<TestHandlerOptions> = {}) {
      const about = createPageRoute({ canUseCanonicalLoadingShell: true });
      const products = createPageRoute({
        isDynamic: true,
        params: ["id"],
        pattern: "/products/:id",
        routeSegments: ["products", "[id]"],
      });
      const matchRoute = (
        pathname: string,
      ): { params: Record<string, string>; route: TestRoute } | null => {
        if (pathname === "/about") return { params: {}, route: about };
        if (pathname.startsWith("/products/")) {
          return { params: { id: pathname.slice("/products/".length) }, route: products };
        }
        return null;
      };
      return createHandler({
        configHeaders: [],
        configRewrites: {
          afterFiles: [],
          beforeFiles: [{ source: "/promo", destination: "/products/static" }],
          fallback: [],
        },
        matchRequestRoute: matchRoute,
        matchRoute,
        ...overrides,
      });
    }

    async function navigationRequest(pathAndQuery: string): Promise<Request> {
      const headers = createRscRequestHeaders({
        routerState: { pathAndSearch: "/source", routeId: "route:/source" },
      });
      return new Request(
        new URL(await createRscRequestUrl(pathAndQuery, headers), "https://example.test"),
        { headers },
      );
    }

    async function loadingShellRequest(pathAndQuery: string): Promise<Request> {
      const headers = createRscRequestHeaders({
        prefetchRouterState: { pathAndSearch: "/source", routeId: "route:/source" },
        renderMode: "prefetch-loading-shell",
      });
      return new Request(
        new URL(await createRscRequestUrl(pathAndQuery, headers), "https://example.test"),
        { headers },
      );
    }

    it("drops the user query from shared dispatches of static-candidate App page paths", async () => {
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("page"),
      );
      const handler = createProductsHandler({
        cacheabilityRequestProjection: projection(aboutRoute),
      });

      for (const init of [
        { headers: { Accept: "text/html" } },
        { headers: { Accept: "text/html" }, method: "HEAD" },
        // A curl-style request has no text/html Accept. Admission maps it to
        // html once the route resolves to an App page, and so does the strip.
        {},
      ]) {
        dispatchResponseStage.mockClear();
        await handler(
          new Request("https://example.test/docs/about?tab=latest&utm_source=x", init),
          null,
          false,
          dispatchResponseStage,
        );

        const [request, props, options] = dispatchResponseStage.mock.calls[0]!;
        expect(request.url).toBe("https://example.test/docs/about");
        expect(request.method).toBe("GET");
        expect(props).toMatchObject({
          cacheability: { resolvedRoutePathname: "/about" },
          kind: "app-page",
          resolvedUrl: "/about",
        });
        expect(options).toEqual({ cache: "shared" });
      }
    });

    it("builds the canonical RSC and loading-shell URLs from the query-free dispatch", async () => {
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("rsc"),
      );
      const handler = createProductsHandler({
        cacheabilityRequestProjection: projection(aboutRoute),
      });

      const navigation = await handler(
        await navigationRequest("/docs/about?tab=latest"),
        null,
        false,
        dispatchResponseStage,
      );
      let [request, props] = dispatchResponseStage.mock.calls[0]!;
      expect(pathAndSearch(request.url)).toBe("/docs/about?_rsc");
      expect(props).toMatchObject({ renderMode: "navigation", resolvedUrl: "/about" });
      // The request stage still describes the routed request, query included.
      expect(navigation.headers.get(VINEXT_RENDERED_PATH_AND_SEARCH_HEADER)).toBe(
        encodeURIComponent("/about?tab=latest"),
      );

      dispatchResponseStage.mockClear();
      await handler(
        await loadingShellRequest("/docs/about?tab=latest"),
        null,
        false,
        dispatchResponseStage,
      );
      [request, props] = dispatchResponseStage.mock.calls[0]!;
      const shellUrl = new URL(request.url);
      expect([...shellUrl.searchParams.keys()]).toEqual([VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM]);
      expect(shellUrl.searchParams.get(VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM)).toBe(
        await computeRscCacheBustingSearchParam(request.headers),
      );
      expect(props).toMatchObject({ renderMode: "prefetch-loading-shell", resolvedUrl: "/about" });
    });

    it("judges a rewritten request by its resolved route pathname", async () => {
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("page"),
      );
      const handler = createProductsHandler({
        cacheabilityRequestProjection: projection(productsRoute),
      });

      for (const path of ["/docs/promo", "/docs/products/static", "/docs/products/dynamic"]) {
        await handler(
          new Request(`https://example.test${path}?tab=latest`, {
            headers: { Accept: "text/html" },
          }),
          null,
          false,
          dispatchResponseStage,
        );
      }

      expect(
        dispatchResponseStage.mock.calls.map(([request, props]) => [
          pathAndSearch(request.url),
          "resolvedUrl" in props ? props.resolvedUrl : null,
        ]),
      ).toEqual([
        ["/docs/promo", "/products/static"],
        ["/docs/products/static", "/products/static"],
        ["/docs/products/dynamic?tab=latest", "/products/dynamic?tab=latest"],
      ]);
    });

    it("keeps the query where the projection gives no static-candidate state", async () => {
      const handlerRoute = createPageRoute({
        __loadPage: undefined,
        __loadRouteHandler() {},
        page: null,
        pattern: "/route",
        routeHandler: { GET: () => new Response("get") },
        routeSegments: ["route"],
      });
      const fallbackAbout = createPageRoute({ canUseCanonicalLoadingShell: true });
      const matchRoute = (pathname: string) => {
        if (pathname === "/about") return { params: {}, route: fallbackAbout };
        if (pathname === "/route") return { params: {}, route: handlerRoute };
        return null;
      };
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("payload"),
      );
      const htmlOnly = createProductsHandler({
        cacheabilityRequestProjection: projection({
          ...aboutRoute,
          staticPaths: { html: ["/about"] },
        }),
      });
      // A fallback-only record answers static-candidate for any representation.
      const fallbackOnly = createHandler({
        cacheabilityRequestProjection: projection(
          { kind: "app-page", pattern: "/about", state: "static-candidate" },
          { kind: "app-page", pattern: "/route", state: "static-candidate" },
        ),
        configHeaders: [],
        matchRequestRoute: matchRoute,
        matchRoute,
      });

      // Only the HTML version of the path is certified.
      await htmlOnly(
        await navigationRequest("/docs/about?tab=latest"),
        null,
        false,
        dispatchResponseStage,
      );
      // A mounted-slot request has no representation, so admission refuses it.
      const mountedHeaders = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
      await fallbackOnly(
        new Request(
          new URL(
            await createRscRequestUrl("/docs/about?tab=latest", mountedHeaders),
            "https://example.test",
          ),
          { headers: mountedHeaders },
        ),
        null,
        false,
        dispatchResponseStage,
      );
      // Route handlers read the query without tracking it.
      await fallbackOnly(
        new Request("https://example.test/docs/route?tab=latest"),
        null,
        false,
        dispatchResponseStage,
      );
      // The route has no record in the projection.
      await createProductsHandler({ cacheabilityRequestProjection: projection(productsRoute) })(
        new Request("https://example.test/docs/about?tab=latest", {
          headers: { Accept: "text/html" },
        }),
        null,
        false,
        dispatchResponseStage,
      );

      expect(
        dispatchResponseStage.mock.calls.map(([request]) =>
          new URL(request.url).searchParams.get("tab"),
        ),
      ).toEqual(["latest", "latest", "latest", "latest"]);
    });

    it("keeps the query of a Pages data URL that a root catch-all App page matches", async () => {
      // app/[...path]/page.tsx with generateStaticParams returning [] gets a
      // fallback-only record, which answers static-candidate for any
      // representation. A pages-data request isn't an App page representation.
      const catchAll = createPageRoute({
        isDynamic: true,
        params: ["path"],
        pattern: "/:path+",
        routeSegments: ["[...path]"],
      });
      const matchRoute = (pathname: string) => ({
        params: { path: pathname.slice(1).split("/") },
        route: catchAll,
      });
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("page"),
      );
      const handler = createHandler({
        cacheabilityRequestProjection: projection({
          kind: "app-page",
          pattern: "/:path+",
          state: "static-candidate",
        }),
        configHeaders: [],
        matchRequestRoute: matchRoute,
        matchRoute,
      });

      for (const headers of [{}, { Accept: "application/json" }] as Record<string, string>[]) {
        await handler(
          new Request("https://example.test/docs/_next/data/build-id/foo.json?q=1", { headers }),
          null,
          false,
          dispatchResponseStage,
        );
      }
      // The same route's HTML is stripped.
      await handler(
        new Request("https://example.test/docs/foo?q=1", { headers: { Accept: "text/html" } }),
        null,
        false,
        dispatchResponseStage,
      );

      expect(
        dispatchResponseStage.mock.calls.map(([request]) => pathAndSearch(request.url)),
      ).toEqual([
        "/docs/_next/data/build-id/foo.json?q=1",
        "/docs/_next/data/build-id/foo.json?q=1",
        "/docs/foo",
      ]);
    });

    it("keeps the full URL under a next.config policy, for bypassed dispatches and without a projection", async () => {
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("page"),
      );
      const html = (headers: Record<string, string> = {}) =>
        new Request("https://example.test/docs/about?tab=latest", {
          headers: { Accept: "text/html", ...headers },
        });

      await createProductsHandler({
        cacheabilityRequestProjection: projection(aboutRoute),
        configHeaders: [
          { source: "/about", headers: [{ key: "Cache-Control", value: "public, s-maxage=60" }] },
        ],
      })(html(), null, false, dispatchResponseStage);
      const handler = createProductsHandler({
        cacheabilityRequestProjection: projection(aboutRoute),
      });
      await handler(
        html({ Cookie: "__prerender_bypass=test-draft-secret" }),
        null,
        false,
        dispatchResponseStage,
      );
      // A request carrying a CSP nonce renders per request.
      await handler(
        html({ "Content-Security-Policy": "script-src 'nonce-request-nonce'" }),
        null,
        false,
        dispatchResponseStage,
      );
      await handler(html(), null, false, dispatchResponseStage, "probe");
      await createProductsHandler()(html(), null, false, dispatchResponseStage);
      await createProductsHandler({
        buildId: "other-build",
        cacheabilityRequestProjection: projection(aboutRoute),
      })(html(), null, false, dispatchResponseStage);

      expect(
        dispatchResponseStage.mock.calls.map(([request, props, options]) => [
          pathAndSearch(request.url),
          "resolvedUrl" in props ? props.resolvedUrl : null,
          options.cache,
        ]),
      ).toEqual([
        ["/docs/about?tab=latest", "/about?tab=latest", "shared"],
        ["/docs/about?tab=latest", "/about?tab=latest", "bypass"],
        ["/docs/about?tab=latest", "/about?tab=latest", "bypass"],
        ["/docs/about?tab=latest", "/about?tab=latest", "bypass"],
        ["/docs/about?tab=latest", "/about?tab=latest", "shared"],
        ["/docs/about?tab=latest", "/about?tab=latest", "shared"],
      ]);
    });

    it("strips exactly the dispatches completed-response admission gives static-candidate", async () => {
      const full = manifest(
        { ...aboutRoute, staticPaths: { html: ["/about"], "rsc-full": ["/about"] } },
        productsRoute,
        { kind: "app-route", pattern: "/about", state: "static-candidate" },
      );
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () => new Response("payload"),
      );
      const handler = createProductsHandler({
        cacheabilityRequestProjection: JSON.stringify(
          projectCacheabilityManifestForRequestStage(full),
        ),
      });
      const html = (path: string) =>
        new Request(`https://example.test${path}?tab=latest`, {
          headers: { Accept: "text/html" },
        });
      const requests: Array<[string, Request]> = [
        ["html", html("/docs/about")],
        ["curl", new Request("https://example.test/docs/about?tab=latest")],
        ["rsc", await navigationRequest("/docs/about?tab=latest")],
        ["loading shell", await loadingShellRequest("/docs/about?tab=latest")],
        ["listed static", html("/docs/products/static")],
        ["rewritten", html("/docs/promo")],
        ["listed static rsc", await navigationRequest("/docs/products/static?tab=latest")],
        ["listed dynamic", new Request("https://example.test/docs/products/dynamic?tab=latest")],
        ["unlisted", html("/docs/products/unlisted")],
      ];

      const results: Array<[string, boolean, string | null]> = [];
      for (const [label, request] of requests) {
        dispatchResponseStage.mockClear();
        await handler(request, null, false, dispatchResponseStage);
        const [dispatched, props] = dispatchResponseStage.mock.calls[0]!;
        if (props.kind !== "app-page") throw new Error(`${label} did not dispatch a page`);
        const admission = Reflect.get(
          createWorkerCacheabilityAdmissionContext(
            { waitUntil() {} },
            dispatched,
            JSON.stringify(full),
            "build-id",
            true,
            undefined,
            props.cacheability.resolvedRoutePathname,
            props.cacheability.representation,
          ),
          CACHEABILITY_REQUEST_STATE,
        ).admission as NonNullable<RouteCacheabilityState["admission"]>;
        const admissionState =
          admission.policy === "manifest" && admission.routePathname
            ? cacheabilityManifestPageState(
                admission.manifest as CacheabilityManifest,
                { kind: "app-page", pattern: props.routePattern },
                admission.representation as CacheabilityRepresentation,
                admission.routePathname,
              )
            : null;
        const stripped = !new URL(dispatched.url).searchParams.has("tab");
        expect(stripped, label).toBe(admissionState === "static-candidate");
        results.push([label, stripped, admissionState]);
      }
      expect(results).toEqual([
        ["html", true, "static-candidate"],
        ["curl", true, "static-candidate"],
        ["rsc", true, "static-candidate"],
        ["loading shell", false, "runtime-check"],
        ["listed static", true, "static-candidate"],
        ["rewritten", true, "static-candidate"],
        ["listed static rsc", false, "runtime-check"],
        ["listed dynamic", false, "runtime-check"],
        ["unlisted", false, null],
      ]);
    });
  });

  it("dispatches a matched GET through the App response stage and composes request-stage headers", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async (_request, props) => {
      expect(props).toMatchObject({
        kind: "app-page",
        buildId: "build-id",
        bypassInterceptionContextCache: false,
        interceptionId: null,
        protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestOrigin: "https://example.test",
        routePattern: "/about",
        routePathname: "/about",
      });
      return new Response("response-stage", { headers: { "x-response-stage": "yes" } });
    });
    const handler = createHandler();

    const response = await handler(
      new Request("https://example.test/docs/about"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-test-header")).toBe("applied");
    expect(response.headers.get("x-response-stage")).toBe("yes");
    expect(await response.text()).toBe("response-stage");
  });

  it.each(["no-cache", "no-store", "max-age=0, no-cache"])(
    "keeps production App responses shareable with request Cache-Control %s",
    async (cacheControl) => {
      // Next.js only uses a browser no-cache request to bypass server caches in dev.
      // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
        Promise.resolve(new Response("response-stage")),
      );
      const handler = createHandler();

      const response = await handler(
        new Request("https://example.test/docs/about", {
          headers: { "Cache-Control": cacheControl },
        }),
        null,
        false,
        dispatchResponseStage,
      );

      expect(response.status).toBe(200);
      expect(dispatchResponseStage).toHaveBeenCalledOnce();
      expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    },
  );

  it("preserves staged config Link ordering before framework preloads", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () => {
      const response = new Response("response-stage", {
        headers: { Link: '</framework.woff2>; rel="preload"; as="font"' },
      });
      markFrameworkLinkHeaders(response.headers, response.headers.get("link"));
      return serializeResponseStageLinkProvenance(response);
    });
    const handler = createHandler({
      configHeaders: [
        {
          source: "/about",
          headers: [{ key: "Link", value: '</config>; rel="describedby"' }],
        },
      ],
    });

    const response = await handler(
      new Request("https://example.test/docs/about"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(response.headers.get("link")).toBe(
      '</config>; rel="describedby", </framework.woff2>; rel="preload"; as="font"',
    );
    expect(response.headers.has("x-vinext-app-stage-post-config-link")).toBe(false);
  });

  it("preserves staged middleware Link ordering before Edge handler links", async () => {
    const route = createPageRoute({
      __loadPage: undefined,
      __loadRouteHandler() {},
      page: null,
      pattern: "/route",
      routeHandler: { GET: () => new Response("get"), runtime: "edge" },
      routeSegments: ["route"],
    });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () => {
      const response = new Response("response-stage", {
        headers: { Link: '</edge-route>; rel="alternate"' },
      });
      markEdgeRouteHandlerLinkHeaders(response.headers, response.headers.get("link"));
      return serializeResponseStageLinkProvenance(response);
    });
    const handler = createHandler({
      configHeaders: [
        {
          source: "/route",
          headers: [{ key: "Link", value: '</config>; rel="describedby"' }],
        },
      ],
      matchRoute: (pathname) => (pathname === "/route" ? { params: {}, route } : null),
      middlewareModule: {
        default() {
          return new Response(null, {
            headers: {
              Link: '</middleware>; rel="preload"',
              "x-middleware-next": "1",
            },
          });
        },
      },
    });

    const response = await handler(
      new Request("https://example.test/docs/route"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(response.headers.get("link")).toBe(
      '</middleware>; rel="preload", </edge-route>; rel="alternate"',
    );
    expect(response.headers.has("x-vinext-app-stage-post-config-link")).toBe(false);
  });

  it("shares the method-invariant App page representation for HEAD and strips its body", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("page-body", { headers: { "x-generation": "one" } })),
    );
    const handler = createHandler({ configHeaders: [] });

    const response = await handler(
      new Request("https://example.test/docs/about", { method: "HEAD" }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage.mock.calls[0]?.[0].method).toBe("GET");
    expect(dispatchResponseStage.mock.calls[0]?.[1].kind).toBe("app-page");
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    expect(response.headers.get("x-generation")).toBe("one");
    expect(response.body).toBeNull();
  });

  it("preserves HEAD for App route handlers and strips their response body", async () => {
    const route = createPageRoute({
      __loadPage: undefined,
      __loadRouteHandler() {},
      page: null,
      pattern: "/route",
      routeHandler: { GET: () => new Response("get") },
      routeSegments: ["route"],
    });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("head-handler-body", { headers: { "x-handler": "head" } })),
    );
    const handler = createHandler({
      configHeaders: [],
      matchRoute: (pathname) => (pathname === "/route" ? { params: {}, route } : null),
    });

    const response = await handler(
      new Request("https://example.test/docs/route", { method: "HEAD" }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage.mock.calls[0]?.[0].method).toBe("HEAD");
    expect(dispatchResponseStage.mock.calls[0]?.[1].kind).toBe("app-route-handler");
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    expect(response.headers.get("x-handler")).toBe("head");
    expect(response.body).toBeNull();
  });

  it("bypasses the shared response stage for valid draft mode requests", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("draft")),
    );
    const handler = createHandler({ configHeaders: [] });

    await handler(
      new Request("https://example.test/docs/about", {
        headers: { Cookie: "__prerender_bypass=test-draft-secret" },
      }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
  });

  it("does not treat a forged App bypass cookie as valid draft mode", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("app")),
    );
    const handler = createHandler({ configHeaders: [] });

    await handler(
      new Request("https://example.test/docs/about", {
        headers: { Cookie: "__prerender_bypass=forged" },
      }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
  });

  it("bypasses the shared response stage for middleware draft transitions", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("draft")),
    );
    const handler = createHandler({
      configHeaders: [],
      middlewareModule: {
        async default() {
          (await draftMode()).enable();
          return new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    await handler(
      new Request("https://example.test/docs/about"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
  });

  // Ported from Next.js: test/e2e/app-dir/app-middleware/app-middleware.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-middleware/app-middleware.test.ts
  it("preserves middleware draft transitions on staged metadata responses", async () => {
    const responseHandler = createHandler({
      handleMetadataRouteRequest: async () =>
        new Response("User-agent: *", {
          headers: { "Cache-Control": "public, max-age=3600" },
        }),
    });
    const requestHandler = createHandler({
      configHeaders: [],
      isMetadataRoute: (pathname) => pathname === "/robots.txt",
      middlewareModule: {
        async default() {
          (await draftMode()).enable();
          return new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      (stageRequest: Request, props: AppWorkerResponseStageProps) =>
        responseHandler.handleResponseStage(stageRequest, null, props),
    );

    const response = await requestHandler(
      new Request("https://example.test/docs/robots.txt"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
    expect(response.headers.get("set-cookie")).toContain("__prerender_bypass=test-draft-secret");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("cdn-cache-control")).toBeNull();
    expect(response.headers.get("cloudflare-cdn-cache-control")).toBeNull();
  });

  it("transports authenticated probe intent outside the shared cache", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("probe")),
    );
    const handler = createHandler({ configHeaders: [] });

    await handler(
      new Request("https://example.test/docs/about"),
      null,
      false,
      dispatchResponseStage,
      "probe",
    );

    expect(dispatchResponseStage.mock.calls[0]?.[1].cacheability).toMatchObject({
      policyHeaders: null,
      probeMode: "probe",
      resolvedRoutePathname: "/about",
    });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
  });

  it("transports matched positive config cache policy in stage identity", async () => {
    useSplitPolicyAdapter();
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(
        new Response("stage", {
          headers: { "Cache-Control": "public, max-age=0, must-revalidate" },
        }),
      ),
    );
    const handler = createHandler({
      configHeaders: [
        {
          source: "/about",
          headers: [
            { key: "Cache-Control", value: "public, s-maxage=60" },
            { key: "Vary", value: "x-visitor" },
          ],
        },
        {
          source: "/about",
          has: [{ type: "cookie", key: "preview", value: "1" }],
          headers: [{ key: "CDN-Cache-Control", value: "public, s-maxage=120" }],
        },
      ],
    });

    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "admit",
    };
    const response = await runWithExecutionContext(cacheabilityContext(state), () =>
      handler(
        new Request("https://example.test/docs/about", {
          headers: { Cookie: "preview=1" },
        }),
        null,
        false,
        dispatchResponseStage,
      ),
    );

    expect(dispatchResponseStage.mock.calls[0]?.[1].cacheability.policyHeaders).toEqual([
      ["Cache-Control", "public, s-maxage=60"],
      ["CDN-Cache-Control", "public, s-maxage=120"],
    ]);
    expect(response.headers.get("Vary")).toContain("x-visitor");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
    expect(state.forcedDynamicReason).toBeUndefined();
  });

  it("bypasses the shared response stage for a statically known force-dynamic route", async () => {
    const route = createPageRoute({ forceDynamic: true });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("dynamic stage")),
    );
    const handler = createHandler({
      configHeaders: [],
      matchRequestRoute: () => ({ params: {}, route }),
      matchRoute: () => ({ params: {}, route }),
    });

    const response = await handler(
      new Request("https://example.test/docs/about"),
      null,
      false,
      dispatchResponseStage,
    );

    await expect(response.text()).resolves.toBe("dynamic stage");
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({ forceDynamic: true });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
  });

  // Next.js rewrites an intercepted request to the intercepting route's own app
  // path (generateInterceptionRoutesRewrites), so an interceptor's
  // `force-dynamic` makes only the intercepted render dynamic.
  it("bypasses the shared response stage only for a force-dynamic intercept's render", async () => {
    const sourceRoute = createPageRoute({ pattern: "/feed", routeSegments: ["feed"] });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("stage")),
    );
    const handler = createHandler({
      configHeaders: [],
      matchInterceptRoute: (pathname, sourcePathname) =>
        pathname === "/photos/1" && sourcePathname === "/feed"
          ? {
              interceptionForceDynamic: true,
              interceptionSourceIsConcrete: true,
              params: {},
              route: sourceRoute,
            }
          : null,
      matchRequestRoute: (pathname) =>
        pathname === "/feed" ? { params: {}, route: sourceRoute } : null,
      matchRoute: (pathname) => (pathname === "/feed" ? { params: {}, route: sourceRoute } : null),
    });

    await handler(
      new Request("https://example.test/docs/feed"),
      null,
      false,
      dispatchResponseStage,
    );
    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    const url = await createRscRequestUrl("/docs/photos/1", headers);
    await handler(
      new Request(`https://example.test${url}`, { headers }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledTimes(2);
    // A direct load of the route that owns the intercept stays shared.
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      forceDynamic: false,
      routePattern: "/feed",
    });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    // The intercepted render takes the intercept's own segment config.
    expect(dispatchResponseStage.mock.calls[1]?.[1]).toMatchObject({
      forceDynamic: true,
      matchKind: "interception",
    });
    expect(dispatchResponseStage.mock.calls[1]?.[2]).toEqual({ cache: "bypass" });
  });

  it("bypasses the shared response stage for a force-dynamic intercept whose target has its own route", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed", routeSegments: ["feed"] });
    const dispatch = async (interceptionForceDynamic: boolean) => {
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
        Promise.resolve(new Response("stage")),
      );
      const handler = createHandler({
        configHeaders: [],
        matchInterceptRoute: (pathname, sourcePathname) =>
          pathname === "/photos/1" && sourcePathname === "/feed"
            ? {
                interceptionForceDynamic,
                interceptionSourceIsConcrete: true,
                params: {},
                route: sourceRoute,
              }
            : null,
        matchRequestRoute: (pathname) =>
          pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
        matchRoute: (pathname) => {
          if (pathname === "/photos/1") return { params: {}, route: targetRoute };
          if (pathname === "/feed") return { params: {}, route: sourceRoute };
          return null;
        },
      });
      const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
      const url = await createRscRequestUrl("/docs/photos/1", headers);
      await handler(
        new Request(`https://example.test${url}`, { headers }),
        null,
        false,
        dispatchResponseStage,
      );
      expect(dispatchResponseStage).toHaveBeenCalledOnce();
      const [, props, init] = dispatchResponseStage.mock.calls[0]!;
      return { cache: init?.cache, forceDynamic: props.kind === "app-page" && props.forceDynamic };
    };

    // The target matches directly, but the render shows the intercept.
    expect(await dispatch(true)).toEqual({ cache: "bypass", forceDynamic: true });
    expect(await dispatch(false)).toEqual({ cache: "shared", forceDynamic: false });
  });

  it("keeps a static intercept's render shared when its source page is force-dynamic", async () => {
    // The intercepted render's tree holds neither the source's page nor the
    // target's, so neither one's force-dynamic applies to it.
    const targetRoute = createPageRoute({
      forceDynamic: true,
      pattern: "/photos/1",
      routeSegments: ["photos", "1"],
    });
    const sourceRoute = createPageRoute({
      forceDynamic: true,
      pattern: "/feed",
      routeSegments: ["feed"],
    });
    const dispatch = async (pathname: string) => {
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
        Promise.resolve(new Response("stage")),
      );
      const handler = createHandler({
        configHeaders: [],
        matchInterceptRoute: (target, sourcePathname) =>
          (target === "/photos/1" || target === "/photos/2") && sourcePathname === "/feed"
            ? {
                interceptionForceDynamic: false,
                interceptionSourceIsConcrete: true,
                params: {},
                route: sourceRoute,
              }
            : null,
        matchRequestRoute: (target) =>
          target === "/photos/1" ? { params: {}, route: targetRoute } : null,
        matchRoute: (target) => {
          if (target === "/photos/1") return { params: {}, route: targetRoute };
          if (target === "/feed") return { params: {}, route: sourceRoute };
          return null;
        },
      });
      const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
      const url = await createRscRequestUrl(`/docs${pathname}`, headers);
      await handler(
        new Request(`https://example.test${url}`, { headers }),
        null,
        false,
        dispatchResponseStage,
      );
      expect(dispatchResponseStage).toHaveBeenCalledOnce();
      const [, props, init] = dispatchResponseStage.mock.calls[0]!;
      return { cache: init?.cache, forceDynamic: props.kind === "app-page" && props.forceDynamic };
    };

    // A target with its own route, and one that matches only as an interception.
    expect(await dispatch("/photos/1")).toEqual({ cache: "shared", forceDynamic: false });
    expect(await dispatch("/photos/2")).toEqual({ cache: "shared", forceDynamic: false });
  });

  it.each([
    ["an eagerly loaded", false],
    ["a lazily loaded", true],
  ] as const)(
    "keeps %s force-dynamic Route Handler target's own flag beside a static intercept",
    async (_form, lazy) => {
      // A Route Handler never renders an intercept, so a verified source for a
      // static intercept of the same path leaves its config alone. Generated
      // manifests leave `routeHandler` null until the route loads.
      const routeHandler = { GET: () => new Response("route") };
      const handlerRoute = createPageRoute({
        __loadPage: undefined,
        ...(lazy ? { __loadRouteHandler: async () => routeHandler } : {}),
        forceDynamic: true,
        page: null,
        pattern: "/photos/1",
        routeHandler: lazy ? null : routeHandler,
        routeSegments: ["photos", "1"],
      });
      const sourceRoute = createPageRoute({ pattern: "/feed", routeSegments: ["feed"] });
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
        Promise.resolve(new Response("stage")),
      );
      const handler = createHandler({
        configHeaders: [],
        ensureRouteLoaded: async (route) => {
          if (route === handlerRoute) handlerRoute.routeHandler = routeHandler;
        },
        matchInterceptRoute: (target, sourcePathname) =>
          target === "/photos/1" && sourcePathname === "/feed"
            ? {
                interceptionForceDynamic: false,
                interceptionSourceIsConcrete: true,
                params: {},
                route: sourceRoute,
              }
            : null,
        matchRequestRoute: (target) =>
          target === "/photos/1" ? { params: {}, route: handlerRoute } : null,
        matchRoute: (target) => {
          if (target === "/photos/1") return { params: {}, route: handlerRoute };
          if (target === "/feed") return { params: {}, route: sourceRoute };
          return null;
        },
      });
      const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
      const url = await createRscRequestUrl("/docs/photos/1", headers);
      await handler(
        new Request(`https://example.test${url}`, { headers }),
        null,
        false,
        dispatchResponseStage,
      );

      expect(dispatchResponseStage).toHaveBeenCalledOnce();
      const [, props, init] = dispatchResponseStage.mock.calls[0]!;
      expect(props).toMatchObject({ forceDynamic: true, kind: "app-route-handler" });
      expect(init).toEqual({ cache: "bypass" });
    },
  );

  it("takes force-dynamic from the intercept a late rewrite reaches", async () => {
    const targetRoute = createPageRoute({
      isDynamic: true,
      params: ["id"],
      pattern: "/photos/:id",
      routeSegments: ["photos", "[id]"],
    });
    const sourceRoute = createPageRoute({ pattern: "/feed", routeSegments: ["feed"] });
    const dispatch = async (forceDynamicTarget: string) => {
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
        Promise.resolve(new Response("stage")),
      );
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [],
          afterFiles: [{ source: "/photos/1", destination: "/photos/2" }],
          fallback: [],
        },
        matchInterceptRoute: (pathname, sourcePathname) =>
          sourcePathname === "/feed" && (pathname === "/photos/1" || pathname === "/photos/2")
            ? {
                interceptionForceDynamic: pathname === forceDynamicTarget,
                interceptionRendersTargetLayouts: true,
                interceptionSourceIsConcrete: true,
                params: {},
                route: sourceRoute,
              }
            : null,
        matchRoute: (pathname: string) => {
          if (pathname.startsWith("/photos/")) {
            return { params: { id: pathname.slice(8) }, route: targetRoute };
          }
          if (pathname === "/feed")
            return { params: {} as Record<string, string>, route: sourceRoute };
          return null;
        },
      });
      const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
      const url = await createRscRequestUrl("/docs/photos/1", headers);
      await handler(
        new Request(`https://example.test${url}`, { headers }),
        null,
        false,
        dispatchResponseStage,
      );
      expect(dispatchResponseStage).toHaveBeenCalledOnce();
      const [, props, init] = dispatchResponseStage.mock.calls[0]!;
      return {
        cache: init?.cache,
        cleanPathname: props.kind === "app-page" ? props.cleanPathname : null,
        forceDynamic: props.kind === "app-page" && props.forceDynamic,
      };
    };

    // The rewrite reaches /photos/2, whose intercept the render shows.
    expect(await dispatch("/photos/2")).toEqual({
      cache: "bypass",
      cleanPathname: "/photos/2",
      forceDynamic: true,
    });
    expect(await dispatch("/photos/1")).toEqual({
      cache: "shared",
      cleanPathname: "/photos/2",
      forceDynamic: false,
    });
  });

  it("keeps a force-dynamic route shared when next.config supplies a public cache policy", async () => {
    const route = createPageRoute({ forceDynamic: true });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("configured stage")),
    );
    const handler = createHandler({
      configHeaders: [
        {
          source: "/about",
          headers: [{ key: "Cache-Control", value: "s-maxage=60" }],
        },
      ],
      matchRequestRoute: () => ({ params: {}, route }),
      matchRoute: () => ({ params: {}, route }),
    });

    const response = await handler(
      new Request("https://example.test/docs/about"),
      null,
      false,
      dispatchResponseStage,
    );

    await expect(response.text()).resolves.toBe("configured stage");
    expect(dispatchResponseStage.mock.calls[0]?.[1].cacheability.policyHeaders).toEqual([
      ["Cache-Control", "s-maxage=60"],
    ]);
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
  });

  it("transports matched config cache policy to a hybrid Pages response stage", async () => {
    useSplitPolicyAdapter();
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("pages-stage")),
    );
    const handler = createHandler({
      configHeaders: [
        {
          source: "/pages",
          headers: [
            { key: "Cache-Control", value: "public, s-maxage=36" },
            { key: "Vary", value: "x-visitor" },
          ],
        },
        {
          source: "/pages",
          has: [{ type: "cookie", key: "preview", value: "1" }],
          headers: [
            { key: "CDN-Cache-Control", value: "public, s-maxage=120" },
            { key: "x-config-variant", value: "preview" },
          ],
        },
      ],
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async (options) =>
        options.dispatchPagesResponseStage?.(options.request, "page") ?? null,
    });

    await handler(
      new Request("https://example.test/docs/pages", {
        headers: { Cookie: "preview=1" },
      }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      kind: "hybrid-pages",
      cacheability: {
        policyHeaders: [
          ["Cache-Control", "public, s-maxage=36"],
          ["CDN-Cache-Control", "public, s-maxage=120"],
        ],
      },
      preHandlerHeaders: [
        ["cache-control", "public, s-maxage=36"],
        ["cdn-cache-control", "public, s-maxage=120"],
        ["vary", "x-visitor"],
        ["x-config-variant", "preview"],
      ],
    });
  });

  it("composes hybrid Pages middleware cookies once across the response stage", async () => {
    // Next.js exposes middleware headers to Pages data functions, then emits
    // them once on the final response. Exercise both halves of the staged
    // bridge so the transported snapshot cannot be replayed by the gateway.
    // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-custom-matchers/app/pages/index.js
    let responseStageHandler: ReturnType<typeof createHandler>;
    const renderPagesFallback: NonNullable<HandlerOptions["renderPagesFallback"]> = async (
      options,
    ) => {
      if (options.dispatchPagesResponseStage) {
        return options.dispatchPagesResponseStage(options.request, "page", "server");
      }

      expect(options.initialResponseHeaders?.get("Content-Length")).toBeNull();
      const headers = new Headers(options.initialResponseHeaders);
      headers.append("Set-Cookie", "middleware=one; Path=/");
      headers.append("Set-Cookie", "handler=two; Path=/");
      headers.set("Content-Length", "4");
      return new Response("page", { headers });
    };
    const options = {
      configHeaders: [],
      matchRequestRoute: () => null,
      matchRoute: () => null,
      middlewareModule: {
        default() {
          const headers = new Headers({
            "Content-Length": "999",
            "x-middleware-next": "1",
          });
          headers.append("Set-Cookie", "middleware=one; Path=/");
          return new Response(null, { headers });
        },
      },
      renderPagesFallback,
    } satisfies Partial<TestHandlerOptions>;
    responseStageHandler = createHandler(options);
    const requestStageHandler = createHandler(options);
    const dispatchResponseStage: DispatchAppWorkerResponseStage = (request, props, stageOptions) =>
      responseStageHandler.handleResponseStage(request, null, props, stageOptions);

    const response = await requestStageHandler(
      new Request("https://example.test/docs/pages"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(response.headers.getSetCookie()).toEqual([
      "middleware=one; Path=/",
      "handler=two; Path=/",
    ]);
    expect(response.headers.get("Content-Length")).toBe("4");
    await expect(response.text()).resolves.toBe("page");
  });

  // A path a `fallback: false` page rejects goes on to the next matching
  // route, as in Next.js (`NoFallbackError`). The response stage hands the
  // rejection back, and the request stage dispatches the next route.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-server.ts
  it.each(["single-stage", "response-stage"] as const)(
    "routes a hybrid Pages fallback: false rejection on to the next Pages route (%s)",
    async (mode) => {
      const closed = { route: { isDynamic: true, pattern: "/closed/:id" } };
      const rest = { route: { isDynamic: true, pattern: "/closed/:rest+" } };
      const renders: Array<readonly string[] | undefined> = [];
      const pagesEntry: PagesEntry = {
        matchPageRoute: (_url, _request, excluded) =>
          excluded?.has(closed.route.pattern) ? rest : closed,
        renderPage(_request, _url, _query, _ctx, _middlewareHeaders, renderOptions) {
          renders.push(renderOptions?.noFallbackRoutes);
          if (!renderOptions?.noFallbackRoutes?.includes(closed.route.pattern)) {
            return new Response(null, {
              status: 404,
              headers: {
                [VINEXT_PAGES_NO_FALLBACK_HEADER]: pagesNoFallbackHeaderValue(closed.route.pattern),
              },
            });
          }
          return new Response("pages closed rest");
        },
      };
      const bridgeDeps = {
        buildRequestHeaders: () => null,
        applyRouteHandlerMiddlewareContext: (response: Response) => response,
        getDraftModeCookieHeader: () => null,
      };
      let responseStageHandler: ReturnType<typeof createHandler>;
      const options = {
        configHeaders: [{ source: "/closed/:id", headers: [{ key: "x-config", value: "1" }] }],
        matchRequestRoute: () => null,
        matchRoute: () => null,
        renderPagesFallback: (fallbackOptions) =>
          renderPagesBridge(fallbackOptions, {
            ...bridgeDeps,
            loadPagesEntry: () => {
              const dispatch = fallbackOptions.dispatchPagesResponseStage;
              if (!dispatch) return pagesEntry;
              // The generated request-stage entry forwards the rejected pages.
              return {
                ...pagesEntry,
                renderPage(stageRequest, _url, _query, _ctx, _middlewareHeaders, renderOptions) {
                  return dispatch(
                    stageRequest,
                    "page",
                    "static",
                    false,
                    false,
                    renderOptions?.reportNoFallback
                      ? { routes: renderOptions.noFallbackRoutes ?? [] }
                      : undefined,
                  );
                },
              };
            },
          }),
      } satisfies Partial<TestHandlerOptions>;
      responseStageHandler = createHandler(options);
      const requestStageHandler = createHandler(options);
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        (request, props, stageOptions) =>
          responseStageHandler.handleResponseStage(request, null, props, stageOptions),
      );

      const response = await requestStageHandler(
        new Request("https://example.test/docs/closed/unlisted"),
        null,
        false,
        mode === "response-stage" ? dispatchResponseStage : undefined,
      );

      expect(response.status).toBe(200);
      expect(response.headers.has(VINEXT_PAGES_NO_FALLBACK_HEADER)).toBe(false);
      await expect(response.text()).resolves.toBe("pages closed rest");
      expect(renders).toEqual([undefined, ["/closed/:id"]]);
      if (mode === "response-stage") {
        expect(dispatchResponseStage.mock.calls.map(([, props]) => props)).toMatchObject([
          { kind: "hybrid-pages", noFallbackRoutes: [] },
          { kind: "hybrid-pages", noFallbackRoutes: ["/closed/:id"] },
        ]);
        // The rejection is internal transport: the config headers the answer
        // gets are not applied to it.
        expect(response.headers.get("x-config")).toBe("1");
        const rejection = await dispatchResponseStage.mock.results[0]!.value;
        expect(rejection.status).toBe(404);
        expect(rejection.headers.get("x-config")).toBeNull();
      }
    },
  );

  // Past a rejecting page, a data request gets a data 404 so the Pages client
  // hard-navigates. The request stage answers it, so deploy warming reports
  // it as skipped by its BYPASS label.
  it.each([
    ["with middleware", true],
    ["without middleware", false],
  ] as const)(
    "answers a staged hybrid Pages data request past a fallback: false rejection (%s)",
    async (_name, withMiddleware) => {
      const closed = { route: { isDynamic: true, pattern: "/closed/:id" } };
      const pagesEntry: PagesEntry = {
        matchPageRoute: (_url, _request, excluded) =>
          excluded?.has(closed.route.pattern) ? null : closed,
        renderPage: () =>
          new Response(null, {
            status: 404,
            headers: {
              [VINEXT_PAGES_NO_FALLBACK_HEADER]: pagesNoFallbackHeaderValue(closed.route.pattern),
            },
          }),
      };
      let responseStageHandler: ReturnType<typeof createHandler>;
      const options = {
        configHeaders: [],
        matchRequestRoute: () => null,
        matchRoute: () => null,
        ...(withMiddleware
          ? {
              middlewareModule: {
                default: () =>
                  new Response(null, { headers: { "x-middleware-next": "1", "x-mw": "1" } }),
              },
            }
          : {}),
        renderPagesFallback: (fallbackOptions) =>
          renderPagesBridge(fallbackOptions, {
            buildRequestHeaders: () => null,
            applyRouteHandlerMiddlewareContext: (response: Response) => response,
            getDraftModeCookieHeader: () => null,
            loadPagesEntry: () => {
              const dispatch = fallbackOptions.dispatchPagesResponseStage;
              if (!dispatch) return pagesEntry;
              // The generated request-stage entry forwards the rejected pages.
              return {
                ...pagesEntry,
                renderPage(stageRequest, _url, _query, _ctx, _middlewareHeaders, renderOptions) {
                  return dispatch(
                    stageRequest,
                    "page",
                    "static",
                    false,
                    false,
                    renderOptions?.reportNoFallback
                      ? { routes: renderOptions.noFallbackRoutes ?? [] }
                      : undefined,
                  );
                },
              };
            },
          }),
      } satisfies Partial<TestHandlerOptions>;
      responseStageHandler = createHandler(options);
      const requestStageHandler = createHandler(options);
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        (request, props, stageOptions) =>
          responseStageHandler.handleResponseStage(request, null, props, stageOptions),
      );

      const response = await requestStageHandler(
        new Request("https://example.test/docs/_next/data/build-id/closed/unlisted.json"),
        null,
        false,
        dispatchResponseStage,
      );

      // The response stage rendered the page and handed back its rejection.
      expect(dispatchResponseStage.mock.calls.map(([, props]) => props)).toMatchObject([
        { kind: "hybrid-pages", isDataRequest: true, noFallbackRoutes: [] },
      ]);
      expect(response.status).toBe(404);
      expect(response.headers.has(VINEXT_PAGES_NO_FALLBACK_HEADER)).toBe(false);
      expect(response.headers.has("x-nextjs-matched-path")).toBe(false);
      expect(response.headers.get("x-mw")).toBe(withMiddleware ? "1" : null);
      expect(response.headers.get(VINEXT_CACHE_HEADER)).toBe("BYPASS");
    },
  );

  // As in the single-stage bridge, the last rejecting page owns the App 404 a
  // cacheability probe then classifies.
  it("hands a staged App 404 past a fallback: false rejection to the rejecting page", async () => {
    const closed = { route: { isDynamic: true, pattern: "/closed/:id" } };
    const pagesEntry: PagesEntry = {
      matchPageRoute: (_url, _request, excluded) =>
        excluded?.has(closed.route.pattern) ? null : closed,
      renderPage: () =>
        new Response(null, {
          status: 404,
          headers: {
            [VINEXT_PAGES_NO_FALLBACK_HEADER]: pagesNoFallbackHeaderValue(closed.route.pattern),
          },
        }),
    };
    let responseStageHandler: ReturnType<typeof createHandler>;
    const options = {
      configHeaders: [],
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: (fallbackOptions) =>
        renderPagesBridge(fallbackOptions, {
          buildRequestHeaders: () => null,
          applyRouteHandlerMiddlewareContext: (response: Response) => response,
          getDraftModeCookieHeader: () => null,
          loadPagesEntry: () => {
            const dispatch = fallbackOptions.dispatchPagesResponseStage;
            if (!dispatch) return pagesEntry;
            return {
              ...pagesEntry,
              renderPage(stageRequest, _url, _query, _ctx, _middlewareHeaders, renderOptions) {
                return dispatch(
                  stageRequest,
                  "page",
                  "static",
                  false,
                  false,
                  renderOptions?.reportNoFallback
                    ? { routes: renderOptions.noFallbackRoutes ?? [] }
                    : undefined,
                );
              },
            };
          },
        }),
    } satisfies Partial<TestHandlerOptions>;
    responseStageHandler = createHandler(options);
    const requestStageHandler = createHandler(options);
    const notFoundOwners: unknown[] = [];
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      async (request, props, stageOptions) => {
        if (props.kind !== "app-not-found") {
          return responseStageHandler.handleResponseStage(request, null, props, stageOptions);
        }
        const state: RouteCacheabilityState = {
          captureDeadlineAt: Date.now() + 1_000,
          mode: "probe",
        };
        const response = await runWithExecutionContext(cacheabilityContext(state), () =>
          responseStageHandler.handleResponseStage(request, null, props, stageOptions),
        );
        notFoundOwners.push(state.route);
        return response;
      },
    );

    const response = await requestStageHandler(
      new Request("https://example.test/docs/closed/unlisted"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(response.status).toBe(404);
    expect(dispatchResponseStage.mock.calls.map(([, props]) => props)).toMatchObject([
      { kind: "hybrid-pages", noFallbackRoutes: [] },
      { kind: "app-not-found", noFallbackOwner: "/closed/:id" },
    ]);
    expect(notFoundOwners).toEqual([{ kind: "pages-page", pattern: "/closed/:id" }]);
  });

  // Next.js renders Pages Router routes without a work store, but runs
  // middleware with one.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/adapter.ts
  it.each(["single-stage", "response-stage"] as const)(
    "runs the hybrid Pages fallback outside the work store scope (%s)",
    async (mode) => {
      const { isInsideWorkStoreScope } =
        await import("../packages/vinext/src/shims/internal/work-store-scope.js");
      const scopes: Record<string, boolean> = {};
      let responseStageHandler: ReturnType<typeof createHandler>;
      const options = {
        configHeaders: [],
        matchRequestRoute: () => null,
        matchRoute: () => null,
        middlewareModule: {
          default() {
            scopes.middleware = isInsideWorkStoreScope();
            return new Response(null, { headers: { "x-middleware-next": "1" } });
          },
        },
        renderPagesFallback: async (fallbackOptions) => {
          if (fallbackOptions.dispatchPagesResponseStage) {
            return fallbackOptions.dispatchPagesResponseStage(
              fallbackOptions.request,
              "page",
              "server",
            );
          }
          scopes.pages = isInsideWorkStoreScope();
          return new Response("page");
        },
      } satisfies Partial<TestHandlerOptions>;
      responseStageHandler = createHandler(options);
      const requestStageHandler = createHandler(options);
      const dispatchResponseStage: DispatchAppWorkerResponseStage = (
        request,
        props,
        stageOptions,
      ) => responseStageHandler.handleResponseStage(request, null, props, stageOptions);

      const response = await requestStageHandler(
        new Request("https://example.test/docs/pages"),
        null,
        false,
        mode === "response-stage" ? dispatchResponseStage : undefined,
      );

      await expect(response.text()).resolves.toBe("page");
      expect(scopes).toEqual({ middleware: true, pages: false });
    },
  );

  it.each(["page", "api"] as const)(
    "does not turn hybrid Pages %s next.config Content-Length into response framing",
    async (resourceKind) => {
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
        Promise.resolve(new Response("stage")),
      );
      const handler = createHandler({
        configHeaders: [
          {
            source: resourceKind === "api" ? "/api/hybrid" : "/pages",
            headers: [{ key: "Content-Length", value: "999" }],
          },
        ],
        matchRequestRoute: () => null,
        matchRoute: () => null,
        renderPagesFallback: async (options) =>
          options.dispatchPagesResponseStage?.(options.request, resourceKind) ?? null,
      });

      const response = await handler(
        new Request(`https://example.test/docs/${resourceKind === "api" ? "api/hybrid" : "pages"}`),
        null,
        false,
        dispatchResponseStage,
      );

      expect(response.headers.get("Content-Length")).toBeNull();
    },
  );

  it("keeps hybrid static Pages renders with request-aware Documents outside the shared stage", async () => {
    // Next.js supplies req/res to custom _document.getInitialProps for GSP/ISR
    // pages, so their HTML can remain request-specific despite static data.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("pages-stage")),
    );
    const handler = createHandler({
      configHeaders: [],
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async (options) =>
        options.dispatchPagesResponseStage?.(options.request, "page", "static", true) ?? null,
    });

    await handler(
      new Request("https://example.test/docs/pages"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      kind: "hybrid-pages",
      preHandlerHeaders: [],
    });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
  });

  it.each(["__prerender_bypass", "__next_preview_data"])(
    "keeps hybrid Pages requests carrying the %s preview cookie outside the shared stage",
    async (cookieName) => {
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
        Promise.resolve(new Response("pages-stage")),
      );
      const handler = createHandler({
        configHeaders: [],
        matchRequestRoute: () => null,
        matchRoute: () => null,
        renderPagesFallback: async (options) =>
          options.dispatchPagesResponseStage?.(options.request, "page", "static") ?? null,
      });

      await handler(
        new Request("https://example.test/docs/pages", {
          headers: { Cookie: `${cookieName}=stale-or-invalid` },
        }),
        null,
        false,
        dispatchResponseStage,
      );

      expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
    },
  );

  it("retains shared Pages storage policy when outer config makes the browser response private", async () => {
    const adapter: CdnCacheAdapter = {
      ownsBackgroundRevalidation: false,
      responsePolicy: {
        isHeader: (name) => name.toLowerCase() === "cdn-cache-control",
        readCacheControl: (headers) =>
          headers.get("CDN-Cache-Control") ?? headers.get("Cache-Control"),
        hasExplicitNonCacheablePolicy: () => false,
      },
      async get() {
        return null;
      },
      async set() {},
      buildResponseHeaders({ cacheControl }) {
        return {
          "Cache-Control": cacheControl,
          "CDN-Cache-Control": null,
          "Cache-Tag": null,
        };
      },
      async revalidateTag() {},
    };
    setCdnCacheAdapter(adapter);
    try {
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
        Promise.resolve(
          new Response("pages-stage", {
            headers: {
              "Cache-Control": "public, max-age=0, must-revalidate",
              "CDN-Cache-Control": "public, max-age=60",
              "Cache-Tag": "pages",
            },
          }),
        ),
      );
      const handler = createHandler({
        configHeaders: [
          {
            source: "/pages",
            headers: [{ key: "Cache-Control", value: "private, no-store" }],
          },
        ],
        matchRequestRoute: () => null,
        matchRoute: () => null,
        renderPagesFallback: async (options) =>
          options.dispatchPagesResponseStage?.(options.request, "page") ?? null,
      });

      const response = await handler(
        new Request("https://example.test/docs/pages"),
        null,
        false,
        dispatchResponseStage,
      );

      expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("cdn-cache-control")).toBe("public, max-age=60");
      expect(response.headers.get("cache-tag")).toBe("pages");
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    }
  });

  it("lets hybrid getServerSideProps override an earlier private config policy", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(
        new Response("pages-stage", {
          headers: { "Cache-Control": "public, s-maxage=30" },
        }),
      ),
    );
    const handler = createHandler({
      configHeaders: [
        {
          source: "/pages",
          headers: [{ key: "Cache-Control", value: "private, no-store" }],
        },
      ],
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async (options) =>
        options.dispatchPagesResponseStage?.(options.request, "page", "server") ?? null,
    });

    const response = await handler(
      new Request("https://example.test/docs/pages"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=30");
  });

  it.each([
    ["private, no-store", "public, s-maxage=30"],
    ["public, s-maxage=60", "private, no-store"],
  ])(
    "lets hybrid getInitialProps replace config policy %s with %s",
    async (configPolicy, renderedPolicy) => {
      // Ported from Next.js routing order: custom-route headers run before
      // Pages rendering and getInitialProps can replace them on the response.
      // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-server.ts
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
        Promise.resolve(
          new Response("pages-stage", {
            headers: {
              "Cache-Control": renderedPolicy,
              [PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER]: "request-time",
            },
          }),
        ),
      );
      const handler = createHandler({
        configHeaders: [
          {
            source: "/pages",
            headers: [{ key: "Cache-Control", value: configPolicy }],
          },
        ],
        matchRequestRoute: () => null,
        matchRoute: () => null,
        renderPagesFallback: async (options) =>
          options.dispatchPagesResponseStage?.(options.request, "page", "none") ?? null,
      });

      const response = await handler(
        new Request("https://example.test/docs/pages"),
        null,
        false,
        dispatchResponseStage,
      );

      expect(response.headers.get("Cache-Control")).toBe(renderedPolicy);
      expect(response.headers.has(PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER)).toBe(false);
    },
  );

  it("bypasses the staged cache for an unverified interception context", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      async () =>
        new Response("response-stage", { headers: { "Cache-Control": "public, max-age=3600" } }),
    );
    const handler = createHandler({
      configHeaders: [],
      matchInterceptRoute: () => null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
    });
    const headers = createRscRequestHeaders({ interceptionContext: "/attacker-selected" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);

    const response = await handler(
      new Request(`https://example.test${rscUrl}`, { headers }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      bypassInterceptionContextCache: true,
      interceptionContext: "/attacker-selected",
      interceptionId: null,
    });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
  });

  it("dispatches authenticated hybrid Pages revalidation outside the shared cache", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      async () => new Response(null),
    );
    const handler = createHandler({
      configHeaders: [],
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async (options) =>
        options.dispatchPagesResponseStage?.(options.request, "page") ?? null,
    });

    await handler(
      new Request("https://example.test/docs/pages", {
        headers: {
          [PRERENDER_REVALIDATE_HEADER]: getRevalidateSecret(),
          [PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER]: "1",
        },
        method: "HEAD",
      }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[0].method).toBe("HEAD");
    expect(
      dispatchResponseStage.mock.calls[0]?.[0].headers.get(
        PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER,
      ),
    ).toBe("1");
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
  });

  it("dispatches authenticated hybrid Pages probes outside the shared cache", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("probe")),
    );
    const handler = createHandler({
      configHeaders: [],
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async (options) =>
        options.dispatchPagesResponseStage?.(options.request, "page") ?? null,
    });

    await handler(
      new Request("https://example.test/docs/pages"),
      null,
      false,
      dispatchResponseStage,
      "probe",
    );

    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      kind: "hybrid-pages",
      cacheability: { probeMode: "probe" },
    });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
  });

  // A probe renders as the shared dispatch, whose entry every host shares.
  it("marks a hybrid Pages probe shared across hosts as the shared dispatch would be", async () => {
    setCdnCacheAdapter({
      buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
      ownsBackgroundRevalidation: false,
      requiresCompletedResponseAdmission: true,
      responseStageCacheIdentity: "host-free",
      async get() {
        return null;
      },
      async revalidateTag() {},
      async set() {},
    });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("probe")),
    );
    const handler = createHandler({
      configHeaders: [],
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async (options) =>
        options.dispatchPagesResponseStage?.(options.request, "page", "none") ?? null,
    });

    await handler(
      new Request("https://example.test/docs/pages"),
      null,
      false,
      dispatchResponseStage,
      "probe",
    );

    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      kind: "hybrid-pages",
      cacheability: { probeMode: "probe" },
      sharedAcrossHosts: true,
    });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
  });

  it("carries hybrid Pages data and API identity in response-stage props", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      async () => new Response("stage"),
    );
    const dataHandler = createHandler({
      configHeaders: [],
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async (options) =>
        options.dispatchPagesResponseStage?.(options.pagesDataRequest ?? options.request, "page") ??
        null,
    });

    await dataHandler(
      new Request("https://example.test/docs/_next/data/build-id/pages.json"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({ isDataRequest: true });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });

    dispatchResponseStage.mockClear();
    const apiHandler = createHandler({
      configHeaders: [],
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async (options) =>
        options.dispatchPagesResponseStage?.(options.request, "api") ?? null,
    });
    await apiHandler(
      new Request("https://example.test/docs/api/pages"),
      null,
      false,
      dispatchResponseStage,
    );
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({ resourceKind: "api" });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
  });

  // Next.js re-adds the root's trailing slash after splicing in the default
  // locale only when the raw request pathname ended in `/`. Without
  // middleware a `/_next/data` index request is matched raw, so the
  // locale-prefixed root rule must not apply to it even though the handler
  // rewrites it to `/` before header matching.
  // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/server/lib/router-utils/resolve-routes.ts
  it("restores the locale root trailing slash for header matching only from the raw URL", async () => {
    const { applyLocaleToRoutes } =
      await import("../packages/vinext/src/config/config-matchers.js");
    const i18nConfig = { locales: ["en", "fr"], defaultLocale: "en" };
    const handler = createHandler({
      configHeaders: applyLocaleToRoutes(
        [{ source: "/", headers: [{ key: "x-locale-root", value: "1" }] }],
        i18nConfig,
        "header",
        { trailingSlash: true },
      ),
      basePath: "",
      i18nConfig,
      trailingSlash: true,
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async () => new Response("page"),
    });

    const root = await handler(new Request("https://example.test/"), null);
    expect(root.headers.get("x-locale-root")).toBe("1");

    const data = await handler(
      new Request("https://example.test/_next/data/build-id/index.json"),
      null,
    );
    expect(await data.text()).toBe("page");
    expect(data.headers.get("x-locale-root")).toBeNull();
  });

  // Ported from Next.js cross-router res.revalidate() coverage:
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-static/pages/api/revalidate.js
  it("dispatches authenticated App route revalidation outside the shared cache", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      async () => new Response(null),
    );
    const handler = createHandler({ configHeaders: [] });

    await handler(
      new Request("https://example.test/docs/about", {
        headers: {
          [PRERENDER_REVALIDATE_HEADER]: getRevalidateSecret(),
          [PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER]: "1",
        },
        method: "HEAD",
      }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[0].method).toBe("HEAD");
    expect(
      dispatchResponseStage.mock.calls[0]?.[0].headers.get(
        PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER,
      ),
    ).toBe("1");
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
  });

  it("composes routed params and rendered URL above a shared RSC cache hit", async () => {
    const route = createPageRoute({
      isDynamic: true,
      params: ["slug"],
      pattern: "/items/:slug",
      routeSegments: ["items", "[slug]"],
    });
    const handler = createHandler({
      configHeaders: [],
      matchRoute: (pathname) =>
        pathname === "/items/one" ? { params: { slug: "one" }, route } : null,
    });
    const headers = createRscRequestHeaders();
    const url = await createRscRequestUrl("/docs/items/one?tab=current", headers);

    const response = await handler(
      new Request(`https://example.test${url}`, { headers }),
      null,
      false,
      async () =>
        new Response("cached-rsc", {
          headers: { "X-Vinext-Cache": "HIT" },
        }),
    );

    expect(JSON.parse(decodeURIComponent(response.headers.get(VINEXT_PARAMS_HEADER)!))).toEqual({
      slug: "one",
    });
    expect(decodeURIComponent(response.headers.get(VINEXT_RENDERED_PATH_AND_SEARCH_HEADER)!)).toBe(
      "/items/one?tab=current",
    );
  });

  it("composes a route's slot params above a shared RSC cache hit", async () => {
    // A single-stage render merges the params of the route's active slot
    // patterns into useParams(). The request stage never loads slot modules,
    // so the generated route marks the slot's lazy loader with `true`.
    const route = createPageRoute({
      isDynamic: true,
      params: ["teamID"],
      pattern: "/:teamID/sub/folder",
      routeSegments: ["[teamID]", "sub", "folder"],
      slots: {
        "slot@app/[teamID]/@slot": {
          __loadPage: true,
          name: "slot",
          page: null,
          routeSegments: ["[...catchAll]"],
          slotParamNames: ["teamID", "catchAll"],
          slotPatternParts: [":teamID", ":catchAll+"],
        },
      },
    });
    const handler = createHandler({
      configHeaders: [],
      matchRoute: (pathname) =>
        pathname === "/vercel/sub/folder" ? { params: { teamID: "vercel" }, route } : null,
    });
    const headers = createRscRequestHeaders();
    const url = await createRscRequestUrl("/docs/vercel/sub/folder", headers);

    const response = await handler(
      new Request(`https://example.test${url}`, { headers }),
      null,
      false,
      async () => new Response("cached-rsc", { headers: { "X-Vinext-Cache": "HIT" } }),
    );

    expect(JSON.parse(decodeURIComponent(response.headers.get(VINEXT_PARAMS_HEADER)!))).toEqual({
      catchAll: ["sub", "folder"],
      teamID: "vercel",
    });
  });

  it("keeps an intercepted response's params above the response stage", async () => {
    const sourceRoute = createPageRoute({
      isDynamic: true,
      params: ["tab"],
      pattern: "/feed/:tab",
      routeSegments: ["feed", "[tab]"],
    });
    const handler = createHandler({
      configHeaders: [],
      matchInterceptRoute: (pathname, sourcePathname) =>
        pathname === "/photos/1" && sourcePathname === "/feed/recent"
          ? { interceptionSourceIsConcrete: true, params: { tab: "recent" }, route: sourceRoute }
          : null,
      matchRoute: () => null,
    });
    const headers = createRscRequestHeaders({ interceptionContext: "/feed/recent" });
    const url = await createRscRequestUrl("/docs/photos/1", headers);
    const dispatch = (responseHeaders: Record<string, string>) =>
      handler(
        new Request(`https://example.test${url}`, { headers }),
        null,
        false,
        async () => new Response("intercepted-rsc", { headers: responseHeaders }),
      );
    const readParams = (response: Response) =>
      JSON.parse(decodeURIComponent(response.headers.get(VINEXT_PARAMS_HEADER)!));

    // The source match lacks the target's params, which the render resolved.
    const rendered = await dispatch({
      [VINEXT_PARAMS_HEADER]: encodeURIComponent(JSON.stringify({ id: "1", tab: "recent" })),
    });
    expect(readParams(rendered)).toEqual({ id: "1", tab: "recent" });
    // A response without them still gets the routed params.
    expect(readParams(await dispatch({}))).toEqual({ tab: "recent" });
  });

  it("preserves the raw Cookie header when middleware does not change cookies", async () => {
    const rawCookie = "encoded=hello%20world; spaced=value";
    const dispatchResponseStage = vi.fn(async (stageRequest: Request) => {
      expect(stageRequest.headers.get("cookie")).toBe(rawCookie);
      return new Response("response-stage");
    });
    const handler = createHandler();

    await handler(
      new Request("https://example.test/docs/about", {
        headers: { Cookie: rawCookie },
      }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
  });

  it("normalizes the root route identity before response-stage dispatch", async () => {
    const rootRoute = createPageRoute({ pattern: "/", routeSegments: [] });
    const dispatchResponseStage = vi.fn(
      async (_request: Request, _props: AppWorkerResponseStageProps) => new Response("root-stage"),
    );
    const handler = createHandler({
      matchRequestRoute: (pathname) =>
        pathname === "/" || pathname === "" ? { params: {}, route: rootRoute } : null,
      matchRoute: (pathname) =>
        pathname === "/" || pathname === "" ? { params: {}, route: rootRoute } : null,
      // `/docs/` is the canonical root only with trailingSlash.
      trailingSlash: true,
    });

    const response = await handler(
      new Request("https://example.test/docs/"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      kind: "app-page",
      routePathname: "/",
    });
    expect(await response.text()).toBe("root-stage");
  });

  it("bypasses shared caches when raw routing diverges from the normalized cache path", async () => {
    const catchAllRoute = createPageRoute({
      isDynamic: true,
      params: ["slug"],
      pattern: "/:slug+",
      routeSegments: ["[...slug]"],
    });
    const staticRoute = createPageRoute();
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(
        new Response("encoded catch-all", {
          headers: { "Cache-Control": "public, s-maxage=3600" },
        }),
      ),
    );
    const handler = createHandler({
      configHeaders: [],
      matchRequestRoute: (pathname) =>
        pathname === "/ab%21out" ? { params: { slug: ["ab!out"] }, route: catchAllRoute } : null,
      matchRoute: (pathname) =>
        pathname === "/ab!out" ? { params: {}, route: staticRoute } : null,
    });

    const response = await handler(
      new Request("https://example.test/docs/ab%21out"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      bypassInterceptionContextCache: true,
      cleanPathname: "/ab!out",
      routePattern: "/:slug+",
    });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
    expect(response.headers.get("Cache-Control")).toContain("no-store");
  });

  it("bypasses shared caches when route-handler raw and normalized paths share params", async () => {
    const route = createPageRoute({
      __loadPage: undefined,
      __loadRouteHandler() {},
      isDynamic: true,
      page: null,
      params: ["slug"],
      pattern: "/:slug+",
      routeHandler: { GET: () => new Response("route") },
      routeSegments: ["[...slug]"],
    });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("encoded route")),
    );
    const handler = createHandler({
      configHeaders: [],
      matchRequestRoute: (pathname) =>
        pathname === "/ab%21out" ? { params: { slug: ["ab!out"] }, route } : null,
      matchRoute: (pathname) =>
        pathname === "/ab!out" ? { params: { slug: ["ab!out"] }, route } : null,
    });

    const response = await handler(
      new Request("https://example.test/docs/ab%21out"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      bypassInterceptionContextCache: true,
      cleanPathname: "/ab!out",
      routePattern: "/:slug+",
    });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
    expect(response.headers.get("Cache-Control")).toContain("no-store");
  });

  // A proxy that rewrites every request into an internal route keeps a Route
  // Handler's own Cache-Control, as Next.js's app-route template
  // (build/templates/app-route.ts) sends a non-ISR response's headers
  // unchanged. vinext's ISR cache stays bypassed, because the handler can read
  // the rewrite source (cloudflare/vinext#4745, #3357).
  describe("route handlers behind a middleware rewrite", () => {
    const createRewrittenRouteHandler = (handlerResponse: () => Response) => {
      const routeHandler = { GET: handlerResponse, revalidate: 3600 };
      const routeSegments = ["build-1", "theme.css"];
      const route = createPageRoute({
        __loadPage: undefined,
        __loadRouteHandler() {},
        page: null,
        pattern: "/build-1/theme.css",
        routeHandler,
        routeSegments,
      });
      const matchRoute = (pathname: string) =>
        pathname === "/build-1/theme.css" ? { params: {}, route } : null;
      const isrSet = vi.fn(async () => {});
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedRouteHandler: (options) =>
          dispatchAppRouteHandler({
            bypassSharedCache: options.bypassInterceptionContextCache,
            cleanPathname: options.cleanPathname,
            clearRequestContext() {},
            draftModeSecret: "test-draft-secret",
            i18n: null,
            isDevelopment: false,
            isProduction: true,
            isrGet: async () => null,
            isrRouteKey: (pathname) => `route:${pathname}`,
            isrSet,
            middlewareContext: options.middlewareContext,
            middlewareRequestHeaders: options.middlewareContext.requestHeaders,
            params: options.params,
            request: options.request,
            route: { pattern: route.pattern, routeHandler, routeSegments },
            scheduleBackgroundRegeneration() {},
            searchParams: options.searchParams,
          }),
        matchRequestRoute: matchRoute,
        matchRoute,
        middlewareModule: {
          default(request: NextRequest) {
            const target = new URL("/docs/build-1/theme.css", request.url);
            return new Response(null, {
              headers: {
                "x-middleware-rewrite": target.toString(),
                "x-middleware": "1",
              },
            });
          },
        },
      });
      // The response stage of a split deployment is the same handler.
      const dispatchResponseStage: DispatchAppWorkerResponseStage = async (request, props) =>
        serializeResponseStageRouteHandlerCachePolicy(
          await handler.handleResponseStage(request, null, props),
        );
      return { dispatchResponseStage, handler, isrSet };
    };

    const immutableHandler = () =>
      new Response("body{}", {
        headers: {
          "Cache-Control": "public, max-age=31536000, immutable",
          "Content-Type": "text/css",
        },
      });

    it.each(["single", "split"] as const)(
      "sends the handler's own Cache-Control in a %s-stage deployment",
      async (stages) => {
        const { dispatchResponseStage, handler, isrSet } =
          createRewrittenRouteHandler(immutableHandler);

        const response = await handler(
          new Request("https://example.test/docs/theme.css"),
          null,
          false,
          stages === "split" ? dispatchResponseStage : undefined,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
        expect(response.headers.has("x-vinext-app-stage-route-handler-cache-policy")).toBe(false);
        await expect(response.text()).resolves.toBe("body{}");
        // The rewritten path is still not an ISR identity.
        expect(isrSet).not.toHaveBeenCalled();
      },
    );

    it.each(["single", "split"] as const)(
      "keeps the route's revalidate policy off a %s-stage response",
      async (stages) => {
        const { dispatchResponseStage, handler, isrSet } = createRewrittenRouteHandler(
          () => new Response("body{}", { headers: { "Content-Type": "text/css" } }),
        );

        const response = await handler(
          new Request("https://example.test/docs/theme.css"),
          null,
          false,
          stages === "split" ? dispatchResponseStage : undefined,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toContain("no-store");
        expect(isrSet).not.toHaveBeenCalled();
      },
    );

    it("ignores a transport marker that the handler sets", async () => {
      const { dispatchResponseStage, handler } = createRewrittenRouteHandler(
        () =>
          new Response("body{}", {
            headers: { "x-vinext-app-stage-route-handler-cache-policy": "1" },
          }),
      );

      const response = await handler(
        new Request("https://example.test/docs/theme.css"),
        null,
        false,
        dispatchResponseStage,
      );

      expect(response.headers.get("Cache-Control")).toContain("no-store");
      expect(response.headers.has("x-vinext-app-stage-route-handler-cache-policy")).toBe(false);
    });
  });

  it("keeps equivalent encoded App Page params on the shared cache path", async () => {
    const route = createPageRoute({
      isDynamic: true,
      params: ["slug"],
      pattern: "/:slug+",
      routeSegments: ["[...slug]"],
    });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(
        new Response("encoded page", {
          headers: { "Cache-Control": "public, s-maxage=3600" },
        }),
      ),
    );
    const handler = createHandler({
      configHeaders: [],
      matchRequestRoute: (pathname) =>
        pathname === "/ab%21out" ? { params: { slug: ["ab!out"] }, route } : null,
      matchRoute: (pathname) =>
        pathname === "/ab!out" ? { params: { slug: ["ab!out"] }, route } : null,
    });

    const response = await handler(
      new Request("https://example.test/docs/ab%21out"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      bypassInterceptionContextCache: false,
      cleanPathname: "/ab!out",
      routePattern: "/:slug+",
    });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=3600");
  });

  it("uses a source-specific cache identity when a rewrite changes the request pathname", async () => {
    const route = createPageRoute();
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(
        new Response("rewritten route", {
          headers: { "Cache-Control": "public, s-maxage=3600" },
        }),
      ),
    );
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/alias", destination: "/about" }],
        afterFiles: [],
        fallback: [],
      },
      matchRequestRoute: () => null,
      matchRoute: (pathname) => (pathname === "/about" ? { params: {}, route } : null),
    });

    const response = await handler(
      new Request("https://example.test/docs/alias"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      bypassInterceptionContextCache: false,
      cachePathname: "/alias?__vinext_rewrite=%2Fabout",
      canonicalPathname: "/alias",
      cleanPathname: "/about",
    });
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=3600");
  });

  it("normalizes a contextual RSC request reached through a rewrite before shared dispatch", async () => {
    const route = createPageRoute();
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("rsc")),
    );
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/alias", destination: "/about" }],
        afterFiles: [],
        fallback: [],
      },
      matchRequestRoute: () => null,
      matchRoute: (pathname) => (pathname === "/about" ? { params: {}, route } : null),
    });
    const headers = createRscRequestHeaders({
      nextUrl: "/source",
      routerState: { pathAndSearch: "/source", routeId: "route:/source" },
    });
    const contextualUrl = await createRscRequestUrl("/docs/alias", headers);

    await handler(
      new Request(new URL(contextualUrl, "https://example.test"), { headers }),
      null,
      false,
      dispatchResponseStage,
    );

    const [request, props] = dispatchResponseStage.mock.calls[0]!;
    expect(props).toMatchObject({ kind: "app-page", matchKind: "resolved" });
    // Without canonicalization the per-navigation state tree and `_rsc` hash
    // reach the cache key, so every prefetch and reload misses.
    expect(request.headers.get("next-router-state-tree")).toBeNull();
    expect(request.headers.get("next-url")).toBeNull();
  });

  it.each([
    ["Cache-Control", "private, no-store"],
    ["CDN-Cache-Control", "no-cache"],
    ["Cloudflare-CDN-Cache-Control", "private"],
  ])("keeps staged App rendering reusable beneath config %s: %s", async (name, value) => {
    const dispatchMatchedPage = vi.fn(async () => new Response("local-page"));
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("shared-stage")),
    );
    const handler = createHandler({
      configHeaders: [{ source: "/about", headers: [{ key: name, value }] }],
      dispatchMatchedPage,
    });

    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "admit",
    };
    const response = await runWithExecutionContext(cacheabilityContext(state), () =>
      handler(new Request("https://example.test/docs/about"), null, false, dispatchResponseStage),
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
    expect(state.finalResponseVetoReason).toBeUndefined();
    expect(response.headers.get(name)).toBe(value);
    expect(await response.text()).toBe("shared-stage");
  });

  it("keeps staged App rendering reusable beneath request-dependent middleware Vary", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("local-page"));
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("shared-stage")),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      middlewareModule: {
        default() {
          return new Response(null, {
            headers: { "x-middleware-next": "1", Vary: "Cookie" },
          });
        },
      },
    });

    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "admit",
    };
    const response = await runWithExecutionContext(cacheabilityContext(state), () =>
      handler(new Request("https://example.test/docs/about"), null, false, dispatchResponseStage),
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
    expect(dispatchResponseStage.mock.calls[0]?.[1].cacheability.policyHeaders).toBeNull();
    expect(state.forcedDynamicReason).toBeUndefined();
    expect(response.headers.get("Vary")).toContain("Cookie");
    expect(await response.text()).toBe("shared-stage");
  });

  it("bypasses shared App rendering when middleware changes downstream request headers", async () => {
    // Ported from Next.js:
    // test/e2e/middleware-request-header-overrides/test/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-request-header-overrides/test/index.test.ts
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async (request) =>
      Response.json({ visitor: request.headers.get("x-visitor") }),
    );
    const handler = createHandler({
      configHeaders: [],
      middlewareModule: {
        default(request: NextRequest) {
          const headers = new Headers(request.headers);
          headers.set("x-visitor", request.headers.get("x-original-visitor") ?? "anonymous");
          return new Response(null, {
            headers: {
              "x-middleware-next": "1",
              "x-middleware-override-headers": [...headers.keys()].join(","),
              ...Object.fromEntries(
                [...headers].map(([name, value]) => [`x-middleware-request-${name}`, value]),
              ),
            },
          });
        },
      },
    });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        headers: { "x-original-visitor": "visitor-a" },
      }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
    await expect(response.json()).resolves.toEqual({ visitor: "visitor-a" });
  });

  it("keeps the client's flight headers in a response stage after a middleware header override", async () => {
    // Next.js applies flight headers after middleware, as they are not
    // overridable (packages/next/src/server/web/adapter.ts: "Flight headers
    // are not overridable / removable so they are applied at the end").
    // Without them a sibling navigation renders its mounted layouts again.
    const dispatchMatchedPage = vi.fn(async (_options: { request: Request }) => {
      // Userland still sees the override without the flight headers.
      expect((await requestHeaders()).get("x-from-proxy")).toBe("1");
      expect((await requestHeaders()).get("rsc")).toBeNull();
      return new Response("page");
    });
    const responseHandler = createHandler({ dispatchMatchedPage });
    let middlewareSawRsc: string | null = "unset";
    const requestHandler = createHandler({
      configHeaders: [],
      middlewareModule: {
        default(request: NextRequest) {
          middlewareSawRsc = request.headers.get("rsc");
          const headers = new Headers(request.headers);
          headers.set("x-from-proxy", "1");
          return NextResponse.next({ request: { headers } });
        },
      },
    });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>((stageRequest, props) =>
      responseHandler.handleResponseStage(stageRequest, null, props),
    );
    const headers = createRscRequestHeaders({});
    headers.set("Next-Router-State-Tree", FLIGHT_REFETCH_TREE);
    const url = await createRscRequestUrl("/docs/about", headers);

    const response = await requestHandler(
      new Request(new URL(url, "https://example.test"), { headers }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(await response.text()).toBe("page");
    expect(middlewareSawRsc).toBeNull();
    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchMatchedPage).toHaveBeenCalledOnce();
    const pageRequest = dispatchMatchedPage.mock.calls[0]![0].request;
    expect(pageRequest.headers.get("x-from-proxy")).toBe("1");
    expect(pageRequest.headers.get("next-router-state-tree")).toBe(FLIGHT_REFETCH_TREE);
    expect(pageRequest.headers.get("rsc")).toBe("1");
  });

  it("dispatches middleware cookie overlays with cache bypass and preserves raw headers", async () => {
    const dispatchMatchedPage = vi.fn(async () => {
      expect((await requestCookies()).get("session")?.value).toBe("middleware-value");
      expect((await requestHeaders()).get("cookie")).toBe("session=original");
      return new Response("cookie-render");
    });
    const responseHandler = createHandler({ dispatchMatchedPage });
    const renderResponseStageLocally = vi.fn((stageRequest, props) =>
      responseHandler.handleResponseStage(stageRequest, null, props),
    );
    const requestHandler = createHandler({
      configHeaders: [],
      middlewareModule: {
        default() {
          return new Response(null, {
            headers: {
              "x-middleware-next": "1",
              "x-middleware-set-cookie": "session=middleware-value; Path=/",
            },
          });
        },
      },
      renderResponseStageLocally,
    });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>((stageRequest, props) =>
      responseHandler.handleResponseStage(stageRequest, null, props),
    );

    const response = await requestHandler(
      new Request("https://example.test/docs/about", {
        headers: { Cookie: "session=original" },
      }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
    expect(renderResponseStageLocally).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).toHaveBeenCalledOnce();
    expect(await response.text()).toBe("cookie-render");
    expect(response.headers.get("x-middleware-set-cookie")).toBeNull();
  });

  it("carries a middleware CSP nonce into a bypassed response-stage render", async () => {
    const dispatchMatchedPage = vi.fn(async (options) => {
      expect(options.scriptNonce).toBe("stage-nonce");
      return new Response("nonce-render");
    });
    const responseHandler = createHandler({ dispatchMatchedPage });
    const renderResponseStageLocally = vi.fn((stageRequest, props) =>
      responseHandler.handleResponseStage(stageRequest, null, props),
    );
    const requestHandler = createHandler({
      configHeaders: [],
      middlewareModule: {
        default() {
          return new Response(null, {
            headers: {
              "content-security-policy": "script-src 'nonce-stage-nonce'",
              "x-middleware-next": "1",
            },
          });
        },
      },
      renderResponseStageLocally,
    });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>((stageRequest, props) =>
      responseHandler.handleResponseStage(stageRequest, null, props),
    );

    const response = await requestHandler(
      new Request("https://example.test/docs/about"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
    expect(renderResponseStageLocally).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).toHaveBeenCalledOnce();
    expect(await response.text()).toBe("nonce-render");
  });

  it("routes hybrid Pages by the raw request pathname until a rewrite replaces it", async () => {
    // The Pages locale and static segments come from the request pathname, and
    // dynamic captures decode once. `/%66r/...` is canonicalized to the `fr`
    // locale before middleware, so middleware and the Pages router agree.
    const pathnames: Array<string | undefined> = [];
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      Promise.resolve(new Response("page")),
    );
    const handler = createHandler({
      configRewrites: {
        afterFiles: [],
        beforeFiles: [{ source: "/legacy", destination: "/blog/a%2561" }],
        fallback: [],
      },
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async (options) => {
        pathnames.push(options.pathname);
        return options.dispatchPagesResponseStage?.(options.request, "page") ?? null;
      },
    });

    for (const pathname of ["/docs/%66r/a%2561?q=1", "/docs/legacy?q=1"]) {
      await handler(
        new Request(new URL(pathname, "https://example.test")),
        null,
        false,
        dispatchResponseStage,
      );
    }

    expect(pathnames).toEqual(["/fr/a%2561?q=1", "/blog/a%2561?q=1"]);
    expect(dispatchResponseStage.mock.calls.map(([, props]) => props)).toMatchObject([
      { kind: "hybrid-pages", resolvedUrl: "/fr/a%2561?q=1" },
      { kind: "hybrid-pages", resolvedUrl: "/blog/a%2561?q=1" },
    ]);
  });

  it("serializes hybrid Pages rewrite destinations in every rewrite phase", async () => {
    // Next.js parses every rewrite destination as a URL, so a literal `é` reaches
    // the Pages router as `%C3%A9` whichever phase rewrote to it.
    const pathnames: Array<string | undefined> = [];
    const handler = createHandler({
      configRewrites: {
        afterFiles: [{ source: "/after", destination: "/café" }],
        beforeFiles: [{ source: "/before", destination: "/café" }],
        fallback: [{ source: "/fallback", destination: "/café" }],
      },
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async (options) => {
        pathnames.push(options.pathname);
        return options.pathname?.startsWith("/caf") ? new Response("page") : null;
      },
    });

    for (const pathname of ["/before", "/after", "/fallback"]) {
      const response = await handler(
        new Request(new URL(`/docs${pathname}`, "https://example.test")),
        null,
      );
      expect(await response.text(), pathname).toBe("page");
    }

    expect(pathnames.filter((pathname) => pathname?.startsWith("/caf"))).toEqual([
      "/caf%C3%A9",
      "/caf%C3%A9",
      "/caf%C3%A9",
    ]);
  });

  it("keeps a substituted dot-segment capture verbatim in every rewrite phase", async () => {
    // Next.js only URL-parses the destination template, so a captured `..`
    // must not resolve into a Pages route the middleware matcher never saw.
    const pathnames: Array<string | undefined> = [];
    const capture = (source: string) => ({
      source,
      has: [{ type: "query" as const, key: "n", value: "(?<n>.*)" }],
      destination: "/blog/:n",
    });
    const handler = createHandler({
      configRewrites: {
        afterFiles: [capture("/after")],
        beforeFiles: [capture("/before")],
        fallback: [capture("/fallback")],
      },
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async (options) => {
        pathnames.push(options.pathname);
        return null;
      },
    });

    for (const pathname of ["/before", "/after", "/fallback"]) {
      await handler(
        new Request(new URL(`/docs${pathname}?n=..%2Fabout`, "https://example.test")),
        null,
      );
    }

    expect(pathnames.filter((pathname) => pathname?.startsWith("/about"))).toEqual([]);
    expect(
      pathnames.filter((pathname) => pathname?.startsWith("/blog/../about")).length,
    ).toBeGreaterThanOrEqual(3);
  });

  it("does not report URL-parser encoding as a hybrid Pages data rewrite", async () => {
    const handler = createHandler({
      configHeaders: [],
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async () => new Response("pages-data"),
    });

    for (const page of ["blog/caf%C3%A9", "blog/a%20b"]) {
      const response = await handler(
        new Request(`https://example.test/docs/_next/data/build-id/${page}.json`),
        null,
      );
      expect(await response.text(), page).toBe("pages-data");
      expect(response.headers.get("x-nextjs-rewrite"), page).toBeNull();
    }
  });

  it("restores hybrid Pages pre-handler headers inside the response stage", async () => {
    // Next.js exposes middleware response headers through `res.getHeader()` in
    // getServerSideProps. Keep the same response snapshot across the App to
    // Pages stage boundary.
    // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-custom-matchers/app/pages/index.js
    const renderPagesFallback = vi.fn(async (options) => {
      expect(options.initialResponseHeaders?.get("x-config-variant")).toBe("preview");
      expect(options.initialResponseHeaders?.get("x-from-middleware")).toBe("present");
      return new Response("pages");
    });
    const handler = createHandler({
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback,
    });

    const response = await handler.handleResponseStage(
      new Request("https://example.test/docs/pages"),
      null,
      {
        allowRscDocumentFallback: false,
        appRouteMatch: null,
        buildId: "build-id",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/pages" },
        canonicalPathname: "/pages",
        cleanPathname: "/pages",
        draftModeCookie: null,
        isDataRequest: false,
        isRscRequest: false,
        kind: "hybrid-pages",
        matchKind: "static",
        middlewareCookieOverlay: null,
        middlewareResponseHeaders: null,
        preHandlerHeaders: [
          ["x-config-variant", "preview"],
          ["x-from-middleware", "present"],
        ],
        protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestOrigin: "https://example.test",
        requestUrl: "https://example.test/docs/pages",
        resolvedUrl: "/pages",
        resourceKind: "page",
        scriptNonce: null,
        sharedAcrossHosts: false,
      },
      { cache: "shared" },
    );

    expect(response.status).toBe(200);
    expect(renderPagesFallback).toHaveBeenCalledOnce();
  });

  it("rejects stale and rematched App response-stage envelopes", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({ dispatchMatchedPage });
    const request = new Request("https://example.test/docs/about");
    const props: AppWorkerResponseStageProps = {
      kind: "app-page" as const,
      buildId: "stale-build",
      cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/about" },
      bypassInterceptionContextCache: false,
      cachePathname: "/about",
      canUseCanonicalLoadingShell: false,
      canonicalPathname: "/about",
      cleanPathname: "/about",
      draftModeCookie: null,
      interceptionContext: null,
      interceptionId: null,
      isRscRequest: false,
      matchKind: "resolved" as const,
      middlewareCookieOverlay: null,
      mountedSlotsHeader: null,
      params: {},
      protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
      requestOrigin: "https://example.test",
      renderMode: "navigation" as const,
      resolvedUrl: "/about",
      routePattern: "/about",
      routePathname: "/about",
      scriptNonce: null,
    };

    const staleResponse = await handler.handleResponseStage(request, null, props);
    expect(staleResponse.status).toBe(409);

    const invalidRouteResponse = await handler.handleResponseStage(request, null, {
      ...props,
      buildId: "build-id",
      routePattern: "/other",
    });
    expect(invalidRouteResponse.status).toBe(400);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("keeps trusted response-stage classification when middleware overrides live headers", async () => {
    const dispatchMatchedPage = vi.fn(async (options) => {
      expect(options.isRscRequest).toBe(true);
      expect(options.request.headers.get(RSC_HEADER)).toBe("0");
      return new Response("classified");
    });
    const handler = createHandler({ dispatchMatchedPage });
    const response = await handler.handleResponseStage(
      new Request("https://example.test/docs/about", { headers: { [RSC_HEADER]: "0" } }),
      null,
      {
        kind: "app-page",
        buildId: "build-id",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/about" },
        bypassInterceptionContextCache: false,
        cachePathname: "/about",
        canUseCanonicalLoadingShell: false,
        canonicalPathname: "/about",
        cleanPathname: "/about",
        draftModeCookie: null,
        interceptionContext: null,
        interceptionId: null,
        isRscRequest: true,
        matchKind: "resolved",
        middlewareCookieOverlay: null,
        mountedSlotsHeader: null,
        params: {},
        protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestOrigin: "https://example.test",
        renderMode: "navigation",
        resolvedUrl: "/about",
        routePattern: "/about",
        routePathname: "/about",
        scriptNonce: null,
      },
      { cache: "shared" },
    );

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledOnce();
  });

  it("renders staged App not-found responses without rerunning middleware", async () => {
    const middleware = vi.fn(
      () =>
        new Response(null, {
          headers: {
            "x-middleware-next": "1",
            "x-response-header": "visitor-specific",
          },
        }),
    );
    const renderNotFound = vi.fn(async () => new Response("styled-not-found", { status: 404 }));
    const setNavigationContext = vi.fn();
    const handler = createHandler({
      configHeaders: [],
      middlewareModule: { default: middleware },
      renderNotFound,
      setNavigationContext,
    });
    const dispatchResponseStage = vi.fn(
      (stageRequest: Request, props: AppWorkerResponseStageProps) =>
        handler.handleResponseStage(stageRequest, null, props),
    );

    const response = await handler(
      new Request("https://example.test/docs/missing?from=rewrite"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      kind: "app-not-found",
      canonicalPathname: "/missing",
      cleanPathname: "/missing",
    });
    expect(middleware).toHaveBeenCalledOnce();
    expect(renderNotFound).toHaveBeenCalledOnce();
    expect(setNavigationContext).toHaveBeenLastCalledWith({
      pathname: "/missing",
      searchParams: new URLSearchParams("from=rewrite"),
      params: {},
    });
    expect(response.status).toBe(404);
    expect(response.headers.get("x-response-header")).toBe("visitor-specific");
    expect(await response.text()).toBe("styled-not-found");
  });

  it("renders metadata reached by a rewrite in the response stage", async () => {
    const metadataHandler = vi.fn(
      async () =>
        new Response("User-agent: *\nDisallow: /private", {
          headers: { "content-type": "text/plain" },
        }),
    );
    const responseHandler = createHandler({ handleMetadataRouteRequest: metadataHandler });
    const requestLocalMetadataHandler = vi.fn(async () => new Response("wrong-local-handler"));
    const requestHandler = createHandler({
      configRewrites: {
        beforeFiles: [],
        afterFiles: [{ source: "/robots-alias", destination: "/robots.txt" }],
        fallback: [],
      },
      handleMetadataRouteRequest: requestLocalMetadataHandler,
      isMetadataRoute: (pathname) => pathname === "/robots.txt",
    });
    const dispatchResponseStage = vi.fn(
      (stageRequest: Request, props: AppWorkerResponseStageProps) =>
        responseHandler.handleResponseStage(stageRequest, null, props),
    );

    const response = await requestHandler(
      new Request("https://example.test/docs/robots-alias"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      kind: "app-metadata",
      canonicalPathname: "/robots-alias",
      cleanPathname: "/robots.txt",
      routePathname: "/robots.txt",
    });
    expect(metadataHandler).toHaveBeenCalledWith("/robots.txt", "/robots.txt");
    expect(requestLocalMetadataHandler).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(await response.text()).toContain("Disallow: /private");
  });

  it("preserves encoded metadata route identity in the response stage", async () => {
    const metadataHandler = vi.fn(async () => new Response("metadata"));
    const responseHandler = createHandler({ handleMetadataRouteRequest: metadataHandler });
    const requestHandler = createHandler({ isMetadataRoute: () => true });
    const dispatchResponseStage = vi.fn(
      (stageRequest: Request, props: AppWorkerResponseStageProps) =>
        responseHandler.handleResponseStage(stageRequest, null, props),
    );

    const response = await requestHandler(
      new Request("https://example.test/docs/posts/public%2520post/opengraph-image"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      kind: "app-metadata",
      cleanPathname: "/posts/public%20post/opengraph-image",
      routePathname: "/posts/public%2520post/opengraph-image",
    });
    expect(metadataHandler).toHaveBeenCalledWith(
      "/posts/public%20post/opengraph-image",
      "/posts/public%2520post/opengraph-image",
    );
    expect(response.status).toBe(200);
  });

  it("continues to an App page when staged metadata overclassification has no match", async () => {
    const pageRoute = createPageRoute({
      pattern: "/icon/:id",
      routeSegments: ["icon", "[id]"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("icon-page"));
    const responseHandler = createHandler({
      dispatchMatchedPage,
      handleMetadataRouteRequest: async () => null,
      matchRoute: (pathname) =>
        pathname === "/icon/foo" ? { params: { id: "foo" }, route: pageRoute } : null,
      matchRequestRoute: (pathname) =>
        pathname === "/icon/foo" ? { params: { id: "foo" }, route: pageRoute } : null,
    });
    const requestHandler = createHandler({
      isMetadataRoute: (pathname) => pathname.startsWith("/icon/"),
      matchRoute: (pathname) =>
        pathname === "/icon/foo" ? { params: { id: "foo" }, route: pageRoute } : null,
      matchRequestRoute: (pathname) =>
        pathname === "/icon/foo" ? { params: { id: "foo" }, route: pageRoute } : null,
    });
    const dispatchResponseStage = vi.fn(
      (stageRequest: Request, props: AppWorkerResponseStageProps) =>
        responseHandler.handleResponseStage(stageRequest, null, props),
    );

    const response = await requestHandler(
      new Request("https://example.test/docs/icon/foo"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage.mock.calls.map((call) => call[1].kind)).toEqual([
      "app-metadata",
      "app-page",
    ]);
    expect(dispatchMatchedPage).toHaveBeenCalledOnce();
    expect(await response.text()).toBe("icon-page");
  });

  // Next.js rejects an internal `basePath: false` rewrite when it loads the
  // config. At runtime, its destination is outside the basePath, so like
  // Next.js' resolve-routes it resolves no route or file.
  it("does not resolve basePath: false rewrites to internal destinations", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/outside", destination: "/about", basePath: false }],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
    });

    const response = await handler(new Request("https://example.test/outside"), null);

    expect(response.status).toBe(404);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("does not let identity basePath: false rewrites claim App routes", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/about", destination: "/about", basePath: false }],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
    });

    const response = await handler(new Request("https://example.test/about"), null);

    expect(response.status).toBe(404);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it.each([
    {
      condition: { type: "cookie" as const, key: "tenant" },
      expectedReason: "next.config rewrite depends on request headers, cookies, or hostnames",
      expectedStatus: 200,
      requestUrl: "https://example.test/docs/account",
      requestHeaders: { Cookie: "tenant=alice" },
    },
    {
      condition: { type: "cookie" as const, key: "tenant" },
      expectedReason: "next.config rewrite depends on request headers, cookies, or hostnames",
      expectedStatus: 404,
      requestUrl: "https://example.test/docs/account",
      requestHeaders: undefined,
    },
    {
      condition: { type: "host" as const, key: "host", value: "example\\.test" },
      expectedReason: "next.config rewrite depends on request headers, cookies, or hostnames",
      expectedStatus: 200,
      requestUrl: "https://example.test/docs/account",
      requestHeaders: undefined,
    },
    {
      condition: { type: "query" as const, key: "tenant" },
      expectedReason: undefined,
      expectedStatus: 200,
      requestUrl: "https://example.test/docs/account?tenant=alice",
      requestHeaders: undefined,
    },
  ])(
    "keeps $condition.type-conditioned rewrite cacheability aligned with the public key",
    async ({ condition, expectedReason, expectedStatus, requestHeaders, requestUrl }) => {
      // Cookie-conditioned rewrites are exercised by Next.js here:
      // test/e2e/custom-routes/custom-routes.test.ts
      // https://github.com/vercel/next.js/blob/canary/test/e2e/custom-routes/custom-routes.test.ts
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [
            {
              source: "/account",
              destination: "/about",
              has: [condition],
            },
          ],
          afterFiles: [],
          fallback: [],
        },
      });
      const state: RouteCacheabilityState = {
        captureDeadlineAt: Date.now() + 1_000,
        mode: "admit",
      };
      const context = {
        [CACHEABILITY_REQUEST_STATE]: state,
        waitUntil() {},
      };

      const response = await runWithExecutionContext(context, () =>
        handler(new Request(requestUrl, { headers: requestHeaders }), null),
      );

      expect(response.status).toBe(expectedStatus);
      if (expectedStatus === 200) expect(await response.text()).toBe("page");
      expect(state.forcedDynamicReason).toBe(expectedReason);
    },
  );

  it.each(["afterFiles", "fallback"] as const)(
    "does not let out-of-basePath %s rewrites reach Pages routes",
    async (phase) => {
      const renderPagesFallback = vi.fn(async () => new Response("pages", { status: 200 }));
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [],
          afterFiles:
            phase === "afterFiles"
              ? [{ source: "/outside", destination: "/pages", basePath: false }]
              : [],
          fallback:
            phase === "fallback"
              ? [{ source: "/outside", destination: "/pages", basePath: false }]
              : [],
        },
        matchRoute: () => null,
        renderPagesFallback,
      });

      const response = await handler(new Request("https://example.test/outside"), null);

      expect(response.status).toBe(404);
      expect(renderPagesFallback).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      condition: { type: "cookie" as const, key: "tenant" },
      expectedReason: "next.config headers depend on request headers, cookies, or hostnames",
      expectedHeader: "alice",
      requestUrl: "https://example.test/docs/about",
      requestHeaders: { Cookie: "tenant=alice" },
    },
    {
      condition: { type: "cookie" as const, key: "tenant" },
      expectedReason: "next.config headers depend on request headers, cookies, or hostnames",
      expectedHeader: null,
      requestUrl: "https://example.test/docs/about",
      requestHeaders: undefined,
    },
    {
      condition: { type: "host" as const, key: "host", value: "example\\.test" },
      expectedReason: "next.config headers depend on request headers, cookies, or hostnames",
      expectedHeader: "alice",
      requestUrl: "https://example.test/docs/about",
      requestHeaders: undefined,
    },
    {
      condition: { type: "query" as const, key: "tenant" },
      expectedReason: undefined,
      expectedHeader: "alice",
      requestUrl: "https://example.test/docs/about?tenant=alice",
      requestHeaders: undefined,
    },
  ])(
    "keeps $condition.type-conditioned config header cacheability aligned with the public key",
    async ({ condition, expectedHeader, expectedReason, requestHeaders, requestUrl }) => {
      const handler = createHandler({
        configHeaders: [
          {
            source: "/about",
            has: [condition],
            headers: [{ key: "X-Tenant", value: "alice" }],
          },
        ],
      });
      const state: RouteCacheabilityState = {
        captureDeadlineAt: Date.now() + 1_000,
        mode: "admit",
      };
      const context = {
        [CACHEABILITY_REQUEST_STATE]: state,
        waitUntil() {},
      };

      const response = await runWithExecutionContext(context, () =>
        handler(new Request(requestUrl, { headers: requestHeaders }), null),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("X-Tenant")).toBe(expectedHeader);
      expect(state.forcedDynamicReason).toBe(expectedReason);
    },
  );

  it("keeps a condition-miss redirect pathname private", async () => {
    const handler = createHandler({
      configRedirects: [
        {
          source: "/about",
          destination: "/account",
          permanent: false,
          has: [{ type: "cookie", key: "tenant" }],
        },
      ],
    });
    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "admit",
    };
    const context = {
      [CACHEABILITY_REQUEST_STATE]: state,
      waitUntil() {},
    };

    const response = await runWithExecutionContext(context, () =>
      handler(new Request("https://example.test/docs/about"), null),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("page");
    expect(state.forcedDynamicReason).toBe(
      "next.config redirect depends on request headers, cookies, or hostnames",
    );
  });

  it("passes source config headers into Server Action execution", async () => {
    let sourceConfigHeader: string | null | undefined;
    const handleServerActionRequest: NonNullable<
      HandlerOptions["handleServerActionRequest"]
    > = async (options) => {
      sourceConfigHeader = options.sourceConfigHeaders?.get("x-test-header");
      return new Response("action");
    };
    const handler = createHandler({ handleServerActionRequest });

    await handler(
      new Request("https://example.test/docs/about", {
        method: "POST",
        headers: { "next-action": "action-id", "content-type": "text/plain" },
      }),
      null,
    );

    expect(sourceConfigHeader).toBe("applied");
  });

  // Next.js stages next.config headers before middleware, whose own Set-Cookie
  // replaces a config one.
  it.each([
    { middlewareCookie: false, cookies: ["config-cookie=1; Path=/"] },
    { middlewareCookie: true, cookies: [] },
  ])(
    "drops a config Set-Cookie from Server Action source headers when middleware sets cookies: $middlewareCookie",
    async ({ middlewareCookie, cookies }) => {
      let sourceConfigCookies: string[] | undefined;
      const handler = createHandler({
        configHeaders: [
          { source: "/about", headers: [{ key: "Set-Cookie", value: "config-cookie=1; Path=/" }] },
        ],
        handleServerActionRequest: async (options) => {
          sourceConfigCookies = options.sourceConfigHeaders?.getSetCookie();
          return new Response("action");
        },
        middlewareModule: {
          async default() {
            const headers = new Headers({ "x-middleware-next": "1" });
            if (middlewareCookie) headers.append("Set-Cookie", "middleware-cookie=1; Path=/");
            return new Response(null, { headers });
          },
        },
      });

      await handler(
        new Request("https://example.test/docs/about", {
          method: "POST",
          headers: { "next-action": "action-id", "content-type": "text/plain" },
        }),
        null,
      );

      expect(sourceConfigCookies).toEqual(cookies);
    },
  );

  // Next.js proxies a next.config external rewrite without the headers it
  // staged, and sets the upstream's headers over a middleware rewrite's,
  // keeping middleware's cookies ahead of the upstream's.
  it.each([
    { rewrite: "beforeFiles", configHeader: null, middlewareHeader: null },
    { rewrite: "afterFiles", configHeader: null, middlewareHeader: null },
    { rewrite: "fallback", configHeader: null, middlewareHeader: null },
    { rewrite: "middleware", configHeader: "1", middlewareHeader: "1" },
  ])(
    "applies staged headers to a $rewrite external rewrite like Next.js",
    async ({ rewrite, ...expected }) => {
      const upstream = createServer((_req, res) => {
        res.setHeader("Set-Cookie", ["upstream-cookie=1"]);
        res.setHeader("Cache-Control", "public, max-age=60");
        res.end("upstream");
      });
      await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
      const destination = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/proxy`;
      const configRewrite = [{ source: "/outside", destination }];

      try {
        const handler = createHandler({
          configHeaders: [
            {
              source: "/outside",
              headers: [
                { key: "Set-Cookie", value: "config-cookie=1" },
                { key: "x-config-header", value: "1" },
              ],
            },
          ],
          configRewrites: {
            beforeFiles: rewrite === "beforeFiles" ? configRewrite : [],
            afterFiles: rewrite === "afterFiles" ? configRewrite : [],
            fallback: rewrite === "fallback" ? configRewrite : [],
          },
          middlewareModule: {
            default() {
              const headers = new Headers({
                "cache-control": "private, max-age=7",
                "x-mw-response-header": "1",
              });
              headers.append("set-cookie", "middleware-cookie=1");
              if (rewrite === "middleware") headers.set("x-middleware-rewrite", destination);
              else headers.set("x-middleware-next", "1");
              return new Response(null, { headers });
            },
          },
          matchRoute: () => null,
        });

        const response = await handler(new Request("https://example.test/docs/outside"), null);

        expect(await response.text()).toBe("upstream");
        expect({
          cacheControl: response.headers.get("cache-control"),
          cookies: response.headers.getSetCookie(),
          configHeader: response.headers.get("x-config-header"),
          middlewareHeader: response.headers.get("x-mw-response-header"),
        }).toEqual({
          cacheControl: "public, max-age=60",
          cookies: ["middleware-cookie=1", "upstream-cookie=1"],
          ...expected,
        });
      } finally {
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
      }
    },
  );

  it.each(["afterFiles", "fallback"] as const)(
    "does not let out-of-basePath POST requests through %s rewrites reach App route handlers",
    async (phase) => {
      const route = createPageRoute({
        __loadPage: undefined,
        __loadRouteHandler() {},
        page: null,
        pattern: "/api",
        routeHandler: { GET: () => new Response("route") },
        routeSegments: ["api"],
      });
      const dispatchMatchedRouteHandler = vi.fn(async () => new Response("route", { status: 200 }));
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [],
          afterFiles:
            phase === "afterFiles"
              ? [{ source: "/outside", destination: "/api", basePath: false }]
              : [],
          fallback:
            phase === "fallback"
              ? [{ source: "/outside", destination: "/api", basePath: false }]
              : [],
        },
        dispatchMatchedRouteHandler,
        matchRoute: (pathname) => (pathname === "/api" ? { params: {}, route } : null),
      });

      const response = await handler(
        new Request("https://example.test/outside", { method: "POST" }),
        null,
      );

      expect(response.status).toBe(404);
      expect(dispatchMatchedRouteHandler).not.toHaveBeenCalled();
    },
  );

  describe("encoded request answered by a static page", () => {
    // Next.js 16.2.7 serves `/caf%c3%a9` beside `/[slug]` from the prerendered
    // `/café`, but draft mode and server actions skip that cache and render
    // the raw-matched `/[slug]`.
    const staticRoute = createPageRoute();
    const dynamicRoute = createPageRoute({
      isDynamic: true,
      params: ["slug"],
      pattern: "/:slug",
      rootParamNames: ["slug"],
    });
    const encodedRouteOptions = (overrides: Partial<TestHandlerOptions> = {}) => ({
      matchRoute: (pathname: string) =>
        pathname === "/café" ? { params: {}, route: staticRoute } : null,
      matchRequestRoute: (pathname: string) =>
        pathname === "/caf%c3%a9" ? { params: {}, route: staticRoute } : null,
      matchRawRequestRoute: (pathname: string) =>
        pathname === "/caf%c3%a9" ? { params: { slug: "caf%c3%a9" }, route: dynamicRoute } : null,
      ...overrides,
    });

    it("renders the static page", async () => {
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const handler = createHandler(encodedRouteOptions({ dispatchMatchedPage }));

      await handler(new Request("https://example.test/docs/caf%c3%a9"), null);

      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({ route: staticRoute }),
      );
    });

    it("renders the raw-matched page in draft mode", async () => {
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const handler = createHandler(encodedRouteOptions({ dispatchMatchedPage }));

      await handler(
        new Request("https://example.test/docs/caf%c3%a9", {
          headers: { Cookie: "__prerender_bypass=test-draft-secret" },
        }),
        null,
      );

      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({ params: { slug: "caf%c3%a9" }, route: dynamicRoute }),
      );
    });

    it("transports the raw match through the split response stage in draft mode", async () => {
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
        Promise.resolve(new Response("stage")),
      );
      const handler = createHandler(encodedRouteOptions({ dispatchMatchedPage }));
      const request = new Request("https://example.test/docs/caf%c3%a9", {
        headers: { Cookie: "__prerender_bypass=test-draft-secret" },
      });

      await handler(request, null, false, dispatchResponseStage);
      const [stageRequest, props] = dispatchResponseStage.mock.calls[0]!;
      expect(props).toMatchObject({ matchKind: "raw-request", routePattern: "/:slug" });

      const response = await handler.handleResponseStage(stageRequest, null, props);
      expect(response.status).toBe(200);
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({ params: { slug: "caf%c3%a9" }, route: dynamicRoute }),
      );
    });

    it("runs a server action against the raw-matched page", async () => {
      let observedRootParams: unknown = null;
      const handleServerActionRequest = vi.fn(async () => {
        const { getCurrentRootParams } =
          await import("../packages/vinext/src/shims/root-params.js");
        observedRootParams = getCurrentRootParams();
        return new Response("action");
      });
      const handler = createHandler(encodedRouteOptions({ handleServerActionRequest }));

      await handler(
        new Request("https://example.test/docs/caf%c3%a9", {
          method: "POST",
          headers: { "next-action": "action-id", "content-type": "text/plain" },
        }),
        null,
      );

      expect(handleServerActionRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          routeMatch: { params: { slug: "caf%c3%a9" }, route: dynamicRoute },
        }),
      );
      expect(observedRootParams).toEqual({ slug: "caf%c3%a9" });
    });
  });

  it.each(["afterFiles", "fallback"] as const)(
    "does not let out-of-basePath Server Actions through %s rewrites",
    async (phase) => {
      const handleServerActionRequest = vi.fn(async () => new Response("action"));
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [],
          afterFiles:
            phase === "afterFiles"
              ? [{ source: "/outside", destination: "/about", basePath: false }]
              : [],
          fallback:
            phase === "fallback"
              ? [{ source: "/outside", destination: "/about", basePath: false }]
              : [],
        },
        handleServerActionRequest,
      });

      const response = await handler(
        new Request("https://example.test/outside", {
          method: "POST",
          headers: { "next-action": "action-id", "content-type": "text/plain" },
        }),
        null,
      );

      expect(response.status).toBe(404);
      expect(handleServerActionRequest).not.toHaveBeenCalled();
    },
  );

  it.each(["afterFiles", "fallback"] as const)(
    "does not let out-of-basePath progressive Server Actions through %s rewrites",
    async (phase) => {
      const handleProgressiveActionRequest = vi.fn(async () => new Response("progressive-action"));
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [],
          afterFiles:
            phase === "afterFiles"
              ? [{ source: "/outside", destination: "/about", basePath: false }]
              : [],
          fallback:
            phase === "fallback"
              ? [{ source: "/outside", destination: "/about", basePath: false }]
              : [],
        },
        handleProgressiveActionRequest,
      });

      const response = await handler(
        new Request("https://example.test/outside", {
          method: "POST",
          headers: { "content-type": "multipart/form-data; boundary=vinext" },
        }),
        null,
      );

      expect(response.status).toBe(404);
      expect(handleProgressiveActionRequest).not.toHaveBeenCalled();
    },
  );

  it.each(["afterFiles", "fallback"] as const)(
    "checks public files after a %s rewrite",
    async (phase) => {
      const handleProgressiveActionRequest = vi.fn(async () => new Response("progressive-action"));
      const rewrite = { source: "/alias", destination: "/logo.svg" };
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [],
          afterFiles: phase === "afterFiles" ? [rewrite] : [],
          fallback: phase === "fallback" ? [rewrite] : [],
        },
        handleProgressiveActionRequest,
        publicFiles: new Set(["/logo.svg"]),
      });

      const getResponse = await handler(new Request("https://example.test/docs/alias"), null);
      const postResponse = await handler(
        new Request("https://example.test/docs/alias", {
          method: "POST",
          headers: { "content-type": "multipart/form-data; boundary=vinext" },
        }),
        null,
      );

      expect(readStaticFileSignal(getResponse)).toBe("/logo.svg");
      expect(postResponse.status).toBe(405);
      expect(postResponse.headers.get("allow")).toBe("GET, HEAD");
      expect(handleProgressiveActionRequest).not.toHaveBeenCalled();
    },
  );

  it("lets a Pages route claim a progressive POST before fallback rewrites", async () => {
    const handleProgressiveActionRequest = vi.fn(async () => new Response("progressive-action"));
    const renderPagesFallback = vi.fn<NonNullable<HandlerOptions["renderPagesFallback"]>>(
      async (options) =>
        (options.pathname ?? options.url.pathname) === "/api/upload"
          ? new Response("pages-api")
          : null,
    );
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [],
        afterFiles: [{ source: "/alias", destination: "/api/upload" }],
        fallback: [{ source: "/api/upload", destination: "/about" }],
      },
      handleProgressiveActionRequest,
      renderPagesFallback,
    });

    const response = await handler(
      new Request("https://example.test/docs/alias", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=vinext" },
      }),
      null,
    );

    expect(await response.text()).toBe("pages-api");
    expect(handleProgressiveActionRequest).not.toHaveBeenCalled();
  });

  it.each(["afterFiles", "fallback"] as const)(
    "does not validate out-of-basePath RSC requests that %s rewrites keep outside basePath",
    async (phase) => {
      const headers = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [],
          afterFiles:
            phase === "afterFiles"
              ? [{ source: "/outside", destination: "/about", basePath: false }]
              : [],
          fallback:
            phase === "fallback"
              ? [{ source: "/outside", destination: "/about", basePath: false }]
              : [],
        },
      });

      const response = await handler(
        new Request("https://example.test/outside?tab=latest", { headers }),
        null,
      );

      expect(response.status).toBe(404);
      expect(response.headers.get("location")).toBeNull();
    },
  );

  it("validates out-of-basePath RSC requests middleware rewrites into basePath", async () => {
    const headers = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
    const expectedHash = await computeRscCacheBustingSearchParam(headers);
    const handler = createHandler({
      configHeaders: [],
      middlewareModule: {
        default: (request: Request) =>
          new Response(null, {
            headers: { "x-middleware-rewrite": new URL("/docs/about", request.url).toString() },
          }),
      },
    });

    const response = await handler(
      new Request("https://example.test/outside?tab=latest", { headers }),
      null,
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`/outside?tab=latest&_rsc=${expectedHash}`);
  });

  it("does not expose App routes directly outside basePath", async () => {
    const renderNotFound = vi.fn(async () => new Response("rendered not found", { status: 404 }));
    const handler = createHandler({ configHeaders: [], renderNotFound });

    const response = await handler(new Request("https://example.test/about"), null);

    expect(response.status).toBe(404);
    expect(renderNotFound).not.toHaveBeenCalled();
  });

  it("does not redirect invalid RSC requests that remain outside basePath", async () => {
    const headers = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
    const handler = createHandler({ configHeaders: [] });

    const response = await handler(
      new Request("https://example.test/about?tab=latest", { headers }),
      null,
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("location")).toBeNull();
  });

  it("preserves middleware response headers on unclaimed out-of-basePath 404s", async () => {
    const middleware = vi.fn(
      () =>
        new Response(null, {
          headers: {
            "x-middleware-next": "1",
            "x-response-header": "preserved",
          },
        }),
    );
    const handler = createHandler({
      configHeaders: [],
      middlewareModule: { default: middleware },
    });

    const response = await handler(new Request("https://example.test/outside"), null);

    expect(response.status).toBe(404);
    expect(response.headers.get("x-response-header")).toBe("preserved");
  });

  it("preserves middleware response headers on route-tree prefetches", async () => {
    const middleware = vi.fn(
      () =>
        new Response(null, {
          headers: {
            "x-middleware-next": "1",
            "x-response-header": "preserved",
          },
        }),
    );
    const clearRequestContext = vi.fn();
    const handler = createHandler({
      clearRequestContext,
      configHeaders: [],
      middlewareModule: { default: middleware },
    });

    const headers = createRscRequestHeaders();
    headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
    headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
    const rscUrl = await createRscRequestUrl("/docs/about", headers);

    const response = await handler(
      new Request(`https://example.test${rscUrl}`, {
        headers,
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-nextjs-postponed")).toBe("2");
    expect(response.headers.get("x-response-header")).toBe("preserved");
    expect(clearRequestContext).toHaveBeenCalledOnce();
  });

  // Next.js answers a segment prefetch from the render of the request that
  // asked, after its middleware ran once (app-page-runtime.ts:2121-2175,
  // v16.4.6). A cold `/_tree` under Cache Components renders the page's static
  // shell in that same request, so its middleware never runs a second time.
  it("runs middleware once for a cold route-tree prefetch that renders the static shell", async () => {
    const middleware = vi.fn(() => new Response(null, { headers: { "x-middleware-next": "1" } }));
    const skeleton = new TextEncoder().encode("SKELETON").buffer as ArrayBuffer;
    let stored: ArrayBuffer | null = null;
    const readRouteTreeSkeleton = vi.fn(async () => stored);
    const dispatchMatchedPage = vi.fn(async ({ request }: { request: Request }) => {
      expect(request.headers.get(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER)).toBe("/_index");
      stored = skeleton;
      return new Response("index segment", { headers: { "x-nextjs-postponed": "2" } });
    });
    const handler = createHandler({
      configHeaders: [],
      createPprFallbackShells: () => [],
      dispatchMatchedPage,
      isDev: false,
      middlewareModule: { default: middleware },
      readRouteTreeSkeleton,
    });

    const headers = createRscRequestHeaders();
    headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
    headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
    const rscUrl = await createRscRequestUrl("/docs/about", headers);

    try {
      vi.stubEnv("NODE_ENV", "production");
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("SKELETON");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(middleware).toHaveBeenCalledTimes(1);
    expect(dispatchMatchedPage).toHaveBeenCalledTimes(1);
    expect(readRouteTreeSkeleton).toHaveBeenCalledTimes(2);
  });

  // Next.js rejects a dynamicParams = false miss while routing, so it serves
  // /_not-found with the never-cache 404 policy.
  describe("a dynamicParams = false miss", () => {
    const route = createPageRoute({
      isDynamic: true,
      params: ["slug"],
      pattern: "/products/:slug",
      routeSegments: ["products", "[slug]"],
    });
    const matchRoute = (pathname: string) => {
      const slug = /^\/products\/([^/]+)$/.exec(pathname)?.[1];
      return slug ? { params: { slug }, route } : null;
    };
    const configHeaders = [
      {
        source: "/products/:slug",
        headers: [{ key: "Cache-Control", value: "public, s-maxage=3600" }],
      },
    ];

    // A fallback rewrite could claim a rejected URL, so the tree's check runs.
    const unclaimedFallbackRewrites = {
      afterFiles: [],
      beforeFiles: [],
      fallback: [{ source: "/elsewhere/:slug", destination: "/products/:slug" }],
    };

    // Next.js 404s a rejected value's route tree, so client route discovery
    // never learns /products/[slug] for it. Ported from
    // test/e2e/app-dir/segment-cache-dynamic-params ("rejects unlisted params
    // at the routing level"), v16.4.6.
    it("answers a rejected value's route-tree prefetch with a 404 without fallback rewrites", async () => {
      const isDynamicParamsMiss = vi.fn(
        async (_route: TestRoute, params: Record<string, unknown>) => params.slug !== "allowed",
      );
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        isDynamicParamsMiss,
        matchRoute,
      });
      async function treeRequest(pathname: string): Promise<Request> {
        const headers = createRscRequestHeaders();
        headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
        headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
        const url = await createRscRequestUrl(pathname, headers);
        return new Request(`https://example.test${url}`, { headers });
      }

      const rejected = await handler(await treeRequest("/docs/products/rejected"), null);
      expect(rejected.status).toBe(404);

      const allowed = await handler(await treeRequest("/docs/products/allowed"), null);
      expect(allowed.status).toBe(200);
      const body = await allowed.text();
      expect(body).toContain('"tree"');
      // The tree names the route's segments, not the param.
      expect(body).not.toContain("allowed");
      expect(isDynamicParamsMiss).toHaveBeenCalledTimes(2);
      expect(dispatchMatchedPage).not.toHaveBeenCalled();
    });

    it("answers a prerendered path's route-tree prefetch without running the generators", async () => {
      // A path the build prerendered was generated, so the tree of every
      // prefetched link to it doesn't run the route's generateStaticParams.
      addPregeneratedRoute(route.pattern);
      addPregeneratedConcretePath(route.pattern, "/products/allowed");
      try {
        const isDynamicParamsMiss = vi.fn(async () => true);
        const dispatchMatchedPage = vi.fn(async () => new Response("page"));
        const handler = createHandler({
          configHeaders: [],
          dispatchMatchedPage,
          isDynamicParamsMiss,
          matchRoute,
        });
        const headers = createRscRequestHeaders();
        headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
        headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
        const url = await createRscRequestUrl("/docs/products/allowed", headers);

        const tree = await handler(new Request(`https://example.test${url}`, { headers }), null);

        expect(tree.status).toBe(200);
        expect(await tree.text()).toContain('"tree"');
        expect(isDynamicParamsMiss).not.toHaveBeenCalled();
        expect(dispatchMatchedPage).not.toHaveBeenCalled();
      } finally {
        clearPregeneratedConcretePaths();
      }
    });

    it("answers a route-tree prefetch that no fallback rewrite claims with the unmatched route's 404", async () => {
      const isDynamicParamsMiss = vi.fn(
        async (_route: TestRoute, params: Record<string, unknown>) => params.slug !== "allowed",
      );
      const renderNotFound = vi.fn(async () => new Response("not found", { status: 404 }));
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const handler = createHandler({
        configHeaders,
        configRewrites: unclaimedFallbackRewrites,
        dispatchMatchedPage,
        isDynamicParamsMiss,
        matchRoute,
        renderNotFound,
      });

      async function treeRequest(pathname: string): Promise<Request> {
        const headers = createRscRequestHeaders();
        headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
        headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
        const url = await createRscRequestUrl(pathname, headers);
        return new Request(`https://example.test${url}`, { headers });
      }

      const rejectedRequest = await treeRequest("/docs/products/rejected");
      const { result: rejected, route: tracedRoute } = await captureFrameworkRequestRoute(() =>
        handler(rejectedRequest, null),
      );
      expect(rejected.status).toBe(404);
      // Traced as the unmatched route, not the rejected dynamic route.
      expect(tracedRoute).toBe("/404");
      expect(rejected.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(renderNotFound).toHaveBeenCalledWith(expect.objectContaining({ route: null }));
      expect(isDynamicParamsMiss).toHaveBeenCalledWith(
        route,
        { slug: "rejected" },
        // The pathname without the basePath, as the exported paths hold it.
        "/products/rejected",
      );

      const allowed = await handler(await treeRequest("/docs/products/allowed"), null);
      expect(allowed.status).toBe(200);
      expect(await allowed.text()).toContain('"tree"');
      expect(renderNotFound).toHaveBeenCalledOnce();
      expect(dispatchMatchedPage).not.toHaveBeenCalled();
    });

    it("prepares a rejected route-tree prefetch's route module before admitting its params", async () => {
      const handler = createHandler({
        configHeaders,
        configRewrites: unclaimedFallbackRewrites,
        ensureRouteLoaded: vi.fn(),
        isDynamicParamsMiss: async () => true,
        matchRoute,
        renderNotFound: async () => new Response("not found", { status: 404 }),
      });
      const headers = createRscRequestHeaders();
      headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
      headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
      const url = await createRscRequestUrl("/docs/products/rejected", headers);

      const spans = await captureRouteModuleSpans(async () => {
        const response = await handler(
          new Request(`https://example.test${url}`, { headers }),
          null,
        );
        expect(response.status).toBe(404);
        await response.text();
      });

      expect(spans.map(([type]) => type)).toEqual([
        "NextNodeServer.findPageComponents",
        "LoadComponents.loadRouteModule",
        "RouteModule.prepare",
      ]);
    });

    it("keeps a rejected route-tree prefetch's generator cacheForRequest values out of its 404", async () => {
      const readRequestData = vi.fn(() => ({}));
      const cachedRequestData = cacheForRequest(readRequestData);
      const handler = createHandler({
        configHeaders: [],
        configRewrites: unclaimedFallbackRewrites,
        async isDynamicParamsMiss() {
          cachedRequestData();
          return true;
        },
        matchRoute,
        async renderNotFound() {
          cachedRequestData();
          return new Response("not found", { status: 404 });
        },
      });
      const headers = createRscRequestHeaders();
      headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
      headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
      const url = await createRscRequestUrl("/docs/products/rejected", headers);

      const tree = await handler(new Request(`https://example.test${url}`, { headers }), null);

      expect(tree.status).toBe(404);
      expect(readRequestData).toHaveBeenCalledTimes(2);
    });

    it("answers a route-tree prefetch when middleware enables draft mode, as Next.js does", async () => {
      const isDynamicParamsMiss = vi.fn(async () => true);
      const handler = createHandler({
        configHeaders: [],
        configRewrites: unclaimedFallbackRewrites,
        isDynamicParamsMiss,
        matchRoute,
        middlewareModule: {
          async default() {
            (await draftMode()).enable();
            return new Response(null, { headers: { "x-middleware-next": "1" } });
          },
        },
      });

      const headers = createRscRequestHeaders();
      headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
      headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
      const url = await createRscRequestUrl("/docs/products/rejected", headers);
      const tree = await handler(new Request(`https://example.test${url}`, { headers }), null);
      expect(tree.status).toBe(200);
      expect(isDynamicParamsMiss).not.toHaveBeenCalled();
    });

    it("hides the rejected match's root params from a route-tree prefetch's not-found", async () => {
      const localizedRoute = createPageRoute({
        isDynamic: true,
        params: ["lang", "slug"],
        pattern: "/:lang/products/:slug",
        rootParamNames: ["lang"],
        routeSegments: ["[lang]", "products", "[slug]"],
      });
      const localizedMatch = (pathname: string) => {
        const match = /^\/([^/]+)\/products\/([^/]+)$/.exec(pathname);
        return match ? { params: { lang: match[1], slug: match[2] }, route: localizedRoute } : null;
      };
      let notFoundLang: unknown = "not rendered";
      const handler = createHandler({
        configHeaders: [],
        configRewrites: unclaimedFallbackRewrites,
        isDynamicParamsMiss: async () => true,
        matchRequestRoute: localizedMatch,
        matchRoute: localizedMatch,
        async renderNotFound() {
          const { getRootParam } = await import("../packages/vinext/src/shims/root-params.js");
          notFoundLang = await getRootParam("lang");
          return new Response("not found", { status: 404 });
        },
      });
      const headers = createRscRequestHeaders();
      headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
      headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
      const url = await createRscRequestUrl("/docs/fr/products/rejected", headers);

      const response = await handler(new Request(`https://example.test${url}`, { headers }), null);

      expect(response.status).toBe(404);
      expect(notFoundLang).toBeUndefined();
    });

    // Ported from Next.js test/e2e/app-dir/dynamic-params-request-modes ("can
    // try a less specific route after rejecting a closed matcher"), v16.4.6:
    // resolve-routes.ts skips the page that rejected the path and renders the
    // next matching route, before any fallback rewrite.
    it("renders a less specific route after the dispatch rejects the params", async () => {
      const specificRoute = createPageRoute({
        isDynamic: true,
        params: ["slug"],
        pattern: "/overlap/:slug",
        routeSegments: ["overlap", "[slug]"],
      });
      const catchAllRoute = createPageRoute({
        isDynamic: true,
        params: ["rest"],
        pattern: "/overlap/:rest+",
        routeSegments: ["overlap", "[...rest]"],
      });
      const matchOverlap = (
        pathname: string,
        excludedRoutes?: ReadonlySet<TestRoute>,
      ): { params: Record<string, string | string[]>; route: TestRoute } | null => {
        const rest = /^\/overlap\/(.+)$/.exec(pathname)?.[1];
        if (!rest) return null;
        if (!rest.includes("/") && excludedRoutes?.has(specificRoute) !== true) {
          return { params: { slug: rest }, route: specificRoute };
        }
        if (excludedRoutes?.has(catchAllRoute) === true) return null;
        return { params: { rest: rest.split("/") }, route: catchAllRoute };
      };
      const dispatchMatchedPage = vi.fn<DispatchMatchedPage>(async (options) => {
        if (options.route === specificRoute) {
          expect(options.resumeRoutingAfterMiss?.()).toBe(true);
          return new Response(null, { status: 404 });
        }
        return new Response(`catch-all ${String(options.params.rest)}`);
      });
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        matchRequestRoute: matchOverlap,
        matchRoute: matchOverlap,
      });

      const response = await handler(
        new Request("https://example.test/docs/overlap/unlisted"),
        null,
      );

      expect(await response.text()).toBe("catch-all unlisted");
      expect(dispatchMatchedPage).toHaveBeenCalledTimes(2);
    });

    describe("with fallback rewrites", () => {
      const localizedRoute = createPageRoute({
        isDynamic: true,
        params: ["lang", "slug"],
        pattern: "/:lang/products/:slug",
        rootParamNames: ["lang"],
        routeSegments: ["[lang]", "products", "[slug]"],
      });
      const fallbackRoute = createPageRoute({
        isDynamic: true,
        params: ["slug"],
        pattern: "/fallback/:slug",
        routeSegments: ["fallback", "[slug]"],
      });
      const apiRoute = createPageRoute({
        __loadPage: undefined,
        isDynamic: true,
        page: undefined,
        params: ["slug"],
        pattern: "/api/:slug",
        routeHandler: { GET: () => new Response("route") },
        routeSegments: ["api", "[slug]"],
      });
      const matchFallbackRoutes = (
        pathname: string,
      ): { params: Record<string, string>; route: TestRoute } | null => {
        const localized = /^\/([^/]+)\/products\/([^/]+)$/.exec(pathname);
        if (localized) {
          return { params: { lang: localized[1], slug: localized[2] }, route: localizedRoute };
        }
        const fallback = /^\/fallback\/([^/]+)$/.exec(pathname)?.[1];
        if (fallback) return { params: { slug: fallback }, route: fallbackRoute };
        const api = /^\/api\/([^/]+)$/.exec(pathname)?.[1];
        return api ? { params: { slug: api }, route: apiRoute } : null;
      };
      const configRewrites = {
        afterFiles: [],
        beforeFiles: [],
        fallback: [
          { source: "/:lang/products/:slug", destination: "/fallback/:slug" },
          { source: "/api/:slug", destination: "/fallback/:slug" },
        ],
      };
      // A dispatch's miss: a bare 404 when routing resumes, else the marked one.
      const rejectedMiss = (resume: (() => boolean) | undefined) =>
        resume?.()
          ? new Response(null, { status: 404 })
          : markRouteMissResponse(new Response(null, { status: 404 }));

      it("answers a route-tree prefetch with the tree of the fallback rewrite that claims the URL", async () => {
        const isDynamicParamsMiss = vi.fn(
          async (missRoute: TestRoute) => missRoute === localizedRoute,
        );
        const dispatchMatchedPage = vi.fn<DispatchMatchedPage>(async () => new Response("page"));
        const handler = createHandler({
          configHeaders: [],
          configRewrites,
          dispatchMatchedPage,
          isDynamicParamsMiss,
          matchRequestRoute: matchFallbackRoutes,
          matchRoute: matchFallbackRoutes,
        });
        const headers = createRscRequestHeaders();
        headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
        headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
        const url = await createRscRequestUrl("/docs/fr/products/rejected", headers);

        const tree = await handler(new Request(`https://example.test${url}`, { headers }), null);

        expect(tree.status).toBe(200);
        const body = await tree.text();
        expect(body).toContain('"fallback"');
        expect(body).not.toContain('"products"');
        expect(isDynamicParamsMiss).toHaveBeenCalledTimes(2);
        expect(dispatchMatchedPage).not.toHaveBeenCalled();
      });

      it("prepares the fallback route that claims a rejected route-tree prefetch", async () => {
        const handler = createHandler({
          configHeaders: [],
          configRewrites,
          ensureRouteLoaded: vi.fn(),
          isDynamicParamsMiss: async (missRoute: TestRoute) => missRoute === localizedRoute,
          matchRequestRoute: matchFallbackRoutes,
          matchRoute: matchFallbackRoutes,
        });
        const headers = createRscRequestHeaders();
        headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
        headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
        const url = await createRscRequestUrl("/docs/fr/products/rejected", headers);

        const spans = await captureRouteModuleSpans(async () => {
          const tree = await handler(new Request(`https://example.test${url}`, { headers }), null);
          expect(tree.status).toBe(200);
          await tree.text();
        });

        // The rejected route, then the fallback route that answers.
        expect(spans.map(([type]) => type)).toEqual([
          "NextNodeServer.findPageComponents",
          "LoadComponents.loadRouteModule",
          "RouteModule.prepare",
          "NextNodeServer.findPageComponents",
          "LoadComponents.loadRouteModule",
          "RouteModule.prepare",
        ]);
      });

      it("resumes routing after the dispatch rejects the params", async () => {
        let fallbackRender: unknown = "not rendered";
        let navigationParams: unknown;
        const cacheability: RouteCacheabilityState = {
          captureDeadlineAt: Date.now() + 10_000,
          mode: "admit",
        };
        const dispatchMatchedPage = vi.fn<DispatchMatchedPage>(async (options) => {
          if (options.route === localizedRoute) {
            beginRouteCacheability("app-page", localizedRoute.pattern);
            expect(options.resumeRoutingAfterMiss?.()).toBe(true);
            return new Response(null, { status: 404 });
          }
          const { getRootParam } = await import("../packages/vinext/src/shims/root-params.js");
          fallbackRender = {
            cacheabilityRoute: cacheability.route,
            lang: await getRootParam("lang"),
            navigationParams,
          };
          return new Response(`fallback ${String(options.params.slug)}`);
        });
        const handler = createHandler({
          configHeaders: [],
          configRewrites,
          dispatchMatchedPage,
          matchRequestRoute: matchFallbackRoutes,
          matchRoute: matchFallbackRoutes,
          setNavigationContext(context) {
            navigationParams = context.params;
          },
        });

        const { result: response, route: tracedRoute } = await captureFrameworkRequestRoute(() =>
          handler(
            new Request("https://example.test/docs/fr/products/rejected"),
            cacheabilityContext(cacheability),
          ),
        );

        expect(await response.text()).toBe("fallback rejected");
        expect(dispatchMatchedPage).toHaveBeenCalledTimes(2);
        // Traced and rendered as the fallback rewrite's route, with nothing of
        // the rejected match.
        expect(tracedRoute).toBe("/fallback/[slug]");
        expect(fallbackRender).toEqual({
          cacheabilityRoute: undefined,
          lang: undefined,
          navigationParams: { slug: "rejected" },
        });
      });

      it("renders an unclaimed route handler miss without the rejected params", async () => {
        let navigationParams: unknown;
        let notFoundNavigationParams: unknown = "not rendered";
        const handler = createHandler({
          configHeaders: [],
          configRewrites: {
            afterFiles: [],
            beforeFiles: [],
            fallback: [{ source: "/:lang/products/:slug", destination: "/fallback/:slug" }],
          },
          dispatchMatchedRouteHandler: async (options) =>
            rejectedMiss(options.resumeRoutingAfterMiss),
          matchRequestRoute: matchFallbackRoutes,
          matchRoute: matchFallbackRoutes,
          async renderNotFound() {
            notFoundNavigationParams = navigationParams;
            return new Response("not found", { status: 404 });
          },
          setNavigationContext(context) {
            navigationParams = context.params;
          },
        });

        const response = await handler(new Request("https://example.test/docs/api/rejected"), null);

        expect(response.status).toBe(404);
        expect(notFoundNavigationParams).toEqual({});
      });

      it("resumes routing after a route handler rejects the params", async () => {
        const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(async (options) => {
          expect(options.resumeRoutingAfterMiss?.()).toBe(true);
          return new Response(null, { status: 404 });
        });
        const handler = createHandler({
          configHeaders: [],
          configRewrites,
          dispatchMatchedPage: async (options) =>
            new Response(`fallback ${String(options.params.slug)}`),
          dispatchMatchedRouteHandler,
          matchRequestRoute: matchFallbackRoutes,
          matchRoute: matchFallbackRoutes,
        });

        const response = await handler(new Request("https://example.test/docs/api/rejected"), null);

        expect(await response.text()).toBe("fallback rejected");
        expect(dispatchMatchedRouteHandler).toHaveBeenCalledOnce();
      });

      it("resumes routing at each later fallback rewrite", async () => {
        const resumed: unknown[] = [];
        const dispatchMatchedPage = vi.fn<DispatchMatchedPage>(async (options) => {
          const resume = options.resumeRoutingAfterMiss;
          return rejectedMiss(() => {
            const isResumed = resume?.() ?? false;
            resumed.push(isResumed);
            return isResumed;
          });
        });
        const handler = createHandler({
          configHeaders: [],
          configRewrites,
          dispatchMatchedPage,
          matchRequestRoute: matchFallbackRoutes,
          matchRoute: matchFallbackRoutes,
        });

        const response = await handler(
          new Request("https://example.test/docs/fr/products/rejected"),
          null,
        );

        // The second fallback rewrite doesn't claim the first one's
        // destination, so the URL gets the unmatched route's 404.
        expect(response.status).toBe(404);
        expect(response.headers.has(VINEXT_ROUTE_MISS_HEADER)).toBe(false);
        expect(resumed).toEqual([true, true]);
      });

      it("resumes routing after the fallback rewrite that reached the rejected route", async () => {
        const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(
          async () => new Response("route"),
        );
        const resumed: unknown[] = [];
        const handler = createHandler({
          configHeaders: [],
          configRewrites: {
            afterFiles: [],
            beforeFiles: [],
            fallback: [
              { source: "/fallback/:slug", destination: "/api/:slug" },
              { source: "/start/:slug", destination: "/fallback/:slug" },
            ],
          },
          dispatchMatchedPage: async (options) =>
            rejectedMiss(() => {
              const isResumed = options.resumeRoutingAfterMiss?.() ?? false;
              resumed.push(isResumed);
              return isResumed;
            }),
          dispatchMatchedRouteHandler,
          matchRequestRoute: matchFallbackRoutes,
          matchRoute: matchFallbackRoutes,
        });

        const response = await handler(
          new Request("https://example.test/docs/start/rejected"),
          null,
        );

        // An earlier fallback rewrite never reaches the rejected route's URL.
        expect(response.status).toBe(404);
        expect(resumed).toEqual([false]);
        expect(dispatchMatchedRouteHandler).not.toHaveBeenCalled();
      });

      it("doesn't route a resumed request back to the rejected route", async () => {
        const dispatchMatchedPage = vi.fn<DispatchMatchedPage>(async (options) =>
          options.params.slug === "listed"
            ? new Response("fallback listed")
            : rejectedMiss(options.resumeRoutingAfterMiss),
        );
        const handler = createHandler({
          configHeaders: [],
          configRewrites: {
            afterFiles: [],
            beforeFiles: [],
            fallback: [
              { source: "/start/:slug", destination: "/fallback/:slug" },
              { source: "/fallback/:slug", destination: "/fallback/listed" },
            ],
          },
          dispatchMatchedPage,
          matchRequestRoute: matchFallbackRoutes,
          matchRoute: matchFallbackRoutes,
        });

        const response = await handler(
          new Request("https://example.test/docs/start/rejected"),
          null,
        );

        // Next.js skips the route it already tried, even for listed params.
        expect(response.status).toBe(404);
        expect(dispatchMatchedPage).toHaveBeenCalledOnce();
      });

      it("drops the rejected route's cache bypass when routing resumes", async () => {
        const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(async (options) => {
          expect(options.bypassInterceptionContextCache).toBe(true);
          expect(options.resumeRoutingAfterMiss?.()).toBe(true);
          return new Response(null, { status: 404 });
        });
        const dispatchMatchedPage = vi.fn<DispatchMatchedPage>(
          async (options) =>
            new Response(`fallback ${String(options.params.slug)}`, {
              headers: { "Cache-Control": "public, s-maxage=60" },
            }),
        );
        const handler = createHandler({
          configHeaders: [],
          configRewrites,
          dispatchMatchedPage,
          dispatchMatchedRouteHandler,
          matchRequestRoute: matchFallbackRoutes,
          matchRoute: matchFallbackRoutes,
        });

        // A route handler sees the raw spelling, so its match bypasses the cache.
        const response = await handler(
          new Request("https://example.test/docs/api/rej%21cted"),
          null,
        );

        expect(await response.text()).toBe("fallback rej%21cted");
        expect(dispatchMatchedRouteHandler).toHaveBeenCalledOnce();
        expect(dispatchMatchedPage).toHaveBeenCalledWith(
          expect.objectContaining({ bypassInterceptionContextCache: false }),
        );
        expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=60");
      });

      it("doesn't resume routing for an intercepted route", async () => {
        const dispatchMatchedPage = vi.fn<DispatchMatchedPage>(async (options) => {
          expect(options.resumeRoutingAfterMiss).toBeUndefined();
          return rejectedMiss(options.resumeRoutingAfterMiss);
        });
        const renderPagesFallback = vi.fn(async () => new Response("pages"));
        const handler = createHandler({
          configHeaders: [],
          configRewrites: {
            afterFiles: [],
            beforeFiles: [],
            fallback: [{ source: "/en/intercepted", destination: "/pages-only" }],
          },
          dispatchMatchedPage,
          matchInterceptRoute(pathname, sourcePathname) {
            if (pathname !== "/en/intercepted" || sourcePathname !== "/en/products/recent") {
              return null;
            }
            return {
              interceptionSourceIsConcrete: true,
              params: { lang: "en", slug: "recent" },
              route: localizedRoute,
            };
          },
          matchRoute: () => null,
          renderPagesFallback,
        });

        const headers = createRscRequestHeaders({ interceptionContext: "/en/products/recent" });
        const rscUrl = await createRscRequestUrl("/docs/en/intercepted", headers);
        const response = await handler(
          new Request(`https://example.test${rscUrl}`, { headers }),
          null,
        );

        expect(response.status).toBe(404);
        expect(dispatchMatchedPage).toHaveBeenCalledOnce();
        expect(renderPagesFallback).not.toHaveBeenCalled();
      });

      it("doesn't resume routing for a page an action rendered", async () => {
        const dispatchMatchedPage = vi.fn<DispatchMatchedPage>(async (options) => {
          expect(options.resumeRoutingAfterMiss).toBeUndefined();
          return rejectedMiss(options.resumeRoutingAfterMiss);
        });
        const handler = createHandler({
          configHeaders: [],
          configRewrites,
          dispatchMatchedPage,
          matchRequestRoute: matchFallbackRoutes,
          matchRoute: matchFallbackRoutes,
        });

        const response = await handler(
          new Request("https://example.test/docs/fr/products/rejected", {
            method: "POST",
            headers: { "next-action": "action-id", "content-type": "text/plain" },
          }),
          null,
        );

        expect(response.status).toBe(404);
        expect(dispatchMatchedPage).toHaveBeenCalledOnce();
      });
    });

    it("doesn't resume routing without fallback rewrites", async () => {
      let resumed: unknown;
      const dispatchMatchedPage = vi.fn<DispatchMatchedPage>(async (options) => {
        resumed = options.resumeRoutingAfterMiss?.();
        return markRouteMissResponse(new Response(null, { status: 404 }));
      });
      const handler = createHandler({ configHeaders: [], dispatchMatchedPage, matchRoute });

      const response = await handler(
        new Request("https://example.test/docs/products/rejected"),
        null,
      );

      expect(response.status).toBe(404);
      expect(resumed).toBe(false);
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
    });

    it("keeps the never-cache policy of the page render's not-found over config headers", async () => {
      const handler = createHandler({
        configHeaders,
        dispatchMatchedPage: async () =>
          new Response("not found", {
            status: 404,
            headers: { [VINEXT_ROUTE_MISS_HEADER]: "1" },
          }),
        matchRoute,
      });

      const { result: response, route: tracedRoute } = await captureFrameworkRequestRoute(() =>
        handler(new Request("https://example.test/docs/products/rejected"), null),
      );

      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.has(VINEXT_ROUTE_MISS_HEADER)).toBe(false);
      // Traced as the unmatched route, not the rejected dynamic route.
      expect(tracedRoute).toBe("/404");
    });

    it("puts config Link headers before an immutable not-found's own", async () => {
      const handler = createHandler({
        configHeaders: [
          {
            source: "/products/:slug",
            headers: [{ key: "Link", value: '</config>; rel="describedby"' }],
          },
        ],
        dispatchMatchedPage: async () => {
          const response = new Response("not found", {
            status: 404,
            headers: {
              Link: '</not-found.css>; rel="preload"; as="style"',
              [VINEXT_ROUTE_MISS_HEADER]: "1",
            },
          });
          markFrameworkLinkHeaders(response.headers, response.headers.get("link"));
          response.headers.delete = () => {
            throw new TypeError("immutable");
          };
          return response;
        },
        matchRoute,
      });

      const response = await handler(
        new Request("https://example.test/docs/products/rejected"),
        null,
      );

      expect(response.status).toBe(404);
      expect(response.headers.has(VINEXT_ROUTE_MISS_HEADER)).toBe(false);
      expect(response.headers.get("link")).toBe(
        '</config>; rel="describedby", </not-found.css>; rel="preload"; as="style"',
      );
    });

    it("applies config headers once to a staged page render's not-found", async () => {
      const handler = createHandler({
        configHeaders: [
          {
            source: "/products/:slug",
            headers: [...configHeaders[0].headers, { key: "Set-Cookie", value: "config=1" }],
          },
        ],
        dispatchMatchedPage: async () =>
          new Response("not found", {
            status: 404,
            headers: { [VINEXT_ROUTE_MISS_HEADER]: "1" },
          }),
        matchRoute,
      });

      const { result: response, route: tracedRoute } = await captureFrameworkRequestRoute(() =>
        handler(
          new Request("https://example.test/docs/products/rejected"),
          null,
          false,
          (stageRequest: Request, props: AppWorkerResponseStageProps) =>
            handler.handleResponseStage(stageRequest, null, props),
        ),
      );

      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.getSetCookie()).toEqual(["config=1"]);
      expect(tracedRoute).toBe("/404");
    });

    it("sends a staged RSC not-found without the rejected params", async () => {
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage: async () =>
          new Response("not found", {
            status: 404,
            headers: { [VINEXT_ROUTE_MISS_HEADER]: "1" },
          }),
        matchRoute,
      });
      const headers = createRscRequestHeaders();
      const url = await createRscRequestUrl("/docs/products/rejected", headers);

      const response = await handler(
        new Request(`https://example.test${url}`, { headers }),
        null,
        false,
        (stageRequest: Request, props: AppWorkerResponseStageProps) =>
          handler.handleResponseStage(stageRequest, null, props),
      );

      expect(response.status).toBe(404);
      // The client reads this header into useParams().
      expect(response.headers.has(VINEXT_PARAMS_HEADER)).toBe(false);
      expect(response.headers.has(VINEXT_ROUTE_MISS_HEADER)).toBe(false);
    });

    it.each(["middleware", "a config header"])("ignores a marker that %s sets", async (source) => {
      const marker = { key: VINEXT_ROUTE_MISS_HEADER, value: "1" };
      const handler = createHandler({
        configHeaders:
          source === "middleware"
            ? configHeaders
            : [{ source: "/products/:slug", headers: [...configHeaders[0].headers, marker] }],
        // Like the page render, carry middleware's response headers.
        async dispatchMatchedPage({ middlewareContext }) {
          const headers = new Headers();
          mergeMiddlewareResponseHeaders(headers, middlewareContext.headers);
          return new Response("page", { headers });
        },
        matchRoute,
        middlewareModule:
          source === "middleware"
            ? {
                default() {
                  return new Response(null, {
                    headers: { "x-middleware-next": "1", [marker.key]: marker.value },
                  });
                },
              }
            : null,
      });

      const response = await handler(
        new Request("https://example.test/docs/products/allowed"),
        null,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("public, s-maxage=3600");
      expect(response.headers.has(VINEXT_ROUTE_MISS_HEADER)).toBe(false);
    });
  });

  it("returns route-tree prefetches for layout-only App Router matches", async () => {
    const layoutOnlyRoute = createPageRoute({
      layouts: [{ default() {} }],
      layoutTreePositions: [0],
      page: null,
      pattern: "/parallel-only",
      routeHandler: null,
      routeSegments: ["parallel-only"],
      slots: {
        sidebar: {
          name: "sidebar",
          default: { default() {} },
          page: null,
          routeSegments: null,
        },
      },
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchRoute: (pathname: string) =>
        pathname === "/parallel-only"
          ? {
              params: {},
              route: layoutOnlyRoute,
            }
          : null,
    });

    const headers = createRscRequestHeaders();
    headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
    headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
    const rscUrl = await createRscRequestUrl("/docs/parallel-only", headers);

    const response = await handler(
      new Request(`https://example.test${rscUrl}`, {
        headers,
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-nextjs-postponed")).toBe("2");
    expect(await response.text()).toContain('"tree"');
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("does not dispatch server actions directly outside basePath", async () => {
    const handleServerActionRequest = vi.fn(async () => new Response("action"));
    const handler = createHandler({ configHeaders: [], handleServerActionRequest });

    const response = await handler(
      new Request("https://example.test/about", {
        method: "POST",
        headers: { "next-action": "action-id", "content-type": "text/plain" },
      }),
      null,
    );

    expect(response.status).toBe(404);
    expect(handleServerActionRequest).not.toHaveBeenCalled();
  });

  it("passes out-of-basePath state to App middleware", async () => {
    let capturedMiddlewareRequest: NextRequest | null = null;
    const middleware = vi.fn((request: NextRequest) => {
      capturedMiddlewareRequest = request;
      return new Response(null, { headers: { "x-middleware-next": "1" } });
    });
    const handler = createHandler({ configHeaders: [], middlewareModule: { default: middleware } });

    await handler(new Request("https://example.test/outside"), null);

    expect(middleware).toHaveBeenCalledOnce();
    const middlewareRequest = capturedMiddlewareRequest as NextRequest | null;
    expect(middlewareRequest).not.toBeNull();
    expect(middlewareRequest!.nextUrl.basePath).toBe("");
    expect(middlewareRequest!.nextUrl.pathname).toBe("/outside");
  });

  it("dispatches Server Action redirect targets through the complete App pipeline", async () => {
    const seenPathnames: string[] = [];
    const middleware = vi.fn((request: NextRequest) => {
      const { pathname } = new URL(request.url);
      seenPathnames.push(pathname);
      return pathname === "/docs/protected"
        ? new Response("unauthorized", { status: 401 })
        : new Response(null, { headers: { "x-middleware-next": "1" } });
    });
    let dispatchRedirectTargetRequest: ((request: Request) => Promise<Response>) | undefined;
    const dispatchResponseStage = vi.fn(async () => new Response("target response stage"));
    const handler = createHandler({
      configHeaders: [],
      handleServerActionRequest: async (options) => {
        dispatchRedirectTargetRequest = options.dispatchRedirectTargetRequest;
        return new Response("action");
      },
      middlewareModule: { default: middleware },
    });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        method: "POST",
        headers: { "next-action": "action-id", "content-type": "text/plain" },
      }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(response.status).toBe(200);
    expect(seenPathnames).toEqual(["/docs/about"]);

    expect(dispatchRedirectTargetRequest).toBeDefined();
    const targetResponse = await dispatchRedirectTargetRequest!(
      new Request("https://example.test/docs/protected"),
    );
    expect(targetResponse.status).toBe(401);
    expect(await targetResponse.text()).toBe("unauthorized");
    expect(seenPathnames).toEqual(["/docs/about", "/docs/protected"]);

    const renderedTargetResponse = await dispatchRedirectTargetRequest!(
      new Request("https://example.test/docs/about"),
    );
    expect(await renderedTargetResponse.text()).toBe("target response stage");
    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(seenPathnames).toEqual(["/docs/about", "/docs/protected", "/docs/about"]);
  });

  it.each([
    "url=%2Fimg.jpg&w=640junk&q=75",
    "url=%2Fimg.jpg&w=640&q=75&extra=1",
    "url=%2Fimg.jpg&w=640&w=640&q=75",
  ])("rejects malformed pure App Router dev image parameters: %s", async (query) => {
    const handler = createHandler();
    const response = await handler(
      new Request(`https://example.test/docs/_next/image?${query}`),
      null,
    );
    expect(response.status).toBe(400);
  });

  it("uses configured image widths and qualities in pure App Router dev", async () => {
    const handler = createHandler({
      imageConfig: { deviceSizes: [320], imageSizes: [16], qualities: [60] },
    });
    const allowed = await handler(
      new Request("https://example.test/docs/_next/image?url=%2Fimg.jpg&w=320&q=60"),
      null,
    );
    expect(allowed.status).toBe(302);
    expect(allowed.headers.get("location")).toBe("https://example.test/img.jpg");

    const defaultOnly = await handler(
      new Request("https://example.test/docs/_next/image?url=%2Fimg.jpg&w=640&q=75"),
      null,
    );
    expect(defaultOnly.status).toBe(400);
  });

  it("sends config headers with the App Router image, below middleware's", async () => {
    // Hosts replace the redirect carrier with the image, so config headers
    // reach it only through the signal.
    const handler = createHandler({
      configHeaders: [
        {
          source: "/:path*",
          headers: [
            { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
            { key: "x-shared", value: "config" },
          ],
        },
      ],
      middlewareModule: {
        default: () =>
          new Response(null, { headers: { "x-middleware-next": "1", "x-shared": "middleware" } }),
      },
    });
    const response = await handler(
      new Request("https://example.test/docs/_next/image?url=%2Fimg.jpg&w=640&q=75"),
      null,
    );
    expect(response.status).toBe(302);
    const signal = readImageOptimizationSignal(response);
    expect(signal?.middlewareHeaders.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(signal?.middlewareHeaders.get("x-shared")).toBe("middleware");
  });

  it.each([
    {
      name: "a middleware rewrite into basePath",
      requestPath: "/docs/photo",
      overrides: {
        middlewareModule: {
          default: (request: Request) =>
            new Response(null, {
              headers: {
                "x-middleware-rewrite": new URL(
                  "/docs/_next/image?url=%2Fimg.jpg&w=640&q=75",
                  request.url,
                ).toString(),
              },
            }),
        },
      },
      served: true,
    },
    {
      name: "a middleware rewrite outside basePath",
      requestPath: "/docs/photo",
      overrides: {
        middlewareModule: {
          default: (request: Request) =>
            new Response(null, {
              headers: {
                "x-middleware-rewrite": new URL(
                  "/_next/image?url=%2Fimg.jpg&w=640&q=75",
                  request.url,
                ).toString(),
              },
            }),
        },
      },
      served: false,
    },
    {
      name: "a default config rewrite",
      requestPath: "/docs/photo",
      overrides: {
        configRewrites: {
          beforeFiles: [
            { source: "/photo", destination: "/_next/image?url=%2Fimg.jpg&w=640&q=75" },
          ],
          afterFiles: [],
          fallback: [],
        },
      },
      served: true,
    },
    {
      name: "a basePath: false config rewrite",
      requestPath: "/photo",
      overrides: {
        configRewrites: {
          beforeFiles: [
            {
              source: "/photo",
              destination: "/_next/image?url=%2Fimg.jpg&w=640&q=75",
              basePath: false as const,
            },
          ],
          afterFiles: [],
          fallback: [],
        },
      },
      served: false,
    },
    {
      name: "a default config rewrite after a middleware rewrite outside basePath",
      requestPath: "/docs/photo",
      overrides: {
        middlewareModule: {
          default: (request: Request) =>
            new Response(null, {
              headers: { "x-middleware-rewrite": new URL("/outside", request.url).toString() },
            }),
        },
        configRewrites: {
          beforeFiles: [
            { source: "/outside", destination: "/_next/image?url=%2Fimg.jpg&w=640&q=75" },
          ],
          afterFiles: [],
          fallback: [],
        },
      },
      served: false,
    },
    {
      name: "a default config rewrite after a middleware rewrite into basePath",
      requestPath: "/photo",
      overrides: {
        middlewareModule: {
          default: (request: Request) =>
            new Response(null, {
              headers: { "x-middleware-rewrite": new URL("/docs/legacy", request.url).toString() },
            }),
        },
        configRewrites: {
          beforeFiles: [
            { source: "/legacy", destination: "/_next/image?url=%2Fimg.jpg&w=640&q=75" },
          ],
          afterFiles: [],
          fallback: [],
        },
      },
      served: true,
    },
    {
      name: "an afterFiles config rewrite",
      requestPath: "/docs/photo",
      overrides: {
        configRewrites: {
          beforeFiles: [],
          afterFiles: [{ source: "/photo", destination: "/_next/image?url=%2Fimg.jpg&w=640&q=75" }],
          fallback: [],
        },
      },
      served: true,
    },
    {
      name: "a fallback config rewrite",
      requestPath: "/docs/photo",
      overrides: {
        configRewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [{ source: "/photo", destination: "/_next/image?url=%2Fimg.jpg&w=640&q=75" }],
        },
      },
      served: true,
    },
  ])(
    "serves the App Router image endpoint only when $name keeps the basePath",
    async ({ requestPath, overrides, served }) => {
      // Next.js filesystem lookups return nothing for a path without the
      // basePath, so a rewrite target must carry it to reach the endpoint.
      const handler = createHandler({ configHeaders: [], ...overrides });
      const response = await handler(new Request(`https://example.test${requestPath}`), null);
      if (served) {
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe("https://example.test/img.jpg");
      } else {
        expect(response.status).toBe(404);
      }
    },
  );

  it.each([
    { rewriteHadBasePath: true, served: true },
    { rewriteHadBasePath: false, served: false },
  ])(
    "serves the App Router image endpoint for a forwarded middleware rewrite only when it kept the basePath ($rewriteHadBasePath)",
    async ({ rewriteHadBasePath, served }) => {
      // Hybrid app+pages dev runs middleware in the Pages pipeline and forwards
      // the basePath-stripped rewrite, so the basePath state travels with it.
      const handler = createHandler({
        configHeaders: [],
        middlewareModule: { default: () => new Response(null) },
      });
      const response = await handler(
        new Request("https://example.test/docs/photo", {
          headers: {
            [VINEXT_MW_CTX_HEADER]: sealedForwardedContext({
              r: "/_next/image?url=%2Fimg.jpg&w=640&q=75",
              b: rewriteHadBasePath,
            }),
          },
        }),
        null,
      );
      if (served) {
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe("https://example.test/img.jpg");
      } else {
        expect(response.status).toBe(404);
      }
    },
  );

  it("dispatches an RSC interception target with all dynamic descendant source params", async () => {
    const sourceRoute = createPageRoute({
      isDynamic: true,
      params: ["locale", "tab"],
      pattern: "/:locale/example/:tab",
      rootParamNames: ["locale"],
      routeSegments: ["[locale]", "example", "[tab]"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("intercepted", { status: 200 }));
    const renderPagesFallback = vi.fn(async () => new Response("pages", { status: 200 }));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute(pathname, sourcePathname) {
        if (pathname !== "/en/intercepted" || sourcePathname !== "/en/example/recent") {
          return null;
        }
        return {
          interceptionSourceIsConcrete: true,
          route: sourceRoute,
          params: { locale: "en", tab: "recent" },
        };
      },
      matchRoute: () => null,
      renderPagesFallback,
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/en/example/recent" });
    const rscUrl = await createRscRequestUrl("/docs/en/intercepted", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("intercepted");
    expect(renderPagesFallback).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        cleanPathname: "/en/intercepted",
        interceptionContext: "/en/example/recent",
        params: { locale: "en", tab: "recent" },
        route: sourceRoute,
      }),
    );
  });

  // Next.js renders the full page rather than an intercepted tree on hard refresh:
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/dynamic-interception-route-revalidate/dynamic-interception-route-revalidate.test.ts
  it("ignores client-supplied interception context on HTML page dispatch", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const handler = createHandler({ configHeaders: [], dispatchMatchedPage });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        headers: { "X-Vinext-Interception-Context": "/feed" },
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ interceptionContext: null, isRscRequest: false }),
    );
  });

  it("ignores client-supplied interception context on HTML response-stage dispatch", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      async () => new Response("page"),
    );
    const handler = createHandler({ configHeaders: [] });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        headers: { "X-Vinext-Interception-Context": "/feed" },
      }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(response.status).toBe(200);
    expect(dispatchResponseStage.mock.calls[0]?.[1]).toMatchObject({
      interceptionContext: null,
      isRscRequest: false,
      kind: "app-page",
    });
  });

  // Interception renders the source route's tree, so that route must clear the
  // same middleware boundary a direct request to it would. Next.js never renders
  // the source for this request (its rewrite targets the intercepting route and
  // the client keeps its own segments), so there is no upstream behaviour to
  // mirror here; the boundary exists because vinext renders the extra route.
  it("denies an interception source route that middleware rejects", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
    const dispatchMatchedPage = vi.fn(async () => new Response("secret"));
    const middlewarePaths: string[] = [];
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed/secret" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) => {
        if (pathname === "/photos/1") return { params: {}, route: targetRoute };
        if (pathname === "/feed/secret") return { params: {}, route: sourceRoute };
        return null;
      },
      async runMiddleware({ cleanPathname }) {
        middlewarePaths.push(cleanPathname);
        return cleanPathname.startsWith("/feed/secret")
          ? { kind: "response", matched: true, response: new Response("denied", { status: 401 }) }
          : { kind: "continue", cleanPathname, matched: true, rewritten: false, search: null };
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed/secret" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe("denied");
    expect(middlewarePaths).toEqual(["/photos/1", "/feed/secret"]);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  // A slot intercept that renders only layouts the target's own request
  // renders needs no source authorization, as in Next.js. Draft mode and
  // server actions render the raw match instead, so only its proof counts for
  // them.
  it("authorizes the source only for a request whose rendered target lacks its layouts", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
    const request = async (cookie?: string, pathname = "/photos/1", rawProof = false) => {
      const middlewarePaths: string[] = [];
      const handler = createHandler({
        configHeaders: [],
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/feed/secret"
            ? {
                interceptionRawRendersTargetLayouts: rawProof,
                interceptionRendersTargetLayouts: !rawProof,
                params: {},
                route: sourceRoute,
              }
            : null,
        matchRawRequestRoute: (pathname: string) =>
          pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
        matchRoute: (pathname: string) => {
          if (pathname === "/photos/1") return { params: {}, route: targetRoute };
          if (pathname === "/feed/secret") return { params: {}, route: sourceRoute };
          return null;
        },
        async runMiddleware({ cleanPathname }) {
          middlewarePaths.push(cleanPathname);
          if (cleanPathname === "/open") {
            return {
              kind: "continue",
              cleanPathname: "/photos/1",
              matched: true,
              rewritten: true,
              search: null,
            };
          }
          return cleanPathname.startsWith("/feed/secret")
            ? { kind: "response", matched: true, response: new Response("denied", { status: 401 }) }
            : { kind: "continue", cleanPathname, matched: true, rewritten: false, search: null };
        },
      });
      const headers = createRscRequestHeaders({ interceptionContext: "/feed/secret" });
      if (cookie) headers.set("Cookie", cookie);
      const rscUrl = await createRscRequestUrl(`/docs${pathname}`, headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );
      return { middlewarePaths, status: response.status };
    };

    expect(await request()).toEqual({ middlewarePaths: ["/photos/1"], status: 200 });
    expect(await request("__prerender_bypass=test-draft-secret")).toEqual({
      middlewarePaths: ["/photos/1", "/feed/secret"],
      status: 401,
    });
    // A rewritten pathname renders the request match even in draft mode.
    expect(await request("__prerender_bypass=test-draft-secret", "/open")).toEqual({
      middlewarePaths: ["/open"],
      status: 200,
    });
    // A raw match that renders the source's layouts proves them for the
    // request that renders it, whatever the request match renders.
    expect(await request(undefined, "/photos/1", true)).toEqual({
      middlewarePaths: ["/photos/1", "/feed/secret"],
      status: 401,
    });
    expect(await request("__prerender_bypass=test-draft-secret", "/photos/1", true)).toEqual({
      middlewarePaths: ["/photos/1"],
      status: 200,
    });
  });

  // An afterFiles rewrite leaves draft mode rendering the request match, so a
  // raw match it no longer renders doesn't decide the rewritten target.
  it("keeps an intercept a draft request is rewritten to after files", async () => {
    const targetRoute = createPageRoute({
      isDynamic: true,
      params: ["id"],
      pattern: "/photos/:id",
      routeSegments: ["photos", "[id]"],
    });
    const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const middlewarePaths: string[] = [];
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [],
        afterFiles: [{ source: "/photos/1", destination: "/photos/2" }],
        fallback: [],
      },
      dispatchMatchedPage,
      matchInterceptRoute: (pathname, sourcePathname) =>
        sourcePathname === "/feed/secret" && (pathname === "/photos/1" || pathname === "/photos/2")
          ? {
              interceptionRawRendersTargetLayouts: pathname === "/photos/1",
              interceptionRendersTargetLayouts: true,
              interceptionSourceIsConcrete: true,
              params: {},
              route: sourceRoute,
            }
          : null,
      matchRawRequestRoute: (pathname: string) =>
        pathname.startsWith("/photos/")
          ? { params: { id: pathname.slice(8) }, route: targetRoute }
          : null,
      matchRoute: (pathname: string) => {
        if (pathname.startsWith("/photos/")) {
          return { params: { id: pathname.slice(8) }, route: targetRoute };
        }
        if (pathname === "/feed/secret") {
          return { params: {} as Record<string, string>, route: sourceRoute };
        }
        return null;
      },
      async runMiddleware({ cleanPathname }) {
        middlewarePaths.push(cleanPathname);
        return cleanPathname.startsWith("/feed/secret")
          ? { kind: "response", matched: true, response: new Response("denied", { status: 401 }) }
          : { kind: "continue", cleanPathname, matched: true, rewritten: false, search: null };
      },
    });
    const headers = createRscRequestHeaders({ interceptionContext: "/feed/secret" });
    headers.set("Cookie", "__prerender_bypass=test-draft-secret");
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(middlewarePaths).toEqual(["/photos/1"]);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ interceptionContext: "/feed/secret" }),
    );
  });

  // Issue #4702: the source's middleware response also ends in the uncached
  // request stage, so a staged deployment labels it BYPASS.
  it("labels an interception source response that middleware answers itself BYPASS", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      async () => new Response("unused"),
    );
    const handler = createHandler({
      configHeaders: [],
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed/secret" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) => {
        if (pathname === "/photos/1") return { params: {}, route: targetRoute };
        if (pathname === "/feed/secret") return { params: {}, route: sourceRoute };
        return null;
      },
      async runMiddleware({ cleanPathname }) {
        return cleanPathname.startsWith("/feed/secret")
          ? {
              kind: "response",
              matched: true,
              response: Response.redirect("https://example.test/login", 307),
            }
          : { kind: "continue", cleanPathname, matched: true, rewritten: false, search: null };
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed/secret" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const staged = await handler(
      new Request(`https://example.test${rscUrl}`, { headers }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).not.toHaveBeenCalled();
    expect(staged.status).toBe(307);
    expect(staged.headers.get("X-Vinext-Cache")).toBe("BYPASS");

    const local = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);
    expect(local.status).toBe(307);
    expect(local.headers.get("X-Vinext-Cache")).toBeNull();
  });

  // Next.js matches static segments against the raw path, so a direct request
  // to `/%66eed/secret` reaches only a route whose first segment is dynamic, and
  // middleware sees that raw pathname. The source pass must resolve the claimed
  // source and run middleware exactly as that direct request does.
  it("authorizes an encoded interception source as a direct request to it", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const intercepts = (sourceMatchPattern: string) => ({
      modal: {
        intercepts: [
          {
            sourceMatchPattern,
            targetPattern: "/photos/:id",
            interceptLayouts: [],
            page: { default() {} },
            params: ["id"],
          },
        ],
      },
    });
    const matcherRoutes = [
      {
        params: [],
        pattern: "/feed/secret",
        patternParts: ["feed", "secret"],
        slots: intercepts("/feed/secret"),
      },
      {
        params: ["section"],
        pattern: "/:section/secret",
        patternParts: [":section", "secret"],
        slots: intercepts("/:section/secret"),
      },
    ];
    const matcher = createAppRscRouteMatcher(matcherRoutes);
    const handlerRoutes = new Map<string, TestRoute>([
      ["/feed/secret", createPageRoute({ pattern: "/feed/secret" })],
      [
        "/:section/secret",
        createPageRoute({
          isDynamic: true,
          params: ["section"],
          pattern: "/:section/secret",
          routeSegments: ["[section]", "secret"],
        }),
      ],
    ]);
    const toHandlerMatch = (
      result: { route: { pattern: string }; params: Record<string, string | string[]> } | null,
    ) =>
      result ? { params: result.params, route: handlerRoutes.get(result.route.pattern)! } : null;
    const matchInterceptRoute = vi.fn(
      (pathname: string, sourcePathname: string, interceptionId?: string | null) => {
        const intercept = matcher.findIntercept(pathname, sourcePathname, interceptionId);
        if (!intercept) return null;
        return {
          interceptionSourceIsConcrete: intercept.sourceRouteIsConcrete,
          params: intercept.sourceMatchedParams,
          route: handlerRoutes.get(matcherRoutes[intercept.sourceRouteIndex].pattern)!,
        };
      },
    );
    const dispatchMatchedPage = vi.fn(async () => new Response("secret"));
    const middlewarePaths: string[] = [];
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute,
      matchRequestRoute: (pathname: string) =>
        pathname === "/photos/1"
          ? { params: {}, route: targetRoute }
          : toHandlerMatch(matcher.matchRequestRoute(pathname)),
      matchRoute: (pathname: string) =>
        pathname === "/photos/1"
          ? { params: {}, route: targetRoute }
          : toHandlerMatch(matcher.matchRoute(pathname)),
      middlewareModule: {
        config: { matcher: "/feed/:path*" },
        default(request: NextRequest) {
          middlewarePaths.push(request.nextUrl.pathname);
          return new Response("denied", { status: 401 });
        },
      },
    });

    const direct = await handler(new Request("https://example.test/docs/%66eed/secret"), null);
    const headers = createRscRequestHeaders({ interceptionContext: "/%66eed/secret" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const intercepted = await handler(
      new Request(`https://example.test${rscUrl}`, { headers }),
      null,
    );

    // Both the direct request and the interception context canonicalize the
    // unreserved `%66` to `f`, so both reach the static source and middleware
    // sees the pathname an equality check compares with.
    expect(matchInterceptRoute).toHaveReturnedWith(
      expect.objectContaining({ route: handlerRoutes.get("/feed/secret") }),
    );
    expect(direct.status).toBe(401);
    expect(intercepted.status).toBe(401);
    expect(middlewarePaths).toEqual(["/feed/secret", "/feed/secret"]);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  // A direct request to `/docs/docs/secret` carries the source's leading
  // `docs` segment past basePath; the source pass must not mistake it for one.
  it("keeps a basePath-shaped source segment visible to middleware", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/docs/secret" });
    const dispatchMatchedPage = vi.fn(async () => new Response("secret"));
    const middlewarePaths: string[] = [];
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/docs/secret"
          ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
          : null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
      middlewareModule: {
        config: { matcher: "/docs/:path*" },
        default(request: NextRequest) {
          middlewarePaths.push(request.nextUrl.pathname);
          return new Response("denied", { status: 401 });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/docs/secret" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(401);
    expect(middlewarePaths).toEqual(["/docs/secret"]);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it.each([
    { label: "removes", source: "/feed/secret/", trailingSlash: false, seen: "/feed/secret" },
    { label: "adds", source: "/feed/secret", trailingSlash: true, seen: "/feed/secret/" },
  ])(
    "$label a trailing slash before source middleware, as a direct request's redirect does",
    async ({ source, trailingSlash, seen }) => {
      const targetRoute = createPageRoute({
        pattern: "/photos/1",
        routeSegments: ["photos", "1"],
      });
      const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
      const middlewarePaths: string[] = [];
      const handler = createHandler({
        configHeaders: [],
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === source
            ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
            : null,
        matchRoute: (pathname: string) =>
          pathname === "/photos/1" || pathname === "/photos/1/"
            ? { params: {}, route: targetRoute }
            : null,
        middlewareModule: {
          default(request: NextRequest) {
            if (request.nextUrl.pathname.startsWith("/feed")) {
              middlewarePaths.push(request.nextUrl.pathname);
            }
          },
        },
        trailingSlash,
      });

      const headers = createRscRequestHeaders({ interceptionContext: source });
      const rscUrl = await createRscRequestUrl(
        trailingSlash ? "/docs/photos/1/" : "/docs/photos/1",
        headers,
      );
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(200);
      expect(middlewarePaths).toEqual([seen]);
    },
  );

  it.each([
    { source: "/feed/secret/", trailingSlash: false },
    { source: "/feed/secret", trailingSlash: true },
  ])(
    "keeps the interception source $source as named under skipTrailingSlashRedirect (trailingSlash: $trailingSlash)",
    async ({ source, trailingSlash }) => {
      const targetRoute = createPageRoute({
        pattern: "/photos/1",
        routeSegments: ["photos", "1"],
      });
      const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
      const middlewarePaths: string[] = [];
      const handler = createHandler({
        configHeaders: [],
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === source
            ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
            : null,
        matchRoute: (pathname: string) =>
          pathname === "/photos/1" || pathname === "/photos/1/"
            ? { params: {}, route: targetRoute }
            : null,
        middlewareModule: {
          default(request: NextRequest) {
            if (request.nextUrl.pathname.startsWith("/feed")) {
              middlewarePaths.push(request.nextUrl.pathname);
            }
          },
        },
        skipTrailingSlashRedirect: true,
        trailingSlash,
      });

      const headers = createRscRequestHeaders({ interceptionContext: source });
      const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      // A direct request to the source is not redirected, so middleware
      // authorizes the same spelling.
      expect(response.status).toBe(200);
      expect(middlewarePaths).toEqual([source]);
    },
  );

  it("does not intercept from a source that config redirects", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
    const dispatchMatchedPage = vi.fn(async () => new Response("secret"));
    const handler = createHandler({
      configHeaders: [],
      configRedirects: [{ source: "/feed/secret", destination: "/login", permanent: false }],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed/secret"
          ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
          : null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed/secret" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(404);
    expect(response.headers.get("location")).toBeNull();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it.each([
    { label: "the route it re-resolves to", destination: "/feed", status: 200 },
    { label: "another route", destination: "/admin", status: 404 },
  ])(
    "intercepts from a beforeFiles-rewritten source only at $label",
    async ({ destination, status }) => {
      const targetRoute = createPageRoute({
        pattern: "/photos/1",
        routeSegments: ["photos", "1"],
      });
      const rootRoute = createPageRoute({ pattern: "/", routeSegments: [] });
      const feedRoute = createPageRoute({ pattern: "/feed", routeSegments: ["feed"] });
      const adminRoute = createPageRoute({ pattern: "/admin", routeSegments: ["admin"] });
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [{ source: "/old-feed", destination }],
          afterFiles: [],
          fallback: [],
        },
        dispatchMatchedPage,
        // A root slot accepts any source; `/old-feed` itself has no route.
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/feed"
            ? { interceptionSourceIsConcrete: true, route: feedRoute, params: {} }
            : { interceptionSourceIsConcrete: false, route: rootRoute, params: {} },
        matchRoute: (pathname: string) => {
          if (pathname === "/photos/1") return { params: {}, route: targetRoute };
          if (pathname === "/feed") return { params: {}, route: feedRoute };
          if (pathname === "/admin") return { params: {}, route: adminRoute };
          return null;
        },
      });

      const headers = createRscRequestHeaders({ interceptionContext: "/old-feed" });
      const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(status);
      if (status === 200) {
        expect(dispatchMatchedPage).toHaveBeenCalledWith(
          expect.objectContaining({
            bypassInterceptionContextCache: false,
            interceptionContext: "/feed",
          }),
        );
      } else {
        expect(dispatchMatchedPage).not.toHaveBeenCalled();
      }
    },
  );

  // A direct request to a dynamic route takes afterFiles rules before the route
  // is accepted, so a rule that rewrites the source to a page without the
  // intercept applies to it as a source too. The client then shows that page
  // and sends it as the context, so Next.js renders the target directly. A
  // static route is final before afterFiles, so the rule never applies.
  it.each([
    { label: "a dynamic source", isDynamic: true, interceptionContext: null },
    { label: "a static source", isDynamic: false, interceptionContext: "/members/7" },
  ])("applies afterFiles rewrites to $label", async ({ isDynamic, interceptionContext }) => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({
      isDynamic,
      pattern: "/members/7",
      routeSegments: ["members", "7"],
    });
    const loginRoute = createPageRoute({ pattern: "/login", routeSegments: ["login"] });
    const dispatchMatchedPage = vi.fn(async () => new Response("member"));
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [],
        afterFiles: [{ source: "/members/:id", destination: "/login" }],
        fallback: [],
      },
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/members/7"
          ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
          : null,
      matchRoute: (pathname: string) => {
        if (pathname === "/photos/1") return { params: {}, route: targetRoute };
        if (pathname === "/members/7") return { params: {}, route: sourceRoute };
        if (pathname === "/login") return { params: {}, route: loginRoute };
        return null;
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/members/7" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledOnce();
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        bypassInterceptionContextCache: interceptionContext === null,
        cleanPathname: "/photos/1",
        interceptionContext,
      }),
    );
    if (interceptionContext === null) {
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    }
  });

  // A direct request takes afterFiles rules unless beforeFiles leave it on a
  // static route or a file, and fallback rules when neither matches after
  // those, so a later phase can route a source back to the intercepting source
  // that beforeFiles rewrote it away from. The client then shows the source
  // and sends it as the context, and Next.js intercepts. Where routing ends
  // anywhere else, the target renders directly.
  const toGate = [{ source: "/members/:id", destination: "/gate/:id" }];
  const gateBack = [{ source: "/gate/:id", destination: "/members/:id" }];
  it.each([
    {
      label: "an unmatched path that afterFiles route back",
      afterFiles: gateBack,
      intercepts: true,
    },
    {
      label: "a dynamic route that afterFiles route back",
      gateRoute: "dynamic",
      afterFiles: gateBack,
      intercepts: true,
    },
    {
      label: "a static route that afterFiles would route back",
      gateRoute: "static",
      afterFiles: gateBack,
      intercepts: false,
    },
    { label: "an unmatched path that fallback route back", fallback: gateBack, intercepts: true },
    {
      label: "a dynamic route that fallback would route back",
      gateRoute: "dynamic",
      fallback: gateBack,
      intercepts: false,
    },
    {
      label: "an unmatched path that afterFiles send to another one that fallback route back",
      afterFiles: [{ source: "/gate/:id", destination: "/detour/:id" }],
      fallback: [{ source: "/detour/:id", destination: "/members/:id" }],
      intercepts: true,
    },
    {
      label: "a public file that afterFiles would route back",
      publicFiles: new Set(["/gate/7"]),
      afterFiles: gateBack,
      intercepts: false,
    },
    {
      label: "an unmatched path that afterFiles send to a public file before routing back",
      publicFiles: new Set(["/file/7"]),
      afterFiles: [
        { source: "/gate/:id", destination: "/file/:id" },
        { source: "/file/:id", destination: "/members/:id" },
      ],
      intercepts: false,
    },
    {
      label: "a static Pages page that afterFiles would route back",
      pagesRoute: "static",
      afterFiles: gateBack,
      intercepts: false,
    },
    {
      label: "a dynamic Pages page that afterFiles route back",
      pagesRoute: "dynamic",
      afterFiles: gateBack,
      intercepts: true,
    },
    {
      label: "a dynamic Pages page that fallback would route back",
      pagesRoute: "dynamic",
      fallback: gateBack,
      intercepts: false,
    },
    {
      label: "an unmatched path that afterFiles route back to a static Pages page",
      pagesRoute: "static",
      pagesPathname: "/members/7",
      afterFiles: gateBack,
      intercepts: false,
    },
    {
      label:
        "a path no Pages page owns in an app with a Pages directory that afterFiles route back",
      pagesRoute: "none",
      afterFiles: gateBack,
      intercepts: true,
    },
    // Only its render tells whether the entry serves the path, so the source
    // is refused there, even where a later phase would route it back.
    {
      label:
        "an unmatched path a Pages entry without matchers may serve that afterFiles route back",
      pagesRoute: "indeterminate",
      afterFiles: gateBack,
      intercepts: false,
    },
    {
      label: "an unmatched path a Pages entry without matchers may serve that fallback route back",
      pagesRoute: "indeterminate",
      fallback: gateBack,
      intercepts: false,
    },
    {
      label: "a dynamic route a Pages entry without matchers leaves to the App Router",
      gateRoute: "dynamic",
      pagesRoute: "indeterminate",
      afterFiles: gateBack,
      intercepts: true,
    },
    {
      label: "a metadata route that afterFiles would route back",
      metadataRoute: true,
      afterFiles: gateBack,
      intercepts: false,
    },
    {
      label: "the image endpoint that afterFiles would route back",
      beforeFiles: [{ source: "/members/:id", destination: "/_next/image" }],
      afterFiles: [{ source: "/_next/image", destination: "/members/7" }],
      intercepts: false,
    },
    {
      label: "an unmatched path that fallback rewrites externally",
      fallback: [{ source: "/:path*", destination: "https://legacy.example/:path*" }],
      intercepts: false,
    },
    {
      label: "an external URL",
      beforeFiles: [{ source: "/members/:id", destination: "https://legacy.example/members/:id" }],
      intercepts: false,
    },
    {
      label: "a path whose query keeps afterFiles from routing it back",
      beforeFiles: [{ source: "/members/:id", destination: "/gate/:id?detour=1" }],
      afterFiles: [
        {
          source: "/gate/:id",
          missing: [{ type: "query", key: "detour" }],
          destination: "/members/:id",
        },
      ],
      intercepts: false,
    },
  ] as {
    afterFiles?: NextRewrite[];
    beforeFiles?: NextRewrite[];
    fallback?: NextRewrite[];
    gateRoute?: "dynamic" | "static";
    intercepts: boolean;
    label: string;
    metadataRoute?: boolean;
    pagesPathname?: string;
    pagesRoute?: "dynamic" | "indeterminate" | "none" | "static";
    publicFiles?: Set<string>;
  }[])(
    "replays later rewrite phases for a source beforeFiles send to $label",
    async ({
      afterFiles = [],
      beforeFiles = toGate,
      fallback = [],
      gateRoute,
      intercepts,
      metadataRoute,
      pagesPathname = "/gate/7",
      pagesRoute,
      publicFiles,
    }) => {
      const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
      const sourceRoute = createPageRoute({
        isDynamic: true,
        pattern: "/members/:id",
        routeSegments: ["members", ":id"],
      });
      const gatePageRoute = createPageRoute({
        isDynamic: gateRoute === "dynamic",
        pattern: "/gate/7",
        routeSegments: ["gate", "7"],
      });
      const dispatchMatchedPage = vi.fn(async () => new Response("member"));
      const handler = createHandler({
        configHeaders: [],
        configRewrites: { beforeFiles, afterFiles, fallback },
        dispatchMatchedPage,
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/members/7"
            ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
            : null,
        matchRoute: (pathname: string) => {
          if (pathname === "/photos/1") return { params: {}, route: targetRoute };
          if (pathname === "/members/7") return { params: {}, route: sourceRoute };
          if (pathname === "/gate/7" && gateRoute !== undefined) {
            return { params: {}, route: gatePageRoute };
          }
          return null;
        },
        matchPagesRoute:
          pagesRoute === undefined
            ? undefined
            : async (pathname: string) =>
                pagesRoute === "indeterminate"
                  ? "indeterminate"
                  : pathname === pagesPathname && pagesRoute !== "none"
                    ? { route: { isDynamic: pagesRoute === "dynamic", pattern: pagesPathname } }
                    : null,
        metadataRouteAnswersPath: metadataRoute
          ? (pathname: string) => pathname === "/gate/7"
          : undefined,
        publicFiles,
        renderPagesFallback: pagesRoute === undefined ? undefined : async () => null,
      });

      const headers = createRscRequestHeaders({ interceptionContext: "/members/7" });
      const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(200);
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({
          bypassInterceptionContextCache: !intercepts,
          cleanPathname: "/photos/1",
          interceptionContext: intercepts ? "/members/7" : null,
        }),
      );
    },
  );

  // Next.js serves a generated sitemap only at its children, so a direct
  // request to its base, like one to a child a plain sitemap does not
  // generate, takes the afterFiles rules back to the source.
  it.each([
    {
      label: "a generated sitemap's base",
      destination: "/gate/sitemap.xml",
      generatesSitemaps: true,
      intercepts: true,
    },
    {
      label: "a generated sitemap",
      destination: "/gate/sitemap/0.xml",
      generatesSitemaps: true,
      intercepts: false,
    },
    {
      label: "a sitemap",
      destination: "/gate/sitemap.xml",
      generatesSitemaps: false,
      intercepts: false,
    },
    {
      label: "a sitemap child the sitemap does not generate",
      destination: "/gate/sitemap/0.xml",
      generatesSitemaps: false,
      intercepts: true,
    },
  ])(
    "follows the afterFiles rules for a source beforeFiles send to $label",
    async ({ destination, generatesSitemaps, intercepts }) => {
      const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
      const sourceRoute = createPageRoute({
        isDynamic: true,
        pattern: "/members/:id",
        routeSegments: ["members", ":id"],
      });
      const sitemap = vi.fn(() => []);
      const generateSitemaps = vi.fn(() => [{ id: 0 }]);
      const dispatchMatchedPage = vi.fn(async () => new Response("member"));
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [{ source: "/members/7", destination }],
          afterFiles: [{ source: destination, destination: "/members/7" }],
          fallback: [],
        },
        dispatchMatchedPage,
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/members/7"
            ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
            : null,
        matchRoute: (pathname: string) => {
          if (pathname === "/photos/1") return { params: {}, route: targetRoute };
          if (pathname === "/members/7") return { params: {}, route: sourceRoute };
          return null;
        },
        metadataRoutes: [
          {
            type: "sitemap",
            isDynamic: true,
            filePath: "/tmp/app/gate/sitemap.ts",
            module: generatesSitemaps
              ? { default: sitemap, generateSitemaps }
              : { default: sitemap },
            routePrefix: "/gate",
            routeSegments: ["gate"],
            servedUrl: "/gate/sitemap.xml",
            contentType: "application/xml",
          },
        ],
      });

      const headers = createRscRequestHeaders({ interceptionContext: "/members/7" });
      const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(200);
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({
          bypassInterceptionContextCache: !intercepts,
          cleanPathname: "/photos/1",
          interceptionContext: intercepts ? "/members/7" : null,
        }),
      );
      expect(sitemap).not.toHaveBeenCalled();
      expect(generateSitemaps).not.toHaveBeenCalled();
    },
  );

  // The interception id names the tree of the source the later phase routes
  // back to, so a supplemental refresh renders it.
  it("accepts an interception id from a source afterFiles rewrites route back", async () => {
    const interceptionId = "interception:slot:modal:/members/$d$id:/members/[id]->/photos/:id";
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({
      isDynamic: true,
      pattern: "/members/7",
      routeSegments: ["members", "7"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("member"));
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/members/:id", destination: "/gate/:id" }],
        afterFiles: [{ source: "/gate/:id", destination: "/members/:id" }],
        fallback: [],
      },
      dispatchMatchedPage,
      hasInterceptionId: (requestedId) => requestedId === interceptionId,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/members/7"
          ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
          : null,
      matchRoute: (pathname: string) => {
        if (pathname === "/photos/1") return { params: {}, route: targetRoute };
        if (pathname === "/members/7") return { params: {}, route: sourceRoute };
        return null;
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/members/7", interceptionId });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ cleanPathname: "/photos/1", interceptionContext: "/members/7" }),
    );
  });

  // A supplemental refresh names an intercepted tree the rewritten source
  // never rendered.
  it("rejects an interception id from a source rewritten to a page without the intercept", async () => {
    const interceptionId = "interception:slot:modal:/members/$d$id:/members/[id]->/photos/:id";
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({
      isDynamic: true,
      pattern: "/members/7",
      routeSegments: ["members", "7"],
    });
    const loginRoute = createPageRoute({ pattern: "/login", routeSegments: ["login"] });
    const dispatchMatchedPage = vi.fn(async () => new Response("member"));
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [],
        afterFiles: [{ source: "/members/:id", destination: "/login" }],
        fallback: [],
      },
      dispatchMatchedPage,
      hasInterceptionId: (requestedId) => requestedId === interceptionId,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/members/7"
          ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
          : null,
      matchRoute: (pathname: string) => {
        if (pathname === "/photos/1") return { params: {}, route: targetRoute };
        if (pathname === "/members/7") return { params: {}, route: sourceRoute };
        if (pathname === "/login") return { params: {}, route: loginRoute };
        return null;
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/members/7", interceptionId });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  // The source would render with the destination's search params, which the
  // target request does not carry.
  it.each([
    { phase: "beforeFiles", isDynamic: false },
    { phase: "afterFiles", isDynamic: true },
  ])(
    "does not render an interception source that $phase rewrites add a query to",
    async ({ phase, isDynamic }) => {
      const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
      const sourceRoute = createPageRoute({
        isDynamic,
        pattern: "/members/7",
        routeSegments: ["members", "7"],
      });
      const rewrites = [{ source: "/members/7", destination: "/members/7?view=login" }];
      const dispatchMatchedPage = vi.fn(async () => new Response("member"));
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: phase === "beforeFiles" ? rewrites : [],
          afterFiles: phase === "afterFiles" ? rewrites : [],
          fallback: [],
        },
        dispatchMatchedPage,
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/members/7"
            ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
            : null,
        matchRoute: (pathname: string) => {
          if (pathname === "/photos/1") return { params: {}, route: targetRoute };
          if (pathname === "/members/7") return { params: {}, route: sourceRoute };
          return null;
        },
      });

      const headers = createRscRequestHeaders({ interceptionContext: "/members/7" });
      const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(404);
      expect(dispatchMatchedPage).not.toHaveBeenCalled();
    },
  );

  // Next.js merges each destination's query into the request before the next
  // rule matches, so a later rule's query condition sees it, as it does for
  // the target's own rewrites.
  it("matches later source rewrites against the query an earlier destination adds", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/members/7", routeSegments: ["members", "7"] });
    const loginRoute = createPageRoute({ pattern: "/login", routeSegments: ["login"] });
    const dispatchMatchedPage = vi.fn(async () => new Response("photo"));
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [
          { source: "/members/7", destination: "/members/7?gate=closed" },
          {
            source: "/members/7",
            has: [{ type: "query", key: "gate", value: "closed" }],
            destination: "/login",
          },
        ],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/members/7"
          ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
          : null,
      matchRoute: (pathname: string) => {
        if (pathname === "/photos/1") return { params: {}, route: targetRoute };
        if (pathname === "/members/7") return { params: {}, route: sourceRoute };
        if (pathname === "/login") return { params: {}, route: loginRoute };
        return null;
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/members/7" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ cleanPathname: "/photos/1", interceptionContext: null }),
    );
  });

  // A direct request takes the config rewrites from the destination source
  // middleware rewrote it to, so a rule that routes that destination back to
  // the source renders the source. The client then shows the source and sends
  // it as the context, and Next.js intercepts. Without such a rule the client
  // shows the destination, which does not intercept the target.
  it.each([
    { phase: "beforeFiles", routesBack: true },
    { phase: "afterFiles", routesBack: true },
    { phase: "fallback", routesBack: true },
    { phase: "afterFiles", routesBack: false },
  ])(
    "takes the $phase rules from the destination source middleware rewrites to (routes back: $routesBack)",
    async ({ phase, routesBack }) => {
      const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
      const sourceRoute = createPageRoute({
        isDynamic: true,
        pattern: "/members/:id",
        routeSegments: ["members", ":id"],
      });
      const gateBack = [
        { source: "/gate/:id", destination: routesBack ? "/members/:id" : "/gate" },
      ];
      const dispatchMatchedPage = vi.fn(async () => new Response("member"));
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: phase === "beforeFiles" ? gateBack : [],
          afterFiles: phase === "afterFiles" ? gateBack : [],
          fallback: phase === "fallback" ? gateBack : [],
        },
        dispatchMatchedPage,
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/members/7"
            ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
            : null,
        matchRoute: (pathname: string) => {
          if (pathname === "/photos/1") return { params: {}, route: targetRoute };
          if (pathname === "/members/7") return { params: {}, route: sourceRoute };
          return null;
        },
        async runMiddleware({ cleanPathname }) {
          const rewritten = cleanPathname === "/members/7";
          return {
            kind: "continue",
            cleanPathname: rewritten ? "/gate/7" : cleanPathname,
            rewritten,
            search: rewritten ? "" : null,
          };
        },
      });

      const headers = createRscRequestHeaders({ interceptionContext: "/members/7" });
      const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(200);
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({
          bypassInterceptionContextCache: !routesBack,
          cleanPathname: "/photos/1",
          interceptionContext: routesBack ? "/members/7" : null,
        }),
      );
    },
  );

  // The source renders with the search params the target request carries, so
  // a rewrite whose merged query leaves them exactly as they were, in order,
  // keeps the source. Any other query would render it with different ones.
  it.each([
    {
      label: "a destination query the target carries",
      targetSearch: "?view=login",
      intercepts: true,
    },
    {
      label: "a destination query the target carries after its other params",
      targetSearch: "?a=1&view=login",
      intercepts: true,
    },
    {
      label: "a destination query that moves a param the target carries",
      targetSearch: "?view=login&a=1",
      intercepts: false,
    },
    {
      label: "a middleware query that a later rule restores",
      middlewareSearch: "?view=other",
      targetSearch: "?view=login",
      intercepts: true,
    },
    {
      label: "a middleware query that no rule restores",
      middlewareSearch: "?view=other",
      sourceRuleQuery: "view=else",
      targetSearch: "?view=login",
      intercepts: false,
    },
  ] as {
    intercepts: boolean;
    label: string;
    middlewareSearch?: string;
    sourceRuleQuery?: string;
    targetSearch: string;
  }[])(
    "compares the query the source rewrites leave with the target's for $label",
    async ({ intercepts, middlewareSearch, sourceRuleQuery = "view=other", targetSearch }) => {
      const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
      const sourceRoute = createPageRoute({
        pattern: "/members/7",
        routeSegments: ["members", "7"],
      });
      const dispatchMatchedPage = vi.fn(async () => new Response("member"));
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [
            middlewareSearch === undefined
              ? { source: "/members/7", destination: "/members/7?view=login" }
              : {
                  source: "/members/7",
                  has: [{ type: "query", key: "view", value: sourceRuleQuery.split("=")[1] }],
                  destination: "/members/7?view=login",
                },
          ],
          afterFiles: [],
          fallback: [],
        },
        dispatchMatchedPage,
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/members/7"
            ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
            : null,
        matchRoute: (pathname: string) => {
          if (pathname === "/photos/1") return { params: {}, route: targetRoute };
          if (pathname === "/members/7") return { params: {}, route: sourceRoute };
          return null;
        },
        async runMiddleware({ cleanPathname }) {
          const rewritten = middlewareSearch !== undefined && cleanPathname === "/members/7";
          return {
            kind: "continue",
            cleanPathname,
            rewritten,
            search: rewritten ? middlewareSearch : null,
          };
        },
      });

      const headers = createRscRequestHeaders({ interceptionContext: "/members/7" });
      const rscUrl = await createRscRequestUrl(`/docs/photos/1${targetSearch}`, headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      if (intercepts) {
        expect(response.status).toBe(200);
        expect(dispatchMatchedPage).toHaveBeenCalledWith(
          expect.objectContaining({
            bypassInterceptionContextCache: false,
            cleanPathname: "/photos/1",
            interceptionContext: "/members/7",
          }),
        );
      } else {
        expect(response.status).toBe(404);
        expect(dispatchMatchedPage).not.toHaveBeenCalled();
      }
    },
  );

  // A direct request rebuilds its rewrite context after middleware, so a
  // `Host` that middleware adds selects host-conditioned beforeFiles rules.
  it("applies source beforeFiles rules to a host that source middleware adds", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
    const deniedRoute = createPageRoute({ pattern: "/denied", routeSegments: ["denied"] });
    const dispatchMatchedPage = vi.fn(async () => new Response("secret"));
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [
          {
            source: "/feed/secret",
            destination: "/denied",
            has: [{ type: "host", key: "host", value: "other\\.test" }],
          },
        ],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed/secret"
          ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
          : null,
      matchRoute: (pathname: string) => {
        if (pathname === "/photos/1") return { params: {}, route: targetRoute };
        if (pathname === "/feed/secret") return { params: {}, route: sourceRoute };
        if (pathname === "/denied") return { params: {}, route: deniedRoute };
        return null;
      },
      middlewareModule: {
        default(request: NextRequest) {
          if (request.nextUrl.pathname !== "/feed/secret") {
            return new Response(null, { headers: { "x-middleware-next": "1" } });
          }
          const headers = new Headers(request.headers);
          headers.set("host", "other.test");
          return new Response(null, {
            headers: {
              "x-middleware-next": "1",
              "x-middleware-override-headers": [...headers.keys()].join(","),
              ...Object.fromEntries(
                [...headers].map(([name, value]) => [`x-middleware-request-${name}`, value]),
              ),
            },
          });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed/secret" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    // `/denied` does not intercept the target, so the target renders directly.
    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledOnce();
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ cleanPathname: "/photos/1", interceptionContext: null }),
    );
  });

  it("authorizes a source on the target's route with different params", async () => {
    const feedRoute = createPageRoute({
      isDynamic: true,
      params: ["slug"],
      pattern: "/feed/:slug",
      routeSegments: ["feed", "[slug]"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("secret"));
    const middlewarePaths: string[] = [];
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed/secret"
          ? { interceptionSourceIsConcrete: true, route: feedRoute, params: { slug: "secret" } }
          : null,
      matchRoute: (pathname: string) =>
        pathname.startsWith("/feed/")
          ? { params: { slug: pathname.slice("/feed/".length) }, route: feedRoute }
          : null,
      async runMiddleware({ cleanPathname }) {
        middlewarePaths.push(cleanPathname);
        return cleanPathname === "/feed/secret"
          ? { kind: "response", matched: true, response: new Response("denied", { status: 401 }) }
          : { kind: "continue", cleanPathname, matched: true, rewritten: false, search: null };
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed/secret" });
    const rscUrl = await createRscRequestUrl("/docs/feed/public", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(401);
    expect(middlewarePaths).toEqual(["/feed/public", "/feed/secret"]);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it.each([
    "/feed/..",
    "/feed/%2e%2e",
    "/feed/./secret",
    "/feed//secret",
    "/feed/secret/../../../x",
    "/feed/..\\secret",
    "/feed\\..\\secret",
    "/feed\\secret",
    "/feed/%09../secret",
    "/feed/%0a../secret",
    "/feed/%0d../secret",
    "/feed/%252e%252e/secret",
    // A request URL can never carry these unescaped, so raw matching must not.
    "/feed/café",
    "/feed/{secret}",
    // The client never sends a query or fragment in its context.
    "/feed?x=1",
    "/feed#x",
  ])("renders the target directly for non-canonical interception source %s", async (source) => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({
      isDynamic: true,
      params: ["path"],
      pattern: "/feed/:path*",
      routeSegments: ["feed", "[[...path]]"],
    });
    const matcher = createAppRscRouteMatcher([
      {
        params: ["path"],
        pattern: "/feed/:path*",
        patternParts: ["feed", ":path*"],
        slots: {
          modal: {
            intercepts: [
              {
                sourceMatchPattern: "/feed",
                targetPattern: "/photos/:id",
                interceptLayouts: [],
                page: { default() {} },
                params: ["id"],
              },
            ],
          },
        },
      },
    ]);
    const matchInterceptRoute = vi.fn((pathname: string, sourcePathname: string) => {
      const intercept = matcher.findIntercept(pathname, sourcePathname);
      return intercept ? { route: sourceRoute, params: intercept.sourceMatchedParams } : null;
    });
    const runMiddleware = vi.fn(async ({ cleanPathname }: { cleanPathname: string }) => ({
      kind: "continue" as const,
      cleanPathname,
      rewritten: false,
      search: null,
    }));
    const dispatchMatchedPage = vi.fn(async () => new Response("secret"));
    const handler = createHandler({
      configHeaders: [
        {
          source: "/photos/:path*",
          headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
        },
      ],
      dispatchMatchedPage,
      matchInterceptRoute,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
      runMiddleware,
    });

    const headers = createRscRequestHeaders({ interceptionContext: source });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("secret");
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(runMiddleware.mock.calls.map(([{ cleanPathname }]) => cleanPathname)).toEqual([
      "/photos/1",
    ]);
    expect(matchInterceptRoute).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).toHaveBeenCalledTimes(1);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        bypassInterceptionContextCache: true,
        interceptionContext: null,
        route: targetRoute,
      }),
    );
  });

  it("applies the target's own redirects for a non-canonical interception source", async () => {
    const handler = createHandler({
      configHeaders: [],
      configRedirects: [{ source: "/photos/:id", destination: "/viewer/:id", permanent: false }],
    });
    const headers = createRscRequestHeaders({ interceptionContext: "/feed/.." });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain("/docs/viewer/1");
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
  });

  it("renders the target directly for a context containing a raw query delimiter", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const matchInterceptRoute = vi.fn(() => ({ route: createPageRoute(), params: {} }));
    const dispatchMatchedPage = vi.fn(async () => new Response("secret"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/admin?bypass" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(matchInterceptRoute).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ interceptionContext: null, route: targetRoute }),
    );
  });

  it("renders the target directly for a malformed encoded interception source", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
    const dispatchMatchedPage = vi.fn(async () => new Response("secret"));
    const middlewarePaths: string[] = [];
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed/%" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
      middlewareModule: {
        default(request: NextRequest) {
          middlewarePaths.push(request.nextUrl.pathname);
          return new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed/%" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(middlewarePaths).toEqual(["/photos/1"]);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ interceptionContext: null, route: targetRoute }),
    );
  });

  describe.each([
    ["one that fails canonical decoding", "/feed/%"],
    ["a malformed one", "feed"],
    ["a canonical one that names no source", "/feed"],
  ])("an unverified interception context, %s", (_label, interceptionContext) => {
    const dispatchWithContext = async (
      pathname: string,
      overrides: Partial<HandlerOptions>,
    ): Promise<Parameters<DispatchAppWorkerResponseStage>> => {
      const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
        async () =>
          new Response("stage", { headers: { "Cache-Control": "public, s-maxage=3600" } }),
      );
      const handler = createHandler({ configHeaders: [], ...overrides });
      const headers = createRscRequestHeaders({ interceptionContext });
      const rscUrl = await createRscRequestUrl(pathname, headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
        false,
        dispatchResponseStage,
      );
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(dispatchResponseStage).toHaveBeenCalledOnce();
      return dispatchResponseStage.mock.calls[0]!;
    };

    it("keeps an App page out of the shared response stage", async () => {
      const route = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
      const matchRoute = (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route } : null;
      const [, props, dispatchOptions] = await dispatchWithContext("/docs/photos/1", {
        matchRequestRoute: matchRoute,
        matchRoute,
      });

      expect(props).toMatchObject({ kind: "app-page", bypassInterceptionContextCache: true });
      expect(dispatchOptions).toEqual({ cache: "bypass" });
    });

    it("keeps a Route Handler out of the shared response stage", async () => {
      const route = createPageRoute({
        __loadPage: undefined,
        __loadRouteHandler() {},
        page: null,
        pattern: "/route",
        routeHandler: { GET: () => new Response("get") },
        routeSegments: ["route"],
      });
      const matchRoute = (pathname: string) =>
        pathname === "/route" ? { params: {}, route } : null;
      const [, props, dispatchOptions] = await dispatchWithContext("/docs/route", {
        matchRequestRoute: matchRoute,
        matchRoute,
      });

      expect(props).toMatchObject({
        kind: "app-route-handler",
        bypassInterceptionContextCache: true,
      });
      expect(dispatchOptions).toEqual({ cache: "bypass" });
    });

    it("keeps a metadata route out of the shared response stage", async () => {
      const [, props, dispatchOptions] = await dispatchWithContext("/docs/robots.txt", {
        isMetadataRoute: (pathname) => pathname === "/robots.txt",
        matchRequestRoute: () => null,
        matchRoute: () => null,
      });

      expect(props).toMatchObject({ kind: "app-metadata" });
      expect(dispatchOptions).toEqual({ cache: "bypass" });
    });

    it("keeps an unmatched route's not-found page out of the shared response stage", async () => {
      const [, props, dispatchOptions] = await dispatchWithContext("/docs/missing", {
        matchRequestRoute: () => null,
        matchRoute: () => null,
      });

      expect(props).toMatchObject({ kind: "app-not-found" });
      expect(dispatchOptions).toEqual({ cache: "bypass" });
    });

    it("keeps a hybrid Pages page out of the shared response stage", async () => {
      const [, props, dispatchOptions] = await dispatchWithContext("/docs/pages", {
        matchRequestRoute: () => null,
        matchRoute: () => null,
        renderPagesFallback: async (options) =>
          options.dispatchPagesResponseStage?.(options.request, "page", "static") ?? null,
      });

      expect(props).toMatchObject({
        kind: "hybrid-pages",
        isRscRequest: true,
      });
      expect(dispatchOptions).toEqual({ cache: "bypass" });
    });
  });

  it("passes the raw interception source to the one-decode route matcher", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const matchInterceptRoute = vi.fn(() => null);
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/%2561dmin" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(matchInterceptRoute).toHaveBeenCalledWith("/photos/1", "/%2561dmin", null);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ interceptionContext: "/%2561dmin" }),
    );
  });

  it("bypasses shared caches for an unverified canonical interception context", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const matchInterceptRoute = vi.fn(() => null);
    const dispatchMatchedPage = vi.fn(
      async () =>
        new Response("page", {
          headers: { "Cache-Control": "public, max-age=3600" },
        }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
    });
    const headers = createRscRequestHeaders({ interceptionContext: "/attacker-selected" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ bypassInterceptionContextCache: true }),
    );
  });

  it("marks early redirects for unverified canonical interception contexts no-store", async () => {
    const handler = createHandler({
      configHeaders: [
        {
          source: "/photos/:path*",
          headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
        },
      ],
      configRedirects: [{ source: "/photos/:id", destination: "/viewer/:id", permanent: false }],
    });
    const headers = createRscRequestHeaders({ interceptionContext: "/attacker-selected" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain("/docs/viewer/1");
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
  });

  it("bypasses shared caches when interception-context normalization drops a raw value", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const dispatchMatchedPage = vi.fn(
      async () =>
        new Response("page", {
          headers: { "Cache-Control": "public, max-age=3600" },
        }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
    });
    const headers = createRscRequestHeaders({ interceptionContext: "not-a-path" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        bypassInterceptionContextCache: true,
        interceptionContext: null,
      }),
    );
  });

  it("keeps verified canonical interception contexts cacheable", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed", routeSegments: ["feed"] });
    const dispatchMatchedPage = vi.fn(
      async () =>
        new Response("page", {
          headers: { "Cache-Control": "public, max-age=3600" },
        }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) => {
        if (pathname === "/photos/1") return { params: {}, route: targetRoute };
        if (pathname === "/feed") return { params: {}, route: sourceRoute };
        return null;
      },
    });
    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ bypassInterceptionContextCache: false }),
    );
  });

  it.each([
    {
      expectedBypass: false,
      expectedCacheControl: "public, max-age=3600",
      label: "canonical target",
      targetPathname: "/photos/1",
    },
    {
      expectedBypass: true,
      expectedCacheControl: "no-store",
      label: "normalized target alias",
      targetPathname: "/photo%21s/1",
    },
  ])(
    "applies the expected cache policy to a verified interception-only $label",
    async ({ expectedBypass, expectedCacheControl, targetPathname }) => {
      const sourceRoute = createPageRoute({ pattern: "/feed", routeSegments: ["feed"] });
      const dispatchMatchedPage = vi.fn(
        async () =>
          new Response("page", {
            headers: { "Cache-Control": "public, max-age=3600" },
          }),
      );
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/feed"
            ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
            : null,
        matchRequestRoute: () => null,
        matchRoute: (pathname) =>
          pathname === "/feed" ? { params: {}, route: sourceRoute } : null,
      });
      const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
      const rscUrl = await createRscRequestUrl(`/docs${targetPathname}`, headers);

      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain(expectedCacheControl);
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({
          bypassInterceptionContextCache: expectedBypass,
          route: sourceRoute,
        }),
      );
    },
  );

  // A direct request to a nonexistent descendant renders no source tree, so
  // neither does interception: the target renders as a direct request.
  it("does not intercept from a nonexistent interception descendant", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed", routeSegments: ["feed"] });
    const matcher = createAppRscRouteMatcher([
      {
        params: [],
        pattern: "/feed",
        patternParts: ["feed"],
        slots: {
          modal: {
            intercepts: [
              {
                sourceMatchPattern: "/feed",
                targetPattern: "/photos/:id",
                interceptLayouts: [],
                page: { default() {} },
                params: ["id"],
              },
            ],
          },
        },
      },
    ]);
    const dispatchMatchedPage = vi.fn(
      async () =>
        new Response("page", {
          headers: { "Cache-Control": "public, max-age=3600" },
        }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute(pathname, sourcePathname) {
        const intercept = matcher.findIntercept(pathname, sourcePathname);
        return intercept
          ? {
              interceptionSourceIsConcrete: intercept.sourceRouteIsConcrete,
              route: sourceRoute,
              params: intercept.sourceMatchedParams,
            }
          : null;
      },
      matchRoute(pathname) {
        if (pathname === "/photos/1") return { params: {}, route: targetRoute };
        if (pathname === "/feed") return { params: {}, route: sourceRoute };
        return null;
      },
    });
    const headers = createRscRequestHeaders({ interceptionContext: "/feed/attacker-selected" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        bypassInterceptionContextCache: true,
        interceptionContext: null,
        route: targetRoute,
      }),
    );
  });

  it("rejects unverified interception ids before page dispatch or shared caching", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const matchInterceptRoute = vi.fn(() => null);
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [
        {
          source: "/photos/:path*",
          headers: [
            { key: "Cache-Control", value: "public, max-age=3600" },
            { key: "X-Security-Test", value: "preserved" },
          ],
        },
      ],
      dispatchMatchedPage,
      hasInterceptionId: () => false,
      matchInterceptRoute,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
    });

    const headers = createRscRequestHeaders({
      interceptionContext: "/feed",
      interceptionId: "interception:attacker-selected",
    });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(response.headers.get("x-security-test")).toBe("preserved");
    expect(matchInterceptRoute).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("canonicalizes selector hashes before permanent config redirects", async () => {
    const interceptionId = "interception:slot:modal:/feed:/feed->/photos/:id";
    const handler = createHandler({
      configHeaders: [],
      configRedirects: [
        {
          source: "/photos/:id",
          destination: "/viewer/:id",
          permanent: true,
        },
      ],
      hasInterceptionId: (requestedId) => requestedId === interceptionId,
    });
    const headers = createRscRequestHeaders({
      interceptionContext: "/feed",
      interceptionId,
    });
    const currentHash = await computeRscCacheBustingSearchParam(headers);
    // Hash produced before X-Vinext-Interception-Id became a positional input.
    const previousHash = "xut9sI3k0WVES6tW";

    const response = await handler(
      new Request(`https://example.test/docs/photos/1?_rsc=${previousHash}`, { headers }),
      null,
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`/docs/photos/1?_rsc=${currentHash}`);
  });

  it("rejects unknown interception ids before middleware can respond", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const matchInterceptRoute = vi.fn(() => null);
    const handler = createHandler({
      configHeaders: [
        {
          source: "/photos/:path*",
          headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
        },
      ],
      dispatchMatchedPage,
      hasInterceptionId: () => false,
      matchInterceptRoute,
      async runMiddleware() {
        return {
          kind: "response",
          response: new Response("middleware", {
            headers: { "Cache-Control": "public, max-age=3600" },
          }),
        };
      },
    });

    const headers = createRscRequestHeaders({
      interceptionContext: "/feed",
      interceptionId: "interception:attacker-selected",
    });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(matchInterceptRoute).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("does not cache middleware responses when graph ownership is not target-specific", async () => {
    const interceptionId = "interception:slot:modal:/feed:/feed->/photos/:id";
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      hasInterceptionId: (requestedId) => requestedId === interceptionId,
      async runMiddleware() {
        return {
          kind: "response",
          response: new Response("middleware", {
            status: 400,
            headers: { "Cache-Control": "public, max-age=3600" },
          }),
        };
      },
    });

    const headers = createRscRequestHeaders({
      interceptionContext: "/feed",
      interceptionId,
    });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(400);
    expect(await response.text()).toBe("middleware");
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("preserves cacheable middleware responses after exact interception proof", async () => {
    const interceptionId = "interception:slot:modal:/feed:/feed->/photos/:id";
    const sourceRoute = createPageRoute({ pattern: "/feed", routeSegments: ["feed"] });
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      hasInterceptionId: (requestedId) => requestedId === interceptionId,
      matchInterceptRoute: (_pathname, sourcePathname, requestedId) =>
        sourcePathname === "/feed" && requestedId === interceptionId
          ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
          : null,
      async runMiddleware() {
        return {
          kind: "response",
          response: new Response("middleware", {
            status: 400,
            headers: { "Cache-Control": "public, max-age=3600" },
          }),
        };
      },
    });

    const headers = createRscRequestHeaders({
      interceptionContext: "/feed",
      interceptionId,
    });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(400);
    expect(await response.text()).toBe("middleware");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("forces malformed interception contexts paired with an id to no-store", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      hasInterceptionId: () => true,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1"
          ? {
              params: {},
              route: createPageRoute({
                pattern: "/photos/1",
                routeSegments: ["photos", "1"],
              }),
            }
          : null,
    });
    const headers = createRscRequestHeaders({
      interceptionContext: "/feed/%GG",
      interceptionId: "interception:slot:modal:/feed:/feed->/photos/:id",
    });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("rejects interception ids without a source context", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const matchInterceptRoute = vi.fn(() => null);
    const handler = createHandler({
      dispatchMatchedPage,
      hasInterceptionId: () => true,
      matchInterceptRoute,
    });
    const headers = createRscRequestHeaders({
      interceptionId: "interception:slot:modal:/feed:/feed->/photos/:id",
    });
    const rscUrl = await createRscRequestUrl("/docs/about", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(matchInterceptRoute).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it.each(["POST", "PUT"])(
    "rejects interception ids on %s requests before action or route dispatch",
    async (method) => {
      const interceptionId = "interception:slot:modal:/feed:/feed->/photos/:id";
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const dispatchMatchedRouteHandler = vi.fn(async () => new Response("route"));
      const handleServerActionRequest = vi.fn(async () => new Response("action"));
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        dispatchMatchedRouteHandler,
        handleServerActionRequest,
        hasInterceptionId: (requestedId) => requestedId === interceptionId,
      });
      const headers = createRscRequestHeaders({
        interceptionContext: "/feed",
        interceptionId,
      });
      const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);

      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers, method }),
        null,
      );

      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(handleServerActionRequest).not.toHaveBeenCalled();
      expect(dispatchMatchedRouteHandler).not.toHaveBeenCalled();
      expect(dispatchMatchedPage).not.toHaveBeenCalled();
    },
  );

  it("allows an exact graph-owned interception id", async () => {
    const sourceRoute = createPageRoute({ pattern: "/feed", routeSegments: ["feed"] });
    const interceptionId = "interception:slot:modal:/feed:/feed->/photos/:id";
    const dispatchMatchedPage = vi.fn(async () => new Response("intercepted"));
    const matchInterceptRoute = vi.fn(
      (_pathname: string, _sourcePathname: string, requestedId?: string | null) =>
        requestedId === interceptionId
          ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
          : null,
    );
    const handler = createHandler({
      configHeaders: [
        {
          source: "/photos/:path*",
          headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
        },
      ],
      dispatchMatchedPage,
      hasInterceptionId: (requestedId) => requestedId === interceptionId,
      matchInterceptRoute,
      matchRoute: () => null,
    });
    const headers = createRscRequestHeaders({
      interceptionContext: "/feed",
      interceptionId,
    });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("intercepted");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ interceptionContext: "/feed", interceptionId }),
    );
  });

  it("keeps raw-encoded dynamic source params in concrete interception proof", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({
      isDynamic: true,
      params: ["slug"],
      pattern: "/feed/:slug",
      routeSegments: ["feed", "[slug]"],
    });
    const matcher = createAppRscRouteMatcher([
      {
        params: ["slug"],
        pattern: "/feed/:slug",
        patternParts: ["feed", ":slug"],
        slots: {
          modal: {
            id: "slot:modal:/feed/:slug",
            intercepts: [
              {
                sourceMatchPattern: "/feed/:slug",
                targetPattern: "/photos/:id",
                interceptLayouts: [],
                page: { default() {} },
                params: ["id"],
              },
            ],
          },
        },
      },
    ]);
    const sourceContext = "/feed/%2561";
    const initialIntercept = matcher.findIntercept("/photos/1", sourceContext);
    expect(initialIntercept).toMatchObject({
      sourceMatchedParams: { slug: "%2561" },
      sourceRouteIsConcrete: true,
    });
    const interceptionId = initialIntercept!.interceptionId;
    expect(interceptionId).not.toBeNull();
    const dispatchMatchedPage = vi.fn(
      async () =>
        new Response("page", {
          headers: { "Cache-Control": "public, max-age=3600" },
        }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      hasInterceptionId: (requestedId) => matcher.hasInterceptionId(requestedId),
      matchInterceptRoute(pathname, sourcePathname, requestedId) {
        const intercept = matcher.findIntercept(pathname, sourcePathname, requestedId);
        return intercept
          ? {
              interceptionSourceIsConcrete: intercept.sourceRouteIsConcrete,
              route: sourceRoute,
              params: intercept.sourceMatchedParams,
            }
          : null;
      },
      matchRoute: (pathname) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
    });
    const headers = createRscRequestHeaders({
      interceptionContext: sourceContext,
      interceptionId,
    });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        bypassInterceptionContextCache: false,
        interceptionId,
      }),
    );
  });

  it("marks malformed interception ids non-cacheable", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({ dispatchMatchedPage });
    const headers = createRscRequestHeaders();
    headers.set(VINEXT_INTERCEPTION_ID_HEADER, "attacker-selected");
    const response = await handler(
      new Request("https://example.test/docs/about?_rsc=invalid", { headers }),
      null,
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("passes the raw interception source to Server Action dispatch", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const handleServerActionRequest = vi.fn(async () => new Response("action"));
    const handler = createHandler({
      configHeaders: [],
      handleServerActionRequest,
      matchInterceptRoute: () => null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/%2561dmin" });
    headers.set("content-type", "text/plain");
    headers.set("next-action", "interception-action");
    const response = await handler(
      new Request("https://example.test/docs/photos/1", {
        body: "action-body",
        headers,
        method: "POST",
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(handleServerActionRequest).toHaveBeenCalledWith(
      expect.objectContaining({ interceptionContext: "/%2561dmin" }),
    );
  });

  it("authorizes the interception source with the target's resolved query", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed" });
    const middlewareRequests: Array<[string, string]> = [];
    const dispatchMatchedPage = vi.fn(
      async ({ searchParams }: { searchParams: URLSearchParams }) =>
        new Response(searchParams.get("view") ?? "missing"),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
      async runMiddleware({ cleanPathname, request }) {
        middlewareRequests.push([cleanPathname, new URL(request.url).search]);
        return {
          kind: "continue",
          cleanPathname,
          rewritten: cleanPathname === "/photos/1",
          search: cleanPathname === "/photos/1" ? "?view=private" : null,
        };
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1?view=public", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("private");
    expect(middlewareRequests).toEqual([
      ["/photos/1", "?view=public"],
      ["/feed", "?view=private"],
    ]);
  });

  it("tests a default-locale root interception source with its restored slash", async () => {
    // A direct request for `/` is tested as `/en/`, so a slash-ending matcher
    // runs middleware for it. The source must match the same.
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/", routeSegments: [] });
    const dispatchMatchedPage = vi.fn(async () => new Response("source"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      i18nConfig: { defaultLocale: "en", locales: ["en", "fr"] },
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1/" ? { params: {}, route: targetRoute } : null,
      middlewareModule: {
        config: { matcher: [{ locale: false, source: "/en/" }] },
        default: () => new Response("denied", { status: 401 }),
      },
      trailingSlash: true,
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1/", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(401);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("releases a streamed body when source middleware ends the request", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed", routeSegments: ["feed"] });
    const handleServerActionRequest = vi.fn(async () => new Response("action"));
    let resolveCancelled!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      resolveCancelled = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("upload"));
      },
      cancel() {
        resolveCancelled();
      },
    });
    const handler = createHandler({
      configHeaders: [],
      handleServerActionRequest,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed/" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1/" ? { params: {}, route: targetRoute } : null,
      middlewareModule: {
        config: { matcher: ["/feed/"] },
        default: () => new Response("denied", { status: 401 }),
      },
      trailingSlash: true,
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed/" });
    headers.set("content-type", "text/plain");
    headers.set("next-action", "interception-action");
    const init: RequestInit = { body, headers, method: "POST" };
    Object.defineProperty(init, "duplex", { value: "half" });
    const response = await handler(new Request("https://example.test/docs/photos/1/", init), null);

    expect(response.status).toBe(401);
    expect(handleServerActionRequest).not.toHaveBeenCalled();
    await expect(
      Promise.race([
        cancelled.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 500)),
      ]),
    ).resolves.toBe(true);
  });

  it("authorizes an intercepted Server Action source with the resolved query", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed" });
    const middlewareRequests: Array<[string, string]> = [];
    const handleServerActionRequest = vi.fn(
      async ({ searchParams }: { searchParams: URLSearchParams }) =>
        new Response(searchParams.get("view") ?? "missing"),
    );
    const handler = createHandler({
      configHeaders: [],
      handleServerActionRequest,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
      async runMiddleware({ cleanPathname, request }) {
        middlewareRequests.push([cleanPathname, new URL(request.url).search]);
        return {
          kind: "continue",
          cleanPathname,
          rewritten: cleanPathname === "/photos/1",
          search: cleanPathname === "/photos/1" ? "?view=private" : null,
        };
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    headers.set("content-type", "text/plain");
    headers.set("next-action", "interception-action");
    const response = await handler(
      new Request("https://example.test/docs/photos/1?view=public", {
        body: "action-body",
        headers,
        method: "POST",
      }),
      null,
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("private");
    expect(middlewareRequests).toEqual([
      ["/photos/1", "?view=public"],
      ["/feed", "?view=private"],
    ]);
  });

  it("does not pass an unauthorized interception source to a non-RSC Server Action", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
    const middlewarePaths: string[] = [];
    const handleServerActionRequest = vi.fn(async () => new Response("action"));
    const handler = createHandler({
      configHeaders: [],
      handleServerActionRequest,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed/secret" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
      middlewareModule: {
        default(request: NextRequest) {
          middlewarePaths.push(request.nextUrl.pathname);
          if (request.nextUrl.pathname.startsWith("/feed")) {
            return new Response("denied", { status: 401 });
          }
          return undefined;
        },
      },
    });

    const response = await handler(
      new Request("https://example.test/docs/photos/1", {
        body: "[]",
        headers: {
          "content-type": "text/plain",
          "next-action": "interception-action",
          "x-vinext-interception-context": "/feed/secret",
        },
        method: "POST",
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(middlewarePaths).toEqual(["/photos/1"]);
    expect(handleServerActionRequest).toHaveBeenCalledWith(
      expect.objectContaining({ interceptionContext: null, isRscRequest: false }),
    );
  });

  it("does not replay a forwarded target middleware result for the interception source", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
    const dispatchMatchedPage = vi.fn(async () => new Response("secret"));
    const middlewarePaths: string[] = [];
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed/secret" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
      middlewareModule: {
        default(request: NextRequest) {
          middlewarePaths.push(request.nextUrl.pathname);
          return new Response("denied", { status: 401 });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed/secret" });
    headers.set(VINEXT_MW_CTX_HEADER, sealedForwardedContext({ h: [["x-mw-target", "1"]] }));
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(401);
    expect(middlewarePaths).toEqual(["/feed/secret"]);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  // Next.js implements interception as a generated rewrite whose destination is
  // the intercepting route, so middleware rewriting the source away never
  // renders the source tree. The client shows the page middleware rewrote to
  // and sends it as the context, so when that page does not intercept the
  // target, the target renders directly.
  // Ref: Next.js test/e2e/app-dir/interception-middleware-rewrite/
  // https://github.com/vercel/next.js/tree/canary/test/e2e/app-dir/interception-middleware-rewrite
  it.each(["/login", "/login?from=feed"])(
    "renders the target directly when middleware rewrites the source to %s",
    async (destination) => {
      const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
      const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
      const loginRoute = createPageRoute({ pattern: "/login", routeSegments: ["login"] });
      const dispatchMatchedPage = vi.fn(async () => new Response("photo"));
      const middlewarePaths: string[] = [];
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/feed/secret"
            ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
            : null,
        matchRoute(pathname: string) {
          if (pathname === "/photos/1") return { params: {}, route: targetRoute };
          if (pathname === "/feed/secret") return { params: {}, route: sourceRoute };
          if (pathname === "/login") return { params: {}, route: loginRoute };
          return null;
        },
        middlewareModule: {
          default(request: NextRequest) {
            middlewarePaths.push(request.nextUrl.pathname);
            return request.nextUrl.pathname === "/feed/secret"
              ? new Response(null, {
                  headers: {
                    "x-middleware-rewrite": `https://example.test/docs${destination}`,
                  },
                })
              : new Response(null, { headers: { "x-middleware-next": "1" } });
          },
        },
      });

      const headers = createRscRequestHeaders({ interceptionContext: "/feed/secret" });
      const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe("photo");
      expect(middlewarePaths).toEqual(["/photos/1", "/feed/secret"]);
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({
          bypassInterceptionContextCache: true,
          cleanPathname: "/photos/1",
          interceptionContext: null,
        }),
      );
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    },
  );

  // A Server Action rerenders the page it was posted to, as Next.js does with
  // the context the client sends.
  it("dispatches a Server Action without a source that middleware rewrites to a page without the intercept", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
    const loginRoute = createPageRoute({ pattern: "/login", routeSegments: ["login"] });
    const handleServerActionRequest = vi.fn(async () => new Response("action"));
    const handler = createHandler({
      configHeaders: [],
      handleServerActionRequest,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed/secret"
          ? { interceptionSourceIsConcrete: true, route: sourceRoute, params: {} }
          : null,
      matchRoute(pathname: string) {
        if (pathname === "/photos/1") return { params: {}, route: targetRoute };
        if (pathname === "/feed/secret") return { params: {}, route: sourceRoute };
        if (pathname === "/login") return { params: {}, route: loginRoute };
        return null;
      },
      middlewareModule: {
        default(request: NextRequest) {
          return request.nextUrl.pathname === "/feed/secret"
            ? new Response(null, {
                headers: { "x-middleware-rewrite": "https://example.test/docs/login" },
              })
            : new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed/secret" });
    headers.set("content-type", "text/plain");
    headers.set("next-action", "interception-action");
    const response = await handler(
      new Request("https://example.test/docs/photos/1", { body: "[]", headers, method: "POST" }),
      null,
    );

    expect(response.status).toBe(200);
    expect(handleServerActionRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "interception-action",
        interceptionContext: null,
        isRscRequest: true,
      }),
    );
  });

  it("forwards RSC cache-busting params when source middleware rewrites externally", async () => {
    // Combines the Next.js interception + middleware and middleware RSC
    // external-rewrite contracts for vinext's additional source authorization pass:
    // https://github.com/vercel/next.js/tree/canary/test/e2e/app-dir/interception-middleware-rewrite
    // https://github.com/vercel/next.js/tree/canary/test/e2e/app-dir/middleware-rsc-external-rewrite
    const receivedUrls: string[] = [];
    const server = createServer((req, res) => {
      receivedUrls.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("upstream");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const upstreamUrl = `http://127.0.0.1:${address.port}/proxy`;

    try {
      const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
      const sourceRoute = createPageRoute({ pattern: "/feed" });
      const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
      const rscUrl = await createRscRequestUrl("/docs/photos/1?tab=latest", headers);
      const handler = createHandler({
        configHeaders: [],
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/feed" ? { route: sourceRoute, params: {} } : null,
        matchRoute: (pathname: string) =>
          pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
        middlewareModule: {
          default(request: NextRequest) {
            return request.nextUrl.pathname === "/feed"
              ? new Response(null, { headers: { "x-middleware-rewrite": upstreamUrl } })
              : new Response(null, { headers: { "x-middleware-next": "1" } });
          },
        },
      });

      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(200);
      expect(receivedUrls).toHaveLength(1);
      const forwardedUrl = new URL(`http://vinext.local${receivedUrls[0]}`);
      expect(forwardedUrl.searchParams.has(VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM)).toBe(true);
      expect(forwardedUrl.searchParams.get("tab")).toBe("latest");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not promote an interception-only source that middleware rewrites away", async () => {
    const sourceRoute = createPageRoute({ pattern: "/feed/secret" });
    const dispatchMatchedPage = vi.fn(async () => new Response("secret"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed/secret" ? { route: sourceRoute, params: {} } : null,
      matchRoute: () => null,
      middlewareModule: {
        default(request: NextRequest) {
          return request.nextUrl.pathname === "/feed/secret"
            ? new Response(null, {
                headers: {
                  "x-middleware-rewrite": "https://example.test/docs/login",
                },
              })
            : new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed/secret" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(404);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("does not render an interception source when middleware rewrites only its query", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed" });
    const dispatchMatchedPage = vi.fn(async () => new Response("secret"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed" ? { route: sourceRoute, params: {} } : null,
      matchRoute(pathname: string) {
        if (pathname === "/photos/1") return { params: {}, route: targetRoute };
        if (pathname === "/feed") return { params: {}, route: sourceRoute };
        return null;
      },
      middlewareModule: {
        default(request: NextRequest) {
          return request.nextUrl.pathname === "/feed"
            ? new Response(null, {
                headers: {
                  "x-middleware-rewrite": "https://example.test/docs/feed?view=login",
                },
              })
            : new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1?view=secret", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(404);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("allows an identity rewrite that keeps the authorized source request unchanged", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed" });
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed" ? { route: sourceRoute, params: {} } : null,
      matchRoute(pathname: string) {
        if (pathname === "/photos/1") return { params: {}, route: targetRoute };
        if (pathname === "/feed") return { params: {}, route: sourceRoute };
        return null;
      },
      middlewareModule: {
        default(request: NextRequest) {
          return request.nextUrl.pathname === "/feed"
            ? new Response(null, {
                headers: {
                  "x-middleware-rewrite": "https://example.test/docs/feed?tab=comments",
                },
              })
            : new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1?tab=comments", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledOnce();
  });

  it("allows a source rewrite that resolves to the selected route and params", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({
      pattern: "/:locale/feed",
      routeSegments: ["[locale]", "feed"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed" ? { route: sourceRoute, params: { locale: "en" } } : null,
      matchRoute(pathname: string) {
        if (pathname === "/photos/1") {
          return { params: {} as Record<string, string | string[]>, route: targetRoute };
        }
        if (pathname === "/en/feed") {
          return {
            params: { locale: "en" } as Record<string, string | string[]>,
            route: sourceRoute,
          };
        }
        return null;
      },
      middlewareModule: {
        default(request: NextRequest) {
          return request.nextUrl.pathname === "/feed"
            ? new Response(null, {
                headers: { "x-middleware-rewrite": "https://example.test/docs/en/feed" },
              })
            : new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledOnce();
  });

  // With an unprefixed default locale, the client sends the public source
  // pathname `/feed`, which the route matcher also resolves to `/[locale]`
  // itself (locale "feed"). The source middleware rewrites it to `/en/feed`,
  // the route the source actually renders, so the interception is resolved
  // again from that rewritten source instead of failing closed.
  // Extends Next.js: test/e2e/app-dir/interception-dynamic-segment-middleware/
  it("re-resolves the interception source from a locale rewrite of a nested source", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const localeRootRoute = createPageRoute({ pattern: "/:locale", routeSegments: ["[locale]"] });
    const feedRoute = createPageRoute({
      pattern: "/:locale/feed",
      routeSegments: ["[locale]", "feed"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const interceptSources: (string | null | undefined)[] = [];
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) => {
        interceptSources.push(sourcePathname);
        if (sourcePathname === "/feed") {
          return { route: localeRootRoute, params: { locale: "feed" } };
        }
        if (sourcePathname === "/en/feed") {
          return { route: feedRoute, params: { locale: "en" } };
        }
        return null;
      },
      matchRoute(pathname: string) {
        if (pathname === "/photos/1") {
          return { params: {} as Record<string, string | string[]>, route: targetRoute };
        }
        if (pathname === "/en/feed") {
          return {
            params: { locale: "en" } as Record<string, string | string[]>,
            route: feedRoute,
          };
        }
        return null;
      },
      middlewareModule: {
        default(request: NextRequest) {
          return request.nextUrl.pathname === "/feed"
            ? new Response(null, {
                headers: { "x-middleware-rewrite": "https://example.test/docs/en/feed" },
              })
            : new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledOnce();
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ interceptionContext: "/en/feed" }),
    );
    expect(interceptSources).toContain("/en/feed");
  });

  // https://github.com/cloudflare/vinext/issues/4397: the client names the
  // source `/ja/tips` by its matched route pathname, as Next.js does with
  // `Next-Url`, because the public `/tips` does not match `/[locale]/tips`.
  // Middleware redirects that internal spelling to `/tips`, which rewrites back
  // to the same source. Next.js runs no middleware for the source and opens the
  // modal. vinext follows one such redirect and authorizes its target as a
  // direct request to it; anything it cannot follow keeps middleware's response.
  // Ported from cloudflare/vinext#4403 (james-elicx).
  describe("an interception source that middleware redirects", () => {
    type RedirectCase = {
      configRedirects?: TestHandlerOptions["configRedirects"];
      location?: (sourceUrl: URL) => string;
      redirectHeaders?: Record<string, string>;
      redirectStatus?: number;
      // Sends the request as an intercepted Server Action POST.
      serverAction?: boolean;
      // A query target middleware rewrites the target request to.
      targetQuery?: string;
      // Middleware's answer for the redirect target `/tips`.
      followed?: "rewrite" | "rewrite-elsewhere" | "rewrite-other-locale" | "next" | "redirect";
      trailingSlash?: boolean;
    };

    async function requestFromRedirectedSource({
      configRedirects = [],
      location = (sourceUrl) => {
        const url = new URL(sourceUrl);
        url.pathname = "/docs/tips";
        return url.href;
      },
      redirectHeaders = {},
      redirectStatus = 307,
      serverAction = false,
      targetQuery,
      followed = "rewrite",
      trailingSlash = false,
    }: RedirectCase) {
      const targetRoute = createPageRoute({
        pattern: "/:locale/tips/:slug",
        routeSegments: ["[locale]", "tips", "[slug]"],
      });
      const tipsRoute = createPageRoute({
        pattern: "/:locale/tips",
        routeSegments: ["[locale]", "tips"],
      });
      const otherRoute = createPageRoute({
        pattern: "/:locale/other",
        routeSegments: ["[locale]", "other"],
      });
      const routeFor = (
        pathname: string,
      ): { route: TestRoute; params: Record<string, string | string[]> } | null => {
        const [, locale, section, slug] = pathname.replace(/\/$/, "").split("/");
        if (section === "tips" && slug === "a") {
          return { route: targetRoute, params: { locale, slug } };
        }
        if (section === "tips" && slug === undefined) {
          return { route: tipsRoute, params: { locale } };
        }
        if (section === "other" && slug === undefined) {
          return { route: otherRoute, params: { locale } };
        }
        return null;
      };
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const handleServerActionRequest = vi.fn(async () => new Response("action"));
      const middlewarePaths: string[] = [];
      const handler = createHandler({
        configHeaders: [],
        configRedirects,
        dispatchMatchedPage,
        handleServerActionRequest,
        matchInterceptRoute: (_pathname, sourcePathname) => {
          const match = sourcePathname ? routeFor(sourcePathname) : null;
          return match?.route === tipsRoute || match?.route === otherRoute
            ? { ...match, interceptionSourceIsConcrete: true }
            : null;
        },
        matchRoute: routeFor,
        middlewareModule: {
          default(request: NextRequest) {
            const { pathname } = request.nextUrl;
            middlewarePaths.push(pathname);
            const rewriteTo = (rewritePathname: string) => {
              const url = new URL(request.url);
              url.pathname = rewritePathname;
              return new Response(null, { headers: { "x-middleware-rewrite": url.href } });
            };
            if (targetQuery !== undefined && pathname === "/ja/tips/a") {
              const url = new URL(request.url);
              url.search = targetQuery;
              return new Response(null, { headers: { "x-middleware-rewrite": url.href } });
            }
            if (pathname === "/ja/tips" || pathname === "/ja/tips/") {
              return new Response(null, {
                status: redirectStatus,
                headers: { location: location(new URL(request.url)), ...redirectHeaders },
              });
            }
            if (pathname === "/tips" || pathname === "/tips/") {
              const slash = pathname.endsWith("/") ? "/" : "";
              if (followed === "rewrite") return rewriteTo(`/docs/ja/tips${slash}`);
              if (followed === "rewrite-elsewhere") return rewriteTo(`/docs/ja/other${slash}`);
              if (followed === "rewrite-other-locale") return rewriteTo(`/docs/en/tips${slash}`);
              if (followed === "redirect") {
                return new Response(null, {
                  status: 307,
                  headers: { location: new URL("/docs/en/tips", request.url).href },
                });
              }
            }
            return new Response(null, { headers: { "x-middleware-next": "1" } });
          },
        },
        trailingSlash,
      });

      const headers = createRscRequestHeaders({
        interceptionContext: trailingSlash ? "/ja/tips/" : "/ja/tips",
      });
      const rscUrl = await createRscRequestUrl(
        trailingSlash ? "/docs/ja/tips/a/?view=1" : "/docs/ja/tips/a?view=1",
        headers,
      );
      if (serverAction) {
        headers.set("content-type", "text/plain");
        headers.set("next-action", "interception-action");
      }
      // Server Action POSTs carry no `_rsc` cache-busting param.
      const response = await handler(
        serverAction
          ? new Request("https://example.test/docs/ja/tips/a?view=1", {
              body: "[]",
              headers,
              method: "POST",
            })
          : new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );
      return { dispatchMatchedPage, handleServerActionRequest, middlewarePaths, response };
    }

    it("intercepts when the redirect target rewrites back to the same source", async () => {
      const { dispatchMatchedPage, middlewarePaths, response } = await requestFromRedirectedSource(
        {},
      );

      expect(response.status).toBe(200);
      expect(middlewarePaths).toEqual(["/ja/tips/a", "/ja/tips", "/tips"]);
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({ interceptionContext: "/ja/tips" }),
      );
    });

    // Locale middleware often builds the redirect from the pathname alone. The
    // target is authorized with the claimed source's query either way.
    it("intercepts when the redirect drops the query", async () => {
      const { dispatchMatchedPage, middlewarePaths, response } = await requestFromRedirectedSource({
        location: () => "https://example.test/docs/tips",
      });

      expect(response.status).toBe(200);
      expect(middlewarePaths).toEqual(["/ja/tips/a", "/ja/tips", "/tips"]);
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
    });

    it.each<[string, RedirectCase, string]>([
      [
        "sets a cookie",
        { redirectHeaders: { "set-cookie": "locale=ja; Path=/" } },
        "/docs/tips?view=1",
      ],
      [
        "leaves the origin",
        { location: () => "https://other.test/docs/tips?view=1" },
        "https://other.test/docs/tips?view=1",
      ],
      [
        "leaves the basePath",
        { location: () => "https://example.test/tips?view=1" },
        "/tips?view=1",
      ],
      // A tab survives URL parsing but no request URL carries it.
      [
        "names a pathname no client context can carry",
        { location: () => "https://example.test/docs/tips%09?view=1" },
        "/docs/tips%09?view=1",
      ],
    ])("returns a redirect that %s", async (_label, redirectCase, location) => {
      const { dispatchMatchedPage, middlewarePaths, response } =
        await requestFromRedirectedSource(redirectCase);

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(location);
      expect(middlewarePaths).toEqual(["/ja/tips/a", "/ja/tips"]);
      expect(dispatchMatchedPage).not.toHaveBeenCalled();
    });

    it.each<[string, RedirectCase]>([
      ["middleware redirects again", { followed: "redirect" }],
      ["middleware rewrites to another route", { followed: "rewrite-elsewhere" }],
      // `/en/tips` is an interception source too, with other params.
      ["middleware rewrites to another locale", { followed: "rewrite-other-locale" }],
      ["middleware does not rewrite", { followed: "next" }],
      [
        "a config redirect matches",
        { configRedirects: [{ source: "/tips", destination: "/en/tips", permanent: false }] },
      ],
    ])("does not intercept when, for the redirect target, %s", async (_label, redirectCase) => {
      const { dispatchMatchedPage, response } = await requestFromRedirectedSource(redirectCase);

      expect(response.status).toBe(404);
      expect(response.headers.get("location")).toBeNull();
      expect(dispatchMatchedPage).not.toHaveBeenCalled();
    });

    // The followed request carries the query target middleware resolved, so a
    // config redirect conditioned on it applies, as for a direct request.
    it("applies a config redirect conditioned on the target's resolved query", async () => {
      const { dispatchMatchedPage, middlewarePaths, response } = await requestFromRedirectedSource({
        configRedirects: [
          {
            source: "/tips",
            has: [{ type: "query", key: "mode", value: "private" }],
            destination: "/en/tips",
            permanent: false,
          },
        ],
        targetQuery: "?mode=private",
      });

      expect(response.status).toBe(404);
      expect(middlewarePaths).toEqual(["/ja/tips/a", "/ja/tips"]);
      expect(dispatchMatchedPage).not.toHaveBeenCalled();
    });

    // A 303 (or a 301/302 of a POST) turns the redirected request into a
    // bodyless GET, which method-sensitive middleware may answer differently.
    it("returns a 303 redirect of an intercepted Server Action", async () => {
      const { handleServerActionRequest, middlewarePaths, response } =
        await requestFromRedirectedSource({ redirectStatus: 303, serverAction: true });

      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/docs/tips?view=1");
      expect(middlewarePaths).toEqual(["/ja/tips/a", "/ja/tips"]);
      expect(handleServerActionRequest).not.toHaveBeenCalled();
    });

    it("follows a 307 redirect of an intercepted Server Action", async () => {
      const { handleServerActionRequest, middlewarePaths, response } =
        await requestFromRedirectedSource({ serverAction: true });

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe("action");
      expect(middlewarePaths).toEqual(["/ja/tips/a", "/ja/tips", "/tips"]);
      expect(handleServerActionRequest).toHaveBeenCalledWith(
        expect.objectContaining({ interceptionContext: "/ja/tips" }),
      );
    });

    // As for a direct request, a config redirect wins before middleware runs.
    it("checks config redirects before running middleware for the redirect target", async () => {
      const { middlewarePaths, response } = await requestFromRedirectedSource({
        configRedirects: [{ source: "/tips", destination: "/en/tips", permanent: false }],
      });

      expect(response.status).toBe(404);
      expect(middlewarePaths).toEqual(["/ja/tips/a", "/ja/tips"]);
    });

    // The issue's middleware maps the locale root `/ja` to `/`, which under a
    // basePath is the basePath itself.
    it("intercepts from a redirect to the basePath root", async () => {
      const localeRoute = createPageRoute({ pattern: "/:locale", routeSegments: ["[locale]"] });
      const targetRoute = createPageRoute({
        pattern: "/:locale/p",
        routeSegments: ["[locale]", "p"],
      });
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const middlewarePaths: string[] = [];
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/ja"
            ? { interceptionSourceIsConcrete: true, route: localeRoute, params: { locale: "ja" } }
            : null,
        matchRoute: (
          pathname: string,
        ): { route: TestRoute; params: Record<string, string | string[]> } | null => {
          if (pathname === "/ja/p") return { params: { locale: "ja" }, route: targetRoute };
          if (pathname === "/ja") return { params: { locale: "ja" }, route: localeRoute };
          return null;
        },
        middlewareModule: {
          default(request: NextRequest) {
            const { pathname } = request.nextUrl;
            middlewarePaths.push(pathname);
            if (pathname === "/ja") {
              return new Response(null, {
                status: 307,
                headers: { location: new URL("/docs", request.url).href },
              });
            }
            if (pathname === "/") {
              return new Response(null, {
                headers: { "x-middleware-rewrite": new URL("/docs/ja", request.url).href },
              });
            }
            return new Response(null, { headers: { "x-middleware-next": "1" } });
          },
        },
      });

      const headers = createRscRequestHeaders({ interceptionContext: "/ja" });
      const rscUrl = await createRscRequestUrl("/docs/ja/p", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(200);
      expect(middlewarePaths).toEqual(["/ja/p", "/ja", "/"]);
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({ interceptionContext: "/ja" }),
      );
    });

    // Middleware's own Location normalization re-slashes `/docs/tips`, so
    // reach the handler with the raw redirect. A direct request to `/tips`
    // would redirect to `/tips/` first.
    it("does not intercept from a redirect target that needs a trailing slash", async () => {
      const tipsRoute = createPageRoute({
        pattern: "/:locale/tips",
        routeSegments: ["[locale]", "tips"],
      });
      const targetRoute = createPageRoute({
        pattern: "/:locale/tips/:slug",
        routeSegments: ["[locale]", "tips", "[slug]"],
      });
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const middlewarePaths: string[] = [];
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/ja/tips/"
            ? { interceptionSourceIsConcrete: true, route: tipsRoute, params: { locale: "ja" } }
            : null,
        matchRoute: (pathname: string) =>
          pathname === "/ja/tips/a/"
            ? { params: { locale: "ja", slug: "a" }, route: targetRoute }
            : null,
        async runMiddleware({ cleanPathname }) {
          middlewarePaths.push(cleanPathname);
          return cleanPathname === "/ja/tips/"
            ? {
                kind: "response",
                matched: true,
                response: new Response(null, {
                  status: 307,
                  headers: { location: "https://example.test/docs/tips" },
                }),
              }
            : cleanPathname === "/tips"
              ? {
                  kind: "continue",
                  cleanPathname: "/ja/tips/",
                  matched: true,
                  rewritten: true,
                  search: "",
                }
              : { kind: "continue", cleanPathname, matched: true, rewritten: false, search: null };
        },
        trailingSlash: true,
      });

      const headers = createRscRequestHeaders({ interceptionContext: "/ja/tips/" });
      const rscUrl = await createRscRequestUrl("/docs/ja/tips/a/", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(404);
      expect(middlewarePaths).toEqual(["/ja/tips/a/", "/ja/tips/"]);
      expect(dispatchMatchedPage).not.toHaveBeenCalled();
    });

    it("returns a redirect an external source rewrite proxies", async () => {
      const tipsRoute = createPageRoute({
        pattern: "/:locale/tips",
        routeSegments: ["[locale]", "tips"],
      });
      const targetRoute = createPageRoute({
        pattern: "/:locale/tips/:slug",
        routeSegments: ["[locale]", "tips", "[slug]"],
      });
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const middlewarePaths: string[] = [];
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/ja/tips"
            ? { interceptionSourceIsConcrete: true, route: tipsRoute, params: { locale: "ja" } }
            : null,
        matchRoute: (
          pathname: string,
        ): { route: TestRoute; params: Record<string, string | string[]> } | null => {
          if (pathname === "/ja/tips/a") {
            return { params: { locale: "ja", slug: "a" }, route: targetRoute };
          }
          if (pathname === "/ja/tips") return { params: { locale: "ja" }, route: tipsRoute };
          return null;
        },
        async runMiddleware({ cleanPathname }) {
          middlewarePaths.push(cleanPathname);
          if (cleanPathname === "/ja/tips") {
            return {
              kind: "response",
              externalRewrite: true,
              matched: true,
              response: new Response(null, {
                status: 302,
                headers: { location: "https://example.test/docs/tips" },
              }),
            };
          }
          return cleanPathname === "/tips"
            ? {
                kind: "continue",
                cleanPathname: "/ja/tips",
                matched: true,
                rewritten: true,
                search: "",
              }
            : { kind: "continue", cleanPathname, matched: true, rewritten: false, search: null };
        },
      });

      const headers = createRscRequestHeaders({ interceptionContext: "/ja/tips" });
      const rscUrl = await createRscRequestUrl("/docs/ja/tips/a", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("https://example.test/docs/tips");
      expect(middlewarePaths).toEqual(["/ja/tips/a", "/ja/tips"]);
      expect(dispatchMatchedPage).not.toHaveBeenCalled();
    });

    it("intercepts from a canonical trailing-slash redirect target", async () => {
      const { dispatchMatchedPage, response } = await requestFromRedirectedSource({
        trailingSlash: true,
        location: (sourceUrl) => {
          const url = new URL(sourceUrl);
          url.pathname = "/docs/tips/";
          return url.href;
        },
      });

      expect(response.status).toBe(200);
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
    });
  });
  // The client sends the public source pathname whenever it matches the
  // intercepting route, so it can name a route without the intercepted slot
  // that its middleware rewrites to one with it. A source that keeps no such
  // slot, or that authorization refuses, renders the target directly, as a
  // request without an interception context does: that source never renders.
  // Extends Next.js: test/e2e/app-dir/interception-middleware-rewrite/
  it.each([
    { sourceMiddleware: "rewrite to /club/acme", interceptionContext: "/club/acme" },
    { sourceMiddleware: "next", interceptionContext: null },
    { sourceMiddleware: "rewrite to /club/other", interceptionContext: null },
    { sourceMiddleware: "deny", interceptionContext: null },
    { sourceMiddleware: "rewrite to /club/acme?x=1", interceptionContext: null },
    { sourceMiddleware: "external rewrite", interceptionContext: null },
  ])(
    "intercepts from a source without the slot only through a rewrite to one with it (source middleware: $sourceMiddleware)",
    async ({ sourceMiddleware, interceptionContext }) => {
      const targetRoute = createPageRoute({
        isDynamic: true,
        params: ["slug", "id"],
        pattern: "/club/:slug/pics/:id",
        routeSegments: ["club", "[slug]", "pics", "[id]"],
      });
      const staticRoute = createPageRoute({
        pattern: "/club/static",
        routeSegments: ["club", "static"],
      });
      const otherRoute = createPageRoute({
        pattern: "/club/other",
        routeSegments: ["club", "other"],
      });
      const clubRoute = createPageRoute({
        isDynamic: true,
        params: ["slug"],
        pattern: "/club/:slug",
        routeSegments: ["club", "[slug]"],
      });
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const middlewarePaths: string[] = [];
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        matchInterceptRoute: (_pathname, sourcePathname, _interceptionId, acceptsSlotless) => {
          if (sourcePathname === "/club/static") {
            return acceptsSlotless
              ? {
                  interceptionSourceLacksSlot: true,
                  params: {} as Record<string, string | string[]>,
                  route: staticRoute,
                }
              : null;
          }
          if (sourcePathname === "/club/acme") {
            return {
              params: { slug: "acme" } as Record<string, string | string[]>,
              route: clubRoute,
            };
          }
          return null;
        },
        matchRoute(pathname: string) {
          if (pathname === "/club/static/pics/1") {
            return {
              params: { id: "1", slug: "static" } as Record<string, string | string[]>,
              route: targetRoute,
            };
          }
          if (pathname === "/club/static") {
            return { params: {} as Record<string, string | string[]>, route: staticRoute };
          }
          if (pathname === "/club/other") {
            return { params: {} as Record<string, string | string[]>, route: otherRoute };
          }
          if (pathname === "/club/acme") {
            return {
              params: { slug: "acme" } as Record<string, string | string[]>,
              route: clubRoute,
            };
          }
          return null;
        },
        middlewareModule: {
          default(request: NextRequest) {
            middlewarePaths.push(request.nextUrl.pathname);
            if (request.nextUrl.pathname !== "/club/static" || sourceMiddleware === "next") {
              return new Response(null, { headers: { "x-middleware-next": "1" } });
            }
            if (sourceMiddleware === "deny") return new Response("denied", { status: 401 });
            if (sourceMiddleware === "external rewrite") {
              return new Response(null, {
                headers: { "x-middleware-rewrite": "https://upstream.example/club/acme" },
              });
            }
            return new Response(null, {
              headers: {
                "x-middleware-rewrite": `https://example.test/docs${sourceMiddleware.slice("rewrite to ".length)}`,
              },
            });
          },
        },
      });

      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const headers = createRscRequestHeaders({ interceptionContext: "/club/static" });
      const rscUrl = await createRscRequestUrl("/docs/club/static/pics/1", headers);
      let response: Response;
      try {
        fetchSpy.mockResolvedValue(new Response("upstream"));
        response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }

      expect(response.status).toBe(200);
      expect(middlewarePaths).toEqual(["/club/static/pics/1", "/club/static"]);
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({ interceptionContext }),
      );
    },
  );

  // A source without the slot beside the slot owner's own route renders the
  // whole intercepting route, as Next.js's interception rewrite does. Source
  // authorization still runs on it: a refused source renders the target
  // directly, and a request selecting the intercept by id is refused.
  it.each([
    { sourceMiddleware: "next", interceptionId: null, interceptionContext: "/club/static" },
    {
      sourceMiddleware: "rewrite to /club/acme",
      interceptionId: null,
      interceptionContext: "/club/acme",
    },
    { sourceMiddleware: "deny", interceptionId: null, interceptionContext: null },
    { sourceMiddleware: "deny", interceptionId: "club-modal", interceptionContext: null },
  ])(
    "renders the whole intercepting route from a source without the slot (source middleware: $sourceMiddleware, id: $interceptionId)",
    async ({ sourceMiddleware, interceptionId, interceptionContext }) => {
      const targetRoute = createPageRoute({
        isDynamic: true,
        params: ["slug", "id"],
        pattern: "/club/:slug/pics/:id",
        routeSegments: ["club", "[slug]", "pics", "[id]"],
      });
      const staticRoute = createPageRoute({
        pattern: "/club/static",
        routeSegments: ["club", "static"],
      });
      const clubRoute = createPageRoute({
        isDynamic: true,
        params: ["slug"],
        pattern: "/club/:slug",
        routeSegments: ["club", "[slug]"],
      });
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        hasInterceptionId: (id) => id === "club-modal",
        matchInterceptRoute: (_pathname, sourcePathname) => {
          if (sourcePathname === "/club/static") {
            return {
              authorizationParams: {},
              authorizationRoute: staticRoute,
              interceptionRendersWholeInterceptingRoute: true,
              interceptionSourceIsConcrete: true,
              interceptionSourceLacksSlot: true,
              params: { slug: "static" } as Record<string, string | string[]>,
              route: clubRoute,
            };
          }
          if (sourcePathname === "/club/acme") {
            return {
              params: { slug: "acme" } as Record<string, string | string[]>,
              route: clubRoute,
            };
          }
          return null;
        },
        matchRoute(pathname: string) {
          if (pathname === "/club/static/pics/1") {
            return {
              params: { id: "1", slug: "static" } as Record<string, string | string[]>,
              route: targetRoute,
            };
          }
          if (pathname === "/club/static") {
            return { params: {} as Record<string, string | string[]>, route: staticRoute };
          }
          if (pathname === "/club/acme") {
            return {
              params: { slug: "acme" } as Record<string, string | string[]>,
              route: clubRoute,
            };
          }
          return null;
        },
        middlewareModule: {
          default(request: NextRequest) {
            if (request.nextUrl.pathname !== "/club/static" || sourceMiddleware === "next") {
              return new Response(null, { headers: { "x-middleware-next": "1" } });
            }
            if (sourceMiddleware === "deny") return new Response("denied", { status: 401 });
            return new Response(null, {
              headers: {
                "x-middleware-rewrite": `https://example.test/docs${sourceMiddleware.slice("rewrite to ".length)}`,
              },
            });
          },
        },
      });

      const headers = createRscRequestHeaders({
        interceptionContext: "/club/static",
        interceptionId: interceptionId ?? undefined,
      });
      const rscUrl = await createRscRequestUrl("/docs/club/static/pics/1", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      if (interceptionId !== null) {
        expect(response.status).toBe(400);
        expect(response.headers.get("cache-control")).toContain("no-store");
        expect(dispatchMatchedPage).not.toHaveBeenCalled();
        return;
      }
      expect(response.status).toBe(200);
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({
          bypassInterceptionContextCache: interceptionContext === null,
          interceptionContext,
        }),
      );
      if (interceptionContext !== null) {
        // As for an ordinary intercept, the source keys every cache the
        // response reaches apart from the target's own: the RSC URL shared
        // caches store it under, and the entry the render reads.
        const plainUrl = await createRscRequestUrl(
          "/docs/club/static/pics/1",
          createRscRequestHeaders(),
        );
        expect(rscUrl).not.toBe(plainUrl);
        expect(appIsrRscKey("/club/static/pics/1", null, undefined, interceptionContext)).not.toBe(
          appIsrRscKey("/club/static/pics/1"),
        );
      }
    },
  );

  // An unmatched URL's not-found page sends /_not-found, which Next.js's
  // interception rewrite matches from `Next-Url` alone, never running
  // middleware or redirects on it. The intercept renders only where a direct
  // request to /_not-found renders cleanly; anything else drops the source
  // and renders the target directly, never the source's redirect or 404. A
  // request selecting the intercept by id is refused. A rewrite that keeps
  // the /_not-found path is a clean pass, as for any other source; one to
  // another path never adopts that path as the source. An external rewrite
  // drops the source without proxying.
  it.each([
    { refusal: "none", interceptionId: null },
    { refusal: "none", sameRewrite: "middleware", interceptionId: null },
    { refusal: "none", sameRewrite: "config", interceptionId: null },
    { refusal: "none", sameRewrite: "middleware with a trailing slash", interceptionId: null },
    { refusal: "middleware redirect", interceptionId: null },
    { refusal: "middleware redirect", interceptionId: "slug-modal" },
    { refusal: "middleware rewrite", interceptionId: null },
    { refusal: "middleware rewrite", interceptionId: "slug-modal" },
    { refusal: "middleware external rewrite", interceptionId: null },
    { refusal: "middleware external rewrite", interceptionId: "slug-modal" },
    { refusal: "config redirect", interceptionId: null },
    { refusal: "config redirect", interceptionId: "slug-modal" },
    { refusal: "config rewrite", interceptionId: null },
    { refusal: "config rewrite", interceptionId: "slug-modal" },
  ])(
    "intercepts from an unmatched URL's not-found page only where /_not-found renders (refusal: $refusal, same-path rewrite: $sameRewrite, id: $interceptionId)",
    async ({ refusal, sameRewrite, interceptionId }) => {
      const targetRoute = createPageRoute({
        isDynamic: true,
        params: ["id"],
        pattern: "/photos/:id",
        routeSegments: ["photos", "[id]"],
      });
      const slugRoute = createPageRoute({
        isDynamic: true,
        params: ["slug"],
        pattern: "/:slug",
        routeSegments: ["[slug]"],
      });
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const middlewarePaths: string[] = [];
      const interceptSourcePathnames: string[] = [];
      const handler = createHandler({
        configHeaders: [],
        configRedirects:
          refusal === "config redirect"
            ? [{ source: "/_not-found", destination: "/login", permanent: false }]
            : [],
        configRewrites: {
          afterFiles: [],
          beforeFiles:
            refusal === "config rewrite"
              ? [{ source: "/_not-found", destination: "/acme" }]
              : sameRewrite === "config"
                ? [{ source: "/_not-found", destination: "/_not-found" }]
                : [],
          fallback: [],
        },
        dispatchMatchedPage,
        hasInterceptionId: (id) => id === "slug-modal",
        // /acme intercepts on its own, so only the refusal keeps a rewrite
        // to it from adopting it as the source.
        matchInterceptRoute: (_pathname, sourcePathname) => {
          interceptSourcePathnames.push(sourcePathname);
          return sourcePathname === "/_not-found" || sourcePathname === "/acme"
            ? {
                interceptionRendersWholeInterceptingRoute: sourcePathname === "/_not-found",
                interceptionSourceIsConcrete: true,
                params: { slug: sourcePathname.slice(1) } as Record<string, string | string[]>,
                route: slugRoute,
              }
            : null;
        },
        // Like the real matcher, a trailing slash matches the same route.
        matchRoute(pathname: string) {
          const routePathname = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
          if (routePathname === "/photos/1") {
            return { params: { id: "1" } as Record<string, string | string[]>, route: targetRoute };
          }
          if (routePathname === "/_not-found" || routePathname === "/acme") {
            return {
              params: { slug: routePathname.slice(1) } as Record<string, string | string[]>,
              route: slugRoute,
            };
          }
          return null;
        },
        middlewareModule: {
          default(request: NextRequest) {
            middlewarePaths.push(request.nextUrl.pathname);
            if (request.nextUrl.pathname === "/_not-found" && refusal === "middleware redirect") {
              return Response.redirect("https://example.test/docs/login", 307);
            }
            if (request.nextUrl.pathname === "/_not-found" && refusal === "middleware rewrite") {
              return new Response(null, {
                headers: { "x-middleware-rewrite": "https://example.test/docs/acme" },
              });
            }
            if (
              request.nextUrl.pathname === "/_not-found" &&
              refusal === "middleware external rewrite"
            ) {
              return new Response(null, {
                headers: { "x-middleware-rewrite": "https://upstream.example/acme" },
              });
            }
            if (
              request.nextUrl.pathname === "/_not-found" &&
              sameRewrite === "middleware with a trailing slash"
            ) {
              return new Response(null, {
                headers: { "x-middleware-rewrite": "https://example.test/docs/_not-found/" },
              });
            }
            if (request.nextUrl.pathname === "/_not-found" && sameRewrite === "middleware") {
              // A rewrite to the request's own URL that only sets a header.
              return new Response(null, {
                headers: {
                  "x-middleware-override-headers": "x-from-middleware",
                  "x-middleware-request-x-from-middleware": "1",
                  "x-middleware-rewrite": request.nextUrl.href,
                },
              });
            }
            return new Response(null, { headers: { "x-middleware-next": "1" } });
          },
        },
      });

      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const headers = createRscRequestHeaders({
        interceptionContext: "/_not-found",
        interceptionId: interceptionId ?? undefined,
      });
      const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
      let response: Response;
      try {
        fetchSpy.mockResolvedValue(new Response("upstream"));
        response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }

      expect(response.headers.get("location")).toBeNull();
      if (interceptionId !== null) {
        expect(response.status).toBe(400);
        expect(response.headers.get("cache-control")).toContain("no-store");
        expect(dispatchMatchedPage).not.toHaveBeenCalled();
        return;
      }
      expect(response.status).toBe(200);
      expect(middlewarePaths).toEqual(
        refusal === "config redirect" ? ["/photos/1"] : ["/photos/1", "/_not-found"],
      );
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
      if (refusal === "none") {
        // The source is only ever looked up as /_not-found, under its rules.
        expect(interceptSourcePathnames).not.toContain("/_not-found/");
        expect(dispatchMatchedPage).toHaveBeenCalledWith(
          expect.objectContaining({
            bypassInterceptionContextCache: false,
            interceptionContext: "/_not-found",
          }),
        );
        return;
      }
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({
          bypassInterceptionContextCache: true,
          interceptionContext: null,
          route: targetRoute,
        }),
      );
    },
  );

  // A root-level intercept is reached from /_not-found even where no route
  // matches it: its own owner, the root page for a sibling intercept or a root
  // route group's page for its slot, renders as Next.js's interception rewrite
  // does. The source pass still decides, and another context with no route of
  // its own still renders the target directly, or is refused with an id. As
  // /_not-found matches no route here, its afterFiles and fallback rules apply
  // too, as they do to a direct request to it.
  it.each([
    ...["group slot", "sibling"].flatMap((owner) => [
      { owner, context: "/_not-found", outcome: "none" },
      { owner, context: "/_not-found", outcome: "same-path rewrite" },
      { owner, context: "/_not-found", outcome: "redirect" },
      { owner, context: "/_not-found", outcome: "afterFiles external rewrite" },
      { owner, context: "/_not-found", outcome: "fallback external rewrite" },
      { owner, context: "/missing", outcome: "none" },
      { owner, context: "/missing", outcome: "rewrite to /_not-found" },
    ]),
    // A target in the slot's own group shares its layouts with the owner, yet
    // the whole intercepting route still needs its source authorized.
    ...["none", "redirect", "afterFiles external rewrite"].map((outcome) => ({
      owner: "group slot over a target in its group",
      context: "/_not-found",
      outcome,
    })),
  ])(
    "intercepts a root-level $owner from /_not-found without a route of its own (context: $context, source: $outcome)",
    async ({ owner, context, outcome }) => {
      const targetSegments =
        owner === "group slot over a target in its group"
          ? ["(g)", "photos", "[id]"]
          : ["photos", "[id]"];
      const ownerMatcherRoute =
        owner !== "sibling"
          ? {
              params: [],
              pattern: "/",
              patternParts: [],
              routeSegments: ["(g)"],
              slots: {
                modal: {
                  id: "slot:modal:/!KGcp",
                  intercepts: [
                    {
                      sourceMatchPattern: "/",
                      sourcePageSegments: ["(g)", "@modal", "(.)photos", "[id]"],
                      targetPattern: "/photos/:id",
                      interceptLayouts: [],
                      page: "group-photos-modal",
                      params: ["id"],
                    },
                  ],
                },
              },
            }
          : {
              ids: { route: "graph-route:/" },
              params: [],
              pattern: "/",
              patternParts: [],
              routeSegments: [],
              siblingIntercepts: [
                {
                  id: "interception:/(.)photos/[id]",
                  targetPattern: "/photos/:id",
                  sourceMatchPattern: "/",
                  sourcePageSegments: ["(.)photos", "[id]"],
                  slotId: "slot:__vinext_sibling_intercept:/",
                  interceptLayouts: [],
                  page: "root-photos-intercept",
                  params: ["id"],
                },
              ],
            };
      const matcherRoutes = [
        ownerMatcherRoute,
        {
          params: ["id"],
          pattern: "/photos/:id",
          patternParts: ["photos", ":id"],
          routeSegments: targetSegments,
        },
      ];
      const matcher = createAppRscRouteMatcher(matcherRoutes as any);
      const ownerRoute = createPageRoute({
        pattern: "/",
        routeSegments: ownerMatcherRoute.routeSegments,
      });
      const targetRoute = createPageRoute({
        isDynamic: true,
        params: ["id"],
        pattern: "/photos/:id",
        routeSegments: targetSegments,
      });
      const handlerRoutes = new Map<string, TestRoute>([
        ["/", ownerRoute],
        ["/photos/:id", targetRoute],
      ]);
      const toHandlerMatch = (
        result: { route: { pattern: string }; params: Record<string, string | string[]> } | null,
      ) =>
        result ? { params: result.params, route: handlerRoutes.get(result.route.pattern)! } : null;
      const interceptionId = matcher.findIntercept("/photos/1", "/_not-found")?.interceptionId;
      if (!interceptionId) throw new Error("Expected a graph-owned interception id");
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const externalRewrite = [{ source: "/_not-found", destination: "https://upstream.example/" }];
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          afterFiles: outcome === "afterFiles external rewrite" ? externalRewrite : [],
          beforeFiles: [],
          fallback: outcome === "fallback external rewrite" ? externalRewrite : [],
        },
        dispatchMatchedPage,
        hasInterceptionId: (id) => matcher.hasInterceptionId(id),
        matchInterceptRoute(pathname, sourcePathname, id, acceptsSourceWithoutSlot) {
          const intercept = matcher.findIntercept(
            pathname,
            sourcePathname,
            id,
            acceptsSourceWithoutSlot,
          );
          if (!intercept) return null;
          return {
            interceptionRendersRootOwnerFromRouteMiss: intercept.rendersRootOwnerFromRouteMiss,
            interceptionRendersTargetLayouts: intercept.rendersTargetLayouts,
            interceptionRendersWholeInterceptingRoute: intercept.rendersWholeInterceptingRoute,
            interceptionSourceIsConcrete: intercept.sourceRouteIsConcrete,
            interceptionSourceLacksSlot: intercept.sourceRouteLacksSlot,
            params: intercept.sourceMatchedParams,
            route: handlerRoutes.get(matcherRoutes[intercept.sourceRouteIndex].pattern)!,
          };
        },
        matchRoute: (pathname: string) => toHandlerMatch(matcher.matchRoute(pathname)),
        middlewareModule: {
          default(request: NextRequest) {
            if (request.nextUrl.pathname === context && outcome === "redirect") {
              return Response.redirect("https://example.test/docs/login", 307);
            }
            if (request.nextUrl.pathname === context && outcome === "rewrite to /_not-found") {
              return new Response(null, {
                headers: { "x-middleware-rewrite": "https://example.test/docs/_not-found" },
              });
            }
            if (request.nextUrl.pathname === context && outcome === "same-path rewrite") {
              return new Response(null, {
                headers: { "x-middleware-rewrite": request.nextUrl.href },
              });
            }
            return new Response(null, { headers: { "x-middleware-next": "1" } });
          },
        },
      });
      const request = async (id?: string) => {
        const headers = createRscRequestHeaders({
          interceptionContext: context,
          interceptionId: id,
        });
        const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
        return handler(new Request(`https://example.test${rscUrl}`, { headers }), null);
      };

      const intercepts =
        context === "/_not-found" && (outcome === "none" || outcome === "same-path rewrite");
      const withId = await request(interceptionId);
      expect(withId.status).toBe(intercepts ? 200 : 400);
      const response = await request();
      // Any other source a rewrite refuses answers as its direct request would.
      expect(response.status).toBe(outcome === "rewrite to /_not-found" ? 404 : 200);
      if (response.status === 404) {
        expect(dispatchMatchedPage).not.toHaveBeenCalled();
        return;
      }
      expect(response.headers.get("location")).toBeNull();
      expect(dispatchMatchedPage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          bypassInterceptionContextCache: !intercepts,
          interceptionContext: intercepts ? "/_not-found" : null,
          route: targetRoute,
        }),
      );
    },
  );

  // A destination query keeps the source from intercepting, and a source
  // without the slot then renders the target directly.
  it("renders the target directly when a config rewrite adds a query to a source without the slot", async () => {
    const targetRoute = createPageRoute({
      isDynamic: true,
      params: ["slug", "id"],
      pattern: "/club/:slug/pics/:id",
      routeSegments: ["club", "[slug]", "pics", "[id]"],
    });
    const staticRoute = createPageRoute({
      pattern: "/club/static",
      routeSegments: ["club", "static"],
    });
    const clubRoute = createPageRoute({
      isDynamic: true,
      params: ["slug"],
      pattern: "/club/:slug",
      routeSegments: ["club", "[slug]"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/club/static", destination: "/club/acme?x=1" }],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname, _interceptionId, acceptsSlotless) => {
        if (sourcePathname === "/club/static") {
          return acceptsSlotless
            ? {
                interceptionSourceLacksSlot: true,
                params: {} as Record<string, string | string[]>,
                route: staticRoute,
              }
            : null;
        }
        if (sourcePathname === "/club/acme") {
          return {
            params: { slug: "acme" } as Record<string, string | string[]>,
            route: clubRoute,
          };
        }
        return null;
      },
      matchRoute(pathname: string) {
        if (pathname === "/club/static/pics/1") {
          return {
            params: { id: "1", slug: "static" } as Record<string, string | string[]>,
            route: targetRoute,
          };
        }
        if (pathname === "/club/static") {
          return { params: {} as Record<string, string | string[]>, route: staticRoute };
        }
        if (pathname === "/club/acme") {
          return {
            params: { slug: "acme" } as Record<string, string | string[]>,
            route: clubRoute,
          };
        }
        return null;
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/club/static" });
    const rscUrl = await createRscRequestUrl("/docs/club/static/pics/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledOnce();
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ interceptionContext: null }),
    );
  });

  // A sibling intercept opened from a deeper source renders the intercepting
  // route itself, but the deeper source is what a source rewrite reaches, so
  // it is the source the handler authorizes.
  it("authorizes a deeper sibling intercept source while dispatching its owner", async () => {
    const ownerRoute = createPageRoute({ pattern: "/shots", routeSegments: ["shots"] });
    const deeperRoute = createPageRoute({
      isDynamic: true,
      params: ["id"],
      pattern: "/shots/:id",
      routeSegments: ["shots", "[id]"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) => {
        const id = { "/shots/1": "1", "/shots/one": "one" }[sourcePathname];
        return id === undefined
          ? null
          : {
              authorizationParams: { id },
              authorizationRoute: deeperRoute,
              interceptionSourceIsConcrete: true,
              params: {},
              route: ownerRoute,
            };
      },
      matchRoute(pathname: string) {
        const id = { "/shots/1": "1", "/shots/one": "one" }[pathname];
        return id === undefined
          ? null
          : { params: { id } as Record<string, string | string[]>, route: deeperRoute };
      },
      middlewareModule: {
        default(request: NextRequest) {
          return request.nextUrl.pathname === "/shots/1"
            ? new Response(null, {
                headers: { "x-middleware-rewrite": "https://example.test/docs/shots/one" },
              })
            : new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/shots/1" });
    const rscUrl = await createRscRequestUrl("/docs/preview/2", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ interceptionContext: "/shots/one", route: ownerRoute }),
    );
  });

  // The source is authorized under the basePath the target resolved to, so a
  // target middleware rewrites into the basePath keeps its source there too.
  it("authorizes the interception source of a target middleware rewrites into basePath", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const localeRootRoute = createPageRoute({ pattern: "/:locale", routeSegments: ["[locale]"] });
    const feedRoute = createPageRoute({
      pattern: "/:locale/feed",
      routeSegments: ["[locale]", "feed"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) => {
        if (sourcePathname === "/feed") {
          return { route: localeRootRoute, params: { locale: "feed" } };
        }
        if (sourcePathname === "/en/feed") {
          return { route: feedRoute, params: { locale: "en" } };
        }
        return null;
      },
      matchRoute(pathname: string) {
        if (pathname === "/photos/1") {
          return { params: {} as Record<string, string | string[]>, route: targetRoute };
        }
        if (pathname === "/en/feed") {
          return {
            params: { locale: "en" } as Record<string, string | string[]>,
            route: feedRoute,
          };
        }
        return null;
      },
      middlewareModule: {
        default(request: NextRequest) {
          const pathname = new URL(request.url).pathname;
          if (pathname === "/photos/1") {
            return new Response(null, {
              headers: { "x-middleware-rewrite": "https://example.test/docs/photos/1" },
            });
          }
          return pathname === "/docs/feed"
            ? new Response(null, {
                headers: { "x-middleware-rewrite": "https://example.test/docs/en/feed" },
              })
            : new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    const rscUrl = await createRscRequestUrl("/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ interceptionContext: "/en/feed" }),
    );
  });

  // Next.js resolves no route for a pathname outside the basePath, so a source
  // rewritten there cannot authorize the interception.
  it("does not render an interception source that middleware rewrites outside basePath", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const feedRoute = createPageRoute({
      pattern: "/:locale/feed",
      routeSegments: ["[locale]", "feed"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed" || sourcePathname === "/en/feed"
          ? { route: feedRoute, params: { locale: "en" } }
          : null,
      matchRoute(pathname: string) {
        if (pathname === "/photos/1") {
          return { params: {} as Record<string, string | string[]>, route: targetRoute };
        }
        if (pathname === "/en/feed") {
          return {
            params: { locale: "en" } as Record<string, string | string[]>,
            route: feedRoute,
          };
        }
        return null;
      },
      middlewareModule: {
        default(request: NextRequest) {
          return request.nextUrl.pathname === "/feed"
            ? new Response(null, {
                headers: { "x-middleware-rewrite": "https://example.test/en/feed" },
              })
            : new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(404);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("hands a Server Action the interception source its locale rewrite reaches", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const localeRootRoute = createPageRoute({ pattern: "/:locale", routeSegments: ["[locale]"] });
    const feedRoute = createPageRoute({
      pattern: "/:locale/feed",
      routeSegments: ["[locale]", "feed"],
    });
    const handleServerActionRequest = vi.fn(async () => new Response("action"));
    const handler = createHandler({
      configHeaders: [],
      handleServerActionRequest,
      matchInterceptRoute: (_pathname, sourcePathname) => {
        if (sourcePathname === "/feed") {
          return { route: localeRootRoute, params: { locale: "feed" } };
        }
        if (sourcePathname === "/en/feed") {
          return { route: feedRoute, params: { locale: "en" } };
        }
        return null;
      },
      matchRoute(pathname: string) {
        if (pathname === "/photos/1") {
          return { params: {} as Record<string, string | string[]>, route: targetRoute };
        }
        if (pathname === "/en/feed") {
          return {
            params: { locale: "en" } as Record<string, string | string[]>,
            route: feedRoute,
          };
        }
        return null;
      },
      middlewareModule: {
        default(request: NextRequest) {
          return request.nextUrl.pathname === "/feed"
            ? new Response(null, {
                headers: { "x-middleware-rewrite": "https://example.test/docs/en/feed" },
              })
            : new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    headers.set("next-action", "interception-action");
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(
      new Request(`https://example.test${rscUrl}`, { headers, method: "POST" }),
      null,
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("action");
    expect(handleServerActionRequest).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: "interception-action", interceptionContext: "/en/feed" }),
    );
  });

  it("re-resolves a rewritten interception source with a __proto__ param", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const localeRootRoute = createPageRoute({ pattern: "/:locale", routeSegments: ["[locale]"] });
    const protoRoute = createPageRoute({
      pattern: "/:locale/:__proto__",
      routeSegments: ["[locale]", "[__proto__]"],
    });
    // JSON.parse defines `__proto__` as an own key, like the matcher's
    // null-prototype param records.
    const protoParams = (): Record<string, string | string[]> =>
      JSON.parse('{"locale":"en","__proto__":"x"}');
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) => {
        if (sourcePathname === "/x") {
          return { route: localeRootRoute, params: { locale: "x" } };
        }
        if (sourcePathname === "/en/x") {
          return { route: protoRoute, params: protoParams() };
        }
        return null;
      },
      matchRoute(pathname: string) {
        if (pathname === "/photos/1") {
          return { params: {} as Record<string, string | string[]>, route: targetRoute };
        }
        if (pathname === "/en/x") return { params: protoParams(), route: protoRoute };
        return null;
      },
      middlewareModule: {
        default(request: NextRequest) {
          return request.nextUrl.pathname === "/x"
            ? new Response(null, {
                headers: { "x-middleware-rewrite": "https://example.test/docs/en/x" },
              })
            : new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/x" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledOnce();
  });

  // A rewrite to a page without the intercept renders the target directly, as
  // the client then sends that page as the context. One that reaches an
  // intercepting source other than the route it rewrites to, such as the
  // slot owner standing in for a path without a route of its own, still fails
  // closed.
  it.each([
    { destination: "/login", status: 200 },
    { destination: "/vault/missing", status: 404 },
  ])(
    "renders a source rewrite to $destination outside the interception",
    async ({ destination, status }) => {
      const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
      const localeRootRoute = createPageRoute({ pattern: "/:locale", routeSegments: ["[locale]"] });
      const loginRoute = createPageRoute({ pattern: "/login", routeSegments: ["login"] });
      const vaultRoute = createPageRoute({ pattern: "/vault", routeSegments: ["vault"] });
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        // `/login` is not an interception source; `/vault/missing` reaches the
        // `/vault` slot owner.
        matchInterceptRoute: (_pathname, sourcePathname) => {
          if (sourcePathname === "/feed") {
            return {
              route: localeRootRoute,
              params: { locale: "feed" } as Record<string, string | string[]>,
            };
          }
          if (sourcePathname === "/vault/missing") return { route: vaultRoute, params: {} };
          return null;
        },
        matchRoute(pathname: string) {
          if (pathname === "/photos/1") return { params: {}, route: targetRoute };
          if (pathname === "/login") return { params: {}, route: loginRoute };
          if (pathname === "/vault") return { params: {}, route: vaultRoute };
          return null;
        },
        middlewareModule: {
          default(request: NextRequest) {
            return request.nextUrl.pathname === "/feed"
              ? new Response(null, {
                  headers: { "x-middleware-rewrite": `https://example.test/docs${destination}` },
                })
              : new Response(null, { headers: { "x-middleware-next": "1" } });
          },
        },
      });

      const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
      const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(status);
      if (status === 200) {
        expect(dispatchMatchedPage).toHaveBeenCalledWith(
          expect.objectContaining({ cleanPathname: "/photos/1", interceptionContext: null }),
        );
      } else {
        expect(dispatchMatchedPage).not.toHaveBeenCalled();
      }
    },
  );

  // The re-resolved source becomes the context the client sends back, so a
  // rewrite the inbound header contract would reject (non-canonical, or over
  // the length cap) keeps the raw match, which the exact rewrite check rejects.
  it.each([
    ["a non-canonical", "/en//feed"],
    ["an over-length", `/en/feed/${"a".repeat(1024)}`],
  ])("does not re-resolve the interception source from %s rewrite", async (_label, rewritten) => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const localeRootRoute = createPageRoute({ pattern: "/:locale", routeSegments: ["[locale]"] });
    const feedRoute = createPageRoute({
      pattern: "/:locale/feed",
      routeSegments: ["[locale]", "feed"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const interceptSources: (string | null | undefined)[] = [];
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) => {
        interceptSources.push(sourcePathname);
        if (sourcePathname === "/feed") {
          return { route: localeRootRoute, params: { locale: "feed" } };
        }
        if (sourcePathname === rewritten) {
          return { route: feedRoute, params: { locale: "en" } };
        }
        return null;
      },
      matchRoute(pathname: string) {
        if (pathname === "/photos/1") {
          return { params: {} as Record<string, string | string[]>, route: targetRoute };
        }
        if (pathname === rewritten) {
          return {
            params: { locale: "en" } as Record<string, string | string[]>,
            route: feedRoute,
          };
        }
        return null;
      },
      middlewareModule: {
        default(request: NextRequest) {
          return request.nextUrl.pathname === "/feed"
            ? new Response(null, {
                headers: { "x-middleware-rewrite": `https://example.test/docs${rewritten}` },
              })
            : new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(404);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
    expect(interceptSources).not.toContain(rewritten);
  });

  it.each([
    {
      kind: "request headers",
      sourceResponseHeaders: new Headers({
        "x-middleware-next": "1",
        "x-middleware-override-headers": "x-source-only",
        "x-middleware-request-x-source-only": "source",
      }),
    },
    {
      kind: "cookies set by middleware",
      sourceResponseHeaders: new Headers({
        "x-middleware-next": "1",
        "x-middleware-set-cookie": "source-session=1; Path=/",
      }),
    },
  ])(
    "keeps the $kind source authorization sets out of the target render",
    async ({ sourceResponseHeaders }) => {
      const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
      const sourceRoute = createPageRoute({ pattern: "/feed" });
      const dispatchMatchedPage = vi.fn(async () => {
        const currentHeaders = await requestHeaders();
        const currentCookies = await requestCookies();
        return new Response(
          `${currentHeaders.get("x-source-only") ?? "no-header"} ${
            currentCookies.get("source-session")?.value ?? "no-cookie"
          }`,
        );
      });
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        matchInterceptRoute: (_pathname, sourcePathname) =>
          sourcePathname === "/feed" ? { route: sourceRoute, params: {} } : null,
        matchRoute: (pathname: string) =>
          pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
        middlewareModule: {
          default(request: NextRequest) {
            if (request.nextUrl.pathname !== "/feed") {
              return new Response(null, { headers: { "x-middleware-next": "1" } });
            }
            return new Response(null, { headers: sourceResponseHeaders });
          },
        },
      });

      const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
      const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe("no-header no-cookie");
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
    },
  );

  it("keeps a header source middleware adds out of the target render", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed" });
    const dispatchMatchedPage = vi.fn(async () => {
      const currentHeaders = await requestHeaders();
      return new Response(currentHeaders.get("x-source") ?? "missing");
    });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async () =>
      dispatchMatchedPage(),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
      async runMiddleware({ cleanPathname }) {
        if (cleanPathname === "/photos/1") {
          await requestHeaders();
        } else {
          getHeadersContext()?.headers.set("x-source", "added");
        }
        return { kind: "continue", cleanPathname, matched: true, rewritten: false, search: null };
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    const response = await handler(
      new Request(`https://example.test${rscUrl}`, { headers }),
      null,
      false,
      dispatchResponseStage,
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("missing");
    expect(dispatchResponseStage).toHaveBeenCalledOnce();
  });

  it("preserves the Server Action body after authorizing an interception source", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed" });
    const middlewarePaths: string[] = [];
    const handleServerActionRequest = vi.fn(
      async ({ request }: { request: Request }) => new Response(await request.text()),
    );
    const handler = createHandler({
      configHeaders: [],
      handleServerActionRequest,
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
      middlewareModule: {
        async default(request: NextRequest) {
          middlewarePaths.push(request.nextUrl.pathname);
          if (request.nextUrl.pathname === "/feed") {
            expect(await request.text()).toBe("action-body");
          }
          return new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    headers.set("content-type", "text/plain");
    headers.set("next-action", "interception-action");
    const response = await handler(
      new Request("https://example.test/docs/photos/1", {
        body: "action-body",
        headers,
        method: "POST",
      }),
      null,
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("action-body");
    expect(middlewarePaths).toEqual(["/photos/1", "/feed"]);
    expect(handleServerActionRequest).toHaveBeenCalledOnce();
  });

  it("does not await cancellation of a streaming Server Action body branch", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const sourceRoute = createPageRoute({ pattern: "/feed" });
    let resolveBodyCancelled!: () => void;
    const bodyCancelled = new Promise<void>((resolve) => {
      resolveBodyCancelled = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("action-body"));
      },
      cancel() {
        resolveBodyCancelled();
      },
    });
    const handler = createHandler({
      configHeaders: [],
      handleServerActionRequest: async ({ request }: { request: Request }) => {
        void request.body?.cancel().catch(() => {});
        return new Response("dispatched");
      },
      matchInterceptRoute: (_pathname, sourcePathname) =>
        sourcePathname === "/feed" ? { route: sourceRoute, params: {} } : null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
      middlewareModule: {
        default: () => new Response(null, { headers: { "x-middleware-next": "1" } }),
      },
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    headers.set("content-type", "text/plain");
    headers.set("next-action", "interception-action");
    const requestInit: RequestInit = { body, headers, method: "POST" };
    Object.defineProperty(requestInit, "duplex", { value: "half" });
    const responsePromise = handler(
      new Request("https://example.test/docs/photos/1", requestInit),
      null,
    );
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const responseBeforeBodyClose = await Promise.race([
      responsePromise,
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), 500);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    const response = responseBeforeBodyClose ?? (await responsePromise);

    expect(responseBeforeBodyClose).not.toBeNull();
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("dispatched");
    await expect(
      Promise.race([
        bodyCancelled.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 500)),
      ]),
    ).resolves.toBe(true);
  });

  it("does not re-run middleware when no interception context is supplied", async () => {
    const targetRoute = createPageRoute({ pattern: "/photos/1", routeSegments: ["photos", "1"] });
    const middlewarePaths: string[] = [];
    const handler = createHandler({
      configHeaders: [],
      matchInterceptRoute: () => null,
      matchRoute: (pathname: string) =>
        pathname === "/photos/1" ? { params: {}, route: targetRoute } : null,
      async runMiddleware({ cleanPathname }) {
        middlewarePaths.push(cleanPathname);
        return { kind: "continue", cleanPathname, matched: true, rewritten: false, search: null };
      },
    });

    const headers = createRscRequestHeaders({});
    const rscUrl = await createRscRequestUrl("/docs/photos/1", headers);
    await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(middlewarePaths).toEqual(["/photos/1"]);
  });

  it("does not promote a Route Handler slot owner for interception-only RSC targets", async () => {
    // A `route.ts` record can retain parallel slots discovered beside it. A
    // client-controlled interception context may gate the modal rewrite, but
    // Next.js never dispatches the owning handler as its source route.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/generate-interception-routes-rewrites.ts
    const matcher = createAppRscRouteMatcher([
      {
        pattern: "/feed",
        patternParts: ["feed"],
        __loadRouteHandler: async () => ({}),
        slots: {
          modal: {
            intercepts: [
              {
                sourceMatchPattern: "/feed",
                targetPattern: "/feed/hidden",
                interceptLayouts: ["layout"],
                page: "modal-page",
                params: [],
              },
            ],
          },
        },
      },
    ]);
    const handlerOwner = createPageRoute({
      __loadPage: undefined,
      __loadRouteHandler() {},
      page: null,
      pattern: "/feed",
      routeHandler: { GET: () => new Response("secret handler") },
      routeSegments: ["feed"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const dispatchMatchedRouteHandler = vi.fn(async () => new Response("secret handler"));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      dispatchMatchedRouteHandler,
      matchInterceptRoute(pathname, sourcePathname) {
        const intercept = matcher.findIntercept(pathname, sourcePathname);
        return intercept ? { route: handlerOwner, params: {} } : null;
      },
      matchRoute: (pathname) => (pathname === "/feed" ? { route: handlerOwner, params: {} } : null),
    });

    // Direct requests still reach the Route Handler.
    const directResponse = await handler(new Request("https://example.test/docs/feed"), null);
    expect(await directResponse.text()).toBe("secret handler");
    expect(dispatchMatchedRouteHandler).toHaveBeenCalledOnce();
    dispatchMatchedRouteHandler.mockClear();

    // The same handler must not be promoted for a forged interception-only
    // target whose middleware/routing path was `/feed/hidden`.
    const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
    const rscUrl = await createRscRequestUrl("/docs/feed/hidden", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(404);
    expect(dispatchMatchedRouteHandler).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("uses the request pathname consistently for encoded interception targets", async () => {
    const sourceRoute = createPageRoute({
      isDynamic: true,
      params: ["slug"],
      pattern: "/feed/:slug",
      routeSegments: ["feed", "[slug]"],
    });
    const dispatchMatchedPage = vi.fn(async () => new Response("intercepted", { status: 200 }));
    const matchInterceptRoute = vi.fn((pathname: string, sourcePathname: string) => {
      if (pathname !== "/photos/%21hidden" || sourcePathname !== "/feed/a%252Fb") return null;
      return {
        interceptionSourceIsConcrete: true,
        route: sourceRoute,
        params: { slug: "a%252Fb" },
      };
    });
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute,
      matchRoute: () => null,
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/feed/a%252Fb" });
    const rscUrl = await createRscRequestUrl("/docs/photos/%21hidden", headers);
    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(matchInterceptRoute).toHaveBeenCalledWith("/photos/%21hidden", "/feed/a%252Fb", null);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        interceptionPathname: "/photos/%21hidden",
        params: { slug: "a%252Fb" },
        route: sourceRoute,
      }),
    );
  });

  it("promotes an interception-only target before server-action dispatch", async () => {
    const sourceRoute = createPageRoute({
      isDynamic: true,
      params: ["locale", "tab"],
      pattern: "/:locale/example/:tab",
      rootParamNames: ["locale"],
      routeSegments: ["[locale]", "example", "[tab]"],
    });
    const promotedMatch = {
      interceptionSourceIsConcrete: true,
      route: sourceRoute,
      params: { locale: "en", tab: "recent" },
    };
    const handleServerActionRequest = vi.fn(
      async () => new Response("intercepted-action", { status: 200 }),
    );
    const handler = createHandler({
      configHeaders: [],
      handleServerActionRequest,
      matchInterceptRoute(pathname, sourcePathname) {
        if (pathname !== "/en/intercepted" || sourcePathname !== "/en/example/recent") {
          return null;
        }
        return promotedMatch;
      },
      matchRoute: () => null,
    });

    const headers = createRscRequestHeaders({ interceptionContext: "/en/example/recent" });
    headers.set("next-action", "interception-action");
    const rscUrl = await createRscRequestUrl("/docs/en/intercepted", headers);
    const response = await handler(
      new Request(`https://example.test${rscUrl}`, {
        headers,
        method: "POST",
      }),
      null,
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("intercepted-action");
    expect(handleServerActionRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "interception-action",
        cleanPathname: "/en/intercepted",
        interceptionContext: "/en/example/recent",
        routeMatch: promotedMatch,
      }),
    );
  });

  it("keeps interception-only targets unavailable to direct document requests", async () => {
    const matchInterceptRoute = vi.fn(() => ({ route: createPageRoute(), params: {} }));
    const dispatchMatchedPage = vi.fn(async () => new Response("intercepted", { status: 200 }));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchInterceptRoute,
      matchRoute: () => null,
    });

    const response = await handler(
      new Request("https://example.test/docs/en/intercepted", {
        headers: { "x-vinext-interception-context": "/en/example" },
      }),
      null,
    );

    expect(response.status).toBe(404);
    expect(matchInterceptRoute).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("allows independent Next.js blur width and quality exceptions in pure App Router dev", async () => {
    // The blur quality exception (q=70) is only observable when `qualities` is
    // configured — with an unset allowlist any quality 1-100 is permitted, so
    // pin it to [75] to exercise the dev-only exception itself.
    const handler = createHandler({ imageConfig: { qualities: [75] } });
    for (const query of ["url=%2Fimg.jpg&w=8&q=75", "url=%2Fimg.jpg&w=640&q=70"]) {
      const response = await handler(
        new Request(`https://example.test/docs/_next/image?${query}`),
        null,
      );
      expect(response.status).toBe(302);
    }
  });

  it("rejects Next.js blur width and quality exceptions in production", async () => {
    const handler = createHandler({ isDev: false, imageConfig: { qualities: [75] } });
    for (const query of ["url=%2Fimg.jpg&w=8&q=75", "url=%2Fimg.jpg&w=640&q=70"]) {
      const response = await handler(
        new Request(`https://example.test/docs/_next/image?${query}`),
        null,
      );
      expect(response.status).toBe(400);
    }
  });

  it("allows any quality 1-100 in production when images.qualities is unset", async () => {
    // Deliberately generous (Next.js 14/15 behaviour, not Next.js 16's [75]
    // default): an unset `qualities` accepts any 1-100, so q=70 is a normal
    // quality even in production.
    const handler = createHandler({ isDev: false });
    const response = await handler(
      new Request("https://example.test/docs/_next/image?url=%2Fimg.jpg&w=640&q=70"),
      null,
    );
    expect(response.status).toBe(302);
  });

  it("wraps dispatch responses with request-scoped finalization", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const handler = createHandler({ dispatchMatchedPage });

    const response = await handler(new Request("https://example.test/docs/about"), null);

    expect(dispatchMatchedPage).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-test-header")).toBe("applied");
    expect(response.headers.get("vary")).toBe(VINEXT_RSC_VARY_HEADER);
  });

  it("keeps middleware cache headers above staged config and renderer headers", async () => {
    const dispatchResponseStage = vi.fn(
      async () =>
        new Response("staged-page", {
          headers: { "Cache-Control": "public, s-maxage=120" },
        }),
    );
    const handler = createHandler({
      configHeaders: [
        {
          source: "/about",
          headers: [{ key: "Cache-Control", value: "public, s-maxage=60" }],
        },
      ],
      middlewareModule: {
        default() {
          return new Response(null, {
            headers: {
              "Cache-Control": "private, no-store",
              "x-middleware-next": "1",
            },
          });
        },
      },
    });

    const response = await handler(
      new Request("https://example.test/docs/about"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    await expect(response.text()).resolves.toBe("staged-page");
  });

  // Next.js also serves JSON at data URLs with trailingSlash enabled:
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-trailing-slash/test/index.test.ts
  describe.each(["", "/docs"])("Pages data canonicalization (basePath=%s)", (basePath) => {
    it.each([
      { trailingSlash: false, page: "index" },
      { trailingSlash: false, page: "legacy-static" },
      { trailingSlash: false, page: "legacy-data/one" },
      { trailingSlash: true, page: "index" },
      { trailingSlash: true, page: "legacy-static" },
      { trailingSlash: true, page: "legacy-data/one" },
    ])(
      "serves $page data without a document redirect (trailingSlash=$trailingSlash)",
      async ({ trailingSlash, page }) => {
        const renderPagesFallback = vi.fn(
          async ({ pagesDataRequest }: { pagesDataRequest?: Request | null }) =>
            Response.json({ url: pagesDataRequest?.url }),
        );
        const handler = createHandler({
          basePath,
          trailingSlash,
          configHeaders: [],
          matchRequestRoute: () => null,
          matchRoute: () => null,
          renderPagesFallback,
        });

        const response = await handler(
          new Request(`https://example.test${basePath}/_next/data/build-id/${page}.json?q=kept`),
          null,
        );

        expect(response.status).toBe(200);
        expect(response.headers.has("location")).toBe(false);
        const data = await response.json();
        expect(new URL(data.url).search).toBe("?q=kept");
        expect(renderPagesFallback).toHaveBeenCalledTimes(1);
        expect(renderPagesFallback).toHaveBeenCalledWith(
          expect.objectContaining({ isDataRequest: true }),
        );
      },
    );

    it.each([false, true])(
      "still canonicalizes documents with a forged data header (trailingSlash=%s)",
      async (trailingSlash) => {
        const handler = createHandler({ basePath, trailingSlash, configHeaders: [] });
        const pathname = `/about${trailingSlash ? "" : "/"}`;
        const response = await handler(
          new Request(`https://example.test${basePath}${pathname}?q=kept`, {
            headers: { "x-nextjs-data": "1" },
          }),
          null,
        );

        expect(response.status).toBe(308);
        expect(response.headers.get("location")).toBe(
          `${basePath}/about${trailingSlash ? "/" : ""}?q=kept`,
        );
      },
    );
  });

  it("does not trailing-slash redirect RSC requests built from already-canonical trailingSlash paths", async () => {
    const headers = createRscRequestHeaders();
    const requestPath = await createRscRequestUrl("/about/", headers);
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const route = createPageRoute({ pattern: "/about/", routeSegments: ["about"] });
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchRoute(pathname: string) {
        return pathname === "/about/" ? { params: {}, route } : null;
      },
      trailingSlash: true,
    });

    const response = await handler(
      new Request(`https://example.test/docs${requestPath}`, { headers }),
      null,
    );

    expect(response.status).toBe(200);
    expect(response.headers.has("location")).toBe(false);
    expect(dispatchMatchedPage).toHaveBeenCalledTimes(1);
  });

  it("does not trailing-slash redirect extensionless metadata image routes", async () => {
    const handler = createHandler({
      configHeaders: [],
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
            default: async () =>
              new Response("icon bytes", { headers: { "content-type": "image/png" } }),
          },
        },
      ],
      trailingSlash: true,
    });

    const response = await handler(new Request("https://example.test/docs/icon"), null);

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toBe("icon bytes");
  });

  describe.each([true, false])("multipart Route Handlers (isDev=%s)", (isDev) => {
    it.each(["text", "file"] as const)(
      "receives a complete %s payload larger than the Server Actions body limit",
      async (kind) => {
        const maxActionBodySize = 1024 * 1024;
        const payload = "x".repeat(maxActionBodySize + 1);
        const formData = new FormData();
        if (kind === "text") {
          formData.set("message", payload);
        } else {
          formData.set("image", new Blob([payload], { type: "image/bmp" }), "image.bmp");
        }
        const request = new Request("https://example.test/docs/upload", {
          method: "POST",
          body: formData,
        });
        expect(request.headers.has("content-length")).toBe(false);

        const route = createPageRoute({
          __loadPage: undefined,
          __loadRouteHandler() {},
          page: null,
          pattern: "/upload",
          routeHandler: { GET: () => new Response("route") },
          routeSegments: ["upload"],
        });
        const handleProgressiveActionRequest = vi.fn<
          NonNullable<HandlerOptions["handleProgressiveActionRequest"]>
        >(async ({ request }) => {
          try {
            await readActionFormDataWithLimit(request.clone(), maxActionBodySize);
            return null;
          } catch (error) {
            if (!(error instanceof Error) || error.message !== "Request body too large") {
              throw error;
            }
            return new Response("Payload Too Large", { status: 413 });
          }
        });
        const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(
          async ({ request }) => {
            expect(request.bodyUsed).toBe(false);
            const body = await request.formData();
            if (kind === "text") {
              expect(body.get("message")).toBe(payload);
            } else {
              const image = body.get("image");
              expect(image).toBeInstanceOf(File);
              if (!(image instanceof File)) throw new Error("Expected uploaded file");
              expect(image.name).toBe("image.bmp");
              expect(image.type).toBe("image/bmp");
              expect(image.size).toBe(payload.length);
              expect(await image.text()).toBe(payload);
            }
            return new Response("uploaded", { status: 200 });
          },
        );
        const handler = createHandler({
          configHeaders: [],
          isDev,
          handleProgressiveActionRequest,
          dispatchMatchedRouteHandler,
          matchRoute: (pathname) => (pathname === "/upload" ? { route, params: {} } : null),
        });

        const response = await handler(request, null);

        expect(response.status).toBe(200);
        expect(await response.text()).toBe("uploaded");
        expect(dispatchMatchedRouteHandler).toHaveBeenCalledOnce();
        expect(handleProgressiveActionRequest).not.toHaveBeenCalled();
      },
    );
  });

  it("runs progressive actions for a page that an afterFiles rewrite reaches from a dynamic route handler", async () => {
    const dynamicRouteHandler = createPageRoute({
      __loadPage: undefined,
      __loadRouteHandler() {},
      isDynamic: true,
      page: null,
      pattern: "/api/:slug",
      routeHandler: { GET: () => new Response("route") },
      routeSegments: ["api", "[slug]"],
    });
    const aboutPage = createPageRoute();
    const emptyParams: Record<string, string | string[]> = {};
    const handleProgressiveActionRequest = vi.fn<
      NonNullable<HandlerOptions["handleProgressiveActionRequest"]>
    >(async () => null);
    const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(
      async () => new Response("route", { status: 200 }),
    );
    const dispatchMatchedPage = vi.fn(
      async ({ route }: { route: TestRoute }) =>
        new Response(`page:${route.pattern}`, { status: 200 }),
    );
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        afterFiles: [{ source: "/api/legacy-form", destination: "/about" }],
        beforeFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
      dispatchMatchedRouteHandler,
      handleProgressiveActionRequest,
      matchRoute: (pathname) => {
        if (pathname === "/about") return { params: emptyParams, route: aboutPage };
        if (pathname.startsWith("/api/")) {
          return { params: { slug: pathname.slice("/api/".length) }, route: dynamicRouteHandler };
        }
        return null;
      },
    });
    const body = new FormData();
    body.set("message", "hello");

    const response = await handler(
      new Request("https://example.test/docs/api/legacy-form", { method: "POST", body }),
      null,
    );

    expect(await response.text()).toBe("page:/about");
    expect(handleProgressiveActionRequest).toHaveBeenCalledOnce();
    expect(handleProgressiveActionRequest).toHaveBeenCalledWith(
      expect.objectContaining({ routeMatch: { params: emptyParams, route: aboutPage } }),
    );
    expect(dispatchMatchedRouteHandler).not.toHaveBeenCalled();
  });

  describe("progressive actions after late routing", () => {
    const routeHandler = createPageRoute({
      __loadPage: undefined,
      __loadRouteHandler() {},
      page: null,
      pattern: "/upload",
      routeHandler: { GET: () => new Response("route") },
      routeSegments: ["upload"],
    });
    const aboutPage = createPageRoute();
    const dynamicPage = createPageRoute({
      isDynamic: true,
      pattern: "/:slug",
      routeSegments: ["[slug]"],
    });
    const emptyParams: Record<string, string | string[]> = {};
    const multipartPost = (pathname: string) => {
      const body = new FormData();
      body.set("message", "hello");
      return new Request(`https://example.test/docs${pathname}`, { method: "POST", body });
    };
    const createProgressiveHandler = (overrides: Partial<TestHandlerOptions>) => {
      const handleProgressiveActionRequest = vi.fn<
        NonNullable<HandlerOptions["handleProgressiveActionRequest"]>
      >(async () => null);
      const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(
        async () => new Response("route", { status: 200 }),
      );
      const dispatchMatchedPage = vi.fn(
        async ({ route }: { route: TestRoute }) =>
          new Response(`page:${route.pattern}`, { status: 200 }),
      );
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        dispatchMatchedRouteHandler,
        handleProgressiveActionRequest,
        ...overrides,
      });
      return {
        dispatchMatchedPage,
        dispatchMatchedRouteHandler,
        handleProgressiveActionRequest,
        handler,
      };
    };

    it.each(["afterFiles", "fallback"] as const)(
      "skips them for a route handler reached through %s rewrites",
      async (phase) => {
        const { dispatchMatchedRouteHandler, handleProgressiveActionRequest, handler } =
          createProgressiveHandler({
            configRewrites: {
              afterFiles: [],
              beforeFiles: [],
              fallback: [],
              [phase]: [{ source: "/upload-alias", destination: "/upload" }],
            },
            matchRoute: (pathname) =>
              pathname === "/upload" ? { params: emptyParams, route: routeHandler } : null,
          });

        const response = await handler(multipartPost("/upload-alias"), null);

        expect(await response.text()).toBe("route");
        expect(dispatchMatchedRouteHandler).toHaveBeenCalledOnce();
        expect(handleProgressiveActionRequest).not.toHaveBeenCalled();
      },
    );

    it("skips them for an unrewritten dynamic route handler", async () => {
      const dynamicRouteHandler = createPageRoute({
        __loadPage: undefined,
        __loadRouteHandler() {},
        isDynamic: true,
        page: null,
        pattern: "/api/:slug",
        routeHandler: { GET: () => new Response("route") },
        routeSegments: ["api", "[slug]"],
      });
      const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(
        async ({ request }) => {
          const message = (await request.formData()).get("message");
          return new Response(typeof message === "string" ? message : null);
        },
      );
      const { handleProgressiveActionRequest, handler } = createProgressiveHandler({
        dispatchMatchedRouteHandler,
        matchRoute: (pathname) =>
          pathname.startsWith("/api/")
            ? { params: { slug: pathname.slice("/api/".length) }, route: dynamicRouteHandler }
            : null,
      });

      const response = await handler(multipartPost("/api/upload"), null);

      expect(await response.text()).toBe("hello");
      expect(dispatchMatchedRouteHandler).toHaveBeenCalledOnce();
      expect(handleProgressiveActionRequest).not.toHaveBeenCalled();
    });

    it.each(["afterFiles", "fallback"] as const)(
      "skips them for a %s external rewrite",
      async (phase) => {
        const receivedBodies: string[] = [];
        const server = createServer((req, res) => {
          let body = "";
          req.setEncoding("utf8");
          req.on("data", (chunk: string) => (body += chunk));
          req.on("end", () => {
            receivedBodies.push(body);
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("upstream");
          });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address() as AddressInfo;

        try {
          const { handleProgressiveActionRequest, handler } = createProgressiveHandler({
            configRewrites: {
              afterFiles: [],
              beforeFiles: [],
              fallback: [],
              [phase]: [
                {
                  source: "/proxy-upload",
                  destination: `http://127.0.0.1:${address.port}/upload`,
                },
              ],
            },
            matchRoute: () => null,
          });

          const response = await handler(multipartPost("/proxy-upload"), null);

          expect(await response.text()).toBe("upstream");
          expect(receivedBodies).toHaveLength(1);
          expect(receivedBodies[0]).toContain('name="message"');
          expect(receivedBodies[0]).toContain("hello");
          expect(handleProgressiveActionRequest).not.toHaveBeenCalled();
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      },
    );

    it("skips them when an afterFiles rewrite moves a dynamic page match to a route handler", async () => {
      const { dispatchMatchedRouteHandler, handleProgressiveActionRequest, handler } =
        createProgressiveHandler({
          configRewrites: {
            afterFiles: [{ source: "/upload-alias", destination: "/upload" }],
            beforeFiles: [],
            fallback: [],
          },
          matchRoute: (pathname) => {
            if (pathname === "/upload") return { params: emptyParams, route: routeHandler };
            return { params: { slug: pathname.slice(1) }, route: dynamicPage };
          },
        });

      const response = await handler(multipartPost("/upload-alias"), null);

      expect(await response.text()).toBe("route");
      expect(dispatchMatchedRouteHandler).toHaveBeenCalledOnce();
      expect(handleProgressiveActionRequest).not.toHaveBeenCalled();
    });

    it("skips them for a Pages route", async () => {
      const { handleProgressiveActionRequest, handler } = createProgressiveHandler({
        matchRoute: () => null,
        renderPagesFallback: async () => new Response("pages", { status: 200 }),
      });

      const response = await handler(multipartPost("/pages-upload"), null);

      expect(await response.text()).toBe("pages");
      expect(handleProgressiveActionRequest).not.toHaveBeenCalled();
    });

    it("runs them against the page an afterFiles rewrite reaches", async () => {
      const { dispatchMatchedPage, handleProgressiveActionRequest, handler } =
        createProgressiveHandler({
          configRewrites: {
            afterFiles: [{ source: "/about-alias", destination: "/about" }],
            beforeFiles: [],
            fallback: [],
          },
          matchRoute: (pathname) =>
            pathname === "/about" ? { params: emptyParams, route: aboutPage } : null,
        });

      const response = await handler(multipartPost("/about-alias"), null);

      expect(await response.text()).toBe("page:/about");
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
      expect(handleProgressiveActionRequest).toHaveBeenCalledOnce();
      expect(handleProgressiveActionRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          cleanPathname: "/about",
          routeMatch: { params: emptyParams, route: aboutPage },
        }),
      );
    });

    it("skips them when a Pages route outranks a dynamic page match", async () => {
      const { dispatchMatchedPage, handleProgressiveActionRequest, handler } =
        createProgressiveHandler({
          matchRoute: (pathname) => ({ params: { slug: pathname.slice(1) }, route: dynamicPage }),
          renderPagesFallback: async () => new Response("pages", { status: 200 }),
        });

      const response = await handler(multipartPost("/contact"), null);

      expect(await response.text()).toBe("pages");
      expect(dispatchMatchedPage).not.toHaveBeenCalled();
      expect(handleProgressiveActionRequest).not.toHaveBeenCalled();
    });

    it.each([
      ["/blog/[slug]", false],
      ["/blog/[slug]/", true],
    ])(
      "runs them on the literal path %s of a dynamic page and renders that page",
      async (pathname, trailingSlash) => {
        const blogPage = createPageRoute({
          isDynamic: true,
          params: ["slug"],
          pattern: "/blog/:slug",
          routeSegments: ["blog", "[slug]"],
        });
        const renderPagesFallback = vi.fn(async () => new Response("pages"));
        const { dispatchMatchedRouteHandler, handleProgressiveActionRequest, handler } =
          createProgressiveHandler({
            configRewrites: {
              afterFiles: [{ source: "/blog/:slug", destination: "/upload" }],
              beforeFiles: [],
              fallback: [],
            },
            matchRoute: (routePathname) => {
              if (routePathname === "/upload") return { params: emptyParams, route: routeHandler };
              return routePathname.startsWith("/blog/")
                ? {
                    params: { slug: routePathname.slice("/blog/".length).replace(/\/$/, "") },
                    route: blogPage,
                  }
                : null;
            },
            renderPagesFallback,
            trailingSlash,
          });

        const response = await handler(multipartPost(pathname), null);

        expect(await response.text()).toBe("page:/blog/:slug");
        expect(handleProgressiveActionRequest).toHaveBeenCalledWith(
          expect.objectContaining({ routeMatch: { params: { slug: "[slug]" }, route: blogPage } }),
        );
        expect(dispatchMatchedRouteHandler).not.toHaveBeenCalled();
        expect(renderPagesFallback).not.toHaveBeenCalled();
      },
    );

    it("runs them with an empty action header on the page an afterFiles rewrite reaches", async () => {
      const { handleProgressiveActionRequest, handler } = createProgressiveHandler({
        configRewrites: {
          afterFiles: [{ source: "/:slug", destination: "/about" }],
          beforeFiles: [],
          fallback: [],
        },
        matchRoute: (pathname) =>
          pathname === "/about"
            ? { params: emptyParams, route: aboutPage }
            : { params: { slug: pathname.slice(1) }, route: dynamicPage },
      });
      const request = multipartPost("/hello");
      request.headers.set("next-action", "");

      const response = await handler(request, null);

      expect(await response.text()).toBe(`page:${aboutPage.pattern}`);
      expect(handleProgressiveActionRequest).toHaveBeenCalledWith(
        expect.objectContaining({ routeMatch: { params: emptyParams, route: aboutPage } }),
      );
    });

    it("runs them with the root params of the page an afterFiles rewrite reaches", async () => {
      const localizedPage = createPageRoute({
        isDynamic: true,
        params: ["lang"],
        pattern: "/:lang/contact",
        rootParamNames: ["lang"],
        routeSegments: ["[lang]", "contact"],
      });
      let observedRootParams: unknown = null;
      const handleProgressiveActionRequest = vi.fn<
        NonNullable<HandlerOptions["handleProgressiveActionRequest"]>
      >(async () => {
        const { getCurrentRootParams } =
          await import("../packages/vinext/src/shims/root-params.js");
        observedRootParams = getCurrentRootParams();
        return null;
      });
      const { handler } = createProgressiveHandler({
        configRewrites: {
          afterFiles: [{ source: "/contact-alias", destination: "/en/contact" }],
          beforeFiles: [],
          fallback: [],
        },
        handleProgressiveActionRequest,
        matchRoute: (pathname) =>
          pathname === "/en/contact" ? { params: { lang: "en" }, route: localizedPage } : null,
      });

      await handler(multipartPost("/contact-alias"), null);

      expect(handleProgressiveActionRequest).toHaveBeenCalledOnce();
      expect(observedRootParams).toEqual({ lang: "en" });
    });

    it.each(["afterFiles", "fallback"] as const)(
      "renders a failed action on the page that %s rewrites reach",
      async (phase) => {
        const actionError = new Error("action failed");
        const rewrite = { source: "/about-alias", destination: "/about" };
        const handleProgressiveActionRequest = vi.fn<
          NonNullable<TestHandlerOptions["handleProgressiveActionRequest"]>
        >(async () => ({
          actionError,
          actionFailed: true,
          draftCookie: null,
          formState: null,
          kind: "form-state",
          pendingCookies: [],
          revalidationKind: 0,
        }));
        const { dispatchMatchedPage, handler } = createProgressiveHandler({
          configRewrites: {
            afterFiles: phase === "afterFiles" ? [rewrite] : [],
            beforeFiles: [],
            fallback: phase === "fallback" ? [rewrite] : [],
          },
          handleProgressiveActionRequest,
          matchRoute: (pathname) =>
            pathname === "/about" ? { params: emptyParams, route: aboutPage } : null,
        });

        await handler(multipartPost("/about-alias"), null);

        expect(handleProgressiveActionRequest).toHaveBeenCalledWith(
          expect.objectContaining({
            cleanPathname: "/about",
            routeMatch: { params: emptyParams, route: aboutPage },
          }),
        );
        expect(dispatchMatchedPage).toHaveBeenCalledWith(
          expect.objectContaining({
            actionError,
            actionFailed: true,
            formState: null,
            isProgressiveActionRender: true,
            middlewareContext: expect.objectContaining({ status: 500 }),
          }),
        );
      },
    );

    it("still runs them for an unmatched route", async () => {
      const { handleProgressiveActionRequest, handler } = createProgressiveHandler({
        matchRoute: () => null,
      });

      const response = await handler(multipartPost("/missing"), null);

      expect(response.status).toBe(404);
      expect(handleProgressiveActionRequest).toHaveBeenCalledOnce();
      expect(handleProgressiveActionRequest).toHaveBeenCalledWith(
        expect.objectContaining({ routeMatch: null }),
      );
    });
  });

  describe("server actions after late routing", () => {
    const routeHandler = createPageRoute({
      __loadPage: undefined,
      __loadRouteHandler() {},
      page: null,
      pattern: "/upload",
      routeHandler: { GET: () => new Response("route") },
      routeSegments: ["upload"],
    });
    const aboutPage = createPageRoute();
    const dynamicPage = createPageRoute({
      isDynamic: true,
      pattern: "/:slug",
      routeSegments: ["[slug]"],
    });
    const emptyParams: Record<string, string | string[]> = {};
    const actionPost = (pathname: string, origin = "https://example.test") =>
      new Request(`${origin}/docs${pathname}`, {
        method: "POST",
        // A well-formed `<reference>#<export>` id: a malformed one is a 400
        // before any routing (see server-action-not-found.ts).
        headers: {
          "content-type": "text/plain;charset=UTF-8",
          "next-action": "/app/actions.ts#action",
        },
        body: "[]",
      });
    const createActionHandler = (overrides: Partial<TestHandlerOptions>) => {
      const handleServerActionRequest = vi.fn<
        NonNullable<HandlerOptions["handleServerActionRequest"]>
      >(async ({ routeMatch }) => new Response(`action:${routeMatch?.route.pattern ?? "none"}`));
      const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(
        async ({ request }) => new Response(`route:${await request.text()}`, { status: 200 }),
      );
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedRouteHandler,
        handleServerActionRequest,
        ...overrides,
      });
      return { dispatchMatchedRouteHandler, handleServerActionRequest, handler };
    };

    it("leaves them to a statically matched route handler", async () => {
      const { dispatchMatchedRouteHandler, handleServerActionRequest, handler } =
        createActionHandler({
          matchRoute: (pathname) =>
            pathname === "/upload" ? { params: emptyParams, route: routeHandler } : null,
        });

      const response = await handler(actionPost("/upload"), null);

      expect(await response.text()).toBe("route:[]");
      expect(dispatchMatchedRouteHandler).toHaveBeenCalledOnce();
      expect(handleServerActionRequest).not.toHaveBeenCalled();
    });

    it("leaves them to a route handler in a build without server actions", async () => {
      const { handler } = createActionHandler({
        handleServerActionRequest: undefined,
        matchRoute: (pathname) =>
          pathname === "/upload" ? { params: emptyParams, route: routeHandler } : null,
      });

      const response = await handler(actionPost("/upload"), null);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("route:[]");
    });

    it("leaves them to an unrewritten dynamic route handler", async () => {
      const dynamicRouteHandler = createPageRoute({
        __loadPage: undefined,
        __loadRouteHandler() {},
        isDynamic: true,
        page: null,
        pattern: "/api/:slug",
        routeHandler: { GET: () => new Response("route") },
        routeSegments: ["api", "[slug]"],
      });
      const { dispatchMatchedRouteHandler, handleServerActionRequest, handler } =
        createActionHandler({
          matchRoute: (pathname) =>
            pathname.startsWith("/api/")
              ? { params: { slug: pathname.slice("/api/".length) }, route: dynamicRouteHandler }
              : null,
        });

      const response = await handler(actionPost("/api/upload"), null);

      expect(await response.text()).toBe("route:[]");
      expect(dispatchMatchedRouteHandler).toHaveBeenCalledOnce();
      expect(handleServerActionRequest).not.toHaveBeenCalled();
    });

    it.each(["afterFiles", "fallback"] as const)(
      "leaves them to a route handler that %s rewrites reach",
      async (phase) => {
        const { dispatchMatchedRouteHandler, handleServerActionRequest, handler } =
          createActionHandler({
            configRewrites: {
              afterFiles: [],
              beforeFiles: [],
              fallback: [],
              [phase]: [{ source: "/upload-alias", destination: "/upload" }],
            },
            matchRoute: (pathname) =>
              pathname === "/upload" ? { params: emptyParams, route: routeHandler } : null,
          });

        const response = await handler(actionPost("/upload-alias"), null);

        expect(await response.text()).toBe("route:[]");
        expect(dispatchMatchedRouteHandler).toHaveBeenCalledOnce();
        expect(handleServerActionRequest).not.toHaveBeenCalled();
      },
    );

    it.each(["afterFiles", "fallback"] as const)(
      "proxies them through %s external rewrites",
      async (phase) => {
        const received: { action: string | undefined; body: string }[] = [];
        const server = createServer((req, res) => {
          let body = "";
          req.setEncoding("utf8");
          req.on("data", (chunk: string) => (body += chunk));
          req.on("end", () => {
            received.push({ action: req.headers["next-action"] as string | undefined, body });
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("upstream");
          });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address() as AddressInfo;

        try {
          const { handleServerActionRequest, handler } = createActionHandler({
            configRewrites: {
              afterFiles: [],
              beforeFiles: [],
              fallback: [],
              [phase]: [
                { source: "/proxy", destination: `http://127.0.0.1:${address.port}/upload` },
              ],
            },
            matchRoute: () => null,
          });

          const response = await handler(actionPost("/proxy"), null);

          expect(await response.text()).toBe("upstream");
          expect(received).toEqual([{ action: "/app/actions.ts#action", body: "[]" }]);
          expect(handleServerActionRequest).not.toHaveBeenCalled();
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      },
    );

    it("leaves them to a Pages route", async () => {
      const { handleServerActionRequest, handler } = createActionHandler({
        matchRoute: () => null,
        renderPagesFallback: async ({ request }) => new Response(`pages:${await request.text()}`),
      });

      const response = await handler(actionPost("/legacy"), null);

      expect(await response.text()).toBe("pages:[]");
      expect(handleServerActionRequest).not.toHaveBeenCalled();
    });

    it("leaves them to a Pages route that outranks a dynamic page match", async () => {
      const { handleServerActionRequest, handler } = createActionHandler({
        matchRoute: (pathname) => ({ params: { slug: pathname.slice(1) }, route: dynamicPage }),
        renderPagesFallback: async () => new Response("pages"),
      });

      const response = await handler(actionPost("/legacy"), null);

      expect(await response.text()).toBe("pages");
      expect(handleServerActionRequest).not.toHaveBeenCalled();
    });

    it("runs them against the page an afterFiles rewrite moves a dynamic match to", async () => {
      const { handleServerActionRequest, handler } = createActionHandler({
        configRewrites: {
          afterFiles: [{ source: "/about-alias", destination: "/about" }],
          beforeFiles: [],
          fallback: [],
        },
        matchRoute: (pathname) =>
          pathname === "/about"
            ? { params: emptyParams, route: aboutPage }
            : { params: { slug: pathname.slice(1) }, route: dynamicPage },
      });

      const response = await handler(actionPost("/about-alias"), null);

      expect(await response.text()).toBe("action:/about");
      expect(handleServerActionRequest).toHaveBeenCalledOnce();
      expect(handleServerActionRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          cleanPathname: "/about",
          routeMatch: { params: emptyParams, route: aboutPage },
          routePathname: "/about",
        }),
      );
    });

    it.each(["afterFiles", "fallback"] as const)(
      "runs them against the page that %s rewrites reach from an unmatched path",
      async (phase) => {
        const { handleServerActionRequest, handler } = createActionHandler({
          configRewrites: {
            afterFiles: [],
            beforeFiles: [],
            fallback: [],
            [phase]: [{ source: "/about-alias", destination: "/about" }],
          },
          matchRoute: (pathname) =>
            pathname === "/about" ? { params: emptyParams, route: aboutPage } : null,
        });

        const response = await handler(actionPost("/about-alias"), null);

        expect(await response.text()).toBe("action:/about");
        expect(handleServerActionRequest).toHaveBeenCalledWith(
          expect.objectContaining({
            cleanPathname: "/about",
            routeMatch: { params: emptyParams, route: aboutPage },
          }),
        );
      },
    );

    it("runs actions on the literal path of a dynamic owner before afterFiles rewrites", async () => {
      const blogPage = createPageRoute({
        isDynamic: true,
        params: ["slug"],
        pattern: "/blog/:slug",
        routeSegments: ["blog", "[slug]"],
      });
      const { handler } = createActionHandler({
        configRewrites: {
          afterFiles: [{ source: "/blog/:slug", destination: "/about" }],
          beforeFiles: [],
          fallback: [],
        },
        matchRoute: (pathname) => {
          if (pathname === "/about") return { params: emptyParams, route: aboutPage };
          return pathname.startsWith("/blog/")
            ? { params: { slug: pathname.slice("/blog/".length) }, route: blogPage }
            : null;
        },
      });

      const forwarded = await handler(actionPost("/blog/[slug]"), null);
      const rewritten = await handler(actionPost("/blog/hello"), null);

      expect(await forwarded.text()).toBe("action:/blog/:slug");
      expect(await rewritten.text()).toBe("action:/about");
    });

    it("runs actions on the literal path of a dynamic owner before Pages routes", async () => {
      const blogPage = createPageRoute({
        isDynamic: true,
        params: ["slug"],
        pattern: "/blog/:slug",
        routeSegments: ["blog", "[slug]"],
      });
      const renderPagesFallback = vi.fn(async () => new Response("pages"));
      const { handler } = createActionHandler({
        matchRoute: (pathname) =>
          pathname.startsWith("/blog/")
            ? { params: { slug: pathname.slice("/blog/".length) }, route: blogPage }
            : null,
        renderPagesFallback,
      });

      const forwarded = await handler(actionPost("/blog/[slug]"), null);
      const direct = await handler(actionPost("/blog/hello"), null);

      expect(await forwarded.text()).toBe("action:/blog/:slug");
      expect(await direct.text()).toBe("pages");
    });

    it("runs actions on an encoded literal path of a dynamic owner", async () => {
      const cafePage = createPageRoute({
        isDynamic: true,
        params: ["id"],
        pattern: "/café/:id",
        routeSegments: ["café", "[id]"],
      });
      const { handler } = createActionHandler({
        configRewrites: {
          afterFiles: [{ source: "/:segment/:id", destination: "/about" }],
          beforeFiles: [],
          fallback: [],
        },
        matchRoute: (pathname) => {
          if (pathname === "/about") return { params: emptyParams, route: aboutPage };
          return pathname.startsWith("/café/")
            ? { params: { id: pathname.slice("/café/".length) }, route: cafePage }
            : null;
        },
      });

      // Forwarding builds the owner URL from its pattern, so the path arrives encoded.
      const response = await handler(actionPost("/caf%C3%A9/[id]"), null);

      expect(await response.text()).toBe("action:/café/:id");
    });

    it("runs actions on a literal owner path that a beforeFiles rewrite reaches", async () => {
      const blogPage = createPageRoute({
        isDynamic: true,
        params: ["slug"],
        pattern: "/blog/:slug",
        routeSegments: ["blog", "[slug]"],
      });
      const { handler } = createActionHandler({
        configRewrites: {
          afterFiles: [{ source: "/blog/:slug", destination: "/about" }],
          beforeFiles: [{ source: "/owner", destination: "/blog/[slug]" }],
          fallback: [],
        },
        matchRoute: (pathname) => {
          if (pathname === "/about") return { params: emptyParams, route: aboutPage };
          return pathname.startsWith("/blog/")
            ? { params: { slug: pathname.slice("/blog/".length) }, route: blogPage }
            : null;
        },
      });

      const response = await handler(actionPost("/owner"), null);

      expect(await response.text()).toBe("action:/blog/:slug");
    });

    // Next.js serves any App file's literal path from its filesystem check,
    // Route Handlers included. vinext doesn't for any method yet, so a crafted
    // POST to a dynamic handler's literal path keeps the normal late routing,
    // and the action never skips its checks on the page it reaches.
    it("keeps late routing for the literal path of a dynamic route handler", async () => {
      const dynamicRouteHandler = createPageRoute({
        __loadPage: undefined,
        __loadRouteHandler() {},
        isDynamic: true,
        page: null,
        pattern: "/api/:slug",
        routeHandler: { GET: () => new Response("route") },
        routeSegments: ["api", "[slug]"],
      });
      const { dispatchMatchedRouteHandler, handler } = createActionHandler({
        configRewrites: {
          afterFiles: [{ source: "/api/:slug", destination: "/about" }],
          beforeFiles: [],
          fallback: [],
        },
        matchRoute: (pathname) => {
          if (pathname === "/about") return { params: emptyParams, route: aboutPage };
          return pathname.startsWith("/api/")
            ? { params: { slug: pathname.slice("/api/".length) }, route: dynamicRouteHandler }
            : null;
        },
      });

      const response = await handler(actionPost("/api/[slug]"), null);

      expect(await response.text()).toBe("action:/about");
      expect(dispatchMatchedRouteHandler).not.toHaveBeenCalled();
    });

    it("runs them with the root params of the page an afterFiles rewrite reaches", async () => {
      const localizedPage = createPageRoute({
        isDynamic: true,
        params: ["lang"],
        pattern: "/:lang/contact",
        rootParamNames: ["lang"],
        routeSegments: ["[lang]", "contact"],
      });
      let observedRootParams: unknown = null;
      const { handler } = createActionHandler({
        configRewrites: {
          afterFiles: [{ source: "/contact-alias", destination: "/en/contact" }],
          beforeFiles: [],
          fallback: [],
        },
        handleServerActionRequest: async () => {
          const { getCurrentRootParams } =
            await import("../packages/vinext/src/shims/root-params.js");
          observedRootParams = getCurrentRootParams();
          return new Response("action");
        },
        matchRoute: (pathname) =>
          pathname === "/en/contact" ? { params: { lang: "en" }, route: localizedPage } : null,
      });

      await handler(actionPost("/contact-alias"), null);

      expect(observedRootParams).toEqual({ lang: "en" });
    });

    it("answers a page match in a build without server actions with action-not-found", async () => {
      const { handler } = createActionHandler({
        configRewrites: {
          afterFiles: [{ source: "/about-alias", destination: "/about" }],
          beforeFiles: [],
          fallback: [],
        },
        handleServerActionRequest: undefined,
        matchRoute: (pathname) =>
          pathname === "/about" ? { params: emptyParams, route: aboutPage } : null,
      });

      const response = await handler(actionPost("/about-alias"), null);

      expect(response.status).toBe(409);
      expect(response.headers.get("x-nextjs-action-not-found")).toBe("1");
    });

    it("still runs them for an unmatched route", async () => {
      const { handleServerActionRequest, handler } = createActionHandler({
        matchRoute: () => null,
      });

      const response = await handler(actionPost("/missing"), null);

      expect(await response.text()).toBe("action:none");
      expect(handleServerActionRequest).toHaveBeenCalledWith(
        expect.objectContaining({ routeMatch: null }),
      );
    });

    it("lets a Pages route claim an action before fallback rewrites", async () => {
      const { handleServerActionRequest, handler } = createActionHandler({
        configRewrites: {
          beforeFiles: [],
          afterFiles: [{ source: "/alias", destination: "/api/upload" }],
          fallback: [{ source: "/api/upload", destination: "/about" }],
        },
        renderPagesFallback: async (options) =>
          (options.pathname ?? options.url.pathname) === "/api/upload"
            ? new Response("pages-api")
            : null,
      });

      const response = await handler(
        new Request("https://example.test/docs/alias", {
          method: "POST",
          headers: { "content-type": "text/plain;charset=UTF-8", "next-action": "action-id" },
          body: "[]",
        }),
        null,
      );

      expect(await response.text()).toBe("pages-api");
      expect(handleServerActionRequest).not.toHaveBeenCalled();
    });
  });

  it("marks progressive action page renders even when decoded form state is null", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      async handleProgressiveActionRequest() {
        return {
          kind: "form-state",
          formState: null,
          pendingCookies: [],
          draftCookie: null,
          revalidationKind: 0,
        };
      },
    });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=vinext" },
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        formState: null,
        isProgressiveActionRender: true,
      }),
    );
  });

  it("returns HTTP 500 for progressive actions that fail to find a Server Action", async () => {
    const dispatchMatchedPage = vi.fn(async ({ middlewareContext }) =>
      Promise.resolve(new Response("error page", { status: middlewareContext.status ?? 200 })),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      async handleProgressiveActionRequest() {
        return {
          kind: "form-state",
          formState: null,
          actionError: new Error(getServerActionNotFoundMessage(null)),
          actionFailed: true,
          pendingCookies: [],
          draftCookie: null,
          revalidationKind: 0,
        };
      },
    });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=vinext" },
      }),
      null,
    );

    expect(response.status).toBe(500);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        actionFailed: true,
        middlewareContext: expect.objectContaining({ status: 500 }),
      }),
    );
  });

  it("preserves progressive action HTTP fallback status handling", async () => {
    const dispatchMatchedPage = vi.fn(async ({ middlewareContext }) =>
      Promise.resolve(new Response("not found", { status: middlewareContext.status ?? 404 })),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      async handleProgressiveActionRequest() {
        return {
          kind: "form-state",
          formState: null,
          actionError: { digest: "NEXT_NOT_FOUND" },
          actionFailed: true,
          pendingCookies: [],
          draftCookie: null,
          revalidationKind: 0,
        };
      },
    });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=vinext" },
      }),
      null,
    );

    expect(response.status).toBe(404);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        middlewareContext: expect.objectContaining({ status: null }),
      }),
    );
  });

  it("normalizes progressive forbidden fallbacks to Next.js not-found rendering", async () => {
    const dispatchMatchedPage = vi.fn(async ({ actionError, middlewareContext }) =>
      Promise.resolve(
        new Response(JSON.stringify(actionError), { status: middlewareContext.status ?? 404 }),
      ),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      async handleProgressiveActionRequest() {
        return {
          kind: "form-state",
          formState: null,
          actionError: { digest: "NEXT_HTTP_ERROR_FALLBACK;403" },
          actionFailed: true,
          pendingCookies: [],
          draftCookie: null,
          revalidationKind: 0,
        };
      },
    });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=vinext" },
      }),
      null,
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ digest: "NEXT_NOT_FOUND" });
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        actionError: { digest: "NEXT_NOT_FOUND" },
        middlewareContext: expect.objectContaining({ status: null }),
      }),
    );
  });

  // Regression for issue #1483 — `cookies().set(...)` / `cookies().delete(...)`
  // and `draftMode().enable()` invoked inside a no-JS server action must flow
  // through to the page rerender response. Before the fix, those Set-Cookie
  // headers (plus the x-action-revalidated marker) were dropped on the floor
  // because the handler returned the dispatcher's response untouched.
  it("propagates cookies, draft cookie, and revalidation marker from a progressive action to the page response (#1483)", async () => {
    const dispatchMatchedPage = vi.fn(
      async () =>
        new Response("page", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      async handleProgressiveActionRequest() {
        return {
          kind: "form-state",
          formState: null,
          pendingCookies: ["session=abc; Path=/", "theme=dark; Path=/"],
          draftCookie: "__prerender_bypass=secret; Path=/",
          revalidationKind: 1,
        };
      },
    });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=vinext" },
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([
      "session=abc; Path=/",
      "theme=dark; Path=/",
      "__prerender_bypass=secret; Path=/",
    ]);
    expect(response.headers.get("x-action-revalidated")).toBe("1");
  });

  // When an action did not mutate cookies and did not request a revalidation,
  // the page response should NOT carry an x-action-revalidated marker — that
  // header tells the client router cache to invalidate, and emitting it
  // spuriously would force unnecessary refetches.
  it("does not add x-action-revalidated when a progressive action made no mutations (#1483)", async () => {
    const dispatchMatchedPage = vi.fn(
      async () =>
        new Response("page", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      async handleProgressiveActionRequest() {
        return {
          kind: "form-state",
          formState: null,
          pendingCookies: [],
          draftCookie: null,
          revalidationKind: 0,
        };
      },
    });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=vinext" },
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.has("x-action-revalidated")).toBe(false);
  });

  it("asks a Cache Components page for its segment data with its _rsc param, and adds the route's hint tree", async () => {
    // Ported from Next.js 16.4.6: export/routes/app-page.ts collects every
    // prerendered page's segments and prefetch hints. The internal request
    // lacked the cache-busting `_rsc` param, so the handler redirected it and
    // the build got no segments and no hints for any Cache Components page.
    vi.stubEnv("VINEXT_PRERENDER", "1");
    const tree = { name: "", param: null, prefetchHints: 64, slots: null };
    const collectPrefetchHints = vi.fn(async () => tree);
    const dispatchMatchedPage = vi.fn(
      async () =>
        new Response(JSON.stringify({ entry: "static-shell" }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
    );
    const handler = createHandler({ collectPrefetchHints, configHeaders: [], dispatchMatchedPage });
    try {
      const response = await handler(
        new Request(
          `https://example.test${VINEXT_PRERENDER_SEGMENT_DATA_PATH}?pathname=%2Fabout&pattern=%2Fabout`,
          { headers: { [VINEXT_PRERENDER_SECRET_HEADER]: "secret" }, method: "POST" },
        ),
        null,
      );

      expect(response.status).toBe(200);
      expect(dispatchMatchedPage).toHaveBeenCalledOnce();
      const dispatched = (dispatchMatchedPage.mock.calls[0] as unknown[])[0] as {
        request: Request;
      };
      expect(new URL(dispatched.request.url).searchParams.has("_rsc")).toBe(true);
      expect(dispatched.request.headers.get(VINEXT_PRERENDER_SEGMENT_DATA_HEADER)).toBe("1");
      expect(await response.json()).toEqual({ entry: "static-shell", prefetchHints: tree });
      expect(collectPrefetchHints).toHaveBeenCalledWith(
        expect.objectContaining({ pathname: "/about", pattern: "/about" }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses encoded prerender route params for rendering while retaining decoded params for static validation", async () => {
    const previousPrerender = process.env.VINEXT_PRERENDER;
    process.env.VINEXT_PRERENDER = "1";
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const prerenderRoute = createPageRoute({
      isDynamic: true,
      pattern: "/prerender-encoding/:id",
      routeSegments: ["prerender-encoding", "[id]"],
    });
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchRoute(pathname: string) {
        return pathname === "/prerender-encoding/sticks & stones"
          ? {
              params: { id: "sticks & stones" },
              route: prerenderRoute,
            }
          : null;
      },
    });

    try {
      const response = await handler(
        new Request("https://example.test/docs/prerender-encoding/sticks%20%26%20stones", {
          headers: {
            "x-vinext-prerender-secret": "test-secret",
            "x-vinext-prerender-route-params": prerenderRouteParamsHeader({
              routePattern: "/prerender-encoding/:id",
              params: { id: "sticks%20%26%20stones" },
            }),
          },
        }),
        null,
      );

      expect(response.status).toBe(200);
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { id: "sticks%20%26%20stones" },
          staticParamsValidationParams: { id: "sticks & stones" },
        }),
      );
    } finally {
      if (previousPrerender === undefined) {
        delete process.env.VINEXT_PRERENDER;
      } else {
        process.env.VINEXT_PRERENDER = previousPrerender;
      }
    }
  });

  it("ignores encoded prerender route params from a different rewritten route pattern", async () => {
    const previousPrerender = process.env.VINEXT_PRERENDER;
    process.env.VINEXT_PRERENDER = "1";
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const productRoute = createPageRoute({
      isDynamic: true,
      pattern: "/product/:id",
      routeSegments: ["product", "[id]"],
    });
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/source/:slug", destination: "/product/:slug" }],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
      matchRoute(pathname: string) {
        return pathname === "/product/sticks%20%26%20stones"
          ? {
              params: { id: "sticks%20%26%20stones" },
              route: productRoute,
            }
          : null;
      },
    });

    try {
      const response = await handler(
        new Request("https://example.test/docs/source/sticks%20%26%20stones", {
          headers: {
            "x-vinext-prerender-secret": "test-secret",
            "x-vinext-prerender-route-params": prerenderRouteParamsHeader({
              routePattern: "/source/:slug",
              params: { slug: "sticks%20%26%20stones" },
            }),
          },
        }),
        null,
      );

      expect(response.status).toBe(200);
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({
          cleanPathname: "/product/sticks%20%26%20stones",
          params: { id: "sticks%20%26%20stones" },
          staticParamsValidationParams: undefined,
        }),
      );
    } finally {
      if (previousPrerender === undefined) {
        delete process.env.VINEXT_PRERENDER;
      } else {
        process.env.VINEXT_PRERENDER = previousPrerender;
      }
    }
  });

  it("ignores encoded prerender route params when a same-pattern rewrite changes the matched params", async () => {
    const previousPrerender = process.env.VINEXT_PRERENDER;
    process.env.VINEXT_PRERENDER = "1";
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const productRoute = createPageRoute({
      isDynamic: true,
      pattern: "/product/:id",
      routeSegments: ["product", "[id]"],
    });
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/product/:id", destination: "/product/sticks-and-stones" }],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
      matchRoute(pathname: string) {
        return pathname === "/product/sticks-and-stones"
          ? {
              params: { id: "sticks-and-stones" },
              route: productRoute,
            }
          : null;
      },
    });

    try {
      const response = await handler(
        new Request("https://example.test/docs/product/sticks%20%26%20stones", {
          headers: {
            "x-vinext-prerender-secret": "test-secret",
            "x-vinext-prerender-route-params": prerenderRouteParamsHeader({
              routePattern: "/product/:id",
              params: { id: "sticks%20%26%20stones" },
            }),
          },
        }),
        null,
      );

      expect(response.status).toBe(200);
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({
          cleanPathname: "/product/sticks-and-stones",
          params: { id: "sticks-and-stones" },
          staticParamsValidationParams: undefined,
        }),
      );
    } finally {
      if (previousPrerender === undefined) {
        delete process.env.VINEXT_PRERENDER;
      } else {
        process.env.VINEXT_PRERENDER = previousPrerender;
      }
    }
  });

  it("ignores forged prerender route params outside trusted prerender requests", async () => {
    const previousPrerender = process.env.VINEXT_PRERENDER;
    delete process.env.VINEXT_PRERENDER;
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const prerenderRoute = createPageRoute({
      isDynamic: true,
      pattern: "/prerender-encoding/:id",
      routeSegments: ["prerender-encoding", "[id]"],
    });
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchRoute(pathname: string) {
        return pathname === "/prerender-encoding/sticks & stones"
          ? {
              params: { id: "sticks & stones" },
              route: prerenderRoute,
            }
          : null;
      },
    });

    try {
      const response = await handler(
        new Request("https://example.test/docs/prerender-encoding/sticks%20%26%20stones", {
          headers: {
            "x-vinext-prerender-secret": "test-secret",
            "x-vinext-prerender-route-params": prerenderRouteParamsHeader({
              routePattern: "/prerender-encoding/:id",
              params: { id: "forged" },
            }),
          },
        }),
        null,
      );

      expect(response.status).toBe(200);
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { id: "sticks & stones" },
        }),
      );
      expect(dispatchMatchedPage).not.toHaveBeenCalledWith(
        expect.objectContaining({
          staticParamsValidationParams: expect.anything(),
        }),
      );
    } finally {
      if (previousPrerender === undefined) {
        delete process.env.VINEXT_PRERENDER;
      } else {
        process.env.VINEXT_PRERENDER = previousPrerender;
      }
    }
  });

  it("returns config redirects before route dispatch and skips finalization", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const handler = createHandler({
      configRedirects: [{ source: "/old-about", destination: "/about", permanent: true }],
      dispatchMatchedPage,
    });

    const response = await handler(new Request("https://example.test/docs/old-about"), null);

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("/docs/about");
    expect(response.headers.get("x-test-header")).toBeNull();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("matches config redirects through percent-encoded unreserved aliases", async () => {
    // `%6F` is an unreserved `o`, canonicalized at the request boundary, so the
    // alias cannot skip a redirect that its decoded spelling would take.
    const handler = createHandler({
      configHeaders: [],
      configRedirects: [{ source: "/old-about", destination: "/about", permanent: false }],
    });

    const response = await handler(new Request("https://example.test/docs/%6Fld-about"), null);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/docs/about");
  });

  it("does not match config redirects through percent-encoded reserved aliases", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const handler = createHandler({
      configHeaders: [],
      configRedirects: [{ source: "/q&a", destination: "/about", permanent: false }],
      dispatchMatchedPage,
    });

    const response = await handler(new Request("https://example.test/docs/q%26a"), null);

    expect(response.status).toBe(404);
    expect(response.headers.get("location")).toBeNull();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("preserves raw encoding when substituting repeated config redirect captures", async () => {
    const handler = createHandler({
      configHeaders: [],
      configRedirects: [
        {
          source: "/legacy/:id",
          destination: "/target/:id/:id",
          permanent: false,
        },
      ],
    });

    const response = await handler(new Request("https://example.test/docs/legacy/a%252Fb"), null);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/docs/target/a%252Fb/a%252Fb");
  });

  it("does not prepend basePath to opt-out redirects outside basePath", async () => {
    const handler = createHandler({
      configHeaders: [],
      configRedirects: [
        { source: "/outside", destination: "/landing", permanent: false, basePath: false },
      ],
    });

    const response = await handler(new Request("https://example.test/outside"), null);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/landing");
  });

  it("does not prepend basePath when normalizing trailing slashes outside basePath", async () => {
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [
          { source: "/outside", destination: "https://upstream.example/about", basePath: false },
        ],
        afterFiles: [],
        fallback: [],
      },
      trailingSlash: true,
    });

    const response = await handler(new Request("https://example.test/outside"), null);

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("/outside/");
  });

  // Ported from Next.js: test/e2e/skip-trailing-slash-redirect/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/skip-trailing-slash-redirect/index.test.ts
  it.each([
    { trailingSlash: false, pathname: "/docs/about/" },
    { trailingSlash: true, pathname: "/docs/about" },
  ])(
    "serves $pathname without a redirect under skipTrailingSlashRedirect (trailingSlash: $trailingSlash)",
    async ({ trailingSlash, pathname }) => {
      const route = createPageRoute();
      // The real route matcher tolerates either slash form.
      const matchRoute = (pathname: string) =>
        pathname.replace(/\/$/, "") === "/about" ? { params: {}, route } : null;
      const handler = createHandler({
        configHeaders: [],
        matchRoute,
        skipTrailingSlashRedirect: true,
        trailingSlash,
      });

      const response = await handler(new Request(`https://example.test${pathname}`), null);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("page");
    },
  );

  it("preserves raw encoded spelling when normalizing trailing slashes", async () => {
    const handler = createHandler({ configHeaders: [], trailingSlash: true });

    // Only the unreserved `%61` is canonicalized; `%21` keeps its spelling.
    const response = await handler(new Request("https://example.test/docs/%61bout%21"), null);

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("/docs/about%21/");
  });

  it("keeps the real status for config redirects on Pages data requests", async () => {
    // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/middleware-general/test/index.test.ts
    const handler = createHandler({
      configRedirects: [{ source: "/old-about", destination: "/about", permanent: true }],
      matchRoute: () => null,
      renderPagesFallback: async () => new Response("pages-data"),
    });

    const response = await handler(
      new Request("https://example.test/docs/_next/data/build-id/old-about.json"),
      null,
    );

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("/docs/about");
    expect(response.headers.get("x-nextjs-redirect")).toBeNull();
  });

  it("ignores forged data headers for App Router config redirects", async () => {
    const handler = createHandler({
      configRedirects: [{ source: "/old-about", destination: "/about", permanent: true }],
    });

    const response = await handler(
      new Request("https://example.test/docs/old-about", {
        headers: { "x-nextjs-data": "1" },
      }),
      null,
    );

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("/docs/about");
    expect(response.headers.get("x-nextjs-redirect")).toBeNull();
  });

  it("lets middleware redirect headers override earlier matching config headers", async () => {
    // Next.js route order reference:
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-utils/resolve-routes.ts
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const handler = createHandler({
      dispatchMatchedPage,
      middlewareModule: {
        default: () =>
          new Response(null, {
            status: 307,
            headers: {
              Location: "/login",
              "x-test-header": "middleware",
            },
          }),
      },
    });

    const response = await handler(new Request("https://example.test/docs/about"), null);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/login");
    expect(response.headers.get("x-test-header")).toBe("middleware");
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("carries config headers on middleware redirects when middleware does not override them", async () => {
    // Next.js route order reference:
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-utils/resolve-routes.ts
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const handler = createHandler({
      dispatchMatchedPage,
      middlewareModule: {
        default: () =>
          new Response(null, {
            status: 307,
            headers: { Location: "/login" },
          }),
      },
    });

    const response = await handler(new Request("https://example.test/docs/about"), null);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/login");
    expect(response.headers.get("x-test-header")).toBe("applied");
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("applies config headers to redirects that application code returns", async () => {
    // Next.js stages config headers before a page, Route Handler or Pages
    // route runs, so the redirects those return carry them.
    const routeHandlerRoute = createPageRoute({
      __loadPage: undefined,
      __loadRouteHandler() {},
      page: null,
      routeHandler: { GET: () => new Response("route") },
    });
    const pagesOnly = { matchRequestRoute: () => null, matchRoute: () => null };
    const cases: Array<[string, ReturnType<typeof createHandler>, number, string | null]> = [
      [
        "page redirect",
        createHandler({
          dispatchMatchedPage: async () =>
            new Response(null, { status: 307, headers: { Location: "/docs/login" } }),
        }),
        307,
        "applied",
      ],
      [
        "Route Handler Response.redirect()",
        createHandler({
          dispatchMatchedRouteHandler: async () =>
            Response.redirect("https://example.test/docs/login", 308),
          matchRoute: (pathname) =>
            pathname === "/about" ? { params: {}, route: routeHandlerRoute } : null,
        }),
        308,
        "applied",
      ],
      [
        "Pages route redirect",
        createHandler({
          ...pagesOnly,
          renderPagesFallback: async () =>
            new Response(null, { status: 307, headers: { Location: "/docs/login" } }),
        }),
        307,
        "applied",
      ],
      // Next.js answers the locale-detection redirect before staging them.
      [
        "Pages locale redirect",
        createHandler({
          ...pagesOnly,
          renderPagesFallback: async () =>
            markLocaleRedirect(
              new Response(null, { status: 307, headers: { Location: "/docs/fr/about" } }),
            ),
        }),
        307,
        null,
      ],
    ];

    for (const [label, handler, status, header] of cases) {
      const response = await handler(new Request("https://example.test/docs/about"), null);
      expect({
        label,
        status: response.status,
        header: response.headers.get("x-test-header"),
      }).toEqual({ label, status, header });
    }
  });

  it("lets next.config headers meet Route Handler headers like Next.js", async () => {
    // Next.js copies a Node Route Handler's header only where config left
    // none, and appends an edge handler's after config. A page keeps its own.
    const handlerHeaders = {
      "x-collision": "handler",
      "www-authenticate": "Basic realm=handler",
    };
    const configHeaders = [
      {
        source: "/:path*",
        headers: [
          { key: "X-Collision", value: "config" },
          { key: "WWW-Authenticate", value: "Bearer realm=config" },
        ],
      },
    ];
    const routeFor = (runtime?: string) =>
      createPageRoute({
        __loadPage: undefined,
        __loadRouteHandler() {},
        page: null,
        routeHandler: { GET: () => new Response("route"), runtime },
      });
    const cases = [
      { label: "node", route: routeFor(), status: 200 },
      { label: "node 302", route: routeFor(), status: 302 },
      { label: "edge", route: routeFor("edge"), status: 200 },
      { label: "page", route: undefined, status: 200 },
    ];

    const results = [];
    for (const staged of [false, true]) {
      for (const { label, route, status } of cases) {
        const handlerResponse = () =>
          new Response(null, {
            status,
            headers: status === 302 ? { ...handlerHeaders, Location: "/" } : handlerHeaders,
          });
        const handler = createHandler({
          configHeaders,
          dispatchMatchedPage: async () => handlerResponse(),
          dispatchMatchedRouteHandler: async () => handlerResponse(),
          ...(route && {
            matchRoute: (pathname: string) =>
              pathname === "/about" ? { params: {}, route } : null,
          }),
        });
        const response = await handler(
          new Request("https://example.test/docs/about"),
          null,
          false,
          staged ? async () => handlerResponse() : undefined,
        );
        results.push({
          label: `${staged ? "staged " : ""}${label}`,
          collision: response.headers.get("x-collision"),
          challenge: response.headers.get("www-authenticate"),
        });
      }
    }

    const node = { collision: "config", challenge: "Bearer realm=config, Basic realm=handler" };
    const edge = {
      collision: "config, handler",
      challenge: "Bearer realm=config, Basic realm=handler",
    };
    const page = { collision: "handler", challenge: "Basic realm=handler" };
    expect(results).toEqual(
      ["", "staged "].flatMap((prefix) => [
        { label: `${prefix}node`, ...node },
        { label: `${prefix}node 302`, ...node },
        { label: `${prefix}edge`, ...edge },
        { label: `${prefix}page`, ...page },
      ]),
    );
  });

  it("propagates middleware rewrite query parameters to App pages", async () => {
    let pageOptions: Parameters<HandlerOptions["dispatchMatchedPage"]>[0] | undefined;
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage: async (options) => {
        pageOptions = options;
        return new Response("page");
      },
      middlewareModule: {
        default: () =>
          new Response(null, {
            headers: {
              "x-middleware-rewrite": "https://example.test/docs/about?destination=2&same=new",
            },
          }),
      },
    });

    await handler(new Request("https://example.test/docs/source?original=1&same=old"), null);

    expect(Object.fromEntries(pageOptions!.searchParams)).toEqual({
      destination: "2",
      same: "new",
    });
  });

  it("preserves the encoded request pathname for direct interception matching", async () => {
    let pageOptions: Parameters<HandlerOptions["dispatchMatchedPage"]>[0] | undefined;
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage: async (options) => {
        pageOptions = options;
        return new Response("page");
      },
      matchRequestRoute(pathname: string) {
        return pathname === "/about/%2561"
          ? {
              params: {},
              route: createPageRoute({ pattern: "/about/:id", isDynamic: true }),
            }
          : null;
      },
    });

    await handler(new Request("https://example.test/docs/about/%2561"), null);

    expect(pageOptions?.interceptionPathname).toBe("/about/%2561");
  });

  it("uses the normalized rewrite destination for interception matching", async () => {
    let pageOptions: Parameters<HandlerOptions["dispatchMatchedPage"]>[0] | undefined;
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage: async (options) => {
        pageOptions = options;
        return new Response("page");
      },
      middlewareModule: {
        default: () =>
          new Response(null, {
            headers: {
              "x-middleware-rewrite": "https://example.test/docs/about/%2561",
            },
          }),
      },
      matchRoute(pathname: string) {
        return pathname === "/about/%2561"
          ? {
              params: {},
              route: createPageRoute({ pattern: "/about/:id", isDynamic: true }),
            }
          : null;
      },
    });

    await handler(new Request("https://example.test/docs/source"), null);

    expect(pageOptions?.interceptionPathname).toBe("/about/%2561");
  });

  it("treats an explicit middleware rewrite as authoritative after normalization", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("admin"));
    const requestRouteMatch = vi.fn(() => null);
    const rewrittenRoute = createPageRoute({ pattern: "/admin", routeSegments: ["admin"] });
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchRequestRoute: requestRouteMatch,
      matchRoute(pathname: string) {
        return pathname === "/admin" ? { params: {}, route: rewrittenRoute } : null;
      },
      middlewareModule: {
        default: (request: NextRequest) =>
          new Response(null, {
            headers: {
              "x-middleware-rewrite": new URL("/docs/admin", request.url).toString(),
            },
          }),
      },
    });

    const response = await handler(new Request("https://example.test/docs/%61dmin"), null);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("admin");
    expect(requestRouteMatch).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ cleanPathname: "/admin", route: rewrittenRoute }),
    );
  });

  it("evaluates config rewrite conditions against middleware rewrite queries", async () => {
    let pageOptions: Parameters<HandlerOptions["dispatchMatchedPage"]>[0] | undefined;
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [
          {
            source: "/intermediate",
            destination: "/about?destination=2",
            has: [{ type: "query", key: "stage", value: "1" }],
          },
        ],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage: async (options) => {
        pageOptions = options;
        return new Response("page");
      },
      middlewareModule: {
        default: () =>
          new Response(null, {
            headers: {
              "x-middleware-rewrite": "https://example.test/docs/intermediate?stage=1",
            },
          }),
      },
    });

    await handler(new Request("https://example.test/docs/source"), null);

    expect(Object.fromEntries(pageOptions!.searchParams)).toEqual({
      destination: "2",
      stage: "1",
    });
  });

  it("allows middleware-rewritten RSC requests to hand off to Pages HTML", async () => {
    const headers = createRscRequestHeaders();
    const rscUrl = await createRscRequestUrl("/docs/source", headers);
    const renderPagesFallback = vi.fn(async ({ allowRscDocumentFallback, pathname }) =>
      allowRscDocumentFallback && pathname === "/pages"
        ? new Response("pages", { headers: { "content-type": "text/html" } })
        : null,
    );
    const handler = createHandler({
      configHeaders: [],
      matchRoute: () => null,
      middlewareModule: {
        default: () =>
          new Response(null, {
            headers: { "x-middleware-rewrite": "https://example.test/docs/pages" },
          }),
      },
      renderPagesFallback,
    });

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.headers.get("content-type")).toBe("text/html");
    expect(await response.text()).toBe("pages");
  });

  it("does not hand query-only middleware-rewritten RSC requests to Pages HTML", async () => {
    const headers = createRscRequestHeaders();
    const rscUrl = await createRscRequestUrl("/docs/source", headers);
    const renderPagesFallback = vi.fn(async ({ allowRscDocumentFallback }) =>
      allowRscDocumentFallback
        ? new Response("pages", { headers: { "content-type": "text/html" } })
        : null,
    );
    const handler = createHandler({
      configHeaders: [],
      matchRoute: () => null,
      middlewareModule: {
        default: () =>
          new Response(null, {
            headers: { "x-middleware-rewrite": "https://example.test/docs/source?query=updated" },
          }),
      },
      renderPagesFallback,
    });

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).not.toBe("text/html");
    expect(renderPagesFallback).toHaveBeenCalledWith(
      expect.objectContaining({ allowRscDocumentFallback: false }),
    );
  });

  it("does not duplicate additive config headers on non-redirect middleware responses", async () => {
    const handler = createHandler({
      configHeaders: [
        {
          source: "/about",
          headers: [{ key: "Vary", value: "X-Config" }],
        },
      ],
      middlewareModule: {
        default: () =>
          new Response("blocked", {
            status: 401,
            headers: { Vary: "User-Agent" },
          }),
      },
    });

    const response = await handler(new Request("https://example.test/docs/about"), null);
    const varyTokens = (response.headers.get("vary") ?? "").split(",").map((token) => token.trim());

    expect(response.status).toBe(401);
    expect(varyTokens).toContain("User-Agent");
    expect(varyTokens).toContain("X-Config");
    expect(varyTokens.filter((token) => token === "X-Config")).toHaveLength(1);
  });

  it("canonicalizes config redirect locations for RSC requests", async () => {
    const headers = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
    const expectedHash = await computeRscCacheBustingSearchParam(headers);
    const handler = createHandler({
      configHeaders: [],
      configRedirects: [{ source: "/old-about", destination: "/about?from=old", permanent: false }],
    });

    const response = await handler(
      new Request("https://example.test/docs/old-about", { headers }),
      null,
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `https://example.test/docs/about?from=old&_rsc=${expectedHash}`,
    );
  });

  it("preserves the original request query on config redirects for document requests (#1529)", async () => {
    // A plain (non-RSC) document request that hits a config redirect must
    // carry its original query onto the Location, matching Next.js
    // resolve-routes.ts. The destination's own query wins on key conflicts,
    // overriding the request value in its request position.
    const handler = createHandler({
      configHeaders: [],
      configRedirects: [{ source: "/old-about", destination: "/about?from=old", permanent: true }],
    });

    const response = await handler(
      new Request("https://example.test/docs/old-about?foo=bar&from=req"),
      null,
    );

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("/docs/about?foo=bar&from=old");
  });

  it("redirects invalid RSC cache-busting requests before middleware", async () => {
    const middleware = vi.fn(() => new Response("middleware"));
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const headers = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
    const expectedHash = await computeRscCacheBustingSearchParam(headers);
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      middlewareModule: { default: middleware },
    });

    const response = await handler(
      new Request("https://example.test/docs/about?tab=latest", { headers }),
      null,
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`/docs/about?tab=latest&_rsc=${expectedHash}`);
    expect(middleware).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("hides internal RSC cache-busting params from middleware nextUrl", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/navigation/middleware.js
    // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/navigation/middleware.js
    const middleware = vi.fn<(request: { nextUrl: URL }) => Response>(
      () => new Response(null, { headers: { "x-middleware-next": "1" } }),
    );
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const headers = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
    const rscUrl = await createRscRequestUrl("/docs/about?tab=latest", headers);
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      middlewareModule: { default: middleware },
    });

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(middleware).toHaveBeenCalledTimes(1);
    const middlewareRequest = middleware.mock.calls[0]?.[0];
    expect(middlewareRequest?.nextUrl.searchParams.has(VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM)).toBe(
      false,
    );
    expect(middlewareRequest?.nextUrl.search).toBe("?tab=latest");
    expect(dispatchMatchedPage).toHaveBeenCalledTimes(1);
  });

  it("forwards validated RSC cache-busting params to external rewrite proxies", async () => {
    // Matches Next.js middleware-rsc-external-rewrite: the destination server
    // needs `_rsc` because it cannot validate against the original request URL.
    // The fetch-cache instrumentation captures the real `fetch` at module load
    // and reinstalls a patched copy during request handling, so a global
    // `fetch` mock can't intercept the proxied request. Use a real loopback
    // server as the external rewrite destination and record the URL it
    // receives — that exercises the full handler -> applyRewrite ->
    // proxyExternalRequest path without fighting the instrumentation.
    const receivedUrls: string[] = [];
    const server = createServer((req, res) => {
      receivedUrls.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("upstream");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const upstreamBase = `http://127.0.0.1:${address.port}`;

    try {
      const headers = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
      const rscUrl = await createRscRequestUrl("/docs/proxy?tab=latest", headers);
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [{ source: "/proxy", destination: `${upstreamBase}/proxy` }],
          afterFiles: [],
          fallback: [],
        },
        matchRoute: () => null,
      });

      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(200);
      expect(receivedUrls).toHaveLength(1);
      const forwardedUrl = new URL(`${upstreamBase}${receivedUrls[0]}`);
      expect(forwardedUrl.searchParams.has(VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM)).toBe(true);
      expect(forwardedUrl.searchParams.get("tab")).toBe("latest");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "validates out-of-basePath RSC requests before %s external rewrite proxies",
    async (phase) => {
      const receivedUrls: string[] = [];
      const server = createServer((req, res) => {
        receivedUrls.push(req.url ?? "");
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("upstream");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as AddressInfo;
      const upstreamBase = `http://127.0.0.1:${address.port}`;

      try {
        const headers = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
        const expectedHash = await computeRscCacheBustingSearchParam(headers);
        const rewrite = {
          source: "/outside",
          destination: `${upstreamBase}/proxy`,
          basePath: false as const,
        };
        const handler = createHandler({
          configHeaders: [],
          configRewrites: {
            beforeFiles: phase === "beforeFiles" ? [rewrite] : [],
            afterFiles: phase === "afterFiles" ? [rewrite] : [],
            fallback: phase === "fallback" ? [rewrite] : [],
          },
          matchRoute: () => null,
        });

        for (const method of ["GET", "HEAD"] as const) {
          const response = await handler(
            new Request("https://example.test/outside?tab=latest", { headers, method }),
            null,
          );

          expect(response.status).toBe(307);
          expect(response.headers.get("location")).toBe(`/outside?tab=latest&_rsc=${expectedHash}`);
        }
        expect(receivedUrls).toEqual([]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it.each(["middleware", "forwarded"] as const)(
    "validates out-of-basePath RSC requests before %s external rewrite proxies",
    async (mode) => {
      const receivedUrls: string[] = [];
      const server = createServer((req, res) => {
        receivedUrls.push(req.url ?? "");
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("upstream");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as AddressInfo;
      const upstreamUrl = `http://127.0.0.1:${address.port}/proxy`;

      try {
        const headers = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
        const expectedHash = await computeRscCacheBustingSearchParam(headers);
        if (mode === "forwarded") {
          headers.set(
            VINEXT_MW_CTX_HEADER,
            sealedForwardedContext({
              h: [
                ["location", "/middleware-location"],
                ["set-cookie", "session=forwarded"],
              ],
              r: upstreamUrl,
            }),
          );
        }
        const handler = createHandler({
          configHeaders: [],
          middlewareModule: {
            default: () =>
              new Response(null, {
                headers: {
                  location: "/middleware-location",
                  "set-cookie": "session=middleware",
                  "x-middleware-rewrite": upstreamUrl,
                },
              }),
          },
          matchRoute: () => null,
        });

        for (const method of ["GET", "HEAD"] as const) {
          const response = await handler(
            new Request("https://example.test/outside?tab=latest", { headers, method }),
            null,
          );

          expect(response.status).toBe(307);
          expect(response.headers.get("location")).toBe(`/outside?tab=latest&_rsc=${expectedHash}`);
          expect(response.headers.get("set-cookie")).toBe(`session=${mode}`);
        }
        expect(receivedUrls).toEqual([]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it.each(["middleware", "forwarded"] as const)(
    "forwards valid RSC cache-busting params to %s external rewrite proxies",
    async (mode) => {
      const receivedRequests: Array<{
        headers: import("node:http").IncomingHttpHeaders;
        url: string;
      }> = [];
      const server = createServer((req, res) => {
        receivedRequests.push({ headers: req.headers, url: req.url ?? "" });
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("upstream");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as AddressInfo;
      const upstreamUrl = `http://127.0.0.1:${address.port}/proxy`;

      try {
        const headers = createRscRequestHeaders({
          mountedSlotsHeader: "slot:modal:/",
          prefetchRouterState: { pathAndSearch: "/outside?tab=latest", routeId: "/outside" },
        });
        const routerState = headers.get("next-router-state-tree");
        expect(routerState).not.toBeNull();
        if (mode === "forwarded") {
          headers.set(
            VINEXT_MW_CTX_HEADER,
            sealedForwardedContext({
              h: [
                [
                  "x-middleware-override-headers",
                  "rsc,next-router-prefetch,next-router-state-tree",
                ],
                ["x-middleware-request-next-router-prefetch", "0"],
                ["x-middleware-request-next-router-state-tree", "tampered"],
                ["x-middleware-request-rsc", "0"],
              ],
              r: upstreamUrl,
            }),
          );
        }
        const requestUrl = await createRscRequestUrl("/outside?tab=latest", headers);
        const handler = createHandler({
          configHeaders: [],
          middlewareModule: {
            default: () =>
              new Response(null, {
                headers: {
                  "x-middleware-override-headers":
                    "rsc,next-router-prefetch,next-router-state-tree",
                  "x-middleware-request-next-router-prefetch": "0",
                  "x-middleware-request-next-router-state-tree": "tampered",
                  "x-middleware-request-rsc": "0",
                  "x-middleware-rewrite": upstreamUrl,
                },
              }),
          },
          matchRoute: () => null,
        });

        const response = await handler(
          new Request(`https://example.test${requestUrl}`, { headers }),
          null,
        );

        expect(response.status).toBe(200);
        expect(receivedRequests).toHaveLength(1);
        const [received] = receivedRequests;
        const forwardedUrl = new URL(`http://vinext.local${received.url}`);
        expect(forwardedUrl.searchParams.has(VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM)).toBe(true);
        expect(received.headers[RSC_HEADER.toLowerCase()]).toBe("1");
        expect(received.headers[NEXT_ROUTER_PREFETCH_HEADER.toLowerCase()]).toBe("1");
        expect(received.headers["next-router-state-tree"]).toBe(routerState);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it.each([
    { phase: "beforeFiles", action: false },
    { phase: "afterFiles", action: false },
    { phase: "fallback", action: false },
    { phase: "afterFiles", action: true },
    { phase: "fallback", action: true },
  ] as const)(
    "forwards middleware's request header override to $phase external rewrite proxies (action: $action)",
    async ({ phase, action }) => {
      // Next.js applies the override to req.headers before any config rewrite
      // runs, so credentials deleted by middleware never reach the proxy.
      const receivedRequests: Array<{
        body: string;
        headers: import("node:http").IncomingHttpHeaders;
        url: string;
      }> = [];
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          receivedRequests.push({
            body: Buffer.concat(chunks).toString("utf8"),
            headers: req.headers,
            url: req.url ?? "",
          });
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("upstream");
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as AddressInfo;
      // Server Actions resolve late rewrites early only outside the basePath.
      const rewrite = {
        source: "/outside",
        destination: `http://127.0.0.1:${address.port}/proxy`,
        ...(action ? { basePath: false as const } : {}),
      };

      try {
        const headers = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
        headers.set("authorization", "Bearer secret");
        headers.set("cookie", "session=secret");
        headers.set("x-kept", "kept");
        if (action) {
          headers.set("next-action", "action-id");
          headers.set("content-type", "text/plain");
        }
        const requestUrl = await createRscRequestUrl(
          action ? "/outside" : "/docs/outside",
          headers,
        );
        const handler = createHandler({
          configHeaders: [],
          configRewrites: {
            beforeFiles: phase === "beforeFiles" ? [rewrite] : [],
            afterFiles: phase === "afterFiles" ? [rewrite] : [],
            fallback: phase === "fallback" ? [rewrite] : [],
          },
          middlewareModule: {
            default(request: NextRequest) {
              const nextHeaders = new Headers(request.headers);
              nextHeaders.delete("authorization");
              nextHeaders.delete("cookie");
              nextHeaders.set("x-from-middleware", "added");
              return new Response(null, {
                headers: {
                  "x-middleware-next": "1",
                  "x-middleware-override-headers": [...nextHeaders.keys()].join(","),
                  ...Object.fromEntries(
                    [...nextHeaders].map(([name, value]) => [
                      `x-middleware-request-${name}`,
                      value,
                    ]),
                  ),
                },
              });
            },
          },
          matchRoute: () => null,
        });

        const response = await handler(
          new Request(
            `https://example.test${requestUrl}`,
            action ? { body: "action-body", headers, method: "POST" } : { headers },
          ),
          null,
        );

        expect(response.status).toBe(200);
        expect(receivedRequests).toHaveLength(1);
        const [received] = receivedRequests;
        expect(received.body).toBe(action ? "action-body" : "");
        expect(received.headers.authorization).toBeUndefined();
        expect(received.headers.cookie).toBeUndefined();
        expect(received.headers["x-kept"]).toBe("kept");
        expect(received.headers["x-from-middleware"]).toBe("added");
        // Flight headers are not overridable, so the proxy still receives them.
        expect(received.headers[RSC_HEADER.toLowerCase()]).toBe("1");
        const forwardedUrl = new URL(`http://vinext.local${received.url}`);
        expect(forwardedUrl.searchParams.has(VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM)).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("applies basePath false rewrites before rejecting outside-basePath requests", async () => {
    // Ported from Next.js: test/e2e/app-dir/app-basepath/index.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/app-basepath/index.test.ts
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("outside-base-path upstream");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;

    try {
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [
            {
              source: "/outsideBasePath",
              destination: `http://127.0.0.1:${address.port}/`,
              basePath: false,
            },
          ],
          afterFiles: [],
          fallback: [],
        },
        matchRoute: () => null,
      });

      const response = await handler(new Request("https://example.test/outsideBasePath"), null);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("outside-base-path upstream");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not expose direct App routes outside basePath when an opt-out rule exists", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page"));
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [
          {
            source: "/only-this-path",
            destination: "https://upstream.example/about",
            basePath: false,
          },
        ],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
    });

    const response = await handler(new Request("https://example.test/about"), null);

    expect(response.status).toBe(404);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("does not dispatch server actions outside basePath when an opt-out rule exists", async () => {
    const handleServerActionRequest = vi.fn(async () => new Response("action"));
    const handler = createHandler({
      configHeaders: [{ source: "/outside", headers: [], basePath: false }],
      handleServerActionRequest,
    });

    const response = await handler(
      new Request("https://example.test/about", {
        method: "POST",
        headers: { "next-action": "abc123" },
      }),
      null,
    );

    expect(response.status).toBe(404);
    expect(handleServerActionRequest).not.toHaveBeenCalled();
  });

  it("passes outside-basePath state to middleware", async () => {
    let pathname: string | undefined;
    let basePath: string | undefined;
    const handler = createHandler({
      configHeaders: [{ source: "/outside", headers: [], basePath: false }],
      middlewareModule: {
        default: (request: Request & { nextUrl: URL & { basePath: string } }) => {
          pathname = request.nextUrl.pathname;
          basePath = request.nextUrl.basePath;
          return new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    await handler(new Request("https://example.test/outside"), null);

    expect(pathname).toBe("/outside");
    expect(basePath).toBe("");
  });

  it("allows middleware-only apps to handle requests outside basePath", async () => {
    const handler = createHandler({
      configHeaders: [],
      middlewareModule: {
        default: (request: Request) =>
          Response.redirect(new URL("/docs/about", request.url).toString(), 307),
      },
    });

    const response = await handler(new Request("https://example.test/outside"), null);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/docs/about");
  });

  it("returns a plain 404 when middleware leaves an outside-basePath request unchanged", async () => {
    const renderNotFound = vi.fn(async () => new Response("rendered not found", { status: 404 }));
    const handler = createHandler({
      configHeaders: [],
      middlewareModule: {
        default: () => new Response(null, { headers: { "x-middleware-next": "1" } }),
      },
      renderNotFound,
    });

    const response = await handler(new Request("https://example.test/outside"), null);

    expect(response.status).toBe(404);
    expect(await response.text()).not.toBe("rendered not found");
    expect(renderNotFound).not.toHaveBeenCalled();
  });

  // Like Next.js' resolve-routes, the rewrite destination's basePath decides
  // whether an outside-basePath request reaches a route.
  it.each([
    { destination: "/docs/about?from=middleware", expectedStatus: 200 },
    { destination: "/about?from=middleware", expectedStatus: 404 },
  ])(
    "makes outside-basePath routes eligible only for middleware rewrites to $destination under basePath",
    async ({ destination, expectedStatus }) => {
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const handler = createHandler({
        configHeaders: [{ source: "/about", headers: [], basePath: false }],
        dispatchMatchedPage,
        middlewareModule: {
          default: (request: Request) =>
            new Response(null, {
              headers: {
                "x-middleware-rewrite": new URL(destination, request.url).toString(),
              },
            }),
        },
      });

      const response = await handler(new Request("https://example.test/about"), null);

      expect(response.status).toBe(expectedStatus);
      expect(dispatchMatchedPage).toHaveBeenCalledTimes(expectedStatus === 200 ? 1 : 0);
    },
  );

  it("preserves Node route handler RSC URLs while hiding internal parsed params", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/front-redirect-issue/front-redirect-issue.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/front-redirect-issue/front-redirect-issue.test.ts
    //
    // The upstream fixture fallback-rewrites a front URL to an App route
    // handler. Next strips `_rsc` from the parsed query in base-server.ts, but
    // its Node request adapter rebuilds request.url from initURL and preserves
    // the original search string.
    const route = createPageRoute({
      isDynamic: true,
      page: null,
      pattern: "/api/app-redirect/:path",
      routeHandler: { GET: () => new Response("route") },
      routeSegments: ["api", "app-redirect", "[path]"],
    });
    const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(
      async () => new Response("route", { status: 200 }),
    );
    const headers = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
    const rscUrl = await createRscRequestUrl("/docs/vercel-user?tab=latest", headers);
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [],
        afterFiles: [],
        fallback: [{ source: "/:path*", destination: "/api/app-redirect/:path*" }],
      },
      dispatchMatchedRouteHandler,
      matchRoute: (pathname: string) =>
        pathname === "/api/app-redirect/vercel-user"
          ? {
              params: { path: "vercel-user" },
              route,
            }
          : null,
    });

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedRouteHandler).toHaveBeenCalledTimes(1);
    const dispatched = dispatchMatchedRouteHandler.mock.calls[0]?.[0];
    expect(dispatched).toEqual(
      expect.objectContaining({
        cleanPathname: "/api/app-redirect/vercel-user",
        params: { path: "vercel-user" },
        route,
      }),
    );
    const dispatchedUrl = new URL(dispatched?.request.url ?? "");
    expect(dispatchedUrl.pathname).toBe("/docs/vercel-user");
    expect(dispatchedUrl.searchParams.has("_rsc")).toBe(true);
    expect(dispatchedUrl.searchParams.get("tab")).toBe("latest");
    expect(dispatched?.searchParams.has("_rsc")).toBe(false);
  });

  it("normalizes edge route handler RSC URLs and hides internal params", async () => {
    // Next.js strips internal search params from the Edge NextRequest in
    // web/adapter.ts.
    const route = createPageRoute({
      page: null,
      pattern: "/api/inspect",
      routeHandler: { GET: () => new Response("route"), runtime: "edge" },
      routeSegments: ["api", "inspect"],
    });
    const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(
      async () => new Response("route", { status: 200 }),
    );
    const headers = createRscRequestHeaders({ mountedSlotsHeader: "slot:modal:/" });
    const rscUrl = await createRscRequestUrl("/docs/api/inspect?tab=latest", headers);
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedRouteHandler,
      matchRoute: (pathname: string) =>
        pathname === "/api/inspect" ? { params: {}, route } : null,
    });

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    const dispatched = dispatchMatchedRouteHandler.mock.calls[0]?.[0];
    const dispatchedUrl = new URL(dispatched?.request.url ?? "");
    expect(dispatchedUrl.pathname).toBe("/docs/api/inspect");
    expect(dispatchedUrl.search).toBe("?tab=latest");
    expect(dispatched?.searchParams.toString()).toBe("tab=latest");
  });

  it("preserves non-RSC route handler request URLs while hiding internal parsed params", async () => {
    const route = createPageRoute({
      page: null,
      pattern: "/api/inspect",
      routeHandler: { GET: () => new Response("route") },
      routeSegments: ["api", "inspect"],
    });
    const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(
      async () => new Response("route", { status: 200 }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedRouteHandler,
      matchRoute: (pathname: string) =>
        pathname === "/api/inspect" ? { params: {}, route } : null,
    });

    const response = await handler(
      new Request("https://example.test/docs/api/inspect?tab=latest&_rsc=user-value"),
      null,
    );

    expect(response.status).toBe(200);
    const dispatched = dispatchMatchedRouteHandler.mock.calls[0]?.[0];
    expect(new URL(dispatched?.request.url ?? "").search).toBe("?tab=latest&_rsc=user-value");
    expect(dispatched?.searchParams.toString()).toBe("tab=latest");
  });

  it("hides internal RSC params from non-RSC edge route handler request URLs", async () => {
    const route = createPageRoute({
      page: null,
      pattern: "/api/inspect",
      routeHandler: { GET: () => new Response("route"), runtime: "edge" },
      routeSegments: ["api", "inspect"],
    });
    const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(
      async () => new Response("route", { status: 200 }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedRouteHandler,
      matchRoute: (pathname: string) =>
        pathname === "/api/inspect" ? { params: {}, route } : null,
    });

    const response = await handler(
      new Request("https://example.test/docs/api/inspect?tab=latest&_rsc=user-value"),
      null,
    );

    expect(response.status).toBe(200);
    const dispatched = dispatchMatchedRouteHandler.mock.calls[0]?.[0];
    expect(new URL(dispatched?.request.url ?? "").search).toBe("?tab=latest");
    expect(dispatched?.searchParams.toString()).toBe("tab=latest");
  });

  it.each([
    { name: "Node", runtime: undefined },
    { name: "Edge", runtime: "edge" },
  ])("preserves Workers cf metadata for $name route handlers", async ({ runtime }) => {
    const route = createPageRoute({
      page: null,
      pattern: "/api/inspect",
      routeHandler: { GET: () => new Response("route"), runtime },
      routeSegments: ["api", "inspect"],
    });
    const dispatchMatchedRouteHandler = vi.fn<DispatchMatchedRouteHandler>(
      async () => new Response("route", { status: 200 }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedRouteHandler,
      matchRoute: (pathname: string) =>
        pathname === "/api/inspect" ? { params: {}, route } : null,
    });
    const request = new Request("https://example.test/docs/api/inspect");
    const cf = { country: "AU" };
    Object.defineProperty(request, "cf", { value: cf, enumerable: true });

    const response = await handler(request, null);

    expect(response.status).toBe(200);
    const dispatched = dispatchMatchedRouteHandler.mock.calls[0]?.[0];
    expect(Reflect.get(dispatched!.request, "cf")).toBe(cf);
  });

  it("serves full-route RSC payloads at HTML URLs marked by RSC header alone", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/ppr-root-param-rsc-fallback/ppr-root-param-rsc-fallback.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/ppr-root-param-rsc-fallback/ppr-root-param-rsc-fallback.test.ts
    const dispatchMatchedPage = vi.fn(async ({ isRscRequest }) =>
      isRscRequest
        ? new Response("flight", { status: 200, headers: { "content-type": "text/x-component" } })
        : new Response("<!DOCTYPE html><html>document</html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
    });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        headers: { [RSC_HEADER]: "1" },
      }),
      null,
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/docs/about?_rsc");
    expect(dispatchMatchedPage).not.toHaveBeenCalled();

    const followedResponse = await handler(
      new Request(`https://example.test${response.headers.get("location")}`, {
        headers: { [RSC_HEADER]: "1" },
      }),
      null,
    );

    expect(followedResponse.status).toBe(200);
    expect(followedResponse.headers.get("content-type")).toContain("text/x-component");
    await expect(followedResponse.text()).resolves.not.toContain("<!DOCTYPE html>");
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        cleanPathname: "/about",
        isRscRequest: true,
      }),
    );
  });

  it("serves full-route RSC payloads at cache-separated HTML URLs marked by RSC header", async () => {
    const dispatchMatchedPage = vi.fn(async ({ isRscRequest }) =>
      isRscRequest
        ? new Response("flight", { status: 200, headers: { "content-type": "text/x-component" } })
        : new Response("<!DOCTYPE html><html>document</html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
    });

    const response = await handler(
      new Request("https://example.test/docs/about?_rsc", {
        headers: { [RSC_HEADER]: "1" },
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/x-component");
    await expect(response.text()).resolves.not.toContain("<!DOCTYPE html>");
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({
        cleanPathname: "/about",
        isRscRequest: true,
      }),
    );
  });

  it("strips internal RSC cache-busting params before setting navigation context", async () => {
    const setNavigationContext = vi.fn();
    const headers = createRscRequestHeaders();
    const rscUrl = await createRscRequestUrl("/docs/about?tab=latest", headers);
    const handler = createHandler({
      configHeaders: [],
      setNavigationContext,
    });

    const response = await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(response.status).toBe(200);
    expect(setNavigationContext).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pathname: "/about",
        params: {},
      }),
    );
    const context = setNavigationContext.mock.lastCall?.[0];
    expect(context?.searchParams.get("tab")).toBe("latest");
    expect(context?.searchParams.has("_rsc")).toBe(false);
  });

  it("preserves beforeFiles destination query while stripping the RSC cache key", async () => {
    const headers = createRscRequestHeaders();
    const rscUrl = await createRscRequestUrl("/docs/legacy?original=1", headers);
    let pageOptions: Parameters<HandlerOptions["dispatchMatchedPage"]>[0] | undefined;
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/legacy", destination: "/about?destination=2" }],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage: async (options) => {
        pageOptions = options;
        return new Response("page");
      },
    });

    await handler(new Request(`https://example.test${rscUrl}`, { headers }), null);

    expect(Object.fromEntries(pageOptions!.searchParams)).toEqual({
      destination: "2",
      original: "1",
    });
  });

  it("runs beforeFiles rewrites before route matching", async () => {
    const matchRoute = vi.fn((pathname: string) =>
      pathname === "/about"
        ? {
            params: {},
            route: createPageRoute(),
          }
        : null,
    );
    const dispatchMatchedPage = vi.fn(
      async (_options: Parameters<HandlerOptions["dispatchMatchedPage"]>[0]) =>
        new Response("rewritten", { status: 200 }),
    );
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/alias", destination: "/about" }],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
      matchRoute,
    });

    const response = await handler(new Request("https://example.test/docs/alias"), null);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("rewritten");
    expect(matchRoute).toHaveBeenLastCalledWith("/about");
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ cleanPathname: "/about" }),
    );
  });

  it("matches config rewrites through percent-encoded unreserved aliases", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/alias", destination: "/about" }],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
    });

    const response = await handler(new Request("https://example.test/docs/%61lias"), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ cleanPathname: "/about" }),
    );
  });

  it("does not match config rewrites through percent-encoded reserved aliases", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/q&a", destination: "/about" }],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
    });

    const response = await handler(new Request("https://example.test/docs/q%26a"), null);

    expect(response.status).toBe(404);
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("propagates rewritten query parameters to App pages", async () => {
    const setNavigationContext = vi.fn();
    let pageOptions: Parameters<HandlerOptions["dispatchMatchedPage"]>[0] | undefined;
    const dispatchMatchedPage = vi.fn(
      async (options: Parameters<HandlerOptions["dispatchMatchedPage"]>[0]) => {
        pageOptions = options;
        return new Response("rewritten", { status: 200 });
      },
    );
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/legacy", destination: "/about?destination=2&same=new" }],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage,
      setNavigationContext,
    });

    await handler(new Request("https://example.test/docs/legacy?original=1&same=old"), null);

    expect(Object.fromEntries(pageOptions!.searchParams)).toEqual({
      destination: "2",
      original: "1",
      same: "new",
    });
    expect(Object.fromEntries(setNavigationContext.mock.lastCall![0].searchParams)).toEqual({
      destination: "2",
      original: "1",
      same: "new",
    });
  });

  it("applies sequential beforeFiles rewrites with accumulated query conditions", async () => {
    let pageOptions: Parameters<HandlerOptions["dispatchMatchedPage"]>[0] | undefined;
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [
          { source: "/source", destination: "/intermediate?preview=1" },
          {
            source: "/intermediate",
            destination: "/about?destination=2",
            has: [{ type: "query", key: "preview", value: "1" }],
          },
        ],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage: async (options) => {
        pageOptions = options;
        return new Response("page");
      },
    });

    await handler(new Request("https://example.test/docs/source?original=1"), null);

    expect(Object.fromEntries(pageOptions!.searchParams)).toEqual({
      destination: "2",
      original: "1",
      preview: "1",
    });
  });

  it("exposes unused rewrite source params through App searchParams", async () => {
    let pageOptions: Parameters<HandlerOptions["dispatchMatchedPage"]>[0] | undefined;
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [
          {
            source: "/source/:section/:name",
            destination: "/about?first=:section&second=:name",
          },
        ],
        afterFiles: [],
        fallback: [],
      },
      dispatchMatchedPage: async (options) => {
        pageOptions = options;
        return new Response("page");
      },
    });

    await handler(new Request("https://example.test/docs/source/hello/world"), null);

    expect(Object.fromEntries(pageOptions!.searchParams)).toEqual({
      first: "hello",
      name: "world",
      second: "world",
      section: "hello",
    });
  });

  it.each(["afterFiles", "fallback"] as const)(
    "continues through unmatched %s rewrite destinations",
    async (rewritePhase) => {
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [],
          afterFiles:
            rewritePhase === "afterFiles"
              ? [
                  { source: "/source", destination: "/intermediate" },
                  { source: "/intermediate", destination: "/about" },
                ]
              : [],
          fallback:
            rewritePhase === "fallback"
              ? [
                  { source: "/source", destination: "/intermediate" },
                  { source: "/intermediate", destination: "/about" },
                ]
              : [],
        },
        matchRoute: (pathname) =>
          pathname === "/about" ? { params: {}, route: createPageRoute() } : null,
      });

      const response = await handler(new Request("https://example.test/docs/source"), null);

      expect(response.status).toBe(200);
    },
  );

  it.each(["beforeFiles", "fallback"] as const)(
    "propagates %s rewrite query parameters to App route handlers",
    async (rewritePhase) => {
      const route = createPageRoute({
        page: null,
        pattern: "/api/static",
        routeHandler: { GET: () => new Response("route") },
        routeSegments: ["api", "static"],
      });
      const dispatchMatchedRouteHandler = vi.fn(
        async (_options: Parameters<HandlerOptions["dispatchMatchedRouteHandler"]>[0]) =>
          new Response("route"),
      );
      const rewrite = { source: "/legacy", destination: "/api/static?destination=2&same=new" };
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: rewritePhase === "beforeFiles" ? [rewrite] : [],
          afterFiles: [],
          fallback: rewritePhase === "fallback" ? [rewrite] : [],
        },
        dispatchMatchedRouteHandler,
        matchRoute: (pathname) => (pathname === "/api/static" ? { params: {}, route } : null),
      });

      await handler(new Request("https://example.test/docs/legacy?original=1&same=old"), null);

      const routeHandlerOptions = dispatchMatchedRouteHandler.mock.lastCall?.[0];
      expect(Object.fromEntries(routeHandlerOptions!.searchParams)).toEqual({
        destination: "2",
        original: "1",
        same: "new",
      });
      expect(new URL(routeHandlerOptions!.request.url).pathname).toBe("/docs/legacy");
      expect(Object.fromEntries(new URL(routeHandlerOptions!.request.url).searchParams)).toEqual({
        destination: "2",
        original: "1",
        same: "new",
      });
    },
  );

  it("does not let afterFiles rewrites override non-dynamic app routes", async () => {
    const routes = {
      "/about": createPageRoute({ pattern: "/about", routeSegments: ["about"] }),
      "/nav": createPageRoute({ pattern: "/nav", routeSegments: ["nav"] }),
    };
    const dispatchMatchedPage = vi.fn(
      async ({ route }) => new Response(`page:${route.pattern}`, { status: 200 }),
    );
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [],
        afterFiles: [{ source: "/nav", destination: "/about" }],
        fallback: [],
      },
      dispatchMatchedPage,
      matchRoute: (pathname: string) => {
        if (pathname === "/about") return { params: {}, route: routes["/about"] };
        if (pathname === "/nav") return { params: {}, route: routes["/nav"] };
        return null;
      },
    });

    const response = await handler(new Request("https://example.test/docs/nav"), null);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("page:/nav");
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ cleanPathname: "/nav", route: routes["/nav"] }),
    );
  });

  it("runs afterFiles rewrites before dynamic app route matching", async () => {
    const routes = {
      "/about": createPageRoute({ pattern: "/about", routeSegments: ["about"] }),
      dynamicBlog: createPageRoute({
        isDynamic: true,
        pattern: "/blog/:slug",
        routeSegments: ["blog", "[slug]"],
      }),
    };
    const dispatchMatchedPage = vi.fn(
      async ({ route }) => new Response(`page:${route.pattern}`, { status: 200 }),
    );
    const emptyParams: Record<string, string | string[]> = {};
    const legacyParams: Record<string, string | string[]> = { slug: "legacy" };
    const matchRoute: HandlerOptions["matchRoute"] = (pathname) => {
      if (pathname === "/about") return { params: emptyParams, route: routes["/about"] };
      if (pathname === "/blog/legacy") {
        return { params: legacyParams, route: routes.dynamicBlog };
      }
      return null;
    };
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [],
        afterFiles: [{ source: "/blog/legacy", destination: "/about" }],
        fallback: [],
      },
      dispatchMatchedPage,
      matchRoute,
    });

    const response = await handler(new Request("https://example.test/docs/blog/legacy"), null);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("page:/about");
    expect(dispatchMatchedPage).toHaveBeenCalledWith(
      expect.objectContaining({ cleanPathname: "/about", route: routes["/about"] }),
    );
  });

  it.each([
    { label: "context-only requests", interceptionId: null, expectedStatus: 200 },
    {
      label: "selector-bearing requests",
      interceptionId: "interception:slot:modal:/feed:/feed->/blog/:slug",
      expectedStatus: 400,
    },
  ])(
    "revalidates interception proof after afterFiles rewrites for $label",
    async ({ expectedStatus, interceptionId }) => {
      const routes = {
        about: createPageRoute({ pattern: "/about", routeSegments: ["about"] }),
        blog: createPageRoute({
          isDynamic: true,
          pattern: "/blog/:slug",
          routeSegments: ["blog", "[slug]"],
        }),
        feed: createPageRoute({ pattern: "/feed", routeSegments: ["feed"] }),
      };
      const matchInterceptRoute = vi.fn(
        (pathname: string, sourcePathname: string, requestedId?: string | null) =>
          pathname === "/blog/legacy" &&
          sourcePathname === "/feed" &&
          requestedId === interceptionId
            ? { interceptionSourceIsConcrete: true, params: {}, route: routes.feed }
            : null,
      );
      const dispatchMatchedPage = vi.fn(
        async () =>
          new Response("page", {
            headers: { "Cache-Control": "public, max-age=3600" },
          }),
      );
      const emptyParams: Record<string, string | string[]> = {};
      const blogParams: Record<string, string | string[]> = { slug: "legacy" };
      const matchRoute: HandlerOptions["matchRoute"] = (pathname) => {
        if (pathname === "/about") return { params: emptyParams, route: routes.about };
        if (pathname === "/blog/legacy") {
          return { params: blogParams, route: routes.blog };
        }
        return null;
      };
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [],
          afterFiles: [{ source: "/blog/legacy", destination: "/about" }],
          fallback: [],
        },
        dispatchMatchedPage,
        hasInterceptionId: (requestedId) => requestedId === interceptionId,
        matchInterceptRoute,
        matchRoute,
      });
      const headers = createRscRequestHeaders({
        interceptionContext: "/feed",
        interceptionId,
      });
      const rscUrl = await createRscRequestUrl("/docs/blog/legacy", headers);

      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(expectedStatus);
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(matchInterceptRoute).toHaveBeenCalledWith("/about", "/feed", interceptionId);
      if (interceptionId === null) {
        expect(dispatchMatchedPage).toHaveBeenCalledWith(
          expect.objectContaining({
            bypassInterceptionContextCache: true,
            cleanPathname: "/about",
            interceptionContext: null,
          }),
        );
      } else {
        expect(dispatchMatchedPage).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    {
      expectedBypass: true,
      expectedCacheControl: "private, no-cache, no-store, max-age=0, must-revalidate",
      // Never authorized by source middleware, so it does not render.
      expectedInterceptionContext: null,
      expectedMiddlewarePaths: ["/blog/legacy"],
      initialSourceMatch: false,
      label: "newly discovered sources",
    },
    {
      expectedBypass: false,
      expectedCacheControl: "public, max-age=3600",
      expectedInterceptionContext: "/feed",
      expectedMiddlewarePaths: ["/blog/legacy", "/feed"],
      initialSourceMatch: true,
      label: "previously authorized sources",
    },
  ])(
    "restores cacheability after late rewrites only for $label",
    async ({
      expectedBypass,
      expectedCacheControl,
      expectedInterceptionContext,
      expectedMiddlewarePaths,
      initialSourceMatch,
    }) => {
      const routes = {
        about: createPageRoute({ pattern: "/about", routeSegments: ["about"] }),
        blog: createPageRoute({
          isDynamic: true,
          pattern: "/blog/:slug",
          routeSegments: ["blog", "[slug]"],
        }),
        feed: createPageRoute({ pattern: "/feed", routeSegments: ["feed"] }),
      };
      const matchInterceptRoute = vi.fn((pathname: string, sourcePathname: string) =>
        sourcePathname === "/feed" && (pathname === "/about" || initialSourceMatch)
          ? { interceptionSourceIsConcrete: true, params: {}, route: routes.feed }
          : null,
      );
      const middlewarePaths: string[] = [];
      const dispatchMatchedPage = vi.fn(
        async () =>
          new Response("page", {
            headers: { "Cache-Control": "public, max-age=3600" },
          }),
      );
      const emptyParams: Record<string, string | string[]> = {};
      const blogParams: Record<string, string | string[]> = { slug: "legacy" };
      const matchRoute: HandlerOptions["matchRoute"] = (pathname) => {
        if (pathname === "/about") return { params: emptyParams, route: routes.about };
        if (pathname === "/blog/legacy") {
          return { params: blogParams, route: routes.blog };
        }
        return null;
      };
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles: [],
          afterFiles: [{ source: "/blog/legacy", destination: "/about" }],
          fallback: [],
        },
        dispatchMatchedPage,
        matchInterceptRoute,
        matchRoute,
        async runMiddleware({ cleanPathname }) {
          middlewarePaths.push(cleanPathname);
          return { kind: "continue", cleanPathname, matched: true, rewritten: false, search: null };
        },
      });
      const headers = createRscRequestHeaders({ interceptionContext: "/feed" });
      const rscUrl = await createRscRequestUrl("/docs/blog/legacy", headers);

      const response = await handler(
        new Request(`https://example.test${rscUrl}`, { headers }),
        null,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe(expectedCacheControl);
      expect(middlewarePaths).toEqual(expectedMiddlewarePaths);
      expect(dispatchMatchedPage).toHaveBeenCalledWith(
        expect.objectContaining({
          bypassInterceptionContextCache: expectedBypass,
          cleanPathname: "/about",
          interceptionContext: expectedInterceptionContext,
        }),
      );
    },
  );

  it("lets a static Pages route win before afterFiles rewrites", async () => {
    const dynamicRoute = createPageRoute({
      isDynamic: true,
      pattern: "/:path+",
      routeSegments: ["[...path]"],
    });
    const renderPagesFallback = vi.fn(async () => new Response("pages:/about", { status: 200 }));
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [],
        afterFiles: [{ source: "/about", destination: "/rewritten" }],
        fallback: [],
      },
      matchRoute: () => ({ params: { path: ["about"] }, route: dynamicRoute }),
      renderPagesFallback,
    });

    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "admit",
    };
    const context = {
      [CACHEABILITY_REQUEST_STATE]: state,
      waitUntil() {},
    };
    const response = await runWithExecutionContext(context, () =>
      handler(new Request("https://example.test/docs/about"), null),
    );

    expect(await response.text()).toBe("pages:/about");
    expect(state.preserveResponseCachePolicy).toBe(true);
    expect(renderPagesFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        matchKind: "static",
        pathname: "/about",
        appRouteMatch: expect.objectContaining({ route: dynamicRoute }),
      }),
    );
  });

  it("normalizes hybrid Pages data requests before middleware", async () => {
    let middlewarePathname: string | null = null;
    let middlewareIsData: boolean | undefined;
    let middlewareCf: unknown;
    let pagesDataCf: unknown;
    let pagesDataUrl: string | null = null;
    const renderPagesFallback = vi.fn(async (_options: unknown) => new Response("pages-data"));
    const handler = createHandler({
      configHeaders: [],
      matchRoute: () => null,
      middlewareModule: {
        default: (request: Request) => {
          middlewarePathname = new URL(request.url).pathname;
          middlewareIsData = (request as Request & { __isData?: boolean }).__isData;
          middlewareCf = (request as Request & { cf?: unknown }).cf;
          return new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
      renderPagesFallback: async (options) => {
        pagesDataCf = (options.pagesDataRequest as (Request & { cf?: unknown }) | null)?.cf;
        pagesDataUrl = options.pagesDataRequest?.url ?? null;
        return renderPagesFallback(options);
      },
    });

    const request = new Request(
      "https://example.test/docs/_next/data/build-id/form-search.json?query=basic",
    );
    const cf = { colo: "LHR" };
    Object.defineProperty(request, "cf", { value: cf, enumerable: true });
    const response = await handler(request, null);

    expect(await response.text()).toBe("pages-data");
    expect(middlewarePathname).toBe("/docs/form-search");
    expect(middlewareIsData).toBe(true);
    expect(middlewareCf).toBe(cf);
    expect(pagesDataCf).toBe(cf);
    expect(pagesDataUrl).toBe(
      "https://example.test/_next/data/build-id/form-search.json?query=basic",
    );
    expect(renderPagesFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        pathname: "/form-search?query=basic",
        pagesDataRequest: expect.any(Request),
      }),
    );
  });

  it("does not expose forged data headers to App Router middleware", async () => {
    let middlewareIsData: boolean | undefined;
    const handler = createHandler({
      middlewareModule: {
        default: (request: Request) => {
          middlewareIsData = (request as Request & { __isData?: boolean }).__isData;
          return new Response(null, { headers: { "x-middleware-next": "1" } });
        },
      },
    });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        headers: { "x-nextjs-data": "1" },
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(middlewareIsData).toBeUndefined();
  });

  it("exposes the rewritten route on hybrid Pages data responses", async () => {
    const renderPagesFallback = vi.fn(
      async () =>
        new Response('{"pageProps":{"query":"basic"}}', {
          headers: { "content-type": "application/json" },
        }),
    );
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/form-search", destination: "/rewritten-search" }],
        afterFiles: [],
        fallback: [],
      },
      matchRoute: () => null,
      renderPagesFallback,
    });

    const response = await handler(
      new Request("https://example.test/docs/_next/data/build-id/form-search.json?query=basic"),
      null,
    );

    expect(response.headers.get("x-nextjs-rewrite")).toBe("/rewritten-search?query=basic");
    expect(renderPagesFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        pathname: "/rewritten-search?query=basic",
        pagesDataRequest: expect.any(Request),
      }),
    );
  });

  it("returns a cached hybrid Pages data response for a rewrite without reading it", async () => {
    const stored = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"pageProps":{}}'));
        controller.close();
      },
    });
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async (_request, props) =>
      traceCachedResponseStart(
        new Response(stored, { headers: { "content-type": "application/json" } }),
        "HIT",
        props,
        "GET",
      ),
    );
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/form-search", destination: "/rewritten-search" }],
        afterFiles: [],
        fallback: [],
      },
      matchRoute: () => null,
      renderPagesFallback: async ({ dispatchPagesResponseStage, request }) =>
        dispatchPagesResponseStage!(request, "page", "static"),
    });

    const response = await handler(
      new Request("https://example.test/docs/_next/data/build-id/form-search.json"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(response.headers.get("x-nextjs-rewrite")).toBe("/rewritten-search");
    expect(response.body).toBe(stored);
    await expect(response.text()).resolves.toBe('{"pageProps":{}}');
  });

  it("exposes middleware rewrites from Pages data requests to App routes", async () => {
    // Ported from Next.js: test/e2e/app-dir/app/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app/index.test.ts
    // "rewrites should support rewrites on client-side navigation from pages to app with existing pages path"
    const clearRequestContext = vi.fn();
    const dispatchMatchedPage = vi.fn(async () => new Response("app"));
    const renderPagesFallback = vi.fn(async () => new Response("pages"));
    const handler = createHandler({
      clearRequestContext,
      configHeaders: [],
      dispatchMatchedPage,
      matchRoute: (pathname: string) =>
        pathname === "/about"
          ? {
              params: {},
              route: createPageRoute({ pattern: "/about", routeSegments: ["about"] }),
            }
          : null,
      middlewareModule: {
        default: (request: NextRequest) => {
          if (request.nextUrl.pathname === "/exists-but-not-routed") {
            return new Response(null, {
              headers: {
                "set-cookie": "probe=1; Path=/",
                "x-test-header": "middleware",
                "x-middleware-rewrite": new URL("/docs/about", request.url).toString(),
              },
            });
          }
          return undefined;
        },
      },
      renderPagesFallback,
    });

    const response = await handler(
      new Request("https://example.test/docs/_next/data/build-id/exists-but-not-routed.json", {
        headers: { "x-nextjs-data": "1" },
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("x-nextjs-rewrite")).toBe("/about");
    expect(response.headers.get("x-test-header")).toBe("middleware");
    expect(response.headers.get("set-cookie")).toBe("probe=1; Path=/");
    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
    expect(await response.text()).toBe("{}");
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
    expect(renderPagesFallback).not.toHaveBeenCalled();
    expect(clearRequestContext).toHaveBeenCalled();
  });

  it("lets a concrete Pages route win a middleware rewrite over a dynamic App match", async () => {
    // A dynamic App match does not own the rewrite target: the Pages route is
    // more specific, so its data (here a getServerSideProps redirect) must be
    // rendered rather than short-circuited into an empty rewrite response.
    const renderPagesFallback = vi.fn(
      async () =>
        new Response(JSON.stringify({ pageProps: { __N_REDIRECT: "/login" } }), {
          headers: { "content-type": "application/json" },
        }),
    );
    const handler = createHandler({
      configHeaders: [],
      matchRoute: (pathname: string) =>
        pathname === "/protected"
          ? {
              params: { slug: ["protected"] },
              route: createPageRoute({
                isDynamic: true,
                pattern: "/[...slug]",
                routeSegments: ["[...slug]"],
              }),
            }
          : null,
      middlewareModule: {
        default: (request: NextRequest) =>
          request.nextUrl.pathname === "/source"
            ? new Response(null, {
                headers: {
                  "x-middleware-rewrite": new URL("/docs/protected", request.url).toString(),
                },
              })
            : undefined,
      },
      renderPagesFallback,
    });

    const response = await handler(
      new Request("https://example.test/docs/_next/data/build-id/source.json", {
        headers: { "x-nextjs-data": "1" },
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-nextjs-rewrite")).toBe("/protected");
    expect(await response.json()).toEqual({ pageProps: { __N_REDIRECT: "/login" } });
    expect(renderPagesFallback).toHaveBeenCalled();
  });

  it("keeps middleware response headers when a rewrite lands on a dynamic App route", async () => {
    // No Pages route claims the target, so the App match legitimately owns it.
    // The response still has to carry cookies the middleware set on the way.
    const handler = createHandler({
      configHeaders: [],
      matchRoute: (pathname: string) =>
        pathname === "/app-only"
          ? {
              params: { slug: ["app-only"] },
              route: createPageRoute({
                isDynamic: true,
                pattern: "/[...slug]",
                routeSegments: ["[...slug]"],
              }),
            }
          : null,
      middlewareModule: {
        default: (request: NextRequest) =>
          request.nextUrl.pathname === "/source"
            ? new Response(null, {
                headers: {
                  "set-cookie": "probe=1; Path=/",
                  "x-test-header": "middleware",
                  "x-middleware-rewrite": new URL("/docs/app-only", request.url).toString(),
                },
              })
            : undefined,
      },
      renderPagesFallback: vi.fn(async () => null),
    });

    const response = await handler(
      new Request("https://example.test/docs/_next/data/build-id/source.json", {
        headers: { "x-nextjs-data": "1" },
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-nextjs-rewrite")).toBe("/app-only");
    expect(response.headers.get("set-cookie")).toBe("probe=1; Path=/");
    expect(response.headers.get("x-test-header")).toBe("middleware");
    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
    expect(await response.text()).toBe("{}");
  });

  it.each([
    { convention: "middleware", isProxy: false },
    { convention: "proxy", isProxy: true },
  ])(
    "exposes $convention rewrites to App routes on hybrid Pages data responses",
    async ({ isProxy }) => {
      const dispatchMatchedPage = vi.fn(async () => new Response("page"));
      const renderPagesFallback = vi.fn(async () => new Response("pages-data"));
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedPage,
        isMiddlewareProxy: isProxy,
        middlewareModule: {
          default: (request: Request) =>
            new Response(null, {
              headers: {
                "x-middleware-rewrite": new URL("/docs/about", request.url).toString(),
              },
            }),
        },
        renderPagesFallback,
      });

      const response = await handler(
        new Request("https://example.test/docs/_next/data/build-id/rewrite-to-app.json"),
        null,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("x-nextjs-rewrite")).toBe("/about");
      expect(await response.text()).toBe("{}");
      expect(dispatchMatchedPage).not.toHaveBeenCalled();
      expect(renderPagesFallback).not.toHaveBeenCalled();
    },
  );

  it("skips middleware for a build prerender render and still runs it for a request", async () => {
    // Next.js prerenders filesystem paths without running middleware, which
    // only decides at request time which URL serves the page.
    const middleware = vi.fn(
      () => new Response(null, { status: 307, headers: { Location: "/about" } }),
    );
    const handler = createHandler({
      configHeaders: [],
      middlewareModule: { default: middleware },
    });
    const request = () => new Request("https://example.test/docs/about");

    const prerender = await runWithExecutionContext(
      { isBuildPrerender: true, waitUntil() {} },
      () => handler(request(), null),
    );
    expect(prerender.status).toBe(200);
    expect(prerender.headers.get("x-from-dispatch")).toBe("page");
    expect(middleware).not.toHaveBeenCalled();

    const live = await handler(request(), null);
    expect(live.status).toBe(307);
    expect(live.headers.get("location")).toBe("/about");
    expect(middleware).toHaveBeenCalledTimes(1);
  });

  it("uses the soft redirect protocol for URL-recognized Pages data requests", async () => {
    const handler = createHandler({
      configHeaders: [],
      matchRoute: () => null,
      middlewareModule: {
        default: () => new Response(null, { status: 307, headers: { Location: "/login" } }),
      },
      renderPagesFallback: async () => new Response("pages-data"),
    });

    const response = await handler(
      new Request("https://example.test/docs/_next/data/build-id/form-search.json"),
      null,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-nextjs-redirect")).toBe("/login");
  });

  it("returns JSON 404 for stale hybrid Pages data requests before middleware", async () => {
    const middleware = vi.fn(() => new Response(null, { headers: { "x-middleware-next": "1" } }));
    const renderPagesFallback = vi.fn(async () => new Response("pages-data"));
    const handler = createHandler({
      configHeaders: [],
      matchRoute: () => null,
      middlewareModule: { default: middleware },
      renderPagesFallback,
    });

    const response = await handler(
      new Request("https://example.test/docs/_next/data/stale/form-search.json?query=basic"),
      null,
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.text()).toBe("{}");
    expect(middleware).not.toHaveBeenCalled();
    expect(renderPagesFallback).not.toHaveBeenCalled();
  });

  it("renders App not-found for middleware-enabled hybrid Pages data misses", async () => {
    // Next.js router-server.ts sends a hybrid app's miss to the App not-found
    // route (`/_not-found`, :900-915), as any unmatched request. Only an
    // invoke of the Pages `/404` route answers a data request with JSON `{}`
    // (:497-508). As an unmatched route's 404, it is never cached.
    const renderNotFound = vi.fn(async () => new Response("app not found", { status: 404 }));
    const handler = createHandler({
      configHeaders: [
        {
          source: "/:path*",
          headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
        },
      ],
      matchRoute: () => null,
      middlewareModule: {
        default: () => new Response(null, { headers: { "x-middleware-next": "1" } }),
      },
      renderNotFound,
      renderPagesFallback: async () => null,
    });

    const response = await handler(
      new Request("https://example.test/docs/_next/data/build-id/missing.json"),
      null,
    );

    expect(response.status).toBe(404);
    expect(renderNotFound).toHaveBeenCalledTimes(1);
    expect(await response.text()).toBe("app not found");
    expect(response.headers.get("x-nextjs-matched-path")).toBeNull();
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
  });

  it("does not normalize hybrid Pages data requests outside basePath", async () => {
    const renderPagesFallback = vi.fn(async () => new Response("pages-data"));
    const handler = createHandler({
      configHeaders: [],
      matchRoute: () => null,
      renderPagesFallback,
    });

    const response = await handler(
      new Request("https://example.test/_next/data/build-id/form-search.json?query=basic"),
      null,
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).not.toContain("application/json");
    expect(renderPagesFallback).not.toHaveBeenCalled();
  });

  it("returns JSON 404 when an App route owns a Pages data URL", async () => {
    const appRoute = createPageRoute({ pattern: "/app-only" });
    const dispatchMatchedPage = vi.fn(async () => new Response("app-html"));
    const renderPagesFallback = vi.fn(async () => null);
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedPage,
      matchRoute: (pathname) => (pathname === "/app-only" ? { route: appRoute, params: {} } : null),
      renderPagesFallback,
    });

    const response = await handler(
      new Request("https://example.test/docs/_next/data/build-id/app-only.json"),
      null,
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.text()).toBe("{}");
    expect(renderPagesFallback).not.toHaveBeenCalled();
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("runs afterFiles rewrites before dynamic Pages route ownership", async () => {
    const appDynamicRoute = createPageRoute({
      isDynamic: true,
      pattern: "/:slug",
      routeSegments: ["[slug]"],
    });
    const appDestinationRoute = createPageRoute({
      pattern: "/destination",
      routeSegments: ["destination"],
    });
    const renderPagesFallback = vi.fn(async ({ matchKind }) =>
      matchKind === "dynamic" ? new Response("pages-dynamic", { status: 200 }) : null,
    );
    const dispatchMatchedPage = vi.fn(
      async ({ route }) => new Response(`app:${route.pattern}`, { status: 200 }),
    );
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [],
        afterFiles: [{ source: "/legacy", destination: "/destination" }],
        fallback: [],
      },
      dispatchMatchedPage,
      matchRoute: (pathname): ReturnType<HandlerOptions["matchRoute"]> => {
        if (pathname === "/legacy") {
          return { params: { slug: "legacy" }, route: appDynamicRoute };
        }
        if (pathname === "/destination") return { params: {}, route: appDestinationRoute };
        return null;
      },
      renderPagesFallback,
    });

    const response = await handler(new Request("https://example.test/docs/legacy"), null);

    expect(await response.text()).toBe("app:/destination");
    expect(renderPagesFallback).toHaveBeenCalledWith(
      expect.objectContaining({ matchKind: "static", pathname: "/legacy" }),
    );
    expect(renderPagesFallback).not.toHaveBeenCalledWith(
      expect.objectContaining({ matchKind: "dynamic", pathname: "/legacy" }),
    );
  });

  it("rechecks static Pages routes after an afterFiles rewrite", async () => {
    const renderPagesFallback = vi.fn(async ({ matchKind, pathname }) =>
      matchKind === "static" && pathname === "/pages-static"
        ? new Response("pages-static", { status: 200 })
        : null,
    );
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [],
        afterFiles: [{ source: "/legacy", destination: "/pages-static" }],
        fallback: [],
      },
      matchRoute: () => null,
      renderPagesFallback,
    });

    const response = await handler(new Request("https://example.test/docs/legacy"), null);

    expect(await response.text()).toBe("pages-static");
  });

  it("rechecks static and dynamic Pages routes after a fallback rewrite", async () => {
    const renderPagesFallback = vi.fn(async ({ matchKind, pathname }) =>
      pathname === "/pages-dynamic" && matchKind === "dynamic"
        ? new Response("pages-dynamic", { status: 200 })
        : null,
    );
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [],
        afterFiles: [],
        fallback: [{ source: "/legacy", destination: "/pages-dynamic" }],
      },
      matchRoute: () => null,
      renderPagesFallback,
    });

    const response = await handler(new Request("https://example.test/docs/legacy"), null);

    expect(await response.text()).toBe("pages-dynamic");
    expect(renderPagesFallback).toHaveBeenCalledWith(
      expect.objectContaining({ matchKind: "static", pathname: "/pages-dynamic" }),
    );
    expect(renderPagesFallback).toHaveBeenCalledWith(
      expect.objectContaining({ matchKind: "dynamic", pathname: "/pages-dynamic" }),
    );
  });

  it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "preserves and overrides query parameters for %s rewrites to Pages routes",
    async (rewritePhase) => {
      const renderPagesFallback = vi.fn(async ({ pathname }) =>
        pathname.startsWith("/pages?") ? new Response("pages", { status: 200 }) : null,
      );
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles:
            rewritePhase === "beforeFiles"
              ? [{ source: "/legacy", destination: "/pages?dest=2&same=new" }]
              : [],
          afterFiles:
            rewritePhase === "afterFiles"
              ? [{ source: "/legacy", destination: "/pages?dest=2&same=new" }]
              : [],
          fallback:
            rewritePhase === "fallback"
              ? [{ source: "/legacy", destination: "/pages?dest=2&same=new" }]
              : [],
        },
        matchRoute: () => null,
        renderPagesFallback,
      });

      const response = await handler(
        new Request("https://example.test/docs/legacy?keep=1&same=old"),
        null,
      );

      expect(await response.text()).toBe("pages");
      const rewrittenCall = renderPagesFallback.mock.calls.find(([options]) =>
        options.pathname.startsWith("/pages?"),
      );
      expect(rewrittenCall).toBeDefined();
      const rewrittenUrl = new URL(rewrittenCall![0].pathname, "https://example.test");
      expect(rewrittenUrl.pathname).toBe("/pages");
      expect(Object.fromEntries(rewrittenUrl.searchParams)).toEqual({
        dest: "2",
        keep: "1",
        same: "new",
      });
    },
  );

  it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "excludes rewrite fragments from %s route matching",
    async (rewritePhase) => {
      const matchRoute = vi.fn((pathname: string) =>
        pathname === "/about"
          ? {
              params: {},
              route: createPageRoute(),
            }
          : null,
      );
      const handler = createHandler({
        configHeaders: [],
        configRewrites: {
          beforeFiles:
            rewritePhase === "beforeFiles"
              ? [{ source: "/legacy/:code", destination: "/about#:code" }]
              : [],
          afterFiles:
            rewritePhase === "afterFiles"
              ? [{ source: "/legacy/:code", destination: "/about#:code" }]
              : [],
          fallback:
            rewritePhase === "fallback"
              ? [{ source: "/legacy/:code", destination: "/about#:code" }]
              : [],
        },
        matchRoute,
      });

      const response = await handler(new Request("https://example.test/docs/legacy/500"), null);

      expect(response.status).toBe(200);
      expect(matchRoute).toHaveBeenCalledWith("/about");
      expect(matchRoute).not.toHaveBeenCalledWith("/about#500");
    },
  );

  it("serves public files before route matching and clears request context", async () => {
    const clearRequestContext = vi.fn();
    const matchRoute = vi.fn(() => null);
    const handler = createHandler({
      clearRequestContext,
      configHeaders: [],
      matchRoute,
      publicFiles: new Set(["/logo.svg"]),
    });

    const response = await handler(new Request("https://example.test/docs/logo.svg"), null);

    expect(response.status).toBe(200);
    expect(readStaticFileSignal(response)).toBe("/logo.svg");
    expect(response.headers.get("x-vinext-static-file")).toBeNull();
    expect(response.headers.get("vary")).toBeNull();
    expect(clearRequestContext).toHaveBeenCalledTimes(1);
    expect(matchRoute).not.toHaveBeenCalled();
  });

  it("serves public files by their normalized request pathname", async () => {
    const handler = createHandler({
      configHeaders: [],
      configRewrites: {
        beforeFiles: [{ source: "/files/:name", destination: "/:name" }],
        afterFiles: [],
        fallback: [],
      },
      matchRoute: () => null,
      publicFiles: new Set(
        ["/members only/file.txt", "/hello copy.txt", "/C#-notes.txt"].map(publicFileRouteKey),
      ),
    });
    const signalFor = async (path: string) => {
      const response = await handler(new Request(`https://example.test/docs${path}`), null);
      return readStaticFileSignal(response);
    };

    // The signal is the file's URL pathname, which hosts decode once.
    expect(await signalFor("/members%20only/file.txt")).toBe("/members%20only/file.txt");
    expect(await signalFor("/C%23-notes.txt")).toBe("/C%23-notes.txt");
    // Rewrite destinations are still URL-encoded when public files are checked.
    expect(await signalFor("/files/hello%20copy.txt")).toBe("/hello%20copy.txt");
    // Middleware matchers see this alias as /members%20only/file.txt, so it
    // must not reach public/members only/file.txt.
    expect(await signalFor("/members%2520only/file.txt")).toBeNull();
  });

  // Verified against Next.js 16.2.7 `next start` (webpack and Turbopack): a
  // request decoded once names the file, so /a%2520b.txt serves public/a%20b.txt
  // even when public/a b.txt exists too.
  it("signals a public file whose name holds a literal percent escape", async () => {
    const handler = createHandler({
      configHeaders: [],
      matchRoute: () => null,
      publicFiles: new Set(
        [
          "/members only/file.txt",
          "/members%20only/file.txt",
          "/C#-notes.txt",
          "/C%23-notes.txt",
          "/100%.txt",
        ].map(publicFileRouteKey),
      ),
    });
    const signalFor = async (path: string) =>
      readStaticFileSignal(await handler(new Request(`https://example.test/docs${path}`), null));

    expect(await signalFor("/members%20only/file.txt")).toBe("/members%20only/file.txt");
    expect(await signalFor("/members%2520only/file.txt")).toBe("/members%2520only/file.txt");
    expect(await signalFor("/C%23-notes.txt")).toBe("/C%23-notes.txt");
    expect(await signalFor("/C%2523-notes.txt")).toBe("/C%2523-notes.txt");
    // C%23-notes.txt keys as /C%2523-notes.txt, and so does this alias, which
    // names a missing C%2523-notes.txt rather than C%23-notes.txt.
    expect(await signalFor("/C%252523-notes.txt")).toBe("/C%252523-notes.txt");
    expect(await signalFor("/100%25.txt")).toBe("/100%25.txt");
  });

  it.each([
    {
      name: "public files",
      path: "/logo.svg",
      overrides: { publicFiles: new Set(["/logo.svg"]) },
    },
    {
      name: "image optimization",
      path: "/_next/image?url=%2Fimg.jpg&w=640&q=75",
      overrides: {},
    },
    {
      name: "metadata routes",
      path: "/favicon.ico",
      overrides: {
        metadataRoutes: [
          {
            type: "favicon" as const,
            isDynamic: false,
            filePath: "/tmp/app/favicon.ico",
            routePrefix: "",
            routeSegments: [],
            servedUrl: "/favicon.ico",
            contentType: "image/x-icon",
            fileDataBase64: btoa("icon-bytes"),
          },
        ],
      },
    },
  ])("does not expose $name directly outside basePath", async ({ path, overrides }) => {
    const handler = createHandler({ configHeaders: [], matchRoute: () => null, ...overrides });

    const response = await handler(new Request(`https://example.test${path}`), null);

    expect(response.status).toBe(404);
  });

  it("lets middleware Cache-Control override static metadata route defaults", async () => {
    // Ported from Next.js: test/e2e/app-dir/no-duplicate-headers-middleware/no-duplicate-headers-middleware.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/no-duplicate-headers-middleware/no-duplicate-headers-middleware.test.ts
    const handler = createHandler({
      configHeaders: [],
      matchRoute: () => null,
      metadataRoutes: [
        {
          type: "favicon",
          isDynamic: false,
          filePath: "/tmp/app/favicon.ico",
          routePrefix: "",
          routeSegments: [],
          servedUrl: "/favicon.ico",
          contentType: "image/x-icon",
          fileDataBase64: btoa("icon-bytes"),
        },
      ],
      middlewareModule: {
        middleware() {
          return new Response(null, {
            headers: {
              "Cache-Control": "max-age=1234",
              "x-middleware-next": "1",
            },
          });
        },
      },
    });

    const response = await handler(new Request("https://example.test/docs/favicon.ico"), null);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("max-age=1234");
    expect(response.headers.get("content-type")).toBe("image/x-icon");
    await expect(response.text()).resolves.toBe("icon-bytes");
  });

  it("lets next.config headers override static metadata route defaults", async () => {
    // Ported from Next.js: test/e2e/app-dir/no-duplicate-headers-next-config/no-duplicate-headers-next-config.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/no-duplicate-headers-next-config/no-duplicate-headers-next-config.test.ts
    const handler = createHandler({
      configHeaders: [
        {
          source: "/favicon.ico",
          headers: [
            { key: "cache-control", value: "max-age=1234" },
            { key: "content-type", value: "text/plain" },
          ],
        },
      ],
      matchRoute: () => null,
      metadataRoutes: [
        {
          type: "favicon",
          isDynamic: false,
          filePath: "/tmp/app/favicon.ico",
          routePrefix: "",
          routeSegments: [],
          servedUrl: "/favicon.ico",
          contentType: "image/x-icon",
          fileDataBase64: btoa("icon-bytes"),
        },
      ],
    });

    const response = await handler(new Request("https://example.test/docs/favicon.ico"), null);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("max-age=1234");
    expect(response.headers.get("content-type")).toBe("image/x-icon");
    await expect(response.text()).resolves.toBe("icon-bytes");
  });

  it("keeps middleware Cache-Control above matching config headers for metadata routes", async () => {
    const handler = createHandler({
      configHeaders: [
        {
          source: "/favicon.ico",
          headers: [{ key: "cache-control", value: "max-age=1234" }],
        },
      ],
      matchRoute: () => null,
      metadataRoutes: [
        {
          type: "favicon",
          isDynamic: false,
          filePath: "/tmp/app/favicon.ico",
          routePrefix: "",
          routeSegments: [],
          servedUrl: "/favicon.ico",
          contentType: "image/x-icon",
          fileDataBase64: btoa("icon-bytes"),
        },
      ],
      middlewareModule: {
        middleware() {
          return new Response(null, {
            headers: {
              "Cache-Control": "max-age=5678",
              "x-middleware-next": "1",
            },
          });
        },
      },
    });

    const response = await handler(new Request("https://example.test/docs/favicon.ico"), null);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("max-age=5678");
    expect(response.headers.get("content-type")).toBe("image/x-icon");
    await expect(response.text()).resolves.toBe("icon-bytes");
  });

  it("lets server actions short-circuit routing while still applying final headers", async () => {
    const dispatchMatchedPage = vi.fn(async () => new Response("page", { status: 200 }));
    const handleServerActionRequest = vi.fn(
      async () => new Response("action", { status: 200, headers: { "x-action": "done" } }),
    );
    const handler = createHandler({
      configRewrites: {
        beforeFiles: [],
        afterFiles: [{ source: "/about", destination: "/rewritten-action" }],
        fallback: [],
      },
      dispatchMatchedPage,
      handleServerActionRequest,
    });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        method: "POST",
        headers: { "next-action": "abc123" },
      }),
      null,
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("action");
    expect(response.headers.get("x-action")).toBe("done");
    expect(response.headers.get("x-test-header")).toBe("applied");
    expect(handleServerActionRequest).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: "abc123", cleanPathname: "/about" }),
    );
    expect(dispatchMatchedPage).not.toHaveBeenCalled();
  });

  it("uses one isolated middleware branch for body-bearing RSC actions", async () => {
    const rscHeaders = createRscRequestHeaders();
    rscHeaders.set("content-type", "text/plain");
    rscHeaders.set("next-action", "abc123");
    const rscHash = await computeRscCacheBustingSearchParam(rscHeaders);
    const cloneSpy = vi.spyOn(Request.prototype, "clone");
    const handleServerActionRequest = vi.fn(async ({ request }: { request: Request }) => {
      await expect(request.text()).resolves.toBe("streamed-action-body");
      return new Response("action");
    });
    const middleware = vi.fn(async (request: Request) => {
      await expect(request.text()).resolves.toBe("streamed-action-body");
      return new Response(null, {
        headers: { "x-middleware-next": "1" },
      });
    });
    const handler = createHandler({
      configHeaders: [],
      handleServerActionRequest,
      middlewareModule: {
        default: middleware,
      },
    });

    try {
      const response = await handler(
        new Request(`https://example.test/docs/about?_rsc=${rscHash}`, {
          body: "streamed-action-body",
          headers: rscHeaders,
          method: "POST",
        }),
        null,
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("action");
      expect(middleware).toHaveBeenCalledOnce();
      expect(handleServerActionRequest).toHaveBeenCalledOnce();
      // URL/query/header normalization shares the downstream body owner. The
      // only tee is the real middleware/downstream boundary, and middleware's
      // branch is transferred into NextRequest rather than abandoned.
      expect(cloneSpy).toHaveBeenCalledTimes(1);
      expect((cloneSpy.mock.results[0]!.value as Request).bodyUsed).toBe(true);
    } finally {
      cloneSpy.mockRestore();
    }
  });

  it("does not tee body-bearing RSC actions when middleware is absent", async () => {
    const rscHeaders = createRscRequestHeaders();
    rscHeaders.set("content-type", "text/plain");
    rscHeaders.set("next-action", "abc123");
    const rscHash = await computeRscCacheBustingSearchParam(rscHeaders);
    const cloneSpy = vi.spyOn(Request.prototype, "clone");
    const handleServerActionRequest = vi.fn(async ({ request }: { request: Request }) => {
      await expect(request.text()).resolves.toBe("streamed-action-body");
      return new Response("action");
    });
    const handler = createHandler({ configHeaders: [], handleServerActionRequest });

    try {
      const response = await handler(
        new Request(`https://example.test/docs/about?_rsc=${rscHash}`, {
          body: "streamed-action-body",
          headers: rscHeaders,
          method: "POST",
        }),
        null,
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("action");
      expect(cloneSpy).not.toHaveBeenCalled();
    } finally {
      cloneSpy.mockRestore();
    }
  });

  it("cancels the isolated RSC body branch when middleware does not match", async () => {
    const rscHeaders = createRscRequestHeaders();
    rscHeaders.set("content-type", "text/plain");
    rscHeaders.set("next-action", "abc123");
    const rscHash = await computeRscCacheBustingSearchParam(rscHeaders);
    const cloneSpy = vi.spyOn(Request.prototype, "clone");
    const middleware = vi.fn(() => new Response("unexpected"));
    const handleServerActionRequest = vi.fn(async ({ request }: { request: Request }) => {
      await expect(request.text()).resolves.toBe("streamed-action-body");
      return new Response("action");
    });
    const handler = createHandler({
      configHeaders: [],
      handleServerActionRequest,
      middlewareModule: {
        config: { matcher: "/middleware-only" },
        default: middleware,
      },
    });

    try {
      const response = await handler(
        new Request(`https://example.test/docs/about?_rsc=${rscHash}`, {
          body: "streamed-action-body",
          headers: rscHeaders,
          method: "POST",
        }),
        null,
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("action");
      expect(middleware).not.toHaveBeenCalled();
      expect(cloneSpy).toHaveBeenCalledTimes(1);
      expect((cloneSpy.mock.results[0]!.value as Request).bodyUsed).toBe(true);
    } finally {
      cloneSpy.mockRestore();
    }
  });

  it("accepts the vinext action header name for server actions", async () => {
    const handleServerActionRequest = vi.fn(async () => new Response("action", { status: 200 }));
    const handler = createHandler({ handleServerActionRequest });

    await handler(
      new Request("https://example.test/docs/about", {
        method: "POST",
        headers: { "x-rsc-action": "vinext-action" },
      }),
      null,
    );

    expect(handleServerActionRequest).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: "vinext-action" }),
    );
  });

  it("rejects stale action requests without retaining the action runtime", async () => {
    const clearRequestContext = vi.fn();
    const handler = createHandler({
      clearRequestContext,
      handleProgressiveActionRequest: undefined,
      handleServerActionRequest: undefined,
    });

    const response = await handler(
      new Request("https://example.test/docs/about", {
        method: "POST",
        headers: { "next-action": "stale-action#missing" },
      }),
      null,
    );

    expect(response.status).toBe(409);
    expect(response.headers.get("x-nextjs-action-not-found")).toBe("1");
    expect(await response.text()).toBe("Server Action unavailable.");
    expect(clearRequestContext).toHaveBeenCalledTimes(1);
  });

  it("skips action dispatchers for ordinary page requests", async () => {
    const handleProgressiveActionRequest = vi.fn(async () => null);
    const handleServerActionRequest = vi.fn(async () => null);
    const handler = createHandler({
      handleProgressiveActionRequest,
      handleServerActionRequest,
    });

    const response = await handler(new Request("https://example.test/docs/about"), null);

    expect(response.status).toBe(200);
    expect(handleProgressiveActionRequest).not.toHaveBeenCalled();
    expect(handleServerActionRequest).not.toHaveBeenCalled();
  });

  it("dispatches route handlers with matched params", async () => {
    const route = createPageRoute({
      isDynamic: true,
      page: null,
      pattern: "/api/:id",
      routeHandler: { GET: () => new Response("route") },
      routeSegments: ["api", "[id]"],
    });
    const dispatchMatchedRouteHandler = vi.fn(async () => new Response("route", { status: 200 }));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedRouteHandler,
      matchRoute: (pathname: string) =>
        pathname === "/api/123"
          ? {
              params: { id: "123" },
              route,
            }
          : null,
    });

    const response = await handler(new Request("https://example.test/docs/api/123"), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedRouteHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        cleanPathname: "/api/123",
        params: { id: "123" },
        route,
      }),
    );
  });

  // Matches Next.js behavior: non-dynamic route handlers receive params=null.
  // See test/e2e/app-dir/app-routes/app-custom-routes.test.ts in next.js.
  it("dispatches non-dynamic route handlers with params: null", async () => {
    const route = createPageRoute({
      isDynamic: false,
      page: null,
      pattern: "/api/static",
      routeHandler: { GET: () => new Response("route") },
      routeSegments: ["api", "static"],
    });
    const dispatchMatchedRouteHandler = vi.fn(async () => new Response("route", { status: 200 }));
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedRouteHandler,
      matchRoute: (pathname: string) =>
        pathname === "/api/static"
          ? {
              params: {},
              route,
            }
          : null,
    });

    const response = await handler(new Request("https://example.test/docs/api/static"), null);

    expect(response.status).toBe(200);
    expect(dispatchMatchedRouteHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        cleanPathname: "/api/static",
        params: null,
        route,
      }),
    );
  });

  it("appends App Router RSC vary values to route handler responses", async () => {
    const route = createPageRoute({
      isDynamic: true,
      page: null,
      pattern: "/api/:id",
      routeHandler: { GET: () => new Response("route") },
      routeSegments: ["api", "[id]"],
    });
    const dispatchMatchedRouteHandler = vi.fn(
      async () => new Response("route", { status: 200, headers: { Vary: "User-Agent" } }),
    );
    const handler = createHandler({
      configHeaders: [],
      dispatchMatchedRouteHandler,
      matchRoute: (pathname: string) =>
        pathname === "/api/123"
          ? {
              params: { id: "123" },
              route,
            }
          : null,
    });

    const response = await handler(new Request("https://example.test/docs/api/123"), null);

    expect(response.status).toBe(200);
    expect(response.headers.get("vary")).toBe(`User-Agent, ${VINEXT_RSC_VARY_HEADER}`);
  });

  it("clears request context before returning the plain 404 fallback", async () => {
    const clearRequestContext = vi.fn();
    const handler = createHandler({
      clearRequestContext,
      configHeaders: [],
      matchRoute: () => null,
      renderNotFound: async () => null,
    });

    const response = await handler(new Request("https://example.test/docs/missing"), null);

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("This page could not be found");
    expect(clearRequestContext).toHaveBeenCalledTimes(1);
  });

  // Issue #1452 — root params must be visible to actions/route handlers/use cache,
  // not only to the page render. The handler used to call setRootParams only
  // after the post-action route match, leaving rootParams null during action
  // dispatch and route-handler dispatch. See app-rsc-handler.ts pre-action
  // seeding block.
  describe("root params propagation (issue #1452)", () => {
    it("populates root params before route-handler dispatch", async () => {
      const route = createPageRoute({
        isDynamic: true,
        page: null,
        pattern: "/:lang/:locale/api",
        rootParamNames: ["lang", "locale"],
        routeHandler: { GET: () => new Response("route") },
        routeSegments: ["[lang]", "[locale]", "api"],
      });
      let observedRootParams: Record<string, string | string[] | undefined> | null = null;
      const dispatchMatchedRouteHandler = vi.fn(async () => {
        // Read from the unified request context active at dispatch time.
        const { getRootParam } = await import("../packages/vinext/src/shims/root-params.js");
        observedRootParams = {
          lang: await getRootParam("lang"),
          locale: await getRootParam("locale"),
        };
        return new Response("route", { status: 200 });
      });
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedRouteHandler,
        matchRoute: (pathname: string) =>
          pathname === "/en/us/api"
            ? {
                params: { lang: "en", locale: "us" },
                route,
              }
            : null,
      });

      const response = await handler(new Request("https://example.test/docs/en/us/api"), null);
      expect(response.status).toBe(200);
      expect(observedRootParams).toEqual({ lang: "en", locale: "us" });
    });

    it("populates root params before server-action dispatch", async () => {
      const route = createPageRoute({
        isDynamic: true,
        pattern: "/:lang/:locale/server-action",
        rootParamNames: ["lang", "locale"],
        routeSegments: ["[lang]", "[locale]", "server-action"],
      });
      let observedRootParams: Record<string, string | string[] | undefined> | null = null;
      const handleServerActionRequest = vi.fn(async () => {
        const { getRootParam } = await import("../packages/vinext/src/shims/root-params.js");
        observedRootParams = {
          lang: await getRootParam("lang"),
          locale: await getRootParam("locale"),
        };
        return new Response("action", { status: 200 });
      });
      const handler = createHandler({
        configHeaders: [],
        handleServerActionRequest,
        matchRoute: (pathname: string) =>
          pathname === "/en/us/server-action"
            ? {
                params: { lang: "en", locale: "us" },
                route,
              }
            : null,
      });

      const response = await handler(
        new Request("https://example.test/docs/en/us/server-action", {
          method: "POST",
          headers: { "next-action": "abc123" },
        }),
        null,
      );
      expect(response.status).toBe(200);
      expect(observedRootParams).toEqual({ lang: "en", locale: "us" });
    });

    it("populates root params before progressive (form) action dispatch", async () => {
      const route = createPageRoute({
        isDynamic: true,
        pattern: "/:lang/:locale/server-action",
        rootParamNames: ["lang", "locale"],
        routeSegments: ["[lang]", "[locale]", "server-action"],
      });
      let observedRootParams: Record<string, string | string[] | undefined> | null = null;
      const handleProgressiveActionRequest = vi.fn(async () => {
        const { getRootParam } = await import("../packages/vinext/src/shims/root-params.js");
        observedRootParams = {
          lang: await getRootParam("lang"),
          locale: await getRootParam("locale"),
        };
        return new Response("progressive-action", { status: 200 });
      });
      const handler = createHandler({
        configHeaders: [],
        handleProgressiveActionRequest,
        matchRoute: (pathname: string) =>
          pathname === "/en/us/server-action"
            ? {
                params: { lang: "en", locale: "us" },
                route,
              }
            : null,
      });

      const response = await handler(
        new Request("https://example.test/docs/en/us/server-action", {
          method: "POST",
          headers: { "content-type": "multipart/form-data; boundary=vinext" },
        }),
        null,
      );
      expect(response.status).toBe(200);
      expect(observedRootParams).toEqual({ lang: "en", locale: "us" });
    });

    it("only picks root params declared on the matched route", async () => {
      // The route has a dynamic [slug] segment but only [lang] is a root param.
      // setRootParams must surface only `lang`, not `slug`.
      const route = createPageRoute({
        isDynamic: true,
        page: null,
        pattern: "/:lang/blog/:slug",
        rootParamNames: ["lang"],
        routeHandler: { GET: () => new Response("route") },
        routeSegments: ["[lang]", "blog", "[slug]"],
      });
      let observedLang: string | string[] | undefined = "<unset>";
      let observedSlug: string | string[] | undefined = "<unset>";
      const dispatchMatchedRouteHandler = vi.fn(async () => {
        const { getRootParam } = await import("../packages/vinext/src/shims/root-params.js");
        observedLang = await getRootParam("lang");
        observedSlug = await getRootParam("slug");
        return new Response("route", { status: 200 });
      });
      const handler = createHandler({
        configHeaders: [],
        dispatchMatchedRouteHandler,
        matchRoute: (pathname: string) =>
          pathname === "/en/blog/hello"
            ? {
                params: { lang: "en", slug: "hello" },
                route,
              }
            : null,
      });

      const response = await handler(new Request("https://example.test/docs/en/blog/hello"), null);
      expect(response.status).toBe(200);
      expect(observedLang).toBe("en");
      expect(observedSlug).toBeUndefined();
    });
  });
});

describe("hybrid Pages notFound", () => {
  // With the app directory enabled, Next.js renders the App Router not-found
  // for a Pages route's notFound and keeps the source route's Cache-Control
  // (pages-handler.ts render404, base-server.ts renderErrorToResponseImpl).
  // https://github.com/vercel/next.js/tree/canary/test/e2e/app-dir/not-found-with-pages-i18n
  // https://github.com/vercel/next.js/tree/canary/test/e2e/app-dir/pages-router-app-not-found
  const SOURCE_CACHE_CONTROL = "s-maxage=1, stale-while-revalidate=31535999";

  function markedPagesNotFound(): Response {
    return new Response("<h1>PAGES 404</h1>", {
      status: 404,
      headers: {
        "Cache-Control": SOURCE_CACHE_CONTROL,
        "Content-Type": "text/html",
        "x-vinext-pages-not-found": "1",
      },
    });
  }

  it("renders the App not-found in place of a marked Pages 404", async () => {
    const renderNotFound = vi.fn(
      async () =>
        new Response("<h1>APP 404</h1>", {
          status: 404,
          headers: { "Content-Type": "text/html" },
        }),
    );
    const handler = createHandler({
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderNotFound,
      renderPagesFallback: async () => markedPagesNotFound(),
    });

    const response = await handler(new Request("https://example.test/docs/foo"), null);

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("<h1>APP 404</h1>");
    expect(response.headers.get("Cache-Control")).toBe(SOURCE_CACHE_CONTROL);
    expect(response.headers.get("x-vinext-pages-not-found")).toBeNull();
    expect(renderNotFound).toHaveBeenCalledOnce();
  });

  it("keeps an unmarked Pages 404 and does not render the App not-found", async () => {
    const renderNotFound = vi.fn(async () => new Response("<h1>APP 404</h1>", { status: 404 }));
    const handler = createHandler({
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderNotFound,
      renderPagesFallback: async () => new Response("<h1>OWN 404</h1>", { status: 404 }),
    });

    const response = await handler(new Request("https://example.test/docs/foo"), null);

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("<h1>OWN 404</h1>");
    expect(renderNotFound).not.toHaveBeenCalled();
  });

  it("strips the marker when there is no App not-found to render", async () => {
    const handler = createHandler({
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderNotFound: async () => null,
      renderPagesFallback: async () => markedPagesNotFound(),
    });

    const response = await handler(new Request("https://example.test/docs/foo"), null);

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("<h1>PAGES 404</h1>");
    expect(response.headers.get("x-vinext-pages-not-found")).toBeNull();
  });

  it("renders the App not-found response stage after a marked hybrid Pages stage", async () => {
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(async (_request, props) =>
      props.kind === "hybrid-pages"
        ? markedPagesNotFound()
        : new Response("<h1>APP 404</h1>", {
            status: 404,
            headers: { "Content-Type": "text/html" },
          }),
    );
    const handler = createHandler({
      matchRequestRoute: () => null,
      matchRoute: () => null,
      renderPagesFallback: async (options) =>
        options.dispatchPagesResponseStage?.(options.request, "page") ?? null,
    });

    const response = await handler(
      new Request("https://example.test/docs/foo"),
      null,
      false,
      dispatchResponseStage,
    );

    expect(dispatchResponseStage.mock.calls.map((call) => call[1].kind)).toEqual([
      "hybrid-pages",
      "app-not-found",
    ]);
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("<h1>APP 404</h1>");
    expect(response.headers.get("Cache-Control")).toBe(SOURCE_CACHE_CONTROL);
    expect(response.headers.get("x-vinext-pages-not-found")).toBeNull();
  });
});

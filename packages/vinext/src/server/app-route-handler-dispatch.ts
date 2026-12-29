import type { NextI18nConfig } from "../config/next-config.js";
import { patternToNextRoute } from "../routing/route-pattern.js";
import {
  getCollectedFetchTags,
  ensureFetchPatch,
  setCurrentFetchCacheMode,
  setCurrentFetchRevalidate,
  setCurrentFetchRoute,
  setCurrentFetchSoftTags,
  setCurrentForceDynamicFetchDefault,
  type FetchCacheMode,
} from "vinext/shims/fetch-cache";
import { runInWorkStoreScope } from "vinext/shims/internal/work-store-scope";
import { _drainPendingRevalidations } from "vinext/shims/cache-request-state";
import {
  consumeDynamicUsage,
  getActiveDraftModeState,
  getAndClearPendingCookies,
  getDraftModeCookieHeader,
  getHeadersContext,
  isDraftModeRequest,
  markDynamicUsage,
  restoreDraftModeCookieHeader,
  setHeadersAccessPhase,
} from "vinext/shims/headers";
import { setNavigationContext } from "vinext/shims/navigation";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import {
  closeAfterResponse,
  createRequestContext,
  getRequestContext,
  runWithRequestContext,
} from "vinext/shims/unified-request-context";
import { coalesceOnDemandResponse, type ISRCacheEntry } from "./isr-cache.js";
import {
  isNonHtmlSubresourceRequest,
  notFoundResponse,
  notFoundStaticAssetResponse,
} from "./http-error-responses.js";
import {
  getAppRouteHandlerRevalidateSeconds,
  hasAppRouteHandlerDefaultExport,
  hasNonStaticAppRouteHandlerMethods,
  resolveAppRouteHandlerMethod,
  resolveAppRouteHandlerStaticParamsEnforcement,
  shouldReadAppRouteHandlerCache,
  type AppRouteHandlerModule,
} from "./app-route-handler-policy.js";
import type { ValidateAppPageDynamicParamsOptions } from "./app-page-request.js";
import { readAppRouteHandlerCacheResponse } from "./app-route-handler-cache.js";
import {
  applyDraftModeCachePolicy,
  executeAppRouteHandler,
  type AppRouteDebugLogger,
  type AppRouteHandlerFunction,
  type AppRouteParams,
  type RouteHandlerCacheSetter,
} from "./app-route-handler-execution.js";
import { isKnownDynamicAppRoute, isValidHTTPMethod } from "./app-route-handler-runtime.js";
import { isFetchForbiddenMethod } from "./fetch-forbidden-method.js";
import {
  beginRouteCacheability,
  getRouteCacheabilityDynamicReason,
} from "vinext/shims/cacheability-classification";
import {
  applyRouteHandlerMiddlewareContext,
  finalizeRouteHandlerResponse,
  type RouteHandlerMiddlewareContext,
} from "./app-route-handler-response.js";
import { resolveAppRouteHandlerFetchCacheMode } from "./app-segment-config.js";
import { createStaticGenerationHeadersContext } from "./app-static-generation.js";
import { buildPageCacheTags } from "./implicit-tags.js";
import { runStaticParamsGeneration } from "./static-params-generation.js";
import { makeThenableParams } from "vinext/shims/thenable-params";
import { reportRequestError } from "./instrumentation.js";
import { applyCdnResponseBuildIdentityHeaders } from "./cache-control.js";
import {
  markAppRouteHandlerOwnCachePolicy,
  takeAppRouteHandlerOwnCachePolicyMarker,
} from "./route-handler-cache-policy-marker.js";
import { markRouteMissResponse } from "./route-miss-response.js";
import {
  isOnDemandRevalidateRequest,
  PRERENDER_REVALIDATE_HEADER,
} from "./revalidation-request.js";
import { traceResponseStart } from "./response-start-tracing.js";
import { normalizeTrailingSlashPathname } from "./request-pipeline.js";
import { removeTrailingSlash } from "../utils/base-path.js";

type AppRouteHandlerDispatchRoute = {
  pattern: string;
  routeHandler: AppRouteHandlerModule;
  routeSegments: string[];
};

type RouteHandlerCacheGetter = (key: string) => Promise<ISRCacheEntry | null>;
type RouteHandlerBackgroundRegenerationErrorContext = {
  routerKind: "App Router";
  routePath: string;
  routeType: "route";
};
type RouteHandlerBackgroundRegenerator = (
  key: string,
  renderFn: () => Promise<void>,
  errorContext?: RouteHandlerBackgroundRegenerationErrorContext,
) => void;

type DispatchAppRouteHandlerOptions = {
  basePath?: string;
  bypassSharedCache?: boolean;
  cleanPathname: string;
  clearRequestContext: () => void;
  draftModeSecret: string;
  expireSeconds?: number;
  i18n?: NextI18nConfig | null;
  isDevelopment?: boolean;
  isProduction?: boolean;
  isrDebug?: AppRouteDebugLogger;
  isrGet: RouteHandlerCacheGetter;
  /**
   * The route's cache key for `pathname`. `mapCachePathname`, when given, maps
   * the pathname the key is built from: the request's, or its rewritten identity.
   */
  isrRouteKey: (pathname: string, mapCachePathname?: (cachePathname: string) => string) => string;
  isrSet: RouteHandlerCacheSetter;
  trailingSlash?: boolean;
  skipTrailingSlashRedirect?: boolean;
  middlewareContext: RouteHandlerMiddlewareContext;
  middlewareRequestHeaders?: Headers | null;
  /**
   * `null` for non-dynamic routes, matching Next.js semantics. The dispatch
   * layer threads this through to the handler context unchanged so user code
   * (`params ? await params : null`) resolves to `null`.
   */
  params: AppRouteParams | null;
  /** Render the not-found page Next.js serves for an unmatched URL. */
  renderNotFound?: () => Promise<Response>;
  /**
   * Called on a dynamicParams = false miss. When it returns true, routing
   * resumes with the fallback rewrites, so the miss renders no 404.
   */
  resumeRoutingAfterMiss?: () => boolean | Promise<boolean>;
  request: Request;
  route: AppRouteHandlerDispatchRoute;
  scheduleBackgroundRegeneration: RouteHandlerBackgroundRegenerator;
  searchParams: URLSearchParams;
};

function isAppRouteHandlerFunction(value: unknown): value is AppRouteHandlerFunction {
  return typeof value === "function";
}

function encodeAppRouteParams(params: AppRouteParams): AppRouteParams {
  // A null prototype keeps a param named `__proto__` as an own key.
  const encoded: AppRouteParams = Object.create(null);
  for (const [key, value] of Object.entries(params)) {
    encoded[key] = Array.isArray(value)
      ? value.map((item) => encodeURIComponent(item))
      : encodeURIComponent(value);
  }
  return encoded;
}

/**
 * Whether a route handler rejects these params under `dynamicParams = false`,
 * where Next.js throws `NoFallbackError` and resumes routing. Draft mode skips
 * the check, so the caller decides whether to run it.
 * https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/templates/app-route.ts
 */
async function isAppRouteHandlerParamsMiss(options: {
  handler: AppRouteHandlerModule;
  isProduction: boolean;
  params: AppRouteParams;
  pattern: string;
  routeSegments: readonly string[];
}): Promise<boolean> {
  const { handler } = options;
  const enforcement = resolveAppRouteHandlerStaticParamsEnforcement(handler, options.isProduction);
  if (enforcement === "skip") return false;
  const patternParts = options.pattern.split("/");
  const {
    routePatternOptionalCatchAllParamNames,
    routePatternParamNames,
    validateAppPageDynamicParams,
  } = await import("./app-page-request.js");
  const notFound = await runStaticParamsGeneration(
    handler,
    options.pattern,
    options.routeSegments,
    () =>
      validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams:
          handler.generateStaticParams as ValidateAppPageDynamicParamsOptions["generateStaticParams"],
        isDynamicRoute: true,
        optionalCatchAllParamNames: routePatternOptionalCatchAllParamNames(patternParts),
        // Route handlers receive decoded params. Next.js admits the decoded
        // value, which matches the encoded form pages compare.
        params: encodeAppRouteParams(options.params),
        requiredParamNames: routePatternParamNames(patternParts),
        routePattern: options.pattern,
      }),
  );
  return notFound !== null;
}

/**
 * A Cache Components Route Handler's cache pathname. Both slash spellings of a
 * path can reach the handler without a redirect: every path under
 * `skipTrailingSlashRedirect`, and `/.well-known/*` and other paths the
 * redirect leaves alone under `trailingSlash`. Next.js keys a Route Handler's
 * entry by its route's pathname with the trailing slash removed, whatever the
 * spelling (`resolvedPathname` in RouteModule.prepare, `cacheKey` in
 * build/templates/app-route.ts), so both share one entry. This keys it where
 * the build seeds it: the unslashed path, in the form the trailing-slash
 * redirect normalizes it to (`prerenderedRouteHandlerCachePathname`). A
 * rewritten identity keeps its query, with its source path normalized.
 */
function sharedSpellingCachePathname(cachePathname: string, trailingSlash: boolean): string {
  const queryIndex = cachePathname.indexOf("?");
  const path = queryIndex === -1 ? cachePathname : cachePathname.slice(0, queryIndex);
  const unslashed = removeTrailingSlash(path);
  const normalized = trailingSlash
    ? (normalizeTrailingSlashPathname(unslashed, true) ?? unslashed)
    : unslashed;
  return `${normalized}${cachePathname.slice(path.length)}`;
}

function buildRouteHandlerPageCacheTags(
  pathname: string,
  extraTags: string[],
  routeSegments: string[],
): string[] {
  return buildPageCacheTags(pathname, extraTags, routeSegments, "route");
}

async function runInRouteHandlerRevalidationContext(
  options: {
    cleanPathname: string;
    draftModeSecret: string;
    dynamicConfig?: string;
    fetchCacheMode: FetchCacheMode | null;
    revalidateSeconds: number | null;
    routePattern: string;
    routeSegments: string[];
  },
  renderFn: () => Promise<void>,
): Promise<void> {
  const headersContext = createStaticGenerationHeadersContext({
    draftModeEnabled: false,
    draftModeSecret: options.draftModeSecret,
    dynamicConfig: options.dynamicConfig,
    routeKind: "route",
    routePattern: options.routePattern,
  });
  const requestContext = createRequestContext({
    headersContext,
    executionContext: getRequestExecutionContext(),
    // Regeneration runs the handler directly, so it needs the phase that
    // executeAppRouteHandler() would have set for a live request.
    phase: "route-handler",
    // The route cache-scope errors name, as Next.js restores its work store's.
    routePattern: options.routePattern,
    cacheRevalidationMode: "foreground",
  });

  const revalidation = runWithRequestContext(requestContext, () =>
    runInWorkStoreScope(async () => {
      ensureFetchPatch();
      setCurrentFetchSoftTags(
        buildRouteHandlerPageCacheTags(options.cleanPathname, [], options.routeSegments),
      );
      setCurrentFetchRoute(patternToNextRoute(options.routePattern));
      // The revalidation render runs in a fresh request context, so the fetch
      // defaults applied by `dispatchAppRouteHandler` must be re-applied here.
      setCurrentFetchCacheMode(options.fetchCacheMode);
      setCurrentFetchRevalidate(options.revalidateSeconds);
      setCurrentForceDynamicFetchDefault(options.dynamicConfig === "force-dynamic");
      try {
        await renderFn();
      } finally {
        // Stale ISR regeneration invokes the route handler directly instead of
        // going through executeAppRouteHandler(), so its fresh request context
        // owns and drains any synchronous next/cache invalidations here.
        await _drainPendingRevalidations();
      }
    }),
  );
  try {
    await revalidation;
  } finally {
    await closeAfterResponse(requestContext);
  }
}

export async function dispatchAppRouteHandler(
  options: DispatchAppRouteHandlerOptions,
): Promise<Response> {
  // Set per dispatch, so it holds however the response is rebuilt after
  // execution (adapter identity headers, immutable fetch() responses).
  const handlerPolicy = { kept: false };
  const response = await dispatchAppRouteHandlerImpl(options, handlerPolicy);
  // A bypassed handler keeps the Cache-Control it set itself, as Next.js sends
  // it. The request stage reasserts the never-cache policy on every other
  // bypassed response, after next.config headers.
  // Dispatch alone decides the marker: any other copy of it is dropped.
  return traceResponseStart(
    options.bypassSharedCache === true && handlerPolicy.kept
      ? markAppRouteHandlerOwnCachePolicy(response)
      : takeAppRouteHandlerOwnCachePolicyMarker(response).response,
  );
}

async function dispatchAppRouteHandlerImpl(
  options: DispatchAppRouteHandlerOptions,
  handlerPolicy: { kept: boolean },
): Promise<Response> {
  const { route } = options;
  const handler = route.routeHandler;
  const method = options.request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") {
    beginRouteCacheability("app-route", route.pattern);
  }
  const configuredRevalidateSeconds = getAppRouteHandlerRevalidateSeconds(handler);
  // Next.js bails out of static generation when any mutating method is
  // exported. Keep segment revalidation available to inner fetches, but do
  // not read/write ISR or generate a public route-response policy.
  const hasNonStaticMethods = hasNonStaticAppRouteHandlerMethods(handler);
  const isDevelopment = options.isDevelopment ?? process.env.NODE_ENV === "development";
  const isProduction = options.isProduction ?? process.env.NODE_ENV === "production";
  const appendResponseLink = handler.runtime === "edge" || handler.runtime === "experimental-edge";
  // With Cache Components, Next.js prerenders every GET handler, not only the
  // ones that opt into static generation, and keeps the response when the
  // handler finishes within the task (export/routes/app-route.ts,
  // AppRouteRouteModule.prerenderToResponse). The server stores the same
  // response when it runs the handler, so a deploy without a build prerender
  // ends up with what the build would have stored. Edge routes never prerender.
  const cacheComponents = isProduction && String(process.env.__NEXT_CACHE_COMPONENTS) === "true";
  const requiresTaskCompletion = cacheComponents && !hasNonStaticMethods && !appendResponseLink;
  const trailingSlash = options.trailingSlash ?? false;
  const isrRouteKey: (pathname: string) => string = requiresTaskCompletion
    ? (pathname) =>
        options.isrRouteKey(pathname, (cachePathname) =>
          sharedSpellingCachePathname(cachePathname, trailingSlash),
        )
    : (pathname) => options.isrRouteKey(pathname);
  const revalidateSeconds = hasNonStaticMethods
    ? null
    : (configuredRevalidateSeconds ??
      (requiresTaskCompletion &&
      handler.revalidate === undefined &&
      handler.dynamic !== "force-dynamic"
        ? Infinity
        : null));
  // Middleware may enable or disable draft mode before dispatch. Prefer the
  // live headers context over the original request cookie, and retain the
  // pending transition now so a force-static context replacement or cache HIT
  // cannot discard the Set-Cookie side effect.
  const isDraftMode =
    getActiveDraftModeState() ?? isDraftModeRequest(options.request, options.draftModeSecret);
  const initialDraftModeCookie = getDraftModeCookieHeader();
  const hasDraftModeTransition = initialDraftModeCookie != null;

  const finalizeFrameworkResponse = (response: Response, isHead = false): Response => {
    const finalized = finalizeRouteHandlerResponse(response, {
      pendingCookies: getAndClearPendingCookies(),
      draftCookie: initialDraftModeCookie,
      isHead,
    });
    options.clearRequestContext();
    return applyCdnResponseBuildIdentityHeaders(
      applyDraftModeCachePolicy(
        applyRouteHandlerMiddlewareContext(finalized, options.middlewareContext, {
          appendResponseLink,
        }),
        isDraftMode || hasDraftModeTransition,
      ),
    );
  };

  // Next.js rejects params outside generateStaticParams before it resolves
  // the method, and falls through to the unmatched-URL 404. Draft mode
  // skips the check. This build only caches admitted params, so a cache read
  // runs first and spares a hit the generateStaticParams call. An entry a
  // previous deploy stored under a pinned build ID is served without the
  // check, as docs/reference/differences.mdx notes.
  const rejectUnlistedParams = async (): Promise<Response | null> => {
    const params = options.params;
    if (params === null || isDraftMode) return null;
    const isMiss = await isAppRouteHandlerParamsMiss({
      handler,
      isProduction,
      params,
      pattern: route.pattern,
      routeSegments: route.routeSegments,
    });
    if (!isMiss) return null;
    // Render the 404 as for an unmatched URL, without this route's fetch
    // defaults or tags.
    setCurrentFetchSoftTags([]);
    setCurrentFetchRoute(null);
    setCurrentFetchCacheMode(null);
    setCurrentFetchRevalidate(null);
    setCurrentForceDynamicFetchDefault(false);
    if (await options.resumeRoutingAfterMiss?.()) {
      // The fallback rewrite's response carries the draft-mode transition.
      if (initialDraftModeCookie) restoreDraftModeCookieHeader(initialDraftModeCookie);
      // Routing discards this response, so it marks nothing for the request.
      return new Response(null, { status: 404 });
    }
    // Next.js routes the rejection on to router-server.ts's 404 case, where a
    // subresource (an image, a font...) gets the plain-text 404 instead of
    // the not-found page (`isNonHtmlSecFetchDest()`).
    if (
      isNonHtmlSubresourceRequest(
        options.request.method,
        (getHeadersContext()?.headers ?? options.request.headers).get("sec-fetch-dest"),
      )
    ) {
      // Like Next.js, keep the staged cookies and middleware headers, but its
      // 404 case sets the status and content type after middleware's.
      const finalized = finalizeFrameworkResponse(notFoundStaticAssetResponse());
      finalized.body?.cancel().catch(() => {});
      return markRouteMissResponse(
        notFoundStaticAssetResponse(finalized.headers, options.request.method),
      );
    }
    if (!options.renderNotFound) {
      return markRouteMissResponse(finalizeFrameworkResponse(notFoundResponse()));
    }
    const miss = markRouteMissResponse(await options.renderNotFound());
    // The rendered 404 carries the draft-mode transition dispatch consumed.
    if (initialDraftModeCookie) miss.headers.append("Set-Cookie", initialDraftModeCookie);
    return miss;
  };

  if (hasAppRouteHandlerDefaultExport(handler) && isDevelopment) {
    console.error(
      "[vinext] Detected default export in route handler " +
        route.pattern +
        ". Export a named export for each HTTP method instead.",
    );
  }

  // Route handler fetches observe the handler's segment config the same way
  // page fetches do: upstream's app-route module copies `userland.fetchCache`
  // into the work store and sets `forceDynamic` for `dynamic = "force-dynamic"`,
  // which patch-fetch turns into a no-store default for fetches without
  // explicit cache config. Both setters are new wiring for the route-handler
  // path (dispatch previously only set fetch soft tags), closing the gap
  // where handlers ignored their `fetchCache`/`force-dynamic` segment config.
  // Installed before any generateStaticParams call, which Next.js runs with
  // the segment's fetchCache too.
  const fetchCacheMode = resolveAppRouteHandlerFetchCacheMode(handler);
  setCurrentFetchCacheMode(fetchCacheMode);
  setCurrentFetchRevalidate(configuredRevalidateSeconds);
  setCurrentForceDynamicFetchDefault(handler.dynamic === "force-dynamic");

  // Fetch forbids TRACE, TRACK and CONNECT, so Next.js answers them with 405
  // before it constructs a NextRequest, but after its dynamicParams 404.
  // Runtimes that can carry them in a Request (workerd delivers TRACE) get
  // the same answer here.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/templates/app-route.ts
  if (isFetchForbiddenMethod(method)) {
    return (
      (await rejectUnlistedParams()) ??
      finalizeFrameworkResponse(new Response(null, { status: 405 }))
    );
  }

  // Reject non-standard HTTP methods before any auto-OPTIONS/405 logic.
  // Next.js returns 400 for invalid methods; vinext mirrors that behavior.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/route-modules/app-route/module.ts#L390-L392
  if (!isValidHTTPMethod(method)) {
    return (
      (await rejectUnlistedParams()) ??
      finalizeFrameworkResponse(new Response(null, { status: 400 }))
    );
  }

  const { allowHeaderForOptions, handlerFn, isAutoHead, shouldAutoRespondToOptions } =
    resolveAppRouteHandlerMethod(handler, method);

  if (shouldAutoRespondToOptions) {
    return (
      (await rejectUnlistedParams()) ??
      finalizeFrameworkResponse(
        new Response(null, {
          status: 204,
          headers: { Allow: allowHeaderForOptions },
        }),
      )
    );
  }

  const resolvedHandlerFn = isAppRouteHandlerFunction(handlerFn) ? handlerFn : undefined;
  // The build's own prerender request never runs a handler it couldn't store,
  // as Next.js throws before it invokes one that exports a mutating method
  // (AppRouteRouteModule.executePrerender). Without the task deadline, such a
  // handler that never settles would hold the build. Its route stays dynamic.
  if (
    resolvedHandlerFn &&
    cacheComponents &&
    !(requiresTaskCompletion && revalidateSeconds !== null) &&
    getRequestExecutionContext()?.isBuildPrerender === true
  ) {
    return finalizeFrameworkResponse(new Response(null, { status: 204 }));
  }
  const isOnDemandRevalidate = isOnDemandRevalidateRequest(
    options.request.headers.get(PRERENDER_REVALIDATE_HEADER),
  );
  // Like Next.js's ResponseCache, an authorized on-demand revalidation never
  // serves the stored entry: it runs the handler in the foreground and stores
  // that.
  const isStoredRoute =
    options.bypassSharedCache !== true &&
    revalidateSeconds !== null &&
    !getRouteCacheabilityDynamicReason() &&
    shouldReadAppRouteHandlerCache({
      dynamicConfig: handler.dynamic,
      handlerFn: resolvedHandlerFn,
      isAutoHead,
      isKnownDynamic: isKnownDynamicAppRoute(route.pattern),
      isDraftMode: isDraftMode || hasDraftModeTransition,
      isProduction,
      method,
      revalidateSeconds,
    });
  const shouldReadRouteCache = isStoredRoute && !isOnDemandRevalidate;
  const revalidateReason = isOnDemandRevalidate
    ? "on-demand"
    : shouldReadRouteCache && revalidateSeconds !== Infinity
      ? "stale"
      : undefined;

  // An on-demand revalidation replaces the stored entry whatever its status,
  // as one regenerating a read entry does.
  let isRevalidation = isStoredRoute && isOnDemandRevalidate;
  if (shouldReadRouteCache && resolvedHandlerFn) {
    const cachedRouteResponse = await readAppRouteHandlerCacheResponse({
      basePath: options.basePath,
      buildPageCacheTags(pathname, extraTags) {
        return buildRouteHandlerPageCacheTags(pathname, extraTags, route.routeSegments);
      },
      cleanPathname: options.cleanPathname,
      clearRequestContext: options.clearRequestContext,
      consumeDynamicUsage,
      dynamicConfig: handler.dynamic,
      getCollectedFetchTags,
      handlerFn: resolvedHandlerFn,
      i18n: options.i18n,
      trailingSlash: options.trailingSlash,
      skipTrailingSlashRedirect: options.skipTrailingSlashRedirect,
      isAutoHead,
      appendResponseLink,
      isrDebug: options.isrDebug,
      async isrGet(key) {
        const entry = await options.isrGet(key);
        isRevalidation = entry?.value.value?.kind === "APP_ROUTE";
        return entry;
      },
      isrRouteKey,
      isrSet: options.isrSet,
      markDynamicUsage,
      middlewareContext: options.middlewareContext,
      params: options.params,
      requestUrl: options.request.url,
      requiresTaskCompletion,
      revalidateSearchParams: options.searchParams,
      expireSeconds: options.expireSeconds,
      revalidateSeconds,
      routePattern: route.pattern,
      runInRevalidationContext(renderFn) {
        return runInRouteHandlerRevalidationContext(
          {
            cleanPathname: options.cleanPathname,
            draftModeSecret: options.draftModeSecret,
            dynamicConfig: handler.dynamic,
            fetchCacheMode,
            revalidateSeconds,
            routePattern: route.pattern,
            routeSegments: route.routeSegments,
          },
          renderFn,
        );
      },
      scheduleBackgroundRegeneration(key, renderFn) {
        options.scheduleBackgroundRegeneration(key, renderFn, {
          routerKind: "App Router",
          routePath: route.pattern,
          routeType: "route",
        });
      },
      setHeadersAccessPhase,
      setNavigationContext,
    });
    if (cachedRouteResponse) {
      return applyCdnResponseBuildIdentityHeaders(cachedRouteResponse);
    }
  }

  const unlistedParamsResponse = await rejectUnlistedParams();
  if (unlistedParamsResponse) return unlistedParamsResponse;

  if (resolvedHandlerFn) {
    const handlerOptions: Parameters<typeof executeAppRouteHandler>[0] = {
      isRevalidation,
      basePath: options.basePath,
      bypassSharedCache: options.bypassSharedCache,
      onHandlerCachePolicy() {
        handlerPolicy.kept = true;
      },
      buildPageCacheTags(pathname, extraTags) {
        return buildRouteHandlerPageCacheTags(pathname, extraTags, route.routeSegments);
      },
      cleanPathname: options.cleanPathname,
      clearRequestContext: options.clearRequestContext,
      consumeDynamicUsage,
      draftModeSecret: options.draftModeSecret,
      executionContext: getRequestExecutionContext(),
      getAndClearPendingCookies,
      getCollectedFetchTags,
      getActiveDraftModeState,
      getDraftModeCookieHeader,
      handler,
      handlerFn: resolvedHandlerFn,
      i18n: options.i18n,
      trailingSlash: options.trailingSlash,
      skipTrailingSlashRedirect: options.skipTrailingSlashRedirect,
      isAutoHead,
      initialDraftModeCookie,
      isDraftMode,
      isProduction,
      isrDebug: options.isrDebug,
      isrRouteKey,
      isrSet: options.isrSet,
      markDynamicUsage,
      method,
      middlewareContext: options.middlewareContext,
      middlewareRequestHeaders: options.middlewareRequestHeaders,
      params: options.params === null ? null : makeThenableParams(options.params),
      reportRequestError(error, request, context) {
        return reportRequestError(error, request, context);
      },
      request: options.request,
      requestSignal: getRequestContext().requestSignal ?? undefined,
      requiresTaskCompletion: requiresTaskCompletion && revalidateSeconds !== null,
      // Only the build's own prerender request stops waiting; a live request
      // still answers with whatever the handler returns.
      abandonAtTaskDeadline: getRequestExecutionContext()?.isBuildPrerender === true,
      expireSeconds: options.expireSeconds,
      revalidateSeconds,
      revalidateReason,
      routePattern: route.pattern,
      setHeadersAccessPhase,
    };
    const runHandler = async () =>
      applyCdnResponseBuildIdentityHeaders(await executeAppRouteHandler(handlerOptions));
    // Concurrent on-demand revalidations of one stored entry share a single
    // run, as Next.js batches ResponseCache work by its key and
    // isOnDemandRevalidate.
    if (isOnDemandRevalidate && isStoredRoute) {
      return coalesceOnDemandResponse(
        `${method}:${isrRouteKey(options.cleanPathname)}`,
        method,
        runHandler,
      );
    }
    return runHandler();
  }

  return finalizeFrameworkResponse(new Response(null, { status: 405 }));
}

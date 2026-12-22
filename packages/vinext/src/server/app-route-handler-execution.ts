import { isFullyBufferedBody } from "./fully-buffered-response.js";
import type { NextI18nConfig } from "../config/next-config.js";
import { patternToNextFormat } from "../routing/route-validation.js";
import {
  isDraftModeRequest,
  setHeadersContext,
  type HeadersAccessPhase,
} from "vinext/shims/headers";
import {
  getRequestExecutionContext,
  type ExecutionContextLike,
} from "vinext/shims/request-context";
import type { CachedRouteValue } from "vinext/shims/cache-handler";
import type { NextRequest } from "vinext/shims/server";
import {
  _drainPendingRevalidations,
  _peekRequestScopedCacheLife,
} from "vinext/shims/cache-request-state";
import { runWithRootParamsUsage } from "vinext/shims/root-params";
import { DynamicServerError, isDynamicServerError } from "vinext/shims/navigation-errors";
import {
  applyCdnResponseHeaders,
  hasCdnResponsePolicy,
  hasExplicitNonCacheableResponsePolicy,
  NEVER_CACHE_CONTROL,
} from "./cache-control.js";
import { buildAppRouteMissIsrCacheControl } from "./isr-decision.js";
import { isrCacheControl, resolveRouteExpireSeconds, type IsrWritePolicy } from "./isr-cache.js";
import {
  createStaticGenerationHeadersContext,
  getAppRouteStaticGenerationErrorMessage,
} from "./app-static-generation.js";
import {
  isPossibleAppRouteActionRequest,
  resolveAppRouteHandlerSpecialError,
  shouldApplyAppRouteHandlerRevalidateHeader,
  shouldCompleteAppRouteHandlerResponse,
  shouldWriteAppRouteHandlerCache,
  type AppRouteHandlerModule,
} from "./app-route-handler-policy.js";
import { copyLinkHeaderProvenance } from "./app-response-header-provenance.js";
import { applyPrerenderCacheLifeHeader } from "./prerender-cache-life-header.js";
import {
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_PRERENDER_ROUTE_HANDLER_HEADER,
  encodePrerenderRouteHandlerMarker,
} from "./headers.js";
import { takeAppRouteHandlerOwnCachePolicyMarker } from "./route-handler-cache-policy-marker.js";
import {
  applyRouteHandlerMiddlewareContext,
  applyRouteHandlerRevalidateHeader,
  assertSupportedAppRouteHandlerResponse,
  buildAppRouteCacheValue,
  finalizeRouteHandlerResponse,
  markRouteHandlerCacheMiss,
  stripAppRouteHandlerRouteMissMarker,
  type RouteHandlerMiddlewareContext,
} from "./app-route-handler-response.js";
import {
  createTrackedAppRouteRequest,
  markKnownDynamicAppRoute,
} from "./app-route-handler-runtime.js";
import {
  getRouteCacheabilityCaptureOptions,
  getRouteCacheabilityDynamicReason,
  isRouteCacheabilityEvaluation,
  markRouteCacheabilityExplicitResponsePolicy,
  markRouteCacheabilityResponseBodyComplete,
  recordRouteCacheability,
} from "vinext/shims/cacheability-classification";
import {
  CACHEABILITY_ADMISSION_RESPONSE_BODY_LIMIT,
  CACHEABILITY_PROBE_TIMEOUT_MS,
} from "./cacheability-limits.js";
import { frameworkTracer } from "./tracer.js";
import type { FrameworkSpan } from "./framework-tracer.js";
import { logRequestError } from "./request-error-log.js";
import { isWebSocketUpgradeResponse } from "./websocket-upgrade-response.js";

/**
 * A request the build's prerender sent itself, which no client waits on. The
 * server marks it on the execution context once it carries the build's
 * prerender secret, so another request the prerender server answers (a
 * handler fetching another one) runs as at request time.
 */
export function isBuildPrerender(): boolean {
  return (
    process.env.VINEXT_PRERENDER === "1" && getRequestExecutionContext()?.isBuildPrerender === true
  );
}

export type AppRouteParams = Record<string, string | string[]>;
export type AppRouteDynamicUsageFn = () => boolean;
export type MarkAppRouteDynamicUsageFn = () => void;
/**
 * Route handler context.
 *
 * `params` is `null` for non-dynamic routes (no `[param]` segments) so that
 * user code like `params ? await params : null` resolves to `null`, matching
 * Next.js behavior. For dynamic routes it's a thenable that resolves to the
 * matched params object.
 *
 * See: test/e2e/app-dir/app-routes/app-custom-routes.test.ts in Next.js for
 * the authoritative assertion (`expect(meta.params).toEqual(null)`).
 */
export type AppRouteHandlerFunction = (
  request: NextRequest,
  context: { params: AppRouteParams | null },
) => Response | Promise<Response>;
export type RouteHandlerCacheSetter = (
  key: string,
  data: CachedRouteValue,
  policy: IsrWritePolicy,
) => Promise<void>;
type AppRouteErrorReporter = (
  error: unknown,
  request: { path: string; method: string; headers: Record<string, string> },
  route: {
    routerKind: "App Router";
    routePath: string;
    routeType: "route";
    revalidateReason: "on-demand" | "stale" | undefined;
  },
) => void | Promise<void>;
export type AppRouteDebugLogger = (event: string, detail: string) => void;

type RunAppRouteHandlerOptions = {
  basePath?: string;
  consumeDynamicUsage: AppRouteDynamicUsageFn;
  draftModeSecret?: string;
  dynamicConfig?: string;
  handlerFn: AppRouteHandlerFunction;
  i18n?: NextI18nConfig | null;
  isDraftMode?: boolean;
  trailingSlash?: boolean;
  skipTrailingSlashRedirect?: boolean;
  markDynamicUsage: MarkAppRouteDynamicUsageFn;
  middlewareRequestHeaders?: Headers | null;
  /**
   * `null` for non-dynamic routes. Passed through to the handler context
   * unchanged — callers are expected to compute this from `route.isDynamic`.
   */
  params: AppRouteParams | null;
  request: Request;
  /** Host signal for the client connection; only the foreground request has one. */
  requestSignal?: AbortSignal;
  routePattern?: string;
  setHeadersAccessPhase?: (phase: HeadersAccessPhase) => HeadersAccessPhase;
};

type RunAppRouteHandlerResult = {
  didAccessDynamicRequest: () => boolean;
  dynamicUsedInHandler: boolean;
  response: Response;
};

type CompletedAppRouteHandlerResponse = {
  completed: boolean;
  response: Response;
};

function hasExplicitCacheableResponsePolicy(headers: Headers): boolean {
  return !hasExplicitNonCacheableResponsePolicy(headers) && hasCdnResponsePolicy(headers);
}

export async function completeAppRouteHandlerResponse(
  response: Response,
): Promise<CompletedAppRouteHandlerResponse> {
  // Framework metadata serializers already completed their in-memory body.
  // Keep its runtime length and close-tracking metadata instead of rewrapping.
  if (isFullyBufferedBody(response)) return { completed: true, response };
  // Match Next.js static App Route generation: resolve only after clean EOF,
  // then rebuild the response from the completed body. Besides making the ISR
  // artifact deterministic, this keeps request tracking active for stream
  // pulls and turns a late body failure into the normal Route Handler error
  // path before cacheable response headers are applied.
  // Reuse admission's bounded capture envelope and fall back to private
  // streaming when the response exceeds the memory or completion deadline.
  const { captureCacheabilityAdmissionBody } = await import("./cacheability-request.js");
  const captureOptions = getRouteCacheabilityCaptureOptions();
  const captured = await captureCacheabilityAdmissionBody(
    response.body,
    captureOptions?.captureDeadlineAt ?? Date.now() + CACHEABILITY_PROBE_TIMEOUT_MS,
    CACHEABILITY_ADMISSION_RESPONSE_BODY_LIMIT,
    captureOptions?.captureBudget,
  );
  const completed = new Response(captured.body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
  copyLinkHeaderProvenance(response.headers, completed.headers);
  return { completed: captured.kind === "captured", response: completed };
}

function deferAppRouteHandlerCleanup(response: Response, cleanup: () => Promise<void>): Response {
  if (!response.body) {
    void cleanup();
    return response;
  }

  const reader = response.body.getReader();
  let cleaned = false;
  const cleanOnce = async () => {
    if (cleaned) return;
    cleaned = true;
    reader.releaseLock();
    await cleanup();
  };
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const result = await reader.read();
          if (result.done) {
            await cleanOnce();
            controller.close();
          } else {
            controller.enqueue(result.value);
          }
        } catch (error) {
          await cleanOnce();
          controller.error(error);
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          await cleanOnce();
        }
      },
    },
    { highWaterMark: 0 },
  );
  const deferred = new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
  copyLinkHeaderProvenance(response.headers, deferred.headers);
  return deferred;
}

export function applyDraftModeCachePolicy(response: Response, isDraftMode: boolean): Response {
  if (!isDraftMode) return response;

  const headers = new Headers(response.headers);
  applyCdnResponseHeaders(headers, { cacheControl: NEVER_CACHE_CONTROL });
  const result = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  copyLinkHeaderProvenance(response.headers, result.headers);
  return result;
}

type ExecuteAppRouteHandlerOptions = {
  buildPageCacheTags: (pathname: string, extraTags: string[]) => string[];
  bypassSharedCache?: boolean;
  /**
   * Called when the response keeps the Cache-Control its handler set, so
   * dispatch can mark a bypassed handler's response for the request stage.
   */
  onHandlerCachePolicy?: () => void;
  clearRequestContext: () => void;
  cleanPathname: string;
  executionContext: ExecutionContextLike | null;
  getAndClearPendingCookies: () => string[];
  getCollectedFetchTags: () => string[];
  getActiveDraftModeState?: () => boolean | null;
  getDraftModeCookieHeader: () => string | null | undefined;
  handler: AppRouteHandlerModule;
  isAutoHead: boolean;
  initialDraftModeCookie?: string | null;
  isDraftMode?: boolean;
  isProduction: boolean;
  /** An existing entry may require foreground regeneration after hard expiry. */
  isRevalidation?: boolean;
  isrDebug?: AppRouteDebugLogger;
  isrRouteKey: (pathname: string) => string;
  isrSet: RouteHandlerCacheSetter;
  method: string;
  middlewareContext: RouteHandlerMiddlewareContext;
  reportRequestError: AppRouteErrorReporter;
  expireSeconds?: number;
  revalidateSeconds: number | null;
  revalidateReason?: "on-demand" | "stale";
  routePattern: string;
  setHeadersAccessPhase: (phase: HeadersAccessPhase) => HeadersAccessPhase;
} & RunAppRouteHandlerOptions;

function configureAppRouteStaticGenerationContext(options: RunAppRouteHandlerOptions): void {
  if (options.dynamicConfig === "force-static" || options.dynamicConfig === "error") {
    const isDraftMode =
      options.isDraftMode ??
      (options.draftModeSecret !== undefined &&
        isDraftModeRequest(options.request, options.draftModeSecret));
    const context = createStaticGenerationHeadersContext({
      draftModeEnabled: isDraftMode,
      draftModeSecret: options.draftModeSecret,
      dynamicConfig: options.dynamicConfig,
      routeKind: "route",
      routePattern: options.routePattern,
    });
    // A static export's build runs the handler with `dynamic = "error"`, where
    // Next.js's markCurrentScopeAsDynamic() throws at the API's call site.
    // Ported from Next.js: packages/next/src/server/app-render/dynamic-rendering.ts
    if (options.dynamicConfig === "error" && isBuildPrerender()) {
      const route = options.routePattern ?? "unknown route";
      // Ported from Next.js: packages/next/src/server/web/spec-extension/revalidate.ts
      context.markDynamicServerUsage = (expression) =>
        new DynamicServerError(
          `Route ${route} couldn't be rendered statically because it used \`${expression}\`. See more info here: https://nextjs.org/docs/messages/dynamic-server-error`,
        );
      context.markDynamicError = (expression) =>
        new Error(
          getAppRouteStaticGenerationErrorMessage(
            options.routePattern,
            typeof expression === "function"
              ? expression(options.routePattern ?? "unknown route")
              : expression,
          ),
        );
    }
    setHeadersContext(context);
    options.setHeadersAccessPhase?.("route-handler");
  }
}

export async function runAppRouteHandler(
  options: RunAppRouteHandlerOptions,
): Promise<RunAppRouteHandlerResult> {
  options.consumeDynamicUsage();
  configureAppRouteStaticGenerationContext(options);
  const trackedRequest = createTrackedAppRouteRequest(options.request, {
    basePath: options.basePath,
    i18n: options.i18n,
    trailingSlash: options.trailingSlash,
    skipTrailingSlashRedirect: options.skipTrailingSlashRedirect,
    middlewareHeaders: options.middlewareRequestHeaders,
    onDynamicAccess() {
      options.markDynamicUsage();
    },
    requestMode:
      options.dynamicConfig === "force-dynamic" ||
      options.dynamicConfig === "force-static" ||
      options.dynamicConfig === "error"
        ? options.dynamicConfig
        : "auto",
    signal: options.requestSignal,
    staticGenerationErrorMessage(expression) {
      return getAppRouteStaticGenerationErrorMessage(options.routePattern, expression);
    },
  });
  const routePattern = options.routePattern ?? new URL(options.request.url).pathname;
  const response = await runWithRootParamsUsage(
    {
      kind: "route-handler",
      routePattern,
    },
    () =>
      options.handlerFn(trackedRequest.request, {
        params: options.params,
      }),
  );

  const dynamicUsedInContext = options.consumeDynamicUsage();
  return {
    didAccessDynamicRequest: () => trackedRequest.didAccessDynamicRequest(),
    dynamicUsedInHandler: trackedRequest.didAccessDynamicRequest() || dynamicUsedInContext,
    response,
  };
}

export async function executeAppRouteHandler(
  options: ExecuteAppRouteHandlerOptions,
): Promise<Response> {
  return executeAppRouteHandlerImpl(options);
}

export function traceAppRouteHandlerExecution<T>(
  routePattern: string,
  callback: (span: FrameworkSpan) => T,
): T {
  const route = patternToNextFormat(routePattern);
  return frameworkTracer.trace(
    {
      attributes: { "next.route": route },
      name: `executing api route (app) ${route}`,
      type: "AppRouteRouteHandlers.runHandler",
    },
    callback,
  );
}

async function executeAppRouteHandlerImpl(
  options: ExecuteAppRouteHandlerOptions,
): Promise<Response> {
  const previousHeadersPhase = options.setHeadersAccessPhase("route-handler");
  let cleanupDeferredToBody = false;
  // Set once a build prerender starts reading the handler's body: redirect()
  // or notFound() thrown from then on comes from the body stream.
  let prerenderReadingBody = false;
  const middlewareMergeOptions = {
    appendResponseLink:
      options.handler.runtime === "edge" || options.handler.runtime === "experimental-edge",
  };

  try {
    type TracedHandlerOutcome =
      | { kind: "handler"; handlerResult: RunAppRouteHandlerResult }
      | { kind: "special"; error: unknown };
    let tracedResult: TracedHandlerOutcome | undefined;
    let traceError: unknown;
    let traceFailed = false;
    let pendingRevalidations = Promise.resolve();
    try {
      tracedResult = await traceAppRouteHandlerExecution(options.routePattern, async () => {
        try {
          try {
            return {
              kind: "handler" as const,
              handlerResult: await runAppRouteHandler({
                ...options,
                // Under `output: "export"`, Next.js runs every exported
                // handler with `dynamic = "error"`, so request data, draft
                // mode or connection() fails the build. Only a static
                // export's build renders a Route Handler.
                // Ported from Next.js: packages/next/src/server/route-modules/app-route/module.ts
                dynamicConfig: isBuildPrerender() ? "error" : options.handler.dynamic,
              }),
            };
          } catch (error) {
            if (
              resolveAppRouteHandlerSpecialError(error, {
                isAction: isPossibleAppRouteActionRequest(options.request),
              })
            ) {
              return { kind: "special" as const, error };
            }
            throw error;
          }
        } finally {
          // Capture the request-scoped batch before leaving the handler's async
          // context, but do not charge its durable work to runHandler.
          pendingRevalidations = _drainPendingRevalidations();
          void pendingRevalidations.catch(() => {});
        }
      });
    } catch (error) {
      traceFailed = true;
      traceError = error;
    }
    let revalidationError: unknown;
    let revalidationFailed = false;
    try {
      await pendingRevalidations;
    } catch (error) {
      revalidationFailed = true;
      revalidationError = error;
    }
    if (traceFailed) throw traceError;
    if (revalidationFailed) throw revalidationError;
    if (!tracedResult) throw new Error("App Route Handler tracing completed without a result");
    if (tracedResult.kind === "special") throw tracedResult.error;
    const handlerResult = tracedResult.handlerResult;
    let { dynamicUsedInHandler, response } = handlerResult;
    assertSupportedAppRouteHandlerResponse(response);
    // Rebuilding an upgrade would throw on its 101 status and drop its
    // webSocket, and no cache or header policy applies to it.
    if (isWebSocketUpgradeResponse(response)) {
      if (dynamicUsedInHandler) markKnownDynamicAppRoute(options.routePattern);
      recordRouteCacheability({ cacheable: false, dynamicUsage: true });
      options.clearRequestContext();
      // The marker is reserved for routing; this rebuild keeps the webSocket.
      return stripAppRouteHandlerRouteMissMarker(response);
    }
    // Response.error() has status 0, which no Response can be rebuilt with and
    // no HTTP response can carry. Next.js's exportAppRoute writes its empty
    // body, as for any status below 400, so a build prerender answers with an
    // empty response the export can write.
    // Ported from Next.js: packages/next/src/export/routes/app-route.ts
    if (isBuildPrerender() && response.status === 0) {
      response = new Response(null, { headers: response.headers });
    }
    const draftModeBeforeCompletion =
      options.getActiveDraftModeState?.() ?? options.isDraftMode === true;
    const handlerDraftCookieBeforeCompletion =
      options.getDraftModeCookieHeader() ?? options.initialDraftModeCookie;
    // Like Next.js's exportAppRoute, a build prerender writes only a status
    // below 400 or a 404, and skips any other without reading its body.
    // Ported from Next.js: packages/next/src/export/routes/app-route.ts
    const prerenderReadsBody =
      isBuildPrerender() && (response.status < 400 || response.status === 404);
    // exportAppRoute's `response.blob()` rejects a body the handler already
    // read from, so the build fails instead of writing what was left of it.
    // Ported from Next.js: packages/next/src/export/routes/app-route.ts
    if (prerenderReadsBody && response.bodyUsed) {
      throw new TypeError(
        `Route handler ${options.routePattern} returned a Response whose body was already read`,
      );
    }
    // The build reaches this handler through an HTTP server, which would
    // stream the body before the exporter sees the status, so drop it here.
    if (isBuildPrerender() && !prerenderReadsBody && response.body !== null) {
      void response.body.cancel().catch(() => {});
      const bodiless = new Response(null, {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText,
      });
      copyLinkHeaderProvenance(response.headers, bodiless.headers);
      response = bodiless;
    }
    prerenderReadingBody = prerenderReadsBody;
    if (
      (!isBuildPrerender() || prerenderReadsBody) &&
      shouldCompleteAppRouteHandlerResponse({
        dynamicConfig: options.handler.dynamic,
        dynamicUsedInHandler,
        hasExplicitCacheablePolicy: hasExplicitCacheableResponsePolicy(response.headers),
        handlerSetCachePolicy: hasCdnResponsePolicy(response.headers),
        isAutoHead: options.isAutoHead,
        isDraftMode: draftModeBeforeCompletion || handlerDraftCookieBeforeCompletion != null,
        isProduction: options.isProduction,
        method: options.method,
        revalidateSeconds: options.revalidateSeconds,
        requiresCompletedResponseAdmission: isRouteCacheabilityEvaluation(),
      })
    ) {
      const completed = await completeAppRouteHandlerResponse(response).catch(
        async (error: unknown) => {
          // Drain what the body queued before it failed. The body error stays
          // the response error, as the eager drain above does for handlers.
          await _drainPendingRevalidations().catch(() => {});
          throw error;
        },
      );
      response = completed.response;
      cleanupDeferredToBody = !completed.completed;
      if (completed.completed) {
        markRouteCacheabilityResponseBodyComplete();
        // The body's producer ran after the eager drain above, so it owns any
        // next/cache invalidations it queued (incomplete bodies drain at cleanup).
        await _drainPendingRevalidations();
      }
      const dynamicUsedDuringCompletion = options.consumeDynamicUsage();
      dynamicUsedInHandler =
        handlerResult.didAccessDynamicRequest() ||
        dynamicUsedDuringCompletion ||
        dynamicUsedInHandler;
    }

    // A build prerender has no client waiting, so read the whole body before
    // deciding whether the handler used request data: a stream can read it on
    // a later pull. Next.js's exportAppRoute awaits `response.blob()` inside
    // the try that catches dynamic usage. A body error reaches the catch below.
    // Ported from Next.js: packages/next/src/export/routes/app-route.ts
    if (
      prerenderReadsBody &&
      !options.isAutoHead &&
      response.body !== null &&
      !isFullyBufferedBody(response)
    ) {
      const body = await response.arrayBuffer().catch(async (error: unknown) => {
        await _drainPendingRevalidations().catch(() => {});
        throw error;
      });
      const buffered = new Response(body, {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText,
      });
      copyLinkHeaderProvenance(response.headers, buffered.headers);
      response = buffered;
      cleanupDeferredToBody = false;
      await _drainPendingRevalidations();
      const dynamicUsedDuringBody = options.consumeDynamicUsage();
      dynamicUsedInHandler =
        handlerResult.didAccessDynamicRequest() || dynamicUsedDuringBody || dynamicUsedInHandler;
    }

    // Stream producers may add, replace, or remove headers while completing.
    // Snapshot user policy only after EOF and before framework ISR headers.
    response = stripAppRouteHandlerRouteMissMarker(response);
    // Only dispatch marks a kept policy, never the handler.
    response = takeAppRouteHandlerOwnCachePolicyMarker(response).response;
    const browserCacheControl = response.headers.get("Cache-Control") ?? undefined;
    const handlerSetCachePolicy = hasCdnResponsePolicy(response.headers);
    if (handlerSetCachePolicy) markRouteCacheabilityExplicitResponsePolicy();

    const requestCacheabilityVeto = getRouteCacheabilityDynamicReason();
    const responseMustStayPrivate = Boolean(
      options.bypassSharedCache === true ||
      options.handler.dynamic === "force-dynamic" ||
      dynamicUsedInHandler ||
      requestCacheabilityVeto ||
      cleanupDeferredToBody,
    );
    if (dynamicUsedInHandler) {
      markKnownDynamicAppRoute(options.routePattern);
    }

    const pendingCookies = options.getAndClearPendingCookies();
    const handlerDraftCookie =
      options.getDraftModeCookieHeader() ?? handlerDraftCookieBeforeCompletion;
    const draftCookie = handlerDraftCookie ?? options.initialDraftModeCookie;
    const activeDraftMode = options.getActiveDraftModeState?.() ?? options.isDraftMode === true;
    const shouldApplyDraftPolicy = activeDraftMode || draftCookie != null;

    // Unlike force-static request reads, draft-mode mutations are dynamic in
    // Next.js. Remember the route when the handler itself crossed the draft
    // boundary so a pre-existing ISR entry cannot be replayed later.
    if (handlerDraftCookie != null) {
      markKnownDynamicAppRoute(options.routePattern);
    }
    // In a static export's build, unstable_noStore() and a no-store fetch
    // throw at their call site (`markDynamicError`). Any other dynamic usage
    // the handler recorded still fails the build under `dynamic = "error"`,
    // as Next.js's markCurrentScopeAsDynamic() throws StaticGenBailoutError.
    // Ported from Next.js: packages/next/src/server/app-render/dynamic-rendering.ts
    if (isBuildPrerender() && dynamicUsedInHandler) {
      throw new Error(getAppRouteStaticGenerationErrorMessage(options.routePattern));
    }

    // The route's cache tags, shared by the adapter's response policy (so edge
    // adapters can purge by tag) and the ISR write below. Cheap + side-effect free.
    const routeTags = options.buildPageCacheTags(
      options.cleanPathname,
      options.getCollectedFetchTags(),
    );

    // Next.js stores ISR metadata separately from the handler's response headers.
    // A browser policy cannot opt a dynamic route into ISR or change its lifetime.
    const frameworkCacheable =
      (options.isRevalidation === true || response.status < 400 || response.status === 404) &&
      options.revalidateSeconds !== null &&
      options.revalidateSeconds > 0 &&
      !responseMustStayPrivate &&
      !shouldApplyDraftPolicy &&
      pendingCookies.length === 0 &&
      !response.headers.has("set-cookie") &&
      (options.method === "GET" || options.isAutoHead);
    recordRouteCacheability(
      frameworkCacheable
        ? {
            cacheable: true,
            cacheControl: buildAppRouteMissIsrCacheControl(
              options.revalidateSeconds!,
              options.expireSeconds,
            ),
            tags: routeTags,
          }
        : {
            cacheable: false,
            dynamicUsage:
              responseMustStayPrivate || shouldApplyDraftPolicy || options.revalidateSeconds === 0,
          },
    );

    if (
      shouldApplyAppRouteHandlerRevalidateHeader({
        dynamicUsedInHandler: responseMustStayPrivate,
        handlerSetCachePolicy,
        isAutoHead: options.isAutoHead,
        isDraftMode: shouldApplyDraftPolicy,
        method: options.method,
        revalidateSeconds: options.revalidateSeconds,
      })
    ) {
      const revalidateSeconds = options.revalidateSeconds;
      if (revalidateSeconds == null) {
        throw new Error("Expected route handler revalidate seconds");
      }
      applyRouteHandlerRevalidateHeader(
        response,
        revalidateSeconds,
        options.expireSeconds,
        routeTags,
      );
    }

    // A static export's build calls the handler without storing its
    // response, as Next.js's exportAppRoute does, so a configured cache
    // adapter isn't written during the export.
    // Ported from Next.js: packages/next/src/export/routes/app-route.ts
    if (
      frameworkCacheable &&
      !isBuildPrerender() &&
      shouldWriteAppRouteHandlerCache({
        dynamicConfig: options.handler.dynamic,
        dynamicUsedInHandler:
          responseMustStayPrivate ||
          pendingCookies.length > 0 ||
          response.headers.has("set-cookie"),
        handlerSetCachePolicy,
        isAutoHead: options.isAutoHead,
        isDraftMode: shouldApplyDraftPolicy,
        isProduction: options.isProduction,
        method: options.method,
        revalidateSeconds: options.revalidateSeconds,
      })
    ) {
      markRouteHandlerCacheMiss(response);
      const routeClone = response.clone();
      const routeKey = options.isrRouteKey(options.cleanPathname);
      const revalidateSeconds = options.revalidateSeconds;
      if (revalidateSeconds == null) {
        throw new Error("Expected route handler cache revalidate seconds");
      }
      const routeWritePromise = (async () => {
        try {
          const routeCacheValue = await buildAppRouteCacheValue(routeClone, browserCacheControl);
          await options.isrSet(routeKey, routeCacheValue, {
            cacheControl: isrCacheControl(
              revalidateSeconds === Infinity ? false : revalidateSeconds,
              {
                expireSeconds: resolveRouteExpireSeconds(
                  options.revalidateSeconds,
                  options.expireSeconds,
                ),
              },
            ),
            tags: routeTags,
          });
          options.isrDebug?.("route cache written", routeKey);
        } catch (cacheErr) {
          console.error("[vinext] ISR route cache write error:", cacheErr);
        }
      })();
      // Next.js's ResponseCache awaits an on-demand revalidation's write
      // before it answers, so `await res.revalidate()` resolves once the entry
      // is stored.
      if (options.revalidateReason === "on-demand") {
        await routeWritePromise;
      } else {
        options.executionContext?.waitUntil(routeWritePromise);
      }
    }

    let finalized = applyDraftModeCachePolicy(
      applyRouteHandlerMiddlewareContext(
        finalizeRouteHandlerResponse(response, {
          pendingCookies,
          draftCookie,
          isHead: options.isAutoHead,
        }),
        options.middlewareContext,
        middlewareMergeOptions,
      ),
      shouldApplyDraftPolicy,
    );
    // Next.js preserves a Route Handler's explicit Cache-Control even when the
    // handler used request data, or was reached through a rewrite that keeps
    // it out of the shared cache (app-route.ts only fills in Cache-Control
    // when the handler set none). During CDN probe/admission the adapter still
    // owns fail-closed policy until the completed response is authorized.
    const preserveHandlerPolicy = handlerSetCachePolicy;
    const applyNeverCache = responseMustStayPrivate && !preserveHandlerPolicy;
    // Tell a static export's build to write no file through its internal
    // cache-life channel, which survives a handler's own Cache-Control: when
    // request-specific config routing answered, or when an outermost "use
    // cache" whose cacheLife has revalidate 0 lowered the route's collected
    // revalidate to 0, which exportAppRoute reports as dynamic. Read after
    // the body, which may have used it.
    // Ported from Next.js: packages/next/src/export/routes/app-route.ts
    const markPrerenderDynamic =
      isBuildPrerender() &&
      Boolean(
        requestCacheabilityVeto ||
        // A route-level `revalidate = 0` seeds the same collected revalidate,
        // even beside `dynamic = "force-static"` or generateStaticParams.
        // Ported from Next.js: packages/next/src/server/route-modules/app-route/module.ts
        options.revalidateSeconds === 0 ||
        _peekRequestScopedCacheLife()?.revalidate === 0,
      );
    if (applyNeverCache || isBuildPrerender()) {
      const headers = new Headers(finalized.headers);
      if (applyNeverCache) applyCdnResponseHeaders(headers, { cacheControl: NEVER_CACHE_CONTROL });
      if (markPrerenderDynamic) applyPrerenderCacheLifeHeader(headers, { revalidate: 0 });
      // Next.js's export calls the handler directly, so next.config redirects
      // and rewrites never replace its body. Name the handler that answered,
      // so the build can tell its response from a custom route's.
      if (isBuildPrerender()) {
        headers.set(
          VINEXT_PRERENDER_ROUTE_HANDLER_HEADER,
          encodePrerenderRouteHandlerMarker(options.routePattern),
        );
      }
      finalized = new Response(finalized.body, {
        headers,
        status: finalized.status,
        statusText: finalized.statusText,
      });
      copyLinkHeaderProvenance(response.headers, finalized.headers);
    }
    // Draft mode's never-cache policy replaced the handler's own.
    if (preserveHandlerPolicy && !shouldApplyDraftPolicy) options.onHandlerCachePolicy?.();

    if (!cleanupDeferredToBody) {
      options.clearRequestContext();
      return finalized;
    }

    return deferAppRouteHandlerCleanup(finalized, async () => {
      try {
        await _drainPendingRevalidations();
        options.consumeDynamicUsage();
      } finally {
        options.clearRequestContext();
        options.setHeadersAccessPhase(previousHeadersPhase);
      }
    });
  } catch (error) {
    const pendingCookies = options.getAndClearPendingCookies();
    const handlerDraftCookie = options.getDraftModeCookieHeader();
    const draftCookie = handlerDraftCookie ?? options.initialDraftModeCookie;
    const activeDraftMode = options.getActiveDraftModeState?.() ?? options.isDraftMode === true;
    const shouldApplyDraftPolicy = activeDraftMode || draftCookie != null;
    if (handlerDraftCookie != null) {
      markKnownDynamicAppRoute(options.routePattern);
    }
    const specialError = resolveAppRouteHandlerSpecialError(error, {
      isAction: isPossibleAppRouteActionRequest(options.request),
    });
    // A request read before redirect() or notFound() makes the response
    // depend on the request, so no provider policy may share it.
    const dynamicUsedBeforeSpecialError = specialError !== null && options.consumeDynamicUsage();
    if (dynamicUsedBeforeSpecialError) {
      recordRouteCacheability({ cacheable: false, dynamicUsage: true });
    }
    // Read before the request context is cleared: a caught revalidateTag()
    // or revalidatePath(), or an outermost "use cache" with revalidate 0,
    // lowered the route's collected revalidate to 0 before the handler
    // redirected or called notFound(), which exportAppRoute reports as dynamic.
    // Ported from Next.js: packages/next/src/export/routes/app-route.ts
    const collectedRevalidateZero =
      specialError !== null &&
      isBuildPrerender() &&
      _peekRequestScopedCacheLife()?.revalidate === 0;
    options.clearRequestContext();
    // As on the normal path, a static export's build fails when the handler
    // marked itself dynamic before it redirected or called notFound().
    // Ported from Next.js: packages/next/src/server/app-render/dynamic-rendering.ts
    const buildDynamicUsageError =
      dynamicUsedBeforeSpecialError && isBuildPrerender()
        ? new Error(getAppRouteStaticGenerationErrorMessage(options.routePattern))
        : null;

    if (specialError && !buildDynamicUsageError) {
      // A static export writes nothing when the body threw it while the build
      // read it: Next.js's exportAppRoute treats a router error from
      // `response.blob()` as dynamic usage.
      // Ported from Next.js: packages/next/src/export/routes/app-route.ts
      const markSpecialResponse = (specialResponse: Response): Response => {
        if (!isBuildPrerender()) return specialResponse;
        const headers = new Headers(specialResponse.headers);
        headers.set(
          VINEXT_PRERENDER_ROUTE_HANDLER_HEADER,
          encodePrerenderRouteHandlerMarker(options.routePattern),
        );
        if (prerenderReadingBody || options.revalidateSeconds === 0 || collectedRevalidateZero) {
          applyPrerenderCacheLifeHeader(headers, { revalidate: 0 });
        }
        return new Response(specialResponse.body, {
          headers,
          status: specialResponse.status,
          statusText: specialResponse.statusText,
        });
      };
      if (specialError.kind === "redirect") {
        return markSpecialResponse(
          applyDraftModeCachePolicy(
            applyRouteHandlerMiddlewareContext(
              finalizeRouteHandlerResponse(
                new Response(null, {
                  status: specialError.statusCode,
                  headers: { Location: specialError.location },
                }),
                {
                  pendingCookies,
                  draftCookie,
                  isHead: options.isAutoHead,
                },
              ),
              options.middlewareContext,
              middlewareMergeOptions,
            ),
            shouldApplyDraftPolicy,
          ),
        );
      }

      return markSpecialResponse(
        applyDraftModeCachePolicy(
          applyRouteHandlerMiddlewareContext(
            new Response(null, { status: specialError.statusCode }),
            options.middlewareContext,
            middlewareMergeOptions,
          ),
          shouldApplyDraftPolicy,
        ),
      );
    }

    // Next.js's exportAppRoute writes nothing for a handler that threw dynamic
    // usage, such as the DynamicServerError revalidateTag() throws during the
    // build, and doesn't fail the build for it.
    // Ported from Next.js: packages/next/src/export/routes/app-route.ts
    if (isBuildPrerender() && !buildDynamicUsageError && isDynamicServerError(error)) {
      const headers = new Headers();
      applyPrerenderCacheLifeHeader(headers, { revalidate: 0 });
      headers.set(
        VINEXT_PRERENDER_ROUTE_HANDLER_HEADER,
        encodePrerenderRouteHandlerMarker(options.routePattern),
      );
      return new Response(null, { status: 500, headers });
    }

    const handlerError = buildDynamicUsageError ?? error;
    logRequestError("[vinext] Route handler error:", handlerError);
    await options.reportRequestError(
      handlerError,
      {
        path: options.cleanPathname,
        method: options.request.method,
        headers: Object.fromEntries(options.request.headers.entries()),
      },
      {
        routerKind: "App Router",
        routePath: options.routePattern,
        routeType: "route",
        revalidateReason: options.revalidateReason,
      },
    );

    const errorResponse = applyDraftModeCachePolicy(
      applyRouteHandlerMiddlewareContext(
        new Response(null, { status: 500 }),
        options.middlewareContext,
        middlewareMergeOptions,
      ),
      shouldApplyDraftPolicy,
    );
    // Next.js's exportAppRoute rethrows an error that isn't dynamic usage, so
    // the build fails. Tell the build this 500 is this handler's own error,
    // so a rewrite to another handler that throws doesn't fail the export.
    // Ported from Next.js: packages/next/src/export/routes/app-route.ts
    if (!isBuildPrerender()) return errorResponse;
    const headers = new Headers(errorResponse.headers);
    headers.set(VINEXT_PRERENDER_RENDER_ERROR_HEADER, "1");
    headers.set(
      VINEXT_PRERENDER_ROUTE_HANDLER_HEADER,
      encodePrerenderRouteHandlerMarker(options.routePattern),
    );
    return new Response(errorResponse.body, {
      headers,
      status: errorResponse.status,
      statusText: errorResponse.statusText,
    });
  } finally {
    if (!cleanupDeferredToBody) options.setHeadersAccessPhase(previousHeadersPhase);
  }
}

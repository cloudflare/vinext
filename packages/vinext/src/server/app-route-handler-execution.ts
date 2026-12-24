import { isFullyBufferedBody } from "./fully-buffered-response.js";
import type { NextI18nConfig } from "../config/next-config.js";
import { patternToNextFormat } from "../routing/route-validation.js";
import {
  isDraftModeRequest,
  setHeadersContext,
  type HeadersAccessPhase,
} from "vinext/shims/headers";
import type { ExecutionContextLike } from "vinext/shims/request-context";
import type { CachedRouteValue } from "vinext/shims/cache-handler";
import type { NextRequest } from "vinext/shims/server";
import { _drainPendingRevalidations } from "vinext/shims/cache-request-state";
import {
  getRequestContext,
  releaseFetchDedupeResources,
  runWithRequestContext,
  type UnifiedRequestContext,
} from "vinext/shims/unified-request-context";
import { runWithRootParamsUsage } from "vinext/shims/root-params";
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

function waitForNextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function deferRouteHandlerBodyClose(
  response: Response,
  requestContext: UnifiedRequestContext,
  onFinished?: () => void | Promise<void>,
): Response {
  if (!response.body || isFullyBufferedBody(response)) {
    if (onFinished) {
      void Promise.resolve()
        .then(onFinished)
        .catch((error) => console.error("[vinext] response close cleanup failed:", error));
    }
    return response;
  }

  const reader = response.body.getReader();
  let cancelStarted = false;
  let finishPromise: Promise<void> | undefined;
  let resolveGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });
  requestContext.afterContext.streamCloseGate = gate;

  const markStarted = () => {
    requestContext.afterContext.streamCloseStarted = true;
  };

  const finish = (): Promise<void> => {
    finishPromise ??= (async () => {
      try {
        try {
          reader.releaseLock();
        } catch {
          // A cancel may still be settling; its continuation releases the lock.
        }
        try {
          releaseFetchDedupeResources(requestContext);
        } catch (error) {
          console.error("[vinext] fetch dedupe cleanup failed at response close:", error);
        }

        // One task boundary for every stream close path. A cancel's abort
        // listener, a normal producer's closing `finally`, or an error cleanup
        // may still be running its finite Promise chain when pull() sees done.
        // Let that chain register before the queue is declared empty. This is a
        // task boundary, not a delay or a per-chunk wait; non-stream and
        // fully-buffered responses never enter finish().
        await waitForNextTask();

        const drainIfPending = (): Promise<void> | undefined => {
          if (
            requestContext.pendingRevalidations.size === 0 &&
            requestContext.pendingCdnTagInvalidations.length === 0
          ) {
            return undefined;
          }
          return runWithRequestContext(requestContext, () =>
            _drainPendingRevalidations(requestContext),
          ).catch((error) => {
            console.error("[vinext] cache revalidation failed at response close:", error);
          });
        };

        // Start the first drain and let it finish. onFinished runs exactly
        // once, then every drain started by the recheck is awaited before the
        // gate is released. No check helper starts work and is then discarded.
        const firstDrain = drainIfPending();
        if (firstDrain) {
          await firstDrain;
          // A producer's outer finally can register one more refresh after the
          // drain resolves. Let that task continuation run before rechecking.
          await waitForNextTask();
        }
        if (onFinished) {
          try {
            await onFinished();
          } catch (error) {
            console.error("[vinext] response close cleanup failed:", error);
          }
        }
        for (;;) {
          const pending = drainIfPending();
          if (!pending) break;
          await pending;
          await waitForNextTask();
        }
      } finally {
        resolveGate();
      }
    })();
    return finishPromise;
  };

  const drainLate = async () => {
    await finish();
    if (
      requestContext.pendingRevalidations.size > 0 ||
      requestContext.pendingCdnTagInvalidations.length > 0
    ) {
      try {
        await runWithRequestContext(requestContext, () =>
          _drainPendingRevalidations(requestContext),
        );
      } catch (error) {
        console.error("[vinext] cache revalidation failed after cancel:", error);
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  };

  // A cancel is an external promise we must not make request close wait for.
  // The synchronous part of the callback (and anything it queues) is covered
  // by finish(); work added later is drained by this background continuation.
  const startCancel = (reason: unknown): Promise<void> => {
    const cancellation = runWithRequestContext(requestContext, () => reader.cancel(reason));
    void cancellation.then(
      () => drainLate(),
      (error) => {
        console.error("[vinext] response stream cancel failed:", error);
        return drainLate();
      },
    );
    return cancellation;
  };

  requestContext.afterContext.streamCloseDiscard = () => {
    if (cancelStarted) return finish();
    cancelStarted = true;
    markStarted();
    void startCancel("response discarded");
    return finish();
  };

  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        markStarted();
        try {
          const result = await runWithRequestContext(requestContext, () => reader.read());
          // A cancel owns the close once it starts: the read it interrupts may
          // settle as done, but the cancel path is still invalidating.
          if (cancelStarted) return;
          if (result.done) {
            await finish();
            if (!cancelStarted) controller.close();
          } else {
            controller.enqueue(result.value);
          }
        } catch (error) {
          if (cancelStarted) return;
          await finish();
          if (!cancelStarted) controller.error(error);
        }
      },
      async cancel(reason) {
        if (cancelStarted || finishPromise) {
          cancelStarted = true;
          await finish();
          return;
        }
        cancelStarted = true;
        markStarted();
        const cancellation = startCancel(reason);
        // Request close and after() depend only on finish(), never on the
        // source cancellation promise. The caller of cancel() waits for both
        // the queued refresh work and the source outcome, so a clone branch
        // can still surface its original cancellation error.
        await finish();
        await cancellation;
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
    setHeadersContext(
      createStaticGenerationHeadersContext({
        draftModeEnabled: isDraftMode,
        draftModeSecret: options.draftModeSecret,
        dynamicConfig: options.dynamicConfig,
        routeKind: "route",
        routePattern: options.routePattern,
      }),
    );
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
  const requestContext = getRequestContext();
  const previousHeadersPhase = options.setHeadersAccessPhase("route-handler");
  let cleanupDeferredToBody = false;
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
                dynamicConfig: options.handler.dynamic,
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
    const draftModeBeforeCompletion =
      options.getActiveDraftModeState?.() ?? options.isDraftMode === true;
    const handlerDraftCookieBeforeCompletion =
      options.getDraftModeCookieHeader() ?? options.initialDraftModeCookie;
    if (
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

    if (
      frameworkCacheable &&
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

    const isHeadRequest = options.isAutoHead || options.method === "HEAD";
    let finalized = applyDraftModeCachePolicy(
      applyRouteHandlerMiddlewareContext(
        finalizeRouteHandlerResponse(response, {
          pendingCookies,
          draftCookie,
          isHead: isHeadRequest,
          discardBody(body) {
            const discarded = deferRouteHandlerBodyClose(new Response(body), requestContext);
            void discarded.body?.cancel().catch((error) => {
              // deferRouteHandlerBodyClose owns the stream and logs its own
              // source-cancel failure. Log only when it returned no wrapper
              // (for example a fully-buffered body with no stream close gate).
              if (!requestContext.afterContext.streamCloseGate) {
                console.error("[vinext] HEAD body cleanup failed:", error);
              }
            });
          },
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
    if (responseMustStayPrivate && !preserveHandlerPolicy) {
      const headers = new Headers(finalized.headers);
      applyCdnResponseHeaders(headers, { cacheControl: NEVER_CACHE_CONTROL });
      finalized = new Response(finalized.body, {
        headers,
        status: finalized.status,
        statusText: finalized.statusText,
      });
      copyLinkHeaderProvenance(response.headers, finalized.headers);
    }
    // Draft mode's never-cache policy replaced the handler's own.
    if (preserveHandlerPolicy && !shouldApplyDraftPolicy) options.onHandlerCachePolicy?.();

    // An auto HEAD has no body to stream back, but its discarded GET stream
    // already queued the request's cache work. Do not hand the empty response
    // to the server until that work settles.
    if (isHeadRequest && requestContext.afterContext.streamCloseGate) {
      await requestContext.afterContext.streamCloseGate;
    }

    if (!cleanupDeferredToBody) {
      options.clearRequestContext();
      return deferRouteHandlerBodyClose(finalized, requestContext);
    }

    return deferRouteHandlerBodyClose(finalized, requestContext, async () => {
      options.consumeDynamicUsage();
      options.clearRequestContext();
      options.setHeadersAccessPhase(previousHeadersPhase);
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
    if (specialError && options.consumeDynamicUsage()) {
      recordRouteCacheability({ cacheable: false, dynamicUsage: true });
    }
    options.clearRequestContext();

    if (specialError) {
      if (specialError.kind === "redirect") {
        return applyDraftModeCachePolicy(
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
        );
      }

      return applyDraftModeCachePolicy(
        applyRouteHandlerMiddlewareContext(
          new Response(null, { status: specialError.statusCode }),
          options.middlewareContext,
          middlewareMergeOptions,
        ),
        shouldApplyDraftPolicy,
      );
    }

    logRequestError("[vinext] Route handler error:", error);
    await options.reportRequestError(
      error,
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

    return applyDraftModeCachePolicy(
      applyRouteHandlerMiddlewareContext(
        new Response(null, { status: 500 }),
        options.middlewareContext,
        middlewareMergeOptions,
      ),
      shouldApplyDraftPolicy,
    );
  } finally {
    if (!cleanupDeferredToBody) options.setHeadersAccessPhase(previousHeadersPhase);
  }
}

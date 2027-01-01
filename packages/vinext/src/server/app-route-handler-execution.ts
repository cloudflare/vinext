import { isFullyBufferedBody } from "./fully-buffered-response.js";
import type { NextI18nConfig } from "../config/next-config.js";
import { patternToNextFormat } from "../routing/route-validation.js";
import {
  captureRenderAttemptState,
  isDraftModeRequest,
  setHeadersContext,
  type HeadersAccessPhase,
} from "vinext/shims/headers";
import type { ExecutionContextLike } from "vinext/shims/request-context";
import type { CachedRouteValue } from "vinext/shims/cache-handler";
import type { NextRequest } from "vinext/shims/server";
import {
  _consumeRequestScopedCacheLife,
  _drainPendingRevalidations,
  _isOnDemandRevalidate,
} from "vinext/shims/cache-request-state";
import { runWithRootParamsUsage } from "vinext/shims/root-params";
import { throwIfStaticGenerationAccessError } from "vinext/shims/internal/headers-state";
import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";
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
  buildAppRouteCacheHeaders,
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
  routeCacheabilityResponseBodyEndRecorder,
  recordRouteCacheability,
} from "vinext/shims/cacheability-classification";
import {
  CACHEABILITY_ADMISSION_RESPONSE_BODY_LIMIT,
  CACHEABILITY_PROBE_TIMEOUT_MS,
} from "./cacheability-limits.js";
import {
  readAppRouteHandlerBodyWithinTask,
  startAppRouteHandlerTaskDeadline,
} from "./app-route-handler-task-completion.js";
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
  /**
   * Cache Components: the handler is stored only when it settles before the
   * next task, and its body completes before a following immediate
   * (app-route-handler-task-completion.ts).
   */
  requiresTaskCompletion?: boolean;
  /** With `requiresTaskCompletion`: whether the handler settled, or threw, within the task. */
  onHandlerSettled?: (completedWithinTask: boolean) => void;
  /**
   * With `requiresTaskCompletion`, for the build's own prerender request: stop
   * waiting for a handler still pending at the deadline, as Next.js aborts its
   * final prerender pass there, so a handler that never settles can't hold the
   * build. Its run counts as dynamic.
   */
  abandonAtTaskDeadline?: boolean;
  /**
   * The run regenerates an existing entry: in the background, on demand, or
   * in the foreground after hard expiry. Like the build, it prerenders the
   * handler.
   */
  isRevalidation?: boolean;
};

export type RunAppRouteHandlerResult = {
  didAccessDynamicRequest: () => boolean;
  dynamicUsedInHandler: boolean;
  /** False when `requiresTaskCompletion` and the handler settled after the next task. */
  handlerCompletedWithinTask: boolean;
  response: Response;
  /**
   * The kept prerender call's body, read within the task inside its attempt
   * (`readAttemptBodyWithinTask`), which completing the response reuses
   * rather than reading the body again.
   */
  bodyRead?: { completed: boolean; response: Response } | { error: unknown };
};

/**
 * A prerender call's body that failed as it was read within its attempt,
 * thrown so the attempt is discarded and the handler called again.
 */
class AppRouteAttemptBodyError extends Error {
  constructor(
    readonly bodyError: unknown,
    readonly result: RunAppRouteHandlerResult,
  ) {
    super(bodyError instanceof Error ? bodyError.message : String(bodyError), {
      cause: bodyError,
    });
  }
}

/**
 * Reads a prerender call's body within the task, inside its attempt, so a
 * body that fails only on the first call makes the handler run again, as
 * Next.js's prospective pass never reads the body (`prerenderToResponse` in
 * route-modules/app-route/module.ts reads only the final pass's). The body
 * is read once, as completing the response would read it.
 */
async function readAttemptBodyWithinTask(
  result: RunAppRouteHandlerResult,
): Promise<RunAppRouteHandlerResult> {
  const { response } = result;
  if (
    !result.handlerCompletedWithinTask ||
    !(response instanceof Response) ||
    response.body === null ||
    isFullyBufferedBody(response)
  ) {
    return result;
  }
  let bodyRead: { completed: boolean; response: Response };
  try {
    bodyRead = await readAppRouteHandlerBodyWithinTask(response);
  } catch (error) {
    throw new AppRouteAttemptBodyError(error, result);
  }
  return { ...result, response: bodyRead.response, bodyRead };
}

export type CompletedAppRouteHandlerResponse = {
  completed: boolean;
  response: Response;
};

function hasExplicitCacheableResponsePolicy(headers: Headers): boolean {
  return !hasExplicitNonCacheableResponsePolicy(headers) && hasCdnResponsePolicy(headers);
}

/** Whether the route accepts `response` (see `assertSupportedAppRouteHandlerResponse`). */
function isSupportedAppRouteHandlerResponse(response: Response): boolean {
  try {
    assertSupportedAppRouteHandlerResponse(response);
    return true;
  } catch {
    // The route rethrows the same error once the handler's work drains.
    return false;
  }
}

/** Tells an owning prerender that the handler answered (see `markPrerenderAnswer`). */
function markPrerenderAnswer(answer: "response" | "error"): void {
  const workUnit = workUnitAsyncStorage.getStore();
  if (workUnit?.type === "prerender") workUnit.markPrerenderAnswer?.(answer);
}

/**
 * Reads the body of a handler's response, as completing it does: the read a
 * prerender attempt already made within the task when it has one
 * (`bodyRead`), so the body gets a single task to finish, or a read now.
 */
export function readAppRouteHandlerResultBody(
  result: RunAppRouteHandlerResult,
  requiresTaskCompletion: boolean,
): Promise<CompletedAppRouteHandlerResponse> {
  const { bodyRead, response } = result;
  if (bodyRead) {
    return "error" in bodyRead ? Promise.reject(bodyRead.error) : Promise.resolve(bodyRead);
  }
  return requiresTaskCompletion
    ? readAppRouteHandlerBodyWithinTask(response)
    : completeAppRouteHandlerResponse(response);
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

  const recordEnd = routeCacheabilityResponseBodyEndRecorder();
  const workUnit = workUnitAsyncStorage.getStore();
  const markPrerenderBodyEnded =
    workUnit?.type === "prerender" ? workUnit.markPrerenderBodyEnded : undefined;
  // Only the handler's own end counts, not one a consumer's cancel caused.
  let cancelled = false;
  const recordBodyEnd = () => {
    if (cancelled) return;
    recordEnd();
    markPrerenderBodyEnded?.();
  };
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
            recordBodyEnd();
            await cleanOnce();
            controller.close();
          } else {
            controller.enqueue(result.value);
          }
        } catch (error) {
          recordBodyEnd();
          await cleanOnce();
          controller.error(error);
        }
      },
      async cancel(reason) {
        cancelled = true;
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

/**
 * Under Cache Components, Next.js prerenders a Route Handler after a
 * prospective pass whose errors it ignores, so a handler that throws only on
 * its first call neither fails the prerender nor logs. That prerender runs at
 * build and when the route regenerates, in the background, on demand or after
 * hard expiry (`prerenderToResponse` in route-modules/app-route/module.ts). Here the
 * handler runs once more only when its first call throws, as a metadata route
 * does, so a handler that doesn't throw still runs once. A live request runs
 * it once, as before.
 */
export async function runAppRouteHandler(
  options: RunAppRouteHandlerOptions,
): Promise<RunAppRouteHandlerResult> {
  if (
    options.requiresTaskCompletion !== true ||
    (options.isRevalidation !== true &&
      process.env.VINEXT_PRERENDER !== "1" &&
      !_isOnDemandRevalidate())
  ) {
    return runAppRouteHandlerOnce(options);
  }
  const [
    { renderWithPrerenderRetry },
    {
      discardCollectedFetchTags,
      discardFetchDedupeEntries,
      getCurrentFetchRevalidate,
      setCurrentFetchRevalidate,
    },
  ] = await Promise.all([
    import("./app-page-prerender-retry.js"),
    import("vinext/shims/fetch-cache"),
  ]);
  const restoreRenderState = captureRenderAttemptState();
  const fetchRevalidate = getCurrentFetchRevalidate();
  try {
    return await renderWithPrerenderRetry({
      render: async () => readAttemptBodyWithinTask(await runAppRouteHandlerOnce(options)),
      // A call that read the request or made an uncached fetch is kept, even
      // when it throws: calling the handler again could return what it got,
      // kept in module state, without fetching or reading it, as static.
      keepOnDynamicUsage: true,
      resetRenderState() {
        restoreRenderState();
        // The route's tags, cache life and fetch revalidate are the kept call's
        // alone, and it fetches anew rather than reusing the discarded call's
        // fetches.
        _consumeRequestScopedCacheLife();
        discardCollectedFetchTags();
        discardFetchDedupeEntries();
        setCurrentFetchRevalidate(fetchRevalidate);
      },
      routePattern: options.routePattern ?? new URL(options.request.url).pathname,
    });
  } catch (error) {
    // The kept call's body failed: completing its response reports that, as
    // for a single call.
    if (error instanceof AppRouteAttemptBodyError) {
      // Its body was read, so the response sent without completing it fails
      // with the body's error too.
      const { response } = error.result;
      const failing = new Response(
        new ReadableStream({
          start(controller) {
            controller.error(error.bodyError);
          },
        }),
        { headers: response.headers, status: response.status, statusText: response.statusText },
      );
      copyLinkHeaderProvenance(response.headers, failing.headers);
      return { ...error.result, response: failing, bodyRead: { error: error.bodyError } };
    }
    throw error;
  }
}

async function runAppRouteHandlerOnce(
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
      // A discarded prerender attempt's later work can't read the request,
      // as its `headers()` and `cookies()` can't (runWithDetachableRequestContext).
      throwIfStaticGenerationAccessError();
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
  const taskDeadline = options.requiresTaskCompletion ? startAppRouteHandlerTaskDeadline() : null;
  let response: Response;
  let handlerCompletedWithinTask = true;
  try {
    const handlerRun = runWithRootParamsUsage(
      {
        kind: "route-handler",
        routePattern,
      },
      () =>
        options.handlerFn(trackedRequest.request, {
          params: options.params,
        }),
    );
    if (taskDeadline && options.abandonAtTaskDeadline) {
      const pending = Promise.resolve(handlerRun);
      const settled = await Promise.race([
        pending.then((value) => ({ value })),
        taskDeadline.passed.then(() => null),
      ]);
      if (settled === null) {
        // Missed the deadline: nothing is stored, and nobody reads this body.
        pending.then((late) => late.body?.cancel().catch(() => {})).catch(() => {});
        response = new Response(null, { status: 200 });
      } else {
        response = settled.value;
      }
    } else {
      response = await handlerRun;
    }
  } finally {
    // A handler that throws settles the deadline too.
    if (taskDeadline) {
      handlerCompletedWithinTask = taskDeadline.settle();
      options.onHandlerSettled?.(handlerCompletedWithinTask);
    }
  }

  const dynamicUsedInContext = options.consumeDynamicUsage();
  return {
    didAccessDynamicRequest: () => trackedRequest.didAccessDynamicRequest(),
    dynamicUsedInHandler: trackedRequest.didAccessDynamicRequest() || dynamicUsedInContext,
    handlerCompletedWithinTask,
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

/**
 * Writes a Route Handler response to the route cache. Under Cache Components
 * it also records the entry for the prerender server, which hands the build
 * exactly what this write stores (build/prerender.ts).
 */
async function writeAppRouteHandlerEntry(
  options: ExecuteAppRouteHandlerOptions,
  write: {
    buildValue: () => Promise<CachedRouteValue> | CachedRouteValue;
    entry: Pick<CachedRouteValue, "headers" | "status">;
    expireSeconds: number | undefined;
    recordsPrerender: boolean;
    revalidateSeconds: number;
    tags: string[];
  },
): Promise<void> {
  const routeKey = options.isrRouteKey(options.cleanPathname);
  const revalidateSeconds = write.revalidateSeconds;
  const expireSeconds = resolveRouteExpireSeconds(revalidateSeconds, write.expireSeconds);
  if (write.recordsPrerender) {
    options.executionContext?.recordPrerenderRouteHandler?.({
      headers: write.entry.headers,
      status: write.entry.status,
      ...(Number.isFinite(revalidateSeconds) ? { revalidate: revalidateSeconds } : {}),
      ...(expireSeconds === undefined ? {} : { expire: expireSeconds }),
      tags: options.getCollectedFetchTags(),
    });
  }
  const routeWritePromise = (async () => {
    try {
      await options.isrSet(routeKey, await write.buildValue(), {
        cacheControl: isrCacheControl(revalidateSeconds === Infinity ? false : revalidateSeconds, {
          expireSeconds,
        }),
        tags: write.tags,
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

/**
 * The cache value Next.js stores for a Route Handler's redirect() or
 * notFound(): `handleHandlerError` turns them into a 3xx with its Location or
 * a 404, and `exportAppRoute` stores a status below 400, or 404
 * (server/route-modules/app-route/module.ts, export/routes/app-route.ts).
 * Null for the statuses it leaves dynamic.
 */
export function storableAppRouteSpecialErrorValue(
  specialError: NonNullable<ReturnType<typeof resolveAppRouteHandlerSpecialError>>,
): CachedRouteValue | null {
  if (specialError.statusCode >= 400 && specialError.statusCode !== 404) return null;
  return {
    kind: "APP_ROUTE",
    body: new ArrayBuffer(0),
    status: specialError.statusCode,
    headers: specialError.kind === "redirect" ? { location: specialError.location } : {},
  };
}

async function executeAppRouteHandlerImpl(
  options: ExecuteAppRouteHandlerOptions,
): Promise<Response> {
  const previousHeadersPhase = options.setHeadersAccessPhase("route-handler");
  let cleanupDeferredToBody = false;
  const middlewareMergeOptions = {
    appendResponseLink:
      options.handler.runtime === "edge" || options.handler.runtime === "experimental-edge",
  };

  // Whether the handler settled within the task, read when it threw redirect()
  // or notFound().
  let handlerSettledWithinTask = true;
  // Whether the handler read request data before its body threw.
  let dynamicUsedBeforeBodyError = false;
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
            const handlerResult = await runAppRouteHandler({
              ...options,
              dynamicConfig: options.handler.dynamic,
              onHandlerSettled(completedWithinTask) {
                handlerSettledWithinTask = completedWithinTask;
              },
            });
            markPrerenderAnswer(
              isSupportedAppRouteHandlerResponse(handlerResult.response) ? "response" : "error",
            );
            return { kind: "handler" as const, handlerResult };
          } catch (error) {
            markPrerenderAnswer("error");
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
    dynamicUsedBeforeBodyError = dynamicUsedInHandler;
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
    const requiresTaskCompletion = options.requiresTaskCompletion === true;
    // Cache Components stores the response only when the handler and its body
    // finish within the task, and streams one that doesn't untouched.
    let completedWithinTask = !requiresTaskCompletion || handlerResult.handlerCompletedWithinTask;
    if (
      completedWithinTask &&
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
      const completing = readAppRouteHandlerResultBody(
        { ...handlerResult, response },
        requiresTaskCompletion,
      );
      const workUnit = workUnitAsyncStorage.getStore();
      if (workUnit?.type === "prerender") {
        // A body the capture gave up on at its deadline stays unfinished.
        workUnit.trackPrerenderBodyRead?.(
          completing.then((result) => (result.completed ? undefined : new Promise(() => {}))),
        );
      }
      const completed = await completing.catch(async (error: unknown) => {
        // Drain what the body queued before it failed. The body error stays
        // the response error, as the eager drain above does for handlers.
        await _drainPendingRevalidations().catch(() => {});
        throw error;
      });
      response = completed.response;
      cleanupDeferredToBody = !completed.completed;
      if (!completed.completed) completedWithinTask = false;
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

    // Under Cache Components the cacheLife the handler's caches collected
    // bounds the stored entry, as Next.js's collectedRevalidate and
    // collectedExpire do (build/templates/app-route.ts).
    let revalidateSeconds = options.revalidateSeconds;
    let expireSeconds = options.expireSeconds;
    if (requiresTaskCompletion && revalidateSeconds !== null) {
      const cacheLife = _consumeRequestScopedCacheLife();
      if (typeof cacheLife?.revalidate === "number") {
        revalidateSeconds = Math.min(revalidateSeconds, cacheLife.revalidate);
      }
      if (typeof cacheLife?.expire === "number") expireSeconds = cacheLife.expire;
    }

    const requestCacheabilityVeto = getRouteCacheabilityDynamicReason();
    // Next.js keeps a Cache Components handler dynamic when its response has an
    // error status other than 404 (revalidate 0 in export/routes/app-route.ts),
    // so it gets no shared cache policy either.
    const errorStatusStaysDynamic =
      requiresTaskCompletion &&
      options.isRevalidation !== true &&
      response.status >= 400 &&
      response.status !== 404;
    const responseMustStayPrivate = Boolean(
      errorStatusStaysDynamic ||
      options.bypassSharedCache === true ||
      options.handler.dynamic === "force-dynamic" ||
      dynamicUsedInHandler ||
      requestCacheabilityVeto ||
      cleanupDeferredToBody ||
      !completedWithinTask,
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

    // Under Cache Components, Next.js stores every outgoing header of a returned
    // Response, Set-Cookie included (export/routes/app-route.ts), so a cookie
    // the handler put on its own Response doesn't keep it dynamic there.
    const responseCookiesVeto = !requiresTaskCompletion && response.headers.has("set-cookie");
    // Next.js stores ISR metadata separately from the handler's response headers.
    // A browser policy cannot opt a dynamic route into ISR or change its lifetime.
    const frameworkCacheable =
      (options.isRevalidation === true || response.status < 400 || response.status === 404) &&
      revalidateSeconds !== null &&
      revalidateSeconds > 0 &&
      !responseMustStayPrivate &&
      !shouldApplyDraftPolicy &&
      pendingCookies.length === 0 &&
      !responseCookiesVeto &&
      (options.method === "GET" || options.isAutoHead);
    recordRouteCacheability(
      frameworkCacheable
        ? {
            cacheable: true,
            cacheControl: buildAppRouteMissIsrCacheControl(revalidateSeconds!, expireSeconds),
            tags: routeTags,
          }
        : {
            cacheable: false,
            dynamicUsage:
              responseMustStayPrivate || shouldApplyDraftPolicy || revalidateSeconds === 0,
          },
    );

    if (
      shouldApplyAppRouteHandlerRevalidateHeader({
        dynamicUsedInHandler: responseMustStayPrivate,
        handlerSetCachePolicy,
        isAutoHead: options.isAutoHead,
        isDraftMode: shouldApplyDraftPolicy,
        method: options.method,
        revalidateSeconds,
      })
    ) {
      if (revalidateSeconds == null) {
        throw new Error("Expected route handler revalidate seconds");
      }
      applyRouteHandlerRevalidateHeader(response, revalidateSeconds, expireSeconds, routeTags);
    }

    if (
      frameworkCacheable &&
      shouldWriteAppRouteHandlerCache({
        dynamicConfig: options.handler.dynamic,
        dynamicUsedInHandler:
          responseMustStayPrivate || pendingCookies.length > 0 || responseCookiesVeto,
        handlerSetCachePolicy,
        isAutoHead: options.isAutoHead,
        isDraftMode: shouldApplyDraftPolicy,
        isProduction: options.isProduction,
        method: options.method,
        revalidateSeconds,
      })
    ) {
      markRouteHandlerCacheMiss(response);
      const routeClone = response.clone();
      if (revalidateSeconds == null) {
        throw new Error("Expected route handler cache revalidate seconds");
      }
      await writeAppRouteHandlerEntry(options, {
        buildValue: () => buildAppRouteCacheValue(routeClone, browserCacheControl),
        entry: {
          headers: buildAppRouteCacheHeaders(routeClone.headers, browserCacheControl),
          status: routeClone.status,
        },
        expireSeconds,
        recordsPrerender: requiresTaskCompletion,
        revalidateSeconds,
        tags: routeTags,
      });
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

    // Under Cache Components, Next.js stores a redirect() or notFound() thrown
    // within the task as the handler's response, as it does a returned one.
    let specialErrorWrite: Promise<void> | null = null;
    let specialErrorCachePolicy: { revalidateSeconds: number; expireSeconds?: number } | null =
      null;
    let specialErrorTags: string[] = [];
    const specialErrorValue =
      specialError && options.requiresTaskCompletion === true
        ? storableAppRouteSpecialErrorValue(specialError)
        : null;
    if (
      specialErrorValue &&
      handlerSettledWithinTask &&
      !dynamicUsedBeforeSpecialError &&
      options.isProduction &&
      options.bypassSharedCache !== true &&
      options.handler.dynamic !== "force-dynamic" &&
      !getRouteCacheabilityDynamicReason() &&
      !shouldApplyDraftPolicy &&
      pendingCookies.length === 0 &&
      (options.method === "GET" || options.isAutoHead) &&
      options.revalidateSeconds !== null
    ) {
      const cacheLife = _consumeRequestScopedCacheLife();
      const revalidateSeconds =
        typeof cacheLife?.revalidate === "number"
          ? Math.min(options.revalidateSeconds, cacheLife.revalidate)
          : options.revalidateSeconds;
      const expireSeconds =
        typeof cacheLife?.expire === "number" ? cacheLife.expire : options.expireSeconds;
      if (revalidateSeconds > 0) {
        specialErrorTags = options.buildPageCacheTags(
          options.cleanPathname,
          options.getCollectedFetchTags(),
        );
        specialErrorCachePolicy = { revalidateSeconds, expireSeconds };
        recordRouteCacheability({
          cacheable: true,
          cacheControl: buildAppRouteMissIsrCacheControl(revalidateSeconds, expireSeconds),
          tags: specialErrorTags,
        });
        specialErrorWrite = writeAppRouteHandlerEntry(options, {
          buildValue: () => specialErrorValue,
          entry: { headers: specialErrorValue.headers, status: specialErrorValue.status },
          expireSeconds,
          recordsPrerender: true,
          revalidateSeconds,
          tags: specialErrorTags,
        });
      }
    }
    if (specialErrorWrite) await specialErrorWrite;
    options.clearRequestContext();

    if (specialError) {
      const specialResponse =
        specialError.kind === "redirect"
          ? new Response(null, {
              status: specialError.statusCode,
              headers: { Location: specialError.location },
            })
          : new Response(null, { status: specialError.statusCode });
      if (specialErrorCachePolicy) {
        markRouteHandlerCacheMiss(specialResponse);
        applyRouteHandlerRevalidateHeader(
          specialResponse,
          specialErrorCachePolicy.revalidateSeconds,
          specialErrorCachePolicy.expireSeconds,
          specialErrorTags,
        );
      }
      if (specialError.kind === "redirect") {
        return applyDraftModeCachePolicy(
          applyRouteHandlerMiddlewareContext(
            finalizeRouteHandlerResponse(specialResponse, {
              pendingCookies,
              draftCookie,
              isHead: options.isAutoHead,
            }),
            options.middlewareContext,
            middlewareMergeOptions,
          ),
          shouldApplyDraftPolicy,
        );
      }

      return applyDraftModeCachePolicy(
        applyRouteHandlerMiddlewareContext(
          specialResponse,
          options.middlewareContext,
          middlewareMergeOptions,
        ),
        shouldApplyDraftPolicy,
      );
    }

    // Next.js's exportAppRoute rethrows every error but a dynamic-usage one,
    // so a Cache Components handler, or its body, that throws within the task
    // fails the build (export/routes/app-route.ts).
    // A handler that read request data before it threw stays dynamic instead:
    // in Next.js that read interrupts the prerender (a hanging promise, or
    // abortAndThrowOnSynchronousRequestDataAccess), so the route is skipped.
    if (options.requiresTaskCompletion === true && handlerSettledWithinTask) {
      const dynamicUsedBeforeError = options.consumeDynamicUsage() || dynamicUsedBeforeBodyError;
      if (dynamicUsedBeforeError) {
        markKnownDynamicAppRoute(options.routePattern);
        recordRouteCacheability({ cacheable: false, dynamicUsage: true });
      } else {
        options.executionContext?.recordPrerenderRouteHandlerError?.();
      }
    }
    logRequestError("[vinext] Route handler error:", error);
    const reported = Promise.resolve(
      options.reportRequestError(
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
      ),
    );
    // A request API read next to the error must not end a prerender before
    // its 500 exists.
    const workUnit = workUnitAsyncStorage.getStore();
    if (workUnit?.type === "prerender") workUnit.holdPrerenderBailout?.(reported);
    await reported;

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

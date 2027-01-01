import type { NextI18nConfig } from "../config/next-config.js";
import type { HeadersAccessPhase } from "vinext/shims/headers";
import type { CachedRouteValue } from "vinext/shims/cache-handler";
import { isrCacheControl, resolveRouteExpireSeconds, type ISRCacheEntry } from "./isr-cache.js";
import type { RouteHandlerMiddlewareContext } from "./app-route-handler-response.js";
import {
  applyRouteHandlerMiddlewareContext,
  assertSupportedAppRouteHandlerResponse,
  buildAppRouteCacheValue,
  buildRouteHandlerCachedResponse,
  stripAppRouteHandlerRouteMissMarker,
} from "./app-route-handler-response.js";
import { markKnownDynamicAppRoute } from "./app-route-handler-runtime.js";
import { resolveAppRouteHandlerSpecialError } from "./app-route-handler-policy.js";
import { makeThenableParams } from "vinext/shims/thenable-params";
import { _consumeRequestScopedCacheLife } from "vinext/shims/cache-request-state";
import {
  readAppRouteHandlerResultBody,
  runAppRouteHandler,
  storableAppRouteSpecialErrorValue,
  traceAppRouteHandlerExecution,
  type AppRouteDebugLogger,
  type AppRouteDynamicUsageFn,
  type AppRouteHandlerFunction,
  type AppRouteParams,
  type MarkAppRouteDynamicUsageFn,
  type RouteHandlerCacheSetter,
} from "./app-route-handler-execution.js";

type RouteHandlerCacheGetter = (key: string) => Promise<ISRCacheEntry | null>;
type RouteHandlerBackgroundRegenerator = (key: string, renderFn: () => Promise<void>) => void;
type RouteHandlerRevalidationContextRunner = (renderFn: () => Promise<void>) => Promise<void>;

type ReadAppRouteHandlerCacheOptions = {
  basePath?: string;
  buildPageCacheTags: (pathname: string, extraTags: string[]) => string[];
  cleanPathname: string;
  clearRequestContext: () => void;
  consumeDynamicUsage: AppRouteDynamicUsageFn;
  dynamicConfig?: string;
  getCollectedFetchTags: () => string[];
  handlerFn: AppRouteHandlerFunction;
  i18n?: NextI18nConfig | null;
  trailingSlash?: boolean;
  skipTrailingSlashRedirect?: boolean;
  isAutoHead: boolean;
  appendResponseLink?: boolean;
  isrDebug?: AppRouteDebugLogger;
  isrGet: RouteHandlerCacheGetter;
  isrRouteKey: (pathname: string) => string;
  isrSet: RouteHandlerCacheSetter;
  markDynamicUsage: MarkAppRouteDynamicUsageFn;
  middlewareContext: RouteHandlerMiddlewareContext;
  /** `null` for non-dynamic routes. See `AppRouteHandlerFunction` for details. */
  params: AppRouteParams | null;
  requestUrl: string;
  /** Cache Components: store only a run that finishes within the task. */
  requiresTaskCompletion?: boolean;
  revalidateSearchParams: URLSearchParams;
  expireSeconds?: number;
  revalidateSeconds: number;
  routePattern: string;
  runInRevalidationContext: RouteHandlerRevalidationContextRunner;
  scheduleBackgroundRegeneration: RouteHandlerBackgroundRegenerator;
  setHeadersAccessPhase: (phase: HeadersAccessPhase) => HeadersAccessPhase;
  setNavigationContext: (
    context: {
      pathname: string;
      searchParams: URLSearchParams;
      params: AppRouteParams;
    } | null,
  ) => void;
};

// Navigation context expects a plain object (used for `useParams()` etc),
// not `null`. For non-dynamic routes there are no params to expose, so we
// pass an empty object — only the user-visible handler context surfaces
// `null` for non-dynamic routes.
const EMPTY_PARAMS: AppRouteParams = Object.freeze({}) as AppRouteParams;

function getCachedAppRouteValue(entry: ISRCacheEntry | null) {
  return entry?.value.value && entry.value.value.kind === "APP_ROUTE" ? entry.value.value : null;
}

export async function readAppRouteHandlerCacheResponse(
  options: ReadAppRouteHandlerCacheOptions,
): Promise<Response | null> {
  const routeKey = options.isrRouteKey(options.cleanPathname);

  try {
    const cached = await options.isrGet(routeKey);
    const cachedValue = getCachedAppRouteValue(cached);

    if (cached?.isExpired) {
      options.isrDebug?.("MISS (expired route)", options.cleanPathname);
      return null;
    }

    if (cachedValue && !cached?.isStale) {
      options.isrDebug?.("HIT (route)", options.cleanPathname);
      options.clearRequestContext();
      return applyRouteHandlerMiddlewareContext(
        buildRouteHandlerCachedResponse(cachedValue, {
          cacheState: "HIT",
          cacheControl: cached?.value.cacheControl,
          expireSeconds: options.expireSeconds,
          isHead: options.isAutoHead,
          revalidateSeconds: options.revalidateSeconds,
        }),
        options.middlewareContext,
        { appendResponseLink: options.appendResponseLink },
      );
    }

    if (cached?.isStale && cachedValue) {
      const staleValue = cachedValue;
      const revalidateSearchParams = new URLSearchParams(options.revalidateSearchParams);

      options.scheduleBackgroundRegeneration(routeKey, () =>
        options.runInRevalidationContext(async () => {
          options.setNavigationContext({
            pathname: options.cleanPathname,
            searchParams: revalidateSearchParams,
            params: options.params ?? EMPTY_PARAMS,
          });

          let tracedResult:
            | { handlerResult: Awaited<ReturnType<typeof runAppRouteHandler>> }
            | { specialError: unknown };
          let handlerSettledWithinTask = true;
          try {
            tracedResult = await traceAppRouteHandlerExecution(options.routePattern, async () => {
              try {
                return {
                  handlerResult: await runAppRouteHandler({
                    basePath: options.basePath,
                    consumeDynamicUsage: options.consumeDynamicUsage,
                    dynamicConfig: options.dynamicConfig,
                    handlerFn: options.handlerFn,
                    i18n: options.i18n,
                    trailingSlash: options.trailingSlash,
                    skipTrailingSlashRedirect: options.skipTrailingSlashRedirect,
                    markDynamicUsage: options.markDynamicUsage,
                    params: options.params === null ? null : makeThenableParams(options.params),
                    request: new Request(options.requestUrl, { method: "GET" }),
                    requiresTaskCompletion: options.requiresTaskCompletion,
                    // No client waits on a regeneration, so, like Next.js's
                    // aborting final pass, it stops at the deadline instead of
                    // holding its background slot for a handler that never settles.
                    abandonAtTaskDeadline: options.requiresTaskCompletion,
                    isRevalidation: true,
                    onHandlerSettled(completedWithinTask) {
                      handlerSettledWithinTask = completedWithinTask;
                    },
                    routePattern: options.routePattern,
                    setHeadersAccessPhase: options.setHeadersAccessPhase,
                  }),
                };
              } catch (error) {
                if (resolveAppRouteHandlerSpecialError(error)) {
                  return { specialError: error };
                }
                throw error;
              }
            });
          } finally {
            options.setNavigationContext(null);
          }
          let routeCacheValue: CachedRouteValue;
          if ("specialError" in tracedResult) {
            // Under Cache Components, a redirect() or notFound() thrown within
            // the task is stored, as the live run stores it.
            const specialError = resolveAppRouteHandlerSpecialError(tracedResult.specialError);
            const specialValue =
              specialError && options.requiresTaskCompletion
                ? storableAppRouteSpecialErrorValue(specialError)
                : null;
            // Request data read before it makes the route dynamic, as a
            // returned response's does below.
            if (options.consumeDynamicUsage()) {
              markKnownDynamicAppRoute(options.routePattern);
              options.isrDebug?.("route regen skipped (dynamic usage)", options.cleanPathname);
              return;
            }
            if (!specialValue || !handlerSettledWithinTask) return;
            routeCacheValue = specialValue;
          } else {
            const { handlerResult } = tracedResult;
            const {
              dynamicUsedInHandler,
              handlerCompletedWithinTask,
              response,
              didAccessDynamicRequest,
            } = handlerResult;
            assertSupportedAppRouteHandlerResponse(response);

            // Cache Components keeps only a handler and body that finish within
            // the task, as the live run's write does.
            if (options.requiresTaskCompletion && !handlerCompletedWithinTask) {
              void response.body?.cancel().catch(() => {});
              options.isrDebug?.("route regen skipped (incomplete task)", options.cleanPathname);
              return;
            }
            // A prerender attempt's read within the task is reused, so the body
            // gets a single task to finish.
            const completed = await readAppRouteHandlerResultBody(
              handlerResult,
              options.requiresTaskCompletion === true,
            );
            const lateDynamicUsage = options.consumeDynamicUsage();
            const becameDynamic =
              dynamicUsedInHandler || lateDynamicUsage || didAccessDynamicRequest();
            // Under Cache Components a cookie on the returned Response is stored
            // with it, as the live run's write stores it.
            const responseCookiesVeto =
              !options.requiresTaskCompletion && response.headers.has("set-cookie");
            if (!completed.completed || becameDynamic || responseCookiesVeto) {
              void completed.response.body?.cancel().catch(() => {});
              if (becameDynamic) markKnownDynamicAppRoute(options.routePattern);
              options.isrDebug?.("route regen skipped (dynamic usage)", options.cleanPathname);
              return;
            }
            // The body's producer may have set headers while completing.
            routeCacheValue = await buildAppRouteCacheValue(
              stripAppRouteHandlerRouteMissMarker(completed.response),
              response.headers.get("Cache-Control") ?? undefined,
            );
          }
          let revalidateSeconds = options.revalidateSeconds;
          let expireSeconds = options.expireSeconds;
          if (options.requiresTaskCompletion) {
            const cacheLife = _consumeRequestScopedCacheLife();
            if (typeof cacheLife?.revalidate === "number") {
              revalidateSeconds = Math.min(revalidateSeconds, cacheLife.revalidate);
            }
            if (typeof cacheLife?.expire === "number") expireSeconds = cacheLife.expire;
            if (revalidateSeconds <= 0) {
              options.isrDebug?.("route regen skipped (dynamic usage)", options.cleanPathname);
              return;
            }
          }

          const routeTags = options.buildPageCacheTags(
            options.cleanPathname,
            options.getCollectedFetchTags(),
          );
          await options.isrSet(routeKey, routeCacheValue, {
            cacheControl: isrCacheControl(
              revalidateSeconds === Infinity ? false : revalidateSeconds,
              {
                expireSeconds: resolveRouteExpireSeconds(revalidateSeconds, expireSeconds),
              },
            ),
            tags: routeTags,
          });
          options.isrDebug?.("route regen complete", routeKey);
        }),
      );

      options.isrDebug?.("STALE (route)", options.cleanPathname);
      options.clearRequestContext();
      return applyRouteHandlerMiddlewareContext(
        buildRouteHandlerCachedResponse(staleValue, {
          cacheState: "STALE",
          cacheControl: cached.value.cacheControl,
          expireSeconds: options.expireSeconds,
          isHead: options.isAutoHead,
          revalidateSeconds: options.revalidateSeconds,
        }),
        options.middlewareContext,
        { appendResponseLink: options.appendResponseLink },
      );
    }
  } catch (routeCacheError) {
    console.error("[vinext] ISR route cache read error:", routeCacheError);
  }

  return null;
}

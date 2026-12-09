/**
 * Build-time prerendering of App Route Handlers.
 *
 * `next build` runs every GET Route Handler through its static generation
 * (export/routes/app-route.ts) and stores the body of the ones that come out
 * static, which `next start` then serves from its cache. The build harness
 * (build/prerender.ts) requests each route handler URL from the prerender
 * server, and dispatch hands the request to `prerenderAppRouteHandler`, which
 * answers with the body to store or with a dynamic marker.
 *
 * Ported from Next.js 16.4.6:
 * - packages/next/src/export/routes/app-route.ts
 * - packages/next/src/server/route-modules/app-route/module.ts (prerenderToResponse)
 * - packages/next/src/server/route-modules/app-route/helpers/is-static-gen-enabled.ts
 */
import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";
import {
  _consumeRequestScopedCacheLife,
  _setResumeDataCacheCollector,
  _setResumeDataCacheSeed,
} from "vinext/shims/cache-request-state";
import { createResumeDataCache } from "vinext/shims/resume-data-cache";
import { NEVER_CACHE_CONTROL } from "./cache-control.js";
import { VINEXT_PRERENDER_ROUTE_CACHE_CONTROL_HEADER } from "./headers.js";
import {
  applyPrerenderCacheLifeHeader,
  applyPrerenderCacheTagsHeader,
} from "./prerender-cache-life-header.js";
import { markPrerenderRenderError } from "./prerender-render-error.js";
import {
  printDebugThrownValueForProspectiveRender,
  shouldPrintProspectiveRenderErrors,
} from "./prospective-render-errors.js";
import { isEdgeRuntime } from "./app-segment-config.js";
import {
  hasNonStaticAppRouteHandlerMethods,
  resolveAppRouteHandlerSpecialError,
  type AppRouteHandlerModule,
} from "./app-route-handler-policy.js";

/**
 * Whether a Route Handler opted into static generation without Cache
 * Components. Next.js only prerenders such a handler when it sets one of these
 * top-level configs itself.
 *
 * Ported from Next.js 16.4.6:
 * packages/next/src/server/route-modules/app-route/helpers/is-static-gen-enabled.ts
 */
export function isAppRouteHandlerStaticGenEnabled(
  handler: Pick<AppRouteHandlerModule, "dynamic" | "generateStaticParams" | "revalidate">,
): boolean {
  return (
    handler.dynamic === "force-static" ||
    handler.dynamic === "error" ||
    handler.revalidate === false ||
    (typeof handler.revalidate === "number" && handler.revalidate > 0) ||
    typeof handler.generateStaticParams === "function"
  );
}

/**
 * Whether the build prerenders a Route Handler at all, before running it.
 *
 * - An edge handler never prerenders ("Using edge runtime on a page currently
 *   disables static generation", build/index.ts).
 * - `dynamic = "force-dynamic"` and `revalidate = 0` make the build give it
 *   revalidate 0 (build/utils.ts isPageStatic), so it isn't exported.
 * - A mutating method makes `executePrerender` throw a DynamicServerError
 *   (app-route/module.ts).
 * - Without Cache Components, only a handler `isStaticGenEnabled` accepts runs
 *   (export/routes/app-route.ts). With them every GET handler runs, and what
 *   it does decides.
 */
export function shouldPrerenderAppRouteHandler(
  handler: AppRouteHandlerModule,
  cacheComponents: boolean,
): boolean {
  if (isEdgeRuntime(typeof handler.runtime === "string" ? handler.runtime : undefined)) {
    return false;
  }
  if (handler.dynamic === "force-dynamic" || handler.revalidate === 0) return false;
  if (hasNonStaticAppRouteHandlerMethods(handler)) return false;
  return cacheComponents || isAppRouteHandlerStaticGenEnabled(handler);
}

/** The prerender server's answer for a Route Handler the build doesn't store. */
export function createDynamicRouteHandlerPrerenderResponse(): Response {
  const headers = new Headers({ "Cache-Control": NEVER_CACHE_CONTROL });
  // build/prerender.ts reads a zero revalidate as "dynamic", as it does for
  // a metadata route.
  applyPrerenderCacheLifeHeader(headers, { revalidate: 0 });
  return new Response(null, { headers });
}

/** Thrown when the final pass doesn't finish within its task window. */
class RouteHandlerPrerenderInterruptedError extends Error {
  constructor(route: string) {
    super(
      `Route ${route} couldn't be rendered statically because it used IO that was not cached. ` +
        "See more info here: https://nextjs.org/docs/messages/cache-components",
    );
    this.name = "RouteHandlerPrerenderInterruptedError";
  }
}

export function isRouteHandlerPrerenderInterruptedError(error: unknown): boolean {
  return error instanceof RouteHandlerPrerenderInterruptedError;
}

type ScheduleImmediate = (callback: () => void) => void;

// Next.js's `scheduleImmediate` (lib/scheduler.ts) is setImmediate on Node.
// A runtime without one queues a macrotask instead.
const defaultScheduleImmediate: ScheduleImmediate =
  typeof setImmediate === "function"
    ? (callback) => {
        setImmediate(callback);
      }
    : (callback) => {
        setTimeout(callback, 0);
      };

type CacheComponentsRouteHandlerPrerenderOptions = {
  route: string;
  /** Runs the handler once; called inside each pass's work unit. */
  run: () => unknown;
  /** Reads and resets whether the handler used request data. */
  consumeDynamicUsage: () => boolean;
  /** How long the prospective pass may take before the route counts as dynamic. */
  prospectiveTimeoutMs: number;
  scheduleImmediate?: ScheduleImmediate;
};

export type CacheComponentsRouteHandlerPrerenderResult =
  | { kind: "static"; response: Response }
  | { kind: "dynamic"; reason: string };

/**
 * Prerender a GET Route Handler under Cache Components, as Next.js 16.4.6's
 * `prerenderToResponse` does.
 *
 * A prospective pass runs the handler first so its caches fill. Next.js waits
 * for its cache signal; vinext has none outside a fallback shell, so it waits
 * for the handler to settle, which also covers the fills it awaited. A pass
 * that used request data, or bailed out at a private cache, makes the route
 * dynamic without a second run.
 *
 * The final pass then runs the handler in a new task, reading what the
 * prospective pass collected from its resume data cache. The handler has
 * until the next immediate to return a Response, and its body one more
 * immediate to be read. Anything that needs a new task (uncached IO, a timer,
 * `setImmediate`) misses that window, so the route is dynamic: the 16.4.6
 * test "should not prerender GET route handlers that complete in a new Task".
 *
 * The final pass's own rejection, other than a missed window, is rethrown, so
 * a handler that throws fails the build as `next build` does.
 */
export async function prerenderCacheComponentsAppRouteHandler(
  options: CacheComponentsRouteHandlerPrerenderOptions,
): Promise<CacheComponentsRouteHandlerPrerenderResult> {
  const scheduleImmediate = options.scheduleImmediate ?? defaultScheduleImmediate;
  const resumeDataCache = createResumeDataCache();

  // ── Prospective pass ─────────────────────────────────────────────────────
  const prospectiveController = new AbortController();
  // Held in an object: the passes set it from callbacks, which TypeScript's
  // narrowing of a `let` doesn't see.
  const prospectiveBailout: { expression: string | null } = { expression: null };
  let timedOut = false;
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const timeout = setTimeout(() => {
    timedOut = true;
    settle();
  }, options.prospectiveTimeoutMs);
  const printProspectiveError = (error: unknown): void => {
    if (prospectiveController.signal.aborted || !shouldPrintProspectiveRenderErrors()) return;
    printDebugThrownValueForProspectiveRender(error, options.route);
  };
  options.consumeDynamicUsage();
  _setResumeDataCacheCollector(resumeDataCache);
  try {
    const result = workUnitAsyncStorage.run(
      {
        type: "prerender",
        renderSignal: prospectiveController.signal,
        route: options.route,
        // A private cache can't run at build time, so its pass ends here.
        signalPrerenderBailout(expression) {
          prospectiveBailout.expression ??= expression;
          settle();
        },
      },
      options.run,
    );
    // Like Next.js, the prospective pass's own error is ignored: the final
    // pass runs the handler again and reports it. Build debugging prints it
    // unless the pass was aborted (app-route/module.ts:611-646 in 16.4.6).
    void Promise.resolve(result).then(
      (response) => {
        if (response instanceof Response) void response.body?.cancel().catch(() => {});
        settle();
      },
      (error: unknown) => {
        printProspectiveError(error);
        settle();
      },
    );
  } catch (error) {
    printProspectiveError(error);
    settle();
  }
  try {
    await settled;
  } finally {
    clearTimeout(timeout);
    _setResumeDataCacheCollector(null);
    prospectiveController.abort();
  }
  const prospectiveUsedRequestData = options.consumeDynamicUsage();
  if (prospectiveBailout.expression !== null) {
    return { kind: "dynamic", reason: `used ${prospectiveBailout.expression}` };
  }
  if (prospectiveUsedRequestData) return { kind: "dynamic", reason: "used request data" };
  if (timedOut) return { kind: "dynamic", reason: "did not finish" };

  // ── Final pass ───────────────────────────────────────────────────────────
  const finalController = new AbortController();
  const finalBailout: { expression: string | null } = { expression: null };
  _setResumeDataCacheSeed(resumeDataCache);
  let response: unknown;
  try {
    response = await new Promise<unknown>((resolve, reject) => {
      let responseHandled = false;
      // The pass catches its own errors, so its promise never rejects.
      const runFinalPass = async (): Promise<void> => {
        try {
          const result = await workUnitAsyncStorage.run(
            {
              type: "prerender",
              renderSignal: finalController.signal,
              route: options.route,
              signalPrerenderBailout(expression) {
                finalBailout.expression ??= expression;
              },
            },
            options.run,
          );
          if (responseHandled) return;
          if (!(result instanceof Response)) {
            // Dispatch reports the invalid return value.
            resolve(result);
            return;
          }
          responseHandled = true;
          let bodyHandled = false;
          result.arrayBuffer().then((body) => {
            if (bodyHandled) return;
            bodyHandled = true;
            resolve(
              new Response(body, {
                headers: result.headers,
                status: result.status,
                statusText: result.statusText,
              }),
            );
          }, reject);
          scheduleImmediate(() => {
            if (bodyHandled) return;
            bodyHandled = true;
            finalController.abort();
            reject(new RouteHandlerPrerenderInterruptedError(options.route));
          });
        } catch (error) {
          reject(error);
        }
      };
      scheduleImmediate(() => {
        void runFinalPass();
      });
      scheduleImmediate(() => {
        if (responseHandled) return;
        responseHandled = true;
        finalController.abort();
        reject(new RouteHandlerPrerenderInterruptedError(options.route));
      });
    });
  } catch (error) {
    if (isRouteHandlerPrerenderInterruptedError(error)) {
      return { kind: "dynamic", reason: "used IO that was not cached" };
    }
    throw error;
  } finally {
    _setResumeDataCacheSeed(null);
    finalController.abort();
  }
  if (finalBailout.expression !== null) {
    return { kind: "dynamic", reason: `used ${finalBailout.expression}` };
  }
  // vinext's request APIs resolve instead of hanging, so the handler can
  // finish in time after reading request data. Next.js's would have missed
  // the window.
  if (options.consumeDynamicUsage()) return { kind: "dynamic", reason: "used request data" };
  return { kind: "static", response: response as Response };
}

type PrerenderAppRouteHandlerOptions = {
  cacheComponents: boolean;
  handler: AppRouteHandlerModule;
  /** The GET function, or undefined when the module has none. */
  hasHandlerFn: boolean;
  routePattern: string;
  /**
   * Runs the handler once, returning its Response. Its result says whether
   * the handler read request data while it ran.
   */
  run: () => Promise<{ dynamicUsedInHandler: boolean; response: Response }>;
  consumeDynamicUsage: () => boolean;
  getCollectedFetchTags: () => string[];
  /** Reports a handler error, which fails the build. */
  reportError: (error: unknown) => void | Promise<void>;
  prospectiveTimeoutMs?: number;
  scheduleImmediate?: ScheduleImmediate;
};

function readStaticPageGenerationTimeoutMs(): number {
  const seconds = Number(process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000;
}

function specialErrorResponse(error: unknown): Response | null {
  const specialError = resolveAppRouteHandlerSpecialError(error);
  if (!specialError) return null;
  // As module.ts handleHandlerError answers it during static generation.
  return specialError.kind === "redirect"
    ? new Response(null, {
        status: specialError.statusCode,
        headers: { Location: specialError.location },
      })
    : new Response(null, { status: specialError.statusCode });
}

/**
 * Answer the build harness's request for a Route Handler: its completed
 * response, carrying the cache life and tags it collected, or the dynamic
 * marker. A handler error answers 500 with the render-error marker, which
 * fails the build, as an error escaping `exportAppRoute` fails `next build`.
 */
export async function prerenderAppRouteHandler(
  options: PrerenderAppRouteHandlerOptions,
): Promise<Response> {
  const { handler } = options;
  if (!shouldPrerenderAppRouteHandler(handler, options.cacheComponents)) {
    return createDynamicRouteHandlerPrerenderResponse();
  }
  // Without GET, static generation answers 405, a status it doesn't store.
  if (!options.hasHandlerFn) return createDynamicRouteHandlerPrerenderResponse();

  let response: Response;
  try {
    if (options.cacheComponents) {
      // `run` consumes the usage it saw while the handler ran and reports it
      // in its result; later reads (a body producer) are still pending.
      let usedInRun = false;
      const result = await prerenderCacheComponentsAppRouteHandler({
        route: options.routePattern,
        run: async () => {
          const ran = await options.run();
          if (ran.dynamicUsedInHandler) usedInRun = true;
          return ran.response;
        },
        consumeDynamicUsage() {
          const used = options.consumeDynamicUsage() || usedInRun;
          usedInRun = false;
          return used;
        },
        prospectiveTimeoutMs: options.prospectiveTimeoutMs ?? readStaticPageGenerationTimeoutMs(),
        scheduleImmediate: options.scheduleImmediate,
      });
      if (result.kind === "dynamic") return createDynamicRouteHandlerPrerenderResponse();
      response = result.response;
    } else {
      // Next.js's `prerender-legacy` store: one run, and request data the
      // handler reads makes it dynamic.
      const result = await options.run();
      const body = await result.response.arrayBuffer();
      if (result.dynamicUsedInHandler || options.consumeDynamicUsage()) {
        return createDynamicRouteHandlerPrerenderResponse();
      }
      response = new Response(body, {
        headers: result.response.headers,
        status: result.response.status,
        statusText: result.response.statusText,
      });
    }
  } catch (error) {
    // A handler that read request data before it threw would have stopped
    // at that read in Next.js, with a dynamic usage error.
    if (options.consumeDynamicUsage()) return createDynamicRouteHandlerPrerenderResponse();
    const special = specialErrorResponse(error);
    if (!special) {
      await options.reportError(error);
      return markPrerenderRenderError(new Response(null, { status: 500 }));
    }
    response = special;
  }

  // export/routes/app-route.ts stores a status below 400, or a 404.
  if (!(response.status < 400 || response.status === 404)) {
    return createDynamicRouteHandlerPrerenderResponse();
  }

  // The handler's `revalidate` is the store's starting value, lowered by the
  // cache lives it read (module.ts defaultRevalidate).
  const configuredRevalidate =
    typeof handler.revalidate === "number" ? handler.revalidate : Infinity;
  const cacheLife = _consumeRequestScopedCacheLife();
  const revalidate = Math.min(cacheLife?.revalidate ?? Infinity, configuredRevalidate);
  if (revalidate <= 0) return createDynamicRouteHandlerPrerenderResponse();

  const headers = new Headers(response.headers);
  // The handler's own Cache-Control is stored with the body. The response
  // pipeline may still set a framework policy on this response, so the build
  // reads the handler's value from this side channel.
  headers.set(
    VINEXT_PRERENDER_ROUTE_CACHE_CONTROL_HEADER,
    response.headers.get("cache-control") ?? "",
  );
  applyPrerenderCacheLifeHeader(headers, {
    ...(revalidate === Infinity ? {} : { revalidate }),
    ...(typeof cacheLife?.expire === "number" ? { expire: cacheLife.expire } : {}),
    ...(typeof cacheLife?.stale === "number" ? { stale: cacheLife.stale } : {}),
  });
  applyPrerenderCacheTagsHeader(headers, options.getCollectedFetchTags());
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

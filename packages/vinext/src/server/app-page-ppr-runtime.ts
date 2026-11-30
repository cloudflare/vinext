import {
  beginPprFallbackShellFinalRender,
  createPprFallbackShellState,
  getPprFallbackShellState,
  preparePprFallbackShellFinalRender,
  runWithPprFallbackShellState,
} from "vinext/shims/ppr-fallback-shell";
import { _isOnDemandRevalidate, _setResumeDataCacheSeed } from "vinext/shims/cache-request-state";
import { markDynamicUsage } from "vinext/shims/internal/headers-state";
import { createResumeDataCache, parseResumeDataCache } from "vinext/shims/resume-data-cache";
import {
  hasSearchParams,
  runAppPageStaticGenerationWork,
  shouldReadAppPageCache,
  type AppPageDispatchRoute,
  type AppPagePprRuntime,
  type DispatchAppPageOptions,
} from "./app-page-dispatch.js";
import { normalizePregeneratedPathname } from "./pregenerated-concrete-paths.js";
import type { AppPageRouteParamNames } from "./app-page-request.js";
import { encodePrerenderRouteParams } from "./prerender-route-params.js";
import type { AppPagePprFallbackCacheShell } from "./app-ppr-fallback-shell.js";
import type { AppPagePprShellResume } from "./app-page-stream.js";
import type { ISRCacheEntry } from "./isr-cache.js";

type PprFallbackShellEligibility =
  | {
      kind: "probe-fallback-shells";
      fallbackShells: NonNullable<
        DispatchAppPageOptions<AppPageDispatchRoute>["pprFallbackCacheShells"]
      >;
    }
  | {
      kind:
        | "skip-known-pregenerated-route"
        | "skip-no-fallback-shells"
        | "skip-rsc-request"
        | "skip-non-get"
        | "skip-search-params"
        | "skip-cache-disabled"
        | "skip-on-demand-revalidate";
    };

function classifyPprFallbackShellEligibility<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  currentRevalidateSeconds: number | null,
  isDraftMode: boolean,
  isForceStatic: boolean,
  isForceDynamic: boolean,
): PprFallbackShellEligibility {
  if (options.renderedConcreteUrlPaths?.has(options.cleanPathname) === true) {
    return { kind: "skip-known-pregenerated-route" };
  }

  const fallbackShells = options.pprFallbackCacheShells;
  if (!fallbackShells || fallbackShells.length === 0) {
    return { kind: "skip-no-fallback-shells" };
  }
  if (options.isRscRequest) return { kind: "skip-rsc-request" };
  // Like Next.js, an on-demand revalidation renders the page blocking and
  // stores it instead of resuming a shell with the values it was built with.
  if (_isOnDemandRevalidate()) return { kind: "skip-on-demand-revalidate" };
  if (options.request.method !== "GET") return { kind: "skip-non-get" };
  if (!isForceStatic && hasSearchParams(options.searchParams)) {
    return { kind: "skip-search-params" };
  }
  if (
    !shouldReadAppPageCache({
      isDraftMode,
      isForceDynamic,
      isProgressiveActionRender: options.isProgressiveActionRender === true,
      isProduction: options.isProduction,
      isRscRequest: false,
      revalidateSeconds: currentRevalidateSeconds,
      scriptNonce: options.scriptNonce,
    })
  ) {
    return { kind: "skip-cache-disabled" };
  }

  return { kind: "probe-fallback-shells", fallbackShells };
}

/** What generateStaticParams produces for a request, asked apart from its render. */
async function resolveGeneratedStaticParams<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
) {
  const { resolveAppPageGeneratedStaticParams } = await import("./app-page-request.js");
  return runAppPageStaticGenerationWork(options, () =>
    resolveAppPageGeneratedStaticParams({
      generateStaticParams: options.generateStaticParams,
      // As the routing check passes them, so both see the same generated params.
      initialFetchCache: options.fetchCache ?? null,
      params: options.staticParamsValidationParams ?? options.params,
      rootParamNames: options.route.rootParamNames ?? [],
      routeParamNames: routeParamNamesOf(options.route),
    }),
  );
}

/**
 * The shell a request resumes: the most specific one derived from params
 * generateStaticParams produced, or the route's own shell, which keeps no
 * params. Like Next.js, a path generateStaticParams produced renders blocking
 * and is stored instead. Next.js reads both from its prerender manifest;
 * vinext asks generateStaticParams on a cache miss, as `dynamicParams = false`
 * does, so a deploy without prerendering decides the same way.
 */
async function resolveEligibleFallbackShell<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  fallbackShells: readonly AppPagePprFallbackCacheShell[],
  generated: Awaited<ReturnType<typeof resolveGeneratedStaticParams>>,
): Promise<AppPagePprFallbackCacheShell | null> {
  const { hasGeneratedStaticParamSetsFor } = await import("./app-page-request.js");
  const params = options.staticParamsValidationParams ?? options.params;
  if (generated?.isGenerated) return null;
  for (const fallbackShell of fallbackShells) {
    const fallbackParamNames = new Set(fallbackShell.fallbackParamNames);
    const keptParamNames = options.route.params.filter((name) => !fallbackParamNames.has(name));
    if (
      keptParamNames.length === 0 ||
      (generated !== null &&
        hasGeneratedStaticParamSetsFor(params, generated.staticParamSets, keptParamNames))
    ) {
      return fallbackShell;
    }
  }
  return null;
}

/**
 * Produce, in the background, the shells of a generated path that aren't
 * stored. The build prerenders these with the path, so a deploy that warms its
 * cache instead fills them when it renders the path.
 */
async function produceMissingFallbackShells<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  fallbackShells: readonly AppPagePprFallbackCacheShell[],
  currentRevalidateSeconds: number | null,
): Promise<void> {
  // The build prerenders every shell itself.
  if (process.env.VINEXT_PRERENDER === "1") return;
  const { produceAppPprFallbackShell } = await import("./app-ppr-fallback-shell-production.js");
  const { coalesceFallbackShellProduction } = await import("./isr-cache.js");
  for (const fallbackShell of fallbackShells) {
    const fallbackPathname = normalizePregeneratedPathname(fallbackShell.pathname);
    const key = options.isrFallbackShellHtmlKey(fallbackPathname);
    (options.scheduleFallbackShellRegeneration ?? options.scheduleBackgroundRegeneration)(
      key,
      async () => {
        const cached = await (options.isrGetFallbackShell ?? options.isrGet)(key);
        // A stale shell regenerates here too: a request that serves it while
        // this runs finds the key pending, so its own regeneration is dropped.
        if (cached !== null && cached.isExpired !== true && !cached.isStale) return;
        options.isrDebug?.(
          cached ? "RENDER (stale fallback shell)" : "RENDER (missing fallback shell)",
          fallbackPathname,
        );
        await coalesceFallbackShellProduction(key, () =>
          produceAppPprFallbackShell(options, fallbackShell, key, currentRevalidateSeconds),
        );
      },
      { routerKind: "App Router", routePath: options.route.pattern, routeType: "render" },
    );
  }
}

function routeParamNamesOf(route: AppPageDispatchRoute): AppPageRouteParamNames {
  return {
    optionalCatchAllParamNames: route.pattern
      .split("/")
      .filter((part) => part.startsWith(":") && part.endsWith("*"))
      .map((part) => part.slice(1, -1)),
    paramNames: route.params,
  };
}

async function serveFallbackShell<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  fallbackShell: AppPagePprFallbackCacheShell,
  currentRevalidateSeconds: number | null,
  isForceStatic: boolean,
): Promise<Response | AppPagePprShellResume | null> {
  const { serveAppPageFallbackShellCacheEntry } = await import("./app-page-cache.js");
  const {
    parseAppPprShellState,
    replaceAppPprShellFallbackParamKeys,
    rewriteAppPprFallbackShellHtmlNavigation,
    stripAppPprDynamicFallbackShellMarker,
  } = await import("./app-ppr-fallback-shell.js");
  const { produceAppPprFallbackShell } = await import("./app-ppr-fallback-shell-production.js");
  const { coalesceFallbackShellProduction } = await import("./isr-cache.js");
  // The build keys a shell by its decoded pathname, like a concrete page.
  const fallbackPathname = normalizePregeneratedPathname(fallbackShell.pathname);
  const key = options.isrFallbackShellHtmlKey(fallbackPathname);
  const produce = () =>
    produceAppPprFallbackShell(options, fallbackShell, key, currentRevalidateSeconds);
  // The encoded params the shell rendered with, as its segment keys hold them.
  const shellParams =
    encodePrerenderRouteParams(
      options.route.pattern,
      fallbackShell.params,
      fallbackShell.fallbackParamNames,
    )?.params ?? {};
  const rewriteHtml = (html: string) =>
    rewriteAppPprFallbackShellHtmlNavigation({
      html,
      isForceStatic,
      params: options.params,
      // The browser's pathname, as a rendered document's navigation holds it.
      pathname: options.displayPathname ?? options.cleanPathname,
      searchParams: options.searchParams,
    });

  let cached: ISRCacheEntry | null;
  try {
    cached = await (options.isrGetFallbackShell ?? options.isrGet)(key);
  } catch (isrReadError) {
    options.isrDebug?.("MISS (fallback shell read error)", fallbackPathname);
    console.error("[vinext] ISR fallback shell cache read error:", isrReadError);
    return null;
  }
  // Like Next.js, a request without a servable shell renders it first, blocking.
  if (cached === null || cached.isExpired === true) {
    options.isrDebug?.(
      cached ? "RENDER (expired fallback shell)" : "RENDER (fallback shell)",
      fallbackPathname,
    );
    try {
      cached = await coalesceFallbackShellProduction(key, produce);
    } catch (renderError) {
      // Like a failed read, a shell that can't be produced leaves the request
      // to the normal render.
      options.isrDebug?.("MISS (fallback shell render error)", fallbackPathname);
      console.error("[vinext] ISR fallback shell render error:", renderError);
      return null;
    }
    if (cached === null) return null;
  }

  return serveAppPageFallbackShellCacheEntry({
    cached,
    clearRequestContext: options.clearRequestContext,
    expireSeconds: options.expireSeconds,
    fallbackPathname,
    isEdgeRuntime: options.isEdgeRuntime,
    isrDebug: options.isrDebug,
    middlewareHeaders: options.middlewareContext.headers,
    middlewareStatus: options.middlewareContext.status,
    revalidateSeconds: currentRevalidateSeconds ?? 0,
    resumeDynamicShell(value, hasPrelude) {
      // Like Next.js, a route served from a shell resumes on every request
      // instead of storing the concrete page, while an empty shell's route
      // renders blocking and is stored.
      if (hasPrelude) markDynamicUsage();
      const state = hasPrelude ? parseAppPprShellState(value.postponed) : null;
      // The request's render reads the values the shell was built with, so
      // its holes fit the shell. A shell whose render read no cached data
      // still resumes, with none.
      const resumeDataCache =
        parseResumeDataCache(state?.resumeDataCache ?? undefined) ??
        (hasPrelude ? createResumeDataCache() : null);
      _setResumeDataCacheSeed(resumeDataCache);
      // Like Next.js, a prelude is sent as it was stored, and only its holes
      // render. A whole document is rendered again around them instead.
      const linkHeader = value.headers?.link;
      return {
        isResumed: resumeDataCache !== null,
        resume: state?.prelude
          ? {
              prelude: rewriteHtml(stripAppPprDynamicFallbackShellMarker(value.html)),
              postponed: replaceAppPprShellFallbackParamKeys(
                state.postponed,
                fallbackShell.fallbackParamNames.map((name) => ({
                  name,
                  shellValue: shellParams[name],
                  requestValue: options.params[name],
                })),
              ),
              linkHeader: typeof linkHeader === "string" ? linkHeader : undefined,
            }
          : null,
      };
    },
    rewriteHtml,
    scheduleRegeneration() {
      (options.scheduleFallbackShellRegeneration ?? options.scheduleBackgroundRegeneration)(
        key,
        async () => {
          // A request that finds the shell missing meanwhile joins this render.
          await coalesceFallbackShellProduction(key, produce);
        },
        { routerKind: "App Router", routePath: options.route.pattern, routeType: "render" },
      );
    },
  });
}

export const appPagePprRuntime: AppPagePprRuntime<AppPageDispatchRoute> = {
  beginFinalRender: beginPprFallbackShellFinalRender,
  getState: getPprFallbackShellState,
  run(shell, fn) {
    return runWithPprFallbackShellState(createPprFallbackShellState(shell), fn);
  },
  runSinglePass(shell, fn) {
    const state = createPprFallbackShellState(shell);
    preparePprFallbackShellFinalRender(state);
    return runWithPprFallbackShellState(state, fn);
  },
  async tryServe(options, currentRevalidateSeconds, isDraftMode, isForceStatic, isForceDynamic) {
    const decision = classifyPprFallbackShellEligibility(
      options,
      currentRevalidateSeconds,
      isDraftMode,
      isForceStatic,
      isForceDynamic,
    );
    if (decision.kind !== "probe-fallback-shells") return null;
    let generated: Awaited<ReturnType<typeof resolveGeneratedStaticParams>>;
    try {
      generated = await resolveGeneratedStaticParams(options);
    } catch (paramsError) {
      // The normal render reports a throwing generateStaticParams itself.
      options.isrDebug?.("MISS (fallback shell params error)", options.cleanPathname);
      console.error("[vinext] ISR fallback shell params error:", paramsError);
      return null;
    }
    if (generated?.isGenerated) {
      // Filling the shells is background work: failing to find them never
      // fails the path's own render, as in a regeneration.
      try {
        await produceMissingFallbackShells(
          options,
          decision.fallbackShells,
          currentRevalidateSeconds,
        );
      } catch (shellError) {
        console.error("[vinext] ISR fallback shell discovery error:", shellError);
      }
      return null;
    }
    const fallbackShell = await resolveEligibleFallbackShell(
      options,
      decision.fallbackShells,
      generated,
    );
    return fallbackShell
      ? serveFallbackShell(options, fallbackShell, currentRevalidateSeconds, isForceStatic)
      : null;
  },
  async produceMissingShells(options, currentRevalidateSeconds) {
    const fallbackShells = options.pprFallbackCacheShells;
    if (!fallbackShells || fallbackShells.length === 0) return;
    const generated = await resolveGeneratedStaticParams(options);
    if (generated?.isGenerated) {
      await produceMissingFallbackShells(options, fallbackShells, currentRevalidateSeconds);
    }
  },
  async warm(options) {
    const { warmPprFallbackShellCaches } = await import("./app-ppr-fallback-shell-render.js");
    await warmPprFallbackShellCaches(options);
  },
};

export { createAppPprRequestFallbackShells } from "./app-ppr-fallback-shell.js";

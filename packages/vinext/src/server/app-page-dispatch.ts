import type {
  AppPageInterceptBranchChildren,
  AppPageInterceptLayoutSlot,
} from "./app-page-route-wiring.js";
import { type ReactNode } from "react";
import type { AppPageSegmentData } from "vinext/shims/cache-handler";
import type { AppPageElementVaryParams, AppPageSegmentDataSink } from "./app-segment-data.js";
import type { ReactFormState } from "react-dom/client";
import type { NavigationContext } from "vinext/shims/navigation";
import { runInWorkStoreScope, runWithWorkStoreRoute } from "vinext/shims/internal/work-store-scope";
import { getCdnCacheAdapter } from "vinext/shims/cdn-cache";
import {
  _captureRequestScopedCacheLifeAccessors,
  _getResumeDataCacheSeed,
  _isOnDemandRevalidate,
  _setResumeDataCacheCollector,
  _setResumeDataCacheSeed,
} from "vinext/shims/cache-request-state";
import { createResumeDataCache } from "vinext/shims/resume-data-cache";
import { setRootParams, type RootParams } from "vinext/shims/root-params";
import type {
  PprFallbackShellPrefetchStage,
  PprFallbackShellState,
} from "vinext/shims/ppr-fallback-shell";
import {
  consumeDynamicUsage,
  consumeInvalidDynamicUsageError,
  getActiveDraftModeState,
  getAndClearPendingCookies,
  getDraftModeCookieHeader,
  getHeadersContext,
  type HeadersContext,
  isDraftModeRequest,
  isRenderDynamicLatched,
  peekDynamicUsage,
  peekRenderRequestApiUsage,
  runWithConnectionProbe,
  runStaticParamsCheckDetached,
  runWithDetachedDynamicUsage,
  setHeadersContext,
} from "vinext/shims/headers";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import {
  closeAfterResponse,
  createRequestContext,
  runWithRequestContext,
} from "vinext/shims/unified-request-context";
import {
  ensureFetchPatch,
  type FetchCacheMode,
  getCollectedFetchTags,
  peekDynamicFetchObservations,
  runWithFetchDedupe,
  setCurrentFetchCacheMode,
  setCurrentFetchRevalidate,
  setCurrentForceDynamicFetchDefault,
  setCurrentFetchSoftTags,
} from "vinext/shims/fetch-cache";
import type { AppOutgoingElements } from "./app-elements.js";
import type { AppPagePprFallbackCacheShell } from "./app-ppr-fallback-shell.js";
import type { WarmPprFallbackShellCachesOptions } from "./app-ppr-fallback-shell-render.js";
import { runAppPageProspectiveRender } from "./app-page-prospective-render.js";
import { reportsInvalidAppPageDefaultExports } from "./app-page-default-exports.js";
import {
  resolveAppPageLayoutHttpAccessBoundary,
  resolveAppPageRootHttpAccessBoundaryTreePosition,
  resolveAppPageParentHttpAccessBoundary,
} from "./app-page-boundary.js";
import { getDefaultHttpAccessFallbackModule } from "./default-http-access-fallback-modules.js";
import { isAppClientReference } from "./app-render-dependency.js";
import {
  patternToNextRoute,
  routePattern as filesystemRoutePattern,
} from "../routing/route-pattern.js";
import { isInvisibleSegment } from "../routing/utils.js";
import {
  resolveAppPageSpecialErrorStoredHeaders,
  buildAppPageSpecialErrorResponse,
  resolveAppPageCaughtAccessBoundaries,
  resolveAppPageShellSpecialError,
  resolveAppPageSpecialError,
  type AppPageFontPreload,
  type AppPageSpecialError,
} from "./app-page-execution.js";
import { buildRscRedirectFlightStream } from "./app-rsc-redirect-flight.js";
import { resolveAppPageMethodResponse } from "./app-page-method.js";
import { isAppPageStaticEligible } from "./app-segment-config.js";
import {
  resolveAppPageInterceptSegmentConfig,
  type AppPageInterceptSegmentConfig,
} from "./app-page-intercept-segment-config.js";
import { resolveAppPageNavigationParams } from "./app-page-navigation-params.js";
import type { AppPageFallbackRouteHead, AppPagePreparedRouteHead } from "./app-page-head.js";
import {
  type AppPageInterceptState,
  assertAppPageStaticParamsNotEmpty,
  buildAppPageElement,
  checkAppPageRouteDynamicParams,
  markInterceptionSourceRender,
  resolveAppPageInterceptionRerenderTarget,
  resolveAppPageGeneratedStaticParams,
  resolveAppPageIntercept,
  resolveAppPageInterceptState,
  resolveAppPageInterceptionSourceRootParams,
  type ValidateAppPageDynamicParamsOptions,
} from "./app-page-request.js";
import { applyIneligibleRouteCachePolicy, renderAppPageLifecycle } from "./app-page-render.js";
import type { AppPageDevShellReplay } from "./app-page-dev-staged-render.js";
import { failedPrerenderResponse, readAppPageConditionalRequest } from "./app-page-etag.js";
import {
  consumeAppPageRenderObservationState,
  discardAppPageRenderState,
} from "./app-page-render-observation.js";
import {
  mergeMiddlewareResponseHeaders,
  resolveUncacheableCacheControl,
  type AppPageMiddlewareContext,
} from "./app-page-response.js";
import {
  VINEXT_RSC_CONTENT_TYPE,
  VINEXT_RSC_VARY_HEADER,
  applyRscCompatibilityIdHeader,
  applyRscDeploymentIdHeader,
} from "./app-rsc-cache-busting.js";
import {
  APP_RSC_RENDER_MODE_PREFETCH_DYNAMIC_SHELL,
  APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
  APP_RSC_RENDER_MODE_NAVIGATION,
  getStaticShellPrefetchStage,
  VINEXT_NEEDS_RUNTIME_REQUEST_HEADER,
  VINEXT_VARY_PARAMS_HEADER,
  type AppRscRenderMode,
} from "./app-rsc-render-mode.js";
import { shouldServeStreamingMetadata } from "./streaming-metadata.js";
import {
  createAppPageRscErrorTracker,
  type AppPagePprShellResume,
  type AppPageSsrHandler,
} from "./app-page-stream.js";
import {
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  VINEXT_PRERENDER_SEGMENT_DATA_HEADER,
  NEXT_ROUTER_STATE_TREE_HEADER,
  VINEXT_INTERCEPTION_ID_HEADER,
  VINEXT_PARAMS_HEADER,
  VINEXT_PRERENDER_SPECULATIVE_HEADER,
} from "./headers.js";
import { resolveHeldLayoutIds } from "./app-mounted-layouts.js";
import {
  isPrerenderBuildFailingError,
  markPrerenderRenderError,
} from "./prerender-render-error.js";
import { validateRouterStateTreeHeader } from "./app-router-state-tree-header.js";
import { markRouteMissResponse } from "./route-miss-response.js";
import { buildAppPageTags } from "./implicit-tags.js";
import { resolveAppPageTraceOperation } from "./app-page-tracing.js";
import {
  coalesceOnDemandResponse,
  type AppPageCacheSetter,
  type AppPageShellGetter,
  type AppPageShellSetter,
  type ISRCacheEntry,
} from "./isr-cache.js";
import {
  beginRouteCacheability,
  isRouteCacheabilityIdentityProbe,
  isRouteCacheabilityProbe,
  markRouteCacheabilityPatternDynamic,
  readRouteCacheabilityState,
} from "vinext/shims/cacheability-classification";
import {
  readManifestAdmissionState,
  resolveAppPageStaticGeneration,
} from "./app-page-static-generation.js";
import type { AppRenderErrorContextOverrides } from "./app-rsc-error-handler.js";
import { traceResponseStart } from "./response-start-tracing.js";
import { encodePrerenderRouteParams } from "./prerender-route-params.js";
import { runWithPrerenderWorkUnit } from "./prerender-work-unit-setup.js";
import { normalizePregeneratedPathname } from "./pregenerated-concrete-paths.js";
import {
  copyLinkHeaderProvenance,
  getFrameworkLinkHeader,
} from "./app-response-header-provenance.js";
import { notFoundResponse } from "./http-error-responses.js";
import {
  collectGeneratedParamNames,
  getResolvedClosedParamNames,
  isParamMatchingFallbackShellAllowed,
  resolveParamMatchingAdmission,
  resolveRouteParamMatching,
  validateParamMatchingParams,
  type ParamMatching,
  type ParamMatchingFallbackMode,
  type ParamMatchingRoute,
} from "./app-param-matching.js";
import { patternToNextFormat } from "../routing/route-validation.js";
import {
  createEmptyStaticParamsError,
  createIncompleteStaticParamsErrorInStaticRoute,
  createMissingGspErrorInStaticRoute,
  createNonPrerenderableBodyErrorInStaticRoute,
  findMissingStaticParamNames,
  isEnsureStaticNavigationRoute,
} from "./app-ensure-static.js";
import { SIBLING_PAGE_INTERCEPT_SLOT_KEY } from "./app-rsc-route-matching.js";
import { isUnknownRecord } from "../utils/record.js";
import { toWholeInterceptingRouteRender } from "./app-page-whole-intercepting-route.js";
import { memoizeModuleLoader } from "../utils/memoize-module-loader.js";

// Memoized lazy loaders (cloudflare/vinext#2663, @jlucaso1). The dynamic
// imports keep these chunks out of the startup graph, but the module never
// changes at runtime, so re-running import() on every request only pays
// resolution again: with ESM loader hooks registered (Sentry, OpenTelemetry
// via module.register()), each one is a synchronous hooks-thread round trip.
const loadAppStaticGeneration = memoizeModuleLoader(() => import("./app-static-generation.js"));
const loadAppPageRequest = memoizeModuleLoader(() => import("./app-page-request.js"));
const loadAppPageStaticShellPrefetch = memoizeModuleLoader(
  () => import("./app-page-static-shell-prefetch.js"),
);
const loadAppSegmentPrefetch = memoizeModuleLoader(() => import("./app-segment-prefetch.js"));
/**
 * How a page without Cache Components splits the payload its RSC entry stores
 * into segment responses, on the first write and on each ISR regeneration
 * (Next's non-PPR prerender and revalidation do the same). With Cache
 * Components they live on the static shell entry instead, and an intercepted
 * render's payload is not the route's own.
 */
function resolveEntrySegmentDataCollector<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): ((rscData: ArrayBuffer) => Promise<AppPageSegmentData | null>) | undefined {
  if (
    options.pprRuntime !== undefined ||
    !options.prerenderToReadableStream ||
    options.interceptionContext !== null
  ) {
    return undefined;
  }
  const sink = options.segmentDataSink;
  return async (rscData) => {
    let segmentData: AppPageSegmentData | null = null;
    try {
      segmentData = await (
        await loadAppPageStaticShellPrefetch()
      ).collectAppPageEntrySegmentData(options, rscData);
      return segmentData;
    } finally {
      sink?.settle(segmentData);
    }
  };
}
const loadAppPageCache = memoizeModuleLoader(() => import("./app-page-cache.js"));
const loadAppPageCacheRender = memoizeModuleLoader(() => import("./app-page-cache-render.js"));

type AppPageParams = Record<string, string | string[]>;
type AppPageElement = ReactNode | Readonly<Record<string, ReactNode>>;
export type AppPageRenderableElement = ReactNode | AppOutgoingElements;
export type AppPageBoundaryOnError = (
  error: unknown,
  requestInfo: unknown,
  errorContext: unknown,
) => unknown;
type AppPageDebugLogger = (event: string, detail: string) => void;
type AppPageCacheGetter = (key: string) => Promise<ISRCacheEntry | null>;
type AppPageBackgroundRegenerationErrorContext = {
  routerKind: "App Router";
  routePath: string;
  routeType: "render";
  shouldReport?: (error: unknown) => boolean;
};
type AppPageBackgroundRegenerator = (
  key: string,
  renderFn: () => Promise<void>,
  errorContext?: AppPageBackgroundRegenerationErrorContext,
) => void;

type AppPageDispatchIntercept<TPage = unknown> = {
  interceptionId?: string | null;
  interceptionGraphId?: string | null;
  // Lazy-loaded layout modules: typed `unknown` because they arrive as
  // dynamically-imported modules (read sites cast to AppPageModule). Matches the
  // transport-level `interceptLayouts` on the route-matching/request types so an
  // intercept match flows through `toInterceptOptions` in both directions.
  interceptLayouts?: readonly unknown[] | null;
  interceptLayoutSegments?: readonly (readonly string[])[] | null;
  interceptBranchSegments?: readonly string[] | null;
  interceptLoadings?: readonly unknown[] | null;
  interceptLoadingTreePositions?: readonly number[] | null;
  interceptNotFoundBranchSegments?: readonly string[] | null;
  interceptNotFounds?: readonly unknown[] | null;
  interceptNotFoundTreePositions?: readonly number[] | null;
  notFound?: unknown;
  notFoundTreePosition?: number | null;
  interceptForbiddens?: readonly unknown[] | null;
  interceptForbiddenTreePositions?: readonly number[] | null;
  interceptUnauthorizeds?: readonly unknown[] | null;
  interceptUnauthorizedTreePositions?: readonly number[] | null;
  interceptErrors?: readonly unknown[] | null;
  interceptErrorTreePositions?: readonly number[] | null;
  interceptLayoutPageSlots?: readonly string[] | null;
  interceptLayoutSlots?: readonly AppPageInterceptLayoutSlot[] | null;
  interceptLayoutSlotModules?: readonly unknown[] | null;
  interceptBranchChildren?: readonly AppPageInterceptBranchChildren[] | null;
  matchedParams: AppPageParams;
  sourceMatchedParams?: AppPageParams;
  ownerDefault?: unknown;
  page: TPage;
  rendersWholeInterceptingRoute?: boolean;
  slotId?: string | null;
  slotKey: string;
  sourceRouteIndex: number;
  sourcePageSegments?: readonly string[] | null;
  targetPatternParts?: readonly string[];
  targetRouteGraphId?: string | null;
};

type AppPageDispatchInterceptOptions<TPage = unknown> = {
  interceptionId?: string | null;
  interceptGraphId?: string | null;
  interceptionContext: string | null;
  interceptLayouts?: readonly unknown[] | null;
  interceptLayoutSegments?: readonly (readonly string[])[] | null;
  interceptBranchSegments?: readonly string[] | null;
  interceptLoadings?: readonly unknown[] | null;
  interceptLoadingTreePositions?: readonly number[] | null;
  interceptNotFoundBranchSegments?: readonly string[] | null;
  interceptNotFound?: unknown;
  interceptNotFoundTreePosition?: number | null;
  interceptForbiddens?: readonly unknown[] | null;
  interceptForbiddenTreePositions?: readonly number[] | null;
  interceptUnauthorizeds?: readonly unknown[] | null;
  interceptUnauthorizedTreePositions?: readonly number[] | null;
  interceptErrors?: readonly unknown[] | null;
  interceptErrorTreePositions?: readonly number[] | null;
  interceptLayoutPageSlots?: readonly string[] | null;
  interceptLayoutSlots?: readonly AppPageInterceptLayoutSlot[] | null;
  interceptLayoutSlotModules?: readonly unknown[] | null;
  interceptBranchChildren?: readonly AppPageInterceptBranchChildren[] | null;
  interceptNotFounds?: readonly unknown[] | null;
  interceptNotFoundTreePositions?: readonly number[] | null;
  interceptOwnerDefault?: unknown;
  interceptPage: TPage;
  interceptParams: AppPageParams;
  interceptSlotId?: string | null;
  interceptSlotKey: string;
  interceptSourceMatchedUrl?: string | null;
  interceptSourcePageSegments?: readonly string[] | null;
  interceptTargetPatternParts?: readonly string[] | null;
  interceptTargetRouteGraphId?: string | null;
  rendersWholeInterceptingRoute?: boolean;
};

type AppPageModule = {
  default?: unknown;
  dynamic?: unknown;
  revalidate?: unknown;
};

type AppPageDispatchSlot = {
  configLayouts?: readonly (AppPageModule | null | undefined)[] | null;
  configLayoutTreePositions?: readonly number[] | null;
  default?: AppPageModule | null;
  layout?: AppPageModule | null;
  layoutIndex?: number;
  loading?: AppPageModule | null;
  loadings?: readonly (AppPageModule | null | undefined)[] | null;
  name?: string;
  ownerTreePosition?: number | null;
  page?: AppPageModule | null;
  routeSegments?: readonly string[] | null;
  slotPatternParts?: readonly string[] | null;
  slotParamNames?: readonly string[] | null;
};

export type AppPageDispatchRoute = {
  childrenSlot?: { omitted?: boolean; ownerTreePath: string; state?: string } | null;
  error?: AppPageModule | null;
  errors?: readonly (AppPageModule | null | undefined)[];
  forbidden?: AppPageModule | null;
  forbiddenTreePosition?: number | null;
  forbiddens?: readonly (AppPageModule | null | undefined)[];
  isDynamic: boolean;
  layouts: readonly AppPageModule[];
  layoutTreePositions?: readonly number[];
  loading?: AppPageModule | null;
  loadings?: readonly (AppPageModule | null | undefined)[];
  loadingTreePositions?: readonly number[];
  notFound?: AppPageModule | null;
  notFounds?: readonly (AppPageModule | null | undefined)[];
  page?: AppPageModule | null;
  params: readonly string[];
  pattern: string;
  rootParamNames?: readonly string[];
  routeSegments: readonly string[];
  segmentForbiddens?: readonly (AppPageModule | null | undefined)[];
  segmentForbiddenTreePositions?: readonly number[];
  segmentNotFounds?: readonly (AppPageModule | null | undefined)[];
  segmentNotFoundTreePositions?: readonly number[];
  segmentUnauthorizeds?: readonly (AppPageModule | null | undefined)[];
  segmentUnauthorizedTreePositions?: readonly number[];
  slots?: Readonly<Record<string, AppPageDispatchSlot>>;
  unauthorized?: AppPageModule | null;
  unauthorizedTreePosition?: number | null;
  unauthorizeds?: readonly (AppPageModule | null | undefined)[];
};

/**
 * The route as a render shows it, which its fallbacks resolve their layouts,
 * boundaries and head from. A whole intercepting route shows it as its own
 * tree (see app-page-whole-intercepting-route.ts): down to the slot owner's
 * folder, with the owner's `default` as its page and the other slots' defaults.
 * So none of the files below that folder catches its errors or wraps its
 * fallbacks, and no page it doesn't render heads them, whichever of them an
 * earlier render loaded.
 */
function resolveRenderedRoute<TRoute extends AppPageDispatchRoute>(
  route: TRoute,
  interceptOpts: unknown,
): TRoute {
  if (
    !isUnknownRecord(interceptOpts) ||
    interceptOpts.rendersInterceptionSource !== true ||
    interceptOpts.rendersWholeInterceptingRoute !== true
  ) {
    return route;
  }
  const ownerDefault = isUnknownRecord(interceptOpts.interceptOwnerDefault)
    ? (interceptOpts.interceptOwnerDefault as TRoute["page"])
    : null;
  return toWholeInterceptingRouteRender(route, interceptOpts.interceptSlotKey, ownerDefault);
}

function getActiveLoadingTreePositions(route: AppPageDispatchRoute): number[] {
  const positions: number[] = [];
  for (const [index, loadingModule] of (route.loadings ?? []).entries()) {
    if (!loadingModule?.default) continue;
    const treePosition = route.loadingTreePositions?.[index];
    if (treePosition !== undefined) positions.push(treePosition);
  }

  // Older/eager route fixtures may only expose the leaf field. Keep that
  // representation working while the generated manifest carries both forms.
  if (positions.length === 0 && route.loading?.default) {
    positions.push(route.routeSegments.length);
  }
  return positions;
}

function getAppPageLayoutProbeCount(
  route: AppPageDispatchRoute,
  loadingTreePositions: readonly number[],
): number {
  const firstLoadingTreePosition = loadingTreePositions.reduce<number | null>(
    (first, position) => (first === null || position < first ? position : first),
    null,
  );
  if (firstLoadingTreePosition === null) return route.layouts.length;

  const firstSuspendedLayoutIndex = (route.layoutTreePositions ?? []).findIndex(
    (position) => position > firstLoadingTreePosition,
  );
  return firstSuspendedLayoutIndex === -1 ? route.layouts.length : firstSuspendedLayoutIndex;
}

function resolveAppPageRouteBoundaryModule(
  route: AppPageDispatchRoute,
  statusCode: number,
): AppPageModule | null {
  if (statusCode === 403) return route.forbidden ?? null;
  if (statusCode === 401) return route.unauthorized ?? null;
  if (statusCode === 404) return route.notFound ?? null;
  return null;
}

export type AppPagePprRuntime<TRoute extends AppPageDispatchRoute> = {
  beginFinalRender(state: AppPagePprState): void;
  /** The final render's task boundary: leaves what is still pending out (see ppr-fallback-shell.ts). */
  cutOffFinalRender?(state: AppPagePprState, isComplete: () => boolean): void;
  getState(): AppPagePprState | null;
  run<T>(shell: NonNullable<DispatchAppPageOptions<TRoute>["pprFallbackShell"]>, fn: () => T): T;
  /** Run a shell's one render, which stops at its holes once its caches settle. */
  runSinglePass<T>(
    shell: NonNullable<DispatchAppPageOptions<TRoute>["pprFallbackShell"]>,
    fn: () => T,
  ): T;
  tryServe(
    options: DispatchAppPageOptions<TRoute>,
    currentRevalidateSeconds: number | null,
    isDraftMode: boolean,
    isForceStatic: boolean,
    isForceDynamic: boolean,
    /** Records the request's read of its path's own shell. */
    ownShellRead?: AppPagePprOwnShellRead,
  ): Promise<Response | AppPagePprShellResume | null>;
  /**
   * After a page rendered dynamically, produce in the background the shell of
   * its path that later requests resume.
   */
  produceConcreteShell(
    options: DispatchAppPageOptions<TRoute>,
    currentRevalidateSeconds: number | null,
    isDraftMode: boolean,
    isForceDynamic: boolean,
    /** The request's read of the shell, which producing it reuses. */
    ownShellRead?: AppPagePprOwnShellRead,
  ): void;
  /**
   * Ask generateStaticParams as `tryServe` would, without a shell, when the
   * request recomputes a data entry the generator may have read.
   */
  rerunGeneratedStaticParams(
    options: DispatchAppPageOptions<TRoute>,
    currentRevalidateSeconds: number | null,
    isDraftMode: boolean,
    isForceDynamic: boolean,
  ): Promise<void>;
  /** Produce the missing shells of a generated path rendered for the cache. */
  produceMissingShells(
    options: DispatchAppPageOptions<TRoute>,
    currentRevalidateSeconds: number | null,
  ): Promise<void>;
  warm(options: WarmPprFallbackShellCachesOptions): Promise<void>;
};

/**
 * The request's read of its path's own shell (`cached` is set once the read
 * succeeded), which producing the shell after the render reuses instead of
 * reading the shell again.
 */
export type AppPagePprOwnShellRead = { cached?: ISRCacheEntry | null };

export type AppPagePprState = PprFallbackShellState;

export type DispatchAppPageOptions<TRoute extends AppPageDispatchRoute> = {
  /** Configured basePath (e.g. "/blog"). Used to prefix redirect Locations. */
  basePath?: string;
  /** Bypass shared RSC caches when the client-supplied interception context was not verified. */
  bypassInterceptionContextCache?: boolean;
  /**
   * Allow-list of OpenTelemetry propagation keys (from
   * `experimental.clientTraceMetadata`) to surface as `<meta>` tags in the
   * SSR head. Undefined or empty disables emission entirely.
   */
  clientTraceMetadata?: readonly string[];
  /**
   * Maximum total length (in characters) of the preload `Link` header emitted
   * during SSR. `0` disables emission. From `reactMaxHeadersLength` in
   * `next.config`. Undefined falls back to the React default downstream.
   */
  reactMaxHeadersLength?: number;
  buildPageElement: (
    route: TRoute,
    params: AppPageParams,
    opts: AppPageDispatchInterceptOptions | undefined,
    searchParams: URLSearchParams,
    options?: {
      isForceStatic?: boolean;
      isUncacheableRender?: boolean;
      routeTreeOnlyPrefetchShell?: boolean;
      /** Layouts the navigating client holds, which the render may leave out. */
      mountedLayouts?: ReadonlySet<string> | null;
      /** Next.js renders the navigation's whole tree, as Cache Components dev does. */
      usesFullTreeForNavigation?: boolean;
      observeMetadataSearchParamsAccess?: boolean;
      observePageSearchParamsAccess?: boolean;
      serveStreamingMetadata?: boolean;
      placeStreamedMetadataInHead?: boolean;
      /** Receives the route's head once the render starts resolving it. */
      onHeadPrepared?: (head: AppPagePreparedRouteHead) => void;
    },
  ) => Promise<AppPageElement>;
  cleanPathname: string;
  displayPathname?: string;
  clearRequestContext: () => void;
  createRscOnErrorHandler: (
    pathname: string,
    routePath: string,
    overrides?: AppRenderErrorContextOverrides,
  ) => AppPageBoundaryOnError;
  draftModeSecret: string;
  dynamicConfig?: string;
  dynamicStaleTimeSeconds?: number;
  dynamicParamsConfig?: boolean;
  /**
   * Hydrate a source route's lazy page/route-handler modules before reading
   * `route.page` (e.g. for fetch-cache-mode resolution) on intercept and ISR
   * revalidation targets obtained via `getSourceRoute`. Idempotent. With the
   * opts of a render of the whole intercepting route, only what it shows.
   */
  ensureRouteLoaded?: (route: TRoute, interceptOpts?: unknown) => unknown;
  fetchCache?: FetchCacheMode | null;
  findIntercept: (pathname: string) => AppPageDispatchIntercept | null;
  /** This request's intercept, which dispatch resolves once before rendering. */
  interceptState?: AppPageInterceptState<TRoute, unknown>;
  formState?: ReactFormState | null;
  actionError?: unknown;
  actionFailed?: boolean;
  generateStaticParams?: ValidateAppPageDynamicParamsOptions["generateStaticParams"];
  getFontLinks: () => string[];
  getFontPreloads: () => AppPageFontPreload[];
  getFontStyles: () => string[];
  getNavigationContext: () => NavigationContext | null;
  getSourceRoute: (sourceRouteIndex: number) => TRoute | undefined;
  /**
   * Whether `generateStaticParams` is exported at or below the route's last
   * dynamic segment (`lastDynamicSegmentHasGenerateStaticParams`).
   */
  hasGenerateStaticParams: boolean;
  /** Whether any segment of the route exports `generateStaticParams`. */
  hasAnyGenerateStaticParams: boolean;
  hasPageDefaultExport: boolean;
  hasPageModule: boolean;
  handlerStart: number;
  /**
   * The pathname the page's cache entries key by: a rewrite's source rather
   * than its destination. Defaults to `cleanPathname`.
   */
  cachePathname?: string;
  htmlLimitedBots?: string;
  interceptionContext: string | null;
  isEdgeRuntime?: boolean;
  /**
   * Whether the route's loader tree resolves `runtime = "edge"` (or
   * `"experimental-edge"`), which disables static generation outside
   * `cacheComponents`. Every parallel branch merges at each node, as
   * in Next.js's Turbopack build (`collectAppPageStaticGenerationRuntimes`).
   */
  isStaticGenerationEdgeRuntime?: boolean;
  isProgressiveActionRender?: boolean;
  isProduction: boolean;
  isRscRequest: boolean;
  isrDebug?: AppPageDebugLogger;
  isrGet: AppPageCacheGetter;
  isrFallbackShellHtmlKey: (pathname: string) => string;
  /**
   * Read a fallback shell from the data cache, naming the page part a path's
   * own shell is stored under. Defaults to `isrGet`.
   */
  isrGetFallbackShell?: AppPageShellGetter;
  /**
   * One segment of an entry `isrGet` returned marked `segmentDataStoredApart`
   * (null when the entry has none; throws when the read fails).
   */
  isrGetSegment?: (key: string, segmentKey: string) => Promise<ArrayBuffer | null>;
  /** One segment of a shell `isrGetFallbackShell` returned stored apart. */
  isrGetFallbackShellSegment?: (key: string, segmentKey: string) => Promise<ArrayBuffer | null>;
  /**
   * Whether `isrGet` reads where `isrGetFallbackShell` does, so a page read is
   * its read of the path's own shell, stored under the page's keys.
   */
  isrGetReadsFallbackShells?: boolean;
  /**
   * Whether a page read finds the path's own shell under the page's keys,
   * that of `isrGet` or an edge's, so the shell is stored under both.
   */
  isrPageReadsFindOwnShells?: boolean;
  /** Store a fallback shell a request rendered. Without it, shells are only read. */
  isrSetFallbackShell?: AppPageShellSetter;
  isrHtmlKey: (pathname: string) => string;
  isrRscKey: (
    pathname: string,
    mountedSlotsHeader?: string | null,
    renderMode?: AppRscRenderMode,
    interceptionContext?: string | null,
    interceptionId?: string | null,
  ) => string;
  /**
   * After a rewrite, the key of a page artifact under the resolved pathname,
   * whose build-time prerender answers until the request stores its own
   * entry; null when the request was not rewritten.
   */
  isrRewriteTargetKey?: (artifact: "html" | "rsc") => string | null;
  isrSet: AppPageCacheSetter;
  loadSsrHandler: () => Promise<AppPageSsrHandler>;
  middlewareContext: AppPageMiddlewareContext;
  mountedSlotsHeader?: string | null;
  params: AppPageParams;
  pprFallbackCacheShells?: readonly AppPagePprFallbackCacheShell[] | null;
  pprFallbackShell?: {
    fallbackParamNames: readonly string[];
    isRuntimePrefetch?: boolean;
    prefetchStage?: PprFallbackShellPrefetchStage;
    routePattern: string;
    varyParams?: Set<string>;
  };
  pprRuntime?: AppPagePprRuntime<TRoute>;
  /**
   * Set by dispatch for a dev document whose static shell it validates: the
   * render hands it what replays its Flight output (app-page-render.ts
   * `devShellValidation`).
   */
  onDevShellReplay?: (replay: AppPageDevShellReplay) => void;
  /**
   * Set of concrete URL paths that were pre-rendered at build time for this
   * route. When the exact cache entry for a known pregenerated path is absent
   * (evicted, stale-empty, cold start, read error), the fallback shell must
   * NOT be served — the route is a valid generated route whose cache merely
   * has a transient gap. Falls through to a fresh render instead.
   */
  renderedConcreteUrlPaths?: ReadonlySet<string>;
  /**
   * Called on a dynamicParams = false miss. When it returns true, routing
   * resumes with the fallback rewrites, so the miss renders no 404.
   */
  resumeRoutingAfterMiss?: () => boolean;
  skipStaticParamsValidation?: boolean;
  staticParamsValidationParams?: AppPageParams;
  /**
   * An interception's own `dynamicParams` check, which replaces the matched
   * route's (see withResolvedIntercept).
   */
  interceptStaticParams?: AppPageInterceptStaticParams;
  rootParams?: RootParams;
  probeLayoutAt: (layoutIndex: number) => unknown;
  expireSeconds?: number;
  renderErrorBoundaryPage: (
    error: unknown,
    errorOrigin?: "rsc" | "ssr",
    /** The params the route rendered under, when not the request's. */
    params?: AppPageParams,
    /** The route as the render showed it, which a whole intercepting route trims. */
    route?: TRoute,
    /** The runtime the render ran under: an interception's own, from its segment config. */
    isEdgeRuntime?: boolean,
    /** The index of the route layout whose own component threw `error`, if one did. */
    throwingLayoutIndex?: number,
  ) => Promise<Response | null>;
  renderHttpAccessFallbackPage: (
    statusCode: number,
    opts: {
      boundaryComponent?: unknown;
      boundaryModule?: AppPageModule | null;
      /** Boundary whose metadata the head uses, when not `boundaryModule`. */
      headBoundaryModule?: AppPageModule | null;
      /** Layouts whose metadata the head uses, when more than `layouts`. */
      headLayouts?: readonly AppPageModule[];
      intercept?: AppPageDispatchInterceptOptions | null;
      /** The document may be stored, so it must not carry the request's query. */
      isCacheCandidate?: boolean;
      /** The runtime the render ran under: an interception's own, from its segment config. */
      isEdgeRuntime?: boolean;
      layouts?: readonly AppPageModule[];
      matchedParams: AppPageParams;
      /** The route's render threw the signal, so the document keeps the route's head. */
      routeHead?: AppPageFallbackRouteHead;
      /** The page whose signal it answers fails its prerender on the fallback's errors. */
      tracksPrerenderRenderErrors?: boolean;
      /** The route as the render showed it, which a whole intercepting route trims. */
      route?: TRoute;
      /** Render the root not-found as if no route matched, as Next.js routing does. */
      routeMiss?: boolean;
    },
    middlewareContext: AppPageMiddlewareContext | null,
  ) => Promise<Response | null>;
  renderToReadableStream: (
    element: AppPageRenderableElement,
    options: { onError: AppPageBoundaryOnError; signal?: AbortSignal },
  ) => ReadableStream<Uint8Array>;
  prerenderToReadableStream?: (
    element: AppPageRenderableElement,
    options: { onError: AppPageBoundaryOnError; signal?: AbortSignal },
  ) => Promise<{ prelude: ReadableStream<Uint8Array> }>;
  request: Request;
  revalidateSeconds: number | null;
  renderedPathAndSearch?: string | null;
  resolveRouteFetchCacheMode?: (route: TRoute) => FetchCacheMode | null;
  resolveRouteRevalidateSeconds?: (route: TRoute) => number | null;
  resolveRouteDynamicConfig?: (route: TRoute) => string | null | undefined;
  /**
   * `isAppPageStaticEligible` for another route, from that route's own segment
   * config, `generateStaticParams`, dynamism and runtime. A direct intercepted
   * RSC response renders its source route, so it takes the source's
   * cacheability.
   */
  resolveRouteStaticEligible: (route: TRoute) => boolean;
  rootForbiddenModule?: AppPageModule | null;
  rootNotFoundModule?: AppPageModule | null;
  rootUnauthorizedModule?: AppPageModule | null;
  route: TRoute;
  runWithSuppressedHookWarning<T>(probe: () => Promise<T>): Promise<T>;
  scheduleBackgroundRegeneration: AppPageBackgroundRegenerator;
  /** Regenerate a stale fallback shell. Defaults to `scheduleBackgroundRegeneration`. */
  scheduleFallbackShellRegeneration?: AppPageBackgroundRegenerator;
  scriptNonce?: string;
  searchParams: URLSearchParams;
  /**
   * A segment prefetch rendering the page on demand: the RSC entry's write
   * hands it the segments it split (server/app-segment-prefetch.ts).
   */
  segmentDataSink?: AppPageSegmentDataSink;
  setNavigationContext: (context: {
    params: AppPageParams;
    pathname: string;
    searchParams: URLSearchParams;
  }) => void;
  /**
   * The render recomputes a data cache entry the request stored (a Response
   * Store data revalidator). A cached function or fetch in the part a stored
   * shell holds runs only when that part renders, so a page renders whole,
   * without resuming a shell or producing one, and a static-shell prefetch
   * renders its shell instead of serving the stored one.
   */
  regeneratesDataEntry?: boolean;
  renderMode?: AppRscRenderMode;
  /**
   * Render the document whole before its first byte, with streamed metadata in
   * `<head>`, as a background regeneration does. The adapter sets this for a
   * render no client is waiting on, such as its regeneration or a warm-up.
   */
  renderWholeDocument?: boolean;
  /**
   * These options rebuilt for another request, such as a fallback shell's, or
   * with some of this request's fields replaced, so every callback that closes
   * over the request renders that one instead.
   */
  withRequest?: (request: Partial<AppPageDispatchRequest>) => DispatchAppPageOptions<TRoute>;
};

/** The request a page dispatch's options are built from. */
export type AppPageDispatchRequest = {
  actionError?: unknown;
  actionFailed?: boolean;
  bypassInterceptionContextCache: boolean;
  cachePathname: string;
  cleanPathname: string;
  displayPathname: string;
  formState: ReactFormState | null;
  interceptionContext: string | null;
  interceptionId: string | null;
  interceptionPathname: string;
  isProgressiveActionRender: boolean;
  isRscRequest: boolean;
  middlewareContext: AppPageMiddlewareContext;
  mountedSlotsHeader: string | null;
  params: AppPageParams;
  pprFallbackCacheShells: readonly AppPagePprFallbackCacheShell[] | null;
  pprFallbackShell?: NonNullable<DispatchAppPageOptions<AppPageDispatchRoute>["pprFallbackShell"]>;
  renderedConcreteUrlPaths?: ReadonlySet<string>;
  renderedPathAndSearch: string | null;
  renderMode: AppRscRenderMode;
  renderWholeDocument: boolean;
  request: Request;
  rootParams?: RootParams;
  scriptNonce?: string;
  searchParams: URLSearchParams;
  skipStaticParamsValidation?: boolean;
  staticParamsValidationParams?: AppPageParams;
};

export function shouldReadAppPageCache(options: {
  isProgressiveActionRender: boolean;
  isDraftMode: boolean;
  isForceDynamic: boolean;
  isProduction: boolean;
  isRscRequest: boolean;
  revalidateSeconds: number | null;
  scriptNonce?: string;
}): boolean {
  return (
    options.isProduction &&
    !options.isProgressiveActionRender &&
    !options.isDraftMode &&
    !options.isForceDynamic &&
    (options.isRscRequest || !options.scriptNonce) &&
    (options.revalidateSeconds === null || options.revalidateSeconds > 0)
  );
}

function resolveAppPageCacheReadRevalidateSeconds(options: {
  isDynamicError: boolean;
  isForceStatic: boolean;
  revalidateSeconds: number | null;
}): number {
  if (options.revalidateSeconds === null && (options.isForceStatic || options.isDynamicError)) {
    return Infinity;
  }

  // cacheLife-only routes discover their actual revalidate during the fresh
  // render; this seed only gets them into the cache read path.
  return options.revalidateSeconds ?? 0;
}

export function hasSearchParams(searchParams: URLSearchParams | null | undefined): boolean {
  return searchParams !== null && searchParams !== undefined && searchParams.size > 0;
}

async function runAppPageRevalidationContext<TResult>(
  options: {
    cleanPathname: string;
    displayPathname?: string;
    currentFetchCacheMode?: FetchCacheMode | null;
    currentFetchRevalidate?: number | null;
    draftModeSecret: string;
    dynamicConfig?: string;
    /** The render's request data; a static generation has none. */
    headersContext?: HeadersContext;
    params: AppPageParams;
    rootParams?: RootParams;
    routePattern: string;
    routeSegments: readonly string[];
    setNavigationContext: DispatchAppPageOptions<AppPageDispatchRoute>["setNavigationContext"];
  },
  renderFn: () => Promise<TResult>,
): Promise<TResult> {
  const { createStaticGenerationHeadersContext } = await loadAppStaticGeneration();
  const headersContext =
    options.headersContext ??
    createStaticGenerationHeadersContext({
      draftModeEnabled: false,
      draftModeSecret: options.draftModeSecret,
      dynamicConfig: options.dynamicConfig,
      routeKind: "page",
      routePattern: options.routePattern,
    });
  const requestContext = createRequestContext({
    headersContext,
    currentFetchCacheMode: options.currentFetchCacheMode ?? null,
    currentFetchRevalidate: options.currentFetchRevalidate ?? null,
    currentForceDynamicFetchDefault: options.dynamicConfig === "force-dynamic",
    executionContext: getRequestExecutionContext(),
    rootParams: options.rootParams ?? null,
    unstableCacheRevalidation: "foreground",
  });

  const revalidation = runWithRequestContext(requestContext, () =>
    runInWorkStoreScope(async () => {
      ensureFetchPatch();
      setCurrentFetchSoftTags(buildAppPageTags(options.cleanPathname, [], options.routeSegments));
      options.setNavigationContext({
        pathname: options.displayPathname ?? options.cleanPathname,
        searchParams: new URLSearchParams(),
        params: options.params,
      });
      return await runWithFetchDedupe(renderFn);
    }),
  );
  try {
    return await revalidation;
  } finally {
    await closeAfterResponse(requestContext);
  }
}

/**
 * Run work a request needs that the build runs apart from any render, such as
 * asking generateStaticParams which paths it produces, so the request's render
 * state neither reaches it nor sees what it does.
 */
export function runAppPageStaticGenerationWork<TRoute extends AppPageDispatchRoute, TResult>(
  options: DispatchAppPageOptions<TRoute>,
  work: () => Promise<TResult>,
): Promise<TResult> {
  return runAppPageRevalidationContext(
    {
      cleanPathname: options.cleanPathname,
      currentFetchCacheMode: options.fetchCache ?? null,
      draftModeSecret: options.draftModeSecret,
      dynamicConfig: options.dynamicConfig,
      params: options.params,
      rootParams: options.rootParams,
      routePattern: options.route.pattern,
      routeSegments: options.route.routeSegments,
      setNavigationContext: options.setNavigationContext,
    },
    work,
  );
}

function toInterceptOptions(
  interceptionContext: string | null,
  intercept: AppPageDispatchIntercept,
): AppPageDispatchInterceptOptions {
  return {
    interceptionId: intercept.interceptionId ?? null,
    interceptGraphId: intercept.interceptionGraphId ?? null,
    interceptionContext,
    interceptLayouts: intercept.interceptLayouts,
    interceptLayoutSegments: intercept.interceptLayoutSegments,
    interceptBranchSegments: intercept.interceptBranchSegments,
    interceptLoadings: intercept.interceptLoadings,
    interceptLoadingTreePositions: intercept.interceptLoadingTreePositions,
    interceptNotFoundBranchSegments: intercept.interceptNotFoundBranchSegments,
    interceptNotFound: intercept.notFound,
    interceptNotFoundTreePosition: intercept.notFoundTreePosition,
    interceptForbiddens: intercept.interceptForbiddens,
    interceptForbiddenTreePositions: intercept.interceptForbiddenTreePositions,
    interceptUnauthorizeds: intercept.interceptUnauthorizeds,
    interceptUnauthorizedTreePositions: intercept.interceptUnauthorizedTreePositions,
    interceptErrors: intercept.interceptErrors,
    interceptErrorTreePositions: intercept.interceptErrorTreePositions,
    interceptLayoutPageSlots: intercept.interceptLayoutPageSlots,
    interceptLayoutSlots: intercept.interceptLayoutSlots,
    interceptLayoutSlotModules: intercept.interceptLayoutSlotModules,
    interceptBranchChildren: intercept.interceptBranchChildren,
    interceptNotFounds: intercept.interceptNotFounds,
    interceptNotFoundTreePositions: intercept.interceptNotFoundTreePositions,
    interceptPage: intercept.page,
    interceptParams: intercept.matchedParams,
    interceptSlotId: intercept.slotId ?? null,
    interceptSlotKey: intercept.slotKey,
    interceptSourceMatchedUrl: interceptionContext,
    interceptSourcePageSegments: intercept.sourcePageSegments ?? null,
    interceptTargetPatternParts: intercept.targetPatternParts ?? null,
    interceptTargetRouteGraphId: intercept.targetRouteGraphId ?? null,
    // The segment config of an interception of the matched route reads these
    // before its render marks them, so it sees the tree that renders.
    ...(intercept.rendersWholeInterceptingRoute === true && {
      interceptOwnerDefault: intercept.ownerDefault ?? null,
      rendersWholeInterceptingRoute: true,
    }),
  };
}

/**
 * Whether an interception renders, in the matched page's place, a module
 * without a default export: a sibling interception's own page, or, for a
 * whole intercepting route, the slot owner's `default` it renders as its
 * children or its intercepting page (see app-page-element-builder.ts). It
 * answers as a matched page without one.
 */
function rendersInterceptPageWithoutDefaultExport(interceptOpts: unknown): boolean {
  if (!isUnknownRecord(interceptOpts)) return false;
  const pages =
    interceptOpts.interceptSlotKey === SIBLING_PAGE_INTERCEPT_SLOT_KEY &&
    interceptOpts.interceptPage
      ? [interceptOpts.interceptPage]
      : interceptOpts.rendersInterceptionSource === true &&
          interceptOpts.rendersWholeInterceptingRoute === true
        ? [interceptOpts.interceptOwnerDefault, interceptOpts.interceptPage]
        : [];
  return pages.some((page) => isUnknownRecord(page) && !page.default);
}

/**
 * Workers Cache never admits a path its deploy manifest gives no state: a
 * listed path that used a dynamic API, or an unlisted path of a route without
 * on-demand ISR. Next.js serves those per request, so they render normally,
 * with real values. Without a manifest, admission uses the `runtime` policy
 * and every path keeps candidate mode, as on core.
 */
function hasNoManifestAdmissionState(routePattern: string): boolean {
  return readManifestAdmissionState(routePattern) === null;
}

/**
 * Whether the Workers Cache request stage dropped the query from this
 * dispatch, as it does for a path its deploy manifest gives the
 * `static-candidate` state unless a next.config cache policy applies.
 */
export function isQueryFreeManifestDispatch(routePattern: string): boolean {
  return (
    readRouteCacheabilityState()?.dropsStaticCandidateQuery === true &&
    readManifestAdmissionState(routePattern) === "static-candidate"
  );
}

/** The options rebuilt for another render mode, `buildPageElement` included. */
/**
 * The options of a segment prefetch's page render: its navigation request,
 * without the prefetch headers that asked for one segment.
 */
function withoutSegmentPrefetchHeaders<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): DispatchAppPageOptions<TRoute> {
  const headers = new Headers(options.request.headers);
  headers.delete(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER);
  headers.delete(NEXT_ROUTER_PREFETCH_HEADER);
  const request = new Request(options.request.url, {
    headers,
    method: options.request.method,
    signal: options.request.signal,
  });
  return options.withRequest?.({ request }) ?? { ...options, request };
}

function withRenderMode<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  renderMode: AppRscRenderMode,
): DispatchAppPageOptions<TRoute> {
  return options.withRequest?.({ renderMode }) ?? { ...options, renderMode };
}

export type AppPageParamMatchingAdmission = {
  fallbackMode: ParamMatchingFallbackMode | undefined;
  paramMatching: ParamMatching;
  resolvedParamCount: number;
};

const paramMatchingAdmissions = new WeakMap<
  Request,
  Promise<AppPageParamMatchingAdmission | null>
>();

/**
 * Where the request stands under its route's `unstable_paramMatching` policy,
 * once per request. Null when the route configures none, or for a render that
 * isn't a request for the route's URL: a fallback shell's own render, which
 * leaves its params as placeholders, or one that skips generated-param checks.
 *
 * Like Next.js's prerender matchers, the most specific generated prefix of
 * the request's params decides, and the first configured param after it gives
 * the mode. Next.js reads both from its prerender manifest; vinext asks
 * generateStaticParams, as `dynamicParams = false` does, so a deploy without
 * prerendering decides the same way.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/base-server.ts
 */
function getAppPageParamMatchingAdmission<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): Promise<AppPageParamMatchingAdmission | null> {
  if (
    options.pprFallbackShell !== undefined ||
    options.skipStaticParamsValidation === true ||
    options.route.params.length === 0
  ) {
    return Promise.resolve(null);
  }
  let admission = paramMatchingAdmissions.get(options.request);
  if (!admission) {
    admission = resolveAppPageParamMatchingAdmission(options);
    paramMatchingAdmissions.set(options.request, admission);
  }
  return admission;
}

function resolveAppPageParamMatchingAdmission<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): Promise<AppPageParamMatchingAdmission | null> {
  return resolveRouteParamMatchingAdmission({
    cacheComponents: options.pprRuntime !== undefined,
    dynamicParamsConfig: options.dynamicParamsConfig,
    generateStaticParams: options.generateStaticParams,
    params: options.staticParamsValidationParams ?? options.params,
    route: options.route as TRoute & ParamMatchingRoute,
    run: (work) => runAppPageStaticGenerationWork(options, work),
  });
}

/**
 * A route's `unstable_paramMatching` admission for `params`, null when the
 * route configures no policy. The dispatch runs it for each request of the
 * route's URL; the RSC handler runs it for a route-tree prefetch, which
 * Next.js rejects at the same routing boundary as the page (a `not-found`
 * mode 404s the tree), so client route discovery never learns a rejected
 * value. `run` gives the generators the caller's static generation context.
 */
export async function resolveRouteParamMatchingAdmission(input: {
  cacheComponents: boolean;
  dynamicParamsConfig: boolean | undefined;
  generateStaticParams: DispatchAppPageOptions<AppPageDispatchRoute>["generateStaticParams"];
  params: AppPageParams;
  route: ParamMatchingRoute;
  run: <TResult>(work: () => Promise<TResult>) => Promise<TResult>;
}): Promise<AppPageParamMatchingAdmission | null> {
  const { route, params } = input;
  const paramMatching = await resolveRouteParamMatching(route, {
    cacheComponents: input.cacheComponents,
    run: input.run,
  });
  if (!paramMatching) return null;

  const { hasGeneratedStaticParamsFor, resolveAppPageGeneratedStaticParams } =
    await loadAppPageRequest();
  const generated = await input.run(() =>
    resolveAppPageGeneratedStaticParams({
      generateStaticParams: input.generateStaticParams,
      params,
      rootParamNames: route.rootParamNames ?? [],
      routePattern: route.pattern,
      routeParamNames: {
        optionalCatchAllParamNames: route.pattern
          .split("/")
          .filter((part) => part.startsWith(":") && part.endsWith("*"))
          .map((part) => part.slice(1, -1)),
        paramNames: route.params,
      },
    }),
  );
  const staticParams = generated?.staticParams ?? [];
  // The build checks this against every generated set; dev checks it here,
  // as Next.js's dev server does when it resolves the route's static paths.
  const { generatedParamNames, missingParamNames } = collectGeneratedParamNames(
    route.params,
    staticParams,
  );
  validateParamMatchingParams(
    route.pattern,
    paramMatching,
    generatedParamNames,
    missingParamNames,
    route.params,
    undefined,
  );

  if (generated?.isGenerated) {
    return { fallbackMode: undefined, paramMatching, resolvedParamCount: route.params.length };
  }
  return {
    paramMatching,
    ...resolveParamMatchingAdmission({
      dynamicParams: input.dynamicParamsConfig,
      isGenerated: (paramNames) => hasGeneratedStaticParamsFor(params, staticParams, paramNames),
      paramMatching,
      rootParamNames: route.rootParamNames ?? [],
      routeParamNames: route.params,
    }),
  };
}

/**
 * The fallback shells a request may resume under its admission: none past a
 * blocking boundary, and only those leaving a fallback boundary unknown.
 */
function filterParamMatchingFallbackShells<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  admission: AppPageParamMatchingAdmission | null,
): DispatchAppPageOptions<TRoute> {
  if (!admission || !options.pprFallbackCacheShells?.length) return options;
  const rootParamNames = (options.route as TRoute & ParamMatchingRoute).rootParamNames ?? [];
  return {
    ...options,
    pprFallbackCacheShells:
      admission.fallbackMode === "blocking"
        ? []
        : options.pprFallbackCacheShells.filter((shell) =>
            isParamMatchingFallbackShellAllowed(
              admission.paramMatching,
              shell.fallbackParamNames,
              rootParamNames,
            ),
          ),
  };
}

/**
 * Renders the matched page. Its work runs under the page's route name, which
 * Next.js's work store carries as `workStore.route` for errors such as an
 * invalid fetch `revalidate` (server/lib/patch-fetch.ts:588).
 */
export function dispatchAppPage<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): Promise<Response> {
  return runWithWorkStoreRoute(patternToNextRoute(options.route.pattern), () =>
    dispatchMatchedAppPage(options),
  );
}

async function dispatchMatchedAppPage<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): Promise<Response> {
  // The build's request for a Cache Components page's static shell and its
  // segments (the RSC handler's `/__vinext/prerender/segment-data`), honoured
  // only while prerendering: at runtime the header is an ordinary one.
  if (
    options.isRscRequest &&
    process.env.VINEXT_PRERENDER === "1" &&
    options.request.headers.get(VINEXT_PRERENDER_SEGMENT_DATA_HEADER) === "1"
  ) {
    const { servePrerenderStaticShellSegmentData } = await loadAppSegmentPrefetch();
    return servePrerenderStaticShellSegmentData(options);
  }
  // A segment prefetch (`Next-Router-Segment-Prefetch: <key>`) is answered
  // from the page's segment data, as Next.js serves it from its prerender's.
  if (options.isRscRequest && options.request.headers.has(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER)) {
    const { readSegmentPrefetchHeader, serveAppPageSegmentPrefetch } =
      await loadAppSegmentPrefetch();
    const segmentHeader = readSegmentPrefetchHeader(options.request);
    if (
      segmentHeader !== null &&
      (await getAppPageParamMatchingAdmission(options))?.fallbackMode !== "not-found"
    ) {
      const segmentResponse = await serveAppPageSegmentPrefetch(options, segmentHeader, {
        isDraftMode: isDraftModeRequest(options.request, options.draftModeSecret),
        renderPage: (segmentDataSink) =>
          dispatchAppPage({
            ...withRenderMode(
              withoutSegmentPrefetchHeaders(options),
              APP_RSC_RENDER_MODE_NAVIGATION,
            ),
            segmentDataSink,
          }),
      });
      if (segmentResponse) return segmentResponse;
    }
  }
  const prefetchStage =
    options.renderMode === undefined ? undefined : getStaticShellPrefetchStage(options.renderMode);
  // A rejected param value is a 404 before any prefetch serves its route, so
  // client route discovery never learns a tree for it.
  if (
    prefetchStage !== undefined &&
    (await getAppPageParamMatchingAdmission(options))?.fallbackMode !== "not-found"
  ) {
    const {
      markRuntimePrefetchResponse,
      prefetchesAtRuntime,
      serveAppPageRuntimePrefetch,
      serveAppPageStaticShellPrefetch,
    } = await loadAppPageStaticShellPrefetch();
    const isDraftMode = isDraftModeRequest(options.request, options.draftModeSecret);
    // A static attempt at a stage past the shell (`Next-Router-Prefetch: 1`,
    // sent when the route tree's ShouldAttemptStaticPrefetch is set) gets the
    // build's static prefetch of that stage, as Next.js answers a static
    // request from its prerender (segment-cache/scheduler.ts:2300-2334). Its
    // `X-Vinext-Needs-Runtime-Request` tells the client when a runtime request
    // returns more. A route that prefetches at runtime has no static one.
    if (
      (prefetchStage === "prefetch" || prefetchStage === "navigation") &&
      options.request.headers.get(NEXT_ROUTER_PREFETCH_HEADER) === "1" &&
      !prefetchesAtRuntime(options.route)
    ) {
      const staticPrefetchResponse = await serveAppPageStaticShellPrefetch(
        options,
        isDraftMode,
        prefetchStage === "prefetch" ? "prefetch" : undefined,
      );
      if (staticPrefetchResponse) return staticPrefetchResponse;
    }
    // Like Next.js with Partial Prefetching, a prefetch past the shell stage
    // renders for the request: it holds the page's cached content, private
    // caches included, and leaves its dynamic data out.
    // So does an App Shell the client asks for at runtime (a RuntimeShell
    // request, `Next-Router-Prefetch: 3`): its static attempt reported a hole
    // for request data, as Next.js's static App Shell attempt falls back to
    // a runtime shell request (segment-cache/scheduler.ts).
    if (
      prefetchStage === "prefetch" ||
      prefetchStage === "navigation" ||
      prefetchesAtRuntime(options.route) ||
      (prefetchStage === "shell" &&
        options.request.headers.get(NEXT_ROUTER_PREFETCH_HEADER) === "3")
    ) {
      const runtimePrefetchResponse = await serveAppPageRuntimePrefetch(
        options,
        isDraftMode,
        prefetchStage ?? undefined,
      );
      if (runtimePrefetchResponse) return runtimePrefetchResponse;
      // A prefetch that can't be prerendered, such as a draft mode one, gets
      // the page's navigation payload.
      return markRuntimePrefetchResponse(
        await dispatchAppPage(withRenderMode(options, APP_RSC_RENDER_MODE_NAVIGATION)),
      );
    }
    const staticShellResponse = await serveAppPageStaticShellPrefetch(
      options,
      isDraftMode,
      prefetchStage === "shell" ? "shell" : undefined,
    );
    if (staticShellResponse) return staticShellResponse;
    // A prefetch that can't have a static shell gets the route's loading
    // shell, without the static-shell header.
    return dispatchAppPage(withRenderMode(options, APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL));
  }
  // A dev document whose shell is validated renders in stages, and hands the
  // validation what replays its Flight output.
  let devShellReplay: AppPageDevShellReplay | null = null;
  const dispatchOptions: DispatchAppPageOptions<TRoute> = validatesAppPageDevShell(options)
    ? {
        ...options,
        onDevShellReplay: (replay) => {
          devShellReplay = replay;
        },
      }
    : options;
  const dispatch = () =>
    runWithFetchDedupe(async () => {
      const response = await dispatchAppPageInner(await withResolvedIntercept(dispatchOptions));
      // Like Next.js, a document resumed from a fallback shell is marked as
      // having postponed.
      if (!options.isRscRequest && _getResumeDataCacheSeed() !== null) {
        response.headers.set("x-nextjs-postponed", "1");
      }
      return response;
    });
  let response: Response;
  if (!options.pprFallbackShell || !options.pprRuntime) {
    response = await dispatch();
  } else {
    response = await options.pprRuntime.run(options.pprFallbackShell, dispatch);
  }
  // A failed render is reported by its own response, as Next.js validates
  // only a render that completed.
  const replay = devShellReplay as AppPageDevShellReplay | null;
  if (replay && response.ok) {
    startAppPageDevShellValidation(options, replay);
  }

  return options.isRscRequest ? response : traceResponseStart(response);
}

/**
 * Whether `next dev` validates the static shell of this render: a Cache
 * Components page's document, rendered for a request (app-render.tsx:7012-7060,
 * the static shell validation of `runValidationInDev`), including a page
 * that must be fully static (`ensureStatic = "navigation"`), which Next.js
 * holds to its stricter rules.
 */
function validatesAppPageDevShell<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): boolean {
  return (
    options.pprRuntime !== undefined &&
    !options.isProduction &&
    !options.isRscRequest &&
    options.pprFallbackShell === undefined &&
    process.env.VINEXT_PRERENDER !== "1"
  );
}

/**
 * Validate a page's shell beside the response that rendered it, as `next dev`
 * does after it (server/app-page-dev-shell-validation.ts): once the render's
 * Flight output is complete, each stage's shell is prerendered from it, so no
 * Server Component runs again. Like Next.js's (app-render.tsx:4845), the
 * validation's own logs, a Client Component's in its HTML prerenders, print
 * dimmed, and the errors it finds print as usual, then go to the browser's
 * overlay (server/dev-shell-validation-channel.ts).
 */
function startAppPageDevShellValidation<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  replay: AppPageDevShellReplay,
): void {
  const pathname = new URL(options.request.url).pathname;
  const route = patternToNextRoute(options.route.pattern);
  void (async () => {
    const [validation, staged, channel, consoleDim] = await Promise.all([
      import("./app-page-dev-shell-validation.js"),
      import("./app-page-dev-staged-render.js"),
      import("./dev-shell-validation-channel.js"),
      import("./console-dim.js"),
    ]);
    const pending = validation.supersedeDevShellValidation(pathname);
    channel.beginDevShellValidation(pathname);
    try {
      const chunks = await replay.chunks;
      if (!chunks || pending.signal.aborted) return;
      const errors = await consoleDim.runWithDimmedConsole(() =>
        validation.validateDevStaticShell({
          route,
          allowEmptyStaticShell: validation.isAppPageRouteModulesAllowedToBlock(options.route),
          mustBeStatic: isEnsureStaticNavigationRoute(options.route),
          signal: pending.signal,
          renderShell: (stage) =>
            staged.renderDevShellStage({
              stage,
              chunks,
              route,
              renderHtml: replay.renderHtml,
            }),
        }),
      );
      if (pending.signal.aborted) return;
      for (const error of errors) console.error(error);
      channel.reportDevShellValidationErrors(pathname, errors);
    } finally {
      pending.done();
    }
  })().catch((validationError: unknown) => {
    console.error("[vinext] Static shell validation failed:", validationError);
  });
}

type AppPageInterceptStaticParams = {
  dynamicConfig: string | undefined;
  dynamicParamsConfig: boolean | undefined;
  fetchCache: FetchCacheMode | null;
  generateStaticParams: ValidateAppPageDynamicParamsOptions["generateStaticParams"];
  hasGenerateStaticParams: boolean;
  isDynamicRoute: boolean;
  isStaticGenerationEdgeRuntime: boolean;
  params: AppPageParams;
  revalidateSeconds: number | null;
  rootParamNames: readonly string[];
  routeSegments: readonly string[];
  /** The interception's own route, which its root param errors name. */
  staticParamsRoutePattern: string;
};

/**
 * Resolves the request's intercept once, for the render and its cache reads.
 *
 * Next.js renders an interception as its own route even when its source is the
 * matched route (`app/shots/[id]` beside `app/shots/@modal/(.)[id]`, from
 * `/shots/1` to `/shots/2`). vinext renders that through the matched route's
 * own page render, so the interception's segment config replaces the route's
 * before that render reads it.
 *
 * Its `dynamicParams` and `generateStaticParams` come from that route too,
 * whichever route renders it: the owner's layouts, the intercepting route's
 * layouts and page, with the params it renders with. The target page's never
 * apply, so a param the interception doesn't generate answers 404 as Next.js
 * does, and one only the target rejects still intercepts.
 */
async function withResolvedIntercept<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): Promise<DispatchAppPageOptions<TRoute>> {
  const interceptState = await resolveAppPageInterceptState({
    cleanPathname: options.cleanPathname,
    currentRoute: options.route,
    findIntercept: options.findIntercept,
    getSourceRoute: options.getSourceRoute,
    interceptState: options.interceptState,
    isRscRequest: options.isRscRequest,
  });
  if (interceptState.kind === "none") return { ...options, interceptState };
  const interceptOpts = toInterceptOptions(options.interceptionContext, interceptState.intercept);
  let configRoute = options.route;
  if (interceptState.kind === "source-route") {
    // The matched route is already loaded. Another source loads here, as its
    // render will load it, before its layouts' config is read.
    configRoute = interceptState.sourceRoute;
    await options.ensureRouteLoaded?.(
      configRoute,
      markInterceptionSourceRender(interceptOpts, interceptState.intercept),
    );
  }
  const config = resolveAppPageInterceptSegmentConfig(configRoute, {
    ...interceptOpts,
    interceptOwnerDefaultForStaticParams: interceptState.intercept.ownerDefault,
  });
  const interceptStaticParams: AppPageInterceptStaticParams = {
    dynamicConfig: config.staticParamsDynamicConfig,
    dynamicParamsConfig: config.dynamicParamsConfig,
    // Next.js starts the generators without a fetchCache; each source of the
    // interception's breadth-first chain sets its own segment's.
    fetchCache: null,
    generateStaticParams: config.generateStaticParams,
    // Next.js prerenders the interception's paths from that tree, on its
    // runtime, whatever the target's.
    hasGenerateStaticParams: config.hasGenerateStaticParams,
    isDynamicRoute: config.isDynamicRoute,
    isStaticGenerationEdgeRuntime: config.isStaticGenerationEdgeRuntime,
    params: interceptState.intercept.matchedParams,
    revalidateSeconds: config.staticParamsRevalidateSeconds,
    // The interception renders below the source's root layout.
    rootParamNames: configRoute.rootParamNames ?? [],
    routeSegments: config.routeSegments,
    // Next.js renders an interception as its own page, and names it as
    // normalizeAppPath does: without groups and slots, with the marker.
    staticParamsRoutePattern: filesystemRoutePattern(
      config.routeSegments.filter((segment) => !isInvisibleSegment(segment)).join("/"),
    ),
  };
  if (interceptState.kind === "source-route") {
    return { ...options, interceptState, interceptStaticParams };
  }
  return {
    ...options,
    interceptState,
    interceptStaticParams,
    dynamicConfig: config.dynamicConfig,
    dynamicStaleTimeSeconds: config.dynamicStaleTimeSeconds,
    fetchCache: config.fetchCacheMode,
    hasAnyGenerateStaticParams: config.hasAnyGenerateStaticParams,
    hasGenerateStaticParams: config.hasGenerateStaticParams,
    isEdgeRuntime: config.isEdgeRuntime,
    isStaticGenerationEdgeRuntime: config.isStaticGenerationEdgeRuntime,
    revalidateSeconds: config.revalidateSeconds,
  };
}

/**
 * Render a fallback shell as the build prerenders it, for a request that found
 * none stored: an isolated static generation of the shell's pathname whose
 * fallback params suspend. The response is buffered, with the shell's resume
 * data cache after its HTML.
 */
export async function renderAppPageFallbackShell<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  shell: AppPagePprFallbackCacheShell,
): Promise<Response> {
  const pprRuntime = options.pprRuntime;
  if (!pprRuntime) throw new Error("[vinext] A fallback shell needs cacheComponents.");
  const route = options.route;
  // The params the build's prerender request carries for this shell.
  const params =
    encodePrerenderRouteParams(route.pattern, shell.params, shell.fallbackParamNames)?.params ?? {};
  const pathname = normalizePregeneratedPathname(shell.pathname);
  const pprFallbackShell = {
    fallbackParamNames: shell.fallbackParamNames,
    routePattern: route.pattern,
  };
  if (!options.withRequest) throw new Error("[vinext] A fallback shell needs its own request.");
  // The build's prerender request for the shell. A shell keeps every root param.
  const shellOptions = options.withRequest({
    actionError: undefined,
    actionFailed: false,
    bypassInterceptionContextCache: false,
    cachePathname: pathname,
    cleanPathname: pathname,
    displayPathname: pathname,
    formState: null,
    interceptionContext: null,
    interceptionId: null,
    interceptionPathname: pathname,
    isProgressiveActionRender: false,
    isRscRequest: false,
    middlewareContext: { headers: null, status: null },
    mountedSlotsHeader: null,
    params,
    pprFallbackCacheShells: null,
    pprFallbackShell,
    renderedConcreteUrlPaths: undefined,
    renderedPathAndSearch: shell.pathname,
    renderMode: APP_RSC_RENDER_MODE_NAVIGATION,
    renderWholeDocument: false,
    request: new Request(
      new URL(`${options.basePath ?? ""}${shell.pathname}`, options.request.url),
    ),
    rootParams: options.rootParams,
    scriptNonce: undefined,
    searchParams: new URLSearchParams(),
    skipStaticParamsValidation: true,
    staticParamsValidationParams: undefined,
  });
  return runAppPageRevalidationContext(
    {
      cleanPathname: pathname,
      currentFetchCacheMode: options.fetchCache ?? null,
      draftModeSecret: options.draftModeSecret,
      dynamicConfig: options.dynamicConfig,
      params,
      rootParams: options.rootParams,
      routePattern: route.pattern,
      routeSegments: route.routeSegments,
      setNavigationContext: options.setNavigationContext,
    },
    () =>
      runWithPrerenderWorkUnit(
        () =>
          pprRuntime.run(pprFallbackShell, async () => {
            const response = await runWithWorkStoreRoute(patternToNextRoute(route.pattern), () =>
              dispatchAppPageInner(shellOptions),
            );
            return new Response(response.body ? await response.text() : null, {
              headers: response.headers,
              status: response.status,
              statusText: response.statusText,
            });
          }),
        { cacheComponents: true, prerender: true, route: route.pattern },
      ),
  );
}

/**
 * The params a static-shell prefetch of a path the build didn't generate
 * leaves to holes, as Next.js answers it with the route's fallback shell
 * prerender: every param from the first one generateStaticParams doesn't fix
 * to the path's value on, root params excepted. So a layout that reads only a
 * generated param shares one shell, and its vary params, with every value of
 * the params below it. Ref: build/static-paths/app.ts (`fallbackRouteParams`)
 * and test/e2e/app-dir/segment-cache/vary-params ("renders cached loading
 * state instantly during navigation").
 */
async function resolveStaticShellFallbackParamNames<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  rootParamNames: ReadonlySet<string>,
  isGeneratedPath: boolean,
): Promise<string[]> {
  return (await resolveFallbackShellParams(options, rootParamNames, isGeneratedPath))
    .fallbackParamNames;
}

function hasPartialPrefetchingConfig(module: unknown): boolean {
  if (!isUnknownRecord(module)) return false;
  return module.prefetch === "partial" || module.unstable_prefetch === "partial";
}

/**
 * Whether the route uses Partial Prefetching: `partialPrefetching` in
 * next.config, or a segment exporting `prefetch = "partial"`, a parallel
 * slot's included (Next.js's getPrefetchingModeForPage, app-render.tsx:
 * 5452-5470, and anySegmentHasPartialPrefetchingEnabled,
 * instant-validation/instant-config.tsx:54-78, v16.4.6).
 */
export function usesPartialPrefetching(route: AppPageDispatchRoute): boolean {
  return (
    String(process.env.__VINEXT_PARTIAL_PREFETCHING) === "true" ||
    route.layouts.some(hasPartialPrefetchingConfig) ||
    hasPartialPrefetchingConfig(route.page) ||
    Object.values(route.slots ?? {}).some(
      (slot) =>
        hasPartialPrefetchingConfig(slot.layout) ||
        (slot.configLayouts ?? []).some(hasPartialPrefetchingConfig) ||
        hasPartialPrefetchingConfig(slot.page ?? slot.default),
    )
  );
}

/**
 * The fallback shell a path the build didn't generate falls under: its
 * fallback params, and the generated params it was derived from.
 */
async function resolveFallbackShellParams<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  rootParamNames: ReadonlySet<string>,
  isGeneratedPath: boolean,
): Promise<{
  fallbackParamNames: string[];
  params: AppPageParams;
  staticParams: readonly Record<string, unknown>[];
}> {
  const route = options.route as TRoute & ParamMatchingRoute;
  const none = { fallbackParamNames: [], params: options.params, staticParams: [] };
  if (isGeneratedPath || route.params.length === 0) return none;
  const { hasGeneratedStaticParamsFor, resolveAppPageGeneratedStaticParams } =
    await loadAppPageRequest();
  const params = options.staticParamsValidationParams ?? options.params;
  const generated = await runAppPageStaticGenerationWork(options, () =>
    resolveAppPageGeneratedStaticParams({
      generateStaticParams: options.generateStaticParams,
      params,
      rootParamNames: route.rootParamNames ?? [],
      routePattern: route.pattern,
      routeParamNames: {
        optionalCatchAllParamNames: route.pattern
          .split("/")
          .filter((part) => part.startsWith(":") && part.endsWith("*"))
          .map((part) => part.slice(1, -1)),
        paramNames: route.params,
      },
    }),
  );
  // A generated path has its own prerender, rendered with its params.
  if (generated?.isGenerated) return none;
  const staticParams = generated?.staticParams ?? [];
  const knownParamNames: string[] = [];
  // Root params stay concrete, so only the others are matched against the
  // generated sets, top-down.
  for (const name of route.params) {
    if (rootParamNames.has(name)) continue;
    if (!hasGeneratedStaticParamsFor(params, staticParams, [...knownParamNames, name])) break;
    knownParamNames.push(name);
  }
  return {
    fallbackParamNames: route.params.filter(
      (name) => !rootParamNames.has(name) && !knownParamNames.includes(name),
    ),
    params,
    staticParams,
  };
}

/**
 * The params of a staged render that resolve after its static stage, as
 * Next.js's `getStagedFallbackParams` (server/request/fallback-params.ts:56-86,
 * v16.4.6): the fallback shell's fallback params, less those that can still
 * be prerendered (`remainingPrerenderableParams`, build/static-paths/app.ts:
 * 437-466, 1049-1062) when the shell may be empty (`throwOnEmptyStaticShell`
 * false, app.ts:557-636). A param stays prerenderable while generateStaticParams
 * produced it or `unstable_paramMatching` makes it `blocking` or `fallback`
 * (or a later param does), up to the first one that isn't. The shell may be
 * empty when a generated path extends it, or when an explicit `fallback`
 * boundary above it already validated a shell; the shell starting at that
 * boundary must not be. Next.js also lets a shell with more fallback params
 * than another at the same node be empty; vinext derives one shell per node,
 * so that case doesn't arise.
 */
async function resolveStagedFallbackParamNames<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  rootParamNames: ReadonlySet<string>,
  isGeneratedPath: boolean,
  paramMatching: ParamMatching | null,
): Promise<string[]> {
  const { fallbackParamNames, params, staticParams } = await resolveFallbackShellParams(
    options,
    rootParamNames,
    isGeneratedPath,
  );
  return selectStagedFallbackParamNames({
    fallbackParamNames,
    paramMatching,
    params,
    routeParamNames: (options.route as TRoute & ParamMatchingRoute).params,
    staticParams,
  });
}

/** The pure part of resolveStagedFallbackParamNames, exported for its tests. */
export function selectStagedFallbackParamNames(input: {
  fallbackParamNames: readonly string[];
  paramMatching: ParamMatching | null;
  params: AppPageParams;
  routeParamNames: readonly string[];
  staticParams: readonly Record<string, unknown>[];
}): string[] {
  const { fallbackParamNames, paramMatching, params, routeParamNames, staticParams } = input;
  if (fallbackParamNames.length === 0) return [];
  const fallback = new Set(fallbackParamNames);
  const knownParamNames = routeParamNames.filter((name) => !fallback.has(name));

  // remainingPrerenderableParams (app.ts:437-466, 1028-1062).
  const generatedParamNames = new Set(staticParams.flatMap((entry) => Object.keys(entry)));
  let lastConfiguredIndex = -1;
  for (const [index, name] of routeParamNames.entries()) {
    const mode = paramMatching?.[name];
    if (mode === "blocking" || mode === "fallback") lastConfiguredIndex = index;
  }
  const remaining: string[] = [];
  for (const [index, name] of routeParamNames.entries()) {
    if (!fallback.has(name)) continue;
    const mode = paramMatching?.[name];
    const isPrerenderable =
      mode === "blocking" ||
      mode === "fallback" ||
      (mode === undefined && (index < lastConfiguredIndex || generatedParamNames.has(name)));
    if (!isPrerenderable) break;
    remaining.push(name);
  }
  if (remaining.length === 0) return [...fallbackParamNames];

  // throwOnEmptyStaticShell (app.ts:557-636).
  const firstFallbackIndex = routeParamNames.indexOf(fallbackParamNames[0]!);
  const explicitFallbackIndex = routeParamNames.findIndex(
    (name) => paramMatching?.[name] === "fallback",
  );
  let throwOnEmptyStaticShell: boolean;
  if (explicitFallbackIndex !== -1 && firstFallbackIndex === explicitFallbackIndex) {
    throwOnEmptyStaticShell = true;
  } else if (explicitFallbackIndex !== -1 && firstFallbackIndex > explicitFallbackIndex) {
    throwOnEmptyStaticShell = false;
  } else {
    const nextParamName = routeParamNames[firstFallbackIndex]!;
    const hasChildren = staticParams.some(
      (entry) =>
        Object.hasOwn(entry, nextParamName) &&
        hasGeneratedStaticParamsForKnown(params, entry, knownParamNames),
    );
    throwOnEmptyStaticShell = !hasChildren;
  }
  if (throwOnEmptyStaticShell) return [...fallbackParamNames];
  return fallbackParamNames.filter((name) => !remaining.includes(name));
}

function hasGeneratedStaticParamsForKnown(
  params: AppPageParams,
  entry: Record<string, unknown>,
  knownParamNames: readonly string[],
): boolean {
  return knownParamNames.every((name) => {
    const value = entry[name];
    const requested = params[name];
    return Array.isArray(requested)
      ? Array.isArray(value) &&
          value.length === requested.length &&
          value.every((item, index) => String(item) === requested[index])
      : isPrimitiveParamValue(value) && String(value) === requested;
  });
}

/** A generated param value a URL segment can equal once stringified. */
function isPrimitiveParamValue(value: unknown): value is string | number | boolean | bigint {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  );
}

/**
 * Render a Cache Components page's static shell as Next.js prefetches it: the
 * page's navigation payload prerendered, with its dynamic parts left at their
 * Suspense fallbacks. `isPartial` tells whether it left any. The response is
 * buffered.
 *
 * With `isRuntimePrefetch`, it's the page's runtime prefetch instead, as
 * Next.js's `prerender-runtime`: the request's cookies, headers and private
 * caches render too. `prefetchStage` is how far it renders, as
 * `PprFallbackShellState.prefetchStage`.
 */
export async function renderAppPageStaticShell<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  isRuntimePrefetch = false,
  prefetchStage?: PprFallbackShellPrefetchStage,
): Promise<{
  /**
   * The render read request data (cookies, headers, search params), which
   * leaves a hole in an App Shell: Next.js's `runtimeDataAccessed`.
   */
  hasRuntimeDataAccess: boolean;
  /**
   * The render left URL data (search params, a fallback param) to a hole,
   * Next.js's `PrerenderDataKind.UrlData`, which deopts a static prefetch
   * past the shell.
   */
  hasUrlDataAccess: boolean;
  isPartial: boolean;
  response: Response;
  /** The params each element read (server/app-segment-data.ts). */
  varyParams: AppPageElementVaryParams | null;
}> {
  const pprRuntime = options.pprRuntime;
  if (!pprRuntime) throw new Error("[vinext] A static shell needs cacheComponents.");
  if (!options.withRequest) throw new Error("[vinext] A static shell needs its own request.");
  const route = options.route;
  const pathname = options.cleanPathname;
  // Closed params decide whether the route exists even when no component
  // reads them, so a shell is shared only by URLs with the same values, as
  // Next.js's `PrefetchHint.IsClosedParam` keeps the client from predicting.
  const varyParams = new Set<string>(getResolvedClosedParamNames(route));
  // Like Next.js, an App Shell is the page with every param but its root
  // params left to holes, so it's the shell of every path that shares those.
  // A root param stays concrete: the root layout may read it, and a locale's
  // shell must not answer another locale (vercel/next.js@643e34a).
  // A path the build generated has its own prerender, which Next.js answers a
  // shell prefetch with (a static response the client rewinds to the shell,
  // segment-cache/cache.ts), so its params render concretely and the vary
  // params the render reports decide which URLs share it. Ref:
  // test/e2e/app-dir/segment-cache/static-shell-vary-params-regression.
  const rootParamNames = new Set(Object.keys(options.rootParams ?? {}));
  const isGeneratedPath = options.renderedConcreteUrlPaths?.has(pathname) === true;
  const pprFallbackShell = {
    fallbackParamNames: isRuntimePrefetch
      ? []
      : prefetchStage === "shell"
        ? isGeneratedPath
          ? []
          : route.params.filter((name) => !rootParamNames.has(name))
        : prefetchStage === undefined
          ? await resolveStaticShellFallbackParamNames(options, rootParamNames, isGeneratedPath)
          : [],
    ...(isRuntimePrefetch ? { isRuntimePrefetch: true } : {}),
    ...(prefetchStage ? { prefetchStage } : {}),
    routePattern: route.pattern,
    varyParams,
  };
  const requestOptions = options.withRequest({
    actionError: undefined,
    actionFailed: false,
    bypassInterceptionContextCache: false,
    cachePathname: options.cachePathname ?? pathname,
    cleanPathname: pathname,
    displayPathname: options.displayPathname ?? pathname,
    formState: null,
    interceptionContext: null,
    interceptionId: null,
    interceptionPathname: pathname,
    isProgressiveActionRender: false,
    isRscRequest: true,
    // The shell is shared: each request's middleware merges over it when served.
    middlewareContext: { headers: null, status: null },
    mountedSlotsHeader: options.mountedSlotsHeader ?? null,
    params: options.params,
    pprFallbackCacheShells: null,
    pprFallbackShell,
    renderedConcreteUrlPaths: options.renderedConcreteUrlPaths,
    renderedPathAndSearch: options.renderedPathAndSearch ?? null,
    renderMode: APP_RSC_RENDER_MODE_NAVIGATION,
    renderWholeDocument: false,
    request: options.request,
    rootParams: options.rootParams,
    scriptNonce: undefined,
    searchParams: isRuntimePrefetch ? options.searchParams : new URLSearchParams(),
    skipStaticParamsValidation: options.skipStaticParamsValidation,
    staticParamsValidationParams: options.staticParamsValidationParams,
  });
  // The shell renders as the page's payload, but it's never stored as one: a
  // navigation would replay it with its dynamic parts left out.
  const shellOptions: DispatchAppPageOptions<TRoute> = {
    ...requestOptions,
    isrSet: async () => {},
  };
  let isPartial = false;
  let hasRuntimeDataAccess = false;
  let hasUrlDataAccess = false;
  let elementVaryParams: AppPageElementVaryParams | null = null;
  const response = await runAppPageRevalidationContext(
    {
      cleanPathname: pathname,
      currentFetchCacheMode: options.fetchCache ?? null,
      draftModeSecret: options.draftModeSecret,
      dynamicConfig: options.dynamicConfig,
      displayPathname: options.displayPathname,
      // A runtime prefetch renders with the request's cookies and headers.
      headersContext: isRuntimePrefetch ? (getHeadersContext() ?? undefined) : undefined,
      params: options.params,
      rootParams: options.rootParams,
      routePattern: route.pattern,
      routeSegments: route.routeSegments,
      setNavigationContext: options.setNavigationContext,
    },
    () =>
      runWithPrerenderWorkUnit(
        () =>
          // One render, without a warmup: its abort waits for the caches it
          // reads, so the shell holds what they resolve to.
          pprRuntime.runSinglePass(pprFallbackShell, async () => {
            const response = await runWithWorkStoreRoute(patternToNextRoute(route.pattern), () =>
              dispatchAppPageInner(shellOptions),
            );
            const body = response.body ? await response.arrayBuffer() : null;
            const shellState = pprRuntime.getState();
            isPartial = shellState?.hasDynamicBoundary === true;
            hasRuntimeDataAccess = shellState?.hasRuntimeDataAccess === true;
            hasUrlDataAccess = shellState?.hasUrlDataAccess === true;
            if (shellState?.varyParamsByElement && shellState.unattributedVaryParams) {
              // Closed params decide whether the route exists, so every
              // segment varies on them, as the whole shell does.
              const unattributed = new Set(shellState.unattributedVaryParams);
              for (const name of getResolvedClosedParamNames(route)) unattributed.add(name);
              elementVaryParams = {
                byElement: shellState.varyParamsByElement,
                unattributed,
              };
            }
            const headers = new Headers(response.headers);
            // Like Next.js's `needsRuntimeRequest`, a static response that
            // left a hole for data a runtime request renders tells the client
            // to send one. Session data (cookies, headers, a private cache)
            // counts at every stage; URL data (search params, a fallback
            // param) only past the App Shell, which never reads it
            // (dynamic-rendering-utils.ts:401-477, v16.4.6).
            if (
              !isRuntimePrefetch &&
              (shellState?.hasRuntimeDataAccess === true ||
                (prefetchStage !== "shell" && shellState?.hasUrlDataAccess === true))
            ) {
              headers.set(VINEXT_NEEDS_RUNTIME_REQUEST_HEADER, "1");
            }
            headers.set(
              VINEXT_VARY_PARAMS_HEADER,
              JSON.stringify(
                [...varyParams]
                  // Like Next.js's, a static shell never varies on search
                  // params: it leaves them to holes. A runtime prefetch
                  // renders them.
                  .filter((name) => isRuntimePrefetch || name !== "?")
                  .sort(),
              ),
            );
            return new Response(body, {
              headers,
              status: response.status,
              statusText: response.statusText,
            });
          }),
        {
          cacheComponents: true,
          prerender: true,
          route: route.pattern,
          runtime: isRuntimePrefetch,
        },
      ),
  );
  return {
    hasRuntimeDataAccess,
    hasUrlDataAccess,
    isPartial,
    response,
    varyParams: elementVaryParams,
  };
}

/**
 * Next.js requires an `ensureStatic = "navigation"` page's dynamic params to
 * come from generateStaticParams, every one of them in every result, so none
 * is left for a fallback shell.
 *
 * Ported from Next.js: packages/next/src/build/static-paths/app.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/build/static-paths/app.ts
 */
async function assertEnsureStaticNavigationStaticParams<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): Promise<void> {
  const route = options.route;
  const page = patternToNextFormat(route.pattern);
  const generated = await resolveAppPageGeneratedStaticParams({
    generateStaticParams: options.generateStaticParams,
    params: options.staticParamsValidationParams ?? options.params,
    rootParamNames: route.rootParamNames ?? [],
    routePattern: route.pattern,
  });
  if (generated === null) throw createMissingGspErrorInStaticRoute(page);
  if (generated.staticParams.length === 0) throw createEmptyStaticParamsError();
  const missingParamNames = findMissingStaticParamNames(route.params, generated.staticParams);
  if (missingParamNames.length > 0) {
    throw createIncompleteStaticParamsErrorInStaticRoute(page, missingParamNames);
  }
}

async function dispatchAppPageInner<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): Promise<Response> {
  const route = options.route;
  beginRouteCacheability("app-page", route.pattern);
  if (isRouteCacheabilityIdentityProbe()) {
    options.clearRequestContext();
    return new Response(null, { status: 204 });
  }
  const dynamicConfig = options.dynamicConfig;
  const interceptionId = options.isRscRequest
    ? options.request.headers.get(VINEXT_INTERCEPTION_ID_HEADER)
    : null;
  const isForceStatic = dynamicConfig === "force-static";
  const isDynamicError = dynamicConfig === "error";
  const isForceDynamic = dynamicConfig === "force-dynamic";
  // Only routes Next.js classifies as static or SSG from their config are
  // full-page cache candidates. Every other route renders per request and is
  // never stored, whatever its revalidate or cacheLife. cacheComponents builds
  // (PPR fallback shells) follow a different model and keep their own rules.
  const isNextStaticEligible = isAppPageStaticEligible({
    dynamicConfig,
    hasGenerateStaticParams: options.hasGenerateStaticParams,
    isDynamicRoute: route.isDynamic,
    isStaticGenerationEdgeRuntime: options.isStaticGenerationEdgeRuntime === true,
    revalidateSeconds: options.revalidateSeconds,
  });
  let isStaticEligible = options.pprRuntime !== undefined || isNextStaticEligible;
  // Next.js also prerenders a route whose last dynamic segment has no
  // generator when its generators give every row every param. Only running
  // them tells, so vinext learns it from the `dynamicParams = false` check,
  // which runs them anyway. Such a route's GET and HEAD requests read the
  // cache, and a miss is stored only once the check shows every parent's rows
  // have every param. An entry is stored only after that check, so a hit
  // needs none.
  const method = options.request.method.toUpperCase();
  const isEveryParamCacheCandidate =
    options.isProduction &&
    options.pprRuntime === undefined &&
    !isNextStaticEligible &&
    route.isDynamic &&
    options.dynamicParamsConfig === false &&
    options.hasAnyGenerateStaticParams === true &&
    options.interceptStaticParams === undefined &&
    options.skipStaticParamsValidation !== true &&
    (method === "GET" || method === "HEAD") &&
    isAppPageStaticEligible({
      dynamicConfig,
      hasGenerateStaticParams: true,
      isDynamicRoute: true,
      isStaticGenerationEdgeRuntime: options.isStaticGenerationEdgeRuntime === true,
      revalidateSeconds: options.revalidateSeconds,
    });
  // Next.js defaults every static or SSG route to `revalidate = false`, so a
  // render that uses no dynamic API is stored until it is revalidated. This
  // includes a generateStaticParams route whose generator returns no concrete
  // paths, on the first on-demand render of an unknown path. Dev has no ISR.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/index.ts
  // Any segment's generator still sets this default, which the fetch shim and
  // cacheComponents fallback shells read.
  const hasStaticRevalidateDefault =
    options.isProduction && options.pprRuntime === undefined && isNextStaticEligible;
  // Under Cache Components, a param an `unstable_paramMatching` "blocking"
  // mode admits takes Next.js's BLOCKING_STATIC_RENDER: no fallback shell, a
  // static render of the whole page, stored under its path like a generated
  // one (build/templates/app-page-runtime.ts:1278-1291, v16.4.6;
  // build/static-paths/param-matching.ts:206-207). So it takes the same
  // `revalidate = false` default a generated path does, which a cacheLife can
  // still lower. The admission is memoized per request; the rejection below
  // reads the same result.
  const isParamMatchingBlockingRender =
    options.pprRuntime !== undefined &&
    (await getAppPageParamMatchingAdmission(options))?.fallbackMode === "blocking";
  const currentRevalidateSeconds =
    options.revalidateSeconds ??
    (hasStaticRevalidateDefault ||
    options.hasAnyGenerateStaticParams ||
    isParamMatchingBlockingRender
      ? Infinity
      : null);
  if (isRouteCacheabilityProbe()) {
    // A route that isn't static or SSG is never stored, so its probe reports
    // the whole pattern dynamic, whichever of its paths discovery listed.
    const isRouteStaticEligible =
      options.pprRuntime !== undefined ||
      isAppPageStaticEligible({
        dynamicConfig: options.dynamicConfig,
        hasGenerateStaticParams: options.hasGenerateStaticParams,
        isDynamicRoute: route.isDynamic,
        isStaticGenerationEdgeRuntime: options.isStaticGenerationEdgeRuntime === true,
        revalidateSeconds: options.revalidateSeconds ?? null,
      });
    // The check below decides for a route only the generators classify.
    const patternDynamicReason = isForceDynamic
      ? 'dynamic = "force-dynamic"'
      : currentRevalidateSeconds === 0
        ? "revalidate = 0"
        : !isRouteStaticEligible && !isEveryParamCacheCandidate
          ? "route is not statically generated"
          : null;
    if (patternDynamicReason) markRouteCacheabilityPatternDynamic(patternDynamicReason);
  }
  // A fallback shell renders as the build prerenders it, whether the build or
  // a request without the shell asked for it.
  const isPrerender =
    process.env.VINEXT_PRERENDER === "1" || options.pprFallbackShell !== undefined;
  // Like Next.js, an `ensureStatic = "navigation"` page is only ever served
  // from a full static prerender: no fallback shell, no resume, and an RSC
  // request reads the stored payload too.
  if (options.pprRuntime !== undefined && !options.isProduction && route.isDynamic) {
    // Next.js's dev server builds a Cache Components route's static paths
    // for each request, so a generator that returns nothing fails it with
    // the error the compiler pointed at the user's code
    // (build/static-paths/app.ts:795, :812). The build checks it as it
    // collects paths.
    await assertAppPageStaticParamsNotEmpty({
      generateStaticParams: options.generateStaticParams,
      rootParamNames: route.rootParamNames ?? [],
      routePattern: route.pattern,
    });
  }
  const isEnsureStaticNavigation =
    options.pprRuntime !== undefined && isEnsureStaticNavigationRoute(route);
  if (isEnsureStaticNavigation && !options.isProduction && route.isDynamic) {
    // The build checks this before it prerenders; dev checks each request.
    await assertEnsureStaticNavigationStaticParams(options);
  }
  // Next.js's `isDynamicRSCRequest`: under PPR, an RSC request that isn't a
  // prefetch, for a path not generated at build time (no `prefetchDataRoute`)
  // and not `ensureStatic = "navigation"`. A path generated at build time
  // answers its RSC requests from the cache, and its regeneration renders the
  // document.
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/templates/app-page-runtime.ts
  const isDynamicRscRequest =
    options.pprRuntime !== undefined &&
    !isEnsureStaticNavigation &&
    options.isRscRequest &&
    options.request.headers.get(NEXT_ROUTER_PREFETCH_HEADER) !== "1" &&
    options.renderedConcreteUrlPaths?.has(options.cleanPathname) !== true;
  // As in `next build`, an error the not-found, forbidden or unauthorized page
  // reports while it answers the signal of a page Next.js prerenders fails
  // that page's prerender. Only the build's prerender carries the marker; a
  // fallback shell rendered for a request doesn't.
  if (process.env.VINEXT_PRERENDER === "1") {
    const renderHttpAccessFallbackPage = options.renderHttpAccessFallbackPage;
    options = {
      ...options,
      // Read when the fallback renders, as the page's static eligibility can
      // still change before then.
      renderHttpAccessFallbackPage: (statusCode, opts, middlewareContext) =>
        renderHttpAccessFallbackPage(
          statusCode,
          isStaticEligible ? { ...opts, tracksPrerenderRenderErrors: true } : opts,
          middlewareContext,
        ),
    };
  }
  let traceOperation: "prerender" | "render" = isPrerender ? "prerender" : "render";
  const serveStreamingMetadata = shouldServeStreamingMetadata(
    options.request.headers.get("user-agent") ?? "",
    options.htmlLimitedBots,
  );
  // Full static artifacts resolve generated metadata into <head>. PPR fallback
  // shells keep request-time placement until metadata staticness can be tracked
  // independently from the route's staticness.
  const placeGeneratedMetadataInBody =
    (!isPrerender || options.pprFallbackShell !== undefined) && serveStreamingMetadata;
  const isPrefetchDynamicShell = options.renderMode === APP_RSC_RENDER_MODE_PREFETCH_DYNAMIC_SHELL;
  // Middleware can enable or disable draft mode for this request.
  const isDraftMode =
    getActiveDraftModeState() ?? isDraftModeRequest(options.request, options.draftModeSecret);
  const requestHeadersContext = getHeadersContext();
  const shouldUseEmptySearchParams = isForceStatic || isPrefetchDynamicShell;
  const hasRequestSearchParams =
    !shouldUseEmptySearchParams && hasSearchParams(options.searchParams);
  const pageSearchParams = shouldUseEmptySearchParams
    ? new URLSearchParams()
    : options.searchParams;

  setCurrentFetchSoftTags(buildAppPageTags(options.cleanPathname, [], route.routeSegments));
  setCurrentFetchCacheMode(options.fetchCache ?? null);
  setCurrentFetchRevalidate(currentRevalidateSeconds);
  setCurrentForceDynamicFetchDefault(isForceDynamic);

  const respondWithoutPageDefaultExport = () => {
    options.clearRequestContext();
    return applyIneligibleRouteCachePolicy(
      new Response("Page has no default export", { status: 500 }),
      {
        isDraftMode,
        isDynamicError,
        isForceDynamic,
        isForceStatic,
        isPrerender,
        isProduction: options.isProduction,
        isProgressiveActionRender: options.isProgressiveActionRender === true,
        isRscRequest: options.isRscRequest,
        isStaticEligible,
        middlewareContext: options.middlewareContext,
        peekDynamicUsage,
        revalidateSeconds: currentRevalidateSeconds,
        scriptNonce: options.scriptNonce,
      },
    );
  };
  // In development and the build's prerender, the page build fails instead,
  // with Next.js's error naming the file, through the route's error handling.
  const answersWithoutPageDefaultExport = !reportsInvalidAppPageDefaultExports(
    options.isProduction,
  );
  if (answersWithoutPageDefaultExport && options.hasPageModule && !options.hasPageDefaultExport) {
    return respondWithoutPageDefaultExport();
  }

  // The cacheComponents exemption only covers caching. Methods follow the
  // route's own Next.js classification.
  const methodResponse = resolveAppPageMethodResponse({
    isStaticEligible: isNextStaticEligible,
    middlewareHeaders: options.middlewareContext.headers,
    request: options.request,
  });
  if (methodResponse) {
    options.clearRequestContext();
    return methodResponse;
  }

  if (isForceStatic || isDynamicError) {
    const { createStaticGenerationHeadersContext } = await loadAppStaticGeneration();
    setHeadersContext(
      createStaticGenerationHeadersContext({
        draftModeEnabled: isDraftMode,
        draftModeSecret: options.draftModeSecret,
        dynamicConfig,
        routeKind: "page",
        routePattern: route.pattern,
      }),
    );
    const staticNavigationParams = resolveAppPageNavigationParams(
      route,
      options.params,
      options.cleanPathname,
      null,
    );
    options.setNavigationContext({
      pathname: options.displayPathname ?? options.cleanPathname,
      searchParams: new URLSearchParams(),
      params: staticNavigationParams,
    });
  }

  const isCacheEligibleRender =
    options.bypassInterceptionContextCache !== true &&
    shouldReadAppPageCache({
      isDraftMode,
      isForceDynamic,
      isProgressiveActionRender: options.isProgressiveActionRender === true,
      isProduction: options.isProduction,
      isRscRequest: options.isRscRequest,
      revalidateSeconds: currentRevalidateSeconds,
      scriptNonce: options.scriptNonce,
    });
  // Next.js never stores a path the Workers Cache manifest gives no state, so
  // its render neither reads, serves nor regenerates a core ISR entry. Its
  // completed response already skips core writes under admission. PPR
  // fallback shells follow cacheComponents' model instead.
  const isNeverStoredPath =
    options.pprRuntime === undefined && hasNoManifestAdmissionState(route.pattern);
  // A fallback shell is never the concrete page cached under its pathname.
  const isStoredRender =
    !isRouteCacheabilityProbe() &&
    isCacheEligibleRender &&
    !isNeverStoredPath &&
    options.pprFallbackShell === undefined;
  // Like Next.js's ResponseCache, an authorized on-demand revalidation never
  // serves the stored entry: it renders in the foreground and stores that.
  const isOnDemandRevalidate = _isOnDemandRevalidate();
  // Next.js admits a `dynamicParams = false` path from the current build's
  // generated paths before it reads the response cache: a path the build
  // didn't generate 404s even when a cache shared across deployments still
  // holds an entry for it, and a generated one renders again once its entry
  // is gone (vercel/next.js#98964, build/templates/app-page-runtime.ts). Where
  // this build recorded the route's prerendered paths, an unlisted path skips
  // the read, so the generated-param check below decides it first.
  const isUnlistedClosedPath =
    options.isProduction &&
    route.isDynamic &&
    options.dynamicParamsConfig === false &&
    options.renderedConcreteUrlPaths !== undefined &&
    !options.renderedConcreteUrlPaths.has(options.cleanPathname);
  const shouldReadCache = isStoredRender && !isOnDemandRevalidate && !isUnlistedClosedPath;
  // A request a generated-param check rejects: `dynamicParams = false`, or a
  // parameter matching `not-found` boundary.
  const renderGeneratedParamMiss = async (
    plainResponse: Response,
    boundary: Pick<
      Parameters<typeof options.renderHttpAccessFallbackPage>[1],
      "boundaryComponent" | "boundaryModule" | "layouts"
    >,
  ): Promise<Response> => {
    const renderedNotFound = await options.renderHttpAccessFallbackPage(
      404,
      { ...boundary, matchedParams: options.params },
      options.middlewareContext,
    );
    const cachePolicy = {
      dynamicStaleTimeSeconds: options.dynamicStaleTimeSeconds,
      isDraftMode,
      isDynamicError,
      isForceDynamic,
      isForceStatic,
      isPrerender,
      isProduction: options.isProduction,
      isProgressiveActionRender: options.isProgressiveActionRender === true,
      isRscRequest: options.isRscRequest,
      isStaticEligible,
      middlewareContext: options.middlewareContext,
      peekDynamicUsage,
      revalidateSeconds: currentRevalidateSeconds,
      scriptNonce: options.scriptNonce,
    };
    if (renderedNotFound) {
      return applyIneligibleRouteCachePolicy(renderedNotFound, cachePolicy);
    }
    options.clearRequestContext();
    return applyIneligibleRouteCachePolicy(plainResponse, cachePolicy);
  };
  // Like Next.js, a parameter matching rejection is decided before the cache
  // is read, and renders the root not-found without the route's layouts
  // below the root one: routing rejects the URL, not the page.
  const paramMatchingAdmission = await getAppPageParamMatchingAdmission(options);
  if (paramMatchingAdmission?.fallbackMode === "not-found") {
    const boundaryModule = options.rootNotFoundModule ?? getDefaultHttpAccessFallbackModule(404);
    return renderGeneratedParamMiss(notFoundResponse(), {
      boundaryComponent: boundaryModule?.default,
      boundaryModule,
      layouts: route.layouts.slice(0, 1),
    });
  }
  // A render without PPR sends only the route tree for a loading-shell prefetch
  // without a loading boundary. With Cache Components, Next.js renders layouts
  // for every production prefetch (isRoutePPREnabled), so only dev does.
  const routeTreeOnlyPrefetchShell =
    options.pprFallbackShell === undefined &&
    (options.pprRuntime === undefined || !options.isProduction);
  // Next.js renders a navigation's whole tree under Cache Components in
  // development, for its instant validation, unless the request bypasses its
  // caches (isBypassingCachesInDev: draft mode, or `Cache-Control: no-cache`).
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/app-render/app-render.tsx
  const usesFullTreeForNavigation =
    options.pprRuntime !== undefined &&
    !options.isProduction &&
    !isDraftMode &&
    options.request.headers.get("cache-control") !== "no-cache";
  const resolveRenderCacheability = (isRenderStaticEligible: boolean) => {
    // A render that may be stored, and so must not let the request's query
    // reach its output unless it turns out dynamic. The Workers Cache deploy
    // probe renders this way too, so its manifest matches the runtime. A
    // cacheComponents page is stored under the same key, so it's gated too.
    // Only the build's PPR fallback shell renders follow their own model.
    const isCacheCandidate =
      isCacheEligibleRender &&
      isRenderStaticEligible &&
      options.pprFallbackShell === undefined &&
      !isNeverStoredPath;
    // A render that can never be stored and, in production, is never sent
    // with static cache headers. Only it may skip the layouts a navigation's
    // client holds. A path the Workers Cache manifest gives no state is never
    // stored either.
    const isUncacheableRender =
      (isNeverStoredPath || !(isCacheEligibleRender && isRenderStaticEligible)) &&
      routeTreeOnlyPrefetchShell;
    // A navigation names the layouts it holds, so a render that's never
    // stored can leave them out, as Next.js renders only below where a
    // navigation diverges. A stored payload stays whole for every client that
    // reads it. Below a held layout without `children`, a slot also gets the
    // metadata outlet Next.js hands to the render's first segments, which
    // only surfaces a head error, so such a route reads them in either case.
    // Its render then leaves out the layouts the client holds, so that
    // payload is never stored either.
    const rendersForNavigationClient =
      options.isRscRequest &&
      (options.renderMode ?? APP_RSC_RENDER_MODE_NAVIGATION) === APP_RSC_RENDER_MODE_NAVIGATION &&
      options.interceptionContext === null &&
      options.isProgressiveActionRender !== true;
    // The client names what it holds in its router state tree, as Next.js's
    // does: the layouts above the first node that changed or carries the
    // `refetch` marker (resolveHeldLayoutIds). Next.js applies that walk to
    // a render, never to a stored entry it serves (app-page-runtime.ts,
    // v16.4.6, 2283-2294), so a stored payload stays whole.
    const heldLayouts = rendersForNavigationClient
      ? resolveHeldLayoutIds(
          options.request.headers.get(NEXT_ROUTER_STATE_TREE_HEADER),
          route,
          options.params,
        )
      : null;
    // A dynamic-on-hover prefetch (a full prefetch, not a segment one) marks
    // what its segment cache holds the same way. Like Next.js's dynamic
    // request, which renders only the segments the segment cache misses
    // (test/e2e/app-dir/segment-cache/dynamic-on-hover), its render leaves
    // them out, and is then never stored (app-page-render.ts,
    // isPartialPayload). A stored entry still answers it whole.
    const prefetchHeldLayouts =
      !usesFullTreeForNavigation &&
      options.request.headers.get(NEXT_ROUTER_PREFETCH_HEADER) === "1" &&
      !options.request.headers.has(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER)
        ? heldLayouts
        : null;
    const mountedLayouts =
      isUncacheableRender || (route.childrenSlot?.omitted === true && !usesFullTreeForNavigation)
        ? heldLayouts
        : prefetchHeldLayouts;
    return {
      isCacheCandidate,
      // The wiring leaves the named layouts out only of a render that's never
      // stored, which a render that leaves one out never is.
      isUncacheableRender: isUncacheableRender || prefetchHeldLayouts !== null,
      mountedLayouts,
    };
  };
  let { isCacheCandidate, isUncacheableRender, mountedLayouts } =
    resolveRenderCacheability(isStaticEligible);
  // The request's read of its own shell, which serving the shell and producing
  // it after a dynamic render reuse instead of reading it again. The page read
  // fills it when it reads where the shell is stored.
  const pprOwnShellRead: AppPagePprOwnShellRead = {};
  if (shouldReadCache && (isStaticEligible || isEveryParamCacheCandidate)) {
    traceOperation = resolveAppPageTraceOperation({
      hasRequestSearchParams,
      isDynamicError,
      isForceStatic,
      isKnownPrerenderedRoute: options.renderedConcreteUrlPaths !== undefined,
      isPrerender,
    });
    const { readAppPageCacheResponse } = await loadAppPageCache();
    const reportedSsrRevalidationErrors = new Set<unknown>();
    let revalidationRscErrorTracker: ReturnType<typeof createAppPageRscErrorTracker> | null = null;
    // The route, params and intercept a render for this request's cache entry
    // uses. A hit sends the same navigation params a fresh render would.
    const resolveCacheRenderTarget = async () => {
      const revalidationTarget = await resolveAppPageInterceptionRerenderTarget({
        cleanPathname: options.cleanPathname,
        currentParams: options.params,
        currentRoute: route,
        findIntercept: options.findIntercept,
        getRouteParamNames(sourceRoute) {
          return sourceRoute.params;
        },
        getSourceRoute(sourceRouteIndex) {
          return options.getSourceRoute(sourceRouteIndex);
        },
        interceptState: options.interceptState,
        isRscRequest: options.isRscRequest,
        toInterceptOpts(intercept) {
          return toInterceptOptions(options.interceptionContext, intercept);
        },
      });
      // Hydrate the (possibly different) source route before reading its
      // slots for navigation params and its page module for fetch-cache-mode
      // resolution.
      await options.ensureRouteLoaded?.(revalidationTarget.route, revalidationTarget.interceptOpts);
      // Use the full navigationParams (not narrowed params) as the base so
      // interception-specific extras from a source-route intercept survive
      // the slot param merge.  resolveAppPageNavigationParams preserves all
      // base keys and overlays active slot params on top; when narrowed
      // params were used here, non-slot extras were silently dropped.
      const mergedNavigationParams = resolveAppPageNavigationParams(
        revalidationTarget.route,
        revalidationTarget.navigationParams,
        options.cleanPathname,
        revalidationTarget.interceptOpts,
      );
      revalidationTarget.navigationParams = mergedNavigationParams;
      return revalidationTarget;
    };
    const cachedPageResponse = await readAppPageCacheResponse({
      cleanPathname: options.cleanPathname,
      clearRequestContext: options.clearRequestContext,
      conditionalRequest: readAppPageConditionalRequest(options.request),
      hasRequestSearchParams,
      isEdgeRuntime: options.isEdgeRuntime,
      isRoutePPREnabled: options.pprRuntime !== undefined,
      isRscRequest: options.isRscRequest,
      isrDebug: options.isrDebug,
      isrGet: options.isrGet,
      isrHtmlKey: options.isrHtmlKey,
      isrRscKey: options.isrRscKey,
      isrSet: options.isrSet,
      collectSegmentData: resolveEntrySegmentDataCollector(options),
      interceptionContext: options.interceptionContext,
      interceptionId,
      middlewareHeaders: options.middlewareContext.headers,
      middlewareStatus: options.middlewareContext.status,
      mountedSlotsHeader: options.mountedSlotsHeader,
      // A path's own shell is stored under its page's keys, as Next.js stores
      // a path's prerender, so the page read finds it too when it reads the
      // data cache.
      onPageEntryRead:
        options.pprRuntime !== undefined && options.isrGetReadsFallbackShells === true
          ? (cached) => {
              pprOwnShellRead.cached = cached;
            }
          : undefined,
      async resolveParams() {
        return (await resolveCacheRenderTarget()).navigationParams;
      },
      renderedPathAndSearch: options.renderedPathAndSearch,
      renderMode: options.renderMode,
      rewriteTargetKey: options.isrRewriteTargetKey,
      expireSeconds: options.expireSeconds,
      revalidateSeconds: resolveAppPageCacheReadRevalidateSeconds({
        isDynamicError,
        isForceStatic,
        revalidateSeconds: currentRevalidateSeconds,
      }),
      isDynamicRscRequest,
      renderFreshPageForCache: async ({ renderDocument }) => {
        const revalidationTarget = await resolveCacheRenderTarget();
        // An interception regenerates as its own route, under its own config.
        const revalidationInterceptConfig = revalidationTarget.interceptOpts
          ? resolveAppPageInterceptSegmentConfig(
              revalidationTarget.route,
              revalidationTarget.interceptOpts,
            )
          : null;
        if (options.pprRuntime && !isEnsureStaticNavigation && revalidationTarget.route === route) {
          // A regeneration fills the path's missing shells, as a stored miss
          // does, but a failure to find them doesn't fail the page.
          await options.pprRuntime
            .produceMissingShells(options, currentRevalidateSeconds)
            .catch((error: unknown) => {
              console.error("[vinext] ISR fallback shell discovery error:", error);
            });
        }

        const revalidationDynamicConfig = revalidationInterceptConfig
          ? revalidationInterceptConfig.dynamicConfig
          : (options.resolveRouteDynamicConfig?.(revalidationTarget.route) ??
            (revalidationTarget.route === route ? dynamicConfig : undefined));
        // An interception of the matched route already seeded this request's
        // revalidate from its own config, so its regeneration reuses that seed.
        const revalidationConfigRevalidateSeconds = revalidationInterceptConfig
          ? revalidationTarget.route === route
            ? currentRevalidateSeconds
            : revalidationInterceptConfig.revalidateSeconds
          : (options.resolveRouteRevalidateSeconds?.(revalidationTarget.route) ??
            (revalidationTarget.route === route ? currentRevalidateSeconds : null));
        // A stale entry intercepted from another route regenerates as that
        // interception, so the entry takes the interception's revalidate, not
        // the matched route's read seed. A static interception without one
        // keeps `revalidate = false`.
        const revalidationRouteRevalidateSeconds =
          revalidationTarget.route === route
            ? undefined
            : (revalidationConfigRevalidateSeconds ??
              (revalidationDynamicConfig === "force-static" ||
              revalidationDynamicConfig === "error" ||
              (options.isProduction &&
                options.pprRuntime === undefined &&
                (revalidationInterceptConfig?.isStaticEligible ??
                  options.resolveRouteStaticEligible(revalidationTarget.route)))
                ? Infinity
                : null));
        const revalidationRootParams =
          resolveAppPageInterceptionSourceRootParams(
            revalidationTarget.route,
            revalidationTarget.params,
            revalidationTarget.interceptOpts,
          ) ?? options.rootParams;
        const revalidationRouteHead: RouteHeadRef = {
          observeSearchParams: revalidationDynamicConfig !== "force-static",
          searchParams: new URLSearchParams(),
          streamMetadata: false,
          value: null,
        };
        return runAppPageRevalidationContext(
          {
            cleanPathname: options.cleanPathname,
            displayPathname: options.displayPathname,
            currentFetchCacheMode: revalidationInterceptConfig
              ? revalidationInterceptConfig.fetchCacheMode
              : (options.resolveRouteFetchCacheMode?.(revalidationTarget.route) ??
                (revalidationTarget.route === route ? (options.fetchCache ?? null) : null)),
            currentFetchRevalidate: revalidationConfigRevalidateSeconds,
            draftModeSecret: options.draftModeSecret,
            dynamicConfig: revalidationDynamicConfig,
            params: revalidationTarget.navigationParams,
            rootParams: revalidationRootParams,
            routePattern: revalidationTarget.route.pattern,
            routeSegments: revalidationTarget.route.routeSegments,
            setNavigationContext: options.setNavigationContext,
          },
          async () => {
            const { renderAppPageCacheArtifacts } = await loadAppPageCacheRender();
            const revalidatedElement = await options.buildPageElement(
              revalidationTarget.route,
              revalidationTarget.params,
              revalidationTarget.interceptOpts,
              new URLSearchParams(),
              {
                isForceStatic: revalidationDynamicConfig === "force-static",
                observeMetadataSearchParamsAccess: revalidationDynamicConfig !== "force-static",
                observePageSearchParamsAccess: revalidationDynamicConfig !== "force-static",
                // A stale loading shell regenerates in the shape it was stored.
                routeTreeOnlyPrefetchShell,
                // As in Next.js, a regeneration streams metadata as the
                // request that triggered it does, into the <head> of a
                // document it renders whole.
                serveStreamingMetadata: placeGeneratedMetadataInBody,
                placeStreamedMetadataInHead: true,
                onHeadPrepared(head) {
                  revalidationRouteHead.value = head;
                },
              },
            );
            const baseRevalidatedOnError = options.createRscOnErrorHandler(
              options.cleanPathname,
              revalidationTarget.route.pattern,
              { revalidateReason: "stale" },
            );
            const baseRevalidatedOnSsrError = options.createRscOnErrorHandler(
              options.cleanPathname,
              revalidationTarget.route.pattern,
              { renderSource: "server-rendering", revalidateReason: "stale" },
            );
            const rscErrorTracker = createAppPageRscErrorTracker(baseRevalidatedOnError);
            revalidationRscErrorTracker = rscErrorTracker;
            // No inner runWithFetchDedupe here: this renderFn is already
            // wrapped in runWithFetchDedupe by runAppPageRevalidationContext.
            const rendered = await renderAppPageCacheArtifacts({
              basePath: options.basePath,
              captureRscData: true,
              cleanPathname: options.cleanPathname,
              clientTraceMetadata: options.clientTraceMetadata,
              element: revalidatedElement,
              getFontLinks: options.getFontLinks,
              getFontPreloads: options.getFontPreloads,
              getFontStyles: options.getFontStyles,
              getNavigationContext: options.getNavigationContext,
              loadSsrHandler: options.loadSsrHandler,
              mountedSlotsHeader: options.mountedSlotsHeader,
              // As in a request render, a stored document that streams a
              // special error a boundary caught carries `self.__next_f`.
              mirrorNextFlight: () => rscErrorTracker.getCapturedSpecialError() !== null,
              navigationParams: revalidationTarget.navigationParams,
              isCapturedRscError: rscErrorTracker.isCapturedError,
              isStaticGenerationRscError: rscErrorTracker.isStaticGenerationError,
              onError: rscErrorTracker.onRenderError,
              onSsrError(error) {
                reportedSsrRevalidationErrors.add(error);
                return baseRevalidatedOnSsrError(error, undefined, undefined);
              },
              reactMaxHeadersLength: options.reactMaxHeadersLength,
              // A regeneration of an RSC variant's entry alone needs no
              // document for its shell's special error.
              resolveCaughtNotFoundBoundaries: renderDocument
                ? (error, countPageRejections) =>
                    resolveAppPageCaughtAccessBoundaries(
                      error,
                      rscErrorTracker.getCapturedAccessFallbackErrors(),
                      {
                        catchesRouteSignals: catchesAppPageRouteSignals(revalidationTarget.route),
                        countPageRejections,
                      },
                    )
                : undefined,
              async renderShellSpecialError(error, caughtDocument) {
                const specialError = resolveAppPageShellSpecialError(
                  error,
                  rscErrorTracker.getCapturedSpecialErrors(error),
                );
                // generateMetadata()'s special error rejects the shell only
                // when the triggering request blocks on metadata, as an
                // html-limited bot does, and is then stored like the page's.
                if (!specialError) return null;
                // An RSC request's generateMetadata() special error would leave
                // its status beside a document that the request's user agent
                // didn't decide, so the previous entry is kept.
                if (options.isRscRequest && specialError.fromMetadata === true) return null;
                if (renderDocument && caughtDocument) {
                  return {
                    headers: resolveAppPageSpecialErrorStoredHeaders(
                      specialError,
                      options.basePath,
                    ),
                    html: caughtDocument.html,
                    linkHeader: caughtDocument.linkHeader,
                    status: specialError.statusCode,
                  };
                }
                // A regeneration of an RSC variant's entry alone needs no
                // document. The special error's own document renders as the
                // triggering request does, so an RSC request stores its RSC
                // entry alone and leaves the document to an HTML request.
                if (!renderDocument || options.isRscRequest) {
                  return {
                    headers: resolveAppPageSpecialErrorStoredHeaders(
                      specialError,
                      options.basePath,
                    ),
                    html: "",
                    status: specialError.statusCode,
                  };
                }
                // The fallback boundaries are resolved for the matched route.
                if (revalidationTarget.route !== route) return null;
                const document = await renderPageSpecialError(
                  {
                    ...options,
                    params: revalidationTarget.params,
                    route: resolveRenderedRoute(route, revalidationTarget.interceptOpts),
                  },
                  specialError,
                  false,
                  revalidationTarget.interceptOpts,
                  true,
                  undefined,
                  revalidationRouteHead,
                );
                // As on a miss, only the special error's own document is stored.
                if (document.status !== specialError.statusCode) return null;
                return {
                  headers: resolveAppPageSpecialErrorStoredHeaders(specialError, options.basePath),
                  html: await document.text(),
                  // Only the renderer's own Link, as on a miss: middleware's is
                  // merged again on replay.
                  linkHeader: getFrameworkLinkHeader(document.headers) ?? undefined,
                  status: specialError.statusCode,
                };
              },
              renderToReadableStream: options.renderToReadableStream,
              rootParams: revalidationRootParams,
              route: revalidationTarget.route,
              waitForAllReady: true,
              isForceStatic: revalidationDynamicConfig === "force-static",
            });
            options.clearRequestContext();
            return {
              headers: rendered.headers,
              html: rendered.html,
              htmlRenderObservation: rendered.htmlRenderObservation,
              linkHeader: rendered.linkHeader,
              rscData: rendered.rscData!,
              rscRenderObservation: rendered.rscRenderObservation!,
              tags: rendered.tags,
              cacheControl: rendered.cacheControl,
              reportedError: rendered.reportedError,
              revalidateSeconds: revalidationRouteRevalidateSeconds,
              status: rendered.status,
              usedDynamicApi: rendered.usedDynamicApi,
            };
          },
        );
      },
      scheduleBackgroundRegeneration(key, renderFn) {
        options.scheduleBackgroundRegeneration(key, renderFn, {
          routerKind: "App Router",
          routePath: route.pattern,
          routeType: "render",
          shouldReport: (error) =>
            !reportedSsrRevalidationErrors.has(error) &&
            !revalidationRscErrorTracker?.isCapturedError(error),
        });
      },
    });
    if (cachedPageResponse) {
      return cachedPageResponse;
    }
  }

  // Next.js renders an unlisted param on demand in draft mode.
  // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/templates/app-page.ts
  // A parameter matching admission already decided this request's params.
  const validatesStaticParams =
    paramMatchingAdmission === null && options.skipStaticParamsValidation !== true && !isDraftMode;
  if (validatesStaticParams) {
    const interceptStaticParams = options.interceptStaticParams;
    const staticParamsCheck = await runStaticParamsCheckDetached(() =>
      checkAppPageRouteDynamicParams(
        interceptStaticParams
          ? {
              ...interceptStaticParams,
              isProduction: options.isProduction,
              isRoutePPREnabled: options.pprRuntime !== undefined,
              pathname: options.cleanPathname,
              routePattern: route.pattern,
            }
          : {
              confirmEveryParamGenerated: isEveryParamCacheCandidate,
              dynamicConfig,
              dynamicParamsConfig: options.dynamicParamsConfig,
              fetchCache: options.fetchCache,
              routeSegments: route.routeSegments,
              generateStaticParams: options.generateStaticParams,
              hasGenerateStaticParams: options.hasGenerateStaticParams,
              isDynamicRoute: route.isDynamic,
              isProduction: options.isProduction,
              isRoutePPREnabled: options.pprRuntime !== undefined,
              isStaticGenerationEdgeRuntime: options.isStaticGenerationEdgeRuntime === true,
              params: options.staticParamsValidationParams ?? options.params,
              pathname: options.cleanPathname,
              revalidateSeconds: options.revalidateSeconds,
              rootParamNames: route.rootParamNames ?? [],
              routePattern: route.pattern,
            },
      ),
    );
    const dynamicParamsResponse = staticParamsCheck.response;
    if (dynamicParamsResponse) {
      // Next.js rejects a generated-param miss while routing, so it renders
      // the root not-found as if no route matched. None of this route's
      // layouts or generateMetadata may run with the rejected params. The
      // plain response remains a defensive fallback if boundary rendering is
      // unavailable.
      // Undo this route's config too: its fetch defaults, and the static
      // headers context and search params of force-static / dynamic = "error".
      const navigationContext = options.getNavigationContext();
      if (navigationContext) {
        options.setNavigationContext({
          ...navigationContext,
          params: {},
          searchParams: options.searchParams,
        });
      }
      setRootParams(null);
      setHeadersContext(requestHeadersContext);
      setCurrentFetchSoftTags([]);
      setCurrentFetchCacheMode(null);
      setCurrentFetchRevalidate(null);
      setCurrentForceDynamicFetchDefault(false);
      // Routing discards this response, so it marks nothing for the request.
      if (options.resumeRoutingAfterMiss?.()) return new Response(null, { status: 404 });
      const renderedNotFound = await options.renderHttpAccessFallbackPage(
        404,
        { matchedParams: {}, routeMiss: true },
        options.middlewareContext,
      );
      const cachePolicy = {
        dynamicStaleTimeSeconds: options.dynamicStaleTimeSeconds,
        isDraftMode,
        isDynamicError,
        isForceDynamic,
        isForceStatic,
        isPrerender,
        isProduction: options.isProduction,
        isProgressiveActionRender: options.isProgressiveActionRender === true,
        isRscRequest: options.isRscRequest,
        isStaticEligible,
        middlewareContext: options.middlewareContext,
        peekDynamicUsage,
        revalidateSeconds: currentRevalidateSeconds,
        scriptNonce: options.scriptNonce,
      };
      if (renderedNotFound) {
        return markRouteMissResponse(
          applyIneligibleRouteCachePolicy(renderedNotFound, cachePolicy),
        );
      }
      options.clearRequestContext();
      return markRouteMissResponse(
        applyIneligibleRouteCachePolicy(dynamicParamsResponse, cachePolicy),
      );
    }
    if (isEveryParamCacheCandidate) {
      if (staticParamsCheck.generatesEveryParam) {
        isStaticEligible = true;
        ({ isCacheCandidate, isUncacheableRender, mountedLayouts } =
          resolveRenderCacheability(true));
      } else if (isRouteCacheabilityProbe()) {
        markRouteCacheabilityPatternDynamic("route is not statically generated");
      }
    }
  }

  // A request recomputing a data entry renders whole, so a cached function or
  // fetch the shell holds runs. It still asks generateStaticParams as
  // `tryServe` would, so a cached fetch the generator reads runs too, unless
  // the `dynamicParams = false` check above already asked it: the route's own
  // check, not an interception's, which asks its own generators, nor an edge
  // route's, which asks none.
  if (
    options.pprRuntime &&
    options.regeneratesDataEntry === true &&
    !(
      validatesStaticParams &&
      options.interceptStaticParams === undefined &&
      options.dynamicParamsConfig === false &&
      options.isStaticGenerationEdgeRuntime !== true
    )
  ) {
    await options.pprRuntime.rerunGeneratedStaticParams(
      options,
      currentRevalidateSeconds,
      isDraftMode,
      isForceDynamic,
    );
  }
  // Like Next.js's blocking prerender, a param an `ensureStatic = "navigation"`
  // page didn't generate renders in full and is stored.
  const fallbackShellResult =
    options.pprRuntime && !isEnsureStaticNavigation && options.regeneratesDataEntry !== true
      ? await options.pprRuntime.tryServe(
          filterParamMatchingFallbackShells(options, paramMatchingAdmission),
          currentRevalidateSeconds,
          isDraftMode,
          isForceStatic,
          isForceDynamic,
          pprOwnShellRead,
        )
      : null;
  if (fallbackShellResult instanceof Response) {
    return fallbackShellResult;
  }
  // The stored shell whose prelude this request sends before its holes.
  const pprShellResume = fallbackShellResult ?? undefined;

  // Next.js parses the router state tree header when an RSC request renders
  // the page, not when its response cache serves a stored entry, and skips it
  // for a prefetch with PPR (parseRequestHeaders in app-page-runtime.ts's
  // doRender). An invalid header fails the render. A production RSC request
  // for a route the build generates statically, outside draft mode and not a
  // dynamic RSC request, has its Flight headers stripped first so it renders
  // the static response (app-page-runtime.ts:766-774, `stripFlightHeaders`),
  // so its header is never parsed.
  const rendersStaticFlightResponse =
    options.isProduction &&
    !isDraftMode &&
    !isDynamicRscRequest &&
    resolveAppPageStaticGeneration(route.pattern) === "static";
  if (
    options.isRscRequest &&
    !rendersStaticFlightResponse &&
    !(
      options.pprRuntime !== undefined &&
      options.request.headers.get(NEXT_ROUTER_PREFETCH_HEADER) === "1"
    )
  ) {
    const routerStateError = validateRouterStateTreeHeader(
      options.request.headers.get(NEXT_ROUTER_STATE_TREE_HEADER),
    );
    if (routerStateError) {
      options.createRscOnErrorHandler(options.cleanPathname, route.pattern)(
        routerStateError,
        undefined,
        undefined,
      );
      options.clearRequestContext();
      return applyIneligibleRouteCachePolicy(
        new Response("Internal Server Error", { status: 500 }),
        {
          isDraftMode,
          isDynamicError,
          isForceDynamic,
          isForceStatic,
          isPrerender,
          isProduction: options.isProduction,
          isProgressiveActionRender: options.isProgressiveActionRender === true,
          isRscRequest: options.isRscRequest,
          isStaticEligible,
          middlewareContext: options.middlewareContext,
          peekDynamicUsage,
          revalidateSeconds: currentRevalidateSeconds,
          scriptNonce: options.scriptNonce,
        },
      );
    }
  }

  let interceptConfig: AppPageInterceptSegmentConfig | null = null;
  // Whether the intercepted response's render is force-dynamic or
  // revalidate = 0, from the config activated for it.
  let isInterceptKnownDynamic = false;
  // Whether it is force-static or dynamic = "error", so its render can't read
  // the request.
  let isInterceptRequestIndependent = false;
  // The head the page's render prepared, for its special-error fallback.
  const renderedRouteHead: RouteHeadRef = {
    observeSearchParams: !isForceStatic,
    searchParams: pageSearchParams,
    streamMetadata: placeGeneratedMetadataInBody && options.renderWholeDocument !== true,
    value: null,
  };
  const onHeadPrepared = (head: AppPagePreparedRouteHead) => {
    renderedRouteHead.value = head;
  };
  let interceptPageHasNoDefaultExport = false;
  const interceptResult = await resolveAppPageIntercept<
    TRoute,
    unknown,
    AppPageDispatchInterceptOptions,
    AppPageElement
  >({
    async buildPageElement(interceptRoute, interceptParams, interceptOpts, interceptSearchParams) {
      if (rendersInterceptPageWithoutDefaultExport(interceptOpts)) {
        interceptPageHasNoDefaultExport = true;
        return null;
      }
      // Deliberately no save/restore around buildPageElement: when this
      // callback runs, resolveAppPageIntercept returns the intercept response
      // directly and the dispatch never falls through to the original route.
      // The intercept route's fetch defaults must also stay active past this
      // call — its server components fetch lazily during the
      // renderToReadableStream in renderInterceptResponse below.
      interceptConfig ??= resolveAppPageInterceptSegmentConfig(interceptRoute, interceptOpts!);
      const interceptDynamicConfig = interceptConfig.dynamicConfig;
      if (interceptDynamicConfig === "force-static" || interceptDynamicConfig === "error") {
        const { createStaticGenerationHeadersContext } = await loadAppStaticGeneration();
        setHeadersContext(
          createStaticGenerationHeadersContext({
            draftModeEnabled: isDraftMode,
            draftModeSecret: options.draftModeSecret,
            dynamicConfig: interceptDynamicConfig,
            routeKind: "page",
            routePattern: interceptRoute.pattern,
          }),
        );
      } else {
        setHeadersContext(requestHeadersContext);
      }
      isInterceptKnownDynamic =
        interceptDynamicConfig === "force-dynamic" || interceptConfig.revalidateSeconds === 0;
      isInterceptRequestIndependent =
        interceptDynamicConfig === "force-static" || interceptDynamicConfig === "error";
      setCurrentFetchCacheMode(interceptConfig.fetchCacheMode);
      setCurrentFetchRevalidate(interceptConfig.revalidateSeconds);
      setCurrentForceDynamicFetchDefault(interceptDynamicConfig === "force-dynamic");
      const interceptRootParams = resolveAppPageInterceptionSourceRootParams(
        interceptRoute,
        interceptParams,
        interceptOpts,
      );
      if (interceptRootParams) setRootParams(interceptRootParams);
      return options.buildPageElement(
        interceptRoute,
        interceptParams,
        interceptOpts,
        interceptSearchParams,
        {
          isForceStatic: interceptDynamicConfig === "force-static",
          observeMetadataSearchParamsAccess: interceptDynamicConfig !== "force-static",
          observePageSearchParamsAccess: interceptDynamicConfig !== "force-static",
          isUncacheableRender,
          routeTreeOnlyPrefetchShell,
          serveStreamingMetadata: placeGeneratedMetadataInBody,
          placeStreamedMetadataInHead: options.renderWholeDocument === true,
          onHeadPrepared,
        },
      );
    },
    cleanPathname: options.cleanPathname,
    currentRoute: route,
    findIntercept(pathname) {
      return options.findIntercept(pathname);
    },
    getRouteParamNames(sourceRoute) {
      return sourceRoute.params;
    },
    getSourceRoute(sourceRouteIndex) {
      return options.getSourceRoute(sourceRouteIndex);
    },
    interceptState: options.interceptState,
    isRscRequest: options.isRscRequest,
    resolveNavigationParams(sourceRoute, navigationParams, pathname, interceptOpts) {
      return resolveAppPageNavigationParams(sourceRoute, navigationParams, pathname, interceptOpts);
    },
    renderInterceptResponse(sourceRoute, interceptElement, navigationParams) {
      if (interceptPageHasNoDefaultExport) return respondWithoutPageDefaultExport();
      const interceptOnError = options.createRscOnErrorHandler(
        options.cleanPathname,
        sourceRoute.pattern,
      );
      // No inner runWithFetchDedupe here: dispatchAppPage already activated
      // dedupe at line 294, and this callback runs inside dispatchAppPageInner.
      const interceptStream = options.renderToReadableStream(interceptElement, {
        onError: interceptOnError,
      });
      const interceptHeaders = new Headers({
        "Content-Type": VINEXT_RSC_CONTENT_TYPE,
        Vary: VINEXT_RSC_VARY_HEADER,
      });
      // The client reads useParams() from this header, as for any page, so
      // the intercepted target's params reach it, not just the source's.
      if (Object.keys(navigationParams).length > 0) {
        interceptHeaders.set(
          VINEXT_PARAMS_HEADER,
          encodeURIComponent(JSON.stringify(navigationParams)),
        );
      }
      // This response renders the interception, so it takes the interception's
      // cacheability and dynamic config, not the matched target's. One that
      // can't be static, a render known dynamic before it starts, or a
      // draft-mode request is never cacheable, like a page's own render. In
      // production, so is any other interception that can read the request:
      // this response is never stored and can still reach a dynamic API as it
      // streams. Middleware's policy still wins, merged after, as in the RSC
      // builder.
      const isInterceptStaticEligible =
        options.pprRuntime !== undefined || interceptConfig?.isStaticEligible === true;
      if (
        !isInterceptStaticEligible ||
        isDraftMode ||
        isInterceptKnownDynamic ||
        (options.isProduction && !isInterceptRequestIndependent)
      ) {
        interceptHeaders.set("Cache-Control", resolveUncacheableCacheControl(options.isProduction));
      }
      mergeMiddlewareResponseHeaders(interceptHeaders, options.middlewareContext.headers);
      applyRscCompatibilityIdHeader(interceptHeaders);
      applyRscDeploymentIdHeader(interceptHeaders);
      return new Response(interceptStream, {
        status: options.middlewareContext.status ?? 200,
        headers: interceptHeaders,
      });
    },
    async resolveSearchParams(sourceRoute, searchParams, interceptOpts) {
      await options.ensureRouteLoaded?.(sourceRoute, interceptOpts);
      interceptConfig = resolveAppPageInterceptSegmentConfig(sourceRoute, interceptOpts);
      return interceptConfig.dynamicConfig === "force-static"
        ? new URLSearchParams()
        : searchParams;
    },
    searchParams: options.searchParams,
    setNavigationContext: options.setNavigationContext,
    toInterceptOpts(intercept) {
      return toInterceptOptions(options.interceptionContext, intercept);
    },
  });
  if (interceptResult.response) {
    return interceptResult.response;
  }
  if (
    answersWithoutPageDefaultExport &&
    rendersInterceptPageWithoutDefaultExport(interceptResult.interceptOpts)
  ) {
    return respondWithoutPageDefaultExport();
  }

  // A route that renders as an interception's source renders under the
  // source's params and root params, and so do its error page and the
  // fallbacks of its special errors.
  const renderParams = interceptResult.params ?? options.params;
  const sourceRootParams = resolveAppPageInterceptionSourceRootParams(
    route,
    renderParams,
    interceptResult.interceptOpts,
  );
  if (sourceRootParams) setRootParams(sourceRootParams);
  const renderRootParams = sourceRootParams ?? options.rootParams;
  const renderedRoute = resolveRenderedRoute(route, interceptResult.interceptOpts);
  const specialErrorOptions =
    renderParams === options.params && renderedRoute === route
      ? options
      : { ...options, params: renderParams, route: renderedRoute };
  // Whether building the page threw an error that fails its render.
  let pageBuildFailed = false;
  const buildCurrentPageElement = () =>
    buildAppPageElement({
      buildPageElement() {
        // Each render owns its head. A PPR fallback shell's warm-up render
        // runs first and is discarded, so the final render's fallback must
        // never reuse the warm-up's head promises.
        renderedRouteHead.value = null;
        if (options.actionFailed) {
          throw options.actionError;
        }
        return options.buildPageElement(
          route,
          renderParams,
          interceptResult.interceptOpts,
          pageSearchParams,
          {
            isForceStatic,
            observeMetadataSearchParamsAccess: !isForceStatic,
            observePageSearchParamsAccess: !isForceStatic,
            isUncacheableRender,
            routeTreeOnlyPrefetchShell,
            // An intercepted render keeps every layout its interception wraps.
            mountedLayouts: interceptResult.interceptOpts ? null : mountedLayouts,
            usesFullTreeForNavigation,
            serveStreamingMetadata: placeGeneratedMetadataInBody,
            placeStreamedMetadataInHead: options.renderWholeDocument === true,
            onHeadPrepared,
          },
        );
      },
      async renderErrorBoundaryPage(buildError) {
        // As in `next build`, an error building a page Next.js prerenders fails
        // its prerender, unless the page turned dynamic first. It fails an
        // on-demand revalidation too, whose page without PPR Next.js fails
        // anyway once it turned dynamic.
        const failsBuild = isStaticEligible && isPrerenderBuildFailingError(buildError);
        const turnedDynamic = peekDynamicUsage() || isRenderDynamicLatched();
        pageBuildFailed = failsBuild && (options.pprRuntime === undefined || !turnedDynamic);
        const response = await options.renderErrorBoundaryPage(
          buildError,
          undefined,
          renderParams,
          renderedRoute,
          options.isEdgeRuntime,
        );
        return response && process.env.VINEXT_PRERENDER === "1" && failsBuild && !turnedDynamic
          ? markPrerenderRenderError(response, false, buildError)
          : response;
      },
      renderSpecialError(specialError) {
        return renderPageSpecialError(
          specialErrorOptions,
          specialError,
          serveStreamingMetadata,
          interceptResult.interceptOpts,
          false,
          undefined,
          renderedRouteHead,
        );
      },
      resolveSpecialError: resolveAppPageSpecialError,
    });

  const fallbackShellState = options.pprRuntime?.getState() ?? null;
  if (fallbackShellState && isPrerender && !options.isRscRequest) {
    // The shell's resume data cache: every cache entry its renders read or wrote.
    const resumeDataCache = createResumeDataCache();
    _setResumeDataCacheCollector(resumeDataCache);
    // Its entries replay at any age, so while the shell renders, a stale cache
    // entry refreshes first, like Next.js (see shouldRevalidateStaleCacheEntryInForeground).
    const warmupBuildResult = await buildCurrentPageElement();
    if (warmupBuildResult.response) {
      return warmupBuildResult.response;
    }
    await options.pprRuntime!.warm({
      element: warmupBuildResult.element,
      onError: options.createRscOnErrorHandler(options.cleanPathname, route.pattern),
      renderToReadableStream: options.renderToReadableStream,
      state: fallbackShellState,
    });
    discardAppPageRenderState();
    // Like Next.js, the final render reads what the warmup collected instead of
    // running it again.
    _setResumeDataCacheSeed(resumeDataCache);
  } else if (options.pprRuntime && process.env.VINEXT_PRERENDER === "1" && !options.isRscRequest) {
    // Like Next.js, a Cache Components prerender renders the page once
    // prospectively first, and ignores what that render throws.
    await runAppPageProspectiveRender({
      async buildElement() {
        const prospectiveBuildResult = await buildCurrentPageElement();
        if (prospectiveBuildResult.response) {
          // A page that fails to build here builds again for the final
          // render, which decides; this attempt's failure is ignored.
          pageBuildFailed = false;
          await prospectiveBuildResult.response.body?.cancel().catch(() => {});
          return null;
        }
        return prospectiveBuildResult.element;
      },
      renderToReadableStream: options.renderToReadableStream,
      routePattern: route.pattern,
      runtime: options.pprRuntime,
    });
  }

  const navigationParams = resolveAppPageNavigationParams(
    route,
    interceptResult.navigationParams ?? options.params,
    options.cleanPathname,
    interceptResult.interceptOpts,
  );
  const activeFallbackShellState = options.pprRuntime?.getState() ?? null;
  const pprFallbackShellSignal = activeFallbackShellState?.abortController.signal;
  const pprFallbackShellReactSignal = activeFallbackShellState?.reactAbortController.signal;
  const isSpeculativePrerender =
    isPrerender && options.request.headers.get(VINEXT_PRERENDER_SPECULATIVE_HEADER) === "1";
  const requestCacheLife = _captureRequestScopedCacheLifeAccessors();
  // Next.js's ResponseCache awaits an on-demand revalidation's writes before
  // it answers, so `await res.revalidate()` resolves once the entry is stored.
  const onDemandCacheWrites: Promise<void>[] | null = isOnDemandRevalidate ? [] : null;
  const renderFailedRef: { value: (() => boolean) | null } = { value: null };

  // Like Next.js, which prerenders a path's shell, a page that rendered
  // dynamically gets one for later requests to resume. A response middleware
  // gave another status isn't the page's.
  // An `ensureStatic = "navigation"` page has no shell to resume: rendering
  // dynamically breaks its contract, which Next.js's prerender rejects.
  const produceConcreteShell = isEnsureStaticNavigation
    ? () => {
        console.error(createNonPrerenderableBodyErrorInStaticRoute(route.pattern));
      }
    : options.pprRuntime &&
        !pprShellResume &&
        options.regeneratesDataEntry !== true &&
        (options.middlewareContext.status ?? 200) === 200
      ? () =>
          options.pprRuntime!.produceConcreteShell(
            options,
            currentRevalidateSeconds,
            isDraftMode,
            isForceDynamic,
            pprOwnShellRead,
          )
      : undefined;
  // Next.js stores a static page only from a render it completes before it
  // answers (a build or on-demand prerender, which an HTML-limited bot and a
  // browser trigger alike), so a stored page has its generated metadata in
  // <head> for everyone. vinext streams the miss a visitor waits on, which puts
  // dynamic metadata in <body>; storing that document would serve it to bots
  // until it regenerates, which with `revalidate = false` is never
  // (cloudflare/vinext#3764). So its document isn't stored: a background render
  // of the whole document stores the page instead, as a regeneration does.
  // Only where this process regenerates; an edge-managed adapter revalidates
  // through the origin itself, so it keeps the streamed document.
  const withRequest = options.withRequest;
  const defersStreamedDocumentWrite =
    options.isProduction &&
    options.pprRuntime === undefined &&
    withRequest !== undefined &&
    isCacheCandidate &&
    !options.isRscRequest &&
    options.renderWholeDocument !== true &&
    !isPrerender &&
    !isOnDemandRevalidate &&
    placeGeneratedMetadataInBody &&
    options.interceptionContext === null &&
    !options.scriptNonce &&
    getCdnCacheAdapter().ownsBackgroundRevalidation;
  const storeWholeDocument = () => {
    const htmlKey = options.isrHtmlKey(options.cleanPathname);
    // A static generation reads no request data, so it gets no visitor's
    // headers, cookies or query.
    const staticUrl = new URL(options.request.url);
    staticUrl.search = "";
    const wholeDocumentOptions = withRequest!({
      formState: null,
      isProgressiveActionRender: false,
      isRscRequest: false,
      renderWholeDocument: true,
      request: new Request(staticUrl),
      scriptNonce: undefined,
      searchParams: new URLSearchParams(),
    });
    options.scheduleBackgroundRegeneration(htmlKey, () =>
      runAppPageRevalidationContext(
        {
          cleanPathname: options.cleanPathname,
          currentFetchCacheMode: options.fetchCache ?? null,
          displayPathname: options.displayPathname,
          draftModeSecret: options.draftModeSecret,
          dynamicConfig,
          params: options.params,
          rootParams: options.rootParams,
          routePattern: route.pattern,
          routeSegments: route.routeSegments,
          setNavigationContext: options.setNavigationContext,
        },
        async () => {
          const response = await dispatchAppPageInner(
            await withResolvedIntercept(wholeDocumentOptions),
          );
          // Its cache writes read their own branches of the render; reading
          // the response settles the render they come from.
          await response.arrayBuffer();
        },
      ),
    );
  };
  const lifecycleIsrSet: DispatchAppPageOptions<TRoute>["isrSet"] = defersStreamedDocumentWrite
    ? (key, ...args) => {
        if (
          renderedRouteHead.value?.metadataPlacement === "body" &&
          key === options.isrHtmlKey(options.cleanPathname)
        ) {
          storeWholeDocument();
          return Promise.resolve();
        }
        return options.isrSet(key, ...args);
      }
    : options.isrSet;
  // The build's classification, which decides whether a MISS waits for its
  // store decision here and for its admission in a CDN adapter.
  const staticGeneration = resolveAppPageStaticGeneration(route.pattern);
  // A production dynamic RSC request streams and is never stored, whatever
  // its route's classification, so a CDN adapter doesn't admit it either.
  const isStreamedDynamicRscRequest =
    isDynamicRscRequest &&
    options.isProduction &&
    !isPrerender &&
    (options.renderMode ?? APP_RSC_RENDER_MODE_NAVIGATION) === APP_RSC_RENDER_MODE_NAVIGATION;
  // Next.js stages that render under Cache Components with
  // `cachedNavigations` (app-render.tsx:3040, v16.4.6), and the initial
  // payload of a document it renders dynamically, so the client caches its
  // static stage while it hydrates (app-render.tsx:3892-4060, 2215-2216). A
  // document resuming a stored shell sends that shell's payload instead. Only
  // a route the build found dynamic: Next.js serves a static one prerendered,
  // and vinext may store a document it renders, which must not carry one
  // render's byte lengths.
  const isDynamicDocumentRender =
    staticGeneration === "dynamic" &&
    !options.isRscRequest &&
    options.isProduction &&
    !isPrerender &&
    options.pprRuntime !== undefined &&
    options.pprFallbackShell === undefined &&
    pprShellResume === undefined;
  const stagesNavigation =
    (isStreamedDynamicRscRequest || isDynamicDocumentRender) &&
    String(process.env.__NEXT_EXPERIMENTAL_CACHED_NAVIGATIONS) === "true" &&
    options.isProgressiveActionRender !== true;
  // Its params the build left to the route's fallback shell for this path
  // resolve after the static stage, as Next.js's `stagedFallbackParams`
  // (app-page-runtime.ts:1680-1705, v16.4.6: none for a prerendered path,
  // else getStagedFallbackParams of the fallback prerender).
  const stagedFallbackParamNames = stagesNavigation
    ? await resolveStagedFallbackParamNames(
        options,
        new Set(Object.keys(options.rootParams ?? {})),
        options.renderedConcreteUrlPaths?.has(options.cleanPathname) === true,
        paramMatchingAdmission?.paramMatching ?? null,
      )
    : [];
  // A Partial Prefetching route's staged render embeds a runtime prefetch of
  // the page (Next.js's `p`, app-render.tsx:1010-1071, v16.4.6), rendered
  // through NavigationRuntime once the navigation is past its stages, so the
  // client caches what it can reuse without another request.
  const partialPrefetching = stagesNavigation && usesPartialPrefetching(route);
  const renderEmbeddedRuntimePrefetch = partialPrefetching
    ? async () => {
        const { serveAppPageRuntimePrefetch } = await loadAppPageStaticShellPrefetch();
        return serveAppPageRuntimePrefetch(options, isDraftMode, "navigation");
      }
    : undefined;
  if (staticGeneration !== undefined) {
    getCdnCacheAdapter().captureStaticGeneration?.(
      staticGeneration === "static" && !isStreamedDynamicRscRequest,
    );
  }
  const lifecycleOptions: Parameters<typeof renderAppPageLifecycle>[0] = {
    basePath: options.basePath,
    staticGeneration,
    bypassInterceptionContextCache: options.bypassInterceptionContextCache,
    catchesRouteSignals: catchesAppPageRouteSignals(route),
    clientTraceMetadata: options.clientTraceMetadata,
    reactMaxHeadersLength: options.reactMaxHeadersLength,
    cleanPathname: options.cleanPathname,
    clearRequestContext: options.clearRequestContext,
    consumeDynamicUsage,
    peekDynamicUsage,
    consumeInvalidDynamicUsageError,
    consumeRenderObservationState: consumeAppPageRenderObservationState,
    conditionalRequest: readAppPageConditionalRequest(options.request),
    createRscOnErrorHandler(pathname, routePath, overrides) {
      return options.createRscOnErrorHandler(pathname, routePath, overrides);
    },
    async prepareElement() {
      const pageBuildResult = await buildCurrentPageElement();
      if (pageBuildResult.response) return { response: pageBuildResult.response };
      options.setNavigationContext({
        pathname: options.displayPathname ?? options.cleanPathname,
        searchParams: pageSearchParams,
        params: navigationParams,
      });
      return { element: pageBuildResult.element };
    },
    getDraftModeCookieHeader,
    getFontLinks: options.getFontLinks,
    getFontPreloads: options.getFontPreloads,
    getFontStyles: options.getFontStyles,
    getNavigationContext: options.getNavigationContext,
    getPageTags() {
      return buildAppPageTags(options.cleanPathname, getCollectedFetchTags(), route.routeSegments);
    },
    getRequestCacheLife() {
      return requestCacheLife.consume();
    },
    peekRequestCacheLife() {
      return requestCacheLife.peek();
    },
    handlerStart: options.handlerStart,
    // Only candidate HTML renders gate searchParams, so their MISS is final.
    omitPendingDynamicCacheState:
      hasRequestSearchParams && !(isCacheCandidate && !options.isRscRequest),
    formState: options.formState ?? null,
    isProgressiveActionRender: options.isProgressiveActionRender === true,
    isDynamicError,
    isDraftMode,
    isForceDynamic,
    isForceStatic,
    isEdgeRuntime: options.isEdgeRuntime === true,
    isStaticEligible,
    isCacheCandidate,
    isPrerender,
    // A prerender, such as the build's or a fallback shell's, still captures
    // its payload, as does a prefetch variant (a static or loading shell),
    // which Next.js answers from its own prerendered segments. Only a
    // production navigation's dynamic render is never stored.
    isDynamicRscRequest: isStreamedDynamicRscRequest,
    stagesNavigation,
    ...(options.onDevShellReplay
      ? {
          devShellValidation: {
            partialPrefetching: usesPartialPrefetching(route),
            onReplay: options.onDevShellReplay,
          },
        }
      : {}),
    stagedFallbackParamNames,
    partialPrefetching,
    renderEmbeddedRuntimePrefetch,
    isRoutePPREnabled: options.pprRuntime !== undefined,
    isSpeculativePrerender,
    // An RSC payload streams either way; only a document waits for SSR.
    renderWholeDocument: options.renderWholeDocument === true && !options.isRscRequest,
    // A Cache Components page whose lifetime is only the static-generation
    // default above sends the one its render's cacheLife gives, as Next.js
    // does (see the option). A request resuming a stored shell streams its
    // holes instead.
    resolvesCacheLifeBeforeHeaders:
      options.pprRuntime !== undefined &&
      pprShellResume === undefined &&
      (options.revalidateSeconds ?? null) === null &&
      currentRevalidateSeconds === Infinity,
    isProduction: options.isProduction,
    isRscRequest: options.isRscRequest,
    traceOperation,
    isrDebug: options.isrDebug,
    isrHtmlKey: options.isrHtmlKey,
    isrRscKey: options.isrRscKey,
    isrSet: lifecycleIsrSet,
    interceptionContext: options.interceptionContext,
    interceptionId,
    expireSeconds: options.expireSeconds,
    loadSsrHandler: options.loadSsrHandler,
    middlewareContext: options.middlewareContext,
    navigationParams,
    params: options.params,
    pprFallbackShellSignal,
    pprFallbackShellReactSignal,
    renderedPathAndSearch: options.renderedPathAndSearch,
    abortPprFallbackShell: activeFallbackShellState
      ? () => {
          options.pprRuntime!.beginFinalRender(activeFallbackShellState);
        }
      : undefined,
    cutOffPprFallbackShell:
      activeFallbackShellState && options.pprRuntime?.cutOffFinalRender
        ? (isComplete) => {
            options.pprRuntime!.cutOffFinalRender!(activeFallbackShellState, isComplete);
          }
        : undefined,
    isPprFallbackShellPartial: activeFallbackShellState
      ? () => activeFallbackShellState.hasDynamicBoundary
      : undefined,
    pprShellResume,
    rootParams: renderRootParams,
    peekRenderObservationState() {
      return {
        dynamicFetches: peekDynamicFetchObservations(),
        requestApis: peekRenderRequestApiUsage(),
      };
    },
    dynamicStaleTimeSeconds: options.dynamicStaleTimeSeconds,
    revalidateSeconds: currentRevalidateSeconds,
    mountedSlotsHeader: options.mountedSlotsHeader,
    renderMode: options.renderMode ?? APP_RSC_RENDER_MODE_NAVIGATION,
    renderErrorBoundaryResponse(renderError, errorOrigin, throwingLayoutIndex) {
      return options.renderErrorBoundaryPage(
        renderError,
        errorOrigin,
        renderParams,
        renderedRoute,
        options.isEdgeRuntime,
        throwingLayoutIndex,
      );
    },
    renderPageSpecialError(specialError, renderOptions) {
      return renderPageSpecialError(
        specialErrorOptions,
        specialError,
        serveStreamingMetadata,
        interceptResult.interceptOpts,
        renderOptions?.isCacheCandidate === true,
        renderOptions?.caughtDocument,
        renderedRouteHead,
      );
    },
    renderToReadableStream: options.renderToReadableStream,
    prerenderToReadableStream: options.prerenderToReadableStream,
    // A page without Cache Components stores its segment responses on its RSC
    // entry (Next's non-PPR prerender and ISR revalidation do the same). With
    // Cache Components they live on the static shell entry instead, and an
    // intercepted render's payload is not the route's own.
    collectSegmentData: resolveEntrySegmentDataCollector(options),
    renderFailedRef,
    routePattern: route.pattern,
    scriptNonce: options.scriptNonce,
    onDynamicRender: produceConcreteShell,
    waitUntil(cachePromise) {
      // The RSC entry's write splits the payload a segment prefetch is
      // waiting on (server/app-segment-prefetch.ts).
      options.segmentDataSink?.arm(cachePromise);
      onDemandCacheWrites?.push(cachePromise);
      getRequestExecutionContext()?.waitUntil(cachePromise);
    },
  };
  // The entry an on-demand revalidation of this request writes.
  const onDemandCacheKey = () =>
    options.isRscRequest
      ? options.isrRscKey(
          options.cleanPathname,
          null,
          options.renderMode,
          options.interceptionContext,
          interceptionId,
        )
      : options.isrHtmlKey(options.cleanPathname);
  // The entries a failed on-demand revalidation re-stores: its own, and the
  // other half of the page's entry when its render may write both. A variant's
  // RSC payload, such as a prefetch shell or an interception, never writes
  // the page's document, nor does a PPR route's RSC render.
  const onDemandRestoreKeys = (): string[] => {
    if (!options.isRscRequest) {
      return [
        onDemandCacheKey(),
        options.isrRscKey(
          options.cleanPathname,
          null,
          undefined,
          options.interceptionContext,
          interceptionId,
        ),
      ];
    }
    const writesDocument =
      options.pprRuntime === undefined &&
      !options.scriptNonce &&
      !options.interceptionContext &&
      !interceptionId &&
      (options.renderMode === undefined || options.renderMode === APP_RSC_RENDER_MODE_NAVIGATION);
    return writesDocument
      ? [onDemandCacheKey(), options.isrHtmlKey(options.cleanPathname)]
      : [onDemandCacheKey()];
  };
  // An on-demand revalidation of an entry this request would store. A
  // mounted-slots RSC variant is never stored.
  const isStoredOnDemandRevalidate =
    isOnDemandRevalidate &&
    isStoredRender &&
    isStaticEligible &&
    !(options.isRscRequest && options.mountedSlotsHeader);
  const renderResponse = async () => {
    // Next.js reads the previous entry before it revalidates, so a failed
    // revalidation re-stores that one and leaves a newer write alone
    // (ResponseCache.handleGet).
    const previousEntries = isStoredOnDemandRevalidate
      ? await Promise.all(
          onDemandRestoreKeys().map(
            async (key) => [key, await options.isrGet(key).catch(() => null)] as const,
          ),
        )
      : [];
    // Next.js re-stores the previous entry, which holds both the document and
    // the RSC payload, with a short revalidate, so a later request regenerates
    // it (server/response-cache/index.ts).
    const keepPreviousEntries = async () => {
      if (previousEntries.length === 0) return;
      const { keepPreviousAppPageEntry } = await loadAppPageCache();
      await Promise.all(
        previousEntries.map(async ([key, previous]) => {
          if (previous) {
            await keepPreviousAppPageEntry(options, key, previous, { reviveExpired: true });
          }
        }),
      );
    };
    let response: Response;
    let body: ArrayBuffer | null;
    try {
      response = await renderAppPageLifecycle(lifecycleOptions);
      // A render that skipped its writes can still report an error from its
      // lazy streams, so it is whole only once its response has been read.
      // The coalesced response is buffered anyway, as Next.js's ResponseCache
      // does.
      body = isStoredOnDemandRevalidate && response.body ? await response.arrayBuffer() : null;
    } catch (error) {
      // An error that ends the render, such as one its page throws while its
      // element is prepared or one its stream fails with, fails the
      // revalidation too.
      await keepPreviousEntries();
      throw error;
    }
    // Each write reads its own branch of the render's streams, so it completes
    // while the response's branch stays unread.
    if (onDemandCacheWrites) await Promise.all(onDemandCacheWrites);
    // As in Next.js, an on-demand revalidation whose render reported an error
    // fails, so `res.revalidate()` throws, whether or not the render got as far
    // as its writes. So does one whose page threw as it was built.
    // Ported from Next.js 16.4.6: packages/next/src/server/app-render/app-render.tsx
    // (renderToHTMLOrFlightImpl's digestErrorsMap and ssrErrors checks) and
    // packages/next/src/server/response-cache/index.ts (handleRevalidate)
    if (isStoredOnDemandRevalidate && (pageBuildFailed || renderFailedRef.value?.())) {
      await keepPreviousEntries();
      // Next.js 16.4.6 answers a failed prerender with what the render
      // recovered: a document keeps the error.tsx or global-error.tsx output
      // it rendered, while a Flight response is empty, so the router discards
      // it and loads the document instead. Either way a 500 nothing stores.
      // Ported from Next.js: packages/next/src/build/templates/app-page-runtime.ts
      // (handleResponse's `'error' in cacheEntry` branch, vercel/next.js#99037)
      return failedPrerenderResponse(response, options.isRscRequest ? null : body);
    }
    if (body === null) return response;
    const buffered = new Response(body, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    });
    copyLinkHeaderProvenance(response.headers, buffered.headers);
    return buffered;
  };
  // Concurrent on-demand revalidations of one stored entry share a single
  // render, as Next.js batches ResponseCache work by its key and
  // isOnDemandRevalidate.
  if (isStoredOnDemandRevalidate) {
    return coalesceOnDemandResponse(
      `${options.request.method}:${onDemandCacheKey()}`,
      options.request.method,
      renderResponse,
    );
  }
  return renderResponse();
}

/**
 * Whether the route's own boundaries catch its page's HTTP access fallback in
 * the document. Next.js wraps only each segment's `children` in them, so the
 * route's named parallel slots keep rendering beside the boundary, which a
 * fallback document shaped like the boundary leaves out. As Next.js stores
 * one error shell whichever user agent renders it, the route alone decides.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
 */
export function catchesAppPageRouteSignals(route: Pick<AppPageDispatchRoute, "slots">): boolean {
  return Object.keys(route.slots ?? {}).length > 0;
}

/** One render's head, once it prepares one, and how that render resolves it. */
type RouteHeadRef = Omit<AppPageFallbackRouteHead, "prepared"> & {
  value: AppPagePreparedRouteHead | null;
};

/**
 * A signal the route's own render threw keeps the route's head, reusing the
 * one that render prepared. A progressive server action's signal doesn't:
 * Next.js answers it with a not-found tree in place of the page
 * (`createNotFoundLoaderTree`), so the page's metadata never applies.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx
 */
function resolveFallbackRouteHead<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  renderedRouteHead: RouteHeadRef | null,
): AppPageFallbackRouteHead | null {
  if (options.actionFailed || !renderedRouteHead) return null;
  const { value, ...render } = renderedRouteHead;
  return { ...render, prepared: value };
}

/**
 * The outermost layout above every loading boundary whose subtree throws the
 * HTTP access fallback with `statusCode`. The document's shell rejected with
 * one that a component nothing tags threw: one a layout renders, the page
 * renders or a template. This runs only on that error path, as a layout's own
 * component tags what it throws.
 */
async function findAppPageLayoutSubtreeSpecialErrorIndex<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  statusCode: number,
  limit: number,
): Promise<number | null> {
  const layoutCount = Math.min(
    limit,
    getAppPageLayoutProbeCount(options.route, getActiveLoadingTreePositions(options.route)),
  );
  if (layoutCount === 0) return null;
  // The render's own dynamic usage already decides how the fallback is stored.
  return await runWithDetachedDynamicUsage(() =>
    options.runWithSuppressedHookWarning(async () => {
      for (let layoutIndex = 0; layoutIndex < layoutCount; layoutIndex++) {
        const outcome = await runWithConnectionProbe(async () => {
          try {
            await options.probeLayoutAt(layoutIndex);
            return false;
          } catch (error) {
            const specialError = resolveAppPageSpecialError(error);
            return (
              specialError?.kind === "http-access-fallback" &&
              specialError.statusCode === statusCode
            );
          }
        });
        if (outcome.completed && outcome.result) return layoutIndex;
      }
      return null;
    }),
  );
}

/**
 * Whether `experimental.explicitParallelRouteChildren` left the root layout
 * without a `children` slot. Next.js only re-renders the root layout around
 * the root segment's boundaries when it has one
 * (`isRootLayoutWithChildrenSlotAndAtLeastOneMoreSlot`).
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/app-render/create-component-tree.tsx
 */
function isAppPageRootChildrenSlotOmitted(route: AppPageDispatchRoute): boolean {
  const childrenSlot = route.childrenSlot;
  if (childrenSlot?.omitted !== true) return false;
  const ownerTreePosition = childrenSlot.ownerTreePath.split("/").filter(Boolean).length;
  return ownerTreePosition === (route.layoutTreePositions?.[0] ?? 0);
}

/**
 * The index of the layout that `experimental.explicitParallelRouteChildren`
 * left without a `children` slot. Nothing renders that layout's `children`,
 * so an access signal its route raises without a slot tag (a client
 * component's, thrown during SSR) came from a named slot beside it, and
 * escapes the layout's own boundaries like a tagged slot signal.
 */
function resolveAppPageOmittedChildrenOwnerLayoutIndex(
  route: AppPageDispatchRoute,
): number | undefined {
  const childrenSlot = route.childrenSlot;
  if (childrenSlot?.omitted !== true) return undefined;
  const ownerTreePosition = childrenSlot.ownerTreePath.split("/").filter(Boolean).length;
  const layoutIndex = (route.layoutTreePositions ?? []).indexOf(ownerTreePosition);
  return layoutIndex >= 0 ? layoutIndex : undefined;
}

/**
 * The fallback for a special error a layout threw, or a parallel slot that
 * layout renders: the boundary above the layout catches it. With
 * `insideLayout`, the layout re-renders around its own segment's boundary
 * instead. Without a segment boundary, Next.js' built-in not-found,
 * forbidden or unauthorized page renders inside the root layout, or without
 * it when the root layout, or a slot beside it outside `insideLayout`, threw.
 */
function renderLayoutBoundaryFallback<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  statusCode: number,
  layoutIndex: number,
  fallbackOptions: {
    headLayouts: readonly AppPageModule[];
    insideLayout?: boolean;
    intercept?: AppPageDispatchInterceptOptions | null;
    isCacheCandidate?: boolean;
    routeHead: AppPageFallbackRouteHead | null;
  },
): Promise<Response | null> {
  const { route } = options;
  const layoutTreePositions = route.layoutTreePositions ?? [];
  const boundaryModules =
    statusCode === 403
      ? route.segmentForbiddens
      : statusCode === 401
        ? route.segmentUnauthorizeds
        : route.segmentNotFounds;
  const boundaryTreePositions =
    statusCode === 403
      ? route.segmentForbiddenTreePositions
      : statusCode === 401
        ? route.segmentUnauthorizedTreePositions
        : route.segmentNotFoundTreePositions;
  const insideLayout = fallbackOptions.insideLayout === true;
  const ownLayoutTreePosition = layoutTreePositions[layoutIndex];
  // Inside the layout, its own segment's boundary catches too.
  const layoutTreePosition =
    ownLayoutTreePosition === undefined || !insideLayout
      ? ownLayoutTreePosition
      : ownLayoutTreePosition + 1;
  const renderedLayoutCount = insideLayout ? layoutIndex + 1 : layoutIndex;
  const boundary =
    layoutTreePosition === undefined
      ? null
      : resolveAppPageLayoutHttpAccessBoundary({
          boundaryModules: boundaryModules ?? [],
          boundaryTreePositions: boundaryTreePositions ?? [],
          layoutTreePosition,
        });
  // Without a segment boundary, Next.js renders its built-in not-found,
  // forbidden or unauthorized page.
  const boundaryModule = boundary?.module ?? getDefaultHttpAccessFallbackModule(statusCode);
  if (!boundaryModule) return Promise.resolve(null);
  // The boundary replaces its segment's children, so layouts below its
  // segment do not render around it. It never renders above the root layout.
  const boundaryTreePosition = Math.max(
    boundary?.treePosition ?? 0,
    resolveAppPageRootHttpAccessBoundaryTreePosition(
      route.routeSegments,
      layoutTreePositions,
      layoutTreePosition,
    ),
  );
  // Next.js takes the head from the route's deepest boundary file, which
  // can sit below the one that catches the error.
  const headBoundary = resolveAppPageLayoutHttpAccessBoundary({
    boundaryModules: boundaryModules ?? [],
    boundaryTreePositions: boundaryTreePositions ?? [],
    layoutTreePosition: Number.POSITIVE_INFINITY,
  });
  return options.renderHttpAccessFallbackPage(
    statusCode,
    {
      boundaryComponent: boundaryModule.default,
      boundaryModule,
      headBoundaryModule: headBoundary?.module ?? boundaryModule,
      headLayouts: fallbackOptions.headLayouts,
      ...(fallbackOptions.intercept ? { intercept: fallbackOptions.intercept } : {}),
      ...(fallbackOptions.isCacheCandidate ? { isCacheCandidate: true } : {}),
      isEdgeRuntime: options.isEdgeRuntime,
      layouts: route.layouts.filter(
        (_, index) =>
          index < renderedLayoutCount && (layoutTreePositions[index] ?? 0) <= boundaryTreePosition,
      ),
      matchedParams: options.params,
      route,
      ...(fallbackOptions.routeHead ? { routeHead: fallbackOptions.routeHead } : {}),
    },
    null,
  );
}

/**
 * The fallback for a page's `notFound()` / `forbidden()` / `unauthorized()`.
 * Next.js wraps each segment's children in its boundaries, with or without a
 * layout, so the route's deepest boundary catches the signal and replaces
 * every layout below its segment. Without one, the built-in not-found,
 * forbidden or unauthorized page renders inside the root layout. Returns
 * `null` for routes without segment data.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
 */
function renderPageSegmentBoundaryFallback<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  statusCode: number,
  intercept: AppPageDispatchInterceptOptions | null | undefined,
  isCacheCandidate: boolean,
  routeHead: AppPageFallbackRouteHead | null,
): Promise<Response | null> | null {
  const { route } = options;
  const boundaryModules =
    statusCode === 403
      ? route.segmentForbiddens
      : statusCode === 401
        ? route.segmentUnauthorizeds
        : route.segmentNotFounds;
  const boundaryTreePositions =
    statusCode === 403
      ? route.segmentForbiddenTreePositions
      : statusCode === 401
        ? route.segmentUnauthorizedTreePositions
        : route.segmentNotFoundTreePositions;
  if (!boundaryTreePositions) return null;
  const boundary = resolveAppPageLayoutHttpAccessBoundary({
    boundaryModules: boundaryModules ?? [],
    boundaryTreePositions,
    layoutTreePosition: Number.POSITIVE_INFINITY,
  });
  const boundaryModule = boundary?.module ?? getDefaultHttpAccessFallbackModule(statusCode);
  if (!boundaryModule) return Promise.resolve(null);
  const layoutTreePositions = route.layoutTreePositions ?? [];
  // The root segment's boundary renders inside the root layout, including a
  // first-layer route group's layout, as Turbopack copies it into the group.
  // No boundary renders above the root layout.
  const boundaryTreePosition = Math.max(
    boundary?.treePosition ?? 0,
    resolveAppPageRootHttpAccessBoundaryTreePosition(
      route.routeSegments,
      layoutTreePositions,
      Number.POSITIVE_INFINITY,
    ),
  );
  return options.renderHttpAccessFallbackPage(
    statusCode,
    {
      boundaryComponent: boundaryModule.default,
      boundaryModule,
      // Every layout on the route still contributes metadata.
      headLayouts: route.layouts,
      intercept,
      ...(isCacheCandidate ? { isCacheCandidate } : {}),
      isEdgeRuntime: options.isEdgeRuntime,
      layouts: route.layouts.filter(
        (_, index) => (layoutTreePositions[index] ?? 0) <= boundaryTreePosition,
      ),
      matchedParams: options.params,
      route,
      ...(routeHead ? { routeHead } : {}),
    },
    null,
  );
}

async function renderPageSpecialError<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  specialError: AppPageSpecialError,
  serveStreamingMetadata: boolean,
  intercept: AppPageDispatchInterceptOptions | null | undefined,
  isCacheCandidate = false,
  caughtDocument?: Response,
  renderedRouteHead: RouteHeadRef | null = null,
): Promise<Response> {
  const routeHead = resolveFallbackRouteHead(options, renderedRouteHead);
  return buildAppPageSpecialErrorResponse({
    basePath: options.basePath,
    buildRscRedirectFlightStream: (rscOptions) =>
      buildRscRedirectFlightStream({
        renderToReadableStream: options.renderToReadableStream,
        digest: rscOptions.digest,
      }),
    clearRequestContext: options.clearRequestContext,
    getAndClearPendingCookies,
    serveStreamingMetadata,
    isEdgeRuntime: options.isEdgeRuntime,
    isRscRequest: options.isRscRequest,
    middlewareContext: options.middlewareContext,
    async renderFallbackPage(statusCode) {
      // Boundaries in the route's tree caught it in the page's own document.
      if (caughtDocument) return caughtDocument;
      if (specialError.kind === "http-access-fallback") {
        // A layout's signal is caught above that layout, so the layouts above
        // it contribute the head. One a component the layout renders threw
        // carries no tag, so it's found among the layouts above the tagged
        // ones, which it would be caught outside of.
        let layoutIndex = specialError.layoutIndex ?? null;
        if (specialError.unattributed === true) {
          layoutIndex =
            (await findAppPageLayoutSubtreeSpecialErrorIndex(
              options,
              statusCode,
              layoutIndex ??
                (specialError.slotLayoutIndex === undefined
                  ? options.route.layouts.length
                  : specialError.slotLayoutIndex + 1),
            )) ?? layoutIndex;
        }
        if (layoutIndex !== null) {
          return renderLayoutBoundaryFallback(options, statusCode, layoutIndex, {
            headLayouts: options.route.layouts.slice(0, layoutIndex),
            intercept,
            isCacheCandidate,
            routeHead,
          });
        }
      }
      // A slot's signal is caught above the layout that renders it.
      const slotLayoutIndex =
        specialError.kind === "http-access-fallback"
          ? (specialError.slotLayoutIndex ??
            resolveAppPageOmittedChildrenOwnerLayoutIndex(options.route))
          : undefined;
      if (slotLayoutIndex !== undefined) {
        return renderLayoutBoundaryFallback(options, statusCode, slotLayoutIndex, {
          // Every layout on the route still contributes metadata.
          headLayouts: options.route.layouts,
          // Next.js re-renders a root layout that has a named slot around the
          // root segment's not-found, keeping the document's <html> and <body>
          // (`isRootLayoutWithChildrenSlotAndAtLeastOneMoreSlot`). A server
          // root layout gets that fallback for not-found only, so forbidden and
          // unauthorized bubble above it; a client one gets all three.
          // A root layout without a `children` slot has no root boundary to
          // re-render around, so the signal escapes it.
          insideLayout:
            slotLayoutIndex === 0 &&
            !isAppPageRootChildrenSlotOmitted(options.route) &&
            (statusCode === 404 || isAppClientReference(options.route.layouts[0]?.default)),
          intercept,
          isCacheCandidate,
          routeHead,
        });
      }
      const pageBoundaryFallback = renderPageSegmentBoundaryFallback(
        options,
        statusCode,
        intercept,
        isCacheCandidate,
        routeHead,
      );
      if (pageBoundaryFallback) return pageBoundaryFallback;
      // Routes without segment data resolve the boundary from the files
      // beside each layout.
      // `forbidden()` / `unauthorized()` / `notFound()` should be caught by the
      // nearest ancestor boundary. When the page (the deepest segment) calls
      // one of these and an intermediate layout has no matching boundary file,
      // resolve to the closest ancestor layout's boundary and slice off any
      // layouts beneath it so their UI does not render alongside the fallback.
      // Mirrors Next.js's per-segment boundary nesting in
      // `create-component-tree.tsx` (issue #1547).
      //
      // We only narrow layouts when the resolved boundary file lives at a
      // layout's own directory. A `forbidden.tsx` sibling to the route's
      // `page.tsx` (no layout there) wraps just the page subtree in Next.js,
      // so all of the route's layouts must still render.
      const routeBoundaryModule = resolveAppPageRouteBoundaryModule(options.route, statusCode);
      const layoutCount = options.route.layouts.length;
      const { module: parentBoundaryModule, layoutIndex: boundaryLayoutIndex } =
        resolveAppPageParentHttpAccessBoundary({
          layoutIndex: layoutCount,
          rootForbiddenModule: options.rootForbiddenModule,
          rootNotFoundModule: options.rootNotFoundModule,
          rootUnauthorizedModule: options.rootUnauthorizedModule,
          routeForbiddenModules: options.route.forbiddens,
          routeNotFoundModules: options.route.notFounds,
          routeUnauthorizedModules: options.route.unauthorizeds,
          statusCode,
        });
      // If the route-level boundary (closest walking up from page-dir) differs
      // from the per-layout resolution, a non-layout-aligned boundary sits
      // below the deepest layout — keep all layouts and let the existing route
      // boundary handling render it.
      const useLayoutAlignedBoundary =
        boundaryLayoutIndex !== null &&
        (routeBoundaryModule === null || routeBoundaryModule === parentBoundaryModule);
      const fallbackOptions: Parameters<typeof options.renderHttpAccessFallbackPage>[1] = {
        intercept,
        ...(isCacheCandidate ? { isCacheCandidate } : {}),
        isEdgeRuntime: options.isEdgeRuntime,
        matchedParams: options.params,
        route: options.route,
        ...(routeHead ? { routeHead } : {}),
      };
      if (useLayoutAlignedBoundary && boundaryLayoutIndex !== null) {
        fallbackOptions.layouts = options.route.layouts.slice(0, boundaryLayoutIndex + 1);
        if (parentBoundaryModule) {
          fallbackOptions.boundaryComponent = parentBoundaryModule.default;
          fallbackOptions.boundaryModule = parentBoundaryModule;
        }
      }
      return options.renderHttpAccessFallbackPage(statusCode, fallbackOptions, null);
    },
    request: options.request,
    specialError,
  });
}

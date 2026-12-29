import { Fragment, Suspense, cache, createElement } from "react";
import { makeThenableParams } from "vinext/shims/thenable-params";
import {
  withUseCachePageMarker,
  withUseCacheLayoutMarker,
} from "vinext/shims/internal/app-page-props-cache-key";
import { ClientPageRoot } from "vinext/shims/client-page-root";
import {
  ErrorBoundary,
  ForbiddenBoundary,
  NotFoundBoundary,
  UnauthorizedBoundary,
} from "vinext/shims/error-boundary";
import {
  collectAppPageSearchParams,
  hasAppPageDynamicMetadata,
  prepareAppPageHead,
  resolveActiveParallelRouteHeadInputs,
  resolveInterceptHeadFileMetadata,
  resolveInterceptLayoutsBesidePage,
  resolveSiblingInterceptDirectories,
  resolveSiblingInterceptNotFoundSegments,
  resolveSiblingInterceptSlotSegments,
  slotInterceptKeepsSourceHead,
  type ActiveParallelRouteHeadInput,
  type AppPageHeadModule,
  type AppPagePreparedRouteHead,
  type ApplyAppPageFileBasedMetadata,
} from "./app-page-head.js";
import {
  createRouteNotFoundHeadPlanOptions,
  recoverAppPageRouteHead,
} from "./app-page-http-access-fallback-metadata.js";
import { SIBLING_PAGE_INTERCEPT_SLOT_KEY } from "./app-rsc-route-matching.js";
import {
  buildAppPageElements,
  createAppPageSourcePage,
  createAppPageTreePath,
  resolveAppPageLoadingModuleAtOrAbove,
  type AppPageErrorModule,
  type AppPageModule,
  type AppPageRouteHead,
  type AppPageRouteWiringRoute,
  type AppPageSegmentModuleRecorder,
  type AppPageSlotOverride,
} from "./app-page-route-wiring.js";
import {
  APP_PAGE_SEGMENT_KEY,
  isAppPageRouteGroupSegment,
  resolveAppPagePatternStateKey,
  resolveAppPageRouteStateKey,
  resolveAppPageSemanticSegmentStateKey,
  type AppPageSemanticSegment,
} from "./app-page-segment-state.js";
import {
  resolveAppPageModuleTraceSegment,
  traceCreateComponentTree,
  traceGetLayoutOrPageModule,
} from "./app-page-tracing.js";
import { AppElementsWire, type AppElements } from "./app-elements.js";
import { parseMountedSlotsHeader } from "./app-mounted-slots-header.js";
import type { AppPageParams } from "./app-page-boundary.js";
import {
  resolveOwnerLevelAccessFile,
  toWholeInterceptingRouteRender,
} from "./app-page-whole-intercepting-route.js";
import {
  resolveAppPageSpecialError,
  tagAppPagePageError,
  tagAppPageSlotError,
} from "./app-page-execution.js";
import { logRequestError } from "./request-error-log.js";
import { sanitizeErrorForClient } from "./app-rsc-errors.js";
import { DEFAULT_GLOBAL_ERROR_MODULE } from "./default-global-error-module.js";
import { resolveSlotParamOverrides } from "./app-page-navigation-params.js";
import type { MetadataFileRoute } from "./metadata-routes.js";
import {
  APP_RSC_RENDER_MODE_NAVIGATION,
  APP_RSC_RENDER_MODE_PREFETCH_EMPTY,
  APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
  type AppRscRenderMode,
} from "./app-rsc-render-mode.js";
import { createAppPageRenderIdentity } from "./app-page-render-identity.js";
import type { AppPageSegmentFile } from "./app-segment-default-export.js";
import {
  createAppPageMetadataSearchParamsObserver,
  makeObservedAppPageSearchParamsThenable,
} from "./app-page-search-params-observation.js";
import { shouldServeStreamingMetadata } from "./streaming-metadata.js";
import {
  createAppPageRouteHeadRef,
  resolveAppPageRouteHeadRef,
  type AppPageRouteHeadRef,
} from "./app-page-route-head-ref.js";
import { resolveAppPageBranchParams } from "./app-page-params.js";
import {
  createAppPageRenderDependency,
  invokeAppComponent,
  isAppClientReference,
  isAppRenderSuspension,
  isReactOwnedAppComponent,
  renderAfterAppDependencies,
  type AppPageRenderDependency,
} from "./app-render-dependency.js";
import { isPromiseLike } from "../utils/promise.js";
import type { AppRouteFonts } from "vinext/shims/route-fonts";

type SiblingInterceptPageOutcome =
  | { error: unknown }
  | { result: React.ReactNode | Promise<React.ReactNode> }
  | { suspended: true };

/**
 * A sibling intercepting page that renders beside its intercepting layouts,
 * as Next.js renders each segment. The source route's layouts wait for the
 * page, so `Starter` invokes it ahead of the layouts, even when one of them
 * never renders its children, and `Outlet` renders its result where the
 * innermost layout renders its children.
 */
function createSiblingInterceptPageSlot(
  invokePage: () => React.ReactNode | Promise<React.ReactNode>,
  releaseRenderDependency: () => void,
): { Outlet: AppPageComponent; Starter: AppPageComponent } {
  let outcome: SiblingInterceptPageOutcome | null = null;
  function Starter(): null {
    try {
      const result = invokePage();
      // A layout that leaves out its children never renders the result.
      if (isPromiseLike(result)) Promise.resolve(result).catch(() => {});
      outcome = { result };
    } catch (error) {
      if (!isAppRenderSuspension(error)) {
        outcome = { error };
      } else {
        // Like Next.js, which reads the page's data only inside the
        // intercepting layouts' children, the outlet retries a use()
        // suspension there, under their Suspense boundaries and loading UI.
        // A layout that never renders its children never retries the page, so
        // release its render dependency here, as loading UI does.
        void Promise.resolve().then(releaseRenderDependency);
        outcome = { suspended: true };
      }
    }
    return null;
  }
  function readOutcome(
    current: SiblingInterceptPageOutcome,
  ): React.ReactNode | Promise<React.ReactNode> {
    if ("error" in current) throw current.error;
    return "result" in current ? current.result : invokePage();
  }
  function Outlet(): React.ReactNode | Promise<React.ReactNode> {
    // The starter renders ahead of the layouts and never suspends, so it has
    // settled the outcome by the time the outlet renders.
    return outcome ? readOutcome(outcome) : invokePage();
  }
  return {
    Outlet: Outlet as unknown as AppPageComponent,
    Starter: Starter as unknown as AppPageComponent,
  };
}

/** How many leading layouts two branches of one slot have in common. */
function countSharedLeadingLayouts(
  visibleLayouts: readonly unknown[] | null | undefined,
  hiddenLayouts: readonly unknown[] | null | undefined,
): number {
  const visible = visibleLayouts ?? [];
  const hidden = hiddenLayouts ?? [];
  let count = 0;
  while (count < visible.length && count < hidden.length && visible[count] === hidden[count]) {
    count++;
  }
  return count;
}

async function AppPageInterceptMetadataOutlet(props: {
  head: AppPageRouteHeadRef<{ interceptOutlet: Promise<null> }>;
}): Promise<null> {
  return resolveAppPageRouteHeadRef(props.head).interceptOutlet;
}
AppPageInterceptMetadataOutlet.displayName = "Vinext.InterceptMetadataOutlet";

/** A route head as the element builder resolves it, with its outlets. */
type AppPageResolvedRouteHead = AppPageRouteHead & {
  interceptOutlet: Promise<null>;
  /** With parallelRouteMetadata, each matched slot's own errors, by slot key. Rejects unsanitized. */
  slotOutlets: Readonly<Record<string, Promise<null>>>;
};

/**
 * Throws a slot's own head errors inside the slot. Like Next.js's server, which
 * logs an outlet's error as Flight serializes it, it reports one in production
 * too, where the client only gets a sanitized digest that Flight's error
 * handler leaves unlogged.
 */
async function AppPageSlotMetadataOutlet(props: {
  head: AppPageRouteHeadRef<Pick<AppPageResolvedRouteHead, "slotOutlets">>;
  isProduction: boolean;
  slotKey: string;
}): Promise<null> {
  try {
    await resolveAppPageRouteHeadRef(props.head).slotOutlets[props.slotKey];
    return null;
  } catch (error) {
    if (!props.isProduction) throw error;
    if (!resolveAppPageSpecialError(error)) logRequestError("[vinext] Server render error:", error);
    throw sanitizeErrorForClient(error, "production");
  }
}
AppPageSlotMetadataOutlet.displayName = "Vinext.SlotMetadataOutlet";

/** `overrides` with each slot's metadata outlet, rendered beside its page. */
function withSlotMetadataOutlets<TModule extends AppPageModule>(
  overrides: Readonly<Record<string, AppPageSlotOverride<TModule>>> | null,
  outlets: Readonly<Record<string, React.ReactNode>>,
): Readonly<Record<string, AppPageSlotOverride<TModule>>> | null {
  const slotKeys = Object.keys(outlets);
  if (slotKeys.length === 0) return overrides;
  const merged: Record<string, AppPageSlotOverride<TModule>> = { ...overrides };
  for (const slotKey of slotKeys) {
    const existing = merged[slotKey];
    // An intercept's override already carries its own outlet.
    if (existing?.metadataOutlet) continue;
    merged[slotKey] = { ...existing, metadataOutlet: outlets[slotKey] };
  }
  return merged;
}

function resolveInterceptLayoutParams(
  branchSegments: readonly string[],
  layoutSegments: readonly string[],
  params: AppPageParams,
): AppPageParams {
  return resolveAppPageBranchParams(branchSegments, layoutSegments.length, params, layoutSegments);
}

function traceAppPageLayoutModules(
  modules: readonly (AppPageModule | null | undefined)[],
  routeSegments: readonly string[],
  treePositions: readonly number[] | null | undefined,
): void {
  for (const [index, module] of modules.entries()) {
    if (!module) continue;
    traceGetLayoutOrPageModule(
      resolveAppPageModuleTraceSegment(routeSegments, treePositions?.[index] ?? 0),
      () => module,
    );
  }
}

function resolveInterceptLayoutTraceSegment(
  branchSegments: readonly string[] | null | undefined,
  layoutSegments: readonly string[],
): string {
  return resolveAppPageModuleTraceSegment(branchSegments ?? layoutSegments, layoutSegments.length);
}

function traceAppPageInterceptLayoutModules(
  modules: readonly (AppPageModule | null | undefined)[] | null | undefined,
  branchSegments: readonly string[] | null | undefined,
  layoutSegments: readonly (readonly string[])[] | null | undefined,
): void {
  for (const [index, module] of (modules ?? []).entries()) {
    if (!module) continue;
    traceGetLayoutOrPageModule(
      resolveInterceptLayoutTraceSegment(branchSegments, layoutSegments?.[index] ?? []),
      () => module,
    );
  }
}

export type { AppPageErrorModule, AppPageRouteWiringRoute } from "./app-page-route-wiring.js";

type AppPageComponent = NonNullable<AppPageModule["default"]>;

/**
 * Route shape passed from the generated entry. Extends the wiring route with
 * the page module reference (used to extract the default export for the page
 * element) and the URL pattern (used as the route path in head resolution).
 */
export type AppPageBuildRoute<
  TModule extends AppPageModule = AppPageModule,
  TErrorModule extends AppPageErrorModule = AppPageErrorModule,
> = AppPageRouteWiringRoute<TModule, TErrorModule> & {
  page?: TModule | null;
  pattern: string;
  /** Param names captured by the route's URL pattern, in order. */
  params?: readonly string[] | null;
};

export type AppPageInterceptOptions<TModule extends AppPageModule = AppPageModule> = {
  interceptGraphId?: string | null;
  interceptionId?: string | null;
  interceptionContext?: string | null;
  interceptLayouts?: readonly (TModule | null | undefined)[] | null;
  interceptLayoutSegments?: readonly (readonly string[])[] | null;
  interceptBranchSegments?: readonly string[] | null;
  interceptLoadings?: readonly (TModule | null | undefined)[] | null;
  interceptLoadingTreePositions?: readonly number[] | null;
  interceptNotFoundBranchSegments?: readonly string[] | null;
  interceptNotFound?: TModule | null;
  interceptNotFoundTreePosition?: number | null;
  interceptForbiddens?: readonly (TModule | null | undefined)[] | null;
  interceptForbiddenTreePositions?: readonly number[] | null;
  interceptUnauthorizeds?: readonly (TModule | null | undefined)[] | null;
  interceptUnauthorizedTreePositions?: readonly number[] | null;
  interceptErrors?: readonly (AppPageErrorModule | null | undefined)[] | null;
  interceptErrorTreePositions?: readonly number[] | null;
  interceptNotFounds?: readonly (TModule | null | undefined)[] | null;
  interceptNotFoundTreePositions?: readonly number[] | null;
  interceptPage?: TModule | null;
  interceptParams?: AppPageParams | null;
  interceptSlotId?: string | null;
  /**
   * The render is of the source route beneath its intercepted target, not of
   * the current route. A slot intercept then renders only what Next.js renders
   * for the intercepting route, and leaves the rest for the client to keep.
   */
  rendersInterceptionSource?: boolean;
  /**
   * With `rendersInterceptionSource`, the source shares none of the
   * intercepting route's tree, as a page in a sibling route group does. The
   * route is then the slot's owner, and renders that tree whole, as Next.js
   * does: its `default` (`interceptOwnerDefault`) in its children, the other
   * slots' defaults, and the intercepting route's head, with nothing left for
   * the client to keep.
   */
  rendersWholeInterceptingRoute?: boolean;
  interceptOwnerDefault?: TModule | null;
  interceptSlotKey?: string | null;
  interceptSourceMatchedUrl?: string | null;
  interceptSourcePageSegments?: readonly string[] | null;
  interceptTargetPatternParts?: readonly string[] | null;
  interceptTargetRouteGraphId?: string | null;
};

export type AppPagePageRequest<TModule extends AppPageModule = AppPageModule> = {
  /** Interception context from current-route navigation (null for direct visits). */
  opts?: AppPageInterceptOptions<TModule> | null;
  /** URL search params from the incoming request (null when unavailable). */
  searchParams?: URLSearchParams | null;
  /** Whether the incoming request is an RSC (client-side navigation) request. */
  isRscRequest: boolean;
  /** The incoming HTTP request (available but unused by this module). */
  request: Request;
  /** Normalized x-vinext-mounted-slots header value. */
  mountedSlotsHeader: string | null;
  /** Semantic RSC payload mode for this page render. */
  renderMode?: AppRscRenderMode;
  /** Observe page `searchParams` access for cache-safety classification. */
  observePageSearchParamsAccess?: boolean;
  /** The route is `dynamic = "force-static"`, so pages read an empty query. */
  isForceStatic?: boolean;
  /** The render can never be stored (see buildAppPageElements). */
  isUncacheableRender?: boolean;
  /**
   * Whether this render may be stored, so a production render of it checks
   * segment default exports as Next.js's prerenderAppPage does. The caller
   * passes its cache decision; a render that doesn't (a server action's
   * rerender) is never stored.
   */
  isStorableRender?: boolean;
  /** A loading shell without a loading boundary is the route tree (see buildAppPageElements). */
  routeTreeOnlyPrefetchShell?: boolean;
  /** Layouts the navigating client holds (see buildAppPageElements). */
  mountedLayouts?: ReadonlySet<string> | null;
  /** Observe page metadata `searchParams` access for cache-safety classification. */
  observeMetadataSearchParamsAccess?: boolean;
  /** Whether generated metadata may stream into the response body. */
  serveStreamingMetadata?: boolean;
  /**
   * Wait for streamed metadata in `<head>`, for a document rendered whole
   * before it's written, such as a background regeneration. Next.js does this
   * for every static or ISR render. Its errors still reach the route's
   * boundaries through the outlet.
   */
  placeStreamedMetadataInHead?: boolean;
  /** Whether streamed render errors must be sanitized for client transport. */
  isProduction?: boolean;
  /**
   * Receives the route's head once this render starts resolving it, so a
   * special-error fallback after the render can reuse it rather than calling
   * generateMetadata() again.
   */
  onHeadPrepared?: (head: AppPagePreparedRouteHead) => void;
};

export type BuildPageElementsOptions<
  TModule extends AppPageModule = AppPageModule,
  TErrorModule extends AppPageErrorModule = AppPageErrorModule,
> = {
  applyFileBasedMetadata?: ApplyAppPageFileBasedMetadata;
  route: AppPageBuildRoute<TModule, TErrorModule>;
  params: AppPageParams;
  routePath: string;
  displayPathname?: string;
  pageRequest: AppPagePageRequest<TModule>;
  /** Root-level global-error.tsx module. Present when the app defines this file. */
  globalErrorModule?: TErrorModule | null;
  /** Root-level not-found.tsx module. Present when the app defines this file. */
  rootNotFoundModule?: TModule | null;
  /** Root-level forbidden.tsx module. Present when the app defines this file. */
  rootForbiddenModule?: TModule | null;
  /** Root-level unauthorized.tsx module. Present when the app defines this file. */
  rootUnauthorizedModule?: TModule | null;
  /**
   * next.config `experimental.authInterrupts`. Next.js loads forbidden and
   * unauthorized files, and so checks their default exports, only when on.
   */
  authInterrupts?: boolean;
  /** File-based metadata routes (favicon, manifest, sitemap, etc.). */
  metadataRoutes: readonly MetadataFileRoute[];
  /**
   * Configured next.config `basePath`. Threaded through `resolveAppPageHead`
   * so file-based metadata route URLs emitted in <head> are prefixed.
   */
  basePath?: string;
  /** Configured next.config `trailingSlash`, threaded into canonical URL rendering. */
  trailingSlash?: boolean;
  /** Serialized next.config `htmlLimitedBots` regexp source. */
  htmlLimitedBots?: string;
  /** The font rules and preloads the payload carries for a client navigation. */
  routeFonts?: AppRouteFonts | null;
  scriptNonce?: string;
};

/**
 * Build the App Router element tree for a matched route.
 *
 * This is the central element-construction path for the App Router RSC
 * handler. It resolves page head metadata (including parallel route metadata),
 * creates the page React element, and wires it into the nested layout +
 * boundary tree via {@link buildAppPageElements}.
 *
 * The function is extracted from the generated RSC entry template so it can
 * be unit-tested independently of the code-generation machinery.
 *
 * Next.js equivalent: the component tree construction in
 * {@link https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx|create-component-tree.tsx}
 * and the page head resolution in
 * {@link https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-metadata.tsx|create-metadata.tsx}.
 */
export async function buildPageElements<
  TModule extends AppPageModule = AppPageModule,
  TErrorModule extends AppPageErrorModule = AppPageErrorModule,
>(options: BuildPageElementsOptions<TModule, TErrorModule>): Promise<AppElements> {
  const {
    params,
    routePath,
    displayPathname = routePath,
    pageRequest,
    globalErrorModule,
    rootNotFoundModule,
    rootForbiddenModule,
    rootUnauthorizedModule,
    metadataRoutes,
  } = options;
  const rendersWholeInterceptingRoute =
    options.pageRequest.opts?.rendersInterceptionSource === true &&
    options.pageRequest.opts.rendersWholeInterceptingRoute === true;
  // The intercepting route's tree stops at the slot owner's folder, and shows
  // every slot but the intercepted one in its default state, whatever the
  // owner's own pathname matches there.
  const route = rendersWholeInterceptingRoute
    ? toWholeInterceptingRouteRender(
        options.route,
        options.pageRequest.opts?.interceptSlotKey,
        options.pageRequest.opts?.interceptOwnerDefault ?? null,
      )
    : options.route;
  const slotParamOverrides = resolveSlotParamOverrides(
    route,
    resolveSlotParamsPathname(routePath, options.pageRequest.opts),
  );
  const {
    opts,
    searchParams,
    isRscRequest,
    mountedSlotsHeader,
    renderMode = APP_RSC_RENDER_MODE_NAVIGATION,
    observeMetadataSearchParamsAccess = false,
    observePageSearchParamsAccess = false,
    isForceStatic = false,
    isUncacheableRender = false,
    isStorableRender = false,
    routeTreeOnlyPrefetchShell = false,
    mountedLayouts = null,
    serveStreamingMetadata,
    placeStreamedMetadataInHead = false,
    isProduction = process.env.NODE_ENV === "production",
    onHeadPrepared,
  } = pageRequest;

  const pageModule: AppPageModule | null | undefined = route.page;

  // Sibling intercepts replace the full page — the intercepting page is the
  // effective page module. Slot-based intercepts use a different code path
  // (buildSlotOverrides) and are unaffected.
  const isSiblingIntercept =
    opts?.interceptSlotKey === SIBLING_PAGE_INTERCEPT_SLOT_KEY && !!opts?.interceptPage;
  const effectivePageModule = isSiblingIntercept
    ? (opts!.interceptPage as AppPageModule | null | undefined)
    : rendersWholeInterceptingRoute
      ? opts?.interceptOwnerDefault
      : pageModule;
  // Resolve the component that will actually render. For a sibling intercept
  // this is the intercepting page's own default export — we deliberately do
  // NOT fall back to the source route's page component. Silently rendering a
  // *different* page than the requested intercept is a surprising failure mode;
  // a missing default export is surfaced as an explicit error below, mirroring
  // the source/slot no-export handling. For a normal request this is identical
  // to `pageModule?.default` since `effectivePageModule === pageModule`.
  const EffectivePageComponent = effectivePageModule?.default;

  const effectiveParams = isSiblingIntercept ? (opts!.interceptParams ?? params) : params;
  // A whole intercepting route's tree reaches its page through the slot, so
  // its source page is the intercepting page's, without the slot's own
  // segment, as Next.js reports it.
  const sourcePageSegments = isSiblingIntercept
    ? opts?.interceptSourcePageSegments
    : rendersWholeInterceptingRoute && opts?.interceptSourcePageSegments
      ? opts.interceptSourcePageSegments.filter((segment) => !segment.startsWith("@"))
      : route.routeSegments;
  const semanticPageIdentity = isSiblingIntercept
    ? route.ids?.route && opts?.interceptGraphId && opts.interceptTargetPatternParts
      ? {
          boundSegmentKey: resolveAppPagePatternStateKey(
            opts.interceptTargetPatternParts,
            effectiveParams,
          ),
          interceptionGraphId: opts.interceptGraphId,
          sourceBoundSegmentKey: resolveAppPageRouteStateKey(route.routeSegments ?? [], params),
          sourceRouteGraphId: route.ids.route,
        }
      : null
    : undefined;

  const hasPageModule = !!pageModule && !rendersWholeInterceptingRoute;
  const renderIdentity = createAppPageRenderIdentity({
    displayPathname,
    matchedRoutePathname: routePath,
    targetMatchedPathname: routePath,
    interceptionContext: opts?.interceptionContext ?? null,
    // The whole intercepting route keeps nothing of its source, so it is the
    // target's own render, which the client commits as a normal navigation.
    // Its source's pathname names another route, whose entries it never
    // shares.
    interceptSourceMatchedUrl: rendersWholeInterceptingRoute
      ? null
      : (opts?.interceptSourceMatchedUrl ?? null),
    // Sibling intercepts are full-page replacements with no slot proof.
    // Passing null here makes the payload carry interception:null so the
    // client planner commits the result as a normal navigation rather than
    // attempting slot-preservation validation (which would fail — the
    // synthetic __page slot has no real slot binding in the component tree).
    interceptSlotId:
      isSiblingIntercept || rendersWholeInterceptingRoute ? null : (opts?.interceptSlotId ?? null),
  });

  // Like Next.js's createComponentTree, dev and prerendering renders check that
  // each segment file the render uses default-exports a React component:
  // the build's prerender, and, in production, a render of a page that may be
  // stored (a cache miss or a regeneration, which Next.js renders through
  // prerenderAppPage with isPrerendering). The route wiring reports each file
  // as it wires it (see buildAppPageElements), so only the segments the render
  // reaches are checked; an empty prefetch reaches none.
  const isPrerenderingRender =
    process.env.VINEXT_PRERENDER === "1" || (isProduction && isStorableRender);
  const segmentFiles: AppPageSegmentFile[] | null =
    (process.env.NODE_ENV === "development" || isPrerenderingRender) &&
    renderMode !== APP_RSC_RENDER_MODE_PREFETCH_EMPTY
      ? []
      : null;
  const recordSegmentModule: AppPageSegmentModuleRecorder | undefined = segmentFiles
    ? (module, convention, depth) => {
        // Next.js loads forbidden and unauthorized files only with
        // experimental.authInterrupts (createComponentTreeInternal).
        if (
          options.authInterrupts !== true &&
          (convention === "forbidden" || convention === "unauthorized")
        ) {
          return;
        }
        segmentFiles.push({ module, convention, depth });
      }
    : undefined;

  // Surface a clear "no default export" error for whichever page will render:
  // the source route page on a normal request, the intercepting page for a
  // sibling intercept, or the owner's `default` for the whole intercepting
  // route. Without the `isSiblingIntercept` arm, an intercepting page missing
  // its default export would silently render the source page. An owner
  // without a `default` file renders nothing in its children. The whole
  // intercepting route's own page is its intercepting page, which would
  // otherwise leave its slot to the slot's default.
  const rendersOwnerDefault = rendersWholeInterceptingRoute && !!effectivePageModule;
  const wholeRouteInterceptPage = rendersWholeInterceptingRoute
    ? (opts?.interceptPage as AppPageModule | null | undefined)
    : null;
  // A render that checks its segment files reports the page's error with the
  // others instead, from the root down. Without PPR, a route-tree or
  // loading-shell prefetch never reaches the page, so it renders its route
  // tree or loading shell (see dispatchAppPage).
  const stopsShortOfPage =
    String(process.env.__NEXT_CACHE_COMPONENTS) !== "true" &&
    (renderMode === APP_RSC_RENDER_MODE_PREFETCH_EMPTY ||
      renderMode === APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL);
  if (
    !segmentFiles &&
    !stopsShortOfPage &&
    (((hasPageModule || isSiblingIntercept || rendersOwnerDefault) && !EffectivePageComponent) ||
      (wholeRouteInterceptPage && !wholeRouteInterceptPage.default))
  ) {
    let noExportRootLayout: string | null = null;
    const noExportLayoutIds = route.layouts.map((_, index) =>
      AppElementsWire.encodeLayoutId(
        createAppPageTreePath(route.routeSegments, route.layoutTreePositions?.[index] ?? 0),
      ),
    );
    if (route.layouts?.length > 0) {
      const treePosition = route.layoutTreePositions?.[0] ?? 0;
      noExportRootLayout = createAppPageTreePath(route.routeSegments, treePosition);
    }
    return traceCreateComponentTree(() => {
      traceGetLayoutOrPageModule(APP_PAGE_SEGMENT_KEY, () => effectivePageModule);
      traceAppPageLayoutModules(
        route.layouts,
        route.routeSegments ?? [],
        route.layoutTreePositions,
      );
      if (isSiblingIntercept) {
        traceAppPageInterceptLayoutModules(
          opts?.interceptLayouts,
          opts?.interceptBranchSegments,
          opts?.interceptLayoutSegments,
        );
      }
      return {
        ...AppElementsWire.createMetadataEntries({
          interception: renderIdentity.interception,
          interceptionContext: renderIdentity.interceptionContext,
          layoutIds: noExportLayoutIds,
          rootLayoutTreePath: noExportRootLayout,
          routeId: renderIdentity.routeId,
          sourcePage: createAppPageSourcePage(sourcePageSegments),
          wholeInterceptionSource: rendersWholeInterceptingRoute
            ? renderIdentity.interceptionContext
            : null,
        }),
        [renderIdentity.routeId]: createElement("div", null, "Page has no default export"),
      };
    });
  }

  const activeParallelRouteHeadInputs = resolveActiveParallelRouteHeadInputs({
    interceptBranchSegments: opts?.interceptBranchSegments ?? null,
    interceptLayouts: opts?.interceptLayouts ?? null,
    interceptLayoutSegments: opts?.interceptLayoutSegments ?? null,
    interceptNotFoundBranchSegments: opts?.interceptNotFoundBranchSegments ?? null,
    interceptNotFound: opts?.interceptNotFound ?? null,
    interceptNotFoundTreePosition: opts?.interceptNotFoundTreePosition ?? null,
    interceptPage: opts?.interceptPage ?? null,
    interceptParams: opts?.interceptParams ?? null,
    interceptSlotKey: opts?.interceptSlotKey ?? null,
    interceptSourcePageSegments: opts?.interceptSourcePageSegments ?? null,
    layoutTreePositions: route.layoutTreePositions,
    params,
    routeSegments: route.routeSegments ?? [],
    slotParams: slotParamOverrides,
    slots: route.slots ?? null,
  });
  const siblingInterceptDirectories = resolveSiblingInterceptDirectories({
    layoutSegments: opts?.interceptLayoutSegments,
    sourcePageSegments: opts?.interceptSourcePageSegments,
  });
  const primaryParallelRouteHeadInput = isSiblingIntercept
    ? {
        head: {
          layoutDirectories: siblingInterceptDirectories.layoutDirectories,
          layoutModules: opts?.interceptLayouts ?? [],
          layoutParams: (opts?.interceptLayoutSegments ?? []).map((segments) =>
            resolveInterceptLayoutParams(
              opts?.interceptBranchSegments ?? segments,
              segments,
              effectiveParams,
            ),
          ),
          layoutsBesidePage: resolveInterceptLayoutsBesidePage(
            opts?.interceptLayoutSegments,
            opts?.interceptBranchSegments,
          ),
          pageDirectory: siblingInterceptDirectories.pageDirectory,
          pageModule: effectivePageModule ?? null,
          params: effectiveParams,
          routeSegments: opts?.interceptSourcePageSegments ?? route.routeSegments ?? [],
          slotSegments: resolveSiblingInterceptSlotSegments(opts?.interceptSourcePageSegments),
        },
        ...(opts?.interceptNotFound
          ? {
              notFoundModule: opts.interceptNotFound,
              notFoundModuleRouteSegments: (
                opts.interceptNotFoundBranchSegments ??
                opts.interceptSourcePageSegments ??
                route.routeSegments ??
                []
              ).slice(0, opts.interceptNotFoundTreePosition ?? 0),
              notFoundSegments: resolveSiblingInterceptNotFoundSegments(
                opts.interceptSourcePageSegments,
                opts.interceptNotFoundTreePosition,
              ),
              notFoundParams: resolveAppPageBranchParams(
                opts.interceptNotFoundBranchSegments ??
                  opts.interceptBranchSegments ??
                  route.routeSegments ??
                  [],
                opts.interceptNotFoundTreePosition ?? 0,
                effectiveParams,
              ),
            }
          : {}),
        ownerTreePosition: route.routeSegments?.length ?? 0,
      }
    : null;
  // A slot intercept keeps the source route's head when a page comes before
  // its slot on Next.js's findHeadInCache walk, such as the source page in
  // `children`; otherwise the intercepting render heads the route, as a
  // sibling intercept, which replaces `children`, always does. The server
  // still resolves a hidden intercept's metadata, and its MetadataOutlet
  // throws the intercept's errors, such as notFound(), inside the slot.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/router-reducer/reducers/find-head-in-cache.ts
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
  const isSlotIntercept = opts?.interceptPage != null && !isSiblingIntercept;
  const interceptSlotKey = isSlotIntercept ? (opts?.interceptSlotKey ?? null) : null;
  const sourceParallelRouteInputs = interceptSlotKey
    ? resolveActiveParallelRouteHeadInputs({
        layoutTreePositions: route.layoutTreePositions,
        params,
        routeSegments: route.routeSegments ?? [],
        slotParams: slotParamOverrides,
        slots: route.slots ?? null,
      })
    : null;
  const keepsSourceHead =
    interceptSlotKey !== null &&
    sourceParallelRouteInputs !== null &&
    slotInterceptKeepsSourceHead({
      interceptSlotKey,
      route,
      sourceParallelRoutes: sourceParallelRouteInputs,
    });
  const headParallelRouteInputs =
    keepsSourceHead && sourceParallelRouteInputs
      ? sourceParallelRouteInputs
      : activeParallelRouteHeadInputs;
  const parallelRoutes = [
    ...(primaryParallelRouteHeadInput ? [primaryParallelRouteHeadInput.head] : []),
    ...headParallelRouteInputs.map((input) => input.head),
  ];
  // The intercept continues its slot's branch past the layouts it shares with
  // the visible branch, which resolves them once for both: the slot's own
  // layout and any layout above both pages, like `@modal/feed/layout.tsx`
  // over `@modal/feed/page.tsx` and `@modal/feed/(.)photo/page.tsx`.
  const interceptHeadInput =
    keepsSourceHead && interceptSlotKey
      ? activeParallelRouteHeadInputs.find((input) => input.slotKey === interceptSlotKey)
      : undefined;
  const interceptSlotIndex = interceptHeadInput
    ? headParallelRouteInputs.findIndex((input) => input.slotKey === interceptSlotKey)
    : -1;
  const hiddenParallelRoutes = interceptHeadInput
    ? [
        {
          parallelRouteIndex:
            interceptSlotIndex === -1
              ? -1
              : interceptSlotIndex + (primaryParallelRouteHeadInput ? 1 : 0),
          route: interceptHeadInput.head,
          sharedLayoutCount:
            interceptSlotIndex === -1
              ? 0
              : countSharedLeadingLayouts(
                  headParallelRouteInputs[interceptSlotIndex].head.layoutModules,
                  interceptHeadInput.head.layoutModules,
                ),
        },
      ]
    : null;
  // A slot intercept that heads the route still throws its own metadata
  // errors in its page's segment, inside the slot, as Next.js's MetadataOutlet
  // does in the subtree a navigation renders.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/walk-tree-with-flight-router-state.tsx
  const outletSlotIndex =
    interceptSlotKey !== null && !keepsSourceHead
      ? headParallelRouteInputs.findIndex((input) => input.slotKey === interceptSlotKey)
      : -1;
  const outletParallelRouteIndex =
    outletSlotIndex === -1 ? null : outletSlotIndex + (primaryParallelRouteHeadInput ? 1 : 0);
  // Beneath a slot intercept, Next.js renders the intercepting route's tree:
  // the layouts down to the slot's owner and the intercepting branch, with a
  // default in every other slot. The client keeps the source page and the
  // other slots it already shows, and the source's head when that heads the
  // route, so none of them runs here, under the intercepted target's request.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/router-reducer/ppr-navigations.ts
  const retainedSourceHead =
    opts?.rendersInterceptionSource === true && interceptSlotKey !== null
      ? resolveInterceptionSourceHead({
          interceptSlotKey,
          parallelRouteHeadInputs: activeParallelRouteHeadInputs,
          route,
        })
      : null;
  if (opts?.rendersInterceptionSource === true && isSlotIntercept && retainedSourceHead === null) {
    throw new Error(
      `[vinext] Missing the intercepted slot ${String(interceptSlotKey)} on ${route.pattern}`,
    );
  }
  const metadataSearchParamsObserver = createAppPageMetadataSearchParamsObserver(
    observeMetadataSearchParamsAccess,
  );
  const headFileMetadata = resolveInterceptHeadFileMetadata({
    interceptParams: opts?.interceptParams ?? null,
    interceptSourceMatchedUrl: opts?.interceptSourceMatchedUrl ?? null,
    interceptSourcePageSegments: opts?.interceptSourcePageSegments ?? null,
    isSiblingIntercept,
    // Beneath its source, the render is of the intercepting tree; rendered
    // whole, the intercept's tree heads the route only when no page comes first.
    interceptSlotKey: retainedSourceHead || !keepsSourceHead ? interceptSlotKey : null,
    metadataRoutes,
    params,
    route,
  });
  // experimental.parallelRouteMetadata resolves each branch of the tree the
  // render shows on its own, an intercepted render's included, and gives each
  // its own outlet. Only then does its resolver load (app-page-parallel-head),
  // as Next.js's lib/metadata picks its resolver behind the same define.
  const parallelRouteMetadata = Boolean(process.env.__NEXT_PARALLEL_ROUTE_METADATA);
  const prepareHead = process.env.__NEXT_PARALLEL_ROUTE_METADATA
    ? (await import("./app-page-parallel-head.js")).prepareParallelAppPageHead
    : prepareAppPageHead;
  const sourceHeadOptions = {
    applyFileBasedMetadata: options.applyFileBasedMetadata,
    basePath: options.basePath ?? "",
    ...headFileMetadata,
    // A slot sub-route without a page or default.tsx of its own renders
    // Next.js's built-in default in `children`.
    childrenBuiltinFallback:
      route.childrenSlot?.synthetic === true && route.childrenSlot.state === "unmatched",
    // A sibling intercept's branch is `children` below its fork.
    childrenParallelRouteIndex: primaryParallelRouteHeadInput ? 0 : null,
    hiddenParallelRoutes,
    layoutModules: route.layouts,
    layoutTreePositions: route.layoutTreePositions,
    outletParallelRouteIndex,
    pageModule: isSiblingIntercept ? null : (effectivePageModule ?? null),
    parallelRoutes,
    params: effectiveParams,
    pathname: routePath,
    routePath: route.pattern,
    routeSegments: route.routeSegments ?? null,
    searchParams,
    searchParamsObserver: metadataSearchParamsObserver,
    trailingSlash: options.trailingSlash,
  };
  // The intercepting page's own errors still reach its outlet in the slot.
  const headOptions = retainedSourceHead
    ? {
        ...sourceHeadOptions,
        // The whole intercepting route's children are the owner's default, or
        // Next.js's built-in one without it. Beneath its source, the
        // intercepting tree's children never head it here.
        childrenBuiltinFallback: rendersWholeInterceptingRoute && !effectivePageModule,
        childrenParallelRouteIndex: null,
        hiddenParallelRoutes: null,
        layoutModules: retainedSourceHead.layoutModules,
        layoutTreePositions: retainedSourceHead.layoutTreePositions,
        outletParallelRouteIndex: 0,
        // The whole intercepting route's children are the owner's default,
        // whose metadata Next.js resolves as that tree's page.
        pageModule: rendersWholeInterceptingRoute ? (effectivePageModule ?? null) : null,
        parallelRoutes: [retainedSourceHead.interceptInput.head],
      }
    : sourceHeadOptions;
  // The branch of each of the head's `parallelRoutes`, by index: a sibling
  // intercept's first, then the slots'.
  const headBranchInputs = retainedSourceHead
    ? [retainedSourceHead.interceptInput]
    : [
        ...(primaryParallelRouteHeadInput ? [primaryParallelRouteHeadInput] : []),
        ...headParallelRouteInputs,
      ];
  const retainsInterceptionSource =
    headOptions !== sourceHeadOptions && !rendersWholeInterceptingRoute;
  const retainsSourceHead = retainsInterceptionSource && keepsSourceHead;
  const hasDynamicMetadata = hasAppPageDynamicMetadata(headOptions);
  const { pageSearchParams } = collectAppPageSearchParams(searchParams);
  const streamGeneratedHead =
    serveStreamingMetadata ??
    shouldServeStreamingMetadata(
      pageRequest.request.headers.get("user-agent") ?? "",
      options.htmlLimitedBots,
    );
  const metadataPlacement =
    hasDynamicMetadata && streamGeneratedHead && !placeStreamedMetadataInHead ? "body" : "head";

  const toClientError = (error: unknown) =>
    isProduction ? sanitizeErrorForClient(error, "production") : error;
  // generateMetadata() and generateViewport() run when Flight first renders the
  // head, inside the render rather than before it, as in Next.js. React's
  // cache() memoises a value per Flight request, so the head, its streamed body
  // tags and its error outlet share one resolution, and the cache() loaders it
  // calls share their values with the page. A separate render (a PPR warm-up,
  // a revalidation) gets its own.
  const resolveHead = cache((): AppPageResolvedRouteHead => {
    const preparedHead = prepareHead(headOptions);
    // With parallelRouteMetadata, the not-found head recovers from the branch
    // heading the route, as Next.js resolves the convention along its key path:
    // `null` for the route's own `children`.
    const selectedParallelRouteIndex = preparedHead.selectedParallelRouteIndex;
    const selectedParallelBranch =
      selectedParallelRouteIndex === undefined
        ? undefined
        : selectedParallelRouteIndex === -1
          ? // `children`: a sibling intercept's branch recovers along it, down
            // from its fork, as a selected slot's does.
            headOptions.childrenParallelRouteIndex == null
            ? null
            : (headBranchInputs[headOptions.childrenParallelRouteIndex] ?? null)
          : (headBranchInputs[selectedParallelRouteIndex] ?? null);
    // Errors from the not-found fallback are suppressed because the original
    // digest is still rethrown by the paired outlet.
    const recoveredHead = recoverAppPageRouteHead(preparedHead, {
      applyFileBasedMetadata: options.applyFileBasedMetadata,
      basePath: options.basePath ?? "",
      ...headFileMetadata,
      // The not-found head recovers from the same branches as the visible
      // head: the source tree's, when a slot intercept keeps the source head.
      resolvePlanOptions: () =>
        createRouteNotFoundHeadPlanOptions(
          retainedSourceHead
            ? {
                parallelBranches: [retainedSourceHead.interceptInput],
                params: effectiveParams,
                primaryParallelBranch: null,
                rootNotFoundModule,
                route: retainedSourceHead.notFoundRoute,
                ...(selectedParallelBranch === undefined ? {} : { selectedParallelBranch }),
              }
            : {
                parallelBranches: headParallelRouteInputs,
                params: effectiveParams,
                primaryParallelBranch: primaryParallelRouteHeadInput,
                rootNotFoundModule,
                route,
                ...(selectedParallelBranch === undefined ? {} : { selectedParallelBranch }),
              },
        ),
      pathname: routePath,
      routePath: route.pattern,
      trailingSlash: options.trailingSlash,
    });
    onHeadPrepared?.({ ...recoveredHead, metadataPlacement });
    // Late navigation signals reach the client through the outlet's Flight
    // digest, inside the route's boundaries.
    const outlet = preparedHead.routeErrors.then(null, (error: unknown) => {
      throw toClientError(error);
    });
    void outlet.catch(() => null);
    // A slot intercept's own signals reach its outlet inside the slot instead.
    const interceptOutlet = preparedHead.hiddenErrors.then(null, (error: unknown) => {
      throw toClientError(error);
    });
    void interceptOutlet.catch(() => null);
    // Each slot's own signals reach its outlet inside the slot, which reports
    // them where it renders (AppPageSlotMetadataOutlet).
    const slotOutlets: Record<string, Promise<null>> = {};
    preparedHead.slotErrors?.forEach((errors, index) => {
      const input = headBranchInputs[index];
      const slotKey = input && "slotKey" in input ? input.slotKey : undefined;
      if (slotKey !== undefined) slotOutlets[slotKey] = errors;
    });
    return { ...recoveredHead, interceptOutlet, outlet, slotOutlets };
  });

  const pageProps: Record<string, unknown> = { params: makeThenableParams(effectiveParams) };
  const pageTreePosition = (sourcePageSegments ?? route.routeSegments ?? []).length;
  const hasPageLoadingBoundary =
    resolveAppPageLoadingModuleAtOrAbove(route, pageTreePosition) !== null ||
    (isSiblingIntercept &&
      resolveAppPageLoadingModuleAtOrAbove(
        {
          loading: null,
          loadings: opts?.interceptLoadings,
          loadingTreePositions: opts?.interceptLoadingTreePositions,
        },
        pageTreePosition,
      ) !== null);
  // A client page reads an empty query in SSR and the browser alike when the
  // server renders every page with one. A static export build renders each
  // page once without a query, so a client page read must not make it dynamic,
  // which would drop it from the export.
  const hasEmptyClientPageSearchParams =
    isForceStatic || (isProduction && process.env.__NEXT_CONFIG_OUTPUT === "export");
  const pageRenderDependency =
    !retainsInterceptionSource &&
    EffectivePageComponent &&
    !isReactOwnedAppComponent(EffectivePageComponent)
      ? createAppPageRenderDependency()
      : null;
  const createPageElement = (
    PageComponent: AppPageComponent,
    props: Readonly<Record<string, unknown>>,
    renderDependency?: AppPageRenderDependency | null,
    tagError?: (error: unknown) => unknown,
  ) => {
    if (searchParams && isAppClientReference(PageComponent)) {
      // Like Next.js's ClientPageRoot, a client page gets `searchParams` where
      // it renders, not through Flight. Flight would call `then` on the prop
      // while serializing it, so every client page would count as reading the
      // query, and its RSC payload would carry it. Slot props arrive with the
      // route's searchParams attached, so drop them here.
      const { searchParams: _slotSearchParams, ...pageProps } = props;
      return createElement(ClientPageRoot, {
        Component: PageComponent,
        pageProps,
        ...(hasEmptyClientPageSearchParams ? { emptySearchParams: true } : {}),
      });
    }

    if (isReactOwnedAppComponent(PageComponent)) {
      // Class components and other non-function exports, which React renders
      // itself. A read marks the render dynamic only to keep this branch
      // consistent with function component pages: React 19's Flight server
      // calls any function that isn't a client reference as a function
      // component, so an ES class page can't render in RSC at all.
      const invocationProps: Record<string, unknown> = { ...props };
      if (searchParams) {
        invocationProps.searchParams = observePageSearchParamsAccess
          ? makeObservedAppPageSearchParamsThenable(pageSearchParams)
          : makeThenableParams(pageSearchParams);
      }
      return createElement(PageComponent, withUseCachePageMarker(PageComponent, invocationProps));
    }

    return createElement(
      createPageInvoker(
        PageComponent,
        props,
        renderDependency,
        tagError,
      ) as unknown as AppPageComponent,
    );
  };
  // A server page's invocation, which releases its render dependency and tags
  // what the page throws with where it renders.
  const createPageInvoker = (
    PageComponent: AppPageComponent,
    props: Readonly<Record<string, unknown>>,
    renderDependency?: AppPageRenderDependency | null,
    tagError?: (error: unknown) => unknown,
  ) => {
    const PageInvoker = () => {
      const invocationProps: Record<string, unknown> = { ...props };
      if (searchParams) {
        invocationProps.searchParams = observePageSearchParamsAccess
          ? makeObservedAppPageSearchParamsThenable(pageSearchParams)
          : makeThenableParams(pageSearchParams);
      }

      try {
        // Like Next.js (create-component-tree.tsx), a "use cache" page
        // component receives `$$isPage` so its cache omits searchParams.
        const result = invokeAppComponent(
          PageComponent,
          withUseCachePageMarker(PageComponent, invocationProps),
          tagError,
        );
        if (isPromiseLike(result)) {
          if (renderDependency) {
            // A declared-async page reaches its first continuation before this
            // microtask. That is enough for the Next.js pattern where the page
            // awaits params and establishes request-scoped state for a parent
            // layout. Do not wait for the complete page result: doing so turns
            // an ancestor Suspense boundary into a blocking render.
            void Promise.resolve().then(() => renderDependency.release());
          }
          return Promise.resolve(result).then(
            (resolvedResult) =>
              renderDependency
                ? renderAfterAppDependencies(
                    resolvedResult as React.ReactNode,
                    renderDependency.resultDependencies,
                  )
                : (resolvedResult as React.ReactNode),
            tagError === undefined
              ? undefined
              : (error: unknown) => {
                  throw tagError(error);
                },
          );
        }
        renderDependency?.release();
        return renderDependency
          ? renderAfterAppDependencies(
              result as React.ReactNode,
              renderDependency.resultDependencies,
            )
          : result;
      } catch (error) {
        if (isAppRenderSuspension(error)) {
          // React requires its internal use() suspension value to be rethrown
          // immediately. With loading UI, release from a microtask so the
          // page-entry Suspense boundary can serialize its fallback. Without
          // loading UI, the page retry releases the dependency after it can
          // render, preserving the same page-before-layout ordering as an
          // ordinary async return.
          if (renderDependency && hasPageLoadingBoundary) {
            void Promise.resolve().then(() => renderDependency.release());
          }
          throw error;
        }
        renderDependency?.release();
        throw tagError === undefined ? error : tagError(error);
      }
    };
    return PageInvoker;
  };
  const pageSearchParamsThenable = searchParams ? makeThenableParams(pageSearchParams) : undefined;

  const mountedSlots = parseMountedSlotsHeader(mountedSlotsHeader);

  // Next.js renders a page's MetadataOutlet in the page's own segment, so a
  // slot intercept's generateMetadata() signal reaches the intercepting route's
  // boundaries inside the slot, and the source page stays beside it.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
  const interceptMetadataOutlet =
    headOptions.hiddenParallelRoutes || headOptions.outletParallelRouteIndex !== null
      ? (() => {
          const outlet = createElement(AppPageInterceptMetadataOutlet, {
            head: createAppPageRouteHeadRef(resolveHead),
          });
          return streamGeneratedHead ? createElement(Suspense, { fallback: null }, outlet) : outlet;
        })()
      : null;
  // With parallelRouteMetadata, Next.js renders a MetadataOutlet in every
  // slot's page segment too, so a slot's own generateMetadata() or
  // generateViewport() error reaches that slot's boundaries. A slot its
  // layout doesn't render never throws it.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
  const slotMetadataOutlets: Record<string, React.ReactNode> = {};
  if (parallelRouteMetadata) {
    for (const input of headBranchInputs) {
      if (!("slotKey" in input) || !input.slotKey || !input.head.pageModule) continue;
      const outlet = createElement(AppPageSlotMetadataOutlet, {
        head: createAppPageRouteHeadRef(resolveHead),
        isProduction,
        slotKey: input.slotKey,
      });
      slotMetadataOutlets[input.slotKey] = streamGeneratedHead
        ? createElement(Suspense, { fallback: null }, outlet)
        : outlet;
    }
  }
  const slotOverrides = withSlotMetadataOutlets(
    buildSlotOverrides(route, params, routePath, opts, interceptMetadataOutlet),
    slotMetadataOutlets,
  );
  // For sibling intercepts, wrap the intercepting page in any layouts that
  // live under the interception marker directory (interceptLayouts). In Next.js
  // the intercepting route's segment layouts wrap the intercepting page; the
  // slot-based path handles this inside buildSlotOverrides/app-page-route-wiring,
  // but sibling intercepts bypass that path entirely. We apply the wrapping here
  // so a layout.tsx adjacent to the (.) / (..) / (...) marker dir is respected.
  // The head's error outlet renders beside the intercepting page, as Next.js's
  // MetadataOutlet does in the page segment, so the intercepting route's own
  // boundaries catch its generateMetadata() errors too.
  const createSiblingInterceptElement = (
    metadataOutlet: React.ReactNode,
  ): ReturnType<typeof createElement> | null => {
    if (!isSiblingIntercept || !EffectivePageComponent) return null;
    const pageSlot =
      pageRenderDependency && opts?.interceptLayouts?.some((layoutModule) => layoutModule?.default)
        ? createSiblingInterceptPageSlot(
            createPageInvoker(EffectivePageComponent, pageProps, pageRenderDependency),
            pageRenderDependency.release,
          )
        : null;
    let element: ReturnType<typeof createElement> = createElement(
      Fragment,
      null,
      pageSlot
        ? createElement(pageSlot.Outlet)
        : createPageElement(EffectivePageComponent, pageProps, pageRenderDependency),
      metadataOutlet,
    );

    const layoutIndexesByTreePosition = new Map<number, number[]>();
    for (const [index, layoutModule] of (opts?.interceptLayouts ?? []).entries()) {
      if (!layoutModule) continue;
      const treePosition = opts?.interceptLayoutSegments?.[index]?.length ?? 0;
      const indexes = layoutIndexesByTreePosition.get(treePosition) ?? [];
      indexes.push(index);
      layoutIndexesByTreePosition.set(treePosition, indexes);
    }
    const loadingIndexesByTreePosition = new Map<number, number>();
    for (const [index, loadingModule] of (opts?.interceptLoadings ?? []).entries()) {
      if (!loadingModule?.default) continue;
      const treePosition = opts?.interceptLoadingTreePositions?.[index];
      if (treePosition !== undefined) loadingIndexesByTreePosition.set(treePosition, index);
    }
    // Each not-found.tsx in the intercepting route, and its nearest
    // forbidden.tsx and unauthorized.tsx, belong to their own segments, as in
    // Next.js, so they catch the intercepting page's signals inside that
    // segment's layout, before the source route's boundaries. Innermost first,
    // in Next.js's per-segment order: NotFound, then Forbidden, then
    // Unauthorized.
    const notFoundsByTreePosition = new Map<number, NonNullable<TModule["default"]>>();
    for (const [index, notFoundModule] of (opts?.interceptNotFounds ?? []).entries()) {
      const treePosition = opts?.interceptNotFoundTreePositions?.[index];
      if (notFoundModule?.default && treePosition !== undefined) {
        notFoundsByTreePosition.set(treePosition, notFoundModule.default);
      }
    }
    const accessBoundaries = [
      ...(opts?.interceptForbiddens ?? []).map(
        (module, index) =>
          [module, opts?.interceptForbiddenTreePositions?.[index], ForbiddenBoundary] as const,
      ),
      ...(opts?.interceptUnauthorizeds ?? []).map(
        (module, index) =>
          [
            module,
            opts?.interceptUnauthorizedTreePositions?.[index],
            UnauthorizedBoundary,
          ] as const,
      ),
    ];
    const accessBoundaryTreePositions = accessBoundaries.flatMap(([module, treePosition]) =>
      module?.default && treePosition != null ? [treePosition] : [],
    );
    // Its error.tsx files, outside those, catch its page's errors and its
    // generateMetadata() errors inside their own segments too.
    const errorsByTreePosition = new Map<number, NonNullable<AppPageErrorModule["default"]>>();
    for (const [index, errorModule] of (opts?.interceptErrors ?? []).entries()) {
      const treePosition = opts?.interceptErrorTreePositions?.[index];
      if (errorModule?.default && treePosition !== undefined) {
        errorsByTreePosition.set(treePosition, errorModule.default);
      }
    }
    const treePositions = Array.from(
      new Set([
        ...layoutIndexesByTreePosition.keys(),
        ...loadingIndexesByTreePosition.keys(),
        ...accessBoundaryTreePositions,
        ...notFoundsByTreePosition.keys(),
        ...errorsByTreePosition.keys(),
      ]),
    ).sort((left, right) => left - right);

    for (let index = treePositions.length - 1; index >= 0; index--) {
      const treePosition = treePositions[index];
      const loadingIndex = loadingIndexesByTreePosition.get(treePosition);
      const LoadingComponent =
        loadingIndex === undefined ? null : opts?.interceptLoadings?.[loadingIndex]?.default;
      if (LoadingComponent) {
        element = createElement(Suspense, { fallback: createElement(LoadingComponent) }, element);
      }
      const NotFoundComponent = notFoundsByTreePosition.get(treePosition);
      if (NotFoundComponent) {
        element = createElement(NotFoundBoundary, {
          fallback: createElement(NotFoundComponent),
          // oxlint-disable-next-line react/no-children-prop
          children: element,
        });
      }
      for (const [module, boundaryTreePosition, AccessBoundary] of accessBoundaries) {
        const FallbackComponent = module?.default;
        if (!FallbackComponent || boundaryTreePosition !== treePosition) continue;
        element = createElement(AccessBoundary, {
          fallback: createElement(FallbackComponent),
          // oxlint-disable-next-line react/no-children-prop
          children: element,
        });
      }
      const ErrorComponent = errorsByTreePosition.get(treePosition);
      if (ErrorComponent) {
        element = createElement(ErrorBoundary, {
          fallback: ErrorComponent,
          // oxlint-disable-next-line react/no-children-prop
          children: element,
        });
      }

      const layoutIndexes = layoutIndexesByTreePosition.get(treePosition) ?? [];
      for (let layoutOffset = layoutIndexes.length - 1; layoutOffset >= 0; layoutOffset--) {
        const layoutIndex = layoutIndexes[layoutOffset];
        const layoutModule = opts?.interceptLayouts?.[layoutIndex];
        if (!layoutModule) continue;
        const interceptLayoutSegments = opts?.interceptLayoutSegments?.[layoutIndex] ?? [];
        const LayoutComponent = traceGetLayoutOrPageModule(
          resolveInterceptLayoutTraceSegment(
            opts?.interceptBranchSegments,
            interceptLayoutSegments,
          ),
          () => layoutModule.default,
        );
        if (!LayoutComponent) continue;
        const interceptLayoutParams = resolveInterceptLayoutParams(
          opts?.interceptBranchSegments ?? interceptLayoutSegments,
          interceptLayoutSegments,
          effectiveParams,
        );
        element = createElement(
          LayoutComponent,
          withUseCacheLayoutMarker(LayoutComponent, {
            params: makeThenableParams(interceptLayoutParams),
          }),
          element,
        );
      }
    }
    return pageSlot
      ? createElement(Fragment, null, createElement(pageSlot.Starter), element)
      : element;
  };

  // The page the render shows, and a sibling interception's own files, which
  // the builder wires itself. The route wiring reports the rest.
  if (recordSegmentModule) {
    const leafTreePosition = route.routeSegments?.length ?? 0;
    if (
      !isSiblingIntercept &&
      !retainsInterceptionSource &&
      renderMode !== APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL
    ) {
      recordSegmentModule(effectivePageModule, "page", leafTreePosition + 1);
    }
    if (isSiblingIntercept && renderMode !== APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL) {
      // An interception's tree positions count from the folder holding its
      // marker.
      const markerIndex =
        opts?.interceptSourcePageSegments?.findIndex((segment) =>
          ["(.)", "(..)", "(...)"].some((marker) => segment.startsWith(marker)),
        ) ?? -1;
      const interceptBase = markerIndex >= 0 ? markerIndex : leafTreePosition;
      const interceptLeaf = interceptBase + (opts?.interceptBranchSegments?.length ?? 0);
      for (const [index, layoutModule] of (opts?.interceptLayouts ?? []).entries()) {
        const layoutSegments = opts?.interceptLayoutSegments?.[index];
        recordSegmentModule(
          layoutModule,
          "layout",
          layoutSegments ? interceptBase + layoutSegments.length : interceptLeaf,
        );
      }
      recordSegmentModule(opts?.interceptPage, "page", interceptLeaf + 1);
      for (const [modules, treePositions, convention] of [
        [opts?.interceptErrors, opts?.interceptErrorTreePositions, "error"],
        [opts?.interceptLoadings, opts?.interceptLoadingTreePositions, "loading"],
        [opts?.interceptNotFounds, opts?.interceptNotFoundTreePositions, "not-found"],
        [opts?.interceptForbiddens, opts?.interceptForbiddenTreePositions, "forbidden"],
        [opts?.interceptUnauthorizeds, opts?.interceptUnauthorizedTreePositions, "unauthorized"],
      ] as const) {
        for (const [index, module] of (modules ?? []).entries()) {
          const treePosition = treePositions?.[index];
          recordSegmentModule(
            module,
            convention,
            treePosition === undefined ? interceptLeaf : interceptBase + treePosition,
          );
        }
      }
      recordSegmentModule(
        opts?.interceptNotFound,
        "not-found",
        opts?.interceptNotFoundTreePosition == null
          ? interceptLeaf
          : interceptBase + opts.interceptNotFoundTreePosition,
      );
    }
  }
  const pageElements = traceCreateComponentTree(() => {
    if (effectivePageModule) {
      traceGetLayoutOrPageModule(APP_PAGE_SEGMENT_KEY, () => effectivePageModule);
    }
    return buildAppPageElements({
      element:
        !isSiblingIntercept && !retainsInterceptionSource && EffectivePageComponent
          ? createPageElement(
              EffectivePageComponent,
              pageProps,
              pageRenderDependency,
              tagAppPagePageError,
            )
          : rendersWholeInterceptingRoute
            ? // Without a `default`, Next.js renders nothing in the
              // intercepting route's children. The keyed fragment keeps the
              // entry apart from a loading shell's, which carries no page.
              createElement(Fragment, { key: "default" })
            : null,
      renderElementWithMetadataOutlet:
        isSiblingIntercept && EffectivePageComponent ? createSiblingInterceptElement : null,
      createPageElement(component, props, slotLayoutIndex, slotNotFoundBoundary) {
        return createPageElement(
          component,
          props,
          null,
          slotLayoutIndex === undefined
            ? undefined
            : (error) => tagAppPageSlotError(error, slotLayoutIndex, slotNotFoundBoundary),
        );
      },
      // Fall back to vinext's built-in default global error module so that
      // uncaught client render errors are caught by the route-level
      // <ErrorBoundary> wrapper in app-page-route-wiring.tsx, mirroring
      // Next.js's behavior when the user has not defined app/global-error.tsx.
      globalErrorModule:
        globalErrorModule ?? (DEFAULT_GLOBAL_ERROR_MODULE as unknown as TErrorModule),
      isRscRequest,
      isUncacheableRender,
      routeTreeOnlyPrefetchShell,
      interceptionId: opts?.interceptionId ?? null,
      interceptionSourceRetention: retainsInterceptionSource
        ? {
            ownerTreePosition: retainedSourceHead?.ownerTreePosition ?? null,
            retainsHead: retainsSourceHead,
            retainsPage: EffectivePageComponent != null,
          }
        : null,
      mountedLayouts,
      mountedSlots,
      onRenderSegmentModule: recordSegmentModule,
      makeThenableParams,
      matchedParams: params,
      pageRenderDependency,
      metadataPlacement,
      resolveHead,
      resolvedMetadataPathname: routePath,
      routeFonts: options.routeFonts ?? null,
      scriptNonce: options.scriptNonce,
      streamingMetadataOutletSuspended: streamGeneratedHead,
      renderIdentity,
      routePath,
      semanticPageIdentity,
      semanticInterceptionTargetRouteId: opts?.interceptTargetRouteGraphId ?? null,
      siblingInterceptSegmentKeys: isSiblingIntercept
        ? resolveSiblingInterceptSegmentKeys(
            sourcePageSegments,
            route.routeSegments,
            opts,
            params,
            effectiveParams,
          )
        : null,
      sourcePageSegments,
      rootNotFoundModule: rootNotFoundModule ?? null,
      rootForbiddenModule: rootForbiddenModule ?? null,
      rootUnauthorizedModule: rootUnauthorizedModule ?? null,
      route,
      searchParams: pageSearchParamsThenable,
      slotOverrides,
      renderMode,
      wholeInterceptionSource: rendersWholeInterceptingRoute
        ? renderIdentity.interceptionContext
        : null,
    });
  });

  if (segmentFiles) {
    const { assertAppPageSegmentDefaultExports, createAppPageSegmentPagePath } =
      await import("./app-segment-default-export.js");
    // Like Next.js, the render names every segment by its App path: an
    // interception's is the intercepting route's.
    const isIntercepting = !!opts?.interceptSlotKey && !!opts.interceptPage;
    assertAppPageSegmentDefaultExports(
      createAppPageSegmentPagePath(
        (isIntercepting ? opts?.interceptSourcePageSegments : null) ?? route.routeSegments ?? [],
      ),
      segmentFiles,
      { bailsOutOfDynamicSegments: isPrerenderingRender },
    );
  }
  return pageElements;
}

/**
 * The pathname a route's slots take their own params from. Beneath a slot
 * intercept the route renders for the source, under the target's URL, and the
 * client keeps the source's other slots as the source's own render gave them,
 * with params from the source's pathname. It stays as the client sent it, the
 * form the payload's route identity takes too.
 */
function resolveSlotParamsPathname(
  routePath: string,
  opts: AppPageInterceptOptions | null | undefined,
): string {
  if (
    opts?.rendersInterceptionSource !== true ||
    !opts.interceptSourceMatchedUrl ||
    !opts.interceptSlotKey ||
    opts.interceptSlotKey === SIBLING_PAGE_INTERCEPT_SLOT_KEY
  ) {
    return routePath;
  }
  return opts.interceptSourceMatchedUrl.split("?")[0];
}

/**
 * Build the per-request `slotOverrides` map. Combines:
 *  - Interception overrides (existing behavior — swap in the intercepting page
 *    and its layouts when the request is intercepted into this slot).
 *  - Slot-specific param extraction for inherited slots whose URL pattern
 *    has different param names than the route's. The runtime matches the
 *    cleaned request path against `slot.slotPatternParts` to produce
 *    slot-scoped params, which `app-page-route-wiring` then hands to the
 *    slot page instead of the route's matched params.
 *
 * `routePath` is the already-normalized request pathname (basePath stripped).
 * Re-parsing `request.url` here would re-introduce the basePath and silently
 * break the match for any app that configures one.
 */
function buildSlotOverrides<TModule extends AppPageModule, TErrorModule extends AppPageErrorModule>(
  route: AppPageBuildRoute<TModule, TErrorModule>,
  routeParams: AppPageParams,
  routePath: string,
  opts?: AppPageInterceptOptions<TModule> | null,
  interceptMetadataOutlet?: React.ReactNode,
): Readonly<Record<string, AppPageSlotOverride<TModule>>> | null {
  const overrides: Record<string, AppPageSlotOverride<TModule>> = {};

  if (
    opts &&
    opts.interceptSlotKey &&
    opts.interceptPage &&
    opts.interceptSlotKey !== SIBLING_PAGE_INTERCEPT_SLOT_KEY
  ) {
    overrides[opts.interceptSlotKey] = {
      branchSegments: opts.interceptBranchSegments ?? null,
      identitySegments: resolveInterceptedSlotIdentitySegments(
        opts.interceptSourcePageSegments,
        opts.interceptSlotKey,
      ),
      forbiddenModules: opts.interceptForbiddens ?? null,
      forbiddenTreePositions: opts.interceptForbiddenTreePositions ?? null,
      layoutModules: opts.interceptLayouts || null,
      layoutSegments: opts.interceptLayoutSegments ?? null,
      loadingModules: opts.interceptLoadings || null,
      loadingTreePositions: opts.interceptLoadingTreePositions ?? null,
      metadataOutlet: interceptMetadataOutlet ?? null,
      notFoundModules: opts.interceptNotFounds ?? null,
      notFoundTreePositions: opts.interceptNotFoundTreePositions ?? null,
      pageModule: opts.interceptPage,
      params: opts.interceptParams || routeParams,
      routeSegments: resolveInterceptedSlotSegments(
        opts.interceptSourcePageSegments,
        opts.interceptSlotKey,
      ),
      unauthorizedModules: opts.interceptUnauthorizeds ?? null,
      unauthorizedTreePositions: opts.interceptUnauthorizedTreePositions ?? null,
      errorModules: opts.interceptErrors ?? null,
      errorTreePositions: opts.interceptErrorTreePositions ?? null,
    };
  }

  const slotParamOverrides = resolveSlotParamOverrides(
    route,
    resolveSlotParamsPathname(routePath, opts),
  );
  for (const [slotKey, params] of Object.entries(slotParamOverrides ?? {})) {
    const existing = overrides[slotKey];
    overrides[slotKey] = existing ? { ...existing, params: existing.params ?? params } : { params };
  }

  return Object.keys(overrides).length > 0 ? overrides : null;
}

/**
 * The state key of each segment a sibling intercept's levels retain, from the
 * app root down to the segment its element renders, so its Activity lists key
 * like Next.js's for the intercepting route: the marker segment carries its
 * marker, and a dynamic marker segment keys per value. The intercepting
 * route's own layouts and boundaries render inside its page element, so the
 * levels stop above the first of them.
 */
export function resolveSiblingInterceptSegmentKeys(
  sourcePageSegments: readonly string[] | null | undefined,
  routeSegments: readonly string[] | null | undefined,
  opts: AppPageInterceptOptions | null | undefined,
  routeParams: AppPageParams,
  interceptParams: AppPageParams,
): readonly string[] | null {
  if (!sourcePageSegments || !routeSegments) return null;
  const markerIndex = sourcePageSegments.findIndex((segment) =>
    APP_PAGE_INTERCEPTION_MARKER_TRAVERSALS.some(({ prefix }) => segment.startsWith(prefix)),
  );
  if (markerIndex < 0) return null;
  // The levels above the marker are the rendered route's own spine. Only key
  // them by the intercepting route when that spine is exactly the marker's
  // parent directory; any other source keeps its route template keys.
  if (
    routeSegments.length !== markerIndex ||
    routeSegments.some((segment, index) => segment !== sourcePageSegments[index])
  ) {
    return null;
  }
  // Intercept tree positions count from the directory that owns the marker.
  const branchTreePositions = [
    ...(opts?.interceptLayouts ?? []).flatMap((layoutModule, index) =>
      layoutModule?.default ? [opts?.interceptLayoutSegments?.[index]?.length ?? 0] : [],
    ),
    ...(opts?.interceptLoadingTreePositions ?? []),
    ...(opts?.interceptNotFoundTreePositions ?? []),
    ...(opts?.interceptForbiddenTreePositions ?? []),
    ...(opts?.interceptUnauthorizedTreePositions ?? []),
    ...(opts?.interceptErrorTreePositions ?? []),
  ];
  const segmentCount = Math.max(
    markerIndex,
    Math.min(sourcePageSegments.length, markerIndex + Math.min(...branchTreePositions) - 1),
  );
  return sourcePageSegments.slice(0, segmentCount).map((segment, index) => {
    const marker =
      index === markerIndex
        ? APP_PAGE_INTERCEPTION_MARKER_TRAVERSALS.find(({ prefix }) => segment.startsWith(prefix))
        : undefined;
    return resolveAppPageSemanticSegmentStateKey(
      {
        marker: marker?.prefix ?? null,
        paramSource: "route",
        segment: marker ? segment.slice(marker.prefix.length) : segment,
      },
      index < markerIndex ? routeParams : interceptParams,
    );
  });
}

export const APP_PAGE_INTERCEPTION_MARKER_TRAVERSALS = [
  { prefix: "(...)", levels: Number.POSITIVE_INFINITY },
  { prefix: "(..)(..)", levels: 2 },
  { prefix: "(..)", levels: 1 },
  { prefix: "(.)", levels: 0 },
] as const;

function resolveInterceptedSlotSource(
  sourcePageSegments: readonly string[] | null | undefined,
  slotKey: string,
): Readonly<{
  marker: (typeof APP_PAGE_INTERCEPTION_MARKER_TRAVERSALS)[number];
  markerIndex: number;
  segmentStart: number;
}> | null {
  if (!sourcePageSegments) return null;

  const slotPathSeparator = slotKey.indexOf("@");
  const slotPath = slotPathSeparator >= 0 ? slotKey.slice(slotPathSeparator + 1) : "";
  const ownerSegments = slotPath.split("/").filter(Boolean);
  let segmentStart = ownerSegments.length;

  if (
    segmentStart === 0 ||
    !ownerSegments.every((segment, index) => sourcePageSegments[index] === segment)
  ) {
    let slotName: string | null = null;
    for (let index = ownerSegments.length - 1; index >= 0; index--) {
      if (ownerSegments[index].startsWith("@")) {
        slotName = ownerSegments[index];
        break;
      }
    }

    let slotIndex = -1;
    if (slotName) {
      for (let index = sourcePageSegments.length - 1; index >= 0; index--) {
        const hasOwnedMarker = sourcePageSegments
          .slice(index + 1)
          .some((segment) =>
            APP_PAGE_INTERCEPTION_MARKER_TRAVERSALS.some(({ prefix }) =>
              segment.startsWith(prefix),
            ),
          );
        if (sourcePageSegments[index] === slotName && hasOwnedMarker) {
          slotIndex = index;
          break;
        }
      }
    }
    if (slotIndex < 0) return null;
    segmentStart = slotIndex + 1;
  }

  const markerOffset = sourcePageSegments
    .slice(segmentStart)
    .findIndex((segment) =>
      APP_PAGE_INTERCEPTION_MARKER_TRAVERSALS.some(({ prefix }) => segment.startsWith(prefix)),
    );
  if (markerOffset < 0) return null;
  const markerIndex = segmentStart + markerOffset;
  const markerSegment = sourcePageSegments[markerIndex];
  const marker = APP_PAGE_INTERCEPTION_MARKER_TRAVERSALS.find(({ prefix }) =>
    markerSegment.startsWith(prefix),
  );
  return marker ? { marker, markerIndex, segmentStart } : null;
}

function isInterceptedSlotIdentitySegment(segment: string): boolean {
  return !segment.startsWith("@");
}

function isVisibleInterceptedSlotSegment(segment: string): boolean {
  return isInterceptedSlotIdentitySegment(segment) && !isAppPageRouteGroupSegment(segment);
}

/**
 * Resolve the slot's semantic branch: the segments that give the intercepted
 * slot its identity, with the interception marker split off and each segment
 * already bound to the param map that owns it (the route's params up to the
 * marker, the slot's params from the marker on).
 */
export function resolveInterceptedSlotIdentitySegments(
  sourcePageSegments: readonly string[] | null | undefined,
  slotKey: string,
): readonly AppPageSemanticSegment[] | null {
  const source = resolveInterceptedSlotSource(sourcePageSegments, slotKey);
  if (!source || !sourcePageSegments) return null;
  const semanticSegments: AppPageSemanticSegment[] = [];
  let beforeMarker = true;
  for (let index = source.segmentStart; index < sourcePageSegments.length; index++) {
    const segment = sourcePageSegments[index];
    if (!isInterceptedSlotIdentitySegment(segment)) continue;
    const isMarkerSegment = index === source.markerIndex;
    semanticSegments.push({
      marker: isMarkerSegment ? source.marker.prefix : null,
      paramSource: beforeMarker && !isMarkerSegment ? "route" : "slot",
      segment: isMarkerSegment ? segment.slice(source.marker.prefix.length) : segment,
    });
    if (isMarkerSegment) beforeMarker = false;
  }
  return semanticSegments;
}

export function resolveInterceptedSlotSegments(
  sourcePageSegments: readonly string[] | null | undefined,
  slotKey: string,
): readonly string[] | null {
  const source = resolveInterceptedSlotSource(sourcePageSegments, slotKey);
  if (!source || !sourcePageSegments) return null;
  const { marker, markerIndex, segmentStart } = source;
  const routeSegments = sourcePageSegments
    .slice(segmentStart, markerIndex)
    .filter(isVisibleInterceptedSlotSegment);
  const markerSegment = sourcePageSegments[markerIndex];

  if (Number.isFinite(marker.levels)) {
    routeSegments.splice(Math.max(0, routeSegments.length - marker.levels), marker.levels);
  } else {
    routeSegments.length = 0;
  }

  const targetSegment = markerSegment.slice(marker.prefix.length);
  if (targetSegment) routeSegments.push(targetSegment);
  routeSegments.push(
    ...sourcePageSegments.slice(markerIndex + 1).filter(isVisibleInterceptedSlotSegment),
  );

  return routeSegments;
}

/**
 * The not-found file nearest the intercepted slot's owner, at or above it: the
 * route's own when it sits there, or else the deepest segment's, which can sit
 * on a segment without a layout.
 */
function resolveRetainedSourceNotFound<TModule>(
  route: {
    notFound?: TModule | null;
    notFoundTreePosition?: number | null;
    segmentNotFounds?: readonly (TModule | null | undefined)[] | null;
    segmentNotFoundTreePositions?: readonly number[] | null;
  },
  ownerTreePosition: number | undefined,
): { notFound: TModule | null; notFoundTreePosition: number | null } {
  if (ownerTreePosition === undefined) return { notFound: null, notFoundTreePosition: null };
  const { file, treePosition } = resolveOwnerLevelAccessFile(
    route.notFound,
    route.notFoundTreePosition,
    route.segmentNotFounds,
    route.segmentNotFoundTreePositions,
    ownerTreePosition,
  );
  return { notFound: file, notFoundTreePosition: treePosition };
}

/** The parts of a route the head of a render of an interception's source reads. */
type InterceptionSourceHeadRoute<TModule> = {
  layoutTreePositions?: readonly number[] | null;
  layouts: readonly (TModule | null | undefined)[];
  notFound?: TModule | null;
  notFoundTreePosition?: number | null;
  notFounds?: readonly (TModule | null | undefined)[] | null;
  routeSegments?: readonly string[] | null;
  segmentNotFounds?: readonly (TModule | null | undefined)[] | null;
  segmentNotFoundTreePositions?: readonly number[] | null;
  slots?: Readonly<
    Record<
      string,
      { layoutIndex?: number; name?: string | null; ownerTreePosition?: number | null }
    >
  > | null;
};

/**
 * The head of a render of an interception's source beneath its intercepted
 * target (`rendersInterceptionSource`), which Next.js resolves from the
 * intercepting route's tree: the layouts down to the slot's owner and the
 * intercepted slot's branch, not the segments and the other slots the client
 * keeps. Its not-found head recovers from that branch and the not-found files at or above the owner. A
 * whole intercepting route's fallbacks head with it too, when its render threw
 * before its own head started. Null when the route doesn't have the slot.
 */
export function resolveInterceptionSourceHead<
  TModule extends AppPageHeadModule,
  TRoute extends InterceptionSourceHeadRoute<TModule>,
>(options: {
  interceptSlotKey: string;
  /** The route's slot branches with the intercept in its slot (resolveActiveParallelRouteHeadInputs). */
  parallelRouteHeadInputs: readonly ActiveParallelRouteHeadInput<TModule>[];
  route: TRoute;
}): {
  interceptInput: ActiveParallelRouteHeadInput<TModule>;
  layoutModules: TRoute["layouts"];
  layoutTreePositions: readonly number[] | null;
  notFoundRoute: TRoute;
  ownerTreePosition: number | undefined;
} | null {
  const { interceptSlotKey, route } = options;
  const interceptInput = options.parallelRouteHeadInputs.find(
    (input) => input.slotKey === interceptSlotKey,
  );
  const slot = route.slots?.[interceptSlotKey];
  const layoutIndex = slot?.layoutIndex;
  if (!interceptInput || layoutIndex === undefined) return null;
  const layoutCount = (layoutIndex >= 0 ? layoutIndex : route.layouts.length - 1) + 1;
  const layoutModules = route.layouts.slice(0, layoutCount);
  const layoutTreePositions = route.layoutTreePositions?.slice(0, layoutCount) ?? null;
  // The folder holding the slot's directory owns it, which can sit below the
  // layout that renders it, as `app/(group)/@modal` does beneath `app/layout`.
  const ownerTreePosition = slot?.ownerTreePosition ?? route.layoutTreePositions?.[layoutCount - 1];
  return {
    interceptInput,
    layoutModules,
    layoutTreePositions,
    notFoundRoute: {
      ...route,
      ...resolveRetainedSourceNotFound(route, ownerTreePosition),
      layouts: layoutModules,
      layoutTreePositions,
      notFounds: route.notFounds?.slice(0, layoutCount),
    },
    ownerTreePosition,
  };
}

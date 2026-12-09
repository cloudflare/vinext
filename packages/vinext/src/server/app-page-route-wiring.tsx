import {
  cloneElement,
  Fragment,
  isValidElement,
  Suspense,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  AppElementsWire,
  APP_LAYOUT_IDS_KEY,
  APP_PREFETCH_LOADING_SHELL_MARKER_KEY,
  APP_PREFETCH_LOADING_SHELL_ROUTE_STATE_KEY,
  APP_PREFETCH_LOADING_SHELL_SLOT_IDS_KEY,
  APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY,
  APP_RETAINED_ELEMENT_IDS_KEY,
  APP_ROOT_LAYOUT_KEY,
  APP_ROUTE_HEAD_ID_PREFIX,
  APP_SKIPPED_LAYOUT_IDS_KEY,
  APP_STATIC_SIBLINGS_KEY,
  APP_STREAMING_METADATA_BODY_ID_PREFIX,
  APP_STREAMING_METADATA_OUTLET_ID_PREFIX,
  normalizeAppElementsSlotBindings,
  type AppElementValue,
  type AppElements,
  type AppElementsInterception,
  type AppElementsSlotBinding,
} from "./app-elements.js";
import {
  ErrorBoundary,
  ForbiddenBoundary,
  HttpAccessFallbackPassthrough,
  GlobalErrorBoundary,
  NotFoundBoundary,
  RedirectBoundary,
  UnauthorizedBoundary,
} from "vinext/shims/error-boundary";
import { AppRouterScrollTarget } from "vinext/shims/app-router-scroll";
import DefaultGlobalError from "vinext/shims/default-global-error";
import DefaultForbidden from "vinext/shims/default-forbidden";
import DefaultNotFound from "vinext/shims/default-not-found";
import DefaultUnauthorized from "vinext/shims/default-unauthorized";
import type { AppRouteSemanticIds } from "../routing/app-route-graph.js";
import { LayoutSegmentProvider } from "vinext/shims/layout-segment-context";
import { withUseCacheLayoutMarker } from "vinext/shims/internal/app-page-props-cache-key";
import { MetadataHead, ViewportHead, type Metadata, type Viewport } from "vinext/shims/metadata";
import {
  BfcacheChildrenBoundary,
  BfcacheSegmentBoundary,
  Children,
  HttpAccessFallbackSlot,
  ParallelSlot,
  SegmentKeyBoundary,
  Slot,
} from "vinext/shims/slot";
import { StreamedIconsInsertion } from "vinext/shims/streamed-icons";
import {
  MetadataBoundary,
  OutletBoundary,
  ViewportBoundary,
} from "vinext/shims/framework-boundaries";
import { RouteFontsInsertion, type AppRouteFonts } from "vinext/shims/route-fonts";
import { fnv1a64 } from "vinext/internal/utils/hash";
import { createBfcacheChildSegmentStateKey } from "./bfcache-identity.js";
import type { AppPageParams } from "./app-page-boundary.js";
import {
  createAppRenderDependency,
  invokeAppComponentMappingErrors,
  isReactOwnedAppComponent,
  renderAfterAppDependencies,
  renderAppComponentWithDependencyBarrier,
  type AppComponentSettledCallback,
  type AppPageRenderDependency,
  type AppRenderDependency,
} from "./app-render-dependency.js";
import {
  getAppPageAccessBoundaryCatcherId,
  tagAppPageLayoutError,
  tagAppPageSlotError,
} from "./app-page-execution.js";
import { createAppPageLayoutGate, registerAppPageLayoutGate } from "./app-page-layout-gate.js";
import { keepsMountedSlot, type MountedSlots } from "./app-mounted-slots-header.js";
import { markUnreadSlotFallbackError } from "./prerender-render-error.js";
import { resolveAppPageBranchParams, resolveAppPageSegmentParams } from "./app-page-params.js";
import { probeReactServerSubtree } from "./app-page-probe.js";
import {
  APP_RSC_RENDER_MODE_NAVIGATION,
  APP_RSC_RENDER_MODE_PREFETCH_EMPTY,
  APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
  type AppRscRenderMode,
} from "./app-rsc-render-mode.js";
import {
  APP_PAGE_DEFAULT_SEGMENT_KEY,
  APP_PAGE_SEGMENT_KEY,
  createAppPageSourcePage,
  resolveAppPageChildSegments,
  resolveAppPageSegmentStateKey,
  resolveAppPageTemplateStateKey,
  type AppPageSemanticSegment,
  isAppPageRouteGroupSegment,
} from "./app-page-segment-state.js";
import { createAppPageSegmentPlan } from "./app-page-segment-plan.js";
import {
  createAppPageRouteHeadRef,
  resolveAppPageRouteHeadRef,
  type AppPageRouteHeadRef,
} from "./app-page-route-head-ref.js";
import type { AppPageRenderIdentity } from "./app-page-render-identity.js";
import {
  resolveAppPageModuleTraceSegment,
  traceGetLayoutOrPageModule,
} from "./app-page-tracing.js";

export { createAppPageSourcePage, resolveAppPageChildSegments } from "./app-page-segment-state.js";

type AppPageComponentProps = {
  children?: ReactNode;
  error?: unknown;
  params?: unknown;
  reset?: () => void;
} & Record<string, unknown>;

type AppPageComponent = ComponentType<AppPageComponentProps>;
type AppPageErrorComponent = ComponentType<{ error: unknown; reset: () => void }>;
const APP_PAGE_SLOT_SEGMENT_KEY = "(__SLOT__)";
const APP_PAGE_LAYOUT_PROBE_CHILD = <Fragment />;
const DEFAULT_GLOBAL_ERROR_COMPONENT = DefaultGlobalError as AppPageErrorComponent;
const DEFAULT_NOT_FOUND_COMPONENT = DefaultNotFound as AppPageComponent;
const DEFAULT_FORBIDDEN_COMPONENT = DefaultForbidden as AppPageComponent;
const DEFAULT_UNAUTHORIZED_COMPONENT = DefaultUnauthorized as AppPageComponent;

function resolveSlotLayoutParams(
  routeSegments: readonly string[],
  treePosition: number,
  params: AppPageParams,
): AppPageParams {
  return resolveAppPageBranchParams(routeSegments, treePosition, params);
}

export type AppPageModule = Record<string, unknown> & {
  default?: AppPageComponent | null | undefined;
};

export type AppPageErrorModule = Record<string, unknown> & {
  default?: AppPageErrorComponent | null | undefined;
};

export type AppPageRouteWiringSlot<
  TModule extends AppPageModule = AppPageModule,
  TErrorModule extends AppPageErrorModule = AppPageErrorModule,
> = {
  /** Graph-owned semantic slot identity. */
  id?: string | null;
  /** Slot prop name passed to the owning layout (e.g. "modal" from @modal). */
  name: string;
  default?: TModule | null;
  configLayouts?: readonly (TModule | null | undefined)[] | null;
  configLayoutTreePositions?: readonly number[] | null;
  /** For each of `configLayouts`, the prop the slot page's branch goes in. */
  configLayoutPageSlots?: readonly string[] | null;
  /** The slots `configLayouts` hold, and their modules flattened. */
  configLayoutSlots?: readonly AppPageInterceptLayoutSlot[] | null;
  configLayoutSlotModules?: readonly unknown[] | null;
  error?: TErrorModule | null;
  errors?: readonly (TErrorModule | null | undefined)[] | null;
  errorTreePositions?: readonly number[] | null;
  layout?: TModule | null;
  layoutIndex: number;
  loading?: TModule | null;
  loadings?: readonly (TModule | null | undefined)[] | null;
  loadingTreePositions?: readonly number[] | null;
  ownerTreePosition?: number | null;
  notFound?: TModule | null;
  notFoundTreePosition?: number | null;
  notFounds?: readonly (TModule | null | undefined)[] | null;
  notFoundTreePositions?: readonly number[] | null;
  page?: TModule | null;
  routeSegments?: readonly string[] | null;
  /**
   * Full URL pattern parts for the slot's mirrored sub-page. Set when the
   * slot's params may differ from the route's (e.g. inherited slot whose
   * dynamic markers have different names than the route's). The runtime
   * matches the request URL against these parts to extract slot params.
   */
  slotPatternParts?: readonly string[] | null;
  /** Param names captured by `slotPatternParts`, in order. */
  slotParamNames?: readonly string[] | null;
};

export type AppPageRouteWiringRoute<
  TModule extends AppPageModule = AppPageModule,
  TErrorModule extends AppPageErrorModule = AppPageErrorModule,
> = {
  ids?: AppRouteSemanticIds | null;
  error?: TErrorModule | null;
  errorPaths?: readonly TErrorModule[] | null;
  errors?: readonly (TErrorModule | null | undefined)[] | null;
  errorTreePositions?: readonly number[] | null;
  layoutTreePositions?: readonly number[] | null;
  layouts: readonly (TModule | null | undefined)[];
  loading?: TModule | null;
  loadings?: readonly (TModule | null | undefined)[] | null;
  loadingTreePositions?: readonly number[] | null;
  notFound?: TModule | null;
  notFounds?: readonly (TModule | null | undefined)[] | null;
  notFoundTreePosition?: number | null;
  forbidden?: TModule | null;
  forbiddenTreePosition?: number | null;
  forbiddens?: readonly (TModule | null | undefined)[] | null;
  unauthorized?: TModule | null;
  unauthorizedTreePosition?: number | null;
  unauthorizeds?: readonly (TModule | null | undefined)[] | null;
  /**
   * Every segment's not-found, forbidden and unauthorized file, with or
   * without a layout, aligned with the matching tree positions. Without them,
   * only the files beside a layout wrap the tree.
   */
  segmentNotFounds?: readonly (TModule | null | undefined)[] | null;
  segmentNotFoundTreePositions?: readonly number[] | null;
  segmentForbiddens?: readonly (TModule | null | undefined)[] | null;
  segmentForbiddenTreePositions?: readonly number[] | null;
  segmentUnauthorizeds?: readonly (TModule | null | undefined)[] | null;
  segmentUnauthorizedTreePositions?: readonly number[] | null;
  routeSegments?: readonly string[];
  childrenRouteSegments?: readonly string[] | null;
  /**
   * Keyed by stable slot id (name + owner path), not necessarily the slot prop name.
   */
  slots?: Readonly<Record<string, AppPageRouteWiringSlot<TModule, TErrorModule>>> | null;
  /** The page is a `default.tsx`, as the owner's in a whole intercepting route. */
  pageIsDefault?: boolean;
  childrenSlot?: {
    /** Graph-owned semantic identity; the wire address is derived from ownerTreePath. */
    id: string;
    ownerTreePath: string;
    state: AppElementsSlotBinding["state"];
    /** A slot sub-route whose children its route segments don't describe. */
    synthetic?: boolean;
    /**
     * The owner layout has no `children` slot at all: with
     * `experimental.explicitParallelRouteChildren`, Next.js leaves it out of
     * the loader tree when no ordinary route content declares it.
     */
    omitted?: boolean;
  } | null;
  /**
   * Static sibling segment names at each dynamic URL level for this route. Used
   * by the client router to determine if a cached prefetch of the dynamic
   * route can be reused when navigating to a static sibling URL.
   *
   * Mirrors Next.js's `staticSiblings` tuple element on the loader-tree
   * dynamic segments — see `.nextjs-ref/packages/next/src/shared/lib/app-router-types.ts`
   * (DynamicSegmentTuple) and the loader emit in
   * `packages/next/src/build/webpack/loaders/next-app-loader/index.ts`.
   *
   * Issue: https://github.com/cloudflare/vinext/issues/1525
   */
  staticSiblings?: readonly string[] | null;
  templateTreePositions?: readonly number[] | null;
  templates?: readonly (TModule | null | undefined)[] | null;
};

/**
 * A parallel slot of an intercepting route's layout besides the one its page
 * renders in: the layout it belongs to, its prop, whether it shows the slot's
 * `default`, and how many segments it has. In the flattened module list each
 * segment takes five entries (layout, template, error, loading, not-found,
 * null where it has none) and the page or default follows (see InterceptLayoutSlot in
 * routing/app-route-graph.ts).
 */
export type AppPageInterceptLayoutSlot = {
  isDefault: boolean;
  layoutIndex: number;
  name: string;
  segmentCount: number;
};

/**
 * A folder on a slot intercept's page path that holds the next `@slot` of
 * that path and declares `children`: its depth below the slot root, and
 * whether its `children` renders a default there (see InterceptBranchChildren
 * in routing/app-route-graph.ts).
 */
export type AppPageInterceptBranchChildren = {
  depth: number;
  isDefault: boolean;
};

const INTERCEPT_LAYOUT_SLOT_SEGMENT_MODULES = 5;

export type AppPageSlotOverride<TModule extends AppPageModule = AppPageModule> = {
  branchSegments?: readonly string[] | null;
  /** Route-matcher-resolved semantic branch, aligned with the flattened branch. */
  identitySegments?: readonly AppPageSemanticSegment[] | null;
  layoutSegments?: readonly (readonly string[])[] | null;
  layoutModules?: readonly (TModule | null | undefined)[] | null;
  /** For each of `layoutModules`, the prop the page's branch goes in. */
  layoutPageSlots?: readonly string[] | null;
  /** The other slots of `layoutModules`, and their modules flattened. */
  layoutSlots?: readonly AppPageInterceptLayoutSlot[] | null;
  layoutSlotModules?: readonly unknown[] | null;
  loadingModules?: readonly (TModule | null | undefined)[] | null;
  loadingTreePositions?: readonly number[] | null;
  /**
   * Rendered beside the override's page, inside the slot's boundaries, as
   * Next.js renders a page's MetadataOutlet in the page's own segment.
   */
  metadataOutlet?: ReactNode;
  /** The intercepting route's not-found.tsx files and their branch tree positions. */
  notFoundModules?: readonly (TModule | null | undefined)[] | null;
  notFoundTreePositions?: readonly number[] | null;
  /** The intercepting route's forbidden.tsx files and their branch tree positions. */
  forbiddenModules?: readonly (TModule | null | undefined)[] | null;
  forbiddenTreePositions?: readonly number[] | null;
  /** The intercepting route's unauthorized.tsx files and their branch tree positions. */
  unauthorizedModules?: readonly (TModule | null | undefined)[] | null;
  unauthorizedTreePositions?: readonly number[] | null;
  /** The intercepting route's error.tsx files and their branch tree positions. */
  errorModules?: readonly (AppPageErrorModule | null | undefined)[] | null;
  errorTreePositions?: readonly number[] | null;
  /**
   * The page module to render for this slot. Optional — when omitted, the
   * slot's existing `page` is used (e.g. when the override only changes the
   * slot's `params` for an inherited mirror with distinct param names).
   */
  pageModule?: TModule | null;
  params?: AppPageParams;
  props?: Readonly<Record<string, unknown>>;
  routeSegments?: readonly string[] | null;
  /**
   * The slot's segments as useSelectedLayoutSegments() reads them, when they
   * differ from `routeSegments`: an intercepting route's are its directories
   * below the slot, as Next.js's loader tree names them.
   */
  selectedSegments?: readonly string[] | null;
  /**
   * For each of `layoutModules`, the segments below it for each prop it
   * renders, which its own LayoutSegmentProvider holds. Null for one that
   * gets none.
   */
  layoutSegmentMaps?: readonly (Readonly<Record<string, readonly string[]>> | null)[] | null;
};

export type AppPageLayoutEntry<
  TModule extends AppPageModule = AppPageModule,
  TErrorModule extends AppPageErrorModule = AppPageErrorModule,
> = {
  errorModule?: TErrorModule | null | undefined;
  forbiddenModule?: TModule | null | undefined;
  id: string;
  layoutModule?: TModule | null | undefined;
  notFoundModule?: TModule | null | undefined;
  unauthorizedModule?: TModule | null | undefined;
  treePath: string;
  treePosition: number;
};

type BuildAppPageRouteElementOptions<
  TModule extends AppPageModule = AppPageModule,
  TErrorModule extends AppPageErrorModule = AppPageErrorModule,
> = {
  element: ReactNode;
  /**
   * Builds the page element around the head's error outlet, in place of
   * `element`, for a page whose own boundaries must catch its
   * generateMetadata() errors, such as a sibling intercepting route's.
   */
  renderElementWithMetadataOutlet?: ((metadataOutlet: ReactNode) => ReactNode) | null;
  globalErrorModule?: TErrorModule | null;
  makeThenableParams: MakeThenableParams;
  matchedParams: AppPageParams;
  metadataPlacement?: "body" | "head";
  /**
   * Starts resolving the page's head. The head, its streamed body tags and its
   * error outlet each call this while Flight renders them, so callers memoise
   * it per render with React's `cache()`. Without it the head has no metadata.
   */
  resolveHead?: (() => AppPageRouteHead) | null;
  resolvedMetadataPathname?: string;
  /**
   * The route's server-component font rules and preloads, which the payload
   * carries for the browser to add after a client navigation.
   */
  routeFonts?: AppRouteFonts | null;
  scriptNonce?: string;
  streamingMetadataOutletSuspended?: boolean;
  rootForbiddenModule?: TModule | null;
  rootNotFoundModule?: TModule | null;
  rootUnauthorizedModule?: TModule | null;
  route: AppPageRouteWiringRoute<TModule, TErrorModule>;
  createPageElement?: (
    component: AppPageComponent,
    props: Readonly<Record<string, unknown>>,
    /** For a parallel slot's page or default: the layout that renders the slot. */
    slotLayoutIndex?: number,
    /** The id of the slot's own not-found boundary that catches its notFound(). */
    slotNotFoundBoundary?: string,
  ) => ReactNode;
  pageRenderDependency?: AppPageRenderDependency | null;
  searchParams?: unknown;
  slotOverrides?: Readonly<Record<string, AppPageSlotOverride<TModule>>> | null;
};

/**
 * A parallel slot's layout, whose notFound(), forbidden() and unauthorized()
 * are caught above the layout that renders the slot, as its page's are. Next.js
 * attaches the slot's own boundaries inside that layout, so they never catch it.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
 */
/**
 * The props an intercepting route's layout takes for its slots besides the
 * one its page renders in: each slot's page at the same path, or its
 * `default`, wrapped in that slot's layouts, as Next.js renders every slot
 * of a layout in the route tree. Ref: test/e2e/app-dir/interception-dynamic-segment
 * ("should omit undeclared children and preserve parent state").
 */
export function createInterceptLayoutSlotProps(
  override: Pick<AppPageSlotOverride, "layoutSlotModules" | "layoutSlots"> | null | undefined,
  layoutIndex: number,
  props: { params: unknown; searchParams?: unknown },
): Record<string, ReactNode> {
  const slots = override?.layoutSlots ?? [];
  const modules = override?.layoutSlotModules ?? [];
  const slotProps: Record<string, ReactNode> = {};
  let offset = 0;
  for (const slot of slots) {
    const moduleCount = slot.segmentCount * INTERCEPT_LAYOUT_SLOT_SEGMENT_MODULES + 1;
    const slotModules = modules.slice(offset, offset + moduleCount) as (AppPageModule | null)[];
    offset += moduleCount;
    if (slot.layoutIndex !== layoutIndex) continue;
    const Component = getDefaultExport(slotModules[moduleCount - 1]);
    if (!Component) continue;
    let element: ReactNode = slot.isDefault ? (
      <Component params={props.params} />
    ) : (
      <Component params={props.params} searchParams={props.searchParams} />
    );
    // Each segment, innermost first, as Next.js nests them per segment:
    // layout > template > error > loading > not-found > the segment below.
    for (let index = slot.segmentCount - 1; index >= 0; index--) {
      const base = index * INTERCEPT_LAYOUT_SLOT_SEGMENT_MODULES;
      const [layoutModule, templateModule, errorModule, loadingModule, notFoundModule] =
        slotModules.slice(base, base + INTERCEPT_LAYOUT_SLOT_SEGMENT_MODULES);
      const NotFound = getDefaultExport(notFoundModule);
      if (NotFound)
        element = <NotFoundBoundary fallback={<NotFound />}>{element}</NotFoundBoundary>;
      const Loading = getDefaultExport(loadingModule);
      if (Loading) element = <Suspense fallback={<Loading />}>{element}</Suspense>;
      const ErrorComponent = getErrorBoundaryExport(errorModule as AppPageErrorModule | null);
      if (ErrorComponent)
        element = <ErrorBoundary fallback={ErrorComponent}>{element}</ErrorBoundary>;
      const Template = getDefaultExport(templateModule);
      if (Template) element = <Template>{element}</Template>;
      const Layout = getDefaultExport(layoutModule);
      if (Layout) element = <Layout params={props.params}>{element}</Layout>;
    }
    slotProps[slot.name] = element;
  }
  return slotProps;
}

function createSlotLayoutElement(
  LayoutComponent: AppPageComponent,
  props: Readonly<Record<string, unknown>>,
  slotLayoutIndex: number | undefined,
  notFoundBoundary: string | undefined,
): ReactNode {
  if (slotLayoutIndex === undefined || isReactOwnedAppComponent(LayoutComponent)) {
    return <LayoutComponent {...props} />;
  }
  const SlotLayoutInvoker = () =>
    invokeAppComponentMappingErrors(LayoutComponent, props, (error) =>
      tagAppPageSlotError(error, slotLayoutIndex, notFoundBoundary),
    );
  return <SlotLayoutInvoker />;
}

/**
 * A route layout, whose notFound(), forbidden() and unauthorized() are caught
 * above it: its own boundaries wrap only its `children`. The layout's index
 * tags what it throws, so the response's fallback finds that boundary from the
 * render. `onSettled` hears how the layout rendered.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
 */
function createRouteLayoutElement(
  LayoutComponent: AppPageComponent,
  props: Readonly<Record<string, unknown>>,
  layoutIndex: number,
  dependency: AppRenderDependency | undefined,
  onSettled: AppComponentSettledCallback | undefined,
): ReactNode {
  const mapError = (error: unknown) => tagAppPageLayoutError(error, layoutIndex);
  if (dependency) {
    return renderAppComponentWithDependencyBarrier(
      LayoutComponent,
      props,
      dependency,
      mapError,
      onSettled,
    );
  }
  if (isReactOwnedAppComponent(LayoutComponent)) return <LayoutComponent {...props} />;
  const RouteLayoutInvoker = () =>
    invokeAppComponentMappingErrors(LayoutComponent, props, mapError, onSettled);
  RouteLayoutInvoker.displayName = LayoutComponent.displayName ?? LayoutComponent.name;
  return <RouteLayoutInvoker />;
}

// One invoker per fallback file, so a file's fallback keeps one element type.
const slotFallbackInvokers = new WeakMap<AppPageComponent, ComponentType>();
const slotFallbackComponents = new WeakMap<ComponentType, AppPageComponent>();

/**
 * A slot's not-found, forbidden or unauthorized file as its boundary's
 * fallback. The RSC render builds it before the slot calls the signal, so what
 * it throws is noted as unread: it fails a static render only once the
 * document shows the fallback.
 */
function createSlotFallbackElement(FallbackComponent: AppPageComponent): ReactNode {
  if (isReactOwnedAppComponent(FallbackComponent)) return <FallbackComponent />;
  let SlotFallbackInvoker = slotFallbackInvokers.get(FallbackComponent);
  if (!SlotFallbackInvoker) {
    const invoker = () =>
      invokeAppComponentMappingErrors(FallbackComponent, {}, (error) => {
        markUnreadSlotFallbackError(error);
        return error;
      });
    invoker.displayName = FallbackComponent.displayName ?? FallbackComponent.name;
    slotFallbackInvokers.set(FallbackComponent, invoker);
    slotFallbackComponents.set(invoker, FallbackComponent);
    SlotFallbackInvoker = invoker;
  }
  return <SlotFallbackInvoker />;
}

/**
 * The file a slot fallback element renders: its own type, or the file behind
 * the invoker `createSlotFallbackElement` built for it.
 */
export function getAppPageSlotFallbackComponent(type: unknown): unknown {
  return (typeof type === "function" && slotFallbackComponents.get(type as ComponentType)) || type;
}

/**
 * A page's head as Flight renders it. `metadata` and `viewport` hold the tags
 * to render, including the HTTP access fallback's when resolution failed, so
 * they never reject. `outlet` rejects with the resolution error so the route's
 * boundaries can handle it.
 */
export type AppPageRouteHead = {
  metadata: Promise<Metadata | null>;
  outlet: Promise<null>;
  /** `null` when resolution failed: like Next.js, the head then has no viewport tags. */
  viewport: Promise<Viewport | null>;
};

// The third argument names the element the params are given to, so a shell
// that records vary params records each element's reads under it
// (shims/thenable-params.ts `ThenableParamsOptions.elementId`).
type MakeThenableParams = (
  params: AppPageParams,
  observer?: undefined,
  options?: { elementId?: string },
) => unknown;

type BuildAppPageElementsOptions<
  TModule extends AppPageModule = AppPageModule,
  TErrorModule extends AppPageErrorModule = AppPageErrorModule,
> = BuildAppPageRouteElementOptions<TModule, TErrorModule> & {
  interception?: AppElementsInterception | null;
  interceptionId?: string | null;
  interceptionContext?: string | null;
  /**
   * The render is of the source route beneath a slot intercept, which renders
   * only the intercepting route's tree: the layouts down to the intercepted
   * slot's owner and that slot. It leaves the source page, with
   * `retainsPage`, the layouts and templates below the owner, the other slots
   * and, with `retainsHead`, the head for the client to keep (see
   * app-retained-elements.ts).
   */
  interceptionSourceRetention?: Readonly<{
    /** Tree position of the folder holding the intercepted slot's directory. */
    ownerTreePosition?: number | null;
    retainsHead: boolean;
    retainsPage: boolean;
  }> | null;
  isRscRequest?: boolean;
  /**
   * The render can never be stored and, in production, is never sent with
   * static cache headers (see app-page-dispatch.ts).
   */
  isUncacheableRender?: boolean;
  /**
   * The ids of the layouts the navigating client holds, from its router
   * state tree (resolveHeldLayoutIds in app-mounted-layouts.ts). A render
   * that can never be stored leaves out the outermost layouts it names, as
   * Next.js renders only below where a navigation diverges from the client's
   * router state.
   */
  mountedLayouts?: ReadonlySet<string> | null;
  /**
   * Next.js renders this navigation's whole tree, as it does under Cache
   * Components in development, so no slot below a held layout without
   * `children` gets the metadata outlet.
   */
  usesFullTreeForNavigation?: boolean;
  /** The slots the navigating client holds (see app-mounted-slots-header.ts). */
  mountedSlots?: MountedSlots | null;
  renderIdentity?: AppPageRenderIdentity;
  /**
   * The render has no PPR (see app-page-dispatch.ts), so a loading-shell
   * prefetch without a loading boundary sends only the route tree. Without it,
   * the layouts render, as Next.js renders them with isRoutePPREnabled.
   */
  routeTreeOnlyPrefetchShell?: boolean;
  /**
   * The route params whose values decide whether the route exists (see
   * `AppElementsWire.keys.closedParamNames`), advertised in the payload.
   */
  closedParamNames?: readonly string[];
  renderMode?: AppRscRenderMode;
  /**
   * The interception source the render shows the whole intercepting route
   * for, when that source shares none of its tree (see
   * app-page-element-builder.ts).
   */
  wholeInterceptionSource?: string | null;
  routePath: string;
  semanticPageIdentity?: Readonly<{
    boundSegmentKey: string;
    interceptionGraphId: string;
    sourceBoundSegmentKey: string;
    sourceRouteGraphId: string;
  }> | null;
  semanticInterceptionTargetRouteId?: string | null;
  /**
   * A sibling intercept's segment state keys, app root first, down to the
   * segment its page element renders. Its BFCache segment levels follow these
   * rather than the source route's segments.
   */
  siblingInterceptSegmentKeys?: readonly string[] | null;
  sourcePageSegments?: readonly string[] | null;
};

export type AppPageTemplateEntry<TModule extends AppPageModule = AppPageModule> = {
  id: string;
  templateModule?: TModule | null | undefined;
  treePath: string;
  treePosition: number;
};

type AppPageErrorEntry<TErrorModule extends AppPageErrorModule = AppPageErrorModule> = {
  errorModule?: TErrorModule | null | undefined;
  treePosition: number;
};

type AppPageAccessBoundary<TModule extends AppPageModule = AppPageModule> = {
  component: AppPageComponent;
  /** `null` for a built-in page. */
  module: TModule | null;
};

type AppPageLoadingEntry<TModule extends AppPageModule = AppPageModule> = {
  loadingModule?: TModule | null | undefined;
  treePosition: number;
};

function getDefaultExport<TModule extends AppPageModule>(
  module: TModule | null | undefined,
): AppPageComponent | null {
  return module?.default ?? null;
}

function getErrorBoundaryExport<TModule extends AppPageErrorModule>(
  module: TModule | null | undefined,
): AppPageErrorComponent | null {
  return module?.default ?? null;
}

export function createAppPageTreePath(
  routeSegments: readonly string[] | null | undefined,
  treePosition: number,
): string {
  const treePathSegments = routeSegments?.slice(0, treePosition) ?? [];
  if (treePathSegments.length === 0) {
    return "/";
  }
  return `/${treePathSegments.join("/")}`;
}

/**
 * Renders the layout at `layoutIndex` with a placeholder for its children, so
 * whatever it or a component it renders throws comes out.
 */
export function probeAppPageLayout<TModule extends AppPageModule>(options: {
  layoutIndex: number;
  makeThenableParams: MakeThenableParams;
  matchedParams: AppPageParams;
  route: Pick<
    AppPageRouteWiringRoute<TModule>,
    "layoutTreePositions" | "layouts" | "routeSegments"
  >;
}): unknown {
  const treePosition = options.route.layoutTreePositions?.[options.layoutIndex] ?? 0;
  const LayoutComponent = getDefaultExport(options.route.layouts[options.layoutIndex]);
  if (!LayoutComponent) return null;
  const layoutParams = resolveAppPageSegmentParams(
    options.route.routeSegments,
    treePosition,
    options.matchedParams,
  );
  return probeReactServerSubtree(
    <LayoutComponent
      {...withUseCacheLayoutMarker(LayoutComponent, {
        params: options.makeThenableParams(layoutParams),
      })}
    >
      {APP_PAGE_LAYOUT_PROBE_CHILD}
    </LayoutComponent>,
  );
}

export function createAppPageLayoutEntries<
  TModule extends AppPageModule,
  TErrorModule extends AppPageErrorModule,
>(
  route: Pick<
    AppPageRouteWiringRoute<TModule, TErrorModule>,
    | "errors"
    | "errorTreePositions"
    | "layoutTreePositions"
    | "layouts"
    | "notFounds"
    | "routeSegments"
  > & {
    forbiddens?: readonly (TModule | null | undefined)[] | null;
    unauthorizeds?: readonly (TModule | null | undefined)[] | null;
  },
): AppPageLayoutEntry<TModule, TErrorModule>[] {
  return route.layouts.map((layoutModule, index) => {
    const treePosition = route.layoutTreePositions?.[index] ?? 0;
    const treePath = createAppPageTreePath(route.routeSegments, treePosition);
    return {
      errorModule: route.errorTreePositions ? null : (route.errors?.[index] ?? null),
      forbiddenModule: route.forbiddens?.[index] ?? null,
      id: AppElementsWire.encodeLayoutId(treePath),
      layoutModule,
      notFoundModule: route.notFounds?.[index] ?? null,
      unauthorizedModule: route.unauthorizeds?.[index] ?? null,
      treePath,
      treePosition,
    };
  });
}

function createAppPageTemplateEntries<TModule extends AppPageModule>(
  route: Pick<
    AppPageRouteWiringRoute<TModule>,
    "routeSegments" | "templateTreePositions" | "templates"
  >,
): AppPageTemplateEntry<TModule>[] {
  return (route.templates ?? []).map((templateModule, index) => {
    const treePosition = route.templateTreePositions?.[index] ?? 0;
    const treePath = createAppPageTreePath(route.routeSegments, treePosition);
    return {
      id: AppElementsWire.encodeTemplateId(treePath),
      templateModule,
      treePath,
      treePosition,
    };
  });
}

function resolveAppPageLayoutSegmentProviderSegments(
  routeSegments: readonly string[],
  treePosition: number,
  params: AppPageParams,
  rendersDefault = false,
): string[] {
  const segments = resolveAppPageChildSegments(routeSegments, treePosition, params);
  const withoutPage = segments.at(-1) === APP_PAGE_SEGMENT_KEY ? segments.slice(0, -1) : segments;
  // As in Next.js, a default.tsx in the page's place is its own `__DEFAULT__`
  // segment, so the layouts above it see that segment where the page would be.
  return rendersDefault ? [...withoutPage, APP_PAGE_DEFAULT_SEGMENT_KEY] : withoutPage;
}

/**
 * A named slot's segments as the layout rendering the slot sees them. As in
 * Next.js, the slot directory is a `(__SLOT__)` segment ahead of the slot
 * page's own segments (crates/next-core/src/app_structure.rs, and
 * next-app-loader's `'(__SLOT__)'` normalization), and a slot rendering its
 * default.tsx is one `__DEFAULT__` segment.
 */
function resolveAppPageNamedSlotSegments(
  slotRouteSegments: readonly string[] | null | undefined,
  rendersDefault: boolean,
  params: AppPageParams,
): string[] {
  if (slotRouteSegments) {
    return [
      APP_PAGE_SLOT_SEGMENT_KEY,
      ...resolveAppPageLayoutSegmentProviderSegments(slotRouteSegments, 0, params),
    ];
  }
  return rendersDefault ? [APP_PAGE_DEFAULT_SEGMENT_KEY] : [];
}

function createAppPageErrorEntries<TErrorModule extends AppPageErrorModule>(
  route: Pick<
    AppPageRouteWiringRoute<AppPageModule, TErrorModule>,
    "errorPaths" | "errors" | "errorTreePositions"
  >,
): AppPageErrorEntry<TErrorModule>[] {
  return (route.errorPaths ?? route.errors ?? []).flatMap((errorModule, index) => {
    if (!errorModule) return [];
    const treePosition = route.errorTreePositions?.[index];
    if (treePosition === undefined) return [];
    return [{ errorModule, treePosition }];
  });
}

function createAppPageLoadingEntries<TModule extends AppPageModule>(
  route: Pick<AppPageRouteWiringRoute<TModule>, "loadings" | "loadingTreePositions">,
): AppPageLoadingEntry<TModule>[] {
  return (route.loadings ?? []).flatMap((loadingModule, index) => {
    if (!loadingModule) return [];
    const treePosition = route.loadingTreePositions?.[index];
    if (treePosition === undefined) return [];
    return [{ loadingModule, treePosition }];
  });
}

function resolveAppPageLoadingEntryAtOrAbove<TModule extends AppPageModule>(
  route: Pick<AppPageRouteWiringRoute<TModule>, "loading" | "loadings" | "loadingTreePositions">,
  treePosition: number,
): AppPageLoadingEntry<TModule> | null {
  let nearest: AppPageLoadingEntry<TModule> | null = null;
  for (const entry of createAppPageLoadingEntries(route)) {
    if (
      entry.treePosition <= treePosition &&
      getDefaultExport(entry.loadingModule) !== null &&
      (nearest === null || entry.treePosition > nearest.treePosition)
    ) {
      nearest = entry;
    }
  }

  if (nearest) {
    return nearest;
  }
  // Legacy/eager route fixtures may only expose the leaf loading field.
  return getDefaultExport(route.loading) === null || !route.loading
    ? null
    : { loadingModule: route.loading, treePosition };
}

export function resolveAppPageLoadingModuleAtOrAbove<TModule extends AppPageModule>(
  route: Pick<AppPageRouteWiringRoute<TModule>, "loading" | "loadings" | "loadingTreePositions">,
  treePosition: number,
): TModule | null {
  return resolveAppPageLoadingEntryAtOrAbove(route, treePosition)?.loadingModule ?? null;
}

function getPrefetchLoadingEntry<TModule extends AppPageModule>(
  route: Pick<
    AppPageRouteWiringRoute<TModule>,
    "loading" | "loadings" | "loadingTreePositions" | "routeSegments"
  >,
): AppPageLoadingEntry<TModule> | null {
  let rootEntry: AppPageLoadingEntry<TModule> | null = null;
  let firstNestedEntry: AppPageLoadingEntry<TModule> | null = null;
  for (const [index, loadingModule] of (route.loadings ?? []).entries()) {
    if (!getDefaultExport(loadingModule)) continue;
    const treePosition = route.loadingTreePositions?.[index];
    if (treePosition === undefined) continue;
    if (treePosition === 0) {
      rootEntry ??= { loadingModule, treePosition };
    } else if (firstNestedEntry === null || treePosition < firstNestedEntry.treePosition) {
      firstNestedEntry = { loadingModule, treePosition };
    }
  }
  // The root layout is already shared for a client-side prefetch. Prefer the
  // first loading boundary below it, falling back to the root loading UI only
  // when no nested boundary exists.
  if (firstNestedEntry) return firstNestedEntry;
  if (rootEntry) return rootEntry;

  // Legacy/eager route fixtures may only expose the leaf loading field.
  return getDefaultExport(route.loading)
    ? { loadingModule: route.loading, treePosition: route.routeSegments?.length ?? 0 }
    : null;
}

function createAppPageSlotLoadingEntries<TModule extends AppPageModule>(
  slot: Pick<AppPageRouteWiringSlot<TModule>, "loading" | "loadings" | "loadingTreePositions">,
  override: Pick<AppPageSlotOverride<TModule>, "loadingModules" | "loadingTreePositions"> | null,
): AppPageLoadingEntry<TModule>[] {
  const entries: AppPageLoadingEntry<TModule>[] = [];
  const slotLoadingModules =
    (slot.loadings?.length ?? 0) > 0 ? slot.loadings! : slot.loading ? [slot.loading] : [];
  const slotLoadingTreePositions =
    (slot.loadingTreePositions?.length ?? 0) > 0 ? slot.loadingTreePositions! : [0];

  for (const [index, loadingModule] of slotLoadingModules.entries()) {
    const treePosition = slotLoadingTreePositions[index];
    if (!getDefaultExport(loadingModule) || treePosition === undefined) continue;
    // An interception replaces the slot's normal active branch. Only the slot
    // root is necessarily shared; nested normal-branch loadings belong to a
    // sibling subtree and must not wrap the intercepting page.
    if (override && treePosition !== 0) continue;
    entries.push({ loadingModule, treePosition });
  }

  for (const [index, loadingModule] of (override?.loadingModules ?? []).entries()) {
    const treePosition = override?.loadingTreePositions?.[index];
    if (!getDefaultExport(loadingModule) || treePosition === undefined) continue;
    entries.push({ loadingModule, treePosition });
  }

  return entries;
}

/**
 * Only an override that replaces the slot's page or layouts changes its tree.
 * A params-only override, as built for an inherited slot with its own param
 * names, keeps the slot's nested loading boundaries.
 */
function getAppPageSlotTreeOverride<TModule extends AppPageModule>(
  override: AppPageSlotOverride<TModule> | null | undefined,
): AppPageSlotOverride<TModule> | null {
  return override?.pageModule != null || override?.layoutModules !== undefined
    ? (override ?? null)
    : null;
}

function getFirstLoadingEntry<TModule extends AppPageModule>(
  entries: readonly AppPageLoadingEntry<TModule>[],
): AppPageLoadingEntry<TModule> | null {
  return entries.reduce<AppPageLoadingEntry<TModule> | null>(
    (first, entry) => (first === null || entry.treePosition < first.treePosition ? entry : first),
    null,
  );
}

function createAppPageParallelSlotEntries<
  TModule extends AppPageModule,
  TErrorModule extends AppPageErrorModule,
>(
  layoutIndex: number,
  layoutEntries: readonly AppPageLayoutEntry<TModule, TErrorModule>[],
  route: AppPageRouteWiringRoute<TModule, TErrorModule>,
  getEffectiveSlotParams: (slotKey: string, slotName: string) => AppPageParams,
  resolveSlotOverride: (
    slotKey: string,
    slotName: string,
  ) => AppPageSlotOverride<TModule> | undefined,
  isPrefetchLoadingShell: boolean,
): Readonly<Record<string, ReactNode>> | undefined {
  const parallelSlots: Record<string, ReactNode> = {};

  for (const [slotKey, slot] of Object.entries(route.slots ?? {})) {
    const slotName = slot.name;
    const targetIndex = slot.layoutIndex >= 0 ? slot.layoutIndex : layoutEntries.length - 1;
    if (targetIndex !== layoutIndex) {
      continue;
    }

    const layoutEntry = layoutEntries[targetIndex];
    const treePath = layoutEntry?.treePath ?? "/";
    const slotId = resolveAppPageSlotId(slot, treePath);
    const slotParams = getEffectiveSlotParams(slotKey, slotName);
    const routeSegments =
      resolveSlotOverride(slotKey, slotName)?.routeSegments ?? slot.routeSegments;
    const slotSegments = routeSegments
      ? resolveAppPageLayoutSegmentProviderSegments(routeSegments, 0, slotParams)
      : [];
    const slotElement = <Slot id={slotId} />;
    parallelSlots[slotName] = (
      <LayoutSegmentProvider
        providerId={slotId}
        segmentMap={{ children: slotSegments }}
        slotIds={{ children: slotId }}
      >
        {isPrefetchLoadingShell ? (
          slotElement
        ) : (
          // As in Next.js, each segment the navigation renders can take its
          // scroll, so a navigation that only changes a slot scrolls to it
          // (packages/next/src/client/components/layout-router.tsx).
          <AppRouterScrollTarget slotId={slotId}>{slotElement}</AppRouterScrollTarget>
        )}
      </LayoutSegmentProvider>
    );
  }

  return Object.keys(parallelSlots).length > 0 ? parallelSlots : undefined;
}

function resolveAppPageSlotId(slot: AppPageRouteWiringSlot, treePath: string): string {
  return AppElementsWire.encodeSlotId(slot.name, treePath);
}

function resolveAppPageChildrenSlotId(
  childrenSlot: NonNullable<AppPageRouteWiringRoute["childrenSlot"]>,
): string {
  return AppElementsWire.encodeSlotId("children", childrenSlot.ownerTreePath);
}

function resolveAppPageSlotBindingState(
  slot: AppPageRouteWiringSlot,
  override: AppPageSlotOverride | undefined,
): AppElementsSlotBinding["state"] {
  const pageComponent = getDefaultExport(override?.pageModule) ?? getDefaultExport(slot.page);
  if (pageComponent) return "active";
  if (getDefaultExport(slot.default)) return "default";
  return "unmatched";
}

function createAppPageSlotBindings<
  TModule extends AppPageModule,
  TErrorModule extends AppPageErrorModule,
>(
  route: AppPageRouteWiringRoute<TModule, TErrorModule>,
  layoutEntries: readonly AppPageLayoutEntry<TModule, TErrorModule>[],
  resolveSlotOverride: (
    slotKey: string,
    slotName: string,
  ) => AppPageSlotOverride<TModule> | undefined,
  options: {
    interception: AppElementsInterception | null;
    interceptionId: string | null;
    routeId: string;
    routePath: string;
  },
): readonly AppElementsSlotBinding[] {
  const bindings: AppElementsSlotBinding[] = [];
  if (route.childrenSlot) {
    const ownerLayoutId = layoutEntries.find(
      (layoutEntry) => layoutEntry.treePath === route.childrenSlot?.ownerTreePath,
    )?.id;
    const slotId = resolveAppPageChildrenSlotId(route.childrenSlot);
    bindings.push({
      ...(route.childrenSlot.state === "active" ? { activeRouteId: options.routeId } : {}),
      ownerLayoutId: ownerLayoutId ?? null,
      slotId,
      state: route.childrenSlot.state,
    });
  }
  for (const [slotKey, slot] of Object.entries(route.slots ?? {})) {
    const targetIndex = slot.layoutIndex >= 0 ? slot.layoutIndex : layoutEntries.length - 1;
    const layoutEntry = layoutEntries[targetIndex] ?? null;
    const ownerLayoutId = layoutEntry?.id ?? null;
    const override = resolveSlotOverride(slotKey, slot.name);
    const slotId = resolveAppPageSlotId(slot, layoutEntry?.treePath ?? "/");
    const state = resolveAppPageSlotBindingState(slot, override);
    const activeRouteId =
      state === "active"
        ? options.interception?.slotId === slotId
          ? options.interception.targetRouteId
          : AppElementsWire.encodeRouteId(options.routePath, null)
        : null;
    const isInterceptedSlot = options.interception?.slotId === slotId;
    bindings.push({
      ...(activeRouteId !== null ? { activeRouteId } : {}),
      ...(isInterceptedSlot && options.interceptionId !== null
        ? { interceptionId: options.interceptionId }
        : {}),
      ...(isInterceptedSlot
        ? { interceptionSourceMatchedUrl: options.interception!.sourceMatchedUrl }
        : {}),
      ownerLayoutId,
      slotId,
      state,
    });
  }
  return normalizeAppElementsSlotBindings(bindings, {
    layoutIds: layoutEntries.map((entry) => entry.id),
  });
}

function createAppPageRouteHead(
  head: AppPageRouteHeadRef<AppPageRouteHead> | null,
  metadataPlacement: "body" | "head",
): ReactNode {
  return (
    <>
      <meta charSet="utf-8" />
      {head ? (
        <>
          {/* Like Next.js's MetadataBoundary and ViewportBoundary around its
              MetadataTree and ViewportTree (app-render.tsx), so shell
              validation tells a hole in generateMetadata() or
              generateViewport() from one in the page body
              (dynamic-rendering-validation.ts:185-210, :718-740). */}
          {metadataPlacement === "head" ? (
            <MetadataBoundary>
              <AppPageHeadMetadata head={head} />
            </MetadataBoundary>
          ) : null}
          <ViewportBoundary>
            <AppPageHeadViewport head={head} />
          </ViewportBoundary>
        </>
      ) : (
        <ViewportHead viewport={{}} />
      )}
    </>
  );
}

// Like Next.js's MetadataTree/ViewportTree, the head resolves while Flight
// renders it, so generateMetadata() and generateViewport() share React's
// cache() with the page instead of running before the render. Each waits for
// its own, as Next.js's do, so a hole names the one that left it.
async function AppPageHeadMetadata(props: {
  head: AppPageRouteHeadRef<AppPageRouteHead>;
}): Promise<ReactNode> {
  const metadata = await resolveAppPageRouteHeadRef(props.head).metadata;
  return metadata ? <MetadataHead metadata={metadata} /> : null;
}
AppPageHeadMetadata.displayName = "Vinext.Metadata";

async function AppPageHeadViewport(props: {
  head: AppPageRouteHeadRef<AppPageRouteHead>;
}): Promise<ReactNode> {
  const viewport = await resolveAppPageRouteHeadRef(props.head).viewport;
  return viewport ? <ViewportHead viewport={viewport} /> : null;
}
AppPageHeadViewport.displayName = "Vinext.Viewport";

function hasStreamedIcons(metadata: Metadata): boolean {
  const icons = metadata.icons;
  if (!icons) return false;
  if (typeof icons === "string" || icons instanceof URL || Array.isArray(icons)) {
    return !Array.isArray(icons) || icons.length > 0;
  }
  if ("url" in icons) return true;
  return Boolean(icons.shortcut || icons.icon || icons.apple || icons.other);
}

function createStreamedIconKey(pathname: string, metadataSignature: string): string {
  // Keep route identity opaque so crawlers cannot mistake the key for a URL.
  return `vi${fnv1a64(`${pathname}\0${metadataSignature}`)}`;
}

/** The tags' types and props, which identify the metadata an icon key belongs to. */
function describeMetadataElements(elements: readonly ReactNode[]): string {
  return elements
    .map((element) =>
      isValidElement(element) ? `${String(element.type)}${JSON.stringify(element.props)}` : "",
    )
    .join("\0");
}

const STREAMED_ICON_KEY_PLACEHOLDER = "vinext-pending-streamed-icon-key";

const REINSERT_STREAMED_ICONS_SCRIPT = `document.querySelectorAll('body link[rel="icon"], body link[rel="apple-touch-icon"]').forEach(el => document.head.appendChild(el));const a='data-vinext-streamed-icon',o=el=>{const m=el.getAttribute(a),i=m.lastIndexOf(':');return Number(m.slice(i+1))};[...document.querySelectorAll('link['+a+']')].sort((l,r)=>o(l)-o(r)).forEach(el=>document.head.appendChild(el))`;

export function createAppPageRouteBodyMetadata(
  metadata: Metadata | null,
  pathname: string,
  metadataPlacement: "body" | "head",
  scriptNonce?: string,
): ReactNode {
  if (!metadata || metadataPlacement !== "body") return null;
  // Like Next.js's streamed metadata (createMetadataComponents' MetadataWrapper
  // in lib/metadata/metadata.tsx), the tags are React elements rendered inside
  // the hidden body container, not an HTML string. React streams them as
  // hoistable tags, and the payload carries them as elements, so the document
  // holds their markup once, where it renders.
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/metadata/metadata.tsx
  const streamedIconKey = hasStreamedIcons(metadata) ? STREAMED_ICON_KEY_PLACEHOLDER : undefined;
  const head = MetadataHead({ metadata, streamedIconKey });
  const elements = (head.props as { children: ReactNode[] }).children;
  const metadataKey = streamedIconKey
    ? createStreamedIconKey(pathname, describeMetadataElements(elements))
    : "";
  const keyedElements = streamedIconKey
    ? elements.map((element) => {
        if (!isValidElement<Record<string, unknown>>(element)) return element;
        const marker = element.props["data-vinext-streamed-icon"];
        return typeof marker === "string" && marker.startsWith(`${STREAMED_ICON_KEY_PLACEHOLDER}:`)
          ? cloneElement(element, {
              "data-vinext-streamed-icon": `${metadataKey}${marker.slice(STREAMED_ICON_KEY_PLACEHOLDER.length)}`,
            })
          : element;
      })
    : elements;
  return (
    <>
      {keyedElements}
      {/* The parser runs this on the server-rendered document, so streamed
          icons reach the head as soon as they arrive. Its body is JavaScript
          only, so no metadata markup travels in the payload. */}
      <script
        nonce={scriptNonce}
        suppressHydrationWarning
        dangerouslySetInnerHTML={{ __html: REINSERT_STREAMED_ICONS_SCRIPT }}
      />
      <StreamedIconsInsertion metadataKey={metadataKey} />
    </>
  );
}

async function AppPageStreamingMetadata(props: {
  head: AppPageRouteHeadRef<AppPageRouteHead>;
  pathname: string;
  scriptNonce?: string;
}): Promise<ReactNode> {
  try {
    const metadata = await resolveAppPageRouteHeadRef(props.head).metadata;
    return createAppPageRouteBodyMetadata(metadata, props.pathname, "body", props.scriptNonce);
  } catch {
    // The matching outlet below rethrows inside the route's error boundaries.
    // Keeping the tag outlet successful lets already-flushed HTML remain valid.
    return null;
  }
}
AppPageStreamingMetadata.displayName = "Vinext.StreamingMetadata";

async function AppPageMetadataOutlet(props: {
  head: AppPageRouteHeadRef<AppPageRouteHead>;
}): Promise<null> {
  return resolveAppPageRouteHeadRef(props.head).outlet;
}
AppPageMetadataOutlet.displayName = "Vinext.MetadataOutlet";

function createAppPageStreamingMetadataOutlet(
  elementId: string | null,
  suspended = true,
): ReactNode {
  if (!elementId) return null;
  const outlet = <Slot id={elementId} />;
  // Like Next.js's OutletBoundary (lib/metadata/metadata.tsx): the outlet only
  // waits for the metadata, so shell validation doesn't count its hole as the
  // body's (dynamic-rendering-validation.ts:172-183).
  return (
    <OutletBoundary>
      {suspended ? <Suspense fallback={null}>{outlet}</Suspense> : outlet}
    </OutletBoundary>
  );
}

function createAppPageStreamingMetadataBody(elementId: string | null): ReactNode {
  if (!elementId) return null;
  return (
    // React treats metadata tags as hoistable and otherwise waits for them
    // before flushing the document. Next.js uses the same persistent hidden
    // host boundary so the shell can flush while this Suspense branch is open.
    // The MetadataBoundary tells shell validation that a hole here is
    // generateMetadata()'s, as Next.js's around its streamed metadata
    // (lib/metadata/metadata.tsx).
    <div hidden>
      <MetadataBoundary>
        <Suspense fallback={null}>
          <Slot id={elementId} />
        </Suspense>
      </MetadataBoundary>
    </div>
  );
}

/**
 * Finds a slot's override by its key. Legacy callers may still give overrides
 * by slot prop name, which applies only when no other slot has that name.
 */
function createSlotOverrideResolver<TOverride>(
  slots: Readonly<Record<string, { name: string }>> | null | undefined,
  slotOverrides: Readonly<Record<string, TOverride>> | null | undefined,
): (slotKey: string, slotName: string) => TOverride | undefined {
  const slotNameCounts = new Map<string, number>();
  for (const slot of Object.values(slots ?? {})) {
    slotNameCounts.set(slot.name, (slotNameCounts.get(slot.name) ?? 0) + 1);
  }
  return (slotKey, slotName) => {
    const overrideByKey = slotOverrides?.[slotKey];
    if (overrideByKey) return overrideByKey;
    if (slotKey === slotName || (slotNameCounts.get(slotName) ?? 0) === 1) {
      return slotOverrides?.[slotName];
    }
    return undefined;
  };
}

/**
 * Drops the named slots of a segment without a layout. As in Next.js, such a
 * segment renders only its children, so its slots render nowhere: the layout
 * above it renders its own slots, even ones with the same name. The slots'
 * pages still give the segment its URLs. The kept slots' overrides are passed
 * on by slot key, so a name that every declared slot made ambiguous stays so.
 */
function withoutLayoutlessSegmentSlots<
  TModule extends AppPageModule,
  TErrorModule extends AppPageErrorModule,
>(
  route: AppPageRouteWiringRoute<TModule, TErrorModule>,
  slotOverrides: Readonly<Record<string, AppPageSlotOverride<TModule>>> | null | undefined,
): Pick<BuildAppPageElementsOptions<TModule, TErrorModule>, "route" | "slotOverrides"> | null {
  if (!route.slots) return null;
  const layoutTreePositions = route.layoutTreePositions ?? [];
  const lastLayoutIndex = (route.layouts ?? []).length - 1;
  const resolveSlotOverride = createSlotOverrideResolver(route.slots, slotOverrides);
  const slots = Object.entries(route.slots).filter(([slotKey, slot]) => {
    if (slot.name === "children" || slot.ownerTreePosition == null) return true;
    // An intercepting route fills its slot with an override of the slot's
    // tree, which keeps rendering beside the closest layout. An override that
    // only renames params doesn't.
    if (getAppPageSlotTreeOverride(resolveSlotOverride(slotKey, slot.name))) return true;
    const layoutIndex = slot.layoutIndex >= 0 ? slot.layoutIndex : lastLayoutIndex;
    const layoutTreePosition = layoutTreePositions[layoutIndex];
    return layoutTreePosition === undefined || layoutTreePosition === slot.ownerTreePosition;
  });
  if (slots.length === Object.keys(route.slots).length) return null;
  const keptOverrides: Record<string, AppPageSlotOverride<TModule>> = {};
  for (const [slotKey, slot] of slots) {
    const override = resolveSlotOverride(slotKey, slot.name);
    if (override) keptOverrides[slotKey] = override;
  }
  return {
    route: { ...route, slots: Object.fromEntries(slots) },
    slotOverrides: slotOverrides ? keptOverrides : slotOverrides,
  };
}

export function buildAppPageElements<
  TModule extends AppPageModule,
  TErrorModule extends AppPageErrorModule,
>(buildOptions: BuildAppPageElementsOptions<TModule, TErrorModule>): AppElements {
  const renderedSlots = withoutLayoutlessSegmentSlots(
    buildOptions.route,
    buildOptions.slotOverrides,
  );
  const options = renderedSlots ? { ...buildOptions, ...renderedSlots } : buildOptions;
  const renderIdentity = options.renderIdentity;
  const interceptionContext =
    renderIdentity?.interceptionContext ?? options.interceptionContext ?? null;
  const renderMode = options.renderMode ?? APP_RSC_RENDER_MODE_NAVIGATION;
  const routeSegments = options.route.routeSegments ?? [];
  const routeId =
    renderIdentity?.routeId ??
    AppElementsWire.encodeRouteId(options.routePath, interceptionContext);
  const pageId =
    renderIdentity?.pageId ?? AppElementsWire.encodePageId(options.routePath, interceptionContext);
  const pageElementId = options.route.childrenSlot
    ? resolveAppPageChildrenSlotId(options.route.childrenSlot)
    : pageId;
  const metadataPlacement = options.metadataPlacement ?? "head";
  const headRef = options.resolveHead ? createAppPageRouteHeadRef(options.resolveHead) : null;
  // Head resolution can fail after the render has started, so every resolved
  // head gets an outlet that rethrows inside the route's boundaries.
  const streamingMetadataOutletId = options.resolveHead
    ? `${APP_STREAMING_METADATA_OUTLET_ID_PREFIX}${routeId}`
    : null;
  const layoutEntries = createAppPageLayoutEntries(options.route);
  const templateEntries = createAppPageTemplateEntries(options.route);
  const loadingEntries = createAppPageLoadingEntries(options.route);
  const errorEntries = createAppPageErrorEntries(options.route);
  const findNearestAncestorLoadingEntry = (
    treePosition: number,
  ): AppPageLoadingEntry<TModule> | undefined => {
    for (let index = loadingEntries.length - 1; index >= 0; index--) {
      if (loadingEntries[index].treePosition < treePosition) return loadingEntries[index];
    }
    return undefined;
  };
  const findNearestLoadingEntryAtOrAbove = (
    treePosition: number,
  ): AppPageLoadingEntry<TModule> | undefined => {
    let nearest: AppPageLoadingEntry<TModule> | undefined;
    for (const entry of loadingEntries) {
      if (
        entry.treePosition <= treePosition &&
        (!nearest || entry.treePosition > nearest.treePosition)
      ) {
        nearest = entry;
      }
    }
    return nearest;
  };
  const isPrefetchEmpty = renderMode === APP_RSC_RENDER_MODE_PREFETCH_EMPTY;
  const isPrefetchLoadingShell = renderMode === APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL;
  // Loading-shell prefetches intentionally omit the page, so they cannot wait
  // on a dependency that only the page invocation can release.
  const pageRenderDependency = isPrefetchLoadingShell ? null : options.pageRenderDependency;
  const prefetchLoadingEntry = isPrefetchLoadingShell
    ? getPrefetchLoadingEntry(options.route)
    : null;
  const layoutEntriesByTreePosition = new Map<number, AppPageLayoutEntry<TModule, TErrorModule>>();
  const templateEntriesByTreePosition = new Map<number, AppPageTemplateEntry<TModule>>();
  const loadingEntriesByTreePosition = new Map<number, AppPageLoadingEntry<TModule>>();
  const errorEntriesByTreePosition = new Map<number, AppPageErrorEntry<TErrorModule>>();
  for (const layoutEntry of layoutEntries) {
    layoutEntriesByTreePosition.set(layoutEntry.treePosition, layoutEntry);
  }
  for (const templateEntry of templateEntries) {
    templateEntriesByTreePosition.set(templateEntry.treePosition, templateEntry);
  }
  for (const loadingEntry of loadingEntries) {
    loadingEntriesByTreePosition.set(loadingEntry.treePosition, loadingEntry);
  }
  for (const errorEntry of errorEntries) {
    errorEntriesByTreePosition.set(errorEntry.treePosition, errorEntry);
  }
  // Next.js renders a loading.tsx as one Suspense boundary around everything
  // below its segment. vinext repeats that boundary inside the value of the
  // outermost flat-record entry under it, but not in deeper entries: they
  // already render inside it, and a second boundary there streams the
  // fallback again when a deeper entry is still pending as the outer boundary
  // completes. Per segment, a layout renders outside its template and the
  // parallel slots passed to it, and all of them outside the segment's page.
  // A slot's position is that of the layout it is passed to, not its owner:
  // templates between the two wrap only the children branch.
  const isOutermostEntryBelowLoading = (
    loadingTreePosition: number,
    treePosition: number,
    kind: "layout" | "template" | "slot" | "page",
  ): boolean => {
    const enclosesEntry = (entryTreePosition: number, sameSegmentEncloses: boolean): boolean =>
      entryTreePosition > loadingTreePosition &&
      (entryTreePosition < treePosition ||
        (sameSegmentEncloses && entryTreePosition === treePosition));
    return (
      !layoutEntries.some(
        (entry) =>
          getDefaultExport(entry.layoutModule) &&
          enclosesEntry(entry.treePosition, kind !== "layout"),
      ) &&
      !templateEntries.some(
        (entry) =>
          getDefaultExport(entry.templateModule) &&
          enclosesEntry(entry.treePosition, kind === "page"),
      )
    );
  };
  const layoutIndicesByTreePosition = new Map<number, number>();
  for (let index = 0; index < layoutEntries.length; index++) {
    layoutIndicesByTreePosition.set(layoutEntries[index].treePosition, index);
  }
  // With experimental.explicitParallelRouteChildren, a layout that declares
  // only named slots has no `children` slot. Next.js gives a segment's
  // not-found, forbidden and unauthorized files to its `children` alone, so
  // that layout's files and the ones below it render nowhere, and its named
  // slots' signals pass them by.
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/app-render/create-component-tree.tsx
  const omittedChildrenSlot = options.route.childrenSlot?.omitted
    ? options.route.childrenSlot
    : null;
  const omittedChildrenTreePosition = omittedChildrenSlot
    ? (layoutEntries.find((entry) => entry.treePath === omittedChildrenSlot.ownerTreePath)
        ?.treePosition ?? omittedChildrenSlot.ownerTreePath.split("/").filter(Boolean).length)
    : null;
  // Next.js wraps each segment's children in that segment's not-found,
  // forbidden and unauthorized boundaries, inside its layout, whether or not
  // the segment has a layout. The root segment falls back to the built-in
  // page, and a first-layer route group without a file of its own
  // inherits the root's, as Turbopack does.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
  // https://github.com/vercel/next.js/blob/canary/crates/next-core/src/app_structure.rs
  const resolveAccessBoundaries = (
    segmentModules: readonly (TModule | null | undefined)[] | null | undefined,
    segmentTreePositions: readonly number[] | null | undefined,
    getLayoutModule: (
      entry: AppPageLayoutEntry<TModule, TErrorModule>,
    ) => TModule | null | undefined,
    builtInComponent: AppPageComponent | null,
  ): Map<number, AppPageAccessBoundary<TModule>> => {
    const files = new Map<number, TModule>();
    if (segmentTreePositions) {
      for (const [index, treePosition] of segmentTreePositions.entries()) {
        const module = segmentModules?.[index];
        if (module && getDefaultExport(module)) files.set(treePosition, module);
      }
    } else {
      // Routes without segment data only know the files beside a layout.
      for (const entry of layoutEntries) {
        const module = getLayoutModule(entry);
        if (module && getDefaultExport(module)) files.set(entry.treePosition, module);
      }
    }
    const boundaries = new Map<number, AppPageAccessBoundary<TModule>>();
    for (const [treePosition, module] of files) {
      const component = getDefaultExport(module);
      if (component) boundaries.set(treePosition, { component, module });
    }
    const rootTreePosition = layoutEntriesByTreePosition.has(0)
      ? 0
      : (layoutEntries[0]?.treePosition ?? null);
    // The root layout holds <html>, so the deepest file at or above it renders
    // inside it.
    let rootModuleTreePosition = files.has(0) ? 0 : null;
    for (const treePosition of files.keys()) {
      if (
        rootTreePosition !== null &&
        treePosition <= rootTreePosition &&
        (rootModuleTreePosition === null || treePosition > rootModuleTreePosition)
      ) {
        rootModuleTreePosition = treePosition;
      }
    }
    const rootModule =
      rootModuleTreePosition === null ? undefined : files.get(rootModuleTreePosition);
    const rootComponent = getDefaultExport(rootModule) ?? builtInComponent;
    if (rootComponent) {
      const rootBoundary = { component: rootComponent, module: rootModule ?? null };
      if (rootTreePosition !== null && !files.has(rootTreePosition)) {
        boundaries.set(rootTreePosition, rootBoundary);
      }
      const firstSegment = routeSegments[0];
      if (firstSegment !== undefined && isAppPageRouteGroupSegment(firstSegment) && !files.has(1)) {
        boundaries.set(1, rootBoundary);
      }
    }
    for (const treePosition of boundaries.keys()) {
      const hasLayout = layoutEntriesByTreePosition.has(treePosition);
      // A file above the root layout would render outside <html>. In the
      // page's own segment, the page-level boundary wraps the page instead.
      if (
        (rootTreePosition !== null && treePosition < rootTreePosition) ||
        (!hasLayout && (treePosition === 0 || treePosition >= routeSegments.length)) ||
        (omittedChildrenTreePosition !== null && treePosition >= omittedChildrenTreePosition)
      ) {
        boundaries.delete(treePosition);
      }
    }
    return boundaries;
  };
  // Segment data already holds the root segment's files. Without it, the
  // manifest's root files stand in for them.
  const rootNotFoundModule = options.route.segmentNotFoundTreePositions
    ? null
    : options.rootNotFoundModule;
  const rootForbiddenModule = options.route.segmentForbiddenTreePositions
    ? null
    : options.rootForbiddenModule;
  const rootUnauthorizedModule = options.route.segmentUnauthorizedTreePositions
    ? null
    : options.rootUnauthorizedModule;
  const notFoundBoundaries = resolveAccessBoundaries(
    options.route.segmentNotFounds,
    options.route.segmentNotFoundTreePositions,
    (entry) => entry.notFoundModule,
    rootNotFoundModule ? null : DEFAULT_NOT_FOUND_COMPONENT,
  );
  const forbiddenBoundaries = resolveAccessBoundaries(
    options.route.segmentForbiddens,
    options.route.segmentForbiddenTreePositions,
    (entry) => entry.forbiddenModule,
    rootForbiddenModule ? null : DEFAULT_FORBIDDEN_COMPONENT,
  );
  const unauthorizedBoundaries = resolveAccessBoundaries(
    options.route.segmentUnauthorizeds,
    options.route.segmentUnauthorizedTreePositions,
    (entry) => entry.unauthorizedModule,
    rootUnauthorizedModule ? null : DEFAULT_UNAUTHORIZED_COMPONENT,
  );
  const layoutGate = createAppPageLayoutGate();
  const layoutDependenciesByIndex = new Map<number, AppRenderDependency>();
  const layoutDependenciesBefore: AppRenderDependency[][] = [];
  const slotDependenciesByLayoutIndex: AppRenderDependency[][] = [];
  const templateDependenciesById = new Map<string, AppRenderDependency>();
  const templateDependenciesBeforeById = new Map<string, AppRenderDependency[]>();
  const pageDependencies: AppRenderDependency[] = [];
  const rootLayoutTreePath = layoutEntries[0]?.treePath ?? null;
  const orderedTreePositions = Array.from(
    new Set<number>([
      ...layoutEntries.map((entry) => entry.treePosition),
      ...templateEntries.map((entry) => entry.treePosition),
      ...loadingEntries.map((entry) => entry.treePosition),
      ...errorEntries.map((entry) => entry.treePosition),
      ...notFoundBoundaries.keys(),
      ...forbiddenBoundaries.keys(),
      ...unauthorizedBoundaries.keys(),
    ]),
  ).sort((left, right) => left - right);
  const resolveSlotOverride = createSlotOverrideResolver(
    options.route.slots,
    options.slotOverrides,
  );
  const interception = renderIdentity?.interception ?? options.interception ?? null;
  const slotBindings = createAppPageSlotBindings(
    options.route,
    layoutEntries,
    resolveSlotOverride,
    {
      interception,
      interceptionId: options.interceptionId ?? null,
      routeId,
      routePath: options.routePath,
    },
  );
  const prefetchSlotLoadingEntries = isPrefetchLoadingShell
    ? Object.entries(options.route.slots ?? {}).flatMap(([slotKey, slot]) => {
        const override = getAppPageSlotTreeOverride(resolveSlotOverride(slotKey, slot.name));
        const firstLoadingEntry = getFirstLoadingEntry(
          createAppPageSlotLoadingEntries(slot, override),
        );
        return firstLoadingEntry ? [{ ownerTreePosition: slot.ownerTreePosition ?? 0 }] : [];
      })
    : [];
  const prefetchLoadingComponent = getDefaultExport(prefetchLoadingEntry?.loadingModule);
  const shouldRenderPrefetchLoadingShell =
    isPrefetchLoadingShell &&
    (prefetchLoadingComponent !== null || prefetchSlotLoadingEntries.length > 0);
  // A loading-shell prefetch with no loading boundary is the counterpart of
  // Next.js's pre-PPR no-loading prefetch, which sends only the router state
  // and a [null, null] head. Leave the streamed generateMetadata() tags out of
  // it too. A shell that renders a loading boundary keeps them, as Next.js's
  // walkTreeWithFlightRouterState() returns rscHead with that shell.
  // A kept head keeps the tags its own render placed: the route refers to its
  // streamed body element, which the client holds only when that render
  // placed them there.
  const streamingMetadataBodyId =
    options.interceptionSourceRetention?.retainsHead === true ||
    (options.resolveHead &&
      metadataPlacement === "body" &&
      (!isPrefetchLoadingShell || shouldRenderPrefetchLoadingShell))
      ? `${APP_STREAMING_METADATA_BODY_ID_PREFIX}${routeId}`
      : null;
  // The children spine must reach every slot owner whose branch has a loading
  // boundary. A loading on the spine itself stops traversal first, matching
  // Next.js's per-parallel-route pre-PPR component-tree walk.
  const prefetchCutoffTreePosition = isPrefetchLoadingShell
    ? (prefetchLoadingEntry?.treePosition ??
      prefetchSlotLoadingEntries.reduce(
        (deepest, entry) => Math.max(deepest, entry.ownerTreePosition),
        0,
      ))
    : null;
  const includesPrefetchTreePosition = (treePosition: number): boolean =>
    prefetchCutoffTreePosition === null || treePosition <= prefetchCutoffTreePosition;
  const segmentPlan = createAppPageSegmentPlan({
    includeSlot(ownerTreePosition, targetTreePosition) {
      if (isPrefetchEmpty) return false;
      if (!isPrefetchLoadingShell) return true;
      return prefetchLoadingEntry
        ? ownerTreePosition <= prefetchLoadingEntry.treePosition
        : includesPrefetchTreePosition(targetTreePosition);
    },
    interception,
    layoutEntries,
    matchedParams: options.matchedParams,
    pageElementId,
    resolveSlotOverride,
    rootLayoutTreePath,
    route: options.route,
    routeSegments,
    semanticPageIdentity: options.semanticPageIdentity,
    semanticInterceptionTargetRouteId: options.semanticInterceptionTargetRouteId ?? null,
    slotBindings,
    templateEntries,
  });
  const routeResetKey = segmentPlan.routeResetKey;
  // Whether a navigation's client holds the layout without `children`, so
  // that Next.js would render from below it.
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/app-render/app-render.tsx
  const omittedChildrenOwnerId =
    omittedChildrenTreePosition === null
      ? undefined
      : layoutEntries.find((entry) => entry.treePosition === omittedChildrenTreePosition)?.id;
  const omittedChildrenOwnerIdentity =
    omittedChildrenOwnerId === undefined
      ? undefined
      : segmentPlan.bfcacheSegmentIdentities[omittedChildrenOwnerId];
  const holdsOmittedChildrenOwner =
    omittedChildrenOwnerIdentity !== undefined &&
    options.usesFullTreeForNavigation !== true &&
    options.isRscRequest === true &&
    renderMode === APP_RSC_RENDER_MODE_NAVIGATION &&
    interception === null &&
    options.mountedLayouts?.has(omittedChildrenOwnerId!) === true;
  const skippedLayoutIds = new Set<string>();
  if (
    options.mountedLayouts &&
    options.isRscRequest === true &&
    // Below a held layout without `children`, a render that may be stored
    // renders from below the held layouts too, as Next.js does, so its slot's
    // metadata outlet reaches only the client it was rendered for.
    (options.isUncacheableRender === true || holdsOmittedChildrenOwner) &&
    renderMode === APP_RSC_RENDER_MODE_NAVIGATION &&
    interception === null
  ) {
    // Only the layouts above the first one the client doesn't hold, as a
    // layout below a re-rendered one renders inside it.
    for (const layoutEntry of layoutEntries) {
      const identity = segmentPlan.bfcacheSegmentIdentities[layoutEntry.id];
      if (identity === undefined) break;
      // Held by id, as the router state tree's walk names it.
      if (!options.mountedLayouts.has(layoutEntry.id)) break;
      skippedLayoutIds.add(layoutEntry.id);
    }
  }
  // Only a render from below that layout hands its slots the outlet, so the
  // payload that holds it is always partial.
  const rendersBelowOmittedChildrenOwner =
    holdsOmittedChildrenOwner &&
    omittedChildrenOwnerId !== undefined &&
    skippedLayoutIds.has(omittedChildrenOwnerId);
  const routeHeadId = `${APP_ROUTE_HEAD_ID_PREFIX}${routeId}`;
  const retainedElementIds = new Set<string>();
  const interceptionSourceRetention = options.interceptionSourceRetention ?? null;
  // Below the intercepted slot's owner, the client keeps the source's segments,
  // so their boundary fallbacks don't render either: a signal there passes up
  // to the boundaries the intercepting tree renders.
  let retainedSourceOwnerTreePosition: number | null = null;
  if (interceptionSourceRetention !== null) {
    const ownerLayoutId =
      interception === null
        ? undefined
        : slotBindings.find((binding) => binding.slotId === interception.slotId)?.ownerLayoutId;
    const ownerTreePosition = layoutEntries.find(
      (entry) => entry.id === ownerLayoutId,
    )?.treePosition;
    if (interception === null || ownerTreePosition === undefined) {
      throw new Error(
        `[vinext] Missing the layout owning the intercepted slot of ${options.routePath}`,
      );
    }
    // The folder holding the slot's directory can sit below its layout, and
    // its segment's boundaries are the intercepting tree's.
    retainedSourceOwnerTreePosition =
      interceptionSourceRetention.ownerTreePosition ?? ownerTreePosition;
    // A source without a page renders the same empty carrier here as in its
    // own render, which the client can't tell from a loading shell's.
    if (interceptionSourceRetention.retainsPage) retainedElementIds.add(pageElementId);
    for (const entry of layoutEntries) {
      if (entry.treePosition > ownerTreePosition) retainedElementIds.add(entry.id);
    }
    // A segment's template sits inside its layout and wraps only `children`,
    // so the slot owner's own template is beneath it too.
    for (const entry of templateEntries) {
      if (entry.treePosition >= ownerTreePosition) retainedElementIds.add(entry.id);
    }
    for (const slotPlan of segmentPlan.slots) {
      if (slotPlan.includedInPayload && slotPlan.slotId !== interception.slotId) {
        retainedElementIds.add(slotPlan.slotId);
      }
    }
    if (interceptionSourceRetention.retainsHead) {
      retainedElementIds.add(routeHeadId);
      if (streamingMetadataBodyId) retainedElementIds.add(streamingMetadataBodyId);
    }
  }
  const isRetainedSourceTreePosition = (treePosition: number): boolean =>
    retainedSourceOwnerTreePosition !== null && treePosition > retainedSourceOwnerTreePosition;
  // The route's own boundaries wrap only its page, so they keep the client's
  // fallback whenever it keeps the page, even with the slot in the page's
  // own folder.
  const keepsRouteFallbacks =
    interceptionSourceRetention?.retainsPage === true ||
    isRetainedSourceTreePosition(routeSegments.length);
  // A route with parallel slots renders each access boundary's file as its own
  // element, keyed by the route and the boundary's position, so a payload for
  // an intercepted route can leave the ones the client keeps with the source
  // segments, and a refresh of the source supplies them when the client holds
  // none.
  const rendersFallbackElements = Object.keys(options.route.slots ?? {}).length > 0;
  const renderAccessFallback = (
    status: 401 | 403 | 404,
    position: number | "page",
    retained: boolean,
    fallback: ReactNode,
  ): ReactNode => {
    if (!retained && !rendersFallbackElements) return fallback;
    const id = AppElementsWire.encodeRouteFallbackId(routeId, status, position);
    if (retained) {
      retainedElementIds.add(id);
    } else {
      // The keyed fragment keeps the entry present when the file renders
      // nothing: Flight drops an entry whose component returns no value.
      elements[id] = (
        <Fragment key="fallback">
          {pageRenderDependency
            ? renderAfterAppDependencies(fallback, [pageRenderDependency])
            : fallback}
        </Fragment>
      );
    }
    return <HttpAccessFallbackSlot id={id} status={status} />;
  };
  const slotPlansByKey = new Map(segmentPlan.slots.map((slot) => [slot.key, slot]));
  const resolveRouteSegmentResetKey = (treePosition: number): string =>
    resolveAppPageSegmentStateKey(routeSegments, treePosition, options.matchedParams);
  // Next.js renders a segment's loading boundary inside the wrapper keyed by
  // its immediate child segment (layout-router.tsx's TemplateContext.Provider),
  // the same key a template there gets. A route group is that child, so routes
  // inside the group keep the boundary mounted. Callers only pass ancestor
  // loadings, which always have a child segment; the leaf loading wraps the page.
  const resolveLoadingResetKey = (treePosition: number): string =>
    resolveAppPageTemplateStateKey(routeSegments, treePosition, options.matchedParams);
  const metadataEntries = AppElementsWire.createMetadataEntries({
    bfcacheSegmentIdentities: segmentPlan.bfcacheSegmentIdentities,
    closedParamNames: options.closedParamNames,
    interception,
    interceptionContext,
    layoutIds: layoutEntries.map((entry) => entry.id),
    rootLayoutTreePath,
    routeGraphId: options.route.ids?.route ?? null,
    routeId,
    sourcePage: createAppPageSourcePage(options.sourcePageSegments ?? routeSegments),
    slotBindings,
    wholeInterceptionSource: options.wholeInterceptionSource ?? null,
  });
  if (isPrefetchEmpty) {
    return {
      ...metadataEntries,
      [APP_LAYOUT_IDS_KEY]: [],
      [APP_ROOT_LAYOUT_KEY]: null,
      [pageElementId]: null,
      [routeId]: null,
    };
  }
  // A loading-shell prefetch with no loading boundary is the counterpart of
  // Next.js's pre-PPR no-loading prefetch, which sends only the router state
  // and a [null, null] head (walkTreeWithFlightRouterState() in
  // server/app-render/walk-tree-with-flight-router-state.tsx). The client only
  // learns the route from it, so no layout, template, slot or head renders.
  // A static route's shell does the same, as it's learning-only too, where
  // Next.js serves the route's prerendered payload. With PPR, Next.js renders
  // the layouts.
  if (
    isPrefetchLoadingShell &&
    !shouldRenderPrefetchLoadingShell &&
    options.routeTreeOnlyPrefetchShell === true
  ) {
    return {
      ...metadataEntries,
      ...(options.route.staticSiblings && options.route.staticSiblings.length > 0
        ? { [APP_STATIC_SIBLINGS_KEY]: options.route.staticSiblings }
        : {}),
      [pageElementId]: null,
      [routeId]: null,
    };
  }
  const elements: Record<string, AppElementValue> = {};
  // Synthetic nested segment entries carry membership independently of the
  // proof map. If identity metadata is absent or rejected atomically, the
  // browser can still discover these ids and mint conservative fresh keys.
  for (const slotPlan of segmentPlan.slots) {
    for (const segment of slotPlan.nestedBfcacheSegments) {
      elements[segment.id] = null;
    }
  }
  // Surface static-sibling info on the wire so the client router can decide
  // whether a cached dynamic-route prefetch can be reused when navigating to a
  // static sibling URL. Mirrors Next.js's loader-tree `staticSiblings` tuple
  // element (issue cloudflare/vinext#1525). Only included when the route has
  // dynamic segments with static siblings — keeps the payload lean for
  // fully-static routes.
  if (options.route.staticSiblings && options.route.staticSiblings.length > 0) {
    elements[APP_STATIC_SIBLINGS_KEY] = options.route.staticSiblings;
  }
  if (headRef && streamingMetadataBodyId && !retainedElementIds.has(streamingMetadataBodyId)) {
    elements[streamingMetadataBodyId] = (
      <AppPageStreamingMetadata
        head={headRef}
        pathname={options.resolvedMetadataPathname ?? options.routePath}
        scriptNonce={options.scriptNonce}
      />
    );
  }
  if (headRef && streamingMetadataOutletId) {
    elements[streamingMetadataOutletId] = <AppPageMetadataOutlet head={headRef} />;
  }
  const getEffectiveSlotParams = (slotKey: string, _slotName: string): AppPageParams =>
    slotPlansByKey.get(slotKey)?.params ?? options.matchedParams;

  for (const treePosition of orderedTreePositions) {
    if (isPrefetchLoadingShell && !includesPrefetchTreePosition(treePosition)) continue;
    const layoutIndex = layoutIndicesByTreePosition.get(treePosition);
    if (layoutIndex !== undefined) {
      const layoutEntry = layoutEntries[layoutIndex];
      layoutDependenciesBefore[layoutIndex] = [...pageDependencies];
      if (
        !skippedLayoutIds.has(layoutEntry.id) &&
        !retainedElementIds.has(layoutEntry.id) &&
        getDefaultExport(layoutEntry.layoutModule)
      ) {
        const layoutDependency = createAppRenderDependency();
        layoutDependenciesByIndex.set(layoutIndex, layoutDependency);
        pageDependencies.push(layoutDependency);
      }
      slotDependenciesByLayoutIndex[layoutIndex] = [...pageDependencies];
    }

    const templateEntry = templateEntriesByTreePosition.get(treePosition);
    if (
      !templateEntry ||
      retainedElementIds.has(templateEntry.id) ||
      !getDefaultExport(templateEntry.templateModule)
    ) {
      continue;
    }

    const templateDependency = createAppRenderDependency();
    templateDependenciesById.set(templateEntry.id, templateDependency);
    templateDependenciesBeforeById.set(templateEntry.id, [...pageDependencies]);
    pageDependencies.push(templateDependency);
  }

  pageRenderDependency?.setResultDependencies(pageDependencies);

  const routeLoadingComponent = getDefaultExport(options.route.loading);
  // A loading shell that stops at the route's own loading.tsx renders the
  // boundaries a full render puts around the page, with the page itself left
  // out. The optimistic commit suspends inside them, so the full payload
  // reconciles with the fallback the shell committed instead of unmounting it
  // and mounting a second one: in Next.js the shell's fallback and the page
  // share one LoadingBoundary (layout-router.tsx). A loading.tsx above a
  // trailing route group, or an ancestor's, keeps the plain shell.
  const prefetchShellMirrorsRouteBoundaries =
    shouldRenderPrefetchLoadingShell &&
    prefetchLoadingEntry !== null &&
    prefetchLoadingEntry.treePosition >= routeSegments.length &&
    routeLoadingComponent !== null &&
    prefetchLoadingComponent === routeLoadingComponent;
  const rendersRouteBoundaries = !isPrefetchLoadingShell || prefetchShellMirrorsRouteBoundaries;
  if (shouldRenderPrefetchLoadingShell) {
    // Client loading components serialize as module references in Flight. Keep
    // a durable marker in the shell payload so external router tests and
    // diagnostics can recognize this as a loading-boundary response without
    // requiring source text to appear in client component references.
    elements[APP_PREFETCH_LOADING_SHELL_MARKER_KEY] = "LoadingBoundary";
  }
  if (prefetchShellMirrorsRouteBoundaries) {
    // The browser keys the shell's boundaries for another URL of the route from
    // this. A rewrite can make it differ from the visible URL's route state.
    elements[APP_PREFETCH_LOADING_SHELL_ROUTE_STATE_KEY] = routeResetKey;
  }

  // The page and route are sibling values in vinext's flat Flight record, and
  // the page entry carries its own boundary for the leaf loading. Once <Slot>
  // reconnects the entries this is nested inside the route boundary; that
  // duplication is an intentional transport artifact, not two independently
  // selected loading conventions.
  // An ancestor loading stays off the page entry: the browser keys the page's
  // Slot by the page, so a boundary here would remount on every sibling
  // navigation, and it would sit inside any layout between the two. The route
  // entry's per-segment boundary around the page Slot catches a suspending
  // page instead, and so does the layout entry of the loading's child segment
  // when it has one, as Next.js's LoadingBoundary wraps the loading segment's
  // child.
  const nearestPageLoadingEntry = resolveAppPageLoadingEntryAtOrAbove(
    options.route,
    routeSegments.length,
  );
  // A mirroring shell carries this boundary without the page, for the full
  // render to reuse. Only pages with a render dependency (function server
  // pages) have it; for the others the route entry's boundary is the one.
  const PageLoadingComponent =
    (pageRenderDependency ||
      (prefetchShellMirrorsRouteBoundaries && options.pageRenderDependency)) &&
    nearestPageLoadingEntry?.treePosition === routeSegments.length
      ? getDefaultExport(nearestPageLoadingEntry.loadingModule)
      : null;
  // As in Next.js, the metadata outlet belongs to the page segment, which a
  // loading shell stops above, so the shell's route entry leaves it out too.
  const streamingMetadataOutlet = createAppPageStreamingMetadataOutlet(
    isPrefetchLoadingShell ? null : streamingMetadataOutletId,
    options.streamingMetadataOutletSuspended,
  );
  const renderElementWithMetadataOutlet = options.renderElementWithMetadataOutlet;
  const pageContent = renderElementWithMetadataOutlet
    ? renderElementWithMetadataOutlet(streamingMetadataOutlet)
    : options.element;
  const pageElement = PageLoadingComponent ? (
    <SegmentKeyBoundary segmentKey={routeResetKey}>
      <Suspense fallback={<PageLoadingComponent />}>
        {isPrefetchLoadingShell ? null : pageContent}
      </Suspense>
    </SegmentKeyBoundary>
  ) : (
    pageContent
  );
  if (!retainedElementIds.has(pageElementId)) {
    elements[pageElementId] = isPrefetchLoadingShell
      ? PageLoadingComponent
        ? pageElement
        : null
      : pageRenderDependency
        ? pageElement
        : renderAfterAppDependencies(pageElement, pageDependencies);
  }

  for (const templateEntry of templateEntries) {
    if (isPrefetchLoadingShell && !includesPrefetchTreePosition(templateEntry.treePosition)) {
      continue;
    }
    if (retainedElementIds.has(templateEntry.id)) continue;
    const templateComponent = getDefaultExport(templateEntry.templateModule);
    if (!templateComponent) {
      continue;
    }
    const TemplateComponent = templateComponent;
    const templateDependency = templateDependenciesById.get(templateEntry.id);
    const templateElement: ReactNode = templateDependency ? (
      renderAppComponentWithDependencyBarrier(
        TemplateComponent,
        { children: <Children /> },
        templateDependency,
      )
    ) : (
      <TemplateComponent>
        <Children />
      </TemplateComponent>
    );
    // An ancestor loading never wraps a template entry: the route entry renders
    // the template in a Slot keyed by its child segment, so a boundary here
    // would remount with it. Next.js renders that template inside the parent's
    // LoadingBoundary, which the route entry's per-segment boundary mirrors
    // outside a loading-shell prefetch. A shell renders no per-segment
    // boundaries, so there an enclosing layout entry's boundary, if any,
    // catches it. Browser commits preserve template entries across child-key
    // changes, so a shell-only boundary here would leak into later navigations.
    elements[templateEntry.id] = renderAfterAppDependencies(templateElement, [
      ...(pageRenderDependency ? [pageRenderDependency] : []),
      ...(templateDependenciesBeforeById.get(templateEntry.id) ?? []),
    ]);
  }

  for (let index = 0; index < layoutEntries.length; index++) {
    const layoutEntry = layoutEntries[index];
    if (isPrefetchLoadingShell && !includesPrefetchTreePosition(layoutEntry.treePosition)) {
      continue;
    }
    // The client keeps the one it holds.
    if (skippedLayoutIds.has(layoutEntry.id) || retainedElementIds.has(layoutEntry.id)) continue;
    if (!layoutEntry.layoutModule) continue;
    const layoutComponent = traceGetLayoutOrPageModule(
      resolveAppPageModuleTraceSegment(routeSegments, layoutEntry.treePosition),
      () => getDefaultExport(layoutEntry.layoutModule),
    );
    if (!layoutComponent) continue;
    const layoutParams = resolveAppPageSegmentParams(
      options.route.routeSegments,
      layoutEntry.treePosition,
      options.matchedParams,
    );

    const layoutProps: Record<string, unknown> = {
      params: options.makeThenableParams(layoutParams, undefined, { elementId: layoutEntry.id }),
    };

    for (const slot of Object.values(options.route.slots ?? {})) {
      const slotName = slot.name;
      const targetIndex = slot.layoutIndex >= 0 ? slot.layoutIndex : layoutEntries.length - 1;
      if (targetIndex !== index) {
        continue;
      }
      layoutProps[slotName] = <ParallelSlot name={slotName} />;
    }

    const LayoutComponent = layoutComponent;
    const ancestorLoadingEntry = findNearestAncestorLoadingEntry(layoutEntry.treePosition);
    // A client layout renders outside the RSC render, so it holds nothing.
    const holdsResponse = !ancestorLoadingEntry && !isReactOwnedAppComponent(LayoutComponent);
    if (holdsResponse) layoutGate.hold(layoutEntry.id, index);
    // Next.js builds a layout's props from the parallel route keys left in its
    // loader tree, so a layout without a `children` slot gets no `children`.
    if (layoutEntry.treePosition !== omittedChildrenTreePosition) {
      layoutProps.children = <Children />;
    }
    let layoutElement = createRouteLayoutElement(
      LayoutComponent,
      withUseCacheLayoutMarker(LayoutComponent, layoutProps),
      index,
      layoutDependenciesByIndex.get(index),
      holdsResponse ? (failure) => layoutGate.settle(layoutEntry.id, failure) : undefined,
    );
    // Next.js gives each segment its own RedirectBoundary, inside its loading
    // boundary. A redirect() streamed in the payload, such as one a component
    // the layout renders throws, is then followed once the navigation has
    // committed, with the layouts above still mounted.
    layoutElement = (
      <RedirectBoundary resetKey={resolveRouteSegmentResetKey(layoutEntry.treePosition)}>
        {layoutElement}
      </RedirectBoundary>
    );
    // The browser keys this entry's Slot by the layout, so an ancestor loading
    // boundary here only stays mounted like Next.js's (keyed by the loading
    // segment's child) when the layout belongs to that child segment. Deeper
    // layouts leave it to the route entry's per-segment boundary, except in a
    // loading-shell prefetch, which renders no per-segment boundaries.
    const ancestorLoadingComponent = getDefaultExport(ancestorLoadingEntry?.loadingModule);
    if (
      ancestorLoadingComponent &&
      ancestorLoadingEntry &&
      (!rendersRouteBoundaries ||
        ancestorLoadingEntry.treePosition === layoutEntry.treePosition - 1) &&
      isOutermostEntryBelowLoading(
        ancestorLoadingEntry.treePosition,
        layoutEntry.treePosition,
        "layout",
      )
    ) {
      const AncestorLoadingComponent = ancestorLoadingComponent;
      layoutElement = (
        <SegmentKeyBoundary segmentKey={resolveLoadingResetKey(ancestorLoadingEntry.treePosition)}>
          <Suspense fallback={<AncestorLoadingComponent />}>{layoutElement}</Suspense>
        </SegmentKeyBoundary>
      );
    }
    elements[layoutEntry.id] = renderAfterAppDependencies(layoutElement, [
      ...(pageRenderDependency ? [pageRenderDependency] : []),
      ...(layoutDependenciesBefore[index] ?? []),
    ]);
  }

  const mirroredSlotIds: string[] = [];
  for (const slotPlan of segmentPlan.slots) {
    const {
      branchSegments,
      includedInPayload,
      nestedBfcacheSegments,
      ownerTreePosition,
      params: slotParams,
      resetKey: slotResetKey,
      routeSegments: slotRouteSegments,
      slot,
      slotId,
      slotOverride,
      targetIndex,
    } = slotPlan;
    const isOwnedAtRoutePrefetchCutoff =
      isPrefetchLoadingShell &&
      prefetchLoadingEntry !== null &&
      ownerTreePosition === prefetchLoadingEntry.treePosition;
    if (!includedInPayload || retainedElementIds.has(slotId)) continue;
    const slotOwnerParams = resolveAppPageSegmentParams(
      options.route.routeSegments,
      layoutEntries[targetIndex]?.treePosition ?? 0,
      options.matchedParams,
    );
    const slotTreeOverride = getAppPageSlotTreeOverride(slotOverride);
    const hasSlotTreeOverride = slotTreeOverride !== null;
    const slotLoadingEntries = createAppPageSlotLoadingEntries(slot, slotTreeOverride);
    const prefetchSlotLoadingEntry = isOwnedAtRoutePrefetchCutoff
      ? prefetchLoadingEntry
      : isPrefetchLoadingShell
        ? getFirstLoadingEntry(slotLoadingEntries)
        : null;
    if (isPrefetchLoadingShell && prefetchSlotLoadingEntry === null) {
      continue;
    }
    const resolvedOverrideOrPageComponent =
      slotOverride?.pageModule || slot.page
        ? traceGetLayoutOrPageModule(
            APP_PAGE_SEGMENT_KEY,
            () => getDefaultExport(slotOverride?.pageModule) ?? getDefaultExport(slot.page),
          )
        : null;
    const resolvedDefaultComponent = getDefaultExport(slot.default);

    // On soft nav (RSC): omit key when only default.tsx exists and the slot is
    // already mounted on the client. Absent key means the browser retains prior
    // slot content rather than replacing it. When the slot is not yet mounted
    // (first entry into this layout), or its owner renders for other params,
    // include the key so default.tsx renders.
    if (
      !resolvedOverrideOrPageComponent &&
      resolvedDefaultComponent &&
      options.isRscRequest &&
      keepsMountedSlot(options.mountedSlots, slotId, segmentPlan.bfcacheSegmentIdentities[slotId])
    ) {
      continue;
    }

    const slotComponent = resolvedOverrideOrPageComponent ?? resolvedDefaultComponent;
    const overrideOrPageComponent = resolvedOverrideOrPageComponent;

    if (!slotComponent && !isOwnedAtRoutePrefetchCutoff) {
      elements[slotId] = AppElementsWire.unmatchedSlotValue;
      continue;
    }

    // A loading convention on the owning segment applies to every parallel
    // child slot, not only the flattened `children` branch. The slot payload is
    // serialized as a separate element entry, so the boundary must wrap this
    // entry directly rather than only the <Slot> placeholder in routeChildren.
    // A loading above the slot's target layout already surrounds that layout
    // (on its layout entry or the route entry's per-segment boundary), so the
    // slot entry must not repeat it inside the layout.
    const ownerLoadingCandidate = findNearestLoadingEntryAtOrAbove(ownerTreePosition);
    const slotLayoutTreePosition = layoutEntries[targetIndex]?.treePosition;
    const ownerLoadingEntry =
      ownerLoadingCandidate &&
      getDefaultExport(ownerLoadingCandidate.loadingModule) &&
      ownerLoadingCandidate.treePosition >= (slotLayoutTreePosition ?? -1) &&
      (slotLayoutTreePosition === undefined ||
        isOutermostEntryBelowLoading(
          ownerLoadingCandidate.treePosition,
          slotLayoutTreePosition,
          "slot",
        ))
        ? ownerLoadingCandidate
        : undefined;
    // A shell that mirrors the route's boundaries carries the route's own
    // loading boundary, which the full render puts around a slot of the layout
    // at that segment, without the slot, so the full render reuses its
    // fallback instead of mounting a second one.
    const mirrorsOwnerLoading =
      isOwnedAtRoutePrefetchCutoff &&
      prefetchShellMirrorsRouteBoundaries &&
      Boolean(slotComponent) &&
      ownerLoadingEntry !== undefined;

    // Each not-found.tsx in the slot's branch belongs to its own segment, so,
    // as in Next.js, it catches notFound() from inside that segment's layout,
    // and a layout's own notFound() reaches the boundary of the segment above.
    // An unmatched slot renders its default.tsx as Next.js's `__DEFAULT__`
    // segment, which carries none of the slot directory's files, so the
    // default's notFound() is caught above the layout rendering the slot.
    const branchNotFounds = new Map<number, AppPageComponent>();
    const slotNotFoundModules = !overrideOrPageComponent
      ? undefined
      : hasSlotTreeOverride
        ? slotOverride?.notFoundModules
        : slot.notFounds;
    const slotNotFoundTreePositions = hasSlotTreeOverride
      ? slotOverride?.notFoundTreePositions
      : slot.notFoundTreePositions;
    for (const [index, notFoundModule] of (slotNotFoundModules ?? []).entries()) {
      const component = getDefaultExport(notFoundModule);
      const treePosition = slotNotFoundTreePositions?.[index];
      if (component && treePosition !== undefined) branchNotFounds.set(treePosition, component);
    }
    // An intercepting route's forbidden.tsx and unauthorized.tsx files catch
    // its signals in their own segments too, as its not-found.tsx files do, so
    // a layout's own forbidden() reaches the boundary of the segment above.
    const branchAccessBoundaries = new Map<
      number,
      { component: AppPageComponent; Boundary: typeof ForbiddenBoundary }[]
    >();
    if (overrideOrPageComponent && hasSlotTreeOverride) {
      for (const [modules, treePositions, Boundary] of [
        [slotOverride?.forbiddenModules, slotOverride?.forbiddenTreePositions, ForbiddenBoundary],
        [
          slotOverride?.unauthorizedModules,
          slotOverride?.unauthorizedTreePositions,
          UnauthorizedBoundary,
        ],
      ] as const) {
        for (const [index, module] of (modules ?? []).entries()) {
          const component = getDefaultExport(module);
          const treePosition = treePositions?.[index];
          if (!component || treePosition === undefined) continue;
          const entries = branchAccessBoundaries.get(treePosition) ?? [];
          entries.push({ component, Boundary });
          branchAccessBoundaries.set(treePosition, entries);
        }
      }
    }
    // Its error.tsx files catch errors in their own segments too, including
    // its page's generateMetadata() errors, as Next.js renders the page's
    // MetadataOutlet in its segment. The slot's own error.tsx stays at its root.
    // A slot's default.tsx carries none of them, like its not-found files.
    const branchErrors = new Map<number, AppPageErrorComponent>();
    const slotErrorModules = !overrideOrPageComponent
      ? undefined
      : hasSlotTreeOverride
        ? slotOverride?.errorModules
        : slot.errors;
    const slotErrorTreePositions = hasSlotTreeOverride
      ? slotOverride?.errorTreePositions
      : slot.errorTreePositions;
    for (const [index, errorModule] of (slotErrorModules ?? []).entries()) {
      const component = getErrorBoundaryExport(errorModule);
      const treePosition = slotErrorTreePositions?.[index];
      if (component && treePosition !== undefined) branchErrors.set(treePosition, component);
    }
    // The id of the innermost of those boundaries above a component at
    // `treePosition`, which catches its notFound() on the client. The document
    // renders that boundary caught instead of the fallback above the layout
    // rendering the slot.
    const resolveSlotNotFoundBoundary = (treePosition: number): string | undefined => {
      let caughtAt: number | undefined;
      for (const position of branchNotFounds.keys()) {
        if (position < treePosition && (caughtAt === undefined || position > caughtAt)) {
          caughtAt = position;
        }
      }
      return caughtAt === undefined ? undefined : `${slotId}:${caughtAt}`;
    };

    let slotElement: ReactNode;
    if (mirrorsOwnerLoading) {
      slotElement = null;
    } else if (prefetchSlotLoadingEntry) {
      const PrefetchSlotLoadingComponent = getDefaultExport(
        prefetchSlotLoadingEntry.loadingModule,
      )!;
      slotElement = <PrefetchSlotLoadingComponent />;
    } else {
      const slotThenableParams = options.makeThenableParams(slotParams, undefined, {
        elementId: slotId,
      });
      const slotProps: Record<string, unknown> = {
        params: slotThenableParams,
      };
      if (options.searchParams !== undefined) {
        slotProps.searchParams = options.searchParams;
      }
      if (slotOverride?.props) {
        Object.assign(slotProps, slotOverride.props);
      }
      // On the server, the slot's notFound(), forbidden() and unauthorized()
      // are caught above the layout that renders it (a root layout re-renders
      // around its own boundary instead, for not-found or when it is a client
      // component), so the fallback needs to know which layout.
      slotElement = options.createPageElement
        ? options.createPageElement(
            slotComponent!,
            slotProps,
            targetIndex >= 0 ? targetIndex : undefined,
            resolveSlotNotFoundBoundary(Number.POSITIVE_INFINITY),
          )
        : (() => {
            const SlotComponent = slotComponent!;
            return <SlotComponent {...slotProps} />;
          })();
      if (overrideOrPageComponent) {
        // Next.js hands its MetadataOutlet to `children` alone, so a layout
        // without `children` loses the route's metadata errors and redirects
        // on a full render. A navigation that keeps that layout renders from
        // below it instead, where each slot it renders gets the outlet.
        // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/app-render/walk-tree-with-flight-router-state.tsx
        const slotMetadataOutlet =
          rendersBelowOmittedChildrenOwner &&
          layoutEntries[targetIndex]?.treePosition === omittedChildrenTreePosition
            ? streamingMetadataOutlet
            : null;
        // Named parallel-slot entries flatten the slot page and its layout
        // chain into one wire element. Key only the page leaf so dynamic
        // siblings reset page-local client state while the surrounding slot
        // layouts keep their state, matching Next.js segment ownership.
        slotElement = (
          <SegmentKeyBoundary segmentKey={slotResetKey}>
            {slotElement}
            {slotOverride?.metadataOutlet}
            {slotMetadataOutlet}
          </SegmentKeyBoundary>
        );
      } else if (slotOverride?.metadataOutlet) {
        // Next.js renders a MetadataOutlet beside a `__DEFAULT__` segment's
        // default.tsx as for a page, so its branch's errors reach it too
        // (server/app-render/create-component-tree.tsx).
        slotElement = (
          <>
            {slotElement}
            {slotOverride.metadataOutlet}
          </>
        );
      }
      // Next.js gives each slot segment its own RedirectBoundary, so a slot
      // page's redirect() keeps the route's layouts mounted.
      slotElement = <RedirectBoundary resetKey={slotResetKey}>{slotElement}</RedirectBoundary>;
    }
    type BranchLayoutEntry = {
      component: AppPageComponent;
      /** Index into the slot's `configLayouts`, whose slots it takes (-1: the slot's own layout). */
      configLayoutIndex?: number;
      /** Index into the override's `layoutModules`, whose slots it takes. */
      overrideLayoutIndex?: number;
      params: AppPageParams;
    };
    const branchLayouts = new Map<number, BranchLayoutEntry[]>();
    const addBranchLayout = (treePosition: number, entry: BranchLayoutEntry) => {
      const entries = branchLayouts.get(treePosition) ?? [];
      entries.push(entry);
      branchLayouts.set(treePosition, entries);
    };

    if (hasSlotTreeOverride) {
      for (const [layoutIndex, layoutModule] of (slotOverride?.layoutModules ?? []).entries()) {
        if (!layoutModule) continue;
        const treePosition =
          slotOverride?.layoutSegments?.[layoutIndex]?.length ?? branchSegments.length;
        const component = traceGetLayoutOrPageModule(
          resolveAppPageModuleTraceSegment(branchSegments, treePosition),
          () => getDefaultExport(layoutModule),
        );
        if (!component) continue;
        addBranchLayout(treePosition, {
          component,
          overrideLayoutIndex: layoutIndex,
          params: resolveSlotLayoutParams(branchSegments, treePosition, slotParams),
        });
      }
    } else {
      for (const [layoutIndex, layoutModule] of (slot.configLayouts ?? []).entries()) {
        if (!layoutModule) continue;
        const treePosition = slot.configLayoutTreePositions?.[layoutIndex] ?? 0;
        const component = traceGetLayoutOrPageModule(
          resolveAppPageModuleTraceSegment(slotRouteSegments, treePosition),
          () => getDefaultExport(layoutModule),
        );
        if (!component) continue;
        addBranchLayout(treePosition, {
          component,
          configLayoutIndex: layoutIndex,
          params: {
            ...slotOwnerParams,
            ...resolveSlotLayoutParams(slotRouteSegments, treePosition, slotParams),
          },
        });
      }
    }

    const slotLayoutComponent =
      overrideOrPageComponent && slot.layout
        ? traceGetLayoutOrPageModule(APP_PAGE_SLOT_SEGMENT_KEY, () => getDefaultExport(slot.layout))
        : null;
    if (slotLayoutComponent) {
      const rootEntries = branchLayouts.get(0) ?? [];
      branchLayouts.set(0, [
        {
          component: slotLayoutComponent,
          // The slot's own layout holds the `@slot` folders beside it, like
          // any loader-tree segment (configLayoutSlots at layoutIndex -1).
          // An intercepting route's tree brings its own layouts instead.
          ...(hasSlotTreeOverride ? {} : { configLayoutIndex: -1 }),
          params: slotOwnerParams,
        },
        ...rootEntries,
      ]);
    }

    const branchLoadings = new Map<number, AppPageComponent[]>();
    for (const entry of slotLoadingEntries) {
      const component = getDefaultExport(entry.loadingModule);
      if (!component) continue;
      const components = branchLoadings.get(entry.treePosition) ?? [];
      components.push(component);
      branchLoadings.set(entry.treePosition, components);
    }

    // A slot's default.tsx renders without the slot directory's error.tsx,
    // like its other error files, so its errors reach the owner's boundary.
    const slotErrorComponent = overrideOrPageComponent ? getErrorBoundaryExport(slot.error) : null;
    const branchTreePositions = Array.from(
      new Set([
        ...branchLayouts.keys(),
        ...branchLoadings.keys(),
        ...(slotErrorComponent ? [0] : []),
        ...branchNotFounds.keys(),
        ...branchAccessBoundaries.keys(),
        ...branchErrors.keys(),
        ...nestedBfcacheSegments.flatMap((segment) =>
          segment.treePosition === null ? [] : [segment.treePosition],
        ),
      ]),
    )
      .filter(
        (treePosition) =>
          !prefetchSlotLoadingEntry ||
          (!isOwnedAtRoutePrefetchCutoff && treePosition <= prefetchSlotLoadingEntry.treePosition),
      )
      .sort((left, right) => left - right);
    let wrapsLeafInScrollTarget = false;
    for (let index = branchTreePositions.length - 1; index >= 0; index--) {
      const treePosition = branchTreePositions[index];
      const loadingComponents = prefetchSlotLoadingEntry
        ? []
        : (branchLoadings.get(treePosition) ?? []);
      for (let loadingIndex = loadingComponents.length - 1; loadingIndex >= 0; loadingIndex--) {
        const LoadingComponent = loadingComponents[loadingIndex];
        const loadingResetKey = resolveAppPageSegmentStateKey(
          branchSegments,
          treePosition,
          slotParams,
        );
        slotElement = (
          <SegmentKeyBoundary segmentKey={loadingResetKey || slotResetKey}>
            <Suspense fallback={<LoadingComponent />}>{slotElement}</Suspense>
          </SegmentKeyBoundary>
        );
      }

      const SlotNotFoundComponent = branchNotFounds.get(treePosition);
      if (SlotNotFoundComponent) {
        slotElement = (
          <NotFoundBoundary
            resetKey={resolveAppPageTemplateStateKey(branchSegments, treePosition, slotParams)}
            fallback={createSlotFallbackElement(SlotNotFoundComponent)}
            caughtId={`${slotId}:${treePosition}`}
          >
            {slotElement}
          </NotFoundBoundary>
        );
      }
      // Next.js nesting per segment (outer to inner): Unauthorized > Forbidden > NotFound.
      for (const { component: AccessComponent, Boundary } of branchAccessBoundaries.get(
        treePosition,
      ) ?? []) {
        slotElement = (
          <Boundary
            resetKey={resolveAppPageTemplateStateKey(branchSegments, treePosition, slotParams)}
            fallback={createSlotFallbackElement(AccessComponent)}
          >
            {slotElement}
          </Boundary>
        );
      }

      const SegmentErrorComponent =
        branchErrors.get(treePosition) ?? (treePosition === 0 ? slotErrorComponent : null);
      if (SegmentErrorComponent) {
        slotElement = (
          <ErrorBoundary
            resetKey={
              treePosition === 0
                ? slotResetKey
                : resolveAppPageSegmentStateKey(branchSegments, treePosition, slotParams) ||
                  slotResetKey
            }
            fallback={SegmentErrorComponent}
          >
            {slotElement}
          </ErrorBoundary>
        );
      }

      // Like Next.js's, each entry of a level holds its own copy of the
      // loading, access and error boundaries of the segment above it, so an
      // error caught in one entry leaves the hidden entries mounted.
      const nestedBfcacheSegment = nestedBfcacheSegments.find(
        (segment) => segment.treePosition === treePosition,
      );
      if (nestedBfcacheSegment) {
        slotElement = (
          <BfcacheSegmentBoundary
            id={nestedBfcacheSegment.id}
            stateKey={nestedBfcacheSegment.stateKey}
          >
            {slotElement}
          </BfcacheSegmentBoundary>
        );
      }

      const layoutEntriesAtPosition = branchLayouts.get(treePosition) ?? [];
      if (
        !wrapsLeafInScrollTarget &&
        layoutEntriesAtPosition.length > 0 &&
        !prefetchSlotLoadingEntry &&
        !isPrefetchLoadingShell
      ) {
        // As in Next.js, the segment a navigation changes takes its scroll, so
        // a new page below the slot's own layout scrolls to the page, not to
        // the layout. The target around the whole slot handles the rest.
        slotElement = <AppRouterScrollTarget slotId={slotId}>{slotElement}</AppRouterScrollTarget>;
        wrapsLeafInScrollTarget = true;
      }
      for (let layoutIndex = layoutEntriesAtPosition.length - 1; layoutIndex >= 0; layoutIndex--) {
        const layoutEntry = layoutEntriesAtPosition[layoutIndex];
        // A layout in the slot's branch, an intercepting route's or the
        // slot's own sub-route's, takes the page's branch in the slot it
        // renders in and its other slots beside it (see
        // createInterceptLayoutSlotProps).
        const { configLayoutIndex, overrideLayoutIndex } = layoutEntry;
        const layoutSlotSource =
          overrideLayoutIndex !== undefined
            ? {
                layoutIndex: overrideLayoutIndex,
                layoutPageSlots: slotOverride?.layoutPageSlots,
                layoutSlotModules: slotOverride?.layoutSlotModules,
                layoutSlots: slotOverride?.layoutSlots,
              }
            : configLayoutIndex !== undefined
              ? {
                  layoutIndex: configLayoutIndex,
                  layoutPageSlots: slot.configLayoutPageSlots,
                  layoutSlotModules: slot.configLayoutSlotModules,
                  layoutSlots: slot.configLayoutSlots,
                }
              : null;
        const branchProp =
          layoutSlotSource?.layoutPageSlots?.[layoutSlotSource.layoutIndex] ?? "children";
        slotElement = createSlotLayoutElement(
          layoutEntry.component,
          withUseCacheLayoutMarker(layoutEntry.component, {
            params: options.makeThenableParams(layoutEntry.params, undefined, {
              elementId: slotId,
            }),
            ...(layoutSlotSource === null
              ? {}
              : createInterceptLayoutSlotProps(layoutSlotSource, layoutSlotSource.layoutIndex, {
                  params: options.makeThenableParams(layoutEntry.params, undefined, {
                    elementId: slotId,
                  }),
                  searchParams: options.searchParams,
                })),
            [branchProp]: slotElement,
          }),
          targetIndex >= 0 ? targetIndex : undefined,
          prefetchSlotLoadingEntry ? undefined : resolveSlotNotFoundBoundary(treePosition),
        );
      }
      // As in Next.js, a layout inside the slot sees only the segments below
      // it. The provider around the whole slot covers its root layout.
      if (
        layoutEntriesAtPosition.length > 0 &&
        treePosition > 0 &&
        !hasSlotTreeOverride &&
        slotRouteSegments
      ) {
        slotElement = (
          <LayoutSegmentProvider
            providerId={`${slotId}:${treePosition}`}
            segmentMap={{
              children: resolveAppPageLayoutSegmentProviderSegments(
                slotRouteSegments,
                treePosition,
                slotParams,
              ),
            }}
            slotIds={{ children: slotId }}
          >
            {slotElement}
          </LayoutSegmentProvider>
        );
      } else if (hasSlotTreeOverride && treePosition > 0) {
        // So does an intercepting route's layout, whose segments keep the
        // route's directories as Next.js's loader tree names them
        // (resolveInterceptedSlotLayoutSegmentMaps).
        const overrideLayoutIndex = layoutEntriesAtPosition.find(
          (entry) => entry.overrideLayoutIndex !== undefined,
        )?.overrideLayoutIndex;
        const layoutSegmentMap =
          overrideLayoutIndex === undefined
            ? null
            : slotOverride?.layoutSegmentMaps?.[overrideLayoutIndex];
        if (layoutSegmentMap) {
          const segmentMap: Record<string, string[]> = {};
          for (const [key, segments] of Object.entries(layoutSegmentMap)) {
            segmentMap[key] = resolveAppPageLayoutSegmentProviderSegments(segments, 0, slotParams);
          }
          const pageSlot = slotOverride?.layoutPageSlots?.[overrideLayoutIndex!] ?? "children";
          slotElement = (
            <LayoutSegmentProvider
              providerId={`${slotId}:${treePosition}`}
              segmentMap={segmentMap as { children: string[] } & Record<string, string[]>}
              slotIds={{ [pageSlot]: slotId }}
            >
              {slotElement}
            </LayoutSegmentProvider>
          );
        }
      }
    }

    const unalignedBfcacheSegment = nestedBfcacheSegments.find(
      (segment) => segment.treePosition === null,
    );
    if (unalignedBfcacheSegment) {
      // Interception branches can have a marker-bearing filesystem shape that
      // cannot be aligned safely with the semantic target route. Wrap the
      // complete flattened branch so no intercept layout can retain stale
      // state, while still publishing a distinct leaf BFCache id.
      slotElement = (
        <BfcacheSegmentBoundary
          id={unalignedBfcacheSegment.id}
          stateKey={unalignedBfcacheSegment.stateKey}
        >
          {slotElement}
        </BfcacheSegmentBoundary>
      );
    }

    const ownerLoadingComponent =
      !isPrefetchLoadingShell || mirrorsOwnerLoading
        ? getDefaultExport(ownerLoadingEntry?.loadingModule)
        : null;
    if (ownerLoadingComponent && ownerLoadingEntry) {
      if (mirrorsOwnerLoading) mirroredSlotIds.push(slotId);
      const OwnerLoadingComponent = ownerLoadingComponent;
      // Above the owner, the boundary's child segment is on the shared children
      // spine. At the owner itself Next.js keys it by the slot's own child
      // segment, which is not modelled here; keep the segment key (first
      // visible children segment, else the slot reset key), since the group key
      // would wrongly keep it mounted across slot navigations.
      const ownerResetKey =
        ownerLoadingEntry.treePosition < ownerTreePosition
          ? resolveLoadingResetKey(ownerLoadingEntry.treePosition)
          : resolveRouteSegmentResetKey(ownerLoadingEntry.treePosition);
      slotElement = (
        <SegmentKeyBoundary segmentKey={ownerResetKey || slotResetKey}>
          <Suspense fallback={<OwnerLoadingComponent />}>{slotElement}</Suspense>
        </SegmentKeyBoundary>
      );
    }

    // Next.js passes a segment's error.tsx to the LayoutRouter of every
    // parallel route of that segment, not only `children`, so the owning
    // segment's error boundary catches a named slot's errors inside the
    // layout rendering it. Only its not-found, forbidden and unauthorized
    // files are reserved for `children`. Next.js's loader puts a virtual
    // `(__SLOT__)` segment above the slot's own segments, and the boundary
    // sits in that segment's entry, so it wraps the slot's entry lists: an
    // error it catches unmounts their hidden entries too.
    // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/app-render/create-component-tree.tsx
    // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/webpack/loaders/next-app-loader/index.ts
    const ownerErrorComponent = getErrorBoundaryExport(
      errorEntriesByTreePosition.get(ownerTreePosition)?.errorModule ??
        layoutEntriesByTreePosition.get(ownerTreePosition)?.errorModule,
    );
    if (ownerErrorComponent) {
      slotElement = (
        <ErrorBoundary resetKey={slotResetKey} fallback={ownerErrorComponent}>
          {slotElement}
        </ErrorBoundary>
      );
    }

    elements[slotId] = renderAfterAppDependencies(slotElement, [
      ...(pageRenderDependency ? [pageRenderDependency] : []),
      ...(targetIndex >= 0 ? (slotDependenciesByLayoutIndex[targetIndex] ?? []) : []),
    ]);
  }
  if (mirroredSlotIds.length > 0) {
    // The browser's optimistic commit suspends inside these slots' boundaries.
    elements[APP_PREFETCH_LOADING_SHELL_SLOT_IDS_KEY] = mirroredSlotIds;
  }

  let routeChildren: ReactNode = (
    <>
      <LayoutSegmentProvider
        providerId={pageElementId}
        segmentMap={{ children: [APP_PAGE_SEGMENT_KEY] }}
      >
        <Slot id={pageElementId} page />
      </LayoutSegmentProvider>
      {renderElementWithMetadataOutlet || omittedChildrenSlot ? null : streamingMetadataOutlet}
    </>
  );

  if (!rendersRouteBoundaries) {
    // A loading shell that does not mirror the route's boundaries (it stops
    // above the route's own loading.tsx) renders its loading fallback, if any,
    // in place of the route branch. It does not mount AppRouterScrollTarget, so
    // the scroll/focus effect belongs to the real render that replaces this
    // shell (handled in the else branch below). A mirroring shell mounts it, so
    // its fallback commit takes the navigation's scroll, as Next.js's scroll
    // handler sits above LoadingBoundary.
    if (prefetchLoadingComponent === null) {
      routeChildren = null;
    } else {
      const PrefetchLoadingComponent = prefetchLoadingComponent;
      routeChildren = <PrefetchLoadingComponent />;
    }
  } else {
    // Wrap the page slot in a per-segment RedirectBoundary so that a
    // redirect() thrown from a server component (or a client component
    // within the page subtree) is caught here — below the route's layouts —
    // rather than at the top-level boundary in app-browser-entry. Catching
    // at the top level unmounts the entire route tree including layouts,
    // which destroys client-side state in layout-hosted components
    // (counters, theme toggles, form drafts). Here, only the page subtree
    // is unmounted; the surrounding layouts stay mounted across the
    // boundary's null-render → router.replace transition, and segment
    // reuse keeps their React state intact.
    //
    // Placed inside the Suspense (loading) boundary to match Next.js nesting
    // for the redirect boundary specifically:
    //   Error > AccessFallback > Loading (Suspense) > Redirect > content
    // (Note: Next.js places AccessFallback inside Loading, not outside — that
    // is a pre-existing nesting divergence tracked separately.)
    // This keeps the loading fallback visible during redirect-driven
    // transitions rather than unmounting it.
    routeChildren = <RedirectBoundary resetKey={routeResetKey}>{routeChildren}</RedirectBoundary>;

    if (routeLoadingComponent) {
      const RouteLoadingComponent = routeLoadingComponent;
      // Route-level wrappers cover the full page branch in vinext's flat element
      // transport, so their reset key includes the visible segment-state path.
      // Dynamic param changes reset the pending boundary, while search-only changes
      // preserve it.
      routeChildren = (
        <SegmentKeyBoundary segmentKey={routeResetKey}>
          <Suspense fallback={keepsRouteFallbacks ? null : <RouteLoadingComponent />}>
            {routeChildren}
          </Suspense>
        </SegmentKeyBoundary>
      );
    }

    // Mount the scroll/focus target *outside* the loading Suspense so it does
    // not suspend with the page content. Next.js places ScrollAndMaybeFocusHandler
    // above the LoadingBoundary for the same reason: the handler must stay
    // committed while the loading.js fallback renders, so the default-navigation
    // scroll fires against the loading boundary's DOM (`should apply scroll when
    // loading.js is used`) and again when the final content commits — rather than
    // relying on a raw post-navigation scrollTo fallback that only runs after the
    // streamed content resolves.
    routeChildren = (
      <AppRouterScrollTarget slotId={pageElementId}>{routeChildren}</AppRouterScrollTarget>
    );
  }

  const lastLayoutErrorModule =
    errorEntries.length > 0 ? errorEntries[errorEntries.length - 1].errorModule : null;
  // Next.js nesting (outer to inner): Error > Unauthorized > Forbidden > NotFound > children.
  // Building bottom-up means NotFoundBoundary must wrap first, then Forbidden, Unauthorized, Error.
  // The page-level boundaries render the route's nearest file, walking up from
  // the page. When that file belongs to an ancestor segment, the segment's own
  // boundary catches the page's signal in place of every layout below it. The
  // page-level boundary passes the signal up to it. It stays in the tree so the
  // element shape above a preserved children slot never depends on which route
  // owns the file.
  const resolveAccessBoundaryOwner = (
    boundaries: ReadonlyMap<number, AppPageAccessBoundary<TModule>>,
    pageModule: TModule | null,
  ): number | null => {
    let deepest: number | null = null;
    for (const treePosition of boundaries.keys()) {
      if (treePosition < routeSegments.length && (deepest === null || treePosition > deepest)) {
        deepest = treePosition;
      }
    }
    // A file beside the page, or one no segment boundary renders, stays with
    // the page-level boundary.
    return deepest !== null && boundaries.get(deepest)?.module === pageModule ? deepest : null;
  };
  const resolvePageAccessModule = (
    routeModule: TModule | null | undefined,
    rootModule: TModule | null | undefined,
  ): TModule | null =>
    (getDefaultExport(routeModule) ? routeModule : null) ??
    (getDefaultExport(rootModule) ? rootModule : null) ??
    null;
  const notFoundPageModule = resolvePageAccessModule(options.route.notFound, rootNotFoundModule);
  const forbiddenPageModule = resolvePageAccessModule(options.route.forbidden, rootForbiddenModule);
  const unauthorizedPageModule = resolvePageAccessModule(
    options.route.unauthorized,
    rootUnauthorizedModule,
  );
  const notFoundOwnerTreePosition = resolveAccessBoundaryOwner(
    notFoundBoundaries,
    notFoundPageModule,
  );
  const forbiddenOwnerTreePosition = resolveAccessBoundaryOwner(
    forbiddenBoundaries,
    forbiddenPageModule,
  );
  const unauthorizedOwnerTreePosition = resolveAccessBoundaryOwner(
    unauthorizedBoundaries,
    unauthorizedPageModule,
  );
  // Next's app loader injects its built-in not-found at the root segment,
  // inside the root layout. Layoutless synthetic/test routes keep it around
  // the page instead, where it also catches late client-side signals such as
  // a streaming MetadataOutlet rejection.
  // Without a `children` slot there is no page for them to wrap.
  const notFoundComponent = omittedChildrenSlot
    ? null
    : (getDefaultExport(notFoundPageModule) ??
      (layoutEntries.length === 0 ? DEFAULT_NOT_FOUND_COMPONENT : null));
  const forbiddenComponent = omittedChildrenSlot ? null : getDefaultExport(forbiddenPageModule);
  const unauthorizedComponent = omittedChildrenSlot
    ? null
    : getDefaultExport(unauthorizedPageModule);
  // The boundary that catches the page's own signal, the page-level one or
  // else the deepest segment's, carries an id so that a document whose slot
  // boundaries catch their slots' signals, or whose parallel slots render
  // beside it, renders it caught (see `resolveAppPageCaughtAccessBoundaries`).
  // A sibling intercept page brings its own boundaries and renders only for
  // an RSC navigation, which never replays a caught document, so the source
  // route's boundaries carry no id then.
  const identifiesPageCatchers = !renderElementWithMetadataOutlet;
  const isPageNotFoundCaughtAtPage =
    identifiesPageCatchers && notFoundComponent !== null && notFoundOwnerTreePosition === null;
  const isPageForbiddenCaughtAtPage =
    identifiesPageCatchers && forbiddenComponent !== null && forbiddenOwnerTreePosition === null;
  const isPageUnauthorizedCaughtAtPage =
    identifiesPageCatchers &&
    unauthorizedComponent !== null &&
    unauthorizedOwnerTreePosition === null;
  const resolvePageCatcherTreePosition = (
    boundaries: ReadonlyMap<number, AppPageAccessBoundary<TModule>>,
    isPageCaughtAtPage: boolean,
  ): number | null => {
    if (!identifiesPageCatchers || isPageCaughtAtPage) return null;
    let deepest: number | null = null;
    for (const treePosition of boundaries.keys()) {
      if (deepest === null || treePosition > deepest) deepest = treePosition;
    }
    return deepest;
  };
  const pageCatcherTreePositions = new Map([
    [404, resolvePageCatcherTreePosition(notFoundBoundaries, isPageNotFoundCaughtAtPage)],
    [403, resolvePageCatcherTreePosition(forbiddenBoundaries, isPageForbiddenCaughtAtPage)],
    [401, resolvePageCatcherTreePosition(unauthorizedBoundaries, isPageUnauthorizedCaughtAtPage)],
  ]);
  if (notFoundComponent) {
    const NotFoundComponent = notFoundComponent;
    routeChildren = (
      <NotFoundBoundary
        resetKey={routeResetKey}
        caughtId={isPageNotFoundCaughtAtPage ? getAppPageAccessBoundaryCatcherId(404) : undefined}
        fallback={
          notFoundOwnerTreePosition === null ? (
            renderAccessFallback(404, "page", keepsRouteFallbacks, <NotFoundComponent />)
          ) : (
            <HttpAccessFallbackPassthrough status={404} />
          )
        }
      >
        {routeChildren}
      </NotFoundBoundary>
    );
  }

  if (forbiddenComponent) {
    const ForbiddenComponent = forbiddenComponent;
    routeChildren = (
      <ForbiddenBoundary
        resetKey={routeResetKey}
        caughtId={isPageForbiddenCaughtAtPage ? getAppPageAccessBoundaryCatcherId(403) : undefined}
        fallback={
          forbiddenOwnerTreePosition === null ? (
            renderAccessFallback(403, "page", keepsRouteFallbacks, <ForbiddenComponent />)
          ) : (
            <HttpAccessFallbackPassthrough status={403} />
          )
        }
      >
        {routeChildren}
      </ForbiddenBoundary>
    );
  }

  if (unauthorizedComponent) {
    const UnauthorizedComponent = unauthorizedComponent;
    routeChildren = (
      <UnauthorizedBoundary
        resetKey={routeResetKey}
        caughtId={
          isPageUnauthorizedCaughtAtPage ? getAppPageAccessBoundaryCatcherId(401) : undefined
        }
        fallback={
          unauthorizedOwnerTreePosition === null ? (
            renderAccessFallback(401, "page", keepsRouteFallbacks, <UnauthorizedComponent />)
          ) : (
            <HttpAccessFallbackPassthrough status={401} />
          )
        }
      >
        {routeChildren}
      </UnauthorizedBoundary>
    );
  }

  const pageErrorComponent = getErrorBoundaryExport(options.route.error);
  if (pageErrorComponent && options.route.error !== lastLayoutErrorModule) {
    routeChildren = (
      <ErrorBoundary resetKey={routeResetKey} fallback={pageErrorComponent}>
        {routeChildren}
      </ErrorBoundary>
    );
  }

  // Next.js keeps an Activity list at every segment level, so a directory
  // without a layout still retains each child segment separately: /chat/a and
  // /chat/b are two entries in the chat level's list, and one entry, "chat", in
  // the parent layout's. Without those levels the parent's list would hold one
  // entry per leaf and evict sooner. A sibling intercept rendered on the route
  // that owns its marker follows the intercepting route's segments down to its
  // page element, so /photo/1 shares the "feed" entry with /feed. Other
  // interceptions, and slot sub-routes whose children render a default, a
  // sibling catch-all, or nothing, render children that their route segments
  // don't describe, so they keep a single list per layout. A page under a
  // layout with named slots binds its children slot too, and keeps its levels.
  const firstLayoutWithElementTreePosition = layoutEntries.find(
    (entry) => getDefaultExport(entry.layoutModule) !== null,
  )?.treePosition;
  const siblingInterceptSegmentKeys = options.siblingInterceptSegmentKeys ?? null;
  const keepsSegmentLevelLists =
    String(process.env.__NEXT_CACHE_COMPONENTS) === "true" &&
    firstLayoutWithElementTreePosition !== undefined &&
    !options.route.childrenSlot?.synthetic &&
    (options.semanticPageIdentity === undefined || siblingInterceptSegmentKeys !== null);
  const spineSegmentCount = siblingInterceptSegmentKeys?.length ?? routeSegments.length;
  const spineTreePositions = keepsSegmentLevelLists
    ? Array.from(
        new Set([
          ...orderedTreePositions,
          ...Array.from(
            { length: Math.max(0, spineSegmentCount - firstLayoutWithElementTreePosition) },
            (_, offset) => firstLayoutWithElementTreePosition + 1 + offset,
          ),
        ]),
      ).sort((left, right) => left - right)
    : orderedTreePositions;
  const renderedTreePositions = isPrefetchLoadingShell
    ? spineTreePositions.filter(includesPrefetchTreePosition)
    : spineTreePositions;
  // The segment a layout's children render: the page, or the nearest layout
  // below. The list keyed by it sits one level above that segment. A loading
  // shell keys its levels like the full render, even past its cutoff, so the
  // full render lands in the same entries.
  const firstLayoutBelowShell =
    keepsSegmentLevelLists && isPrefetchLoadingShell
      ? layoutEntries.find(
          (entry) =>
            !includesPrefetchTreePosition(entry.treePosition) &&
            getDefaultExport(entry.layoutModule) !== null,
        )
      : undefined;
  let childSegmentElementId = firstLayoutBelowShell?.id ?? pageElementId;
  let childSegmentTreePosition = firstLayoutBelowShell?.treePosition ?? spineSegmentCount + 1;
  // Retains the children of the segment at treePosition, keyed by the child
  // element when it's the next segment down, else by the child segment.
  const retainChildSegment = (treePosition: number, children: ReactNode): ReactNode =>
    treePosition === childSegmentTreePosition - 1 ? (
      <BfcacheChildrenBoundary id={childSegmentElementId}>{children}</BfcacheChildrenBoundary>
    ) : (
      <BfcacheChildrenBoundary
        stateKey={createBfcacheChildSegmentStateKey(
          siblingInterceptSegmentKeys
            ? JSON.stringify(siblingInterceptSegmentKeys.slice(0, treePosition + 1))
            : resolveAppPageTemplateStateKey(routeSegments, treePosition, options.matchedParams),
        )}
      >
        {children}
      </BfcacheChildrenBoundary>
    );
  for (let index = renderedTreePositions.length - 1; index >= 0; index--) {
    const treePosition = renderedTreePositions[index];
    const segmentResetKey = resolveRouteSegmentResetKey(treePosition);
    let segmentChildren: ReactNode = routeChildren;
    const layoutEntry = layoutEntriesByTreePosition.get(treePosition);
    const templateEntry = templateEntriesByTreePosition.get(treePosition);
    const loadingEntry = loadingEntriesByTreePosition.get(treePosition);
    const errorEntry = errorEntriesByTreePosition.get(treePosition);

    // The leaf loading convention keeps using the route-level wrapper above so
    // its ordering relative to page access/error boundaries and scroll handling
    // remains unchanged. Ancestor segment boundaries are inserted here so they
    // can suspend while a child layout entry renders.
    if (rendersRouteBoundaries && treePosition < routeSegments.length) {
      const segmentLoadingComponent = getDefaultExport(loadingEntry?.loadingModule);
      if (segmentLoadingComponent) {
        const SegmentLoadingComponent = segmentLoadingComponent;
        segmentChildren = (
          <SegmentKeyBoundary segmentKey={resolveLoadingResetKey(treePosition)}>
            <Suspense
              fallback={
                isRetainedSourceTreePosition(treePosition) ? null : <SegmentLoadingComponent />
              }
            >
              {segmentChildren}
            </Suspense>
          </SegmentKeyBoundary>
        );
      }
    }

    // Next.js nesting per segment (outer to inner): Layout > Template > Error > Unauthorized > Forbidden > NotFound > Loading > children.
    // Building bottom-up means Loading must wrap the leaf subtree first, then
    // access/error boundaries, Template, and finally the Layout slot.
    const accessBoundaries = [
      [notFoundBoundaries, NotFoundBoundary, 404],
      [forbiddenBoundaries, ForbiddenBoundary, 403],
      [unauthorizedBoundaries, UnauthorizedBoundary, 401],
    ] as const;
    // Like Next.js's, every access boundary clears when the visible pathname
    // changes, even under an intercepted route whose reset key stays the
    // source's. Next.js also remounts it when the segment below it changes,
    // including a route group, so a rewrite that keeps the pathname clears it
    // only then. The reset key is the route's state path down to that
    // segment, keyed like a template's.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/layout-router.tsx
    const accessResetKey = resolveAppPageTemplateStateKey(
      routeSegments,
      treePosition,
      options.matchedParams,
    );
    for (const [boundaries, AccessBoundary, status] of accessBoundaries) {
      const boundary = boundaries.get(treePosition);
      if (!boundary) continue;
      const BoundaryComponent = boundary.component;
      const fallback = renderAccessFallback(
        status,
        treePosition,
        isRetainedSourceTreePosition(treePosition),
        <BoundaryComponent />,
      );
      segmentChildren = (
        <AccessBoundary
          resetKey={accessResetKey}
          fallback={fallback}
          caughtId={
            treePosition === pageCatcherTreePositions.get(status)
              ? getAppPageAccessBoundaryCatcherId(status)
              : undefined
          }
        >
          {segmentChildren}
        </AccessBoundary>
      );
    }

    const segmentErrorComponent = getErrorBoundaryExport(
      errorEntry?.errorModule ?? layoutEntry?.errorModule,
    );
    if (segmentErrorComponent) {
      segmentChildren = (
        <ErrorBoundary resetKey={segmentResetKey} fallback={segmentErrorComponent}>
          {segmentChildren}
        </ErrorBoundary>
      );
    }

    if (templateEntry && getDefaultExport(templateEntry.templateModule)) {
      const templateStateKey = resolveAppPageTemplateStateKey(
        routeSegments,
        templateEntry.treePosition,
        options.matchedParams,
      );
      const templateSlot = <Slot id={templateEntry.id}>{segmentChildren}</Slot>;
      segmentChildren =
        String(process.env.__NEXT_CACHE_COMPONENTS) === "true" ? (
          templateSlot
        ) : (
          <SegmentKeyBoundary segmentKey={templateStateKey}>{templateSlot}</SegmentKeyBoundary>
        );
    }

    const layoutHasElement =
      layoutEntry !== undefined && getDefaultExport(layoutEntry.layoutModule) !== null;
    if (
      keepsSegmentLevelLists &&
      !layoutHasElement &&
      treePosition > firstLayoutWithElementTreePosition &&
      treePosition < childSegmentTreePosition
    ) {
      segmentChildren = retainChildSegment(treePosition, segmentChildren);
    }
    if (!layoutEntry) {
      routeChildren = segmentChildren;
      continue;
    }
    const layoutIndex = layoutIndicesByTreePosition.get(treePosition) ?? -1;
    const omitsChildren = layoutEntry.treePosition === omittedChildrenTreePosition;
    // A soft navigation can keep a slot's previous page in place of its
    // default, and the layouts above the children keep that page's segments.
    const slotIds: Record<string, string> =
      options.route.childrenSlot && !omitsChildren ? { children: pageElementId } : {};
    // Like Next.js's getSelectedLayoutSegmentPath, a layout without a
    // `children` slot selects no `children` segments.
    const segmentMap: { children: string[] } & Record<string, string[]> = {
      children: omitsChildren
        ? []
        : resolveAppPageLayoutSegmentProviderSegments(
            options.route.childrenRouteSegments ?? routeSegments,
            layoutEntry.treePosition,
            options.matchedParams,
            options.route.childrenSlot?.state === "default" || options.route.pageIsDefault === true,
          ),
    };
    for (const [slotKey, slot] of Object.entries(options.route.slots ?? {})) {
      const slotName = slot.name;
      const targetIndex = slot.layoutIndex >= 0 ? slot.layoutIndex : layoutEntries.length - 1;
      if (targetIndex !== layoutIndex) {
        continue;
      }
      const slotParams = getEffectiveSlotParams(slotKey, slotName);
      const slotOverride = resolveSlotOverride(slotKey, slotName);
      const hasActiveSlotPage =
        getDefaultExport(slotOverride?.pageModule) !== null || getDefaultExport(slot.page) !== null;
      const slotId = resolveAppPageSlotId(slot, layoutEntry.treePath);
      slotIds[slotName] = slotId;
      const shouldPreserveMountedSlot =
        !hasActiveSlotPage &&
        options.isRscRequest &&
        keepsMountedSlot(
          options.mountedSlots,
          slotId,
          segmentPlan.bfcacheSegmentIdentities[slotId],
        );
      if (shouldPreserveMountedSlot) {
        continue;
      }
      const slotRouteSegments =
        slotOverride?.selectedSegments ?? slotOverride?.routeSegments ?? slot.routeSegments;
      segmentMap[slotName] = resolveAppPageNamedSlotSegments(
        hasActiveSlotPage ? slotRouteSegments : null,
        !hasActiveSlotPage && getDefaultExport(slot.default) !== null,
        slotParams,
      );
    }

    routeChildren = (
      <LayoutSegmentProvider providerId={layoutEntry.id} segmentMap={segmentMap} slotIds={slotIds}>
        {layoutHasElement ? (
          <Slot
            id={layoutEntry.id}
            parallelSlots={createAppPageParallelSlotEntries(
              layoutIndex,
              layoutEntries,
              options.route,
              getEffectiveSlotParams,
              resolveSlotOverride,
              !rendersRouteBoundaries,
            )}
          >
            {keepsSegmentLevelLists ? (
              retainChildSegment(treePosition, segmentChildren)
            ) : (
              <BfcacheChildrenBoundary id={childSegmentElementId}>
                {segmentChildren}
              </BfcacheChildrenBoundary>
            )}
          </Slot>
        ) : (
          segmentChildren
        )}
      </LayoutSegmentProvider>
    );
    if (layoutHasElement) {
      childSegmentElementId = layoutEntry.id;
      childSegmentTreePosition = treePosition;
    }
  }

  const globalErrorComponent = getErrorBoundaryExport(options.globalErrorModule);
  routeChildren = (
    <GlobalErrorBoundary
      fallback={DEFAULT_GLOBAL_ERROR_COMPONENT}
      wrapsGlobalErrorBoundary={globalErrorComponent !== null}
    >
      {globalErrorComponent ? (
        <ErrorBoundary fallback={globalErrorComponent} isGlobalErrorBoundary>
          {routeChildren}
        </ErrorBoundary>
      ) : (
        routeChildren
      )}
    </GlobalErrorBoundary>
  );

  // The head is its own entry, so a payload can leave it out for the client to
  // keep the one it holds while the layout tree beside it re-renders.
  if (!retainedElementIds.has(routeHeadId)) {
    const routeHead = createAppPageRouteHead(headRef, metadataPlacement);
    elements[routeHeadId] = pageRenderDependency
      ? renderAfterAppDependencies(routeHead, [pageRenderDependency])
      : routeHead;
  }
  const routeElement = (
    <>
      <Slot id={routeHeadId} />
      {options.routeFonts ? <RouteFontsInsertion {...options.routeFonts} /> : null}
      {routeChildren}
      {createAppPageStreamingMetadataBody(streamingMetadataBodyId)}
    </>
  );
  elements[routeId] = pageRenderDependency
    ? renderAfterAppDependencies(routeElement, [pageRenderDependency])
    : routeElement;

  // Merge only after rendering is complete so metadata never participates in
  // element construction, without copying the rendered element map on return.
  Object.assign(
    elements,
    metadataEntries,
    options.route.staticSiblings && options.route.staticSiblings.length > 0
      ? { [APP_STATIC_SIBLINGS_KEY]: options.route.staticSiblings }
      : {},
    shouldRenderPrefetchLoadingShell
      ? {
          // Client loading components serialize as module references in Flight. Keep
          // a durable marker in the shell payload so external router tests and
          // diagnostics can recognize this as a loading-boundary response without
          // requiring source text to appear in client component references.
          [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
          ...(prefetchLoadingEntry
            ? { [APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY]: prefetchLoadingEntry.treePosition }
            : {}),
        }
      : {},
    skippedLayoutIds.size > 0 ? { [APP_SKIPPED_LAYOUT_IDS_KEY]: [...skippedLayoutIds] } : {},
    retainedElementIds.size > 0 ? { [APP_RETAINED_ELEMENT_IDS_KEY]: [...retainedElementIds] } : {},
  );
  registerAppPageLayoutGate(elements, layoutGate);
  return elements;
}

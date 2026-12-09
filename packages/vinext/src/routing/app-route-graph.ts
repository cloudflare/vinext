/**
 * App Router route graph construction.
 *
 * Scans app/ directories and materializes route metadata before the request-time
 * matcher consumes it. Keep request matching and cache ownership in app-router.ts.
 */
import path, { toSlash } from "pathslash";
import type { Dirent } from "node:fs";
import { createHash } from "node:crypto";
import { decodeRouteSegment, isInvisibleSegment, sortRoutes } from "./utils.js";
import {
  listStemsWithExtensions,
  skipsDeclarationFiles,
  type ValidFileMatcher,
} from "./file-matcher.js";
import { createScanFs, directScanFs, type ScanFs } from "./scan-fs.js";
import { patternToNextFormat, validateRoutePatterns } from "./route-validation.js";
import { findPrunedRoutePathnames } from "./strict-route-matching-check.js";
import { compareFolderNames, compareStrings } from "../utils/compare.js";
import { createAppRouteGraphInterceptionId } from "./app-route-ids.js";
import {
  createAppElementsWireLayoutId,
  createAppElementsWireSlotId,
  createAppElementsWireTemplateId,
  encodeAppElementsWireTreePath,
} from "../server/app-elements-wire-key.js";

type InterceptingRoute = {
  /** Graph-owned identity for this interception edge. */
  id?: string;
  /** The interception convention: "." | ".." | "../.." | "..." */
  convention: string;
  /** The URL pattern this intercepts (e.g. "/photos/:id") */
  targetPattern: string;
  /**
   * URL pattern of the *intercepting route* — the path that owns the slot
   * containing this interception marker, with route groups and `@slot`
   * segments stripped. Mirrors Next.js' `interceptingRoute` from
   * `extractInterceptionRouteInformation`.
   *
   * Used at request time to gate `findIntercept` against the Next-URL /
   * interception-context header: an intercept only fires when the source
   * pathname matches `^<sourceMatchPattern>(?:/.*)?$`. Without this gate
   * a direct RSC fetch to the intercept target would render the modal
   * instead of the underlying page.
   *
   * @see https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/generate-interception-routes-rewrites.ts
   * @see https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/router/utils/interception-routes.ts
   */
  sourceMatchPattern: string;
  /** Absolute path to the intercepting page component */
  pagePath: string;
  /** Filesystem segments from app/ root to the intercepting page directory. */
  sourcePageSegments?: string[];
  /** Absolute layout paths inside the intercepting route tree, outermost to innermost */
  layoutPaths: string[];
  /** Normalized branch segments accumulated at each intercept layout. */
  layoutSegments?: string[][];
  /** Loading conventions inside the intercepted branch, outermost to innermost. */
  loadingPaths?: string[];
  /** Tree positions for loadingPaths in the normalized interception branch. */
  loadingTreePositions?: number[];
  /** Full normalized interception branch segments through the page. */
  branchSegments?: string[];
  /** Nearest not-found convention inside the interception branch. */
  notFoundPath?: string | null;
  /** Slot-root-relative branch segments used to scope not-found params. */
  notFoundBranchSegments?: string[];
  /** Tree position relative to the normalized interception branch. */
  notFoundTreePosition?: number | null;
  /** Nearest forbidden convention inside the interception branch. */
  forbiddenPath?: string | null;
  /** Tree position relative to the normalized interception branch. */
  forbiddenTreePosition?: number | null;
  /** Nearest unauthorized convention inside the interception branch. */
  unauthorizedPath?: string | null;
  /** Tree position relative to the normalized interception branch. */
  unauthorizedTreePosition?: number | null;
  /** Every not-found convention inside the interception branch, outermost first. */
  notFoundPaths?: string[];
  /** Tree positions for notFoundPaths in the normalized interception branch. */
  notFoundTreePositions?: number[];
  /** Every forbidden convention inside the interception branch, outermost first. */
  forbiddenPaths?: string[];
  /** Tree positions for forbiddenPaths in the normalized interception branch. */
  forbiddenTreePositions?: number[];
  /** Every unauthorized convention inside the interception branch, outermost first. */
  unauthorizedPaths?: string[];
  /** Tree positions for unauthorizedPaths in the normalized interception branch. */
  unauthorizedTreePositions?: number[];
  /** Every error convention inside the interception branch, outermost first. */
  errorPaths?: string[];
  /** Tree positions for errorPaths in the normalized interception branch. */
  errorTreePositions?: number[];
  /** Parameter names for dynamic segments */
  params: string[];
  /**
   * The parallel slots of the intercepting route's own layouts that the
   * intercepting page doesn't render in: for each, the page at the same path
   * below that slot or, failing it, the slot's `default`, with the slot
   * layouts on the way. A layout gets `children` only when it declares it.
   * See resolveInterceptLayoutSlots.
   */
  layoutSlots?: InterceptLayoutSlot[];
  /**
   * For each of `layoutPaths`, the prop the intercepting page's branch goes
   * in: its `@slot` name below that layout, or `children`.
   */
  layoutPageSlots?: string[];
  /**
   * The folders on a slot intercept's page path that hold a nested `@slot`
   * and declare `children`, with or without a layout of their own: each
   * one's depth below the slot root (the directories above its `@slot`), and
   * whether its `children` renders a default there. See
   * resolveInterceptBranchChildren.
   */
  branchChildren?: InterceptBranchChildren[];
  /**
   * The `default` file of the directory holding a slot intercept's `@slot`
   * directory, which a render of the whole intercepting route shows in the
   * owner's children.
   */
  ownerDefaultPath?: string | null;
  /**
   * Synthetic page-carrier slot id for sibling (slot-less) interception.
   * Set only when the marker has no `@slot` wrapper; undefined for slot intercepts.
   */
  slotId?: string;
};

/**
 * One parallel slot of an intercepting route's layout, besides the one the
 * intercepting page renders in.
 */
export type InterceptLayoutSlot = {
  /** Index into the intercept's `layoutPaths` of the layout that receives it. */
  layoutIndex: number;
  /** The layout prop: the `@slot` name, or `children`. */
  name: string;
  /** The page or `default` the slot renders. */
  modulePath: string;
  /** Whether `modulePath` is the slot's `default` rather than a page. */
  isDefault: boolean;
  /**
   * The slot's segments down to that file, outermost first, each with the
   * layout, template, loading, error and not-found files it holds.
   */
  segments: InterceptLayoutSlotSegment[];
};

/**
 * A folder on a slot intercept's page path that holds a nested `@slot` and
 * declares `children`.
 */
export type InterceptBranchChildren = {
  /** The folder's depth below the slot root: the directories above its `@slot`. */
  depth: number;
  /** Whether its `children` renders a default rather than a page at the page's path. */
  isDefault: boolean;
};

/** The convention files one segment of an intercept layout's slot holds. */
type InterceptLayoutSlotSegment = {
  errorPath: string | null;
  layoutPath: string | null;
  templatePath: string | null;
  loadingPath: string | null;
  notFoundPath: string | null;
};

/** The order a slot segment's files take in the flattened module list. */
const INTERCEPT_LAYOUT_SLOT_SEGMENT_FILES = [
  "layoutPath",
  "templatePath",
  "errorPath",
  "loadingPath",
  "notFoundPath",
] as const;

/** The files the slots of an intercepting route's layouts render. */
export function interceptLayoutSlotModulePaths(intercept: {
  layoutSlots?: readonly Pick<InterceptLayoutSlot, "modulePath" | "segments">[];
}): string[] {
  return interceptLayoutSlotModuleList(intercept).filter((file): file is string => file !== null);
}

/**
 * The files the slots of an intercepting route's layouts render, as the
 * manifest loads them: for each slot, each segment's files in
 * INTERCEPT_LAYOUT_SLOT_SEGMENT_FILES order (null where it has none), then
 * its page or default.
 */
export function interceptLayoutSlotModuleList(intercept: {
  layoutSlots?: readonly Pick<InterceptLayoutSlot, "modulePath" | "segments">[];
}): (string | null)[] {
  return (intercept.layoutSlots ?? []).flatMap((slot) => [
    ...slot.segments.flatMap((segment) =>
      INTERCEPT_LAYOUT_SLOT_SEGMENT_FILES.map((file) => segment[file]),
    ),
    slot.modulePath,
  ]);
}

type ParallelSlot = {
  /** Graph-owned semantic slot identity. Required on AppRouteGraphParallelSlot. */
  id?: string;
  /** Stable slot identity (name + owning directory), used for route serialization keys. */
  key: string;
  /** Slot name (e.g. "team" from @team) */
  name: string;
  /** Absolute path to the @slot directory that owns this slot. Internal routing metadata. */
  ownerDir: string;
  /** Stable tree path for the directory whose layout owns this slot. */
  ownerTreePath: string;
  /** Directory depth of the slot owner from app/ root. */
  ownerTreePosition?: number;
  /** Whether the slot owner directory declares its own page component. */
  hasPage: boolean;
  /** Absolute path to the slot's page component */
  pagePath: string | null;
  /** Absolute path to the slot's default.tsx fallback */
  defaultPath: string | null;
  /** Absolute path to the slot's layout component (wraps slot content) */
  layoutPath: string | null;
  /** Nested active-branch layouts whose exports contribute route config. */
  configLayoutPaths?: string[];
  /** Tree positions of configLayoutPaths relative to the slot root. */
  configLayoutTreePositions?: number[];
  /** For each of configLayoutPaths, the prop the slot page's branch goes in. */
  configLayoutPageSlots?: string[];
  /**
   * The parallel slots of configLayoutPaths, as an intercepting route's
   * layouts hold theirs (see resolveInterceptLayoutSlots): a slot's
   * `nested/layout` with `@a` and `@b` gets both beside its page. Slots with
   * layoutIndex -1 belong to the slot's own root layout (`layoutPath`).
   */
  configLayoutSlots?: InterceptLayoutSlot[];
  /** Absolute path to the slot's loading component */
  loadingPath: string | null;
  /** Per-segment loading components from the slot root to its active page. */
  loadingPaths?: string[];
  /** Slot-root-relative tree positions aligned with loadingPaths. */
  loadingTreePositions?: number[];
  /** Absolute path to the slot's error component */
  errorPath: string | null;
  /** Every error convention from the slot root to its active page, outermost first. */
  errorPaths?: string[];
  /** Slot-root-relative tree positions aligned with errorPaths. */
  errorTreePositions?: number[];
  /** Nearest not-found convention for the slot's active branch. */
  notFoundPath?: string | null;
  /** Tree position of that convention relative to the slot root. */
  notFoundTreePosition?: number | null;
  /** Every not-found convention from the slot root to its active page, outermost first. */
  notFoundPaths?: string[];
  /** Slot-root-relative tree positions aligned with notFoundPaths. */
  notFoundTreePositions?: number[];
  /** Intercepting routes within this slot */
  interceptingRoutes: InterceptingRoute[];
  /**
   * The layout index (0-based, in route.layouts[]) that this slot belongs to.
   * Slots are passed as props to the layout at their directory level, not
   * necessarily the innermost layout. -1 means "innermost" (legacy default).
   */
  layoutIndex: number;
  /**
   * Filesystem segments from the slot's root directory to its active page.
   * Used at render time to compute segments for useSelectedLayoutSegment(slotName).
   * For a page at the slot root (@team/page.tsx), this is [].
   * For a sub-page (@team/members/page.tsx), this is ["members"].
   * null when the slot has no active page (showing default.tsx fallback).
   */
  routeSegments: string[] | null;
  /**
   * Full URL pattern parts for the slot's active page (owner prefix +
   * slot-relative pattern). Set when an inherited slot mirrors a sub-page
   * whose param names may differ from the route's. The runtime matches the
   * request URL against these parts to extract slot-specific params.
   */
  slotPatternParts?: string[];
  /**
   * Param names captured by `slotPatternParts`, in order of appearance.
   * Used at runtime to decide whether to extract slot-specific params or
   * reuse the route's matched params.
   */
  slotParamNames?: string[];
};

export type AppRoute = {
  /** Graph-owned semantic identities. Required on AppRouteGraphRoute. */
  ids?: AppRouteSemanticIds;
  /** URL pattern, e.g. "/" or "/about" or "/blog/:slug" */
  pattern: string;
  /** Absolute file path to the page component */
  pagePath: string | null;
  /** Absolute file path to the route handler (route.ts) */
  routePath: string | null;
  /** Ordered list of layout files from root to leaf */
  layouts: string[];
  /** Ordered list of all discovered template files from root to leaf (not necessarily aligned 1:1 with layouts) */
  templates: string[];
  /** Parallel route slots (from @slot directories at the route's directory level) */
  parallelSlots: ParallelSlot[];
  /** Stable implicit children-slot identity for parallel-slot sub-route families. */
  childrenSlot?: {
    id: string;
    ownerTreePath: string;
    state: "active" | "default" | "unmatched";
    /**
     * Set on a sub-route minted for a slot page with no children page of its
     * own: its children render a default, a sibling catch-all, or nothing, so
     * its route segments don't describe them.
     */
    synthetic?: true;
    /**
     * Set on an unmatched synthetic children slot whose owner directory still
     * declares ordinary route content (a page or default somewhere below a
     * non-slot folder). Next.js keeps `children` in that layout's loader tree
     * even with `experimental.explicitParallelRouteChildren`, and renders its
     * built-in default, which calls notFound().
     */
    declared?: true;
    /**
     * Set by the RSC manifest on an unmatched synthetic children slot that
     * `experimental.explicitParallelRouteChildren` leaves out of the owner
     * layout's loader tree: the layout has no `children` slot to render.
     */
    omitted?: true;
  };
  /**
   * Interception markers not wrapped in an `@slot` directory.
   * On soft-nav, the intercepting page replaces the entire page response.
   * Empty array when there are no sibling-style interception markers.
   */
  siblingIntercepts: InterceptingRoute[];
  /** Loading component path (leaf directory only) */
  loadingPath: string | null;
  /** Per-segment loading component paths, aligned with loadingTreePositions. */
  loadingPaths?: string[];
  /** Tree position (directory depth from app/ root) for each loading boundary. */
  loadingTreePositions?: number[];
  /** Error component path (leaf directory only) */
  errorPath: string | null;
  /**
   * Per-layout error boundary paths, aligned with the layouts array.
   * Each entry is the error.tsx at the same directory level as the
   * corresponding layout (or null if that level has no error.tsx).
   */
  layoutErrorPaths: (string | null)[];
  /** Per-segment error boundary paths, aligned with errorTreePositions. */
  errorPaths?: string[];
  /** Tree position (directory depth from app/ root) for each error boundary. */
  errorTreePositions?: number[];
  /** Not-found component path (nearest, walking up from page dir) */
  notFoundPath: string | null;
  /** Tree position of the nearest not-found component's owning segment. */
  notFoundTreePosition?: number | null;
  /**
   * Not-found component paths per layout level (aligned with layouts array).
   * Each entry is the not-found.tsx at that layout's directory, or null.
   * Used to create per-layout NotFoundBoundary so that notFound() thrown from
   * a layout is caught by the parent layout's boundary (matching Next.js behavior).
   */
  notFoundPaths: (string | null)[];
  /**
   * Forbidden component paths per layout level (aligned with layouts array).
   * Each entry is the forbidden.tsx at that layout's directory, or null.
   * Used to create per-layout ForbiddenBoundary.
   */
  forbiddenPaths: (string | null)[];
  /** Forbidden component path (403) at the route's directory level */
  forbiddenPath: string | null;
  /** Tree position of the nearest forbidden component's owning segment. */
  forbiddenTreePosition?: number | null;
  /** Unauthorized component path (401) at the route's directory level */
  unauthorizedPath: string | null;
  /** Tree position of the nearest unauthorized component's owning segment. */
  unauthorizedTreePosition?: number | null;
  /** Unauthorized component paths per layout level (aligned with layouts array). */
  unauthorizedPaths: (string | null)[];
  /**
   * Not-found, forbidden and unauthorized component paths for every segment
   * from app/ to the route's directory, including segments without a layout,
   * aligned with the matching tree positions. A layout's notFound() is caught
   * by the deepest of these above the layout's own segment.
   */
  segmentNotFoundPaths?: string[];
  segmentNotFoundTreePositions?: number[];
  segmentForbiddenPaths?: string[];
  segmentForbiddenTreePositions?: number[];
  segmentUnauthorizedPaths?: string[];
  segmentUnauthorizedTreePositions?: number[];
  /**
   * Filesystem segments from app/ root to the route's directory.
   * Includes route groups and dynamic segments (as template strings like "[id]").
   * Used at render time to compute the child segments for useSelectedLayoutSegments().
   */
  routeSegments: string[];
  /**
   * Active filesystem segments for the default `children` slot.
   *
   * Synthetic routes materialized only from named parallel-slot pages still
   * use the full `routeSegments` for URL matching, params, and route identity,
   * but their children slot renders the parent's default.tsx. In that case the
   * active children segments remain at the parent route.
   */
  childrenRouteSegments?: string[];
  /** Tree position (directory depth from app/ root) for each template. */
  templateTreePositions?: number[];
  /**
   * Tree position (directory depth from app/ root) for each layout.
   * Used to slice routeSegments and determine which segments are below each layout.
   * For example, root layout = 0, a layout at app/blog/ = 1, app/blog/(group)/ = 2.
   * Unlike the old layoutSegmentDepths, this counts ALL directory levels including
   * route groups and parallel slots.
   */
  layoutTreePositions: number[];
  /** Whether this is a dynamic route */
  isDynamic: boolean;
  /** Parameter names for dynamic segments */
  params: string[];
  /** Dynamic parameter names captured by the route's root layout. */
  rootParamNames?: string[];
  /** Pre-split pattern segments (computed once at scan time, reused per request) */
  patternParts: string[];
};

export type AppRouteSemanticIds = {
  route: string;
  page: string | null;
  routeHandler: string | null;
  rootBoundary: RootBoundaryId | null;
  layouts: readonly string[];
  templates: readonly string[];
  /**
   * Bridge map for the current route metadata shape: keyed by `slot.key`
   * (`name@relative/path` infrastructure id), value is the graph-owned semantic slot id.
   */
  slots: Readonly<Record<string, string>>;
};

type AppRouteGraphParallelSlot = ParallelSlot & {
  id: string;
};

export type AppRouteGraphRoute = Omit<AppRoute, "ids" | "parallelSlots" | "rootParamNames"> & {
  ids: AppRouteSemanticIds;
  parallelSlots: AppRouteGraphParallelSlot[];
  rootParamNames: string[];
};

type Flavor<T, Brand extends string> = T & { readonly __flavor?: Brand };

export type GraphVersion = Flavor<string, "GraphVersion">;
export type RootBoundaryId = Flavor<string, "RootBoundaryId">;

export type RouteManifestRoute = {
  id: string;
  pattern: string;
  patternParts: readonly string[];
  /** Filesystem segments from app/ to the route, route groups included. */
  treeSegments: readonly string[];
  isDynamic: boolean;
  paramNames: readonly string[];
  rootParamNames: readonly string[];
  rootBoundaryId: RootBoundaryId | null;
  pageId: string | null;
  routeHandlerId: string | null;
  layoutIds: readonly string[];
  templateIds: readonly string[];
  slotIds: readonly string[];
  /**
   * The page's directory from app/ in Next.js' source-path form, route groups
   * omitted, set only where the pattern spells it differently (e.g.
   * `/%5Fsites/[subdomain]` for `/_sites/:subdomain`). Reported in the
   * instrumentation-client router transition event's `fromRoutes`.
   */
  sourcePagePath?: string;
};

type RouteManifestPage = {
  id: string;
  routeId: string;
  pattern: string;
};

type RouteManifestRouteHandler = {
  id: string;
  routeId: string;
  pattern: string;
};

export type RouteManifestLayout = {
  id: string;
  treePath: string;
  patternParts: readonly string[];
  paramNames: readonly string[];
  rootBoundaryId: RootBoundaryId | null;
};

type RouteManifestTemplate = {
  id: string;
  treePath: string;
  rootBoundaryId: RootBoundaryId | null;
  ownerLayoutId: string | null;
  reset: {
    kind: "remountSubtree";
    treePath: string;
  };
};

type RouteManifestSlot = {
  id: string;
  key: string;
  name: string;
  ownerTreePath: string;
  ownerLayoutId: string | null;
  rootBoundaryId: RootBoundaryId | null;
  defaultId: string | null;
  hasDefault: boolean;
  hasPage: boolean;
};

type RouteManifestDefault = {
  id: string;
  slotId: string;
  ownerTreePath: string;
  ownerLayoutId: string | null;
  rootBoundaryId: RootBoundaryId | null;
};

type RouteManifestSlotBindingState = "active" | "default" | "unmatched";

export type RouteManifestSlotBinding = {
  id: string;
  routeId: string;
  slotId: string;
  ownerLayoutId: string | null;
  state: RouteManifestSlotBindingState;
  defaultId: string | null;
  routeSegments: readonly string[] | null;
  slotPatternParts?: readonly string[];
  slotParamNames?: readonly string[];
};

export type RouteManifestInterception = {
  id: string;
  /**
   * The intercepting page's directory from app/ in Next.js' source-path form,
   * route groups omitted (e.g. `/gallery/@modal/(.)photos/[id]`). Reported in
   * the instrumentation-client router transition event's `fromRoutes`.
   */
  sourcePagePath?: string;
  sourcePattern: string;
  sourcePatternParts: readonly string[];
  targetPattern: string;
  targetPatternParts: readonly string[];
  slotId: string;
  ownerLayoutId: string | null;
  interceptingRouteId: string | null;
  targetRouteId: string | null;
};

type RouteManifestBoundaryOutcome = "error" | "forbidden" | "notFound" | "unauthorized";

type RouteManifestBoundary = {
  id: string;
  outcome: RouteManifestBoundaryOutcome;
  treePath: string;
  ownerLayoutId: string | null;
  rootBoundaryId: RootBoundaryId | null;
};

export type RouteManifestRootBoundary = {
  id: RootBoundaryId;
  layoutId: string;
  treePath: string;
};

export type StaticSegmentGraph = {
  routes: ReadonlyMap<string, RouteManifestRoute>;
  pages: ReadonlyMap<string, RouteManifestPage>;
  routeHandlers: ReadonlyMap<string, RouteManifestRouteHandler>;
  layouts: ReadonlyMap<string, RouteManifestLayout>;
  templates: ReadonlyMap<string, RouteManifestTemplate>;
  slots: ReadonlyMap<string, RouteManifestSlot>;
  defaults: ReadonlyMap<string, RouteManifestDefault>;
  slotBindings: ReadonlyMap<string, RouteManifestSlotBinding>;
  interceptions: ReadonlyMap<string, RouteManifestInterception>;
  interceptionsBySlotId: ReadonlyMap<string, readonly RouteManifestInterception[]>;
  boundaries: ReadonlyMap<string, RouteManifestBoundary>;
  rootBoundaries: ReadonlyMap<RootBoundaryId, RouteManifestRootBoundary>;
};

export type RouteManifest = {
  graphVersion: GraphVersion;
  segmentGraph: StaticSegmentGraph;
};

function createAppRouteGraphRouteId(pattern: string): string {
  return `route:${pattern}`;
}

function createAppRouteGraphPageId(pattern: string): string {
  return `page:${pattern}`;
}

function createAppRouteGraphRouteHandlerId(pattern: string): string {
  return `route-handler:${pattern}`;
}

// Same strings as the AppElements wire ids: tree paths as segment request
// keys, so graph ids, payload ids and segment-cache keys agree and carry no
// bracket pattern names.
const createAppRouteGraphLayoutId = createAppElementsWireLayoutId;
const createAppRouteGraphTemplateId = createAppElementsWireTemplateId;
const createAppRouteGraphSlotId = createAppElementsWireSlotId;

function createAppRouteGraphDefaultId(slotId: string): string {
  return `default:${slotId}`;
}

// "__vinext_"-prefixed names are reserved; user-defined parallel routes can
// never be named @__vinext_sibling_intercept, making slot-id collisions impossible.
const SIBLING_INTERCEPT_SLOT_NAME = "__vinext_sibling_intercept";
function createAppRouteGraphSiblingInterceptSlotId(sourcePattern: string): string {
  return createAppRouteGraphSlotId(SIBLING_INTERCEPT_SLOT_NAME, sourcePattern);
}

function createAppRouteGraphRootBoundaryId(treePath: string): RootBoundaryId {
  return `root-boundary:${encodeAppElementsWireTreePath(treePath)}`;
}

const compareStableStrings = compareStrings;

function sortedMapValues<T>(map: ReadonlyMap<string, T>): T[] {
  return Array.from(map.entries())
    .sort(([left], [right]) => compareStableStrings(left, right))
    .map(([, value]) => value);
}

function createRouteManifest(routes: readonly AppRouteGraphRoute[]): RouteManifest {
  const segmentGraph = createStaticSegmentGraph(routes);

  return {
    graphVersion: createRouteManifestGraphVersion(segmentGraph),
    segmentGraph,
  };
}

function createStaticSegmentGraph(routes: readonly AppRouteGraphRoute[]): StaticSegmentGraph {
  const routeEntries = new Map<string, RouteManifestRoute>();
  const pages = new Map<string, RouteManifestPage>();
  const routeHandlers = new Map<string, RouteManifestRouteHandler>();
  const layouts = new Map<string, RouteManifestLayout>();
  const templates = new Map<string, RouteManifestTemplate>();
  const slots = new Map<string, RouteManifestSlot>();
  const defaults = new Map<string, RouteManifestDefault>();
  const slotBindings = new Map<string, RouteManifestSlotBinding>();
  const interceptions = new Map<string, RouteManifestInterception>();
  const boundaries = new Map<string, RouteManifestBoundary>();
  const rootBoundaries = new Map<RootBoundaryId, RouteManifestRootBoundary>();
  const routeIdByPattern = createRouteManifestRouteIdByPattern(routes);

  for (const route of routes) {
    routeEntries.set(route.ids.route, {
      id: route.ids.route,
      pattern: route.pattern,
      patternParts: [...route.patternParts],
      treeSegments: [...route.routeSegments],
      isDynamic: route.isDynamic,
      paramNames: [...route.params],
      rootParamNames: [...route.rootParamNames],
      rootBoundaryId: route.ids.rootBoundary,
      pageId: route.ids.page,
      routeHandlerId: route.ids.routeHandler,
      layoutIds: [...route.ids.layouts],
      templateIds: [...route.ids.templates],
      slotIds: route.parallelSlots.map((slot) => slot.id).sort(compareStableStrings),
      ...createRouteSourcePagePath(route),
    });

    if (route.childrenSlot) {
      const ownerLayoutId = findRouteManifestOwnerLayoutIdByTreePath(
        route,
        route.childrenSlot.ownerTreePath,
      );
      routeEntries.get(route.ids.route)!.slotIds = [
        ...routeEntries.get(route.ids.route)!.slotIds,
        route.childrenSlot.id,
      ].sort(compareStableStrings);
      slotBindings.set(`${route.ids.route}::${route.childrenSlot.id}`, {
        id: `${route.ids.route}::${route.childrenSlot.id}`,
        routeId: route.ids.route,
        slotId: route.childrenSlot.id,
        ownerLayoutId,
        state: route.childrenSlot.state,
        defaultId: null,
        routeSegments: null,
      });
    }

    if (route.ids.page) {
      pages.set(route.ids.page, {
        id: route.ids.page,
        routeId: route.ids.route,
        pattern: route.pattern,
      });
    }

    if (route.ids.routeHandler) {
      routeHandlers.set(route.ids.routeHandler, {
        id: route.ids.routeHandler,
        routeId: route.ids.route,
        pattern: route.pattern,
      });
    }

    for (const [index, layoutId] of route.ids.layouts.entries()) {
      const treePosition = route.layoutTreePositions[index];
      assertRouteManifestTreePosition("layout", route, layoutId, treePosition);

      const treePath = createAppRouteGraphTreePath(route.routeSegments, treePosition);
      const existingLayout = layouts.get(layoutId);
      if (existingLayout) {
        assertRouteManifestRootBoundary("layout", route, layoutId, existingLayout.rootBoundaryId);
      }
      const layoutRouteParts = convertTreePathToRouteParts(treePath);
      const layout = {
        id: layoutId,
        treePath,
        patternParts: layoutRouteParts.urlSegments,
        paramNames: layoutRouteParts.params,
        rootBoundaryId: route.ids.rootBoundary,
      };
      layouts.set(layoutId, layout);
      addRouteManifestBoundaryFacts({
        boundaries,
        route,
        layoutId,
        treePath,
        layoutIndex: index,
      });

      if (index === 0 && route.ids.rootBoundary) {
        rootBoundaries.set(route.ids.rootBoundary, {
          id: route.ids.rootBoundary,
          layoutId,
          treePath,
        });
      }
    }

    addRouteManifestSegmentBoundaryFacts({ boundaries, route });

    for (const [index, templateId] of route.ids.templates.entries()) {
      const treePosition = route.templateTreePositions?.[index];
      assertRouteManifestTreePosition("template", route, templateId, treePosition);
      const treePath = createAppRouteGraphTreePath(route.routeSegments, treePosition);

      const existingTemplate = templates.get(templateId);
      if (existingTemplate) {
        assertRouteManifestRootBoundary(
          "template",
          route,
          templateId,
          existingTemplate.rootBoundaryId,
        );
      }
      templates.set(templateId, {
        id: templateId,
        treePath,
        rootBoundaryId: route.ids.rootBoundary,
        ownerLayoutId: findRouteManifestOwnerLayoutId(route, treePosition),
        reset: {
          kind: "remountSubtree",
          treePath,
        },
      });
    }

    for (const slot of route.parallelSlots) {
      const ownerLayoutId = findSlotOwnerLayoutId(route, slot);
      const defaultId = slot.defaultPath ? createAppRouteGraphDefaultId(slot.id) : null;
      if (slot.layoutPath) {
        // Materialize the slot-local layout as its own entry so consumers
        // (e.g. typegen) can distinguish it from the owning layout. Note
        // that this layout may have zero entries in `slots`: the slot
        // itself is registered below against `ownerLayoutId`, which points
        // to the ancestor layout that owns the slot prop.
        const slotLayoutTreePath = createSlotLayoutTreePath(slot);
        const slotLayoutId = createAppRouteGraphLayoutId(slotLayoutTreePath);
        const existingLayout = layouts.get(slotLayoutId);
        if (existingLayout) {
          assertRouteManifestRootBoundary(
            "layout",
            route,
            slotLayoutId,
            existingLayout.rootBoundaryId,
          );
        }
        const slotLayoutRouteParts = convertTreePathToRouteParts(slotLayoutTreePath);
        layouts.set(slotLayoutId, {
          id: slotLayoutId,
          treePath: slotLayoutTreePath,
          patternParts: slotLayoutRouteParts.urlSegments,
          paramNames: slotLayoutRouteParts.params,
          rootBoundaryId: route.ids.rootBoundary,
        });
      }
      slots.set(slot.id, {
        id: slot.id,
        key: slot.key,
        name: slot.name,
        ownerTreePath: slot.ownerTreePath,
        ownerLayoutId,
        rootBoundaryId: ownerLayoutId ? route.ids.rootBoundary : null,
        defaultId,
        hasDefault: slot.defaultPath !== null,
        hasPage: slot.hasPage,
      });
      if (defaultId) {
        defaults.set(defaultId, {
          id: defaultId,
          slotId: slot.id,
          ownerTreePath: slot.ownerTreePath,
          ownerLayoutId,
          rootBoundaryId: ownerLayoutId ? route.ids.rootBoundary : null,
        });
      }
      const binding = createRouteManifestSlotBinding(route, slot, ownerLayoutId, defaultId);
      slotBindings.set(binding.id, binding);
      addRouteManifestInterceptionFacts({
        interceptions,
        ownerLayoutId,
        route,
        routeIdByPattern,
        slot,
      });
    }

    // Emit sibling interception facts (markers without an @slot wrapper).
    // The synthetic slotId is stored on each InterceptingRoute.
    for (const ir of route.siblingIntercepts) {
      if (!ir.slotId) continue;
      const id =
        ir.id ??
        createAppRouteGraphInterceptionId(ir.slotId, ir.sourceMatchPattern, ir.targetPattern);
      interceptions.set(id, {
        id,
        ...createInterceptionSourcePagePath(ir.sourcePageSegments),
        sourcePattern: ir.sourceMatchPattern,
        sourcePatternParts: splitRouteManifestPatternParts(ir.sourceMatchPattern),
        targetPattern: ir.targetPattern,
        targetPatternParts: splitRouteManifestPatternParts(ir.targetPattern),
        slotId: ir.slotId,
        ownerLayoutId: null,
        interceptingRouteId: routeIdByPattern.get(ir.sourceMatchPattern) ?? null,
        targetRouteId: routeIdByPattern.get(ir.targetPattern) ?? null,
      });
    }
  }

  const interceptionsBySlotId = createRouteManifestInterceptionsBySlotId(interceptions);

  return {
    routes: routeEntries,
    pages,
    routeHandlers,
    layouts,
    templates,
    slots,
    defaults,
    slotBindings,
    interceptions,
    interceptionsBySlotId,
    boundaries,
    rootBoundaries,
  };
}

function createRouteManifestRouteIdByPattern(
  routes: readonly AppRouteGraphRoute[],
): ReadonlyMap<string, string> {
  return new Map(routes.map((route) => [route.pattern, route.ids.route]));
}

function findRouteManifestOwnerLayoutId(
  route: AppRouteGraphRoute,
  treePosition: number,
): string | null {
  const layoutIndex = route.layoutTreePositions.indexOf(treePosition);
  return route.ids.layouts[layoutIndex] ?? null;
}

function findRouteManifestOwnerLayoutIdByTreePath(
  route: AppRouteGraphRoute,
  treePath: string,
): string | null {
  const layoutIndex = route.layoutTreePositions.findIndex(
    (treePosition) => createAppRouteGraphTreePath(route.routeSegments, treePosition) === treePath,
  );
  return route.ids.layouts[layoutIndex] ?? null;
}

function findSlotOwnerLayoutId(
  route: AppRouteGraphRoute,
  slot: AppRouteGraphParallelSlot,
): string | null {
  if (slot.layoutIndex < 0) return null;
  return route.ids.layouts[slot.layoutIndex] ?? null;
}

function createSlotLayoutTreePath(slot: AppRouteGraphParallelSlot): string {
  const slotSegment = `@${slot.name}`;
  if (slot.ownerTreePath === "/") return `/${slotSegment}`;
  return `${slot.ownerTreePath}/${slotSegment}`;
}

function createRouteManifestSlotBinding(
  route: AppRouteGraphRoute,
  slot: AppRouteGraphParallelSlot,
  ownerLayoutId: string | null,
  defaultId: string | null,
): RouteManifestSlotBinding {
  const state = getRouteManifestSlotBindingState(slot);
  const binding: RouteManifestSlotBinding = {
    id: `${route.ids.route}::${slot.id}`,
    routeId: route.ids.route,
    slotId: slot.id,
    ownerLayoutId,
    state,
    defaultId: state === "default" ? defaultId : null,
    routeSegments: slot.routeSegments ? [...slot.routeSegments] : null,
  };

  if (slot.slotPatternParts) {
    binding.slotPatternParts = [...slot.slotPatternParts];
  }
  if (slot.slotParamNames) {
    binding.slotParamNames = [...slot.slotParamNames];
  }

  return binding;
}

function addRouteManifestInterceptionFacts(input: {
  interceptions: Map<string, RouteManifestInterception>;
  ownerLayoutId: string | null;
  route: AppRouteGraphRoute;
  routeIdByPattern: ReadonlyMap<string, string>;
  slot: AppRouteGraphParallelSlot;
}): void {
  for (const interception of input.slot.interceptingRoutes) {
    const id = createAppRouteGraphInterceptionId(
      input.slot.id,
      interception.sourceMatchPattern,
      interception.targetPattern,
    );
    input.interceptions.set(id, {
      id,
      ...createInterceptionSourcePagePath(interception.sourcePageSegments),
      sourcePattern: interception.sourceMatchPattern,
      sourcePatternParts: splitRouteManifestPatternParts(interception.sourceMatchPattern),
      targetPattern: interception.targetPattern,
      targetPatternParts: splitRouteManifestPatternParts(interception.targetPattern),
      slotId: input.slot.id,
      ownerLayoutId: input.ownerLayoutId,
      interceptingRouteId: input.routeIdByPattern.get(interception.sourceMatchPattern) ?? null,
      targetRouteId: input.routeIdByPattern.get(interception.targetPattern) ?? null,
    });
  }
}

function toSourcePagePath(segments: readonly string[]): string {
  const visible = segments.filter((segment) => !(segment.startsWith("(") && segment.endsWith(")")));
  return `/${visible.join("/")}`;
}

function createInterceptionSourcePagePath(
  segments: readonly string[] | undefined,
): Pick<RouteManifestInterception, "sourcePagePath"> {
  return segments === undefined ? {} : { sourcePagePath: toSourcePagePath(segments) };
}

function createRouteSourcePagePath(
  route: AppRouteGraphRoute,
): Pick<RouteManifestRoute, "sourcePagePath"> {
  if (!route.pagePath) return {};
  const sourcePagePath = toSourcePagePath(route.routeSegments);
  return sourcePagePath === patternToNextFormat(route.pattern) ? {} : { sourcePagePath };
}

function createRouteManifestInterceptionsBySlotId(
  interceptions: ReadonlyMap<string, RouteManifestInterception>,
): ReadonlyMap<string, readonly RouteManifestInterception[]> {
  const interceptionsBySlotId = new Map<string, RouteManifestInterception[]>();
  for (const interception of interceptions.values()) {
    const existing = interceptionsBySlotId.get(interception.slotId);
    if (existing) {
      existing.push(interception);
    } else {
      interceptionsBySlotId.set(interception.slotId, [interception]);
    }
  }

  for (const slotInterceptions of interceptionsBySlotId.values()) {
    slotInterceptions.sort((left, right) => compareStableStrings(left.id, right.id));
  }

  return new Map(
    Array.from(interceptionsBySlotId.entries()).sort(([left], [right]) =>
      compareStableStrings(left, right),
    ),
  );
}

function splitRouteManifestPatternParts(pattern: string): string[] {
  return pattern.split("/").filter((part) => part.length > 0);
}

function getRouteManifestSlotBindingState(
  slot: AppRouteGraphParallelSlot,
): RouteManifestSlotBindingState {
  if (slot.pagePath) return "active";
  if (slot.defaultPath) return "default";
  return "unmatched";
}

function addRouteManifestBoundaryFacts(input: {
  boundaries: Map<string, RouteManifestBoundary>;
  route: AppRouteGraphRoute;
  layoutId: string;
  treePath: string;
  layoutIndex: number;
}): void {
  addRouteManifestBoundaryFact(input, "error", input.route.layoutErrorPaths[input.layoutIndex]);
  addRouteManifestBoundaryFact(input, "notFound", input.route.notFoundPaths[input.layoutIndex]);
  addRouteManifestBoundaryFact(input, "forbidden", input.route.forbiddenPaths[input.layoutIndex]);
  addRouteManifestBoundaryFact(
    input,
    "unauthorized",
    input.route.unauthorizedPaths[input.layoutIndex],
  );
}

function addRouteManifestSegmentBoundaryFacts(input: {
  boundaries: Map<string, RouteManifestBoundary>;
  route: AppRouteGraphRoute;
}): void {
  const { route } = input;
  const segmentBoundaries: [
    RouteManifestBoundaryOutcome,
    readonly string[] | undefined,
    readonly number[] | undefined,
  ][] = [
    ["error", route.errorPaths, route.errorTreePositions],
    ["notFound", route.segmentNotFoundPaths, route.segmentNotFoundTreePositions],
    ["forbidden", route.segmentForbiddenPaths, route.segmentForbiddenTreePositions],
    ["unauthorized", route.segmentUnauthorizedPaths, route.segmentUnauthorizedTreePositions],
  ];
  for (const [outcome, boundaryPaths, treePositions] of segmentBoundaries) {
    for (const [index, boundaryPath] of (boundaryPaths ?? []).entries()) {
      const treePosition = treePositions?.[index];
      assertRouteManifestBoundaryTreePosition(route, boundaryPath, treePosition);
      // Boundaries beside a layout are recorded with their layout.
      const ownerLayoutId = findRouteManifestOwnerLayoutId(route, treePosition);
      if (ownerLayoutId !== null) continue;

      const treePath = createAppRouteGraphTreePath(route.routeSegments, treePosition);
      addRouteManifestBoundaryFact(
        { boundaries: input.boundaries, route, layoutId: ownerLayoutId, treePath },
        outcome,
        boundaryPath,
      );
    }
  }
}

function addRouteManifestBoundaryFact(
  input: {
    boundaries: Map<string, RouteManifestBoundary>;
    route: AppRouteGraphRoute;
    layoutId: string | null;
    treePath: string;
  },
  outcome: RouteManifestBoundaryOutcome,
  boundaryPath: string | null | undefined,
): void {
  if (!boundaryPath) return;

  const id = `boundary:${outcome}:${input.treePath}`;
  input.boundaries.set(id, {
    id,
    outcome,
    treePath: input.treePath,
    ownerLayoutId: input.layoutId,
    rootBoundaryId: input.route.ids.rootBoundary,
  });
}

function assertRouteManifestTreePosition(
  kind: "layout" | "template",
  route: AppRouteGraphRoute,
  id: string,
  treePosition: number | undefined,
): asserts treePosition is number {
  if (treePosition !== undefined) return;

  throw new Error(
    `[vinext] App route graph invariant violated: missing ${kind} tree position for ${id} on ${route.pattern}`,
  );
}

function assertRouteManifestBoundaryTreePosition(
  route: AppRouteGraphRoute,
  boundaryPath: string,
  treePosition: number | undefined,
): asserts treePosition is number {
  if (treePosition !== undefined) return;

  throw new Error(
    `[vinext] App route graph invariant violated: missing boundary tree position for ${boundaryPath} on ${route.pattern}`,
  );
}

function assertRouteManifestRootBoundary(
  kind: "layout" | "template",
  route: AppRouteGraphRoute,
  id: string,
  existingRootBoundaryId: RootBoundaryId | null,
): void {
  if (existingRootBoundaryId === route.ids.rootBoundary) return;

  throw new Error(
    `[vinext] App route graph invariant violated: ${kind} ${id} is shared across root boundaries (${existingRootBoundaryId ?? "none"} and ${route.ids.rootBoundary ?? "none"}) on ${route.pattern}`,
  );
}

function createRouteManifestGraphVersion(segmentGraph: StaticSegmentGraph): GraphVersion {
  // The manifest hash is canonical only if top-level map keys are sorted and
  // inner route arrays keep their own semantic order: layoutIds/templateIds in
  // tree-position order, and slotIds in compareStableStrings order.
  const stableShape = {
    routes: sortedMapValues(segmentGraph.routes),
    pages: sortedMapValues(segmentGraph.pages),
    routeHandlers: sortedMapValues(segmentGraph.routeHandlers),
    layouts: sortedMapValues(segmentGraph.layouts),
    templates: sortedMapValues(segmentGraph.templates),
    slots: sortedMapValues(segmentGraph.slots),
    defaults: sortedMapValues(segmentGraph.defaults),
    slotBindings: sortedMapValues(segmentGraph.slotBindings),
    interceptions: sortedMapValues(segmentGraph.interceptions),
    interceptionsBySlotId: sortedMapValues(segmentGraph.interceptionsBySlotId),
    boundaries: sortedMapValues(segmentGraph.boundaries),
    rootBoundaries: sortedMapValues(segmentGraph.rootBoundaries),
  };
  return `graph:${createHash("sha256").update(JSON.stringify(stableShape)).digest("hex")}`;
}

/**
 * Build the App Router route graph by scanning `appDir`.
 */
let strictRouteMatchingEnabled = true;

/**
 * Whether the route graph prunes matchers as Next.js's strict route matching
 * does. Set from the resolved next.config before routes are scanned;
 * `deprecated.looseRouteMatching: true` turns it off. The caller invalidates
 * the cached graph when it changes.
 */
export function setStrictRouteMatching(enabled: boolean): void {
  strictRouteMatchingEnabled = enabled;
}

export async function buildAppRouteGraph(
  appDir: string,
  matcher: ValidFileMatcher,
): Promise<{ routes: AppRouteGraphRoute[]; routeManifest: RouteManifest }> {
  // Find all page.tsx and route.ts files, excluding @slot directories
  // (slot pages are not standalone routes — they're rendered as props of their parent layout)
  // and _private folders (Next.js convention for colocated non-route files).
  //
  // The `@children` directory is special: Next.js treats `@children` as
  // transparent — `app/@children/page.tsx` provides the layout's children
  // prop for `/` and registers a real page route at `/`. This mirrors the
  // Next.js types plugin (which skips `@children` when enumerating slots)
  // and `normalizeAppPath` (which strips any `@` segment including
  // `@children` from the URL). See:
  //   - packages/next/src/build/webpack/plugins/next-types-plugin/index.ts
  //   - packages/next/src/shared/lib/router/utils/app-paths.ts
  //   - packages/next/src/build/normalize-catchall-routes.ts
  //
  // Interception marker directories (e.g. `(.)photo`, `(..)showcase`,
  // `(..)(..)hoge`, `(...)photos`) are also excluded from the global page
  // scan because the marker is not a real URL segment — Next.js treats these
  // as a separate route family resolved via interception rewrites. Without
  // this exclusion the scanner would register patterns like
  // `/templates/(..)showcase` as standalone routes, breaking the build (and
  // any URL containing the marker).
  //
  // See https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/router/utils/interception-routes.ts
  const routes: AppRouteGraphRoute[] = [];

  // Per-scan matcher clone used as the cache key for `findFileProbeCache` (and,
  // transitively, the slot-subpage cache). Cloning gives every scan a fresh
  // key, so the convention-file probe memo is scoped to exactly this
  // `buildAppRouteGraph` call: it captures the heavy cross-route re-probing of
  // shared ancestor directories, then becomes unreachable when the scan returns.
  // The clone carries the same extensions/regexes/methods, so probe and scan
  // results are identical to using `matcher` directly.
  const scanMatcher: ValidFileMatcher = { ...matcher };
  findFileProbeCache.set(scanMatcher, new Map());
  // Every folder of the scan is read once, into a listing that answers each
  // later lookup (convention files, slots, intercepts, the strict route
  // matching walk): the scan's filesystem calls are bounded by the number of
  // folders, not by routes × conventions × extensions.
  const scanFs = createScanFs(appDir);
  scanFsByMatcher.set(scanMatcher, scanFs);

  const excludeDir = (name: string) =>
    (name.startsWith("@") && name !== "@children") ||
    name.startsWith("_") ||
    isInterceptionMarkerDir(name);

  // Page, route handler and layout files come from one walk of the app
  // directory, over the scan's own listings.
  const conventionFiles = listStemsWithExtensions(
    scanFs.readDir,
    ["page", "route", "layout"],
    appDir,
    scanMatcher.extensions,
    excludeDir,
    // Layouts resolve through `findFile` everywhere else (see
    // `discoverLayouts`), so declaration files stay layout candidates here too.
    { keepDeclarationFiles: ["layout"] },
  );

  for (const file of conventionFiles.get("page")!) {
    const route = fileToAppRoute(file, appDir, "page", scanMatcher);
    if (route) routes.push(route);
  }

  // Route handler files (API routes)
  for (const file of conventionFiles.get("route")!) {
    const route = fileToAppRoute(file, appDir, "route", scanMatcher);
    if (route) routes.push(route);
  }

  // Layouts with parallel slot pages are valid route entries even when the
  // segment has no children page. Next.js uses this for modal/feed patterns
  // like app/user/[id]/layout + @feed/page + @modal/default.
  const routePatterns = new Set(routes.map((route) => route.pattern));
  // Ghost parents are layout-only routes whose URL pattern collides with an
  // existing route (e.g. sibling route groups like (group-a)/layout.tsx and
  // (group-b)/page.tsx both anchored at "/"). Their slot directories still
  // contribute synthetic sub-routes (e.g. @parallel/[...catcher]/page.tsx →
  // /:catcher+), but the ghost itself is not added to the routes table.
  const ghostParentRoutes: AppRouteGraphRoute[] = [];
  for (const file of conventionFiles.get("layout")!) {
    const dir = path.dirname(file);
    const routeDir = dir === "." ? appDir : path.join(appDir, dir);
    if (!hasParallelSlotDirectory(routeDir, scanMatcher)) continue;
    if (discoverParallelSlots(routeDir, appDir, scanMatcher, true).length === 0) continue;

    const route = directoryToAppRoute(dir, appDir, scanMatcher, null, null, true);
    if (!route) continue;
    const optionalCatchAllOwnsPattern = routes.some(
      (candidate) =>
        candidate.patternParts.length === route.patternParts.length + 1 &&
        candidate.patternParts.at(-1)?.endsWith("*") &&
        patternsStructurallyEquivalent(candidate.patternParts.slice(0, -1), route.patternParts),
    );
    if (optionalCatchAllOwnsPattern) {
      ghostParentRoutes.push(route);
      continue;
    }
    if (routePatterns.has(route.pattern)) {
      ghostParentRoutes.push(route);
      continue;
    }

    routes.push(route);
    routePatterns.add(route.pattern);
  }

  // Discover sub-routes created by nested pages within parallel slots.
  // In Next.js, pages nested inside @slot directories create additional URL routes.
  // For example, @audience/demographics/page.tsx at app/parallel-routes/ creates
  // a route at /parallel-routes/demographics.
  const slotSubRoutes = discoverSlotSubRoutes(routes, scanMatcher, ghostParentRoutes);
  routes.push(...slotSubRoutes);

  // Strict route matching (Next.js's default, vercel/next.js#97397) omits a
  // page matcher that can only render a permanent not-found tree because a
  // sibling parallel slot has neither a matching page nor a default. Drop the
  // page routes Next.js prunes so such a URL falls through as it does there.
  // That includes a route a slot page minted with no `children` page or
  // default (pagePath null, as `/split-matcher/@slot/[...parts]/page` makes
  // `/split-matcher/[...parts]`): in Next.js it is a page matcher like any
  // other. Route handlers are not page matchers and are kept; a layout-only
  // URL with no page anywhere never appears among the pruned pathnames.
  if (strictRouteMatchingEnabled) {
    const pruned = findPrunedRoutePathnames(appDir, scanMatcher, scanFs.readDir);
    if (pruned.size > 0) {
      for (let index = routes.length - 1; index >= 0; index--) {
        const route = routes[index]!;
        if (route.routePath === null && pruned.has(patternToNextFormat(route.pattern))) {
          routes.splice(index, 1);
        }
      }
    }
  }

  dropUnrenderedParallelSlots(routes, scanMatcher);

  // Discover sibling-style interception markers (markers not inside an @slot directory).
  discoverSiblingInterceptingRoutes(routes, appDir, scanMatcher);

  validatePageRouteConflicts(routes, appDir);
  validateDuplicatePages(routes, appDir);
  validateRoutePatterns(routes.map((route) => route.pattern));
  const interceptTargetPatterns = [
    ...new Set(
      routes.flatMap((route) => [
        ...route.parallelSlots.flatMap((slot) =>
          slot.interceptingRoutes.map((intercept) => intercept.targetPattern),
        ),
        ...route.siblingIntercepts.map((intercept) => intercept.targetPattern),
      ]),
    ),
  ];
  validateRoutePatterns(interceptTargetPatterns);

  // Sort: static routes first, then dynamic, then catch-all
  sortRoutes(routes);

  return { routes, routeManifest: createRouteManifest(routes) };
}

/**
 * Drop the parallel slots no layout renders. A slot is a prop of the layout in
 * its own folder; a folder without one renders only its `children`, so its
 * other slots shape which URLs exist (their sub-pages are routes, discovered
 * above) but never render. Next.js:
 * packages/next/src/server/app-render/create-component-tree.tsx ("When the
 * segment does not have a layout or page"). Without this, the slot fell to the
 * nearest layout above, beside any slot of the same name that layout owns.
 * Ref: test/e2e/app-dir/parallel-routes-and-interception ("should load CSS for
 * a default page that exports another page"). Layout-less apps keep their slots.
 */
function dropUnrenderedParallelSlots(
  routes: AppRouteGraphRoute[],
  matcher: ValidFileMatcher,
): void {
  for (const route of routes) {
    if (route.layouts.length === 0) continue;
    route.parallelSlots = route.parallelSlots.filter(
      (slot) =>
        slot.name === "children" ||
        findFile(path.dirname(slot.ownerDir), "layout", matcher) !== null,
    );
  }
}

function hasParallelSlotDirectory(dir: string, matcher: ValidFileMatcher): boolean {
  try {
    return readDirEntries(dir, matcher).some(
      (entry) =>
        entry.isDirectory() &&
        entry.name.startsWith("@") &&
        // `@children` is not a parallel slot — see discoverParallelSlots.
        entry.name !== "@children",
    );
  } catch {
    return false;
  }
}

function validatePageRouteConflicts(routes: readonly AppRoute[], appDir: string): void {
  const byPattern = new Map<string, { pagePath: string | null; routePath: string | null }>();

  // validateRoutePatterns() would also reject page/route pairs because they
  // share a URL pattern. Keep this pass first so the error names both files.
  for (const route of routes) {
    const entry = byPattern.get(route.pattern);
    if (!entry) {
      byPattern.set(route.pattern, {
        pagePath: route.pagePath,
        routePath: route.routePath,
      });
      continue;
    }

    if (!entry.pagePath && route.pagePath) {
      entry.pagePath = route.pagePath;
    }
    if (!entry.routePath && route.routePath) {
      entry.routePath = route.routePath;
    }
  }

  for (const [pattern, entry] of byPattern) {
    if (!entry.pagePath || !entry.routePath) continue;

    throw new Error(
      `Conflicting route and page at ${pattern}: route at ${formatAppFilePath(
        entry.routePath,
        appDir,
      )} and page at ${formatAppFilePath(entry.pagePath, appDir)}`,
    );
  }
}

/**
 * Two page files that resolve to the same URL, such as `(group-a)/page.tsx`
 * and `(group-b)/page.tsx`. validateRoutePatterns() would also reject them,
 * so run this first to name both files the way Next.js does.
 *
 * Ported from Turbopack's `check_duplicate` and `DuplicateParallelRouteIssue`
 * (crates/next-core/src/app_structure.rs), which skips catch-all pages. Those
 * keep the generic duplicate-pattern error.
 */
function validateDuplicatePages(routes: readonly AppRoute[], appDir: string): void {
  const pagesByAppPath = new Map<string, Map<string, string[]>>();
  for (const route of routes) {
    // Match `page.<ext>` rather than the parsed name, so compound
    // pageExtensions such as `page.tsx` (`page.page.tsx`) count too.
    if (!route.pagePath || !path.basename(route.pagePath).startsWith("page.")) continue;
    const segments = path.relative(appDir, path.dirname(route.pagePath)).split("/").filter(Boolean);
    // Like Turbopack's page_path_except_parallel, read the segment types from
    // the folder names (a static `%3Afoo%2B` folder isn't a catch-all): skip
    // catch-alls and pages under a parallel directory, including `@children`.
    // webpack also ignores duplicate app paths containing `@`.
    if (segments.some((segment) => segment.startsWith("@") || CATCH_ALL_SEGMENT_RE.test(segment))) {
      continue;
    }
    // Key by Turbopack's AppPath, not the decoded URL pattern: route groups
    // drop out and `%5F` reads as `_`, but a static `%3Aid` folder stays
    // distinct from a dynamic `[id]` one.
    const appPath = segments
      .filter((segment) => !isRouteGroupName(segment))
      .map((segment) => segment.replaceAll("%5F", "_"))
      .join("/");
    let pages = pagesByAppPath.get(appPath);
    if (!pages) pagesByAppPath.set(appPath, (pages = new Map()));
    // Keyed by the normalized folder path, so overlapping pageExtensions
    // (`page.tsx` and `page.page.tsx`) or `%5F`/`_` spellings that Turbopack
    // reads as the same AppPage count as one page.
    pages.set(segments.map((segment) => segment.replaceAll("%5F", "_")).join("/"), segments);
  }

  // Turbopack walks each folder's subfolders in code point order and names
  // the first page it reached and the next one at the same path.
  let conflict: string[][] | null = null;
  for (const pages of pagesByAppPath.values()) {
    // Turbopack compares pages reached through sibling subfolders, never a
    // folder's own page, so drop a page with another one below it (reached
    // through route groups only), as in `page.tsx` and `(group)/page.tsx`.
    const candidates = [...pages.values()];
    const siblings = candidates.filter(
      (page) =>
        !candidates.some(
          (other) =>
            other.length > page.length && page.every((segment, index) => other[index] === segment),
        ),
    );
    if (siblings.length < 2) continue;
    const [first, second] = siblings.sort(compareSegmentPaths);
    if (!conflict || compareSegmentPaths(first, conflict[0]) < 0) conflict = [first, second];
  }
  if (conflict) {
    throw new Error(
      `You cannot have two parallel pages that resolve to the same path. Please check ${formatAppPage(conflict[0])} and ${formatAppPage(conflict[1])}.`,
    );
  }
}

const CATCH_ALL_SEGMENT_RE = /^\[\[?\.\.\..+\]\]?$/;

function compareSegmentPaths(left: readonly string[], right: readonly string[]): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const order = compareFolderNames(left[index], right[index]);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

/**
 * Name a page the way Turbopack names its AppPage: `/<dir>/page`, with an
 * escaped underscore (`%5F`) shown as `_` (normalize_underscore).
 */
function formatAppPage(segments: readonly string[]): string {
  return ["", ...segments.map((segment) => segment.replaceAll("%5F", "_")), "page"].join("/");
}

function formatAppFilePath(filePath: string, appDir: string): string {
  const relativePath = path.relative(appDir, filePath);
  const parsedPath = path.parse(relativePath);
  const withoutExtension = path.join(parsedPath.dir, parsedPath.name);
  return withoutExtension.startsWith("/") ? withoutExtension : `/${withoutExtension}`;
}

/**
 * Discover sub-routes created by nested pages within parallel slots.
 *
 * In Next.js, pages nested inside @slot directories create additional URL routes.
 * For example, given:
 *   app/parallel-routes/@audience/demographics/page.tsx
 * This creates a route at /parallel-routes/demographics where:
 * - children slot → parent's default.tsx
 * - @audience slot → @audience/demographics/page.tsx (matched)
 * - other slots → their default.tsx (fallback)
 */
function discoverSlotSubRoutes(
  routes: AppRouteGraphRoute[],
  matcher: ValidFileMatcher,
  ghostParents: readonly AppRouteGraphRoute[] = [],
): AppRouteGraphRoute[] {
  const syntheticRoutes: AppRouteGraphRoute[] = [];
  const pageDirs = new Map<string, string>();
  const pageDirOf = (pagePath: string): string => {
    let dir = pageDirs.get(pagePath);
    if (dir === undefined) {
      dir = path.dirname(pagePath);
      pageDirs.set(pagePath, dir);
    }
    return dir;
  };

  // O(1) lookup for existing routes by pattern — avoids O(n) routes.find() per sub-path per parent.
  // Updated as new synthetic routes are pushed so that later parents can see earlier synthetic entries.
  const routesByPattern = new Map<string, AppRoute>(routes.map((r) => [r.pattern, r]));
  // The folder of the slot owner each synthetic route came from, which decides
  // between competing route groups the way a page's own folder does.
  const syntheticRouteGroupDirs = new Map<AppRoute, string>();

  const applySlotSubPages = (route: AppRoute, slotPages: Map<string, SlotSubPage>): void => {
    route.parallelSlots = route.parallelSlots.map((slot) => {
      const slotPage = slotPages.get(slot.key);
      if (slotPage !== undefined) {
        const subPage = slotPage.pagePath;
        return withSlotLoadingEntries(
          {
            ...slot,
            pagePath: subPage,
            ...resolveSlotConfigLayouts(slot.ownerDir, subPage, matcher),
            routeSegments: toSlotRouteSegments(slotPage.rawSegments),
          },
          subPage,
          matcher,
        );
      }
      return slot;
    });
  };

  // Iterate real routes first so that later ghost-parent passes can detect
  // synthetic conflicts against routes the real pass minted.
  const allParents: AppRouteGraphRoute[] = [...routes, ...ghostParents];
  for (const parentRoute of allParents) {
    if (parentRoute.parallelSlots.length === 0) continue;

    // Only page-bearing routes or layout-only UI routes (not route handlers)
    // can own nested parallel-slot sub-routes.
    const isLayoutOnlyUiRoute =
      !parentRoute.pagePath && !parentRoute.routePath && parentRoute.layouts.length > 0;
    if (!parentRoute.pagePath && !isLayoutOnlyUiRoute) continue;

    // For page-bearing routes, the route directory is the page's directory.
    // For layout-only routes (no page.tsx), proxy the route directory through
    // the innermost layout — it lives at the same filesystem level as the route.
    const parentPageDir = parentRoute.pagePath
      ? path.dirname(parentRoute.pagePath)
      : path.dirname(parentRoute.layouts[parentRoute.layouts.length - 1]);

    // Collect sub-paths from all slots.
    // Map: normalized visible sub-path -> slot pages, raw filesystem segments (for routeSegments),
    // and the pre-computed convertedSubRoute (to avoid a redundant re-conversion in the merge loop).
    const subPathMap = new Map<
      string,
      {
        // Raw filesystem segments (with route groups, @slots, etc.) of the first slot page
        // at this URL, for the synthetic route's routeSegments.
        rawSegments: string[];
        // Pre-computed URL parts, params, isDynamic from convertSegmentsToRouteParts.
        converted: { urlSegments: string[]; params: string[]; isDynamic: boolean };
        slotPages: Map<string, SlotSubPage>;
      }
    >();

    for (const slot of parentRoute.parallelSlots) {
      // Only scan sub-pages from slots owned by this route directory.
      // Inherited slots with the same name live in different owner dirs.
      if (path.dirname(slot.ownerDir) !== parentPageDir) {
        continue;
      }
      const slotDir = slot.ownerDir;
      if (!scanFsFor(matcher).exists(slotDir)) continue;

      const subPages = findSlotSubPages(slotDir, matcher);
      for (const { relativePath, pagePath } of subPages) {
        const subSegments = relativePath.split(path.sep);
        const convertedSubRoute = convertSegmentsToRouteParts(subSegments);
        if (!convertedSubRoute) continue;

        const { urlSegments } = convertedSubRoute;
        const normalizedSubPath = urlSegments.join("/");
        let subPathEntry = subPathMap.get(normalizedSubPath);

        if (!subPathEntry) {
          subPathEntry = {
            rawSegments: subSegments,
            converted: convertedSubRoute,
            slotPages: new Map(),
          };
          subPathMap.set(normalizedSubPath, subPathEntry);
        }

        // Several pages of one slot can resolve to the same URL, e.g.
        // @foo/nested/page.tsx and @foo/nested/@a/page.tsx, which fills the
        // nested @a slot of @foo/nested/layout.tsx, or @team/(a)/members and
        // @team/(b)/members. Next.js only rejects duplicate children pages,
        // never duplicate slot pages (webpack's next-app-loader
        // resolveParallelSegments, Turbopack's page_path_except_parallel).
        // findSlotSubPages lists the slot's own pages first, so they win over
        // pages that fill a nested slot, then route groups by name.
        if (subPathEntry.slotPages.has(slot.key)) continue;

        // Each slot keeps its own raw segments, so that useSelectedLayoutSegments()
        // and its layouts' tree positions follow its own folders.
        subPathEntry.slotPages.set(slot.key, { pagePath, rawSegments: subSegments });
      }
    }

    // A layout-only route whose own slot page matches its URL is a slot route
    // of the family too: its `children` is unmatched there, or shows the
    // folder's default, as on a slot sub-route, while its ordinary pages hold
    // the same children slot.
    // A layout folder with a `default` but no page has that default as its
    // route's page (fileToAppRoute): it fills `children` only where nothing
    // else does, so that route's children slot is in its default state, as a
    // slot sub-route's is. Strict route matching (Next.js 16.4.6) requires that
    // default at a slot-only URL whose layout declares `children`
    // (server/lib/router-utils/normalize-catchall-routes.ts:156-215).
    const childrenDefaultIsPage =
      parentRoute.pagePath !== null &&
      parentRoute.pagePath === findFile(parentPageDir, "default", matcher);
    const ownsSlotRootPage =
      (!parentRoute.pagePath || childrenDefaultIsPage) &&
      !ghostParents.includes(parentRoute) &&
      parentRoute.parallelSlots.some(
        (slot) => path.dirname(slot.ownerDir) === parentPageDir && slot.pagePath,
      );
    if (subPathMap.size === 0 && !ownsSlotRootPage) continue;

    const childrenOwnerTreePath = parentRoute.parallelSlots.find(
      (slot) => path.dirname(slot.ownerDir) === parentPageDir,
    )?.ownerTreePath;
    if (!childrenOwnerTreePath) {
      throw new Error(
        `[vinext] App route graph invariant violated: missing children slot owner for ${parentRoute.pattern}`,
      );
    }

    // Find the default.tsx for the children slot at the parent directory.
    // When the parent route has a children page, a default.tsx is required so
    // the synthetic sub-route has a fallback for the children slot. Layout-only
    // parent routes (no page.tsx) do not need a default — the children slot was
    // never occupied at the parent level, so the sub-route simply renders null.
    const childrenDefault = findFile(parentPageDir, "default", matcher);
    if (parentRoute.pagePath && !childrenDefault) continue;
    const childrenSlotId = createAppRouteGraphSlotId("children", childrenOwnerTreePath);
    if (parentRoute.pagePath && !childrenDefaultIsPage) {
      parentRoute.childrenSlot = {
        id: childrenSlotId,
        ownerTreePath: childrenOwnerTreePath,
        state: "active",
      };
    }
    const parentPageDirPrefix = `${parentPageDir}/`;
    for (const route of routes) {
      if (!route.pagePath || route === parentRoute) continue;
      // This runs for every route under every slot-owning parent, so it
      // compares the folder strings instead of calling `path.relative` for
      // each pair. Both folders are `path.dirname` of paths the scan joined
      // onto the same appDir, so a prefix test is exact: the page's folder is
      // the parent's own or lies below it.
      const pageDir = pageDirOf(route.pagePath);
      // A layout-only parent (e.g. the ghost of a layout whose page is a
      // separate route) still owns the page in its own directory.
      if (
        pageDir === parentPageDir
          ? parentRoute.pagePath !== null
          : !pageDir.startsWith(parentPageDirPrefix)
      ) {
        continue;
      }
      const existingOwnerDepth = route.childrenSlot?.ownerTreePath
        .split("/")
        .filter(Boolean).length;
      const candidateOwnerDepth = childrenOwnerTreePath.split("/").filter(Boolean).length;
      if (existingOwnerDepth !== undefined && existingOwnerDepth >= candidateOwnerDepth) {
        continue;
      }
      route.childrenSlot = {
        id: childrenSlotId,
        ownerTreePath: childrenOwnerTreePath,
        state: "active",
      };
    }

    // When a slot sub-route has no children page of its own (no page.tsx for
    // the sub-path and no default.tsx for the children slot), Next.js falls
    // the children prop through to a sibling catch-all page at the parent
    // level. e.g. `@slot/baz/page.tsx` exists but `baz/page.tsx` does not, so
    // `/baz` is served by `[...catchAll]/page.tsx` for children and by
    // `@slot/baz/page.tsx` for the slot. Without this, the synthetic sub-route
    // shadows the catch-all with an empty children prop and the request hangs.
    // See test/e2e/app-dir/parallel-routes-catchall ("explicit slot but no page").
    //
    // Known limitation: the synthetic route's URL pattern is static (e.g.
    // `/baz`), so the catch-all children page receives empty params — Next.js
    // would pass `params.catchAll = ["baz"]`. The route still renders correctly;
    // only a catch-all children page that *reads* its catch-all param diverges.
    // Populating that param needs the slot-override style request-time pattern
    // matching threaded to the children prop; tracked as a follow-up.
    const childrenCatchAll = childrenDefault ? null : findCatchAllPage(parentPageDir, matcher);
    const childrenFallback = childrenDefault ?? childrenCatchAll;
    const childrenDeclared =
      childrenFallback === null && hasDeclaredChildrenSlot(parentPageDir, matcher);
    if (ownsSlotRootPage) {
      parentRoute.childrenSlot = {
        id: childrenSlotId,
        ownerTreePath: childrenOwnerTreePath,
        state: childrenDefault ? "default" : "unmatched",
        synthetic: true,
        ...(hasDeclaredChildrenSlot(parentPageDir, matcher) ? { declared: true as const } : {}),
      };
    }

    for (const { rawSegments, converted: convertedSubRoute, slotPages } of subPathMap.values()) {
      const {
        urlSegments: urlParts,
        params: subParams,
        isDynamic: subIsDynamic,
      } = convertedSubRoute;

      const subUrlPath = urlParts.join("/");
      const pattern = joinRoutePattern(parentRoute.pattern, subUrlPath);

      const existingRoute = routesByPattern.get(pattern);
      // A route group's slot page can take the URL from a page, or another
      // group's slot page, in a sibling folder that sorts after the group.
      const existingDir = existingRoute
        ? (syntheticRouteGroupDirs.get(existingRoute) ??
          (existingRoute.pagePath ? path.dirname(existingRoute.pagePath) : null))
        : null;
      const replacedRoute =
        existingRoute && existingDir !== null && slotGroupPrecedesDir(parentPageDir, existingDir)
          ? existingRoute
          : null;
      if (existingRoute && !replacedRoute) {
        if (existingRoute.routePath && !existingRoute.pagePath) {
          throw new Error(
            `You cannot have two routes that resolve to the same path ("${pattern}").`,
          );
        }
        // When urlParts is empty, all sub-segments are URL-invisible (e.g. route
        // groups like "(group)"). The slot page is at the same URL level as the
        // parent route, so discoverParallelSlots already assigned it with the
        // correct empty routeSegments. Calling applySlotSubPages here would
        // overwrite routeSegments with the raw filesystem segments (e.g.
        // ["(group)"]), making useSelectedLayoutSegment return the route-group
        // name rather than null.
        if (urlParts.length > 0) {
          applySlotSubPages(existingRoute, slotPages);
        }
        continue;
      }

      // Skip synthetic routes that would structurally conflict with an existing
      // route (same shape, different param names). The slot content is handled
      // by findMirroredSlotPage for the existing route instead.
      // Scan routesByPattern (not just the original routes array) so synthetic
      // routes created earlier in this loop are also visible.
      const syntheticParts = [...parentRoute.patternParts, ...urlParts];
      const hasStructuralConflict = Array.from(routesByPattern.values()).some(
        (r) =>
          r !== replacedRoute && patternsStructurallyEquivalent(r.patternParts, syntheticParts),
      );
      if (hasStructuralConflict) continue;

      // A slot's `@children` folder is a level of that slot, not of the route's
      // children branch (Next.js app_structure.rs inserts it under the slot).
      const routeSegments = [
        ...parentRoute.routeSegments,
        ...rawSegments.filter((segment) => segment !== "@children"),
      ];

      // Build parallel slots for this sub-route: matching slots get the sub-page,
      // a sibling slot of the same owner gets a catch-all page covering the URL
      // (e.g. @catchall/[...slug] for @specific/foo's /foo), and the other slots
      // get null pagePath (rendering falls back to defaultPath).
      const subSlots: AppRouteGraphParallelSlot[] = parentRoute.parallelSlots.map((slot) => {
        const exactPage = slotPages.get(slot.key);
        // Next.js gives every slot's catch-all to the URLs it covers, whichever
        // layout owns the slot, so a slot inherited from an ancestor layout is
        // matched against the URL below that layout.
        const ownerUrl = exactPage ? null : resolveSlotOwnerUrl(slot, parentRoute, parentPageDir);
        const found = ownerUrl
          ? findSlotCatchAllPage(slot.ownerDir, [...ownerUrl.urlBelow, ...urlParts], matcher)
          : null;
        const mirror = found && ownerUrl ? { ...found, ownerUrl } : null;
        const slotPage =
          exactPage ??
          (mirror ? { pagePath: mirror.pagePath, rawSegments: mirror.segments } : null);
        const subPage = slotPage?.pagePath;
        return withSlotLoadingEntries(
          {
            ...slot,
            pagePath: subPage || null,
            ...resolveSlotConfigLayouts(slot.ownerDir, subPage ?? null, matcher),
            routeSegments: slotPage ? toSlotRouteSegments(slotPage.rawSegments) : null,
            ...(mirror
              ? {
                  slotPatternParts: [...mirror.ownerUrl.patternParts, ...mirror.slotUrlSegments],
                  slotParamNames: [...mirror.ownerUrl.params, ...mirror.slotParamNames],
                }
              : {}),
          },
          subPage ?? null,
          matcher,
        );
      });

      const newRoute: AppRouteGraphRoute = {
        ids: createAppRouteSemanticIds({
          pattern,
          pagePath: childrenFallback,
          routePath: null,
          routeSegments,
          layoutTreePositions: parentRoute.layoutTreePositions,
          templateTreePositions: parentRoute.templateTreePositions,
          slots: subSlots,
        }),
        pattern,
        // children slot uses the parent's default.tsx, or — when none exists —
        // a sibling catch-all page so the slot sub-route still renders children.
        pagePath: childrenFallback,
        routePath: null,
        layouts: parentRoute.layouts,
        templates: parentRoute.templates,
        parallelSlots: subSlots,
        childrenSlot: {
          id: childrenSlotId,
          ownerTreePath: childrenOwnerTreePath,
          state: childrenDefault ? "default" : childrenCatchAll ? "active" : "unmatched",
          synthetic: true,
          ...(childrenDeclared ? { declared: true as const } : {}),
        },
        // The parent loading convention becomes an ancestor boundary for the
        // synthetic sub-route; it is no longer the synthetic route's leaf.
        loadingPath: null,
        loadingPaths: parentRoute.loadingPaths,
        loadingTreePositions: parentRoute.loadingTreePositions,
        errorPath: parentRoute.errorPath,
        layoutErrorPaths: parentRoute.layoutErrorPaths,
        notFoundPath: parentRoute.notFoundPath,
        notFoundTreePosition: parentRoute.notFoundTreePosition,
        notFoundPaths: parentRoute.notFoundPaths,
        forbiddenPaths: parentRoute.forbiddenPaths,
        forbiddenPath: parentRoute.forbiddenPath,
        forbiddenTreePosition: parentRoute.forbiddenTreePosition,
        unauthorizedPath: parentRoute.unauthorizedPath,
        unauthorizedTreePosition: parentRoute.unauthorizedTreePosition,
        unauthorizedPaths: parentRoute.unauthorizedPaths,
        segmentNotFoundPaths: parentRoute.segmentNotFoundPaths,
        segmentNotFoundTreePositions: parentRoute.segmentNotFoundTreePositions,
        segmentForbiddenPaths: parentRoute.segmentForbiddenPaths,
        segmentForbiddenTreePositions: parentRoute.segmentForbiddenTreePositions,
        segmentUnauthorizedPaths: parentRoute.segmentUnauthorizedPaths,
        segmentUnauthorizedTreePositions: parentRoute.segmentUnauthorizedTreePositions,
        routeSegments,
        childrenRouteSegments: childrenDefault ? parentRoute.routeSegments : undefined,
        templateTreePositions: parentRoute.templateTreePositions,
        layoutTreePositions: parentRoute.layoutTreePositions,
        isDynamic: parentRoute.isDynamic || subIsDynamic,
        params: [...parentRoute.params, ...subParams],
        rootParamNames: parentRoute.rootParamNames,
        patternParts: [...parentRoute.patternParts, ...urlParts],
        siblingIntercepts: [],
      };
      if (replacedRoute) {
        // Its own slots' deeper sub-routes are still found: the parent loop
        // walks allParents, a copy taken before this pass changed routes.
        for (const list of [routes, syntheticRoutes]) {
          const index = list.findIndex((route) => route === replacedRoute);
          if (index >= 0) list.splice(index, 1);
        }
      }
      syntheticRoutes.push(newRoute);
      routesByPattern.set(pattern, newRoute);
      syntheticRouteGroupDirs.set(newRoute, parentPageDir);
    }
  }

  return syntheticRoutes;
}

/**
 * Whether a slot page under the slot owner's folder `groupDir` fills a URL
 * before the page at the same URL in `pageDir`, a folder in a sibling branch. Next.js
 * 16.4.6 Turbopack reads a folder's subfolders in name order and the first one
 * with a page for the URL becomes `children`; a later sibling never replaces
 * it, the folder's own page comes first, and an `@children` folder always
 * overwrites `children` (app_structure.rs). webpack keeps the page; vinext
 * follows Turbopack.
 */
function slotGroupPrecedesDir(groupDir: string, pageDir: string): boolean {
  // Walk up to the folder both branches share, through ordinary folders too:
  // `(a)/shared` and `(z)/shared/foo` part at `(a)` and `(z)`.
  let dir = groupDir;
  for (;;) {
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    const relative = path.relative(parent, pageDir);
    if (!relative) return false;
    if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      const pageBranch = relative.split(path.sep)[0];
      if (pageBranch !== path.basename(dir)) {
        return pageBranch !== "@children" && compareFolderNames(path.basename(dir), pageBranch) < 0;
      }
    }
    dir = parent;
  }
}

/**
 * Find all page files in subdirectories of a parallel slot directory.
 * Returns relative paths (from the slot dir) and absolute page paths.
 * Skips the root page.tsx (already handled as the slot's main page)
 * and intercepting route directories.
 */
type SlotSubPageEntry = { relativePath: string; pagePath: string };

/** A slot's page at a synthetic sub-route, with its folders from the slot root. */
type SlotSubPage = { pagePath: string; rawSegments: string[] };

// The scan's folder listings, keyed by the per-scan matcher clone that
// `buildAppRouteGraph` registers (like `findSlotSubPagesCache` below), so they
// live exactly as long as one scan: no cross-scan staleness in long-lived dev
// servers. Routes share ancestors, so without them the same folder is read
// once per descendant route and probed once per convention and extension.
const scanFsByMatcher = new WeakMap<ValidFileMatcher, ScanFs>();

/** The scan's listings, or direct filesystem reads for a lookup outside a scan. */
function scanFsFor(matcher: ValidFileMatcher): ScanFs {
  return scanFsByMatcher.get(matcher) ?? directScanFs;
}

/** A folder's entries; a missing folder lists nothing (see `ScanFs.readDir`). */
function readDirEntries(dir: string, matcher: ValidFileMatcher): readonly Dirent[] {
  return scanFsFor(matcher).readDir(dir);
}

// Per-scan memo: a slot directory's sub-pages depend only on the directory
// contents and the matcher's accepted extensions. Inherited slots get scanned
// once per descendant route, so without memoization a route N segments deep
// pays O(N) full subtree walks for every shared ancestor slot.
//
// Keyed by the per-scan matcher clone that `buildAppRouteGraph` registers, so
// the cache is naturally scoped to a single scan and gets collected when the
// scan finishes — no cross-scan pollution in long-lived dev servers.
const findSlotSubPagesCache = new WeakMap<ValidFileMatcher, Map<string, SlotSubPageEntry[]>>();

function findSlotSubPages(slotDir: string, matcher: ValidFileMatcher): SlotSubPageEntry[] {
  let perMatcher = findSlotSubPagesCache.get(matcher);
  if (!perMatcher) {
    perMatcher = new Map();
    findSlotSubPagesCache.set(matcher, perMatcher);
  }
  const cached = perMatcher.get(slotDir);
  if (cached) return cached;

  const results: SlotSubPageEntry[] = [];

  function scan(dir: string): void {
    const scanFs = scanFsFor(matcher);
    if (!scanFs.exists(dir)) return;
    // Sorted in Turbopack's folder order so the first page found for a URL
    // doesn't depend on the filesystem's listing order. Turbopack also takes
    // the first route group by name: @team/(a)/members over @team/(b)/members.
    const subDirs = scanFs
      .readDir(dir)
      .filter(
        (entry) =>
          entry.isDirectory() &&
          // Skip intercepting route directories and private folders
          !matchInterceptConvention(entry.name) &&
          !entry.name.startsWith("_"),
      )
      .map((entry) => entry.name)
      .sort(compareFolderNames);
    // Callers keep the first page they find for a URL. Next.js 16.4.6
    // Turbopack lets a directory's `@children` subtree replace the
    // directory's own page and route groups (it is inserted by its key), so
    // `members/@children/page` wins over `members/page`. A route group never
    // replaces the page before it, so `members/page` still wins over
    // `members/(g)/@children/page`.
    if (subDirs.includes("@children")) scan(path.join(dir, "@children"));
    if (dir !== slotDir) {
      const page = findFile(dir, "page", matcher);
      if (page) results.push({ relativePath: path.relative(slotDir, dir), pagePath: page });
    }
    for (const name of subDirs) {
      if (name !== "@children") scan(path.join(dir, name));
    }
  }

  scan(slotDir);
  // Pages inside one of the slot's own nested slots (e.g. `nested/@a/page`
  // under `@foo`) fill that nested slot instead, so they go last (Array#sort
  // is stable, keeping the scan order otherwise).
  const ordered = results.sort(
    (left, right) => Number(isNestedSlotSubPage(left)) - Number(isNestedSlotSubPage(right)),
  );
  perMatcher.set(slotDir, ordered);
  return ordered;
}

/** Whether a slot sub-page lives inside one of the slot's own nested slots (`@children` is transparent). */
function isNestedSlotSubPage({ relativePath }: SlotSubPageEntry): boolean {
  return relativePath
    .split(path.sep)
    .some((segment) => segment.startsWith("@") && segment !== "@children");
}

/**
 * A slot sub-page's segments as its slot's `routeSegments`. Next.js renders
 * an `@children` directory as the virtual `(__SLOT__)` segment of the
 * loader tree (`useSelectedLayoutSegments` returns it in Next.js 16.4.6
 * Turbopack), so it isn't exposed as an `@children` segment. Keeping it as a
 * segment keeps the tree positions of the slot's layouts and boundaries.
 */
function toSlotRouteSegments(rawSegments: readonly string[]): string[] {
  return rawSegments.map((segment) => (segment === "@children" ? "(__SLOT__)" : segment));
}

function findSlotConfigLayoutPaths(
  slotDir: string,
  pagePath: string | null,
  matcher: ValidFileMatcher,
): string[] {
  if (!pagePath) return [];

  const layouts: string[] = [];
  let dir = path.dirname(pagePath);
  while (dir !== slotDir && dir.startsWith(`${slotDir}${path.sep}`)) {
    const layoutPath = findFile(dir, "layout", matcher);
    if (layoutPath) layouts.unshift(layoutPath);
    dir = path.dirname(dir);
  }
  return layouts;
}

function findSlotConfigLayoutTreePositions(
  slotDir: string,
  layoutPaths: readonly string[],
): number[] {
  return layoutPaths.map((layoutPath) => {
    const relativeDir = path.relative(slotDir, path.dirname(layoutPath));
    return relativeDir ? relativeDir.split(path.sep).filter(Boolean).length : 0;
  });
}

/**
 * The layouts of a slot's active branch below the slot root, with their tree
 * positions and the parallel slots each holds. Next.js renders a slot's
 * sub-route like any route tree, so `@foo/nested/layout` gets its own `@a` and
 * `@b` beside `@foo/nested/page`. Ref: test/e2e/app-dir/parallel-routes-and-interception
 * ("should match parallel routes").
 */
function resolveSlotConfigLayouts(
  slotDir: string,
  pagePath: string | null,
  matcher: ValidFileMatcher,
): Pick<
  ParallelSlot,
  "configLayoutPageSlots" | "configLayoutPaths" | "configLayoutSlots" | "configLayoutTreePositions"
> {
  const configLayoutPaths = findSlotConfigLayoutPaths(slotDir, pagePath, matcher);
  // The slot's own root layout (`slot.layoutPath`, rendered apart from
  // configLayoutPaths) is a segment of the loader tree too, so it gets the
  // `@slot` folders beside it: next-app-loader resolves the parallel segments
  // of every segment it builds, the `@outer` one included
  // (build/webpack/loaders/next-app-loader/index.ts:359-382, 933-960). Its
  // slots take layoutIndex -1; the layouts below keep their indices.
  const rootLayoutPath = findFile(slotDir, "layout", matcher);
  const resolved = pagePath
    ? resolveInterceptLayoutSlots(
        rootLayoutPath ? [rootLayoutPath, ...configLayoutPaths] : configLayoutPaths,
        pagePath,
        matcher,
      )
    : { layoutPageSlots: [], layoutSlots: [] };
  const layoutPageSlots = rootLayoutPath
    ? resolved.layoutPageSlots.slice(1)
    : resolved.layoutPageSlots;
  const layoutSlots = rootLayoutPath
    ? resolved.layoutSlots.map((slot) => ({ ...slot, layoutIndex: slot.layoutIndex - 1 }))
    : resolved.layoutSlots;
  return {
    configLayoutPageSlots: layoutPageSlots,
    configLayoutPaths,
    configLayoutSlots: layoutSlots,
    configLayoutTreePositions: findSlotConfigLayoutTreePositions(slotDir, configLayoutPaths),
  };
}

/**
 * The tree position of a slot's active page relative to the slot root, in the
 * coordinates of configLayoutTreePositions. Route groups count, unlike in
 * `routeSegments`, since each is its own loader-tree segment.
 */
export function findSlotPageTreePosition(
  slot: Pick<ParallelSlot, "ownerDir" | "pagePath">,
): number | null {
  return slot.pagePath
    ? findSlotConfigLayoutTreePositions(slot.ownerDir, [slot.pagePath])[0]
    : null;
}

/**
 * The folders from a slot's root to its active page, as named on disk:
 * `@children` and route groups included, which `routeSegments` rename or drop.
 */
export function findSlotPageDirectorySegments(
  slot: Pick<ParallelSlot, "ownerDir" | "pagePath">,
): string[] | null {
  if (!slot.pagePath) return null;
  const relativeDir = path.relative(slot.ownerDir, path.dirname(slot.pagePath));
  return relativeDir ? relativeDir.split(path.sep).filter(Boolean) : [];
}

function findSlotLoadingEntries(
  slotDir: string,
  pagePath: string | null,
  matcher: ValidFileMatcher,
): readonly SlotSegmentFileEntry[] {
  return findSlotSegmentFileEntries(slotDir, pagePath, "loading", matcher);
}

type SlotSegmentFileEntry = { readonly path: string; readonly treePosition: number };

// Per-scan memo of a slot branch's convention files. Every route that renders
// a slot (its own, an inherited one, each synthetic sub-route) asks for the
// slot's loading, error and not-found files on the same branch again, and
// each answer walks the folders from the slot root to the page. Keyed by the
// per-scan matcher clone like `findSlotSubPagesCache`; callers only read the
// entries.
const slotSegmentFileEntriesCache = new WeakMap<
  ValidFileMatcher,
  Map<string, readonly SlotSegmentFileEntry[]>
>();

/** Find a convention file in each directory from the slot root to the page, outermost first. */
function findSlotSegmentFileEntries(
  slotDir: string,
  pagePath: string | null,
  fileName: string,
  matcher: ValidFileMatcher,
): readonly SlotSegmentFileEntry[] {
  if (!scanFsByMatcher.has(matcher)) {
    return collectSlotSegmentFileEntries(slotDir, pagePath, fileName, matcher);
  }
  let perMatcher = slotSegmentFileEntriesCache.get(matcher);
  if (!perMatcher) {
    perMatcher = new Map();
    slotSegmentFileEntriesCache.set(matcher, perMatcher);
  }
  const key = `${slotDir}\0${pagePath ?? ""}\0${fileName}`;
  let entries = perMatcher.get(key);
  if (!entries) {
    entries = collectSlotSegmentFileEntries(slotDir, pagePath, fileName, matcher);
    perMatcher.set(key, entries);
  }
  return entries;
}

function collectSlotSegmentFileEntries(
  slotDir: string,
  pagePath: string | null,
  fileName: string,
  matcher: ValidFileMatcher,
): SlotSegmentFileEntry[] {
  const pageDir = pagePath ? path.dirname(pagePath) : slotDir;
  if (pageDir !== slotDir && !pageDir.startsWith(`${slotDir}${path.sep}`)) return [];

  const relativeDir = path.relative(slotDir, pageDir);
  const segments = relativeDir ? relativeDir.split(path.sep).filter(Boolean) : [];
  const entries: SlotSegmentFileEntry[] = [];
  let currentDir = slotDir;

  const rootEntry = findFile(currentDir, fileName, matcher);
  if (rootEntry) entries.push({ path: rootEntry, treePosition: 0 });

  for (let index = 0; index < segments.length; index++) {
    currentDir = path.join(currentDir, segments[index]);
    const entry = findFile(currentDir, fileName, matcher);
    if (entry) entries.push({ path: entry, treePosition: index + 1 });
  }
  return entries;
}

function withSlotLoadingEntries<TSlot extends ParallelSlot>(
  slot: TSlot,
  pagePath: string | null,
  matcher: ValidFileMatcher,
): TSlot {
  const loadingEntries = findSlotLoadingEntries(slot.ownerDir, pagePath, matcher);
  return {
    ...slot,
    loadingPaths: loadingEntries.map((entry) => entry.path),
    loadingTreePositions: loadingEntries.map((entry) => entry.treePosition),
    ...findSlotErrorFields(slot.ownerDir, pagePath, matcher),
    ...findSlotNotFoundFields(slot.ownerDir, pagePath, matcher),
  };
}

/**
 * Every error convention on the slot's active branch. Each catches errors in
 * its own segment, below that segment's layout.
 */
function findSlotErrorFields(
  slotDir: string,
  pagePath: string | null,
  matcher: ValidFileMatcher,
): Pick<ParallelSlot, "errorPaths" | "errorTreePositions"> {
  const entries = findSlotSegmentFileEntries(slotDir, pagePath, "error", matcher);
  return {
    errorPaths: entries.map((entry) => entry.path),
    errorTreePositions: entries.map((entry) => entry.treePosition),
  };
}

/**
 * Every not-found convention on the slot's active branch, plus the nearest one,
 * which supplies the slot's not-found metadata.
 */
function findSlotNotFoundFields(
  slotDir: string,
  pagePath: string | null,
  matcher: ValidFileMatcher,
): Pick<
  ParallelSlot,
  "notFoundPath" | "notFoundTreePosition" | "notFoundPaths" | "notFoundTreePositions"
> {
  const entries = findSlotSegmentFileEntries(slotDir, pagePath, "not-found", matcher);
  const nearest = entries.at(-1);
  return {
    notFoundPath: nearest?.path ?? null,
    notFoundTreePosition: nearest?.treePosition ?? null,
    notFoundPaths: entries.map((entry) => entry.path),
    notFoundTreePositions: entries.map((entry) => entry.treePosition),
  };
}

/**
 * Find a sibling catch-all page directly under `dir`, i.e. a `[...slug]` or
 * `[[...slug]]` directory that contains a `page` file. Returns the absolute
 * page path, or null when no catch-all sibling exists.
 *
 * Used as the children fallback for slot-only sub-routes (an explicit `@slot`
 * sub-page with no corresponding children page or `default.tsx`): Next.js
 * serves the children prop from the nearest catch-all, so `/baz` renders
 * `[...catchAll]/page.tsx` for children while `@slot/baz/page.tsx` fills the
 * slot. Optional catch-alls (`[[...slug]]`) qualify because they also match a
 * single extra segment.
 */
function findCatchAllPage(dir: string, matcher: ValidFileMatcher): string | null {
  let entries: readonly Dirent[];
  try {
    entries = readDirEntries(dir, matcher);
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    const isCatchAll =
      (name.startsWith("[...") && name.endsWith("]")) ||
      (name.startsWith("[[...") && name.endsWith("]]"));
    if (!isCatchAll) continue;
    const page = findFile(path.join(dir, name), "page", matcher);
    if (page) return page;
  }
  return null;
}

function isPageOrDefaultFileName(name: string, matcher: ValidFileMatcher): boolean {
  return matcher.extensions.some((ext) => name === `page.${ext}` || name === `default.${ext}`);
}

/** Whether `dir` or any folder below it, named slots included, holds a page or default. */
function containsPageOrDefault(dir: string, matcher: ValidFileMatcher): boolean {
  for (const entry of readDirEntries(dir, matcher)) {
    if (entry.isFile() && isPageOrDefaultFileName(entry.name, matcher)) return true;
    if (
      entry.isDirectory() &&
      !entry.name.startsWith("_") &&
      containsPageOrDefault(path.join(dir, entry.name), matcher)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a layout directory declares its `children` slot: it has a page or
 * default, or an ordinary (non-slot, non-private) folder below it reaches one,
 * through deeper named slots too. A layout alone is only structure. Ported
 * from Next.js's `hasDeclaredChildrenSlot` (webpack next-app-loader) and
 * `has_declared_children_slot` (Turbopack app_structure.rs).
 * https://github.com/vercel/next.js/pull/97184
 */
function hasDeclaredChildrenSlot(dir: string, matcher: ValidFileMatcher): boolean {
  for (const entry of readDirEntries(dir, matcher)) {
    if (entry.isFile() && isPageOrDefaultFileName(entry.name, matcher)) return true;
    if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith("@")) continue;
    if (containsPageOrDefault(path.join(dir, entry.name), matcher)) return true;
  }
  return false;
}

/**
 * Convert a file path relative to app/ into an AppRoute.
 */
function fileToAppRoute(
  file: string,
  appDir: string,
  type: "page" | "route",
  matcher: ValidFileMatcher,
): AppRouteGraphRoute | null {
  // Remove the filename (page.tsx or route.ts)
  let dir = path.dirname(file);

  // `@children` is transparent in routing: `app/foo/@children/page.tsx`
  // provides the children prop for `/foo` and registers a real page route
  // at `/foo`. Strip a trailing `@children` segment so the route is
  // anchored at its parent directory — that way slot discovery treats
  // sibling `@slot` directories as owned (not inherited) and the route's
  // layouts/boundaries are sourced from the parent. Mirrors Next.js'
  // `normalizeAppPath` which drops any `@` segment (including `@children`)
  // from the URL. See packages/next/src/shared/lib/router/utils/app-paths.ts.
  if (type === "page" && dir !== "." && path.basename(dir) === "@children") {
    const parent = path.dirname(dir);
    dir = parent === "" || parent === "." ? "." : parent;
  }

  return directoryToAppRoute(
    dir,
    appDir,
    matcher,
    type === "page" ? path.join(appDir, file) : null,
    type === "route" ? path.join(appDir, file) : null,
  );
}

function directoryToAppRoute(
  dir: string,
  appDir: string,
  matcher: ValidFileMatcher,
  pagePath: string | null,
  routePath: string | null,
  includeNestedOnlySlots = false,
): AppRouteGraphRoute | null {
  const segments = dir === "." ? [] : dir.split("/");

  const params: string[] = [];
  let isDynamic = false;

  const convertedRoute = convertSegmentsToRouteParts(segments);
  if (!convertedRoute) return null;

  const { urlSegments, params: routeParams, isDynamic: routeIsDynamic } = convertedRoute;
  params.push(...routeParams);
  isDynamic = routeIsDynamic;

  const pattern = "/" + urlSegments.join("/");

  // Discover layouts and templates from root to leaf
  const layouts = discoverLayouts(segments, appDir, matcher);
  const templates = discoverTemplates(segments, appDir, matcher);
  const templateTreePositions = computeLayoutTreePositions(appDir, templates);

  // Compute the tree position (directory depth) for each layout.
  const layoutTreePositions = computeLayoutTreePositions(appDir, layouts);

  // Discover per-segment error boundaries. Next.js loader trees carry an
  // error convention for a segment even when that segment has no layout.
  // In Next.js, each segment independently wraps its children with an ErrorBoundary.
  // This array enables interleaving error boundaries with layouts in the rendering.
  const layoutErrorPaths = discoverLayoutAlignedErrors(segments, appDir, matcher);
  const loadingEntries = discoverSegmentLoadings(segments, appDir, matcher);
  const loadingPaths = loadingEntries.map((entry) => entry.path);
  const loadingTreePositions = loadingEntries.map((entry) => entry.treePosition);
  const errorEntries = discoverSegmentErrors(segments, appDir, matcher);
  const errorPaths = errorEntries.map((entry) => entry.path);
  const errorTreePositions = errorEntries.map((entry) => entry.treePosition);

  // Discover loading, error in the route's directory.
  const routeDir = dir === "." ? appDir : path.join(appDir, dir);
  const effectivePagePath = pagePath ?? (routePath ? null : findFile(routeDir, "default", matcher));
  const loadingPath = findFile(routeDir, "loading", matcher);
  const errorPath = findFile(routeDir, "error", matcher);

  // Discover not-found/forbidden/unauthorized: walk from route directory up to root (nearest wins).
  const notFoundEntry = discoverBoundaryFileEntry(segments, appDir, "not-found", matcher);
  const notFoundPath = notFoundEntry?.path ?? null;
  const forbiddenEntry = discoverBoundaryFileEntry(segments, appDir, "forbidden", matcher);
  const forbiddenPath = forbiddenEntry?.path ?? null;
  const unauthorizedEntry = discoverBoundaryFileEntry(segments, appDir, "unauthorized", matcher);
  const unauthorizedPath = unauthorizedEntry?.path ?? null;

  // Discover per-layout not-found files (one per layout directory), aligned
  // with the layouts array. The segment lists below also cover segments
  // without a layout, and a probed layout's notFound() uses the deepest of
  // those above it.
  const notFoundPaths = discoverBoundaryFilePerLayout(layouts, "not-found", matcher);
  const forbiddenPaths = discoverBoundaryFilePerLayout(layouts, "forbidden", matcher);
  const unauthorizedPaths = discoverBoundaryFilePerLayout(layouts, "unauthorized", matcher);
  // A route handler never renders these boundaries, so its requests must not
  // import them. Next.js's App Route entry loads only the handler module.
  const discoverPageSegmentBoundaryFiles = (fileName: string) =>
    pagePath === null && routePath !== null
      ? []
      : discoverSegmentBoundaryFiles(segments, appDir, fileName, matcher);
  const segmentNotFounds = discoverPageSegmentBoundaryFiles("not-found");
  const segmentForbiddens = discoverPageSegmentBoundaryFiles("forbidden");
  const segmentUnauthorizeds = discoverPageSegmentBoundaryFiles("unauthorized");

  // Discover parallel slots (@team, @analytics, etc.).
  // Slots at the route's own directory use page.tsx; slots at ancestor directories
  // (inherited from parent layouts) use default.tsx as fallback.
  const parallelSlots = discoverInheritedParallelSlots(
    segments,
    appDir,
    routeDir,
    matcher,
    includeNestedOnlySlots,
  );

  return {
    ids: createAppRouteSemanticIds({
      pattern: pattern === "/" ? "/" : pattern,
      pagePath: effectivePagePath,
      routePath,
      routeSegments: segments,
      layoutTreePositions,
      templateTreePositions,
      slots: parallelSlots,
    }),
    pattern: pattern === "/" ? "/" : pattern,
    pagePath: effectivePagePath,
    routePath,
    layouts,
    templates,
    parallelSlots,
    loadingPath,
    loadingPaths,
    loadingTreePositions,
    errorPath,
    layoutErrorPaths,
    errorPaths,
    errorTreePositions,
    notFoundPath,
    notFoundTreePosition: notFoundEntry?.treePosition ?? null,
    notFoundPaths,
    forbiddenPaths,
    forbiddenPath,
    forbiddenTreePosition: forbiddenEntry?.treePosition ?? null,
    unauthorizedPath,
    unauthorizedTreePosition: unauthorizedEntry?.treePosition ?? null,
    segmentNotFoundPaths: segmentNotFounds.map((entry) => entry.path),
    segmentNotFoundTreePositions: segmentNotFounds.map((entry) => entry.treePosition),
    segmentForbiddenPaths: segmentForbiddens.map((entry) => entry.path),
    segmentForbiddenTreePositions: segmentForbiddens.map((entry) => entry.treePosition),
    segmentUnauthorizedPaths: segmentUnauthorizeds.map((entry) => entry.path),
    segmentUnauthorizedTreePositions: segmentUnauthorizeds.map((entry) => entry.treePosition),
    unauthorizedPaths,
    routeSegments: segments,
    templateTreePositions,
    layoutTreePositions,
    isDynamic,
    params,
    rootParamNames: computeRootParamNames(segments, layoutTreePositions),
    patternParts: urlSegments,
    siblingIntercepts: [],
  };
}

function dynamicParamNameFromSegment(segment: string): string | null {
  if (segment.startsWith("[[...") && segment.endsWith("]]")) return segment.slice(5, -2);
  if (segment.startsWith("[...") && segment.endsWith("]")) return segment.slice(4, -1);
  if (segment.startsWith("[") && segment.endsWith("]")) return segment.slice(1, -1);
  return null;
}

export function computeRootParamNames(
  routeSegments: readonly string[],
  layoutTreePositions: readonly number[],
): string[] {
  const rootLayoutPosition = layoutTreePositions[0];
  if (rootLayoutPosition == null || rootLayoutPosition <= 0) return [];

  const names: string[] = [];
  for (const segment of routeSegments.slice(0, rootLayoutPosition)) {
    const name = dynamicParamNameFromSegment(segment);
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function resolveRootBoundaryId(
  routeSegments: readonly string[],
  layoutTreePositions: readonly number[],
): RootBoundaryId | null {
  const rootLayoutPosition = layoutTreePositions[0];
  if (rootLayoutPosition === undefined) return null;

  // Position 0 is the app root layout and still owns a real root boundary.
  // Only a missing layout position means the route is layoutless.
  return createAppRouteGraphRootBoundaryId(
    createAppRouteGraphTreePath(routeSegments, rootLayoutPosition),
  );
}

function createAppRouteSemanticIds(input: {
  pattern: string;
  pagePath: string | null;
  routePath: string | null;
  routeSegments: readonly string[];
  layoutTreePositions: readonly number[];
  templateTreePositions?: readonly number[];
  slots: readonly AppRouteGraphParallelSlot[];
}): AppRouteSemanticIds {
  const slots: Record<string, string> = {};
  for (const slot of input.slots) {
    slots[slot.key] = slot.id;
  }

  return {
    route: createAppRouteGraphRouteId(input.pattern),
    page: input.pagePath ? createAppRouteGraphPageId(input.pattern) : null,
    routeHandler: input.routePath ? createAppRouteGraphRouteHandlerId(input.pattern) : null,
    rootBoundary: resolveRootBoundaryId(input.routeSegments, input.layoutTreePositions),
    layouts: input.layoutTreePositions.map((treePosition) =>
      createAppRouteGraphLayoutId(createAppRouteGraphTreePath(input.routeSegments, treePosition)),
    ),
    templates: (input.templateTreePositions ?? []).map((treePosition) =>
      createAppRouteGraphTemplateId(createAppRouteGraphTreePath(input.routeSegments, treePosition)),
    ),
    slots,
  };
}

function createAppRouteGraphTreePath(
  routeSegments: readonly string[],
  treePosition: number,
): string {
  const treePathSegments = routeSegments.slice(0, treePosition);
  if (treePathSegments.length === 0) {
    return "/";
  }
  return `/${treePathSegments.join("/")}`;
}

function convertTreePathToRouteParts(treePath: string): {
  urlSegments: string[];
  params: string[];
} {
  if (treePath === "/") return { urlSegments: [], params: [] };
  const segments = treePath.split("/").filter(Boolean);
  const routeParts = convertSegmentsToRouteParts(segments);
  if (!routeParts) {
    throw new Error(`Invalid App Router layout tree path "${treePath}".`);
  }
  return { urlSegments: routeParts.urlSegments, params: routeParts.params };
}

/**
 * Compute the tree position (directory depth from app root) for each layout.
 * Root layout = 0, a layout at app/blog/ = 1, app/blog/(group)/ = 2.
 * Counts ALL directory levels including route groups and parallel slots.
 */
function computeLayoutTreePositions(appDir: string, layouts: string[]): number[] {
  return layouts.map((layoutPath) => {
    const layoutDir = path.dirname(layoutPath);
    // path.relative tolerates mixed separators and win32 case differences,
    // so an empty result is the separator-agnostic "layout at app root" test.
    const relative = path.relative(appDir, layoutDir);
    if (relative === "") return 0;
    return relative.split(path.sep).length;
  });
}

/**
 * Discover all layout files from root to the given directory.
 * Each level of the directory tree may have a layout.tsx.
 */
function discoverLayouts(segments: string[], appDir: string, matcher: ValidFileMatcher): string[] {
  const layouts: string[] = [];

  // Check root layout
  const rootLayout = findFile(appDir, "layout", matcher);
  if (rootLayout) layouts.push(rootLayout);

  // Check each directory level
  let currentDir = appDir;
  for (const segment of segments) {
    currentDir = path.join(currentDir, segment);
    const layout = findFile(currentDir, "layout", matcher);
    if (layout) layouts.push(layout);
  }

  return layouts;
}

/**
 * Discover all template files from root to the given directory.
 * Each level of the directory tree may have a template.tsx.
 * Templates are like layouts but re-mount on navigation.
 */
function discoverTemplates(
  segments: string[],
  appDir: string,
  matcher: ValidFileMatcher,
): string[] {
  const templates: string[] = [];

  // Check root template
  const rootTemplate = findFile(appDir, "template", matcher);
  if (rootTemplate) templates.push(rootTemplate);

  // Check each directory level
  let currentDir = appDir;
  for (const segment of segments) {
    currentDir = path.join(currentDir, segment);
    const template = findFile(currentDir, "template", matcher);
    if (template) templates.push(template);
  }

  return templates;
}

/**
 * Discover error.tsx files by segment tree position.
 *
 * Next.js stores conventions on every loader-tree segment; a route-group
 * directory with error.tsx but no sibling layout.tsx must still wrap its
 * descendants. Keeping positions explicit avoids conflating segment boundaries
 * with layout component ownership.
 */
function discoverSegmentErrors(
  segments: string[],
  appDir: string,
  matcher: ValidFileMatcher,
): { path: string; treePosition: number }[] {
  const errors: { path: string; treePosition: number }[] = [];

  const rootError = findFile(appDir, "error", matcher);
  if (rootError) {
    errors.push({ path: rootError, treePosition: 0 });
  }

  // Check each directory level
  let currentDir = appDir;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    currentDir = path.join(currentDir, segment);
    const error = findFile(currentDir, "error", matcher);
    if (error) {
      errors.push({ path: error, treePosition: index + 1 });
    }
  }

  return errors;
}

/**
 * Discover loading.tsx files by segment tree position.
 *
 * Loading conventions belong to loader-tree segments rather than layouts. A
 * segment without layout.tsx can therefore provide the boundary that suspends
 * while its child layout renders.
 */
function discoverSegmentLoadings(
  segments: string[],
  appDir: string,
  matcher: ValidFileMatcher,
): { path: string; treePosition: number }[] {
  const loadings: { path: string; treePosition: number }[] = [];

  const rootLoading = findFile(appDir, "loading", matcher);
  if (rootLoading) {
    loadings.push({ path: rootLoading, treePosition: 0 });
  }

  let currentDir = appDir;
  for (let index = 0; index < segments.length; index++) {
    currentDir = path.join(currentDir, segments[index]);
    const loading = findFile(currentDir, "loading", matcher);
    if (loading) {
      loadings.push({ path: loading, treePosition: index + 1 });
    }
  }

  return loadings;
}

/**
 * Discover error.tsx files aligned with the layouts array.
 *
 * Route manifests still model layout-owned boundary facts by layout index.
 * Keep this layout-aligned compatibility shape separate from segment-owned
 * error boundaries so route-group errors without layouts do not get attributed
 * to unrelated layouts.
 */
function discoverLayoutAlignedErrors(
  segments: string[],
  appDir: string,
  matcher: ValidFileMatcher,
): (string | null)[] {
  const errors: (string | null)[] = [];

  const rootLayout = findFile(appDir, "layout", matcher);
  if (rootLayout) {
    errors.push(findFile(appDir, "error", matcher));
  }

  let currentDir = appDir;
  for (const segment of segments) {
    currentDir = path.join(currentDir, segment);
    const layout = findFile(currentDir, "layout", matcher);
    if (layout) {
      errors.push(findFile(currentDir, "error", matcher));
    }
  }

  return errors;
}

/**
 * Discover the nearest boundary file (not-found, forbidden, unauthorized)
 * by walking from the route's directory up to the app root.
 * Returns the first (closest) file found, or null.
 */
function discoverBoundaryFileEntry(
  segments: string[],
  appDir: string,
  fileName: string,
  matcher: ValidFileMatcher,
): { path: string; treePosition: number } | null {
  // Build all directory paths from leaf to root
  const dirs: string[] = [];
  let dir = appDir;
  dirs.push(dir);
  for (const segment of segments) {
    dir = path.join(dir, segment);
    dirs.push(dir);
  }

  // Walk from leaf (last) to root (first)
  for (let i = dirs.length - 1; i >= 0; i--) {
    const f = findFile(dirs[i], fileName, matcher);
    if (f) return { path: f, treePosition: i };
  }
  return null;
}

/**
 * Discover boundary files (not-found, forbidden, unauthorized) by segment tree
 * position. As with error.tsx, Next.js wraps each segment's children in its
 * boundary whether or not the segment has a layout.
 */
function discoverSegmentBoundaryFiles(
  segments: string[],
  appDir: string,
  fileName: string,
  matcher: ValidFileMatcher,
): { path: string; treePosition: number }[] {
  const boundaries: { path: string; treePosition: number }[] = [];
  let currentDir = appDir;
  for (let index = 0; index <= segments.length; index++) {
    if (index > 0) currentDir = path.join(currentDir, segments[index - 1]);
    const boundary = findFile(currentDir, fileName, matcher);
    if (boundary) boundaries.push({ path: boundary, treePosition: index });
  }
  return boundaries;
}

/**
 * Discover boundary files (not-found, forbidden, unauthorized) at each layout directory.
 * Returns an array aligned with the layouts array, where each entry is the boundary
 * file at that layout's directory, or null if none exists there.
 *
 * This is used for per-layout error boundaries. In Next.js, each layout level
 * has its own boundary that wraps the layout's children. When notFound() is thrown
 * from a layout, it propagates up to the parent layout's boundary.
 */
function discoverBoundaryFilePerLayout(
  layouts: string[],
  fileName: string,
  matcher: ValidFileMatcher,
): (string | null)[] {
  return layouts.map((layoutPath) => {
    const layoutDir = path.dirname(layoutPath);
    return findFile(layoutDir, fileName, matcher);
  });
}

/**
 * Discover parallel slots inherited from ancestor directories.
 *
 * In Next.js, parallel slots belong to the layout that defines them. When a
 * child route is rendered, its parent layout's slots must still be present.
 * If the child doesn't have matching content in a slot, the slot's default.tsx
 * is rendered instead.
 *
 * Walk from appDir through each segment to the route's directory. At each level
 * that has @slot dirs, collect them. Slots at the route's own directory level
 * use page.tsx; slots at ancestor levels use default.tsx only.
 */
function discoverInheritedParallelSlots(
  segments: string[],
  appDir: string,
  routeDir: string,
  matcher: ValidFileMatcher,
  includeNestedOnlySlots = false,
): AppRouteGraphParallelSlot[] {
  const slotMap = new Map<string, AppRouteGraphParallelSlot>();

  // Walk from appDir through each segment, tracking layout indices.
  // layoutIndex tracks which position in the route's layouts[] array corresponds
  // to a given directory. Only directories with a layout.tsx file increment.
  // segmentIndex aligns each entry with `segments`: dirsToCheck[i] is reached
  // after consuming segments[0..i-1], so segments.slice(i) are the segments
  // below this directory (used to mirror inherited slot sub-pages).
  let currentDir = appDir;
  const dirsToCheck: { dir: string; layoutIdx: number; segmentIndex: number }[] = [];
  let layoutIdx = findFile(appDir, "layout", matcher) ? 0 : -1;
  dirsToCheck.push({ dir: appDir, layoutIdx, segmentIndex: 0 });

  for (let i = 0; i < segments.length; i++) {
    currentDir = path.join(currentDir, segments[i]);
    if (findFile(currentDir, "layout", matcher)) {
      layoutIdx++;
    }
    dirsToCheck.push({ dir: currentDir, layoutIdx, segmentIndex: i + 1 });
  }

  const routeHasLayout = layoutIdx >= 0;

  for (const { dir, layoutIdx: lvlLayoutIdx, segmentIndex } of dirsToCheck) {
    // Once a route has a root layout below app/, slots discovered before that
    // layout are above the root and cannot be owned by any layout in this route.
    // Layout-less routes keep their legacy slot metadata here; validation is separate.
    if (lvlLayoutIdx < 0 && routeHasLayout) continue;

    const slotLayoutIdx = Math.max(lvlLayoutIdx, 0);
    const segmentsBelow = segments.slice(segmentIndex);
    const isActiveUrlLevel = dir === routeDir || segmentsBelow.every(isInvisibleSegment);
    // An ancestor slot with only nested pages (no page, default or
    // interception at its root) is still part of a descendant route when one
    // of those pages mirrors it, e.g. @slot/specific/page.tsx for /specific.
    // It's dropped below when nothing mirrors the route.
    const slotsAtLevel = discoverParallelSlots(
      dir,
      appDir,
      matcher,
      isActiveUrlLevel ? includeNestedOnlySlots : true,
    );

    for (const slot of slotsAtLevel) {
      if (isActiveUrlLevel) {
        // Use the slot's root page at its active URL level. Route groups below
        // the slot owner are transparent, so they do not make the slot inherited.
        slot.layoutIndex = slotLayoutIdx;
        slotMap.set(slot.key, slot);
      } else {
        // At an ancestor directory: the slot's own page.tsx belongs to the
        // parent route. Look for a mirrored sub-page at @slot/<segments-below>
        // (e.g. @breadcrumbs/about/page.tsx for /about), falling back to
        // default.tsx when no mirror exists. The mirror search also accepts
        // pattern-compatible matches (e.g. slot's [name] for route's [id]) so
        // the runtime can extract slot-specific params via slotPatternParts.
        const mirror = findMirroredSlotPage(slot.ownerDir, segmentsBelow, matcher);
        const isNestedOnlySlot =
          !slot.hasPage && !slot.defaultPath && slot.interceptingRoutes.length === 0;
        if (isNestedOnlySlot && !mirror) continue;
        let slotPatternParts: string[] | undefined;
        let slotParamNames: string[] | undefined;
        if (mirror) {
          const ownerSegments = segments.slice(0, segmentIndex);
          const ownerUrl = convertSegmentsToRouteParts([...ownerSegments]);
          slotPatternParts = [...(ownerUrl?.urlSegments ?? []), ...mirror.slotUrlSegments];
          slotParamNames = [...(ownerUrl?.params ?? []), ...mirror.slotParamNames];
        }
        const inheritedSlot = withSlotLoadingEntries(
          {
            ...slot,
            pagePath: mirror?.pagePath ?? null,
            ...resolveSlotConfigLayouts(slot.ownerDir, mirror?.pagePath ?? null, matcher),
            layoutIndex: slotLayoutIdx,
            routeSegments: mirror ? toSlotRouteSegments(mirror.segments) : null,
            slotPatternParts,
            slotParamNames,
            // defaultPath, loadingPath, errorPath, interceptingRoutes remain
          },
          mirror?.pagePath ?? null,
          matcher,
        );
        slotMap.set(slot.key, inheritedSlot);
      }
    }
  }

  return Array.from(slotMap.values());
}

/**
 * The URL of a slot's owner layout as a prefix of `route`'s, and the rest of
 * the route's URL below it. Null when the owner isn't `pageDir` or above it.
 */
function resolveSlotOwnerUrl(
  slot: AppRouteGraphParallelSlot,
  route: AppRouteGraphRoute,
  pageDir: string,
): { patternParts: string[]; params: string[]; urlBelow: string[] } | null {
  const between = path.relative(path.dirname(slot.ownerDir), pageDir);
  if (between === ".." || between.startsWith(`..${path.sep}`) || path.isAbsolute(between)) {
    return null;
  }
  const betweenUrl = between ? convertSegmentsToRouteParts(between.split(path.sep)) : null;
  if (between && !betweenUrl) return null;
  const belowCount = betweenUrl?.urlSegments.length ?? 0;
  const ownerCount = route.patternParts.length - belowCount;
  if (ownerCount < 0) return null;
  const belowParams = new Set(betweenUrl?.params ?? []);
  return {
    patternParts: route.patternParts.slice(0, ownerCount),
    params: route.params.filter((param) => !belowParams.has(param)),
    urlBelow: route.patternParts.slice(ownerCount),
  };
}

/**
 * The catch-all page of a slot that renders for `urlSegments`, the URL parts
 * below the slot's owner of another slot's page. As in Next.js
 * (normalize-catchall-routes.ts), only a required catch-all covers another
 * slot's URL: the segments before it must be the same, and it needs at least
 * one segment of its own. A dynamic segment never matches another slot's
 * static one, and optional catch-alls aren't considered. The catch-all with the
 * most segments wins.
 */
function findSlotCatchAllPage(
  slotDir: string,
  urlSegments: readonly string[],
  matcher: ValidFileMatcher,
): {
  pagePath: string;
  segments: string[];
  slotUrlSegments: string[];
  slotParamNames: string[];
} | null {
  let best: {
    pagePath: string;
    segments: string[];
    slotUrlSegments: string[];
    slotParamNames: string[];
  } | null = null;
  for (const entry of findSlotSubPages(slotDir, matcher)) {
    // A page inside one of the slot's own nested slots fills that nested slot.
    if (isNestedSlotSubPage(entry)) continue;
    const segments = entry.relativePath.split(path.sep);
    const slotUrl = convertSegmentsToRouteParts(segments);
    const last = slotUrl?.urlSegments.at(-1);
    if (!slotUrl || !last?.startsWith(":") || !last.endsWith("+")) continue;
    const base = slotUrl.urlSegments.slice(0, -1);
    if (urlSegments.length <= base.length) continue;
    if (!base.every((segment, index) => segment === urlSegments[index])) continue;
    if (best && best.slotUrlSegments.length >= slotUrl.urlSegments.length) continue;
    best = {
      pagePath: entry.pagePath,
      segments,
      slotUrlSegments: slotUrl.urlSegments,
      slotParamNames: slotUrl.params,
    };
  }
  return best;
}

/**
 * Look for a page file inside a parallel slot directory that mirrors the
 * route's path below the slot's owner. The match falls through two tiers:
 *   1. Literal filesystem path — fast path when route and slot share shape.
 *   2. Scored pattern compatibility — enumerate sub-pages, accept those
 *      whose URL pattern can match the route's URL space (slot dynamic
 *      markers may have different names than the route's, and slot
 *      catch-alls may subsume the route), and pick the most-specific via
 *      `scoreSlotPattern`. Exact URL-parts equality (e.g. through route
 *      groups appearing on only one side, like `(marketing)/about` ↔
 *      `@breadcrumbs/about`) naturally wins because all literal segments
 *      score highest.
 *
 * Returns the slot sub-page's absolute path, its raw filesystem segments
 * (for `routeSegments`), and its URL parts / param names (for
 * `slotPatternParts` / `slotParamNames`). Returns null when no mirror matches.
 */
function findMirroredSlotPage(
  slotDir: string,
  segmentsBelow: readonly string[],
  matcher: ValidFileMatcher,
): {
  pagePath: string;
  segments: string[];
  slotUrlSegments: string[];
  slotParamNames: string[];
} | null {
  if (segmentsBelow.length === 0) return null;

  // Convert once: both tiers need the URL form of the route's segments below
  // this directory.
  const routeUrl = convertSegmentsToRouteParts([...segmentsBelow]);

  // Tier 1: literal filesystem match.
  const literalDir = path.join(slotDir, ...segmentsBelow);
  const literalPage = findFile(literalDir, "page", matcher);
  if (literalPage) {
    return {
      pagePath: literalPage,
      segments: [...segmentsBelow],
      slotUrlSegments: routeUrl?.urlSegments ?? [],
      slotParamNames: routeUrl?.params ?? [],
    };
  }

  if (!routeUrl || routeUrl.urlSegments.length === 0) return null;

  // Tier 2: enumerate slot sub-pages and pick the most-specific compatible
  // pattern. Exact URL-parts matches naturally win the score.
  type Candidate = {
    pagePath: string;
    segments: string[];
    slotUrlSegments: string[];
    slotParamNames: string[];
    score: number;
  };
  let best: Candidate | null = null;
  for (const entry of findSlotSubPages(slotDir, matcher)) {
    // A page inside one of the slot's own nested slots fills that nested
    // slot (e.g. @outer/@inner/specific), never the slot itself.
    if (isNestedSlotSubPage(entry)) continue;
    const { relativePath, pagePath } = entry;
    const slotSegments = relativePath.split(path.sep);
    const slotUrl = convertSegmentsToRouteParts(slotSegments);
    if (!slotUrl) continue;
    if (!patternsCompatible(slotUrl.urlSegments, routeUrl.urlSegments)) continue;
    const score = scoreSlotPattern(slotUrl.urlSegments);
    if (!best || score > best.score) {
      best = {
        pagePath,
        segments: slotSegments,
        slotUrlSegments: slotUrl.urlSegments,
        slotParamNames: slotUrl.params,
        score,
      };
    }
  }

  return best;
}

/**
 * Whether a slot pattern can match the same URL space as the route's URL
 * parts (where the route's parts are themselves a pattern, since a route
 * file like `[id]/page.tsx` produces `:id`).
 *
 * - `:name+` (catch-all) consumes one-or-more remaining segments.
 * - `:name*` (optional catch-all) consumes zero-or-more.
 * - `:name` (single dynamic) consumes exactly one segment, matching any
 *   route segment (literal or dynamic).
 * - Literal slot segments must equal the route's segment exactly; a literal
 *   slot segment paired with a dynamic route segment is rejected because we
 *   can't know statically whether the runtime value will equal the literal.
 *   This also means a literal slot sub-page never matches a catch-all route
 *   (e.g. slot `about/page.tsx` is not bound to a route `[...slug]`) — the
 *   catch-all might or might not resolve to "about" at request time.
 * - Likewise, a route catch-all needs a slot catch-all that covers every URL
 *   it matches: `:name` covers one segment, not `[...slug]`'s `/a/b`, and
 *   `:name+` doesn't cover the empty match of `[[...slug]]`.
 */
function patternsCompatible(slotParts: readonly string[], routeParts: readonly string[]): boolean {
  let i = 0;
  let j = 0;
  while (i < slotParts.length) {
    const sp = slotParts[i];
    if (isCatchAllPart(sp, "+")) {
      return j < routeParts.length && !isCatchAllPart(routeParts[j], "*");
    }
    if (isCatchAllPart(sp, "*")) return true;
    if (j >= routeParts.length) return false;
    const rp = routeParts[j];
    if (sp.startsWith(":")) {
      if (isCatchAllPart(rp, "+") || isCatchAllPart(rp, "*")) return false;
      i++;
      j++;
      continue;
    }
    if (rp.startsWith(":")) return false;
    if (sp !== rp) return false;
    i++;
    j++;
  }
  return j === routeParts.length;
}

/** Whether a pattern part is a catch-all (`+`) or optional catch-all (`*`) param, not a literal like `specific+`. */
function isCatchAllPart(part: string, modifier: "+" | "*"): boolean {
  return part.startsWith(":") && part.endsWith(modifier);
}

/**
 * Score a slot pattern by specificity so the most-specific match wins:
 *   literal > single dynamic > catch-all > optional catch-all.
 *
 * Required catch-all (`:name+`, ≥1 segment) is more constrained than the
 * optional variant (`:name*`, ≥0 segments), so it scores higher.
 */
function scoreSlotPattern(urlSegments: readonly string[]): number {
  let score = 0;
  for (const seg of urlSegments) {
    if (isCatchAllPart(seg, "*")) score += 1;
    else if (isCatchAllPart(seg, "+")) score += 2;
    else if (seg.startsWith(":")) score += 3;
    else score += 4;
  }
  return score;
}

/**
 * Map a pattern segment to the tree-node type used by Next.js' route
 * validator. Two segments are structurally equivalent iff they share the
 * same tree-node type.
 */
function segmentTreeNodeType(seg: string): string {
  if (!seg.startsWith(":")) return `literal:${seg}`;
  if (seg.endsWith("*")) return "optionalCatchAll";
  if (seg.endsWith("+")) return "catchAll";
  return "dynamic";
}

export function patternsStructurallyEquivalent(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (segmentTreeNodeType(a[i]) !== segmentTreeNodeType(b[i])) return false;
  }
  return true;
}

/**
 * Find a page file at the root URL level of a parallel slot directory, including
 * through transparent route-group subdirectories (e.g. `@slot/(group)/page.tsx`
 * is equivalent to `@slot/page.tsx` since `(group)` is invisible in the URL).
 *
 * Returns the absolute page path, or null if no root-level page is found.
 *
 * Only descends into an `@children` directory, which holds the slot's own
 * page at this URL level, and route-group directories (those whose name
 * starts with `(` and ends with `)`). Dynamic segments, regular named dirs, and
 * other `@slot` dirs are not transparent and are therefore not searched.
 */
function findSlotRootPage(slotDir: string, matcher: ValidFileMatcher): string | null {
  // The same order as findSlotSubPages: Next.js 16.4.6 Turbopack inserts a
  // folder's own page as `children`, an `@children` subtree replaces it, and
  // route groups, transparent in the URL, never replace it and are read in
  // folder-name order (app_structure.rs).
  const subDirs = readDirEntries(slotDir, matcher)
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  if (subDirs.includes("@children")) {
    const childrenPage = findSlotRootPage(path.join(slotDir, "@children"), matcher);
    if (childrenPage) return childrenPage;
  }

  const directPage = findFile(slotDir, "page", matcher);
  if (directPage) return directPage;

  for (const name of subDirs.filter(isRouteGroupName).sort(compareFolderNames)) {
    const found = findSlotRootPage(path.join(slotDir, name), matcher);
    if (found) return found;
  }
  return null;
}

/**
 * The segments of a slot's root page, as for sub-pages. Next.js keeps a route
 * group the root page sits in as its own segment, and an `@children` folder as
 * a `(__SLOT__)` segment.
 */
function findSlotRootPageSegments(slotDir: string, pagePath: string): string[] {
  const relativeDir = path.relative(slotDir, path.dirname(pagePath));
  return toSlotRouteSegments(relativeDir ? relativeDir.split(path.sep) : []);
}

function isRouteGroupName(name: string): boolean {
  return name.startsWith("(") && name.endsWith(")");
}

/**
 * Discover parallel route slots (@team, @analytics, etc.) in a directory.
 * Returns a ParallelSlot for each @-prefixed subdirectory that has a page,
 * default component, intercepting route, or nested page-backed sub-route.
 */
function discoverParallelSlots(
  dir: string,
  appDir: string,
  matcher: ValidFileMatcher,
  includeNestedOnlySlots = false,
): AppRouteGraphParallelSlot[] {
  const entries = readDirEntries(dir, matcher);
  const slots: AppRouteGraphParallelSlot[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("@")) continue;
    // `@children` is not a parallel slot — Next.js maps it to the layout's
    // `children` prop, i.e., it provides the route's page rather than an
    // independent slot. Skip it here so it never appears in parallelSlots.
    // See packages/next/src/build/webpack/plugins/next-types-plugin/index.ts
    // and packages/next/src/build/normalize-catchall-routes.ts.
    if (entry.name === "@children") continue;

    const slotName = entry.name.slice(1); // "@team" -> "team"
    const slotDir = path.join(dir, entry.name);

    // A slot page may live inside a route-group subdirectory of the slot
    // (e.g. @slot/(group)/page.tsx). Route groups are transparent in the URL,
    // so that page still represents the slot's root-level content.
    const pagePath = findSlotRootPage(slotDir, matcher);
    const defaultPath = findFile(slotDir, "default", matcher);
    const interceptingRoutes = discoverInterceptingRoutes(slotDir, dir, appDir, matcher);
    if (interceptingRoutes.length > 0) {
      const ownerDefaultPath = findFile(dir, "default", matcher);
      for (const intercept of interceptingRoutes) intercept.ownerDefaultPath = ownerDefaultPath;
    }
    const hasNestedPages = includeNestedOnlySlots && findSlotSubPages(slotDir, matcher).length > 0;

    // A slot with only nested pages still owns URL sub-routes. Keeping it in
    // the graph lets discoverSlotSubRoutes materialize shapes such as
    // `@slot/other/page.tsx` when the owner has no children page of its own.
    if (!pagePath && !defaultPath && interceptingRoutes.length === 0 && !hasNestedPages) continue;

    const ownerSegments = path
      .relative(appDir, dir)
      .split(path.sep)
      .filter((segment) => segment.length > 0);
    const ownerTreePath = createAppRouteGraphTreePath(ownerSegments, ownerSegments.length);

    const loadingEntries = findSlotLoadingEntries(slotDir, pagePath, matcher);
    slots.push({
      id: createAppRouteGraphSlotId(slotName, ownerTreePath),
      key: `${slotName}@${path.relative(appDir, slotDir)}`,
      name: slotName,
      ownerDir: slotDir,
      ownerTreePath,
      ownerTreePosition: ownerSegments.length,
      hasPage: pagePath !== null,
      pagePath,
      defaultPath,
      layoutPath: findFile(slotDir, "layout", matcher),
      ...resolveSlotConfigLayouts(slotDir, pagePath, matcher),
      loadingPath: findFile(slotDir, "loading", matcher),
      loadingPaths: loadingEntries.map((loading) => loading.path),
      loadingTreePositions: loadingEntries.map((loading) => loading.treePosition),
      errorPath: findFile(slotDir, "error", matcher),
      ...findSlotErrorFields(slotDir, pagePath, matcher),
      ...findSlotNotFoundFields(slotDir, pagePath, matcher),
      interceptingRoutes,
      layoutIndex: -1, // Will be set by discoverInheritedParallelSlots
      routeSegments: pagePath ? findSlotRootPageSegments(slotDir, pagePath) : null,
    });
  }

  return slots;
}

/**
 * The interception convention prefix patterns.
 * (.) — same level, (..) — one level up, (..)(..)" — two levels up, (...) — root
 */
const INTERCEPT_PATTERNS = [
  { prefix: "(...)", convention: "..." },
  { prefix: "(..)(..)", convention: "../.." },
  { prefix: "(..)", convention: ".." },
  { prefix: "(.)", convention: "." },
] as const;

/**
 * Check whether a directory name begins with an interception route marker.
 *
 * Matches the prefixes listed in {@link INTERCEPT_PATTERNS}: `(.)`, `(..)`,
 * `(...)`, `(..)(..)`. The marker is not a real URL segment, so the global
 * page/route scanner must skip these directories to avoid materialising
 * literal patterns like `/templates/(..)showcase`. Interception target
 * registration happens separately via {@link discoverInterceptingRoutes}.
 */
function isInterceptionMarkerDir(name: string): boolean {
  return matchInterceptConvention(name) !== null;
}

/**
 * Discover intercepting routes inside a parallel slot directory.
 *
 * Intercepting routes use conventions like (.)photo, (..)feed, (...), etc.
 * They intercept navigation to another route and render within the slot instead.
 *
 * @param slotDir - The parallel slot directory (e.g. app/feed/@modal)
 * @param routeDir - The directory of the route that owns this slot (e.g. app/feed)
 * @param appDir - The root app directory
 */
function discoverInterceptingRoutes(
  slotDir: string,
  routeDir: string,
  appDir: string,
  matcher: ValidFileMatcher,
): InterceptingRoute[] {
  if (!scanFsFor(matcher).exists(slotDir)) return [];

  const results: InterceptingRoute[] = [];

  // Recursively scan for page files inside intercepting directories
  scanForInterceptingPages(slotDir, slotDir, routeDir, appDir, results, matcher);

  return results;
}

/**
 * Discover sibling-style interception markers — interception marker directories
 * (e.g. `(..)showcase`, `(..)(..)hoge`) that are NOT wrapped inside an `@slot`
 * directory. Mutates each matching route's `siblingIntercepts` array.
 *
 * Sibling intercepts use the same conventions and target-computation logic as
 * slot intercepts, but their intercepting page replaces the full page response
 * (not a slot) during soft navigation.
 */
function discoverSiblingInterceptingRoutes(
  routes: AppRouteGraphRoute[],
  appDir: string,
  matcher: ValidFileMatcher,
): void {
  // Build a map from a route's "owner directory" to the routes it serves.
  // A route's owner directory is derived from its pagePath or its routePath.
  // Multiple routes may share a directory (e.g. catch-all + static page),
  // so we map dir → first matched route (any route in the directory will do).
  const routesByDir = new Map<string, AppRouteGraphRoute>();
  for (const route of routes) {
    const filePath = route.pagePath ?? route.routePath;
    if (!filePath) continue;
    const routeDir = path.dirname(filePath);
    if (!routesByDir.has(routeDir)) {
      routesByDir.set(routeDir, route);
    }
  }

  function walk(dir: string): void {
    let entries: readonly Dirent[];
    try {
      entries = readDirEntries(dir, matcher);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      // Skip private folders (_private convention)
      if (entry.name.startsWith("_")) continue;
      // Skip @slot subtrees — their markers are handled by the slot path
      if (entry.name.startsWith("@")) continue;

      const childDir = path.join(dir, entry.name);
      const marker = matchInterceptConvention(entry.name);

      if (marker) {
        // This is a sibling interception marker directory (no @slot wrapper).
        // Collect all intercept targets from the marker subtree.
        const restOfName = entry.name.slice(marker.prefix.length);
        const parentDir = dir; // directory that owns the marker (the "intercepting route" dir)
        const results: InterceptingRoute[] = [];
        collectInterceptingPages(
          childDir,
          childDir,
          marker.convention,
          restOfName,
          parentDir, // routeDir: the parent directory (no @slot between parent and marker)
          appDir,
          parentDir, // interceptParentDir: same as routeDir for sibling case
          null,
          results,
          matcher,
        );
        for (const ir of results) {
          ir.slotId = createAppRouteGraphSiblingInterceptSlotId(ir.sourceMatchPattern);
          ir.id = createAppRouteGraphInterceptionId(
            ir.slotId,
            ir.sourceMatchPattern,
            ir.targetPattern,
          );
          // Find the route that serves the parentDir. Fall back to scanning all
          // routes that live under parentDir (handles the case where the route
          // pattern is a catch-all like /templates/:catchAll+ rather than /templates).
          const owner = findOwnerRouteForDir(parentDir, appDir, routes, routesByDir);
          if (owner) {
            owner.siblingIntercepts.push(ir);
          }
        }
        // collectInterceptingPages already scanned the marker subtree; skip walk into it
        continue;
      }

      // Regular directory — keep walking for nested markers
      walk(childDir);
    }
  }

  walk(appDir);
}

/**
 * Find the best route to attach a sibling intercept to, given the directory
 * that contains the interception marker.
 *
 * 1. Exact hit: a route whose page/handler lives directly in `dir`.
 * 2. Subtree hit: shallowest route whose page lives anywhere under `dir`
 *    (handles catch-all routes like `/templates/:catchAll+`).
 * 3. Ancestor walk: walk up the directory tree toward `appDir` looking for
 *    any of the above. This handles the case where the marker directory has
 *    no sibling pages at all (e.g. `deep/path/(...)target` with no
 *    `deep/path/page.tsx`).
 *
 * Comparisons happen in forward-slash space — inputs go through `toSlash` so
 * callers still holding native-separator paths hit the `current === appDir`
 * termination instead of overshooting the app root.
 *
 * Exported for tests.
 */
export function findOwnerRouteForDir(
  dir: string,
  appDir: string,
  routes: readonly AppRouteGraphRoute[],
  routesByDir: Map<string, AppRouteGraphRoute>,
): AppRouteGraphRoute | null {
  const appRoot = toSlash(appDir);
  let current = toSlash(dir);
  while (true) {
    // Exact match: a route whose page/handler file lives directly in `current`
    const exact = routesByDir.get(current);
    if (exact) return exact;

    // Subtree match: a route whose page is somewhere under `current` — pick
    // the one with the fewest pattern parts (shallowest / least specific).
    const currentWithSep = current + "/";
    let best: AppRouteGraphRoute | null = null;
    for (const route of routes) {
      const filePath = route.pagePath ?? route.routePath;
      if (!filePath) continue;
      if (!toSlash(filePath).startsWith(currentWithSep)) continue;
      if (!best || route.patternParts.length < best.patternParts.length) {
        best = route;
      }
    }
    if (best) return best;

    // Stop if we've reached the app root
    if (current === appRoot) break;
    const parent = path.dirname(current);
    if (parent === current) break; // filesystem root safety guard
    current = parent;
  }
  return null;
}

/**
 * Recursively scan a directory tree for page.tsx files that are inside
 * intercepting route directories.
 */
function scanForInterceptingPages(
  currentDir: string,
  slotRootDir: string,
  routeDir: string,
  appDir: string,
  results: InterceptingRoute[],
  matcher: ValidFileMatcher,
  parentLoadingEntries: readonly { path: string; treePosition: number }[] = [],
  parentLayoutPaths: readonly string[] = [],
): void {
  const scanFs = scanFsFor(matcher);
  if (!scanFs.exists(currentDir)) return;

  const entries = scanFs.readDir(currentDir);

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // Skip private folders (prefixed with _)
    if (entry.name.startsWith("_")) continue;

    // Check if this directory name starts with an interception convention
    const interceptMatch = matchInterceptConvention(entry.name);
    const interceptDir = path.join(currentDir, entry.name);

    if (interceptMatch) {
      // This directory is the start of an intercepting route
      // e.g. "(.)photos" means intercept same-level "photos" route
      const restOfName = entry.name.slice(interceptMatch.prefix.length);

      // Find page files within this intercepting directory tree.
      // `currentDir` is the *parent* of the marker dir — used by
      // computeInterceptSourceMatchPattern to derive the intercepting-route
      // URL (the path that owns the slot containing the marker).
      collectInterceptingPages(
        interceptDir,
        interceptDir,
        interceptMatch.convention,
        restOfName,
        routeDir,
        appDir,
        currentDir,
        slotRootDir,
        results,
        matcher,
        // An intercepted slot replaces the slot's layout chain, so it keeps
        // the layouts of the slot segments above the marker.
        parentLayoutPaths,
        parentLoadingEntries,
        path.relative(slotRootDir, currentDir).split(path.sep).filter(Boolean).length,
      );
    } else {
      // Regular subdirectory — keep scanning for intercepting dirs
      const layout = findFile(interceptDir, "layout", matcher);
      const loading = findFile(interceptDir, "loading", matcher);
      const loadingEntries = loading
        ? [
            ...parentLoadingEntries,
            {
              path: loading,
              treePosition: path.relative(slotRootDir, interceptDir).split(path.sep).filter(Boolean)
                .length,
            },
          ]
        : parentLoadingEntries;
      scanForInterceptingPages(
        interceptDir,
        slotRootDir,
        routeDir,
        appDir,
        results,
        matcher,
        loadingEntries,
        layout ? [...parentLayoutPaths, layout] : parentLayoutPaths,
      );
    }
  }
}

/**
 * Match a directory name against interception convention prefixes.
 */
function matchInterceptConvention(name: string): { prefix: string; convention: string } | null {
  for (const pattern of INTERCEPT_PATTERNS) {
    if (name.startsWith(pattern.prefix)) {
      return pattern;
    }
  }
  return null;
}

/**
 * Collect page.tsx files inside an intercepting route directory tree
 * and compute their target URL patterns.
 */
/**
 * The slots each layout of an intercepting route renders beside the
 * intercepting page. Next.js renders an intercepting route like any route
 * tree: a layout that holds `@sidebar` and `@panel` gets both as props, the
 * page in its own slot and, in every other one, the page at the same path
 * below it or else its `default`. `children` is a slot only when the layout's
 * folder declares it, with a page, a `default` or a route below it
 * (vercel/next.js#97184), so a layout of named slots alone gets no `children`.
 * Ref: test/e2e/app-dir/interception-dynamic-segment ("should omit undeclared
 * children and preserve parent state").
 */
function resolveInterceptLayoutSlots(
  layoutPaths: readonly string[],
  page: string,
  matcher: ValidFileMatcher,
): { layoutPageSlots: string[]; layoutSlots: InterceptLayoutSlot[] } {
  const slots: InterceptLayoutSlot[] = [];
  const layoutPageSlots: string[] = [];
  const pageDir = path.dirname(page);
  for (const [layoutIndex, layoutPath] of layoutPaths.entries()) {
    const layoutDir = path.dirname(layoutPath);
    const relative = path.relative(layoutDir, pageDir).split(path.sep).filter(Boolean);
    const ownSlot = relative[0]?.startsWith("@") ? relative[0].slice(1) : "children";
    layoutPageSlots.push(ownSlot);
    // The path below the slot the page renders in, which every other slot
    // renders its own page at.
    const remainder = ownSlot === "children" ? relative : relative.slice(1);
    const slotDirs = readSubdirectories(layoutDir, matcher)
      .filter((name) => name.startsWith("@"))
      .map((name) => ({ dir: path.join(layoutDir, name), name: name.slice(1) }));
    if (ownSlot !== "children" && declaresChildren(layoutDir, matcher)) {
      slotDirs.push({ dir: layoutDir, name: "children" });
    }
    for (const slot of slotDirs) {
      if (slot.name === ownSlot) continue;
      const pageDirOfSlot = path.join(slot.dir, ...remainder);
      const slotPage = findFile(pageDirOfSlot, "page", matcher);
      const modulePath = slotPage ?? findFile(slot.dir, "default", matcher);
      if (!modulePath) continue;
      const segmentDirs = [slot.dir];
      if (slotPage) {
        let dir = slot.dir;
        for (const segment of remainder) {
          dir = path.join(dir, segment);
          segmentDirs.push(dir);
        }
      }
      const segments = segmentDirs
        // The children slot's root folder is the layout's own segment.
        .filter((dir) => !(slot.name === "children" && dir === layoutDir))
        .map((dir) => ({
          errorPath: findFile(dir, "error", matcher),
          layoutPath: findFile(dir, "layout", matcher),
          templatePath: findFile(dir, "template", matcher),
          loadingPath: findFile(dir, "loading", matcher),
          notFoundPath: findFile(dir, "not-found", matcher),
        }));
      slots.push({
        isDefault: slotPage === null,
        layoutIndex,
        modulePath,
        name: slot.name,
        segments,
      });
    }
  }
  return { layoutPageSlots, layoutSlots: slots };
}

/**
 * Whether a folder declares a `children` slot: a page or `default` of its
 * own, or an ordinary route folder below it (not `@slot`, private or
 * interception) that reaches a page or `default`, through deeper slots too.
 * A layout alone is only structure (vercel/next.js#97184).
 */
function declaresChildren(dir: string, matcher: ValidFileMatcher): boolean {
  if (findFile(dir, "page", matcher) || findFile(dir, "default", matcher)) return true;
  return readSubdirectories(dir, matcher).some(
    (name) =>
      !name.startsWith("@") &&
      !name.startsWith("_") &&
      !INTERCEPT_PATTERNS.some((pattern) => name.startsWith(pattern.prefix)) &&
      reachesPageOrDefault(path.join(dir, name), matcher),
  );
}

function reachesPageOrDefault(dir: string, matcher: ValidFileMatcher): boolean {
  if (findFile(dir, "page", matcher) || findFile(dir, "default", matcher)) return true;
  return readSubdirectories(dir, matcher).some(
    (name) =>
      !name.startsWith("_") &&
      !INTERCEPT_PATTERNS.some((pattern) => name.startsWith(pattern.prefix)) &&
      reachesPageOrDefault(path.join(dir, name), matcher),
  );
}

/**
 * The folders on a slot intercept's page path that hold the next `@slot` of
 * that path and declare `children`. Next.js's loader tree gives such a folder
 * a `children` parallel route whether or not it has a layout, and
 * `getSelectedLayoutSegmentPath` (shared/lib/segment.ts:36-69) walks into
 * `children` before any other slot, so the segments a layout above reads
 * follow `children` there. Without a layout the folder renders only
 * `children` (server/app-render/create-component-tree.tsx:780-793). Its
 * `children` renders the page at the intercepting page's path below the
 * `@slot`, or else a default (its own or the built-in one).
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/shared/lib/segment.ts
 */
function resolveInterceptBranchChildren(
  slotRootDir: string,
  page: string,
  matcher: ValidFileMatcher,
): InterceptBranchChildren[] {
  const directories = path
    .relative(slotRootDir, path.dirname(page))
    .split(path.sep)
    .filter(Boolean);
  const branchChildren: InterceptBranchChildren[] = [];
  for (const [depth, directory] of directories.entries()) {
    if (!directory.startsWith("@")) continue;
    const holder = path.join(slotRootDir, ...directories.slice(0, depth));
    if (!declaresChildren(holder, matcher)) continue;
    const childrenPage = findFile(
      path.join(holder, ...directories.slice(depth + 1)),
      "page",
      matcher,
    );
    branchChildren.push({ depth, isDefault: childrenPage === null });
  }
  return branchChildren;
}

function readSubdirectories(dir: string, matcher: ValidFileMatcher): string[] {
  const scanFs = scanFsFor(matcher);
  if (!scanFs.exists(dir)) return [];
  return scanFs
    .readDir(dir)
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function collectInterceptingPages(
  currentDir: string,
  interceptRoot: string,
  convention: string,
  interceptSegment: string,
  routeDir: string,
  appDir: string,
  /**
   * Filesystem directory that owns the slot containing the interception
   * marker — i.e. the parent of the marker dir. Used to derive the
   * intercepting-route URL pattern that gates `findIntercept` at request
   * time. With route groups and `@slot` segments stripped, this becomes
   * Next.js' `interceptingRoute`.
   */
  interceptParentDir: string,
  /** Named-slot root used as the not-found ancestry bound; null for slot-less siblings. */
  slotRootDir: string | null,
  results: InterceptingRoute[],
  matcher: ValidFileMatcher,
  parentLayoutPaths: readonly string[] = [],
  parentLoadingEntries: readonly { path: string; treePosition: number }[] = [],
  treePositionOffset = 0,
): void {
  const currentLayoutPath = findFile(currentDir, "layout", matcher);
  const layoutPaths = currentLayoutPath
    ? [...parentLayoutPaths, currentLayoutPath]
    : parentLayoutPaths;
  const currentLoadingPath = findFile(currentDir, "loading", matcher);
  const relativeCurrentDir = path.relative(interceptRoot, currentDir);
  const currentTreePosition =
    treePositionOffset +
    1 +
    (relativeCurrentDir ? relativeCurrentDir.split(path.sep).filter(Boolean).length : 0);
  const loadingEntries = currentLoadingPath
    ? [...parentLoadingEntries, { path: currentLoadingPath, treePosition: currentTreePosition }]
    : parentLoadingEntries;

  // Check for page.tsx in current directory
  const page = findFile(currentDir, "page", matcher);
  if (page) {
    const targetPattern = computeInterceptTarget(
      convention,
      interceptSegment,
      currentDir,
      interceptRoot,
      routeDir,
      appDir,
    );
    if (targetPattern) {
      const sourceMatchPattern = computeInterceptSourceMatchPattern(interceptParentDir, appDir);
      // Sibling interception branches start one segment above their root.
      const notFoundTreePositionOffset = slotRootDir ? 0 : 1;
      const notFoundFields = findSlotNotFoundFields(slotRootDir ?? interceptRoot, page, matcher);
      // Every error, forbidden and unauthorized boundary on the intercept's
      // branch, on the same positions as its not-found files: a slot
      // intercept's branch starts at its slot, a sibling's one position below
      // the source segment. Each catches errors inside its own segment's layout.
      const findInterceptBoundaries = (fileName: "error" | "forbidden" | "unauthorized") =>
        findSlotSegmentFileEntries(slotRootDir ?? interceptRoot, page, fileName, matcher).map(
          (entry) => ({
            path: entry.path,
            treePosition: entry.treePosition + notFoundTreePositionOffset,
          }),
        );
      const forbiddenBoundaries = findInterceptBoundaries("forbidden");
      const unauthorizedBoundaries = findInterceptBoundaries("unauthorized");
      const errorBoundaries = findInterceptBoundaries("error");
      const slotParentSegments = slotRootDir
        ? path.relative(slotRootDir, interceptParentDir).split(path.sep).filter(Boolean)
        : [];
      const branchSegments = [
        ...slotParentSegments,
        interceptSegment,
        ...path.relative(interceptRoot, path.dirname(page)).split(path.sep).filter(Boolean),
      ];
      results.push({
        branchSegments,
        convention,
        layoutPaths: [...layoutPaths],
        layoutSegments: layoutPaths.map((layoutPath) => {
          const layoutDir = path.dirname(layoutPath);
          if (
            slotRootDir &&
            layoutDir !== interceptRoot &&
            !layoutDir.startsWith(`${interceptRoot}${path.sep}`)
          ) {
            return path.relative(slotRootDir, layoutDir).split(path.sep).filter(Boolean);
          }
          const relativeDir = path.relative(interceptRoot, layoutDir);
          return [
            ...slotParentSegments,
            interceptSegment,
            ...relativeDir.split(path.sep).filter(Boolean),
          ];
        }),
        loadingPaths: loadingEntries.map((loading) => loading.path),
        loadingTreePositions: loadingEntries.map((loading) => loading.treePosition),
        notFoundBranchSegments: branchSegments,
        notFoundPath: notFoundFields.notFoundPath,
        notFoundTreePosition:
          notFoundFields.notFoundTreePosition == null
            ? null
            : notFoundFields.notFoundTreePosition + notFoundTreePositionOffset,
        notFoundPaths: notFoundFields.notFoundPaths,
        notFoundTreePositions: notFoundFields.notFoundTreePositions?.map(
          (treePosition) => treePosition + notFoundTreePositionOffset,
        ),
        forbiddenPath: forbiddenBoundaries.at(-1)?.path ?? null,
        forbiddenTreePosition: forbiddenBoundaries.at(-1)?.treePosition ?? null,
        forbiddenPaths: forbiddenBoundaries.map((boundary) => boundary.path),
        forbiddenTreePositions: forbiddenBoundaries.map((boundary) => boundary.treePosition),
        unauthorizedPath: unauthorizedBoundaries.at(-1)?.path ?? null,
        unauthorizedTreePosition: unauthorizedBoundaries.at(-1)?.treePosition ?? null,
        unauthorizedPaths: unauthorizedBoundaries.map((boundary) => boundary.path),
        unauthorizedTreePositions: unauthorizedBoundaries.map((boundary) => boundary.treePosition),
        errorPaths: errorBoundaries.map((boundary) => boundary.path),
        errorTreePositions: errorBoundaries.map((boundary) => boundary.treePosition),
        targetPattern: targetPattern.pattern,
        sourceMatchPattern,
        pagePath: page,
        sourcePageSegments: path.relative(appDir, path.dirname(page)).split("/").filter(Boolean),
        params: targetPattern.params,
        ...resolveInterceptLayoutSlots(layoutPaths, page, matcher),
        branchChildren: slotRootDir
          ? resolveInterceptBranchChildren(slotRootDir, page, matcher)
          : [],
      });
    }
  }

  // Recurse into subdirectories for nested intercepting routes
  const scanFs = scanFsFor(matcher);
  if (!scanFs.exists(currentDir)) return;
  const entries = scanFs.readDir(currentDir);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // Skip private folders (prefixed with _)
    if (entry.name.startsWith("_")) continue;
    collectInterceptingPages(
      path.join(currentDir, entry.name),
      interceptRoot,
      convention,
      interceptSegment,
      routeDir,
      appDir,
      interceptParentDir,
      slotRootDir,
      results,
      matcher,
      layoutPaths,
      loadingEntries,
      treePositionOffset,
    );
  }
}

/**
 * Compute the URL pattern for the *intercepting route* — the path that
 * owns the slot containing the interception marker. Route groups (`(name)`)
 * and parallel slots (`@slot`) are stripped because Next.js'
 * `normalizeAppPath` treats them as invisible in the URL.
 *
 * Mirrors Next.js' computation in `extractInterceptionRouteInformation`:
 * `interceptingRoute = normalizeAppPath(path.split(marker, 2)[0])`.
 *
 * Returns `/` for the app root.
 *
 * @see https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/router/utils/interception-routes.ts
 */
function computeInterceptSourceMatchPattern(interceptParentDir: string, appDir: string): string {
  const segments = path.relative(appDir, interceptParentDir).split(path.sep).filter(Boolean);
  const converted = convertSegmentsToRouteParts(segments);
  const urlSegments = converted
    ? converted.urlSegments
    : segments.filter((segment) => !isInvisibleSegment(segment));
  if (urlSegments.length === 0) return "/";
  return "/" + urlSegments.join("/");
}

// `isInvisibleSegment` (route groups, parallel slots, ".") is defined in the
// browser-safe ./utils module and re-exported here so existing import sites
// keep working without pulling node:path/node:fs into client bundles.
export { isInvisibleSegment };

/**
 * Compute the target URL pattern for an intercepting route.
 *
 * Interception conventions (..), (..)(..)" climb by *visible route segments*
 * (not filesystem directories). Route groups like (marketing) and parallel
 * slots like @modal are invisible and must be skipped when counting levels.
 *
 * - (.) same level: resolve relative to routeDir
 * - (..) one level up: climb 1 visible segment
 * - (..)(..) two levels up: climb 2 visible segments
 * - (...) root: resolve from appDir
 */
function computeInterceptTarget(
  convention: string,
  interceptSegment: string,
  currentDir: string,
  interceptRoot: string,
  routeDir: string,
  appDir: string,
): { pattern: string; params: string[] } | null {
  // Determine the base segments for target resolution.
  // We work on route segments (not filesystem paths) so that route groups
  // and parallel slots are properly skipped when climbing.
  const routeSegments = path.relative(appDir, routeDir).split(path.sep).filter(Boolean);

  let baseParts: string[];
  switch (convention) {
    case ".": {
      const interceptParentDir = path.dirname(interceptRoot);
      // Use raw filesystem segments here. Invisible segments (@slot, route
      // groups) and dynamic [param] syntax are resolved by the single
      // convertSegmentsToRouteParts call below; feeding already-converted
      // segments would drop dynamic ancestor params on the second pass.
      baseParts = path.relative(appDir, interceptParentDir).split(path.sep).filter(Boolean);
      break;
    }
    case "..":
    case "../..": {
      const levelsToClimb = convention === ".." ? 1 : 2;
      let climbed = 0;
      let cutIndex = routeSegments.length;
      while (cutIndex > 0 && climbed < levelsToClimb) {
        cutIndex--;
        if (!isInvisibleSegment(routeSegments[cutIndex])) {
          climbed++;
        }
      }
      if (climbed < levelsToClimb) {
        const interceptionRoute = formatInterceptionRoutePath(
          routeSegments,
          convention,
          interceptSegment,
          path.relative(interceptRoot, currentDir).split(path.sep).filter(Boolean),
        );
        if (convention === "..") {
          throw new Error(
            `Invalid interception route: ${interceptionRoute}. Cannot use (..) marker at the root level, use (.) instead.`,
          );
        }
        throw new Error(
          `Invalid interception route: ${interceptionRoute}. Cannot use (..)(..) marker at the root level or one level up.`,
        );
      }
      baseParts = routeSegments.slice(0, cutIndex);
      break;
    }
    case "...":
      baseParts = [];
      break;
    default:
      return null;
  }

  // Add the intercept segment and any nested path segments. Next.js resolves
  // only the first interception marker; later marker-shaped names remain part
  // of the intercepted route string.
  const nestedParts = path.relative(interceptRoot, currentDir).split(path.sep).filter(Boolean);
  const allSegments = [...baseParts, interceptSegment, ...nestedParts];

  const convertedTarget = convertSegmentsToRouteParts(allSegments);
  if (!convertedTarget) return null;

  const { urlSegments, params } = convertedTarget;

  const pattern = "/" + urlSegments.join("/");
  return { pattern: pattern === "/" ? "/" : pattern, params };
}

function formatInterceptionRoutePath(
  routeSegments: string[],
  convention: string,
  interceptSegment: string,
  nestedParts: string[],
): string {
  const marker = markerForInterceptionConvention(convention);
  const convertedRoute = convertSegmentsToRouteParts(routeSegments);
  const prefix = convertedRoute
    ? convertedRoute.urlSegments
    : routeSegments.filter((segment) => !isInvisibleSegment(segment));
  const routePath = [...prefix, `${marker}${interceptSegment}`, ...nestedParts]
    .filter(Boolean)
    .join("/");
  return routePath ? `/${routePath}` : "/";
}

function markerForInterceptionConvention(convention: string): string {
  switch (convention) {
    case ".":
      return "(.)";
    case "..":
      return "(..)";
    case "../..":
      return "(..)(..)";
    case "...":
      return "(...)";
    default:
      return "";
  }
}

/**
 * Scan-scoped cache of convention-file probes, keyed by the per-scan matcher
 * created in `buildAppRouteGraph`. A single scan walks the appDir→leaf chain
 * separately for every route (layouts, templates, errors, boundaries, slots),
 * so shared ancestor directories — the `app/` root above all — get re-probed
 * once per descendant route. The probe result is deterministic within one scan
 * (the filesystem does not change mid-build), so memoizing it removes the
 * dominant cross-route redundancy.
 *
 * Keyed by matcher so the cache lifetime is exactly one `buildAppRouteGraph`
 * call: the scan registers a fresh matcher clone, and the entry is unreachable
 * (and GC-eligible) once the scan returns. A fresh key per scan is also what
 * makes this concurrency-safe — overlapping builds never share probe state.
 */
const findFileProbeCache = new WeakMap<ValidFileMatcher, Map<string, string | null>>();

// The first `<name><extension>` in `dir`, in configured extension order, as
// `findFileWithExts` probes it, but answered from the scan's listing of `dir`
// (one read per folder) instead of one `existsSync` per extension. Page and
// route probes skip declaration files like the scanners do
// (`findRouteFileWithExts`); layouts and boundary files keep them (see
// `scanWithExtensions`).
function lookupFile(dir: string, name: string, matcher: ValidFileMatcher): string | null {
  const scanFs = scanFsFor(matcher);
  const skipDeclarations =
    (name === "page" || name === "route") && skipsDeclarationFiles(matcher.extensions);
  for (const ext of matcher.dottedExtensions) {
    if (skipDeclarations && ext.endsWith(".d.ts")) continue;
    if (scanFs.has(dir, name + ext)) return path.join(dir, name + ext);
  }
  return null;
}

/**
 * Find a file by name (without extension) in a directory, checking configured
 * pageExtensions. Memoizes through `findFileProbeCache` when the matcher has a
 * registered per-scan cache; otherwise falls back to a direct probe (identical
 * result). The `null` "not found" outcome is cached too, so repeated misses on
 * shared ancestors cost a single set of listing lookups per scan.
 */
function findFile(dir: string, name: string, matcher: ValidFileMatcher): string | null {
  const cache = findFileProbeCache.get(matcher);
  if (!cache) return lookupFile(dir, name, matcher);

  const key = `${dir}\0${name}`;
  // `lookupFile` returns `string | null`, so a stored miss reads back as
  // `null` (not `undefined`). Only a genuinely absent key yields `undefined`,
  // which is what distinguishes a cache miss from a cached not-found result.
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const result = lookupFile(dir, name, matcher);
  cache.set(key, result);
  return result;
}

/**
 * Convert filesystem path segments to URL route parts, skipping invisible segments
 * (route groups, @slots, ".") and converting dynamic segment syntax to Express-style
 * patterns (e.g. "[id]" → ":id", "[...slug]" → ":slug+").
 */
export function convertSegmentsToRouteParts(
  segments: readonly string[],
): { urlSegments: string[]; params: string[]; isDynamic: boolean } | null {
  const urlSegments: string[] = [];
  const params: string[] = [];
  let isDynamic = false;

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];

    if (isInvisibleSegment(segment)) continue;

    // Catch-all segments are only valid in terminal URL position.
    // Matches Next.js PARAMETER_PATTERN: any non-] chars inside brackets.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/router/utils/get-dynamic-param.ts
    const catchAllMatch = segment.match(/^\[\.\.\.([^\]]+)\]$/);
    if (catchAllMatch) {
      if (hasRemainingVisibleSegments(segments, i + 1)) return null;
      // Guard: names ending in + or * would collide with internal pattern
      // modifiers (:name+ catch-all, :name* optional-catch-all).
      if (catchAllMatch[1].endsWith("+") || catchAllMatch[1].endsWith("*")) return null;
      isDynamic = true;
      params.push(catchAllMatch[1]);
      urlSegments.push(`:${catchAllMatch[1]}+`);
      continue;
    }

    const optionalCatchAllMatch = segment.match(/^\[\[\.\.\.([^\]]+)\]\]$/);
    if (optionalCatchAllMatch) {
      if (hasRemainingVisibleSegments(segments, i + 1)) return null;
      if (optionalCatchAllMatch[1].endsWith("+") || optionalCatchAllMatch[1].endsWith("*"))
        return null;
      isDynamic = true;
      params.push(optionalCatchAllMatch[1]);
      urlSegments.push(`:${optionalCatchAllMatch[1]}*`);
      continue;
    }

    const dynamicMatch = segment.match(/^\[([^\]]+)\]$/);
    if (dynamicMatch) {
      if (dynamicMatch[1].endsWith("+") || dynamicMatch[1].endsWith("*")) return null;
      isDynamic = true;
      params.push(dynamicMatch[1]);
      urlSegments.push(`:${dynamicMatch[1]}`);
      continue;
    }

    urlSegments.push(decodeRouteSegment(segment));
  }

  return { urlSegments, params, isDynamic };
}

function hasRemainingVisibleSegments(segments: readonly string[], startIndex: number): boolean {
  for (let i = startIndex; i < segments.length; i++) {
    if (!isInvisibleSegment(segments[i])) return true;
  }
  return false;
}

function joinRoutePattern(basePattern: string, subPath: string): string {
  if (!subPath) return basePattern;
  return basePattern === "/" ? `/${subPath}` : `${basePattern}/${subPath}`;
}

/**
 * Returns the unique static sibling segment names at each dynamic URL level
 * of the matched route. Mirrors Next.js's `getStaticSiblingSegments` from
 * the next-app-loader: for `/products/[id]` with a sibling route at
 * `/products/sale`, the dynamic `[id]` segment has `staticSiblings: ['sale']`.
 *
 * The returned list flattens siblings across all dynamic positions and is
 * intended for the RSC payload — the client router uses it to determine if
 * a cached dynamic-route prefetch can be reused when navigating to a static
 * sibling URL.
 *
 * Ported from Next.js: packages/next/src/build/webpack/loaders/next-app-loader/index.ts
 * (getStaticSiblingSegments).
 *
 * Route group segments and parallel-route slot segments are part of the
 * filesystem tree but not the URL namespace — sibling computation is done on
 * the URL-level `patternParts`, so they are correctly transparent here.
 */
export function computeAppRouteStaticSiblings(
  allRoutes: readonly { patternParts?: readonly string[] | null }[],
  matchedRoute: { patternParts?: readonly string[] | null },
): string[] {
  const siblings = new Set<string>();
  const parts = matchedRoute.patternParts;
  if (!parts) return [];

  for (let level = 0; level < parts.length; level++) {
    const segmentAtLevel = parts[level];
    // Only compute siblings for dynamic segments (`:id`, `:rest+`, `:rest*`).
    if (!segmentAtLevel.startsWith(":")) continue;

    for (const otherRoute of allRoutes) {
      const otherParts = otherRoute.patternParts;
      if (!otherParts || otherParts.length <= level) continue;

      // Parent prefix (segments before `level`) must match exactly. We
      // intentionally do not normalize dynamic-to-dynamic equivalence here:
      // siblings are only collected when the prefix is literally the same,
      // matching Next.js's path-string comparison.
      let prefixMatches = true;
      for (let i = 0; i < level; i++) {
        if (parts[i] !== otherParts[i]) {
          prefixMatches = false;
          break;
        }
      }
      if (!prefixMatches) continue;

      const otherSegmentAtLevel = otherParts[level];
      if (otherSegmentAtLevel === segmentAtLevel) continue;
      // Only collect static siblings.
      if (otherSegmentAtLevel.startsWith(":")) continue;

      siblings.add(otherSegmentAtLevel);
    }
  }

  return Array.from(siblings);
}

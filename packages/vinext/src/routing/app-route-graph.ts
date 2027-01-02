/**
 * App Router route graph construction.
 *
 * Scans app/ directories and materializes route metadata before the request-time
 * matcher consumes it. Keep request matching and cache ownership in app-router.ts.
 */
import path, { toSlash } from "pathslash";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { decodeRouteSegment, isInvisibleSegment, sortRoutes } from "./utils.js";
import {
  findFileWithExts,
  findRouteFileWithExts,
  scanWithExtensions,
  type ValidFileMatcher,
} from "./file-matcher.js";
import { validateRoutePatterns } from "./route-validation.js";
import { compareFolderNames, compareStrings } from "../utils/compare.js";
import { createAppRouteGraphInterceptionId } from "./app-route-ids.js";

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
  /**
   * Set when `pagePath` is the folder's `default` file, rendered as the
   * children of a layout-only route: not a page entry. Next.js's loader tree
   * holds it as a `__DEFAULT__` segment.
   */
  pageIsDefault?: true;
  /** Absolute file path to the route handler (route.ts) */
  routePath: string | null;
  /**
   * The route has no page of its own, and with the legacy
   * `experimental.explicitParallelRouteChildren: false` its children slot
   * renders Next.js's built-in parallel route default, which calls notFound().
   */
  usesBuiltinChildrenDefault?: true;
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
  isDynamic: boolean;
  paramNames: readonly string[];
  rootParamNames: readonly string[];
  rootBoundaryId: RootBoundaryId | null;
  pageId: string | null;
  routeHandlerId: string | null;
  layoutIds: readonly string[];
  templateIds: readonly string[];
  slotIds: readonly string[];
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

function createAppRouteGraphLayoutId(treePath: string): string {
  return `layout:${treePath}`;
}

function createAppRouteGraphTemplateId(treePath: string): string {
  return `template:${treePath}`;
}

function createAppRouteGraphSlotId(slotName: string, ownerTreePath: string): string {
  return `slot:${slotName}:${ownerTreePath}`;
}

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
  return `root-boundary:${treePath}`;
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
      isDynamic: route.isDynamic,
      paramNames: [...route.params],
      rootParamNames: [...route.rootParamNames],
      rootBoundaryId: route.ids.rootBoundary,
      pageId: route.ids.page,
      routeHandlerId: route.ids.routeHandler,
      layoutIds: [...route.ids.layouts],
      templateIds: [...route.ids.templates],
      slotIds: route.parallelSlots.map((slot) => slot.id).sort(compareStableStrings),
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

export type AppRouteGraphOptions = {
  /**
   * Next.js strict route matching: omit route matchers that can't construct a
   * complete parallel route tree. On by default, as in Next.js; off with
   * `deprecated.looseRouteMatching` (see `ResolvedNextConfig`).
   */
  strictRouteMatching?: boolean;
  /**
   * Next.js `experimental.explicitParallelRouteChildren` (default `true`).
   * `false` restores the legacy synthetic children slot on every layout with
   * parallel slots, and turns strict route matching off.
   */
  explicitParallelRouteChildren?: boolean;
};

/**
 * Page files strict route matching leaves outside every complete matcher, and
 * the matchers whose slots can't render the same URLs. Next.js reports these
 * as `UnmatchedAppPagesError` and `IncompatibleParallelRouteSlotsError`
 * (routing/route-matching-errors.ts). Empty with loose route matching.
 */
export type AppRouteMatchingIssues = {
  /** Absolute page file paths, sorted by app path. */
  unmatchedAppPages: string[];
  incompatibleParallelRouteSlots: Array<{
    /** Absolute path of the layout that owns the slots. */
    layoutFile: string;
    /** The matcher, as Next.js names it (`/literal-dynamic/[id]`). */
    route: string;
    /** Slots with neither a page nor a default for it, sorted. */
    missingSlots: string[];
  }>;
};

export type BuiltAppRouteGraph = {
  routes: AppRouteGraphRoute[];
  routeManifest: RouteManifest;
  routeMatchingIssues: AppRouteMatchingIssues;
};

/**
 * The filesystem scan behind a route graph, before strict route matching.
 * One scan serves both matching modes (`finishAppRouteGraph`), so typegen's
 * loose graph and the plugin's strict one don't scan app/ twice.
 */
export type AppRouteScan = {
  readonly appDir: string;
  /** The per-scan matcher clone that keys this scan's probe memo. */
  readonly matcher: ValidFileMatcher;
  /** Routes in discovery order. Never mutated after the scan. */
  readonly routes: readonly AppRouteGraphRoute[];
  readonly ghostParentRoutes: readonly AppRouteGraphRoute[];
  /** Page app paths outside @slot folders (`blog/page`). */
  readonly allAppPaths: ReadonlySet<string>;
  /** Absolute page and default files by app path. */
  readonly appPathFiles: ReadonlyMap<string, string>;
};

/**
 * Build the App Router route graph by scanning `appDir`.
 */
export async function buildAppRouteGraph(
  appDir: string,
  matcher: ValidFileMatcher,
  options: AppRouteGraphOptions = {},
): Promise<BuiltAppRouteGraph> {
  return finishAppRouteGraph(await scanAppRouteGraph(appDir, matcher), options);
}

/**
 * Scan `appDir` for the routes of the App Router route graph.
 */
export async function scanAppRouteGraph(
  appDir: string,
  matcher: ValidFileMatcher,
): Promise<AppRouteScan> {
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

  const excludeDir = (name: string) =>
    (name.startsWith("@") && name !== "@children") ||
    name.startsWith("_") ||
    isInterceptionMarkerDir(name);

  // Page and default files as app paths (`blog/@slot/default`) for strict
  // route matching below: the pages outside @slot folders from this scan, then
  // the pages and defaults inside them.
  const allAppPaths = new Set<string>();
  const appPathFiles = new Map<string, string>();

  // Process page files in a single pass
  // Use function form of exclude for Node < 22.14 compatibility (string arrays require >= 22.14)
  for await (const file of scanWithExtensions(
    "**/page",
    appDir,
    scanMatcher.extensions,
    excludeDir,
  )) {
    const dir = path.dirname(file);
    const appPath = dir === "." ? "page" : `${dir}/page`;
    allAppPaths.add(appPath);
    appPathFiles.set(appPath, path.join(appDir, file));
    const route = fileToAppRoute(file, appDir, "page", scanMatcher);
    if (route) routes.push(route);
  }

  // Process route handler files (API routes) in a single pass
  for await (const file of scanWithExtensions(
    "**/route",
    appDir,
    scanMatcher.extensions,
    excludeDir,
  )) {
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
  // Layouts resolve through `findFileWithExts` everywhere else (see
  // `discoverLayouts`), so declaration files stay layout candidates here too.
  for await (const file of scanWithExtensions(
    "**/layout",
    appDir,
    scanMatcher.extensions,
    excludeDir,
    { keepDeclarationFiles: true },
  )) {
    const dir = path.dirname(file);
    const routeDir = dir === "." ? appDir : path.join(appDir, dir);
    if (!hasParallelSlotDirectory(routeDir)) continue;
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
  const slotSubRoutes = discoverSlotSubRoutes(routes, appDir, scanMatcher, ghostParentRoutes);
  routes.push(...slotSubRoutes);

  // Discover sibling-style interception markers (markers not inside an @slot directory).
  discoverSiblingInterceptingRoutes(routes, appDir, scanMatcher);

  validatePageRouteConflicts(routes, appDir);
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

  return { appDir, matcher: scanMatcher, routes, ghostParentRoutes, allAppPaths, appPathFiles };
}

/**
 * Build a route graph from a scan, with strict or loose route matching, and
 * with or without the legacy synthetic children slot. The scan is left as it
 * was, so it can serve the other modes too.
 */
export async function finishAppRouteGraph(
  scan: AppRouteScan,
  options: AppRouteGraphOptions = {},
): Promise<BuiltAppRouteGraph> {
  const explicitParallelRouteChildren = options.explicitParallelRouteChildren ?? true;
  const { routes, routeMatchingIssues } = !explicitParallelRouteChildren
    ? {
        // A route without a page exists only through its named slots. The
        // legacy children slot of its layout is still there, and nothing fills
        // it, so it renders the built-in default (next-app-loader
        // resolveParallelSegments). The legacy flag turns strict matching off.
        routes: scan.routes.map((route) =>
          !route.pagePath && !route.routePath && route.parallelSlots.length > 0
            ? { ...route, usesBuiltinChildrenDefault: true as const }
            : route,
        ),
        routeMatchingIssues: emptyRouteMatchingIssues(),
      }
    : (options.strictRouteMatching ?? true)
      ? await applyStrictRouteMatching(scan)
      : { routes: [...scan.routes], routeMatchingIssues: emptyRouteMatchingIssues() };

  // Sort: static routes first, then dynamic, then catch-all
  sortRoutes(routes);

  return { routes, routeManifest: createRouteManifest(routes), routeMatchingIssues };
}

function emptyRouteMatchingIssues(): AppRouteMatchingIssues {
  return { unmatchedAppPages: [], incompatibleParallelRouteSlots: [] };
}

function hasParallelSlotDirectory(dir: string): boolean {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some(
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
 * A layout level with parallel slots, keyed by its folders from app/. As in
 * Next.js, it has a `children` slot only when an ordinary branch below it
 * reaches a page or default, so layouts alone never make one.
 */
type ParallelRouteLevel = {
  parentSegments: string[];
  namedSlots: Set<string>;
  hasChildrenSlot: boolean;
};

type ParallelRouteTopology = {
  /** Every page and default file as its app path, e.g. `blog/@slot/default`. */
  allAppPaths: Set<string>;
  /**
   * Page app paths by the URL pattern they render at, outside interception
   * routes, as Next.js groups them into one matcher (including pages that
   * fill a slot's own nested slot, which the route graph doesn't model).
   */
  pagesByPattern: Map<string, string[]>;
  /**
   * Required catch-all pages, outside interception routes, deepest app path
   * first, with the URL base Next.js's `normalizeCatchAllRoutes` matches
   * against (`/blog/` for `blog/@slot/[...slug]/page`, `/` at the root).
   */
  catchAllPages: Array<{ appPath: string; basePath: string }>;
  /** Levels by their folders from app/ joined with `/`. */
  levelsByParent: Map<string, ParallelRouteLevel>;
};

/**
 * Calls `visit` with each folder prefix of an app path's segments, joined
 * with `/` (`""` for app/ itself), and the segment right below it.
 */
function forEachAppPathPrefix(
  segments: readonly string[],
  visit: (parentKey: string, segmentBelow: string, depth: number) => void,
): void {
  let parentKey = "";
  for (let i = 0; i < segments.length; i++) {
    visit(parentKey, segments[i], i);
    parentKey = i === 0 ? segments[0] : `${parentKey}/${segments[i]}`;
  }
}

/**
 * Adds the page and default files under the routes' slot folders (nested
 * slots included) to `allAppPaths`. Only slot folders are walked: the page
 * scan has the pages outside them, and a level's children default is probed
 * in `collectParallelRouteTopology`. Apps without parallel slots walk nothing.
 */
async function addSlotAppPaths(
  allAppPaths: Set<string>,
  appPathFiles: Map<string, string>,
  routes: readonly AppRouteGraphRoute[],
  appDir: string,
  matcher: ValidFileMatcher,
): Promise<void> {
  const slotDirs = new Set<string>();
  for (const route of routes) {
    for (const slot of route.parallelSlots) slotDirs.add(slot.ownerDir);
  }
  for (const slotDir of slotDirs) {
    // A slot folder inside another one is walked with it.
    let ancestor = path.dirname(slotDir);
    let nested = false;
    while (ancestor.length > appDir.length && !nested) {
      nested = slotDirs.has(ancestor);
      ancestor = path.dirname(ancestor);
    }
    if (nested) continue;

    const slotAppDir = path.relative(appDir, slotDir);
    for await (const file of scanWithExtensions(
      "**/{page,default}",
      slotDir,
      matcher.extensions,
      (name) => name.startsWith("_"),
    )) {
      const dir = path.dirname(file);
      const stem = path.basename(file).startsWith("page.") ? "page" : "default";
      const appPath = dir === "." ? `${slotAppDir}/${stem}` : `${slotAppDir}/${dir}/${stem}`;
      allAppPaths.add(appPath);
      appPathFiles.set(appPath, path.join(slotDir, file));
    }
  }
}

/**
 * Ported from Next.js `createParallelRouteTopology` and
 * `collectParallelRouteLevels`
 * (packages/next/src/server/lib/router-utils/normalize-catchall-routes.ts),
 * with levels indexed by their folders instead of scanned for each path.
 */
function collectParallelRouteTopology(
  allAppPaths: Set<string>,
  appDir: string,
  matcher: ValidFileMatcher,
): ParallelRouteTopology {
  const levelsByParent = new Map<string, ParallelRouteLevel>();
  const pagesByPattern = new Map<string, string[]>();
  const catchAllPages: Array<{ appPath: string; basePath: string; depth: number }> = [];
  const splitAppPaths = [...allAppPaths].map((appPath) => appPath.split("/"));
  for (const segments of splitAppPaths) {
    forEachAppPathPrefix(segments, (parentKey, segment) => {
      if (!isMatchableSlot(segment)) return;
      let level = levelsByParent.get(parentKey);
      if (!level) {
        level = {
          parentSegments: parentKey ? parentKey.split("/") : [],
          namedSlots: new Set(),
          hasChildrenSlot: false,
        };
        levelsByParent.set(parentKey, level);
      }
      level.namedSlots.add(segment);
    });

    const dirSegments = segments.slice(0, -1);
    if (segments.at(-1) !== "page" || dirSegments.some(isInterceptionMarkerDir)) continue;
    const url = convertSegmentsToRouteParts(dirSegments);
    if (!url) continue;
    const pattern = `/${url.urlSegments.join("/")}`;
    const appPath = segments.join("/");
    const pages = pagesByPattern.get(pattern);
    if (pages) pages.push(appPath);
    else pagesByPattern.set(pattern, [appPath]);
    const last = url.urlSegments.at(-1);
    if (last?.startsWith(":") && last.endsWith("+")) {
      const base = url.urlSegments.slice(0, -1);
      catchAllPages.push({
        appPath,
        basePath: base.length > 0 ? `/${base.join("/")}/` : "/",
        depth: segments.length,
      });
    }
  }
  // Next.js sorts the app paths it scans (recursiveReadDir's
  // `pathnames.sort()`), then by `split("/").length` with a stable sort, so
  // equally deep catch-alls go in app path order.
  catchAllPages.sort(
    (left, right) => right.depth - left.depth || compareStrings(left.appPath, right.appPath),
  );
  if (levelsByParent.size > 0) {
    // A level's own default.tsx is its children default. The page scan
    // doesn't list defaults outside slot folders, so probe for it.
    for (const level of levelsByParent.values()) {
      if (findFile(path.join(appDir, ...level.parentSegments), "default", matcher)) {
        const defaultAppPath = getDefaultAppPath(level.parentSegments, "children");
        allAppPaths.add(defaultAppPath);
        splitAppPaths.push(defaultAppPath.split("/"));
      }
      // The slot scan only walks slot folders a route has; the slots below an
      // interception marker outside them are probed here.
      for (const slot of level.namedSlots) {
        const defaultAppPath = getDefaultAppPath(level.parentSegments, slot);
        if (
          !allAppPaths.has(defaultAppPath) &&
          findFile(path.join(appDir, ...level.parentSegments, slot), "default", matcher)
        ) {
          allAppPaths.add(defaultAppPath);
        }
      }
    }
    for (const segments of splitAppPaths) {
      forEachAppPathPrefix(segments, (parentKey, segment) => {
        const level = levelsByParent.get(parentKey);
        if (level && !isMatchableSlot(segment)) level.hasChildrenSlot = true;
      });
    }
    // Next.js counts every page and default file outside the level's named
    // slots, including a deeper default and pages in interception folders,
    // which the scans above don't list. Walk only the levels still without a
    // children slot, and stop at the first such file.
    for (const level of levelsByParent.values()) {
      if (
        !level.hasChildrenSlot &&
        hasChildrenBranchPageOrDefault(path.join(appDir, ...level.parentSegments), matcher, true)
      ) {
        level.hasChildrenSlot = true;
      }
    }
  }

  return { allAppPaths, pagesByPattern, catchAllPages, levelsByParent };
}

/**
 * Next.js strict route matching. A matcher that can't construct every slot at
 * a layout level it passes through (a slot with neither a page for its URL
 * nor a default, which Next.js fills with a built-in default that always
 * calls notFound()) is omitted, so the URL falls through to another route or
 * the root not-found. Page files no complete matcher keeps, and complete-less
 * matchers without a catch-all, are reported as Next.js reports them.
 *
 * Ported from Next.js `normalizeCatchAllRoutes` with `strictRouteMatching`
 * (packages/next/src/server/lib/router-utils/normalize-catchall-routes.ts):
 * `pruneUnrenderableCatchAllRoutes`, then
 * `findIncompatibleParallelRouteSlotsWithTopology` on what is left, then
 * `pruneUnrenderableRoutes`, and the page files left in no matcher.
 *
 * Matchers are grouped as Next.js groups them. An ordinary matcher has the
 * pages at its URL pattern plus the required catch-alls
 * `normalizeCatchAllRoutes` adds to it, never other pages the route graph
 * lets fill a slot (such as `@slot/[id]` at `/specific`). Interception pages
 * are grouped by app path with route groups and slots left out and the marker
 * kept, with no catch-alls added.
 */
async function applyStrictRouteMatching(
  scan: AppRouteScan,
): Promise<{ routes: AppRouteGraphRoute[]; routeMatchingIssues: AppRouteMatchingIssues }> {
  const { appDir, matcher } = scan;
  const allAppPaths = new Set(scan.allAppPaths);
  const appPathFiles = new Map(scan.appPathFiles);
  await addSlotAppPaths(
    allAppPaths,
    appPathFiles,
    [...scan.routes, ...scan.ghostParentRoutes],
    appDir,
    matcher,
  );
  const intercepts = scan.routes.flatMap((route) => [
    ...route.parallelSlots.flatMap((slot) => slot.interceptingRoutes),
    ...route.siblingIntercepts,
  ]);
  for (const intercept of intercepts) {
    const appPath = toPageAppPath(intercept.pagePath, appDir);
    allAppPaths.add(appPath);
    appPathFiles.set(appPath, intercept.pagePath);
  }
  const topology = collectParallelRouteTopology(allAppPaths, appDir, matcher);
  if (topology.levelsByParent.size === 0) {
    return { routes: [...scan.routes], routeMatchingIssues: emptyRouteMatchingIssues() };
  }

  // Ordinary matchers by URL pattern, including any page route pattern with
  // no page file of its own, so every page route is checked.
  const ordinaryMatchers = new Map<string, string[]>();
  for (const pattern of new Set([
    ...topology.pagesByPattern.keys(),
    ...scan.routes.filter((route) => !route.routePath).map((route) => route.pattern),
  ])) {
    ordinaryMatchers.set(pattern, matchOrdinaryAppPaths(pattern, topology));
  }
  // Interception matchers, each page with its file.
  const interceptMatchers = new Map<string, Map<string, string>>();
  for (const { pagePath } of intercepts) {
    const appPath = toPageAppPath(pagePath, appDir);
    const key = appPath
      .split("/")
      .slice(0, -1)
      .filter((segment) => !isInvisibleSegment(segment))
      .join("/");
    const pages = interceptMatchers.get(key) ?? new Map<string, string>();
    pages.set(appPath, pagePath);
    interceptMatchers.set(key, pages);
  }
  const matchers = [
    ...[...ordinaryMatchers].map(([pattern, appPaths]) => ({
      pattern,
      interception: false,
      appPaths,
    })),
    ...[...interceptMatchers.values()].map((pages) => ({
      pattern: null,
      interception: true,
      appPaths: [...pages.keys()],
    })),
  ];

  // A catch-all's matcher is pruned when a slot beside it, at a level the
  // catch-all passes through, has neither a page nor a default.
  const pruned = new Set<(typeof matchers)[number]>();
  for (const candidate of matchers) {
    if (
      candidate.appPaths.some(
        (appPath) =>
          isCatchAllAppPath(appPath) &&
          findMissingSlots(candidate.appPaths, topology, { levelPaths: [appPath] }).length > 0,
      )
    ) {
      pruned.add(candidate);
    }
  }
  // The ordinary matchers left that still miss a slot can't render the same
  // URLs in every slot. Interception levels aren't retained here.
  const incompatibleParallelRouteSlots: AppRouteMatchingIssues["incompatibleParallelRouteSlots"] =
    [];
  for (const candidate of matchers) {
    if (candidate.interception || pruned.has(candidate) || candidate.appPaths.length === 0) {
      continue;
    }
    for (const { parentSegments, missingSlots } of findMissingSlots(candidate.appPaths, topology, {
      retainInterceptionSiblings: false,
    })) {
      const layoutDir = path.join(appDir, ...parentSegments);
      incompatibleParallelRouteSlots.push({
        layoutFile: findFile(layoutDir, "layout", matcher) ?? path.join(layoutDir, "layout"),
        route: toNextRouteName(candidate.appPaths[0]),
        missingSlots,
      });
    }
  }
  for (const candidate of matchers) {
    if (!pruned.has(candidate) && findMissingSlots(candidate.appPaths, topology).length > 0) {
      pruned.add(candidate);
    }
  }

  const keptAppPaths = new Set<string>();
  const prunedPatterns = new Set<string>();
  const prunedInterceptPagePaths = new Set<string>();
  for (const candidate of matchers) {
    if (!pruned.has(candidate)) {
      for (const appPath of candidate.appPaths) keptAppPaths.add(appPath);
    } else if (candidate.pattern !== null) {
      prunedPatterns.add(candidate.pattern);
    } else {
      for (const appPath of candidate.appPaths) {
        prunedInterceptPagePaths.add(appPathFiles.get(appPath)!);
      }
    }
  }
  // Only pages the route graph groups into a matcher are reported: a page it
  // can't place keeps vinext's previous behaviour.
  const matchedPageAppPaths = new Set(
    matchers
      .flatMap((candidate) => candidate.appPaths)
      .filter((appPath) => appPathFiles.has(appPath)),
  );
  const unmatchedAppPages = [...matchedPageAppPaths]
    .filter((appPath) => !keptAppPaths.has(appPath))
    .sort()
    .map((appPath) => appPathFiles.get(appPath)!);

  const isKept = (intercept: InterceptingRoute) =>
    !prunedInterceptPagePaths.has(intercept.pagePath);
  const routes: AppRouteGraphRoute[] = [];
  for (const route of scan.routes) {
    if (!route.routePath && prunedPatterns.has(route.pattern)) continue;
    // A pruned interception matcher's pages don't intercept a client
    // navigation. Copy the route so the scan keeps them for loose matching.
    if (
      prunedInterceptPagePaths.size > 0 &&
      (route.siblingIntercepts.some((intercept) => !isKept(intercept)) ||
        route.parallelSlots.some((slot) =>
          slot.interceptingRoutes.some((intercept) => !isKept(intercept)),
        ))
    ) {
      routes.push({
        ...route,
        parallelSlots: route.parallelSlots.map((slot) => ({
          ...slot,
          interceptingRoutes: slot.interceptingRoutes.filter(isKept),
        })),
        siblingIntercepts: route.siblingIntercepts.filter(isKept),
      });
      continue;
    }
    routes.push(route);
  }

  return { routes, routeMatchingIssues: { unmatchedAppPages, incompatibleParallelRouteSlots } };
}

/**
 * The page app paths Next.js puts in the ordinary matcher at `pattern`: the
 * pages at that URL pattern, then, as `normalizeCatchAllRoutes` does, the
 * first catch-all whose base the pattern starts with for each slot that has
 * no page yet.
 */
function matchOrdinaryAppPaths(
  pattern: string,
  { pagesByPattern, catchAllPages }: ParallelRouteTopology,
): string[] {
  const matchedAppPaths = [...(pagesByPattern.get(pattern) ?? [])];
  for (const { appPath, basePath } of catchAllPages) {
    if (
      basePath !== pattern &&
      pattern.startsWith(basePath) &&
      !matchedAppPaths.some((matched) => hasMatchedSlots(matched, appPath))
    ) {
      matchedAppPaths.push(appPath);
    }
  }
  return matchedAppPaths;
}

/**
 * The slots a matcher's pages leave with neither a page nor a default, at
 * each layout level that a page in `levelPaths` (all the matcher's pages by
 * default) passes through. Unless `retainInterceptionSiblings` is false, as
 * in Next.js, a level at or above such a page's interception marker is
 * skipped: the client keeps the slots there, and only the slots below the
 * marker are rendered.
 *
 * Ported from Next.js `hasIncompleteParallelRoute`,
 * `pruneUnrenderableCatchAllRoutes` and
 * `findIncompatibleParallelRouteSlotsWithTopology`
 * (packages/next/src/server/lib/router-utils/normalize-catchall-routes.ts).
 */
function findMissingSlots(
  matchedAppPaths: readonly string[],
  { allAppPaths, levelsByParent }: Pick<ParallelRouteTopology, "allAppPaths" | "levelsByParent">,
  {
    levelPaths = matchedAppPaths,
    retainInterceptionSiblings = true,
  }: { levelPaths?: readonly string[]; retainInterceptionSiblings?: boolean } = {},
): Array<{ parentSegments: string[]; missingSlots: string[] }> {
  // The slots each level the pages pass through has a page in.
  const matchedSlotsByLevel = new Map<string, Set<string>>();
  for (const appPath of matchedAppPaths) {
    forEachAppPathPrefix(appPath.split("/"), (parentKey, segment) => {
      if (!levelsByParent.has(parentKey)) return;
      const slot = isMatchableSlot(segment) ? segment : "children";
      const matchedSlots = matchedSlotsByLevel.get(parentKey);
      if (matchedSlots) matchedSlots.add(slot);
      else matchedSlotsByLevel.set(parentKey, new Set([slot]));
    });
  }
  const checkedLevels = new Set<string>();
  const retainedLevels = new Set<string>();
  for (const appPath of levelPaths) {
    const segments = appPath.split("/");
    const markerIndex = retainInterceptionSiblings
      ? segments.slice(0, -1).findIndex(isInterceptionMarkerDir)
      : -1;
    forEachAppPathPrefix(segments, (parentKey, _segment, depth) => {
      if (!levelsByParent.has(parentKey)) return;
      checkedLevels.add(parentKey);
      if (markerIndex !== -1 && depth <= markerIndex) retainedLevels.add(parentKey);
    });
  }

  const missing: Array<{ parentSegments: string[]; missingSlots: string[] }> = [];
  for (const parentKey of checkedLevels) {
    const level = levelsByParent.get(parentKey)!;
    if (retainedLevels.has(parentKey)) continue;
    const matchedSlots = matchedSlotsByLevel.get(parentKey);
    const slots = level.hasChildrenSlot ? ["children", ...level.namedSlots] : [...level.namedSlots];
    const missingSlots = slots.filter(
      (slot) =>
        !matchedSlots?.has(slot) && !allAppPaths.has(getDefaultAppPath(level.parentSegments, slot)),
    );
    if (missingSlots.length > 0) {
      missing.push({ parentSegments: level.parentSegments, missingSlots: missingSlots.sort() });
    }
  }
  return missing;
}

/** Next.js's `isCatchAll`: required and optional catch-alls. */
function isCatchAllAppPath(appPath: string): boolean {
  return appPath.includes("[...");
}

/**
 * A matcher's name as Next.js gives it (`normalizeAppPath`): the page's app
 * path without route groups, slots or the `page` file, e.g.
 * `/literal-dynamic/[id]`.
 */
function toNextRouteName(appPath: string): string {
  const segments = appPath
    .split("/")
    .slice(0, -1)
    .filter((segment) => !isInvisibleSegment(segment));
  return `/${segments.join("/")}`;
}

/** A page file as its app path from app/, e.g. `blog/@modal/(.)photo/page`. */
function toPageAppPath(pagePath: string, appDir: string): string {
  return [...path.relative(appDir, path.dirname(pagePath)).split(path.sep), "page"]
    .filter(Boolean)
    .join("/");
}

/**
 * Whether a page or default file sits below `dir` outside its named slots
 * (`@children` and deeper slots count), skipping private `_` folders as
 * Next.js's `collectAppFiles` does.
 */
function hasChildrenBranchPageOrDefault(
  dir: string,
  matcher: ValidFileMatcher,
  isLevel: boolean,
): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (
      entry.isFile() &&
      (matcher.isAppDefaultFile(entry.name) ||
        (matcher.isAppRouterPage(entry.name) && !matcher.isAppRouterRoute(entry.name)))
    ) {
      return true;
    }
  }
  for (const entry of entries) {
    if (
      entry.isDirectory() &&
      !entry.name.startsWith("_") &&
      !(isLevel && isMatchableSlot(entry.name)) &&
      hasChildrenBranchPageOrDefault(path.join(dir, entry.name), matcher, false)
    ) {
      return true;
    }
  }
  return false;
}

function getDefaultAppPath(parent: readonly string[], slot: string): string {
  return (slot === "children" ? [...parent, "default"] : [...parent, slot, "default"]).join("/");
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
  appDir: string,
  matcher: ValidFileMatcher,
  ghostParents: readonly AppRouteGraphRoute[] = [],
): AppRouteGraphRoute[] {
  const syntheticRoutes: AppRouteGraphRoute[] = [];

  // O(1) lookup for existing routes by pattern — avoids O(n) routes.find() per sub-path per parent.
  // Updated as new synthetic routes are pushed so that later parents can see earlier synthetic entries.
  const routesByPattern = new Map<string, AppRoute>(routes.map((r) => [r.pattern, r]));

  const applySlotSubPages = (route: AppRoute, slotPages: Map<string, SlotSubPage>): void => {
    route.parallelSlots = route.parallelSlots.map((slot) => {
      const slotPage = slotPages.get(slot.key);
      if (slotPage !== undefined) {
        const subPage = slotPage.pagePath;
        const configLayoutPaths = findSlotConfigLayoutPaths(slot.ownerDir, subPage, matcher);
        return withSlotLoadingEntries(
          {
            ...slot,
            pagePath: subPage,
            configLayoutPaths,
            configLayoutTreePositions: findSlotConfigLayoutTreePositions(
              slot.ownerDir,
              configLayoutPaths,
            ),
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
      if (!fs.existsSync(slotDir)) continue;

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

    if (subPathMap.size === 0) continue;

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
    if (parentRoute.pagePath) {
      parentRoute.childrenSlot = {
        id: childrenSlotId,
        ownerTreePath: childrenOwnerTreePath,
        state: "active",
      };
    }
    for (const route of routes) {
      if (!route.pagePath || route === parentRoute) continue;
      const relativePageDir = path.relative(parentPageDir, path.dirname(route.pagePath));
      if (
        relativePageDir === "" ||
        relativePageDir === ".." ||
        relativePageDir.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativePageDir)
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

    // A slot with only nested pages, the parent's own or an ancestor's, is left
    // out of the parent route when none covers the parent's URL, but its
    // catch-all can still cover a sub-route below it, as Next.js normalizes
    // catch-alls against every matcher: @sidebar/content/[...slug] fills
    // /content/foo, made by a sibling @left/content/foo or a child layout's
    // content/@left/foo, though it doesn't cover the parent's URL.
    const parentSlotKeys = new Set(parentRoute.parallelSlots.map((slot) => slot.key));
    const unmatchedNestedOnlySlots = discoverInheritedParallelSlots(
      parentRoute.routeSegments,
      appDir,
      parentPageDir,
      matcher,
      true,
      true,
    ).filter((slot) => !parentSlotKeys.has(slot.key));
    const candidateSlots = [...parentRoute.parallelSlots, ...unmatchedNestedOnlySlots];

    for (const { rawSegments, converted: convertedSubRoute, slotPages } of subPathMap.values()) {
      const {
        urlSegments: urlParts,
        params: subParams,
        isDynamic: subIsDynamic,
      } = convertedSubRoute;

      const subUrlPath = urlParts.join("/");
      const pattern = joinRoutePattern(parentRoute.pattern, subUrlPath);

      const existingRoute = routesByPattern.get(pattern);
      if (existingRoute) {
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
      const hasStructuralConflict = Array.from(routesByPattern.values()).some((r) =>
        patternsStructurallyEquivalent(r.patternParts, syntheticParts),
      );
      if (hasStructuralConflict) continue;

      // A slot's `@children` folder is a level of that slot, not of the route's
      // children branch (Next.js app_structure.rs inserts it under the slot).
      const routeSegments = [
        ...parentRoute.routeSegments,
        ...rawSegments.filter((segment) => segment !== "@children"),
      ];

      // A slot with no page at exactly this sub-path still matches it through
      // a page at the same URL elsewhere in the slot, or a catch-all whose
      // base path the URL is below. Next.js adds only those catch-alls to
      // other matchers (normalize-catchall-routes.ts), never a dynamic or
      // optional catch-all page, whether the slot is an ancestor's
      // (@sidebar/[...slug] for content/@left/[...slug], from
      // test/e2e/app-dir/explicit-parallel-route-children-detection) or a
      // sibling of the slot that made this route (@catchall/[...slug] for
      // @specific/foo, from test/e2e/app-dir/parallel-routes-pruned-matchers).
      // It tries catch-alls deepest app path first, and skips one whose named
      // slots match a page already in the matcher (`hasMatchedSlots`): an
      // outer @team/[...slug] stays out when an inner settings/@team/member
      // page made this route.
      const matchedAppPaths = [...slotPages.values()].map(({ pagePath }) =>
        toSlash(path.relative(appDir, pagePath)),
      );
      const mirrors = new Map<string, { ownerSegments: string[]; mirror: MirroredSlotPage }>();
      const catchAllMirrors: Array<{ key: string; appPath: string }> = [];
      for (const slot of candidateSlots) {
        if (slotPages.has(slot.key)) continue;
        const ownerToParent = path
          .relative(path.dirname(slot.ownerDir), parentPageDir)
          .split(path.sep)
          .filter(Boolean);
        const ownerSegments = parentRoute.routeSegments.slice(
          0,
          parentRoute.routeSegments.length - ownerToParent.length,
        );
        const segmentsBelow = [...ownerToParent, ...rawSegments];
        const mirror = findMirroredSlotPage(slot.ownerDir, segmentsBelow, matcher, "catch-all");
        if (!mirror) continue;
        const appPath = toSlash(path.relative(appDir, mirror.pagePath));
        const routeParts = convertSegmentsToRouteParts(segmentsBelow)?.urlSegments ?? [];
        const isExact =
          mirror.slotUrlSegments.length === routeParts.length &&
          mirror.slotUrlSegments.every((part, index) => part === routeParts[index]);
        if (isExact) matchedAppPaths.push(appPath);
        else catchAllMirrors.push({ key: slot.key, appPath });
        mirrors.set(slot.key, { ownerSegments, mirror });
      }
      // Next.js sorts the app paths it scans (recursiveReadDir's
      // `pathnames.sort()`) before its stable depth sort, so equally deep
      // catch-alls go in app path order.
      catchAllMirrors.sort(
        (left, right) =>
          right.appPath.split("/").length - left.appPath.split("/").length ||
          compareStrings(left.appPath, right.appPath),
      );
      for (const { key, appPath } of catchAllMirrors) {
        if (matchedAppPaths.some((matched) => hasMatchedSlots(matched, appPath))) {
          mirrors.delete(key);
        } else {
          matchedAppPaths.push(appPath);
        }
      }

      // Build parallel slots for this sub-route: matching slots get the sub-page,
      // the others the page chosen above or null pagePath (rendering falls back
      // to defaultPath)
      const subSlots: AppRouteGraphParallelSlot[] = [
        ...parentRoute.parallelSlots,
        ...unmatchedNestedOnlySlots.filter((slot) => mirrors.has(slot.key)),
      ].map((slot) => {
        const slotPage = slotPages.get(slot.key);
        if (!slotPage) {
          const inherited = mirrors.get(slot.key);
          return slotWithMirror(
            slot,
            inherited?.ownerSegments ?? [],
            inherited?.mirror ?? null,
            matcher,
          );
        }
        const subPage = slotPage.pagePath;
        const configLayoutPaths = findSlotConfigLayoutPaths(slot.ownerDir, subPage, matcher);
        return withSlotLoadingEntries(
          {
            ...slot,
            pagePath: subPage,
            configLayoutPaths,
            configLayoutTreePositions: findSlotConfigLayoutTreePositions(
              slot.ownerDir,
              configLayoutPaths,
            ),
            routeSegments: toSlotRouteSegments(slotPage.rawSegments),
          },
          subPage,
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
      syntheticRoutes.push(newRoute);
      routesByPattern.set(pattern, newRoute);
    }
  }

  return syntheticRoutes;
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

// Per-scan memo of raw directory reads (withFileTypes). Inherited parallel-slot
// discovery walks every ancestor directory of a route and reads it with
// `fs.readdirSync` to look for `@slot` directories; because routes share
// ancestors, the same directory is otherwise read once per descendant route
// (super-linear: a route dir with N siblings is read O(N) times across the
// scan). Keyed by the per-scan matcher clone (like `findSlotSubPagesCache`
// below) so it is scoped to a single scan and collected afterwards — no
// cross-scan pollution in long-lived dev servers.
const dirEntriesCache = new WeakMap<ValidFileMatcher, Map<string, fs.Dirent[]>>();

function readDirEntriesCached(dir: string, matcher: ValidFileMatcher): fs.Dirent[] {
  let perMatcher = dirEntriesCache.get(matcher);
  if (!perMatcher) {
    perMatcher = new Map();
    dirEntriesCache.set(matcher, perMatcher);
  }
  let entries = perMatcher.get(dir);
  if (entries === undefined) {
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // Only a *missing* directory is an expected empty result — this replaces
      // the prior `fs.existsSync(dir)` guard, and caching [] keeps a known-absent
      // dir from being re-probed for every descendant route. Any other fault
      // (EACCES, EMFILE/ENFILE, …) is real: rethrow it like the original
      // unguarded `readdirSync` did, rather than silently caching an empty
      // listing that would drop routes/slots for the rest of the scan.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      entries = [];
    }
    perMatcher.set(dir, entries);
  }
  return entries;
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
    if (!fs.existsSync(dir)) return;
    // Sorted in Turbopack's folder order so the first page found for a URL
    // doesn't depend on the filesystem's listing order. Turbopack also takes
    // the first route group by name: @team/(a)/members over @team/(b)/members.
    const subDirs = fs
      .readdirSync(dir, { withFileTypes: true })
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
): { path: string; treePosition: number }[] {
  return findSlotSegmentFileEntries(slotDir, pagePath, "loading", matcher);
}

/** Find a convention file in each directory from the slot root to the page, outermost first. */
function findSlotSegmentFileEntries(
  slotDir: string,
  pagePath: string | null,
  fileName: string,
  matcher: ValidFileMatcher,
): { path: string; treePosition: number }[] {
  const pageDir = pagePath ? path.dirname(pagePath) : slotDir;
  if (pageDir !== slotDir && !pageDir.startsWith(`${slotDir}${path.sep}`)) return [];

  const relativeDir = path.relative(slotDir, pageDir);
  const segments = relativeDir ? relativeDir.split(path.sep).filter(Boolean) : [];
  const entries: { path: string; treePosition: number }[] = [];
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
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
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
    ...(!pagePath && effectivePagePath ? { pageIsDefault: true as const } : {}),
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
 *
 * An ancestor slot with only nested pages is left out when none of them
 * mirrors the route, unless `keepUnmatchedNestedOnlySlots` is set, which keeps
 * it without a page for a slot sub-route below the route to fill.
 */
function discoverInheritedParallelSlots(
  segments: string[],
  appDir: string,
  routeDir: string,
  matcher: ValidFileMatcher,
  includeNestedOnlySlots = false,
  keepUnmatchedNestedOnlySlots = false,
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
        const inheritedSlot = inheritSlotFromMirror(
          { ...slot, layoutIndex: slotLayoutIdx },
          segments.slice(0, segmentIndex),
          segmentsBelow,
          matcher,
        );
        const isNestedOnlySlot =
          !slot.hasPage && !slot.defaultPath && slot.interceptingRoutes.length === 0;
        if (isNestedOnlySlot && !inheritedSlot.pagePath && !keepUnmatchedNestedOnlySlots) continue;
        slotMap.set(slot.key, inheritedSlot);
      }
    }
  }

  return Array.from(slotMap.values());
}

/**
 * An ancestor's slot as a descendant route inherits it: the slot's page is the
 * sub-page that mirrors the route's segments below the slot's owner
 * (`findMirroredSlotPage`), or none, so it renders its default. The slot's own
 * root page belongs to the owner's route, never the descendant's.
 *
 * `ownerSegments` are the route's raw segments down to the directory that
 * owns the slot, and `segmentsBelow` the rest of them. `mode` is the
 * `findMirroredSlotPage` mode.
 */
function inheritSlotFromMirror(
  slot: AppRouteGraphParallelSlot,
  ownerSegments: readonly string[],
  segmentsBelow: readonly string[],
  matcher: ValidFileMatcher,
  mode: SlotMirrorMode = "compatible",
): AppRouteGraphParallelSlot {
  return slotWithMirror(
    slot,
    ownerSegments,
    findMirroredSlotPage(slot.ownerDir, segmentsBelow, matcher, mode),
    matcher,
  );
}

/** A slot filled with a mirrored page, or unmatched (falling back to its default) without one. */
function slotWithMirror(
  slot: AppRouteGraphParallelSlot,
  ownerSegments: readonly string[],
  mirror: MirroredSlotPage | null,
  matcher: ValidFileMatcher,
): AppRouteGraphParallelSlot {
  let slotPatternParts: string[] | undefined;
  let slotParamNames: string[] | undefined;
  if (mirror) {
    const ownerUrl = convertSegmentsToRouteParts(ownerSegments);
    slotPatternParts = [...(ownerUrl?.urlSegments ?? []), ...mirror.slotUrlSegments];
    slotParamNames = [...(ownerUrl?.params ?? []), ...mirror.slotParamNames];
  }
  const configLayoutPaths = findSlotConfigLayoutPaths(
    slot.ownerDir,
    mirror?.pagePath ?? null,
    matcher,
  );
  return withSlotLoadingEntries(
    {
      ...slot,
      pagePath: mirror?.pagePath ?? null,
      configLayoutPaths,
      configLayoutTreePositions: findSlotConfigLayoutTreePositions(
        slot.ownerDir,
        configLayoutPaths,
      ),
      routeSegments: mirror ? toSlotRouteSegments(mirror.segments) : null,
      slotPatternParts,
      slotParamNames,
      // defaultPath, loadingPath, errorPath, interceptingRoutes remain
    },
    mirror?.pagePath ?? null,
    matcher,
  );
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
/**
 * How `findMirroredSlotPage` matches a slot page to a route's URL:
 * - `compatible`: any pattern-compatible page (slot `[name]` for route `[id]`,
 *   or a catch-all that covers the route), as real routes inherit slots.
 * - `catch-all`: only a page at the same URL pattern, or a required catch-all
 *   whose base path is a proper prefix of it, as Next.js's
 *   `normalizeCatchAllRoutes` adds pages to the matchers made from other
 *   slots' pages. Dynamic and optional catch-all pages stay out.
 */
type SlotMirrorMode = "compatible" | "catch-all";

type MirroredSlotPage = {
  pagePath: string;
  segments: string[];
  slotUrlSegments: string[];
  slotParamNames: string[];
};

function findMirroredSlotPage(
  slotDir: string,
  segmentsBelow: readonly string[],
  matcher: ValidFileMatcher,
  mode: SlotMirrorMode = "compatible",
): MirroredSlotPage | null {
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
    const score =
      mode === "compatible"
        ? patternsCompatible(slotUrl.urlSegments, routeUrl.urlSegments)
          ? scoreSlotPattern(slotUrl.urlSegments)
          : null
        : scoreCatchAllPropagation(slotUrl.urlSegments, routeUrl.urlSegments, slotSegments.length);
    if (score === null) continue;
    // Next.js tries equally deep catch-alls in its sorted scan's order
    // (recursiveReadDir's `pathnames.sort()`), not this scan's folder order,
    // which puts @children first: @right/(g)/[...b] before
    // @right/@children/[...a].
    const winsTie =
      mode === "catch-all" &&
      best !== null &&
      score === best.score &&
      score !== Number.MAX_SAFE_INTEGER &&
      compareStrings(
        toSlash(path.relative(slotDir, pagePath)),
        toSlash(path.relative(slotDir, best.pagePath)),
      ) < 0;
    if (!best || score > best.score || winsTie) {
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

/**
 * Whether Next.js's `normalizeCatchAllRoutes` puts a slot page in the matcher
 * for `routeParts`, and how it ranks when it does: a page at the same URL
 * pattern always (one matcher), or a required catch-all whose base path (the
 * parts before it, compared as they are, param names included) is a proper
 * prefix of the route. Next.js tries catch-alls deepest file path first
 * (`appPath.split("/").length`, route groups and `@children` included) and
 * the first one that fits fills the slot, so `rawDepth` (the page's segments
 * below the slot directory) ranks them, ties going in app path order
 * (`findMirroredSlotPage`). Next.js
 * leaves optional catch-alls and dynamic pages out
 * (packages/next/src/server/lib/router-utils/normalize-catchall-routes.ts).
 */
function scoreCatchAllPropagation(
  slotParts: readonly string[],
  routeParts: readonly string[],
  rawDepth: number,
): number | null {
  if (
    slotParts.length === routeParts.length &&
    slotParts.every((part, index) => part === routeParts[index])
  ) {
    return Number.MAX_SAFE_INTEGER;
  }
  const last = slotParts.at(-1);
  if (last === undefined || !isCatchAllPart(last, "+")) return null;
  const base = slotParts.slice(0, -1);
  if (routeParts.length <= base.length) return null;
  return base.every((part, index) => part === routeParts[index]) ? rawDepth : null;
}

/** Whether two app paths pass through the same named slots, in order (Next.js `hasMatchedSlots`). */
function hasMatchedSlots(left: string, right: string): boolean {
  const leftSlots = left.split("/").filter(isMatchableSlot);
  const rightSlots = right.split("/").filter(isMatchableSlot);
  return (
    leftSlots.length === rightSlots.length &&
    leftSlots.every((slot, index) => slot === rightSlots[index])
  );
}

/** A named slot folder. `@children` is the children slot itself. */
function isMatchableSlot(segment: string): boolean {
  return segment.startsWith("@") && segment !== "@children";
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
  const subDirs = readDirEntriesCached(slotDir, matcher)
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
 * The segments of a slot's root page. A root page inside an `@children`
 * folder keeps that level as its `(__SLOT__)` segment, as for sub-pages. Route
 * groups alone stay out, so useSelectedLayoutSegment() returns null for them.
 */
function findSlotRootPageSegments(slotDir: string, pagePath: string): string[] {
  const relativeDir = path.relative(slotDir, path.dirname(pagePath));
  const segments = relativeDir ? relativeDir.split(path.sep) : [];
  return segments.includes("@children") ? toSlotRouteSegments(segments) : [];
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
  const entries = readDirEntriesCached(dir, matcher);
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

    const configLayoutPaths = findSlotConfigLayoutPaths(slotDir, pagePath, matcher);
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
      configLayoutPaths,
      configLayoutTreePositions: findSlotConfigLayoutTreePositions(slotDir, configLayoutPaths),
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
  if (!fs.existsSync(slotDir)) return [];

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
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // An unreadable directory has no routes.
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
  if (!fs.existsSync(currentDir)) return;

  const entries = fs.readdirSync(currentDir, { withFileTypes: true });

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
      });
    }
  }

  // Recurse into subdirectories for nested intercepting routes
  if (!fs.existsSync(currentDir)) return;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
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

// Page and route probes skip declaration files like the scanners do; layouts
// and boundary files keep them (see `scanWithExtensions`).
function lookupFile(dir: string, name: string, matcher: ValidFileMatcher): string | null {
  return name === "page" || name === "route"
    ? findRouteFileWithExts(dir, name, matcher)
    : findFileWithExts(dir, name, matcher);
}

/**
 * Find a file by name (without extension) in a directory, checking configured
 * pageExtensions. Memoizes through `findFileProbeCache` when the matcher has a
 * registered per-scan cache; otherwise falls back to a direct probe (identical
 * result). The `null` "not found" outcome is cached too, so repeated misses on
 * shared ancestors cost a single set of `existsSync` calls per scan.
 */
function findFile(dir: string, name: string, matcher: ValidFileMatcher): string | null {
  const cache = findFileProbeCache.get(matcher);
  if (!cache) return lookupFile(dir, name, matcher);

  const key = `${dir}\0${name}`;
  // `findFileWithExts` returns `string | null`, so a stored miss reads back as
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

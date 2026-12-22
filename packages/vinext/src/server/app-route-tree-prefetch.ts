import {
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  NEXTJS_DEPLOYMENT_ID_HEADER,
  RSC_HEADER,
  NEXT_ROUTER_PREFETCH_HEADER,
} from "./headers.js";
import {
  VINEXT_RSC_CONTENT_TYPE,
  VINEXT_RSC_VARY_HEADER,
  applyRscCompatibilityIdHeader,
} from "./app-rsc-cache-busting.js";
import { getDeploymentId } from "../utils/deployment-id.js";

const SUBTREE_HAS_PARTIAL_PREFETCHING = 0b10;
const PARENT_INLINED_INTO_SELF = 0b100000;
const INLINED_INTO_CHILD = 0b1000000;
const HEAD_INLINED_INTO_SELF = 0b10000000;
const HEAD_OUTLINED = 0b100000000;
const PREFETCH_DISABLED = 0b10000000000;

const PAGE_SEGMENT = "__PAGE__";
const SLOT_SEGMENT = "(__SLOT__)";
const SEGMENT_INLINE_SIZE = 1;
const SEGMENT_OUTLINE_SIZE = 4096;
const DEFAULT_SEGMENT_INLINE_THRESHOLD = 2048;
const HEAD_INLINE_SIZE = 1;
const DEFAULT_MAX_INLINE_BUNDLE_SIZE = 10240;
const NEXT_DID_POSTPONE_HEADER = "x-nextjs-postponed";

type DynamicParamTypeShort = "d" | "c" | "oc";

type TreePrefetchParam = {
  type: DynamicParamTypeShort;
  key: null;
  siblings: readonly string[] | null;
};

type AppRouteTreePrefetchSlot = {
  configLayouts?: readonly unknown[] | null;
  configLayoutTreePositions?: readonly number[] | null;
  default?: unknown;
  layout?: unknown;
  layoutIndex?: number;
  name: string;
  /** Route segments from the root to the folder that owns the slot. */
  ownerTreePosition?: number | null;
  page?: unknown;
  /**
   * The folders from the slot root to its active page, route groups and
   * `@children` included: the coordinates of configLayoutTreePositions.
   */
  pageDirectorySegments?: readonly string[] | null;
  routeSegments?: readonly string[] | null;
};

export type AppRouteTreePrefetchRoute = {
  /** Set on a slot sub-route; `"default"` when its children render a default. */
  childrenSlot?: { state: string } | null;
  layoutTreePositions?: readonly number[];
  layouts?: readonly unknown[];
  page?: unknown;
  /** Set when the page is a layout-only route's default. */
  pageIsDefault?: boolean;
  routeSegments: readonly string[];
  slots?: Readonly<Record<string, AppRouteTreePrefetchSlot>> | null;
};

export type TreePrefetch = {
  name: string;
  param: TreePrefetchParam | null;
  prefetchHints: number;
  slots: null | Record<string, TreePrefetch>;
};

type RouteTreePrefetchResponseOptions = {
  buildId?: string | null;
  deploymentId?: string;
  prefetchInlining?: PrefetchInliningConfig;
};

export type PrefetchInliningConfig =
  | false
  | {
      maxBundleSize: number;
      maxSize: number;
    };

type ResolvedPrefetchInliningConfig = Exclude<PrefetchInliningConfig, false>;

type MutableTreePrefetch = TreePrefetch & {
  /**
   * A default rendered in place of a page. Next.js's loader tree holds it as
   * a `__DEFAULT__` segment, never a page, so it can't take the head.
   */
  isDefault?: true;
  prefetchSize: number | null;
  slots: null | Record<string, MutableTreePrefetch>;
};

export function isRouteTreePrefetchRequest(request: Request): boolean {
  return (
    request.headers.get(RSC_HEADER) === "1" &&
    request.headers.get(NEXT_ROUTER_PREFETCH_HEADER) === "1" &&
    request.headers.get(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER) === "/_tree"
  );
}

/**
 * `configModule` is the module whose segment config sets the node's hints:
 * the layout or page, never a parallel route's default, as Next.js reads only
 * `layout` or `page` (computeSegmentPrefetchHints).
 */
function createNode(
  segment: string,
  module: unknown,
  configModule: unknown = module,
): MutableTreePrefetch {
  const { name, param } = routeTreeSegment(segment);
  const measuredSize = estimatePrefetchSize(module);
  const virtualSegmentSize =
    (module === null || module === undefined) && segment !== PAGE_SEGMENT
      ? SEGMENT_INLINE_SIZE
      : null;
  return {
    name,
    param,
    prefetchSize: measuredSize ?? virtualSegmentSize,
    prefetchHints: segmentConfigPrefetchHints(configModule),
    slots: null,
  };
}

/**
 * Hints that come from the segment's own module config.
 *
 * Ported from Next.js: computeSegmentPrefetchHints in
 * packages/next/src/server/app-render/create-transport-tree-from-loader-tree.ts.
 * `prefetch = "force-disabled"` marks this segment only; its descendants
 * prefetch normally. `"partial"` sets SubtreeHasPartialPrefetching, which
 * propagateSubtreeHints carries up to every ancestor. vinext's client still
 * prefetches such a route statically, like `"auto"`.
 */
function segmentConfigPrefetchHints(module: unknown): number {
  if (typeof module !== "object" || module === null) return 0;
  const prefetch = (module as { prefetch?: unknown }).prefetch;
  if (prefetch === "force-disabled") return PREFETCH_DISABLED;
  if (prefetch === "partial") return SUBTREE_HAS_PARTIAL_PREFETCHING;
  return 0;
}

/**
 * Fold each child's subtree bits into its parent. Ported from Next.js:
 * propagateSubtreeBits in packages/next/src/shared/lib/app-router-types.ts.
 */
function propagateSubtreeHints(node: MutableTreePrefetch): void {
  for (const child of Object.values(node.slots ?? {})) {
    propagateSubtreeHints(child);
    node.prefetchHints |= child.prefetchHints & SUBTREE_HAS_PARTIAL_PREFETCHING;
  }
}

function createPageNode(
  module: unknown,
  configModule: unknown,
  isDefault: boolean,
): MutableTreePrefetch {
  const node = createNode(PAGE_SEGMENT, module, configModule);
  if (isDefault) node.isDefault = true;
  return node;
}

function ensureSlots(node: MutableTreePrefetch): Record<string, MutableTreePrefetch> {
  if (node.slots === null) {
    node.slots = {};
  }
  return node.slots;
}

function addChild(node: MutableTreePrefetch, key: string, child: MutableTreePrefetch): void {
  ensureSlots(node)[key] = child;
}

function routeTreeSegment(segment: string): { name: string; param: TreePrefetchParam | null } {
  if (segment.startsWith(":")) {
    const rest = segment.slice(1);
    if (rest.endsWith("+")) {
      return dynamicRouteTreeSegment(rest.slice(0, -1), "c");
    }
    if (rest.endsWith("*")) {
      return dynamicRouteTreeSegment(rest.slice(0, -1), "oc");
    }
    return dynamicRouteTreeSegment(rest, "d");
  }
  if (segment.startsWith("[[...") && segment.endsWith("]]")) {
    return dynamicRouteTreeSegment(segment.slice(5, -2), "oc");
  }
  if (segment.startsWith("[...") && segment.endsWith("]")) {
    return dynamicRouteTreeSegment(segment.slice(4, -1), "c");
  }
  if (segment.startsWith("[") && segment.endsWith("]")) {
    return dynamicRouteTreeSegment(segment.slice(1, -1), "d");
  }
  return { name: segment, param: null };
}

function dynamicRouteTreeSegment(
  name: string,
  type: DynamicParamTypeShort,
): { name: string; param: TreePrefetchParam } {
  return {
    name,
    param: {
      key: null,
      // Next.js emits segment-local static siblings on each loader-tree dynamic
      // segment. Vinext currently only has the flattened full-RSC-payload list,
      // so route-tree prefetches leave this unknown until segment-local route
      // metadata exists.
      siblings: null,
      type,
    },
  };
}

function explicitPrefetchSize(module: unknown): number | null {
  if (typeof module !== "object" || module === null) return null;
  // Vinext-only escape hatch for tests and applications that want to tune the
  // heuristic route-tree inlining estimate without rendering user components.
  // Next.js measures the prerendered segment payload instead.
  const value = (module as { prefetchSize?: unknown }).prefetchSize;
  if (value === "large") return SEGMENT_OUTLINE_SIZE;
  if (value === "small") return SEGMENT_INLINE_SIZE;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function estimatePrefetchSize(module: unknown): number | null {
  const explicitSize = explicitPrefetchSize(module);
  if (explicitSize !== null) return explicitSize;

  if (typeof module !== "object" || module === null) return null;
  const Component = (module as { default?: unknown }).default;
  return typeof Component === "function" ? SEGMENT_INLINE_SIZE : null;
}

function layoutModuleByTreePosition(route: AppRouteTreePrefetchRoute): Map<number, unknown> {
  const layouts = route.layouts ?? [];
  const positions = route.layoutTreePositions ?? [];
  const byPosition = new Map<number, unknown>();
  for (const [index, position] of positions.entries()) {
    byPosition.set(position, layouts[index]);
  }
  return byPosition;
}

function modulesByTreePosition(
  modules: readonly unknown[] | null | undefined,
  positions: readonly number[] | null | undefined,
): Map<number, unknown> {
  const byPosition = new Map<number, unknown>();
  for (const [index, position] of (positions ?? []).entries()) {
    byPosition.set(position, modules?.[index]);
  }
  return byPosition;
}

async function buildTree(route: AppRouteTreePrefetchRoute): Promise<MutableTreePrefetch> {
  const layoutsByPosition = layoutModuleByTreePosition(route);
  const root = createNode("", layoutsByPosition.get(0));
  const nodesByPosition = new Map<number, MutableTreePrefetch>([[0, root]]);
  let current = root;

  for (const [index, segment] of route.routeSegments.entries()) {
    const position = index + 1;
    const child = createNode(segment, layoutsByPosition.get(position));
    addChild(current, "children", child);
    nodesByPosition.set(position, child);
    current = child;
  }

  // A slot sub-route's children render a default, or nothing at all when
  // unmatched (Next.js's builtin default), a layout-only route renders its
  // folder's default, and a layout-only slot owner has no page module: none
  // of them is a page.
  const childrenIsDefault =
    route.page === null ||
    route.page === undefined ||
    route.pageIsDefault === true ||
    route.childrenSlot?.state === "default" ||
    route.childrenSlot?.state === "unmatched";
  addChild(
    current,
    "children",
    createPageNode(route.page, childrenIsDefault ? null : route.page, childrenIsDefault),
  );

  for (const slot of Object.values(route.slots ?? {})) {
    // The slot hangs from the segment of the folder that owns it, which may
    // have no layout of its own (an `@panel` beside `dashboard/page.tsx`
    // under only the root layout), so the owner's position wins over its
    // nearest layout's.
    const ownerPosition =
      typeof slot.ownerTreePosition === "number"
        ? slot.ownerTreePosition
        : slot.layoutIndex === undefined || slot.layoutIndex < 0
          ? route.routeSegments.length
          : (route.layoutTreePositions?.[slot.layoutIndex] ?? route.routeSegments.length);
    const owner = nodesByPosition.get(ownerPosition) ?? current;
    // An unmatched slot is Next.js's lone `__DEFAULT__` node, holding only
    // its default (next-app-loader's setSyntheticDefault), so the slot's
    // layout sets no hints there.
    const slotIsActive = slot.page !== null && slot.page !== undefined;
    const slotRoot = createNode(SLOT_SEGMENT, slot.layout, slotIsActive ? slot.layout : null);
    let slotCurrent = slotRoot;
    const slotConfigLayoutsByPosition = modulesByTreePosition(
      slot.configLayouts,
      slot.configLayoutTreePositions,
    );
    // Each route group is its own loader-tree segment, even where the slot's
    // routeSegments leave it out (a root page inside a group), so the slot's
    // layouts are placed by its page's folders.
    const slotRouteSegments =
      slot.pageDirectorySegments?.map((segment) =>
        segment === "@children" ? SLOT_SEGMENT : segment,
      ) ??
      slot.routeSegments ??
      [];
    for (const [index, segment] of slotRouteSegments.entries()) {
      const position = index + 1;
      const child = createNode(segment, slotConfigLayoutsByPosition.get(position));
      addChild(slotCurrent, "children", child);
      slotCurrent = child;
    }
    addChild(
      slotCurrent,
      "children",
      createPageNode(slot.page ?? slot.default, slot.page, !slotIsActive),
    );
    addChild(owner, slot.name, slotRoot);
  }

  return root;
}

function computePrefetchHints(
  node: MutableTreePrefetch,
  parentGzipSize: number | null,
  headInlineState: { inlined: boolean },
  config: ResolvedPrefetchInliningConfig,
): number {
  // A segment with static prefetching disabled has no static response of its
  // own. It contributes no bytes and passes its parent's offer through to its
  // children, but can't end a bundle chain itself. Ported from Next.js:
  // collectPrefetchHintsImpl in
  // packages/next/src/server/app-render/collect-segment-data.tsx
  const isStaticPrefetchDisabled = (node.prefetchHints & PREFETCH_DISABLED) !== 0;
  const currentGzipSize = isStaticPrefetchDisabled ? null : node.prefetchSize;
  const sizeToInline =
    currentGzipSize !== null && currentGzipSize < config.maxSize ? currentGzipSize : null;
  const sizeToOfferChild = isStaticPrefetchDisabled ? parentGzipSize : sizeToInline;

  let didInlineIntoChild = false;
  let acceptingChildInlinedBytes = 0;
  let smallestChildInlinedBytes = Number.POSITIVE_INFINITY;
  let hasChildren = false;

  for (const child of Object.values(node.slots ?? {})) {
    hasChildren = true;
    const childParentSize = didInlineIntoChild ? null : sizeToOfferChild;
    const childInlinedBytes = computePrefetchHints(child, childParentSize, headInlineState, config);

    if ((child.prefetchHints & PARENT_INLINED_INTO_SELF) !== 0) {
      didInlineIntoChild = true;
      acceptingChildInlinedBytes = childInlinedBytes;
    } else if (!didInlineIntoChild && childInlinedBytes < smallestChildInlinedBytes) {
      smallestChildInlinedBytes = childInlinedBytes;
    }
  }

  if (!hasChildren) {
    smallestChildInlinedBytes = 0;
  }

  let hints = node.prefetchHints;
  if (didInlineIntoChild) {
    hints |= INLINED_INTO_CHILD;
  }

  let inlinedBytes = didInlineIntoChild ? acceptingChildInlinedBytes : smallestChildInlinedBytes;
  const isBundleTerminal = !didInlineIntoChild && !isStaticPrefetchDisabled;
  if (
    !headInlineState.inlined &&
    isBundleTerminal &&
    node.name === PAGE_SEGMENT &&
    !node.isDefault &&
    inlinedBytes + HEAD_INLINE_SIZE < config.maxBundleSize
  ) {
    hints |= HEAD_INLINED_INTO_SELF;
    inlinedBytes += HEAD_INLINE_SIZE;
    headInlineState.inlined = true;
  }

  if (parentGzipSize !== null) {
    // A disabled segment only passes its parent through: a child must have
    // accepted the data for it to count as inlined here.
    const canAcceptParent = !isStaticPrefetchDisabled || didInlineIntoChild;
    if (canAcceptParent && inlinedBytes + parentGzipSize < config.maxBundleSize) {
      hints |= PARENT_INLINED_INTO_SELF;
      inlinedBytes += parentGzipSize;
    }
  }

  node.prefetchHints = hints;
  return inlinedBytes;
}

function stripMutableFields(node: MutableTreePrefetch): TreePrefetch {
  const slots =
    node.slots === null
      ? null
      : Object.fromEntries(
          Object.entries(node.slots).map(([key, child]) => [key, stripMutableFields(child)]),
        );
  return {
    name: node.name,
    param: node.param,
    prefetchHints: node.prefetchHints,
    slots,
  };
}

function resolvePrefetchInliningConfig(
  config: PrefetchInliningConfig | undefined,
): ResolvedPrefetchInliningConfig {
  if (config) return config;
  return {
    maxBundleSize: DEFAULT_MAX_INLINE_BUNDLE_SIZE,
    maxSize: DEFAULT_SEGMENT_INLINE_THRESHOLD,
  };
}

export async function createRouteTreePrefetchResponse(
  route: AppRouteTreePrefetchRoute,
  options: RouteTreePrefetchResponseOptions = {},
): Promise<Response> {
  const tree = await buildTree(route);
  propagateSubtreeHints(tree);
  const headInlineState = { inlined: false };
  computePrefetchHints(
    tree,
    null,
    headInlineState,
    resolvePrefetchInliningConfig(options.prefetchInlining),
  );
  if (options.prefetchInlining && !headInlineState.inlined) {
    // No page could take the head (e.g. every page has prefetching
    // disabled), so the client fetches it separately, as in Next.js's
    // collectPrefetchHints. Next.js computes head hints only with
    // prefetch inlining enabled.
    tree.prefetchHints |= HEAD_OUTLINED;
  }
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": VINEXT_RSC_CONTENT_TYPE,
    [NEXT_DID_POSTPONE_HEADER]: "2",
    Vary: VINEXT_RSC_VARY_HEADER,
  });
  applyRscCompatibilityIdHeader(headers);
  const deploymentId = options.deploymentId ?? getDeploymentId();
  if (deploymentId) headers.set(NEXTJS_DEPLOYMENT_ID_HEADER, deploymentId);

  const payload: {
    buildId?: string;
    staleTime: number;
    tree: TreePrefetch;
  } = { tree: stripMutableFields(tree), staleTime: -1 };
  if (options.buildId) payload.buildId = options.buildId;

  return new Response(`0:${JSON.stringify(payload)}\n`, { headers });
}

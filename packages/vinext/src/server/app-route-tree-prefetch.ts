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
import {
  AppElementsWire,
  APP_DYNAMIC_STALE_TIME_KEY,
  APP_ROUTE_HEAD_ID_PREFIX,
} from "./app-elements.js";
import { applyClosedParamHints } from "../shims/internal/closed-param-hints.js";
import {
  HEAD_SEGMENT_REQUEST_KEY,
  ROOT_SEGMENT_REQUEST_KEY,
  appendSegmentRequestKeyPart,
  createSegmentRequestKeyPart,
  createSegmentRequestKeyPartFromFolderName,
  toSegmentPrefetchHeader,
} from "./app-segment-request-key.js";

const PARENT_INLINED_INTO_SELF = 0b100000;
const INLINED_INTO_CHILD = 0b1000000;
const HEAD_INLINED_INTO_SELF = 0b10000000;
const HEAD_OUTLINED = 0b100000000;
/**
 * Next.js's `PrefetchHint.PrefetchDisabled` (shared/lib/app-router-types.ts):
 * the segment exports `prefetch = 'force-disabled'`. It has no static
 * prefetch response, and the client never requests one for it.
 */
export const PREFETCH_HINT_PREFETCH_DISABLED = 0b10000000000;
/**
 * Next.js's `PrefetchHint.SubtreeHasInstantFalse`: a segment at or below this
 * one exports `instant = false`. It only silences the dev warning for a
 * `<Link prefetch={true}>` to a route without Partial Prefetching; it changes
 * no prefetch.
 */
export const PREFETCH_HINT_SUBTREE_HAS_INSTANT_FALSE = 0b10000000000000;
/**
 * Next.js's `PrefetchHint.ShouldAttemptStaticShell`
 * (shared/lib/app-router-types.ts): the build's prerender of a Partial
 * Prefetching route read no request data in its App Shell stage, so the
 * client's App Shell prefetch tries the static request first.
 */
export const PREFETCH_HINT_SHOULD_ATTEMPT_STATIC_SHELL = 0b100000000000000;
/**
 * Next.js's `PrefetchHint.ShouldAttemptStaticPrefetch`
 * (shared/lib/app-router-types.ts:295): the build's prerender of a Partial
 * Prefetching route read no session data and left no URL data to a hole
 * through its prefetch stage, so a prefetch past the App Shell tries the
 * static request first. Set only with ShouldAttemptStaticShell.
 */
export const PREFETCH_HINT_SHOULD_ATTEMPT_STATIC_PREFETCH = 0b1000000000000000;

const PAGE_SEGMENT = "__PAGE__";
const SLOT_SEGMENT = "(__SLOT__)";
const DEFAULT_SEGMENT = "__DEFAULT__";
const SEGMENT_INLINE_SIZE = 1;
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
  page?: unknown;
  routeSegments?: readonly string[] | null;
};

export type AppRouteTreePrefetchRoute = {
  layoutTreePositions?: readonly number[];
  layouts?: readonly unknown[];
  page?: unknown;
  pattern?: string;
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
  /**
   * The route's params that only accept build-time values. Like Next.js's
   * transport tree, the response marks their segments with the closed-param
   * hints, which the client keeps in each history entry's tree.
   */
  closedParamNames?: readonly string[];
  deploymentId?: string;
  /**
   * Whether the app uses Cache Components; defaults to the app config the
   * entry set (configureRouteTreePrefetch).
   */
  cacheComponents?: boolean;
  measuredSizes?: AppRouteTreePrefetchSizes;
  /** Defaults to the app config the entry set (configureRouteTreePrefetch). */
  prefetchInlining?: PrefetchInliningConfig;
  /**
   * The page's stored route skeleton (its entry's `/_tree` segment data,
   * server/app-segment-data.ts), sent after row 0: a standalone Flight
   * stream the client decodes apart from the tree row.
   */
  skeleton?: ArrayBuffer | null;
};

export type PrefetchInliningConfig =
  | false
  | {
      maxBundleSize: number;
      maxSize: number;
    };

type ResolvedPrefetchInliningConfig = Exclude<PrefetchInliningConfig, false>;

type MutableTreePrefetch = TreePrefetch & {
  prefetchSize: number | null;
  slots: null | Record<string, MutableTreePrefetch>;
};

export type AppRouteTreePrefetchSizes = {
  head: number | null;
  layouts: readonly (number | null)[];
  page: number | null;
  /** Flattened parallel-slot payloads keyed by their full wire slot id. */
  slots: Readonly<Record<string, number | null>>;
};

type AppRouteTreePrefetchRenderer = (
  model: unknown,
) => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>;

type AppRouteTreePrefetchMeasurementOptions = {
  buildId?: string | null;
  /** Overrides the head read from the payload's own route head entry. */
  head?: unknown;
  isPartial?: boolean;
  staleTime?: number;
  varyParams?: ReadonlySet<string> | null;
};

export function isRouteTreePrefetchRequest(request: Request): boolean {
  return (
    request.headers.get(RSC_HEADER) === "1" &&
    request.headers.get(NEXT_ROUTER_PREFETCH_HEADER) === "1" &&
    request.headers.get(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER) === "/_tree"
  );
}

function createNode(
  segment: string,
  module: unknown,
  measuredSize?: number | null,
): MutableTreePrefetch {
  const { name, param } = routeTreeSegment(segment);
  const estimatedSize = estimatePrefetchSize(module);
  const virtualSegmentSize =
    (module === null || module === undefined) && segment !== PAGE_SEGMENT
      ? SEGMENT_INLINE_SIZE
      : null;
  return {
    name,
    param,
    prefetchSize: measuredSize !== undefined ? measuredSize : (estimatedSize ?? virtualSegmentSize),
    prefetchHints: segmentConfigPrefetchHints(module),
    slots: null,
  };
}

/**
 * The hints a segment's own config gives, as Next.js derives them from the
 * module of its layout, else its page (create-transport-tree-from-loader-tree.ts
 * computeSegmentPrefetchHints, `mod = layout ? layout : page`, v16.4.6):
 * `instant = false` gives SubtreeHasInstantFalse, and `prefetch =
 * 'force-disabled'` gives PrefetchDisabled. A segment without a module (no
 * layout of its own) has none.
 */
function segmentConfigPrefetchHints(module: unknown): number {
  if (typeof module !== "object" || module === null) return 0;
  const config = module as { instant?: unknown; prefetch?: unknown };
  let hints = 0;
  if (config.instant === false) hints |= PREFETCH_HINT_SUBTREE_HAS_INSTANT_FALSE;
  if (config.prefetch === "force-disabled") hints |= PREFETCH_HINT_PREFETCH_DISABLED;
  return hints;
}

/**
 * Fold each node's SubtreeHasInstantFalse into its ancestors, as Next.js's
 * propagateSubtreeBits does while it assembles the tree
 * (shared/lib/app-router-types.ts): the bit is set directly on the opted-out
 * segment and propagated as is.
 */
function propagateSubtreeHints(node: MutableTreePrefetch): number {
  for (const child of Object.values(node.slots ?? {})) {
    node.prefetchHints |= propagateSubtreeHints(child) & PREFETCH_HINT_SUBTREE_HAS_INSTANT_FALSE;
  }
  return node.prefetchHints;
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

function estimatePrefetchSize(module: unknown): number | null {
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

function modulesByTreePosition<T>(
  modules: readonly T[] | null | undefined,
  positions: readonly number[] | null | undefined,
): Map<number, T | undefined> {
  const byPosition = new Map<number, T | undefined>();
  for (const [index, position] of (positions ?? []).entries()) {
    byPosition.set(position, modules?.[index]);
  }
  return byPosition;
}

/**
 * A slot that renders its default.js where the URL matches none of its pages
 * is the `__DEFAULT__` segment itself in Next.js's loader tree; the synthetic
 * `(__SLOT__)` segment only wraps a slot's matched page (next-app-loader).
 */
function isDefaultOnlySlot(slot: AppRouteTreePrefetchSlot): boolean {
  return (
    slot.page == null &&
    slot.default != null &&
    slot.layout == null &&
    (slot.routeSegments ?? []).length === 0
  );
}

function slotOwnerTreePosition(
  route: AppRouteTreePrefetchRoute,
  slot: AppRouteTreePrefetchSlot,
): number {
  return slot.layoutIndex === undefined || slot.layoutIndex < 0
    ? route.routeSegments.length
    : (route.layoutTreePositions?.[slot.layoutIndex] ?? route.routeSegments.length);
}

/** The folder name of a route segment, which routes may spell as `:name`. */
function routeSegmentFolderName(segment: string): string {
  if (!segment.startsWith(":")) return segment;
  const rest = segment.slice(1);
  if (rest.endsWith("+")) return `[...${rest.slice(0, -1)}]`;
  if (rest.endsWith("*")) return `[[...${rest.slice(0, -1)}]]`;
  return `[${rest}]`;
}

/**
 * Every segment a route's tree has, as the `Next-Router-Segment-Prefetch`
 * values that ask for them, and the segment each of its elements belongs to.
 * The same tree `/_tree` serves: a key outside it is a 404, one inside it is
 * served (from stored segment data, else rendered).
 */
export type AppRouteSegmentKeys = {
  /** Every node of the route's tree, and `/_head`. */
  headers: ReadonlySet<string>;
  /** The segment at each tree position of the route's own branch. */
  byTreePosition: ReadonlyMap<number, string>;
  /** The route's page segment. */
  page: string;
  /**
   * The segment of each parallel slot entry, by wire slot id: the slot's leaf
   * (`…/@name/(__SLOT__)/…/__PAGE__`, or `…/@name/__DEFAULT__`), where the
   * slot tree built above puts its flattened entry's bytes.
   */
  bySlotId: ReadonlyMap<string, string>;
};

export function describeAppRouteSegmentKeys(
  route: AppRouteTreePrefetchRoute,
): AppRouteSegmentKeys {
  const headers = new Set<string>();
  const requestKeyByPosition = new Map<number, string>();
  const byTreePosition = new Map<number, string>();
  const add = (requestKey: string): string => {
    headers.add(toSegmentPrefetchHeader(requestKey));
    return requestKey;
  };
  let current = add(ROOT_SEGMENT_REQUEST_KEY);
  requestKeyByPosition.set(0, current);
  for (const [index, segment] of route.routeSegments.entries()) {
    current = add(
      appendSegmentRequestKeyPart(
        current,
        "children",
        createSegmentRequestKeyPartFromFolderName(routeSegmentFolderName(segment)),
      ),
    );
    requestKeyByPosition.set(index + 1, current);
  }
  for (const [position, requestKey] of requestKeyByPosition) {
    byTreePosition.set(position, toSegmentPrefetchHeader(requestKey));
  }
  const page = add(appendSegmentRequestKeyPart(current, "children", PAGE_SEGMENT));

  const bySlotId = new Map<string, string>();
  for (const slot of Object.values(route.slots ?? {})) {
    const ownerPosition = slotOwnerTreePosition(route, slot);
    const ownerKey = requestKeyByPosition.get(ownerPosition) ?? current;
    const ownerTreePathSegments = route.routeSegments.slice(0, ownerPosition);
    const ownerTreePath = ownerTreePathSegments.length
      ? `/${ownerTreePathSegments.join("/")}`
      : "/";
    let leaf: string;
    if (isDefaultOnlySlot(slot)) {
      leaf = add(appendSegmentRequestKeyPart(ownerKey, slot.name, DEFAULT_SEGMENT));
    } else {
      let slotKey = add(
        appendSegmentRequestKeyPart(ownerKey, slot.name, createSegmentRequestKeyPart(SLOT_SEGMENT)),
      );
      for (const segment of slot.routeSegments ?? []) {
        slotKey = add(
          appendSegmentRequestKeyPart(
            slotKey,
            "children",
            createSegmentRequestKeyPartFromFolderName(routeSegmentFolderName(segment)),
          ),
        );
      }
      leaf = add(appendSegmentRequestKeyPart(slotKey, "children", PAGE_SEGMENT));
    }
    bySlotId.set(
      AppElementsWire.encodeSlotId(slot.name, ownerTreePath),
      toSegmentPrefetchHeader(leaf),
    );
  }
  headers.add(HEAD_SEGMENT_REQUEST_KEY);
  return { headers, byTreePosition, page: toSegmentPrefetchHeader(page), bySlotId };
}

/**
 * The tree with `hints` on every node, as Next.js puts its page-global
 * static-attempt hints on each node (collect-segment-data.tsx
 * collectPrefetchHints, `baseHints`).
 */
export function withUniformPrefetchHints(tree: TreePrefetch, hints: number): TreePrefetch {
  if (hints === 0) return tree;
  return {
    ...tree,
    prefetchHints: tree.prefetchHints | hints,
    slots:
      tree.slots === null
        ? null
        : Object.fromEntries(
            Object.entries(tree.slots).map(([key, child]) => [
              key,
              withUniformPrefetchHints(child, hints),
            ]),
          ),
  };
}

async function buildTree(
  route: AppRouteTreePrefetchRoute,
  measuredSizes?: AppRouteTreePrefetchSizes,
): Promise<MutableTreePrefetch> {
  const layoutsByPosition = layoutModuleByTreePosition(route);
  const layoutSizesByPosition = modulesByTreePosition(
    measuredSizes?.layouts,
    route.layoutTreePositions,
  );
  const measured = measuredSizes !== undefined;
  const root = createNode(
    "",
    layoutsByPosition.get(0),
    measured && layoutSizesByPosition.has(0) ? (layoutSizesByPosition.get(0) ?? null) : undefined,
  );
  const nodesByPosition = new Map<number, MutableTreePrefetch>([[0, root]]);
  let current = root;

  for (const [index, segment] of route.routeSegments.entries()) {
    const position = index + 1;
    const child = createNode(
      segment,
      layoutsByPosition.get(position),
      measured && layoutSizesByPosition.has(position)
        ? (layoutSizesByPosition.get(position) ?? null)
        : undefined,
    );
    addChild(current, "children", child);
    nodesByPosition.set(position, child);
    current = child;
  }

  addChild(
    current,
    "children",
    createNode(PAGE_SEGMENT, route.page, measured ? (measuredSizes.page ?? null) : undefined),
  );

  for (const slot of Object.values(route.slots ?? {})) {
    const ownerPosition = slotOwnerTreePosition(route, slot);
    const owner = nodesByPosition.get(ownerPosition) ?? current;
    const ownerTreePathSegments = route.routeSegments.slice(0, ownerPosition);
    const ownerTreePath = ownerTreePathSegments.length
      ? `/${ownerTreePathSegments.join("/")}`
      : "/";
    const slotId = AppElementsWire.encodeSlotId(slot.name, ownerTreePath);
    const slotRouteSegments = slot.routeSegments ?? [];
    if (isDefaultOnlySlot(slot)) {
      addChild(
        owner,
        slot.name,
        createNode(
          DEFAULT_SEGMENT,
          slot.default,
          measured ? (measuredSizes.slots[slotId] ?? null) : undefined,
        ),
      );
      continue;
    }
    // Vinext's Flight wire format flattens a parallel branch into one entry.
    // Treat intermediate slot segments as unknown instead of attributing the
    // aggregate bytes to the synthetic slot root. The aggregate is assigned
    // to the leaf below, which avoids false inlining decisions and preserves
    // full slot identity when names repeat at different tree paths.
    const slotRoot = createNode(
      SLOT_SEGMENT,
      slot.layout,
      measured && slot.layout != null ? null : undefined,
    );
    let slotCurrent = slotRoot;
    const slotConfigLayoutsByPosition = modulesByTreePosition(
      slot.configLayouts,
      slot.configLayoutTreePositions,
    );
    for (const [index, segment] of slotRouteSegments.entries()) {
      const position = index + 1;
      const child = createNode(
        segment,
        slotConfigLayoutsByPosition.get(position),
        measured && slotConfigLayoutsByPosition.has(position) ? null : undefined,
      );
      addChild(slotCurrent, "children", child);
      slotCurrent = child;
    }
    addChild(
      slotCurrent,
      "children",
      createNode(
        PAGE_SEGMENT,
        slot.page ?? slot.default,
        measured ? (measuredSizes.slots[slotId] ?? null) : undefined,
      ),
    );
    addChild(owner, slot.name, slotRoot);
  }

  propagateSubtreeHints(root);
  return root;
}

async function gzipSize(stream: ReadableStream<Uint8Array>): Promise<number> {
  const bytes = await new Response(stream).arrayBuffer();
  const compressed = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return (await new Response(compressed).arrayBuffer()).byteLength;
}

async function measurePrefetchModel(
  value: unknown,
  render: AppRouteTreePrefetchRenderer,
  options: AppRouteTreePrefetchMeasurementOptions,
): Promise<number | null> {
  if (value === null || value === undefined) return null;
  const stream = await render({
    ...(options.buildId ? { buildId: options.buildId } : {}),
    rsc: value,
    isPartial: options.isPartial ?? false,
    staleTime: options.staleTime ?? -1,
    varyParams: options.varyParams ?? null,
  });
  return gzipSize(stream);
}

/**
 * Measure the already-rendered App Router Flight entries used by segment
 * prefetches. The input is decoded from the concrete prerender payload, so
 * this pass re-encodes cached React nodes rather than executing user modules.
 */
export async function measureAppRouteTreePrefetchSizes(
  value: unknown,
  render: AppRouteTreePrefetchRenderer,
  options: AppRouteTreePrefetchMeasurementOptions = {},
): Promise<AppRouteTreePrefetchSizes> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { head: null, layouts: [], page: null, slots: {} };
  }

  const elements = value as Record<string, unknown>;
  const carriedStaleTime = elements[APP_DYNAMIC_STALE_TIME_KEY];
  const measurementOptions = {
    ...options,
    staleTime:
      options.staleTime ??
      (typeof carriedStaleTime === "number" && Number.isFinite(carriedStaleTime)
        ? carriedStaleTime
        : -1),
  };
  const layoutIds = Array.isArray(elements.__layoutIds)
    ? elements.__layoutIds.filter((id): id is string => typeof id === "string")
    : [];
  const layouts = await Promise.all(
    layoutIds.map((layoutId) =>
      measurePrefetchModel(elements[layoutId], render, measurementOptions),
    ),
  );

  let pageValue: unknown;
  // Next.js measures the head it decodes from the same page payload
  // (collect-segment-data.tsx collectPrefetchHints: `transportData.h.r`).
  // Vinext's payload carries the head as its own route head entry.
  let headValue: unknown = options.head;
  let childrenSlotPageMeasurement: Promise<number | null> | undefined;
  const slots: Record<string, number | null> = {};
  const slotTasks: Promise<void>[] = [];
  for (const [key, element] of Object.entries(elements)) {
    if (key.startsWith(APP_ROUTE_HEAD_ID_PREFIX)) {
      if (headValue === undefined) headValue = element;
      continue;
    }
    const parsed = AppElementsWire.parseElementKey(key);
    if (parsed?.kind === "page" && pageValue === undefined) {
      pageValue = element;
    } else if (parsed?.kind === "slot") {
      const measurement = measurePrefetchModel(element, render, measurementOptions);
      if (parsed.name === "children" && childrenSlotPageMeasurement === undefined) {
        childrenSlotPageMeasurement = measurement;
      }
      slots[key] = null;
      slotTasks.push(
        measurement.then((size) => {
          slots[key] = size;
        }),
      );
    }
  }
  const pageMeasurement =
    pageValue === undefined
      ? (childrenSlotPageMeasurement ?? Promise.resolve(null))
      : measurePrefetchModel(pageValue, render, measurementOptions);
  const [page, head] = await Promise.all([
    pageMeasurement,
    measurePrefetchModel(headValue, render, measurementOptions),
    ...slotTasks,
  ]);

  return { head, layouts, page, slots };
}

function isTreePrefetch(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
): value is TreePrefetch {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  const node = value as Record<string, unknown>;
  const param = node.param;
  const validParam =
    param === null ||
    (typeof param === "object" &&
      !Array.isArray(param) &&
      param !== null &&
      ((param as Record<string, unknown>).type === "d" ||
        (param as Record<string, unknown>).type === "c" ||
        (param as Record<string, unknown>).type === "oc") &&
      (param as Record<string, unknown>).key === null &&
      ((param as Record<string, unknown>).siblings === null ||
        (Array.isArray((param as Record<string, unknown>).siblings) &&
          ((param as Record<string, unknown>).siblings as unknown[]).every(
            (sibling) => typeof sibling === "string",
          ))));
  if (
    typeof node.name !== "string" ||
    typeof node.prefetchHints !== "number" ||
    !Number.isSafeInteger(node.prefetchHints) ||
    node.prefetchHints < 0 ||
    !validParam ||
    (node.slots !== null && (typeof node.slots !== "object" || Array.isArray(node.slots)))
  ) {
    return false;
  }
  return (
    node.slots === null ||
    Object.values(node.slots as Record<string, unknown>).every((child) =>
      isTreePrefetch(child, seen),
    )
  );
}

function getPrecomputedTree(route: AppRouteTreePrefetchRoute): TreePrefetch | null {
  if (typeof route.pattern !== "string") return null;
  const tree = globalThis.__VINEXT_PREFETCH_HINTS__?.[route.pattern];
  return isTreePrefetch(tree) ? tree : null;
}

function computePrefetchHints(
  node: MutableTreePrefetch,
  parentGzipSize: number | null,
  headGzipSize: number | null,
  headInlineState: { inlined: boolean },
  config: ResolvedPrefetchInliningConfig,
): number {
  // A segment with static prefetching disabled is a transparent pass-through
  // in the bundle chain (collect-segment-data.tsx:579-600, v16.4.6): it
  // isn't measured, offers nothing of its own, and hands its parent's offer
  // down to its children.
  const isStaticPrefetchDisabled = (node.prefetchHints & PREFETCH_HINT_PREFETCH_DISABLED) !== 0;
  const currentGzipSize = isStaticPrefetchDisabled ? null : node.prefetchSize;
  const sizeToInline =
    currentGzipSize !== null && currentGzipSize < config.maxSize ? currentGzipSize : null;
  // collect-segment-data.tsx:655-662.
  const sizeToOfferChild = isStaticPrefetchDisabled ? parentGzipSize : sizeToInline;

  let didInlineIntoChild = false;
  let acceptingChildInlinedBytes = 0;
  let smallestChildInlinedBytes = Number.POSITIVE_INFINITY;
  let hasChildren = false;

  for (const child of Object.values(node.slots ?? {})) {
    hasChildren = true;
    const childParentSize = didInlineIntoChild ? null : sizeToOfferChild;
    const childInlinedBytes = computePrefetchHints(
      child,
      childParentSize,
      headGzipSize,
      headInlineState,
      config,
    );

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
  // The head goes to the first page segment that is a bundle terminal (it
  // emits a static response of its own) with budget room: a layout or a
  // `__DEFAULT__` leaf can't take it, because a page may read params a layout
  // can't, and a segment that inlined into its child, or one with static
  // prefetching disabled, has no response to carry it. Next.js 16.4.6
  // collect-segment-data.tsx:735-766 (isBundleTerminal && isPageSegment).
  const isBundleTerminal = !didInlineIntoChild && !isStaticPrefetchDisabled;
  if (
    !headInlineState.inlined &&
    isBundleTerminal &&
    node.name === PAGE_SEGMENT &&
    headGzipSize !== null &&
    inlinedBytes + headGzipSize < config.maxBundleSize
  ) {
    hints |= HEAD_INLINED_INTO_SELF;
    inlinedBytes += headGzipSize;
    headInlineState.inlined = true;
  }

  if (parentGzipSize !== null) {
    // A disabled segment has no response to carry its parent unless it passes
    // it on to a child that does (collect-segment-data.tsx:776-800).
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

/** The app's config every route tree is built with, set once by the RSC entry. */
type RouteTreePrefetchAppConfig = {
  cacheComponents: boolean;
  prefetchInlining: PrefetchInliningConfig;
};

let appConfig: RouteTreePrefetchAppConfig | null = null;

/**
 * Set the app config route trees are built with: the RSC entry calls this at
 * startup, so `/_tree` and every segment data collector (build, ISR, static
 * shells) resolve the same tree for a route, and a collector bundles a
 * segment's response exactly as the tree the client reads says.
 */
export function configureRouteTreePrefetch(config: RouteTreePrefetchAppConfig | null): void {
  appConfig = config;
}

/**
 * The build's tree per route pattern, from the segment data collector's size
 * pass on the route's first page (server/app-segment-data.ts): every page of
 * the route is bundled by it, and the build's hints manifest stores it, so the
 * tree `/_tree` serves describes the responses stored for every page. Null
 * when that page had no static shell to measure.
 */
const buildPrefetchHints = new Map<string, Promise<TreePrefetch | null>>();

/**
 * The route's build tree: the first caller's `measure` result, which every
 * later caller for the pattern gets as well.
 */
export function recordBuildPrefetchHints(
  pattern: string,
  measure: () => Promise<TreePrefetch | null>,
): Promise<TreePrefetch | null> {
  let tree = buildPrefetchHints.get(pattern);
  if (tree === undefined) {
    // A failed measurement leaves the route without a build tree.
    tree = measure().catch((error: unknown) => {
      console.error("[vinext] Prefetch hint measurement error:", error);
      return null;
    });
    buildPrefetchHints.set(pattern, tree);
  }
  return tree;
}

/** The route's build tree, if the collector measured one (undefined when none ran). */
export function readBuildPrefetchHints(pattern: string): Promise<TreePrefetch | null> | undefined {
  return buildPrefetchHints.get(pattern);
}

function setEveryNode(node: MutableTreePrefetch, hints: number): void {
  node.prefetchHints |= hints;
  for (const child of Object.values(node.slots ?? {})) setEveryNode(child, hints);
}

export async function createRouteTreePrefetch(
  route: AppRouteTreePrefetchRoute,
  options: RouteTreePrefetchResponseOptions = {},
): Promise<TreePrefetch> {
  const prefetchInlining =
    options.prefetchInlining === undefined ? appConfig?.prefetchInlining : options.prefetchInlining;
  // The build's measurement (collect-segment-data.tsx collectPrefetchHints).
  if (options.measuredSizes) {
    const tree = await buildTree(route, options.measuredSizes);
    // With inlining off nothing is measured and no inlining bit is set
    // (collect-segment-data.tsx:426-431, `inlining === false`).
    if (prefetchInlining !== false) {
      const headInlineState = { inlined: false };
      computePrefetchHints(
        tree,
        null,
        options.measuredSizes.head,
        headInlineState,
        resolvePrefetchInliningConfig(prefetchInlining),
      );
      if (!headInlineState.inlined) tree.prefetchHints |= HEAD_OUTLINED;
    }
    return stripMutableFields(tree);
  }
  // The build's tree for the route, from its prefetch hints manifest.
  const precomputedTree = getPrecomputedTree(route);
  if (precomputedTree) return precomputedTree;
  const tree = await buildTree(route);
  // No build tree: Next.js's MissingPrefetchHintPolicy at runtime
  // (create-transport-tree-from-loader-tree.ts:28-46 and :88-110, v16.4.6).
  // With inlining off there is no hint system to fall back from. Under Cache
  // Components ('disable-prefetching') every segment is unprefetchable: a
  // fully dynamic route never has a build tree, so this is its permanent
  // answer, and InliningHintsStale would make the client refetch a tree that
  // never comes. Without Cache Components ('none') a dynamic page has no
  // static shell to measure: no inlining bit, and prefetching proceeds.
  const cacheComponents = options.cacheComponents ?? appConfig?.cacheComponents ?? false;
  if (prefetchInlining !== false && cacheComponents) {
    setEveryNode(tree, PREFETCH_HINT_PREFETCH_DISABLED);
  }
  return stripMutableFields(tree);
}

/** A child's request key, as the client names it from the tree (app-segment-cache.ts). */
function childRequestKey(parentKey: string, slotName: string, child: TreePrefetch): string {
  return appendSegmentRequestKeyPart(
    parentKey,
    slotName,
    createSegmentRequestKeyPart(
      child.param === null ? child.name : [child.name, "", child.param.type],
    ),
  );
}

/**
 * The route's tree with inlining hints computed from the gzip size of each
 * segment's own response, by `Next-Router-Segment-Prefetch` value, as
 * Next.js's collectPrefetchHints measures each segment's encoded prefetch
 * response (collect-segment-data.tsx:560-620, v16.4.6). The segment data
 * collector measures what it serves (server/app-segment-data.ts), so the hints
 * describe the responses the client gets. A segment without a size is never
 * inlined.
 */
export async function createRouteTreePrefetchFromSegmentSizes(
  route: AppRouteTreePrefetchRoute,
  sizes: ReadonlyMap<string, number>,
  options: { prefetchInlining?: PrefetchInliningConfig } = {},
): Promise<TreePrefetch> {
  const prefetchInlining =
    options.prefetchInlining === undefined ? appConfig?.prefetchInlining : options.prefetchInlining;
  const tree = await buildTree(route);
  if (prefetchInlining === false) return stripMutableFields(tree);
  const assign = (node: MutableTreePrefetch, key: string): void => {
    node.prefetchSize = sizes.get(toSegmentPrefetchHeader(key)) ?? null;
    for (const [slotName, child] of Object.entries(node.slots ?? {})) {
      assign(child, childRequestKey(key, slotName, child));
    }
  };
  assign(tree, ROOT_SEGMENT_REQUEST_KEY);
  const headInlineState = { inlined: false };
  computePrefetchHints(
    tree,
    null,
    sizes.get(HEAD_SEGMENT_REQUEST_KEY) ?? null,
    headInlineState,
    resolvePrefetchInliningConfig(prefetchInlining),
  );
  if (!headInlineState.inlined) tree.prefetchHints |= HEAD_OUTLINED;
  return stripMutableFields(tree);
}

export type AppRouteSegmentBundles = {
  bundleOf: ReadonlyMap<string, string | null>;
  responses: ReadonlySet<string>;
};

/**
 * Where each segment's static prefetch data travels, as a tree's inlining
 * hints say and Next.js's collectSegmentData bundles it
 * (collect-segment-data.tsx:1005-1110, v16.4.6), by
 * `Next-Router-Segment-Prefetch` value:
 * - a segment with static prefetching disabled has no data (null);
 * - one inlined into its child travels in the response of the descendant
 *   that ends its chain;
 * - any other segment is its own response, carrying the chain of ancestors
 *   inlined into it, through disabled pass-throughs.
 *
 * `bundleOf` maps a segment to the response its data is in; `responses` lists
 * the segments that have one, and the hint tree with inlining off maps every
 * segment to itself.
 */
export function describeAppRouteSegmentBundles(
  tree: TreePrefetch,
  options: { prefetchInlining?: PrefetchInliningConfig } = {},
): AppRouteSegmentBundles {
  // Inlining off, the hint bits are ignored and every segment stands alone
  // (collect-segment-data.tsx:1051-1060).
  const inlining =
    (options.prefetchInlining === undefined
      ? appConfig?.prefetchInlining
      : options.prefetchInlining) !== false;
  const bundleOf = new Map<string, string | null>();
  const responses = new Set<string>();
  const visit = (node: TreePrefetch, key: string, chain: string[]): void => {
    const hints = node.prefetchHints;
    const disabled = (hints & PREFETCH_HINT_PREFETCH_DISABLED) !== 0;
    const header = toSegmentPrefetchHeader(key);
    let childChain: string[] = [];
    if (inlining && (hints & INLINED_INTO_CHILD) !== 0) {
      // Pending until a descendant ends the chain; a disabled one is in it
      // with no data of its own.
      childChain = disabled ? chain : [...chain, header];
      if (disabled) bundleOf.set(header, null);
    } else if (disabled) {
      bundleOf.set(header, null);
    } else {
      responses.add(header);
      bundleOf.set(header, header);
      if (inlining && (hints & PARENT_INLINED_INTO_SELF) !== 0) {
        for (const ancestor of chain) bundleOf.set(ancestor, header);
      }
    }
    for (const [slotName, child] of Object.entries(node.slots ?? {})) {
      // Only the child that accepted the chain carries it (a parent inlines
      // into one child: collect-segment-data.tsx:627-633).
      const accepted = (child.prefetchHints & PARENT_INLINED_INTO_SELF) !== 0;
      visit(child, childRequestKey(key, slotName, child), accepted ? childChain : []);
    }
    // A chain no descendant ended (hints that don't fit together) leaves
    // each of its segments a response of its own.
    for (const ancestor of childChain) {
      if (bundleOf.has(ancestor)) continue;
      responses.add(ancestor);
      bundleOf.set(ancestor, ancestor);
    }
  };
  visit(tree, ROOT_SEGMENT_REQUEST_KEY, []);
  return { bundleOf, responses };
}

export async function createRouteTreePrefetchResponse(
  route: AppRouteTreePrefetchRoute,
  options: RouteTreePrefetchResponseOptions = {},
): Promise<Response> {
  const routeTree = await createRouteTreePrefetch(route, options);
  // Applied per response, not in the build's precomputed tree: a param
  // matching policy's closed names are known only once a request resolved it.
  const tree = options.closedParamNames?.length
    ? applyClosedParamHints(routeTree, options.closedParamNames)
    : routeTree;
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
  } = { tree, staleTime: -1 };
  if (options.buildId) payload.buildId = options.buildId;

  const treeRow = `0:${JSON.stringify(payload)}\n`;
  if (!options.skeleton || options.skeleton.byteLength === 0) {
    return new Response(treeRow, { headers });
  }
  // Row 0 stays the tree's JSON line, which every reader parses up to the
  // first newline; the skeleton follows it.
  const treeBytes = new TextEncoder().encode(treeRow);
  const body = new Uint8Array(treeBytes.byteLength + options.skeleton.byteLength);
  body.set(treeBytes, 0);
  body.set(new Uint8Array(options.skeleton), treeBytes.byteLength);
  return new Response(body, { headers });
}

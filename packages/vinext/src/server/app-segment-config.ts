import type { FetchCacheMode } from "vinext/shims/fetch-cache";
import { compareFolderNames } from "../utils/compare.js";
import { isEdgeApiRuntime } from "./edge-api-runtime.js";

type AppRouteSegmentDynamic = "auto" | "error" | "force-dynamic" | "force-static";

type AppRouteSegmentConfigModule = {
  dynamic?: unknown;
  dynamicParams?: unknown;
  fetchCache?: unknown;
  generateStaticParams?: unknown;
  revalidate?: unknown;
  runtime?: unknown;
  unstable_dynamicStaleTime?: unknown;
};

type EffectiveAppPageSegmentConfig = {
  dynamicConfig?: AppRouteSegmentDynamic;
  dynamicParamsConfig?: boolean;
  dynamicStaleTimeSeconds?: number;
  fetchCache?: FetchCacheMode;
  revalidateSeconds: number | null;
  runtime?: "edge" | "experimental-edge" | "nodejs";
};

type ParallelAppPageSegmentConfigBranch = {
  configLayouts?: readonly (AppRouteSegmentConfigModule | null | undefined)[] | null;
  configLayoutTreePositions?: readonly number[] | null;
  /** Whether the slot renders its `default` module instead of a matched page. */
  isDefault?: boolean;
  layout?: AppRouteSegmentConfigModule | null;
  /** The slot's name, which orders sibling slots in the loader tree. */
  name?: string;
  /**
   * The slot's nested slots (the `@slot`s of the layouts in its branch), each
   * a parallel route of the loader tree at its owner's folder.
   */
  nestedSlots?: readonly NestedSlotSegmentModules[] | null;
  /** The main-tree position of the folder that owns the slot. */
  ownerTreePosition?: number | null;
  page?: AppRouteSegmentConfigModule | null;
  /**
   * Folders from the slot's root to its page's, route groups included, in
   * the coordinates of configLayoutTreePositions.
   */
  pageTreePosition?: number | null;
  routeSegments?: readonly string[] | null;
};

/**
 * The route's implicit `children` slot. A route that only a nested slot page
 * materializes renders the owner's `default` (or nothing) as its children.
 */
type AppPageChildrenSlot = {
  ownerTreePath: string;
  state: "active" | "default" | "unmatched";
};

type ResolveAppPageSegmentConfigOptions = {
  layouts?: readonly (AppRouteSegmentConfigModule | null | undefined)[];
  layoutTreePositions?: readonly number[];
  page?: AppRouteSegmentConfigModule | null;
  parallelBranches?: readonly (ParallelAppPageSegmentConfigBranch | null | undefined)[];
  parallelPages?: readonly (AppRouteSegmentConfigModule | null | undefined)[];
  parallelSegments?: readonly (AppRouteSegmentConfigModule | null | undefined)[];
  routeSegments?: readonly string[];
};

const DYNAMIC_VALUES = new Set<unknown>(["auto", "error", "force-dynamic", "force-static"]);
const FETCH_CACHE_VALUES = new Set<unknown>([
  "auto",
  "default-cache",
  "default-no-store",
  "force-cache",
  "force-no-store",
  "only-cache",
  "only-no-store",
]);

function isRouteSegmentDynamic(value: unknown): value is AppRouteSegmentDynamic {
  return DYNAMIC_VALUES.has(value);
}

export function isRouteSegmentFetchCache(value: unknown): value is FetchCacheMode {
  return FETCH_CACHE_VALUES.has(value);
}

function isRouteSegmentRuntime(value: unknown): value is EffectiveAppPageSegmentConfig["runtime"] {
  return value === "edge" || value === "experimental-edge" || value === "nodejs";
}

function resolveRevalidateSeconds(current: number | null, value: unknown): number | null {
  // revalidate = false means "cache indefinitely" in Next.js segment config.
  // Represent it as Infinity so downstream code can distinguish "never
  // revalidate" (Infinity) from "no config / unset" (null).
  if (value === false) {
    if (current === null) return Infinity;
    // Shortest-wins: any finite interval is shorter than Infinity.
    return current === Infinity ? Infinity : current;
  }

  if (typeof value !== "number") {
    return current;
  }

  if (current === null) {
    return value;
  }

  return value < current ? value : current;
}

function resolveDynamicStaleTimeSeconds(
  current: number | undefined,
  value: unknown,
): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return current;
  }

  return current === undefined ? value : Math.min(current, value);
}

function isDynamicSegment(segment: string): boolean {
  return segment.startsWith("[") && segment.endsWith("]");
}

/**
 * A nested slot's modules and loader-tree shape (see `NestedParallelSlot` in
 * app-route-graph.ts): the page with the layouts around it, or the default,
 * inside the slot's root layout only when one of its own slots matches.
 */
export type NestedSlotSegmentModules = {
  default?: AppRouteSegmentConfigModule | null;
  layouts?: readonly (AppRouteSegmentConfigModule | null | undefined)[] | null;
  /** Tree positions of `layouts`, relative to the nested slot's root. */
  layoutTreePositions?: readonly number[] | null;
  name?: string;
  nestedSlots?: readonly NestedSlotSegmentModules[] | null;
  /** Tree position of the owning layout's folder, in the enclosing branch. */
  ownerTreePosition?: number;
  page?: AppRouteSegmentConfigModule | null;
  /**
   * Folders from the nested slot's root to its page's, route groups
   * included, in the coordinates of layoutTreePositions.
   */
  pageTreePosition?: number | null;
  routeSegments?: readonly string[] | null;
};

/**
 * The modules a slot's nested slots render (the `@slot`s of the layouts in
 * its branch): each page or default with its layouts, recursively. Next.js
 * reads segment config from every segment of the loader tree.
 */
function collectNestedSlotSegmentModules(
  nestedSlots: readonly NestedSlotSegmentModules[] | null | undefined,
): (AppRouteSegmentConfigModule | null | undefined)[] {
  return (nestedSlots ?? []).flatMap((nestedSlot) => [
    ...(nestedSlot.layouts ?? []),
    nestedSlot.page ?? nestedSlot.default,
    ...collectNestedSlotSegmentModules(nestedSlot.nestedSlots),
  ]);
}

/**
 * The page or default module of each nested slot, recursively, the leaves
 * whose `unstable_dynamicStaleTime` counts as a parallel page's.
 */
export function collectNestedSlotLeafModules(
  nestedSlots: readonly NestedSlotSegmentModules[] | null | undefined,
): (AppRouteSegmentConfigModule | null | undefined)[] {
  return (nestedSlots ?? []).flatMap((nestedSlot) => [
    nestedSlot.page ?? nestedSlot.default,
    ...collectNestedSlotLeafModules(nestedSlot.nestedSlots),
  ]);
}

/**
 * The slots of a layout in an interception's own tree, as parallel branches
 * of that tree: each owned at its layout's folder (`ownerBase` plus the
 * nested slot's own owner position), with the layout at its root, its other
 * layouts, and its page, or its default.
 */
export function toInterceptNestedSlotBranches(
  nestedSlots: readonly NestedSlotSegmentModules[] | null | undefined,
  ownerBase: number,
) {
  return (nestedSlots ?? []).map((nestedSlot) => {
    const layouts = nestedSlot.layouts ?? [];
    const positions = nestedSlot.layoutTreePositions ?? [];
    const rootIndex = positions.indexOf(0);
    const otherIndexes = layouts.flatMap((_, index) => (index === rootIndex ? [] : [index]));
    return {
      configLayouts: otherIndexes.map((index) => layouts[index]),
      configLayoutTreePositions: otherIndexes.map((index) => positions[index] ?? 0),
      isDefault: !nestedSlot.page,
      layout: rootIndex >= 0 ? layouts[rootIndex] : null,
      name: nestedSlot.name,
      nestedSlots: nestedSlot.nestedSlots,
      ownerTreePosition: ownerBase + (nestedSlot.ownerTreePosition ?? 0),
      page: nestedSlot.page ?? nestedSlot.default,
      pageTreePosition: nestedSlot.page ? nestedSlot.pageTreePosition : null,
      routeSegments: nestedSlot.page ? nestedSlot.routeSegments : null,
    };
  });
}

function getParallelSegments(
  options: ResolveAppPageSegmentConfigOptions,
): readonly (AppRouteSegmentConfigModule | null | undefined)[] {
  if (!options.parallelBranches) return options.parallelSegments ?? [];
  return options.parallelBranches.flatMap((branch) =>
    branch
      ? [
          branch.layout,
          ...(branch.configLayouts ?? []),
          branch.page,
          ...collectNestedSlotSegmentModules(branch.nestedSlots),
        ]
      : [],
  );
}

/**
 * A chain's `dynamic`, outermost segment first: a descendant's value
 * overrides its ancestors', and `force-dynamic` sticks.
 */
function resolveChainDynamicConfig(
  chain: readonly (AppRouteSegmentConfigModule | null | undefined)[],
): AppRouteSegmentDynamic | undefined {
  let dynamicConfig: AppRouteSegmentDynamic | undefined;
  for (const segment of chain) {
    if (!isRouteSegmentDynamic(segment?.dynamic)) continue;
    dynamicConfig = dynamicConfig === "force-dynamic" ? "force-dynamic" : segment.dynamic;
  }
  return dynamicConfig;
}

type ParallelOverrideConfig = Pick<AppRouteSegmentConfigModule, "dynamic" | "runtime">;

/**
 * The `dynamic` and `runtime` of a slot whose layouts have their own `@slot`s,
 * one value reduced over the slot's whole subtree: its root layout, its other
 * layouts, its page or default, and its nested slots, recursively. Next.js's
 * collectAppPageSegments visits the loader tree breadth-first and
 * reduceAppConfig overwrites both as it goes, so a deeper segment's value
 * overrides its ancestors' (a nested page's over the slot layout that owns
 * it, a slot's inside a nested layout over that layout's). `force-dynamic`
 * sticks, as on the main chain. The slot then counts as one parallel value.
 * https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/segment-config/app/app-segments.ts
 * https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/utils.ts
 */
function reduceBranchWithNestedSlotsOverrideConfig(
  branch: ParallelAppPageSegmentConfigBranch,
): ParallelOverrideConfig {
  const chain = collectBranchModulesByDepth(branch);
  return {
    dynamic: resolveChainDynamicConfig(chain),
    runtime: resolveAppPageStaticGenerationRuntime(chain.map((segment) => segment?.runtime)),
  };
}

/**
 * A slot's modules in the order Next.js's collectAppPageSegments visits its
 * loader tree: breadth-first from the slot's root, each segment's `children`
 * before its parallel routes, and those by folder name. Its root layout, its
 * other layouts, its page or default, and its nested slots, recursively.
 */
function collectBranchModulesByDepth(
  branch: ParallelAppPageSegmentConfigBranch,
): (AppRouteSegmentConfigModule | null | undefined)[] {
  const queue = [
    buildNestedSlotSegmentTree({
      layouts: [branch.layout, ...(branch.configLayouts ?? [])],
      layoutTreePositions: [0, ...(branch.configLayoutTreePositions ?? [])],
      nestedSlots: branch.nestedSlots,
      page: branch.page,
      pageTreePosition: branch.pageTreePosition,
      routeSegments: branch.routeSegments,
    }),
  ];
  const modules: (AppRouteSegmentConfigModule | null | undefined)[] = [];
  for (let index = 0; index < queue.length; index++) {
    const node = queue[index];
    modules.push(...node.modules);
    queue.push(...node.children);
  }
  return modules;
}

type SegmentTreeNode = {
  modules: (AppRouteSegmentConfigModule | null | undefined)[];
  /** `children` first, then the segment's parallel routes. */
  children: SegmentTreeNode[];
};

/**
 * A nested slot's loader tree: a folder segment for each level from its root
 * down to its page's folder (`pageTreePosition`, which counts route groups),
 * holding that folder's layouts, with the page below the last one. Each
 * folder's own slots follow its `children`, by folder name. A default is a
 * lone segment, or, when its root layout's slots match, that layout's child.
 */
function buildNestedSlotSegmentTree(nestedSlot: NestedSlotSegmentModules): SegmentTreeNode {
  const layouts = nestedSlot.layouts ?? [];
  const layoutTreePositions = nestedSlot.layoutTreePositions ?? [];
  const leaf: SegmentTreeNode = {
    modules: [nestedSlot.page ?? nestedSlot.default],
    children: [],
  };
  if (!nestedSlot.page && layouts.length === 0) return leaf;
  const leafFolder = nestedSlot.page
    ? (nestedSlot.pageTreePosition ??
      Math.max((nestedSlot.routeSegments ?? []).length, ...layoutTreePositions))
    : 0;
  const ownedSlots = new Map<number, NestedSlotSegmentModules[]>();
  for (const child of nestedSlot.nestedSlots ?? []) {
    const owner = child.ownerTreePosition ?? 0;
    ownedSlots.set(owner, [...(ownedSlots.get(owner) ?? []), child]);
  }
  let node = leaf;
  for (let position = leafFolder; position >= 0; position--) {
    node = {
      modules: layouts.filter((_, index) => (layoutTreePositions[index] ?? 0) === position),
      children: [
        node,
        ...[...(ownedSlots.get(position) ?? [])]
          .sort((a, b) => compareFolderNames(a.name ?? "", b.name ?? ""))
          .map(buildNestedSlotSegmentTree),
      ],
    };
  }
  return node;
}

type ParallelFetchCacheGroup = {
  /** Whether a later plain value overrides an earlier one of the group. */
  reducesInDepthOrder: boolean;
  segments: readonly (AppRouteSegmentConfigModule | null | undefined)[];
};

/**
 * The parallel segments `fetchCache` reads, by slot. A slot without nested
 * slots keeps its first plain value (see resolveAppPageSegmentConfig). A slot
 * with nested slots is its whole subtree in loader-tree depth order, where a
 * deeper plain value overrides its ancestors', as reduceAppConfig overwrites
 * `fetchCache` (see reduceBranchWithNestedSlotsOverrideConfig).
 */
function getParallelFetchCacheGroups(
  options: Pick<ResolveAppPageSegmentConfigOptions, "parallelBranches" | "parallelSegments">,
): readonly ParallelFetchCacheGroup[] {
  if (!options.parallelBranches) {
    return [{ reducesInDepthOrder: false, segments: options.parallelSegments ?? [] }];
  }
  return options.parallelBranches.flatMap((branch): ParallelFetchCacheGroup[] =>
    branch
      ? branch.nestedSlots?.length
        ? [{ reducesInDepthOrder: true, segments: collectBranchModulesByDepth(branch) }]
        : [
            {
              reducesInDepthOrder: false,
              segments: [branch.layout, ...(branch.configLayouts ?? []), branch.page],
            },
          ]
      : [],
  );
}

/**
 * The parallel values `dynamic` and `runtime` read, where the first one set
 * wins (see resolveAppPageSegmentConfig): each slot module, or, for a slot
 * with nested slots, its whole subtree's reduced value.
 */
function getParallelOverrideConfigs(
  options: Pick<ResolveAppPageSegmentConfigOptions, "parallelBranches" | "parallelSegments">,
): readonly (ParallelOverrideConfig | null | undefined)[] {
  if (!options.parallelBranches) return options.parallelSegments ?? [];
  return options.parallelBranches.flatMap((branch) =>
    branch
      ? branch.nestedSlots?.length
        ? [reduceBranchWithNestedSlotsOverrideConfig(branch)]
        : [branch.layout, ...(branch.configLayouts ?? []), branch.page]
      : [],
  );
}

/** Resolve the effective `dynamic` mode using the same traversal semantics as rendering. */
export function resolveAppPageDynamicConfig(
  options: Pick<
    ResolveAppPageSegmentConfigOptions,
    "layouts" | "page" | "parallelBranches" | "parallelSegments"
  >,
): AppRouteSegmentDynamic | undefined {
  let dynamicConfig = resolveChainDynamicConfig([...(options.layouts ?? []), options.page]);

  for (const segment of getParallelOverrideConfigs(options)) {
    if (segment?.dynamic === "force-dynamic") {
      dynamicConfig = "force-dynamic";
    } else if (dynamicConfig === undefined && isRouteSegmentDynamic(segment?.dynamic)) {
      dynamicConfig = segment.dynamic;
    }
  }

  return dynamicConfig;
}

/**
 * A route's `dynamicParams`: `false` when any of its segments sets it so,
 * else `true` when one sets `true`.
 *
 * Next.js rejects the params its generators don't list only where it
 * prerenders the route's paths, which `validateAppPageRouteDynamicParams`
 * checks: never for a route that runs on the edge runtime, or in production
 * for `dynamic = "force-dynamic"` or `revalidate = 0`, and otherwise when
 * `generateStaticParams` sits at or below the route's last dynamic segment.
 * Such a route without one renders any params, as a dynamic route. With
 * `cacheComponents`, and in production for `dynamic = "force-static"` or
 * `"error"`, Next.js prerenders the route's paths whatever its generators
 * give. It also prerenders them when the generators give every row every
 * one of the route's URL params.
 * https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/static-paths/app.ts
 */
export function resolveAppPageDynamicParamsConfig(
  options: Pick<
    ResolveAppPageSegmentConfigOptions,
    "layouts" | "page" | "parallelBranches" | "parallelSegments"
  >,
): boolean | undefined {
  const parallelSegments = getParallelSegments(options);
  const segments = [...(options.layouts ?? []), options.page, ...parallelSegments];
  let dynamicParamsConfig: boolean | undefined;

  for (const segment of segments) {
    if (segment?.dynamicParams === false) {
      dynamicParamsConfig = false;
    } else if (segment?.dynamicParams === true && dynamicParamsConfig !== false) {
      dynamicParamsConfig = true;
    }
  }

  return dynamicParamsConfig;
}

function isCacheFetchCacheMode(value: FetchCacheMode): boolean {
  return value === "default-cache" || value === "force-cache" || value === "only-cache";
}

function describeFetchCacheConflict(value: FetchCacheMode): string {
  return `Route segment config has incompatible fetchCache values including "${value}".`;
}

/**
 * Resolve the route segment config that applies to an App page route.
 *
 * Next.js collects config from every segment in the loader tree and reduces it
 * into the effective route config. The generated vinext entry already knows
 * the concrete layout/page modules for a route, so it should only describe
 * those modules and delegate the behavior to this helper.
 */
export function resolveAppPageSegmentConfig(
  options: ResolveAppPageSegmentConfigOptions,
): EffectiveAppPageSegmentConfig {
  const segments = [...(options.layouts ?? []), options.page];
  // Reduction strategies differ by field:
  // - dynamic: child segments override parents.
  // - dynamicParams: false is sticky across the route tree.
  // - fetchCache: force/only modes take route-level precedence and reject conflicts.
  // - revalidate: the shortest numeric interval wins.
  const dynamicConfig = resolveAppPageDynamicConfig(options);
  const config: EffectiveAppPageSegmentConfig = {
    ...(dynamicConfig === undefined ? {} : { dynamicConfig }),
    revalidateSeconds: null,
  };
  config.dynamicParamsConfig = resolveAppPageDynamicParamsConfig(options);
  let hasForceCache = false;
  let hasForceNoStore = false;
  let hasOnlyCache = false;
  let hasOnlyNoStore = false;
  // The value that first put `only-cache` and `only-no-store` in the route.
  // A `force-*` mode anywhere in the route suppresses that conflict, so it is
  // checked once every segment has been read.
  let onlyModeConflict: FetchCacheMode | undefined;
  let hasParentDefaultNoStore = false;

  const primaryRuntime = resolveAppPageStaticGenerationRuntime(
    segments.map((segment) => segment?.runtime),
  );
  if (primaryRuntime !== undefined) config.runtime = primaryRuntime;
  // Next.js traverses every parallel branch. Vinext's flattened route graph
  // does not preserve the exact breadth-first overwrite order, so primary
  // chain values remain authoritative when present, and otherwise the first
  // parallel value sets the route's.
  for (const segment of getParallelOverrideConfigs(options)) {
    if (config.runtime !== undefined) break;
    const runtime = segment?.runtime;
    if (isRouteSegmentRuntime(runtime)) config.runtime = runtime;
  }

  for (const segment of segments) {
    if (!segment) continue;

    if (isRouteSegmentFetchCache(segment.fetchCache)) {
      const fetchCache = segment.fetchCache;

      if (hasParentDefaultNoStore && (fetchCache === "auto" || isCacheFetchCacheMode(fetchCache))) {
        throw new Error(describeFetchCacheConflict(fetchCache));
      }

      if (fetchCache === "force-cache") hasForceCache = true;
      if (fetchCache === "force-no-store") hasForceNoStore = true;
      if (fetchCache === "only-cache") hasOnlyCache = true;
      if (fetchCache === "only-no-store") hasOnlyNoStore = true;
      onlyModeConflict ??= hasOnlyCache && hasOnlyNoStore ? fetchCache : undefined;

      if (hasForceCache && hasForceNoStore) {
        throw new Error(describeFetchCacheConflict(fetchCache));
      }

      if (fetchCache === "default-no-store") {
        hasParentDefaultNoStore = true;
      }

      if (hasForceCache) {
        config.fetchCache = "force-cache";
      } else if (hasForceNoStore) {
        config.fetchCache = "force-no-store";
      } else if (hasOnlyCache) {
        config.fetchCache = "only-cache";
      } else if (hasOnlyNoStore) {
        config.fetchCache = "only-no-store";
      } else {
        config.fetchCache = fetchCache;
      }
    }

    config.revalidateSeconds = resolveRevalidateSeconds(
      config.revalidateSeconds,
      segment.revalidate,
    );
  }

  // The slot whose plain value set the route's, when it reduces in depth order.
  let plainFetchCacheGroup: ParallelFetchCacheGroup | undefined;
  for (const group of getParallelFetchCacheGroups(options)) {
    for (const segment of group.segments) {
      if (!segment) continue;

      // Sticky route-wide constraints aggregate across every active branch.
      if (isRouteSegmentFetchCache(segment.fetchCache)) {
        const fetchCache = segment.fetchCache;
        if (
          hasParentDefaultNoStore &&
          (fetchCache === "auto" || isCacheFetchCacheMode(fetchCache))
        ) {
          throw new Error(describeFetchCacheConflict(fetchCache));
        }
        if (fetchCache === "force-cache") hasForceCache = true;
        if (fetchCache === "force-no-store") hasForceNoStore = true;
        if (fetchCache === "only-cache") hasOnlyCache = true;
        if (fetchCache === "only-no-store") hasOnlyNoStore = true;
        onlyModeConflict ??= hasOnlyCache && hasOnlyNoStore ? fetchCache : undefined;
        if (hasForceCache && hasForceNoStore) {
          throw new Error(describeFetchCacheConflict(fetchCache));
        }
        if (fetchCache === "default-no-store") {
          hasParentDefaultNoStore = true;
        }
        if (hasForceCache) config.fetchCache = "force-cache";
        else if (hasForceNoStore) config.fetchCache = "force-no-store";
        else if (hasOnlyCache) config.fetchCache = "only-cache";
        else if (hasOnlyNoStore) config.fetchCache = "only-no-store";
        else if (
          config.fetchCache === undefined ||
          (group.reducesInDepthOrder && plainFetchCacheGroup === group)
        ) {
          // A primary chain's value stays authoritative, and a slot's first
          // value sets the route's; a deeper value in the same nested
          // subtree then overrides it.
          config.fetchCache = fetchCache;
          plainFetchCacheGroup = group;
        }
      }

      config.revalidateSeconds = resolveRevalidateSeconds(
        config.revalidateSeconds,
        segment.revalidate,
      );
    }
  }

  if (onlyModeConflict !== undefined && !hasForceCache && !hasForceNoStore) {
    throw new Error(describeFetchCacheConflict(onlyModeConflict));
  }

  for (const segment of [options.page, ...(options.parallelPages ?? [])]) {
    if (!segment) continue;
    config.dynamicStaleTimeSeconds = resolveDynamicStaleTimeSeconds(
      config.dynamicStaleTimeSeconds,
      segment.unstable_dynamicStaleTime,
    );
  }

  if (config.dynamicConfig === "force-dynamic") {
    config.revalidateSeconds = 0;
  }

  // Static-only dynamic modes supply fetchCache defaults unless a segment does.
  // `dynamic = "force-dynamic"` is handled at the fetch decision layer: it
  // defaults no-config fetches to no-store but must not override explicit
  // per-fetch cache/revalidate options.
  if (config.fetchCache === undefined) {
    if (config.dynamicConfig === "error") {
      config.fetchCache = "only-cache";
    }
  }

  return config;
}

export function resolveAppPageFetchCacheMode(
  options: ResolveAppPageSegmentConfigOptions,
): FetchCacheMode | null {
  return resolveAppPageSegmentConfig(options).fetchCache ?? null;
}

/**
 * Resolve the `fetchCache` segment config exported by a route handler module.
 *
 * Route handlers have no layout chain, so the module's own export applies
 * directly. Mirrors upstream's app-route module, which copies
 * `userland.fetchCache` into the work store before invoking the handler.
 */
export function resolveAppRouteHandlerFetchCacheMode(
  handler: Pick<AppRouteSegmentConfigModule, "fetchCache">,
): FetchCacheMode | null {
  return isRouteSegmentFetchCache(handler.fetchCache) ? handler.fetchCache : null;
}

export function isEdgeRuntime(runtime: string | undefined): boolean {
  return isEdgeApiRuntime(runtime);
}

/**
 * Resolve a `runtime` from a chain of segment values, outermost first: the
 * last valid value wins, as a child's value wins over its parent's.
 * `collectAppPageStaticGenerationRuntimes` supplies the value Next.js uses to
 * decide whether a page can be statically generated.
 */
export function resolveAppPageStaticGenerationRuntime(
  values: readonly unknown[],
): EffectiveAppPageSegmentConfig["runtime"] {
  let runtime: EffectiveAppPageSegmentConfig["runtime"];
  for (const value of values) {
    if (isRouteSegmentRuntime(value)) runtime = value;
  }
  return runtime;
}

/**
 * Where the children slot renders its `default` instead of a page: the
 * main-tree position of the folder that owns it. `null` when children renders
 * a page.
 */
function resolveChildrenDefaultTreePosition(
  childrenSlot: AppPageChildrenSlot | null | undefined,
): number | null {
  if (!childrenSlot || childrenSlot.state === "active") return null;
  return treePathDepth(childrenSlot.ownerTreePath);
}

function treePathDepth(treePath: string): number {
  return treePath.split("/").filter(Boolean).length;
}

/**
 * The `runtime` Next.js's default build (Turbopack) derives for an App page,
 * for `resolveAppPageStaticGenerationRuntime`. It reads the whole loader tree:
 * at each node the values of every parallel branch (children, matched slots
 * and slots that render `default`) merge, and a conflict fails the build; the
 * node's own layout, page or default module then fills in only an unset value.
 * So an edge slot page next to a Node children page makes the route edge.
 * https://github.com/vercel/next.js/blob/v16.2.7/crates/next-core/src/segment_config.rs#L1323-L1357
 * https://github.com/vercel/next.js/blob/v16.2.7/crates/next-core/src/next_app/app_page_entry.rs#L40-L41
 */
export function collectAppPageStaticGenerationRuntimes(
  options: Parameters<typeof collectAppPageStaticParamsWalkSegments>[0],
): unknown[] {
  const segments = collectAppPageStaticParamsWalkSegments(options);
  const isAt = (segment: AppPageStaticParamsWalkSegment, treePath: readonly number[]) =>
    segment.treePath.length === treePath.length &&
    treePath.every((index, depth) => segment.treePath[depth] === index);
  const resolveAt = (treePath: readonly number[]): EffectiveAppPageSegmentConfig["runtime"] => {
    let runtime: EffectiveAppPageSegmentConfig["runtime"];
    for (const segment of segments) {
      if (
        segment.treePath.length === treePath.length + 1 &&
        treePath.every((index, depth) => segment.treePath[depth] === index)
      ) {
        runtime = mergeParallelRuntime(runtime, resolveAt(segment.treePath));
      }
    }
    if (runtime !== undefined) return runtime;
    const own = segments.find((segment) => isAt(segment, treePath));
    const segmentModule = own?.identity[1] as AppRouteSegmentConfigModule | null | undefined;
    return resolveAppPageStaticGenerationRuntime([segmentModule?.runtime]);
  };
  return [resolveAt([])];
}

/**
 * Merge a parallel branch's runtime into its siblings'. Next.js fails the
 * build when two siblings set different values; the edge one is kept here,
 * since it keeps the route out of static generation either way.
 */
function mergeParallelRuntime(
  current: EffectiveAppPageSegmentConfig["runtime"],
  sibling: EffectiveAppPageSegmentConfig["runtime"],
): EffectiveAppPageSegmentConfig["runtime"] {
  if (current === undefined) return sibling;
  if (sibling === undefined || current === sibling) return current;
  return isEdgeRuntime(current) ? current : sibling;
}

/**
 * One segment of an App page's loader tree, as Next.js's build visits it when
 * it classifies the route.
 */
export type AppPageStaticParamsWalkSegment = {
  /** Whether the segment is a dynamic URL segment (`[slug]`, `[...slug]`). */
  dynamic: boolean;
  /** Whether the segment's layout (or page) exports `generateStaticParams`. */
  generateStaticParams: boolean;
  /**
   * The segment name and the file that supplies its module. Next.js visits
   * each distinct pair once, so a slot's layout-less `[slug]` folder that
   * repeats the main tree's does not count twice.
   */
  identity: readonly [name: string, file: unknown];
  /**
   * The segment's position in the loader tree: its index among its parent's
   * children at each level, from the root. The root layout's segment is `[]`.
   */
  treePath: readonly number[];
};

function compareTreePaths(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) return a.length - b.length;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

/**
 * Whether `generateStaticParams` is exported at or below the route's last
 * dynamic segment: by that segment's layout, a deeper layout, or the page.
 * Next.js classifies such a route as SSG (static generation with an on-demand
 * fallback). A dynamic-segment route without it is dynamic (ƒ) and is never
 * full-page cached.
 *
 * Port of Next.js's `lastDynamicSegmentHadGenerateStaticParams` walk: segments
 * are visited breadth-first, a dynamic segment without `generateStaticParams`
 * clears the flag, and any segment with it sets the flag.
 * https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/build/static-paths/app.ts#L926-L935
 * https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/build/segment-config/app/app-segments.ts#L72-L126
 */
export function lastDynamicSegmentHasGenerateStaticParams(
  segments: readonly AppPageStaticParamsWalkSegment[],
): boolean {
  const visited: AppPageStaticParamsWalkSegment["identity"][] = [];
  const ordered = [...segments].sort((a, b) => compareTreePaths(a.treePath, b.treePath));
  let hasGenerateStaticParams = false;

  for (const segment of ordered) {
    const [name, file] = segment.identity;
    if (visited.some(([seenName, seenFile]) => seenName === name && seenFile === file)) continue;
    visited.push(segment.identity);

    if (segment.dynamic && !segment.generateStaticParams) {
      hasGenerateStaticParams = false;
    } else if (segment.generateStaticParams) {
      hasGenerateStaticParams = true;
    }
  }

  return hasGenerateStaticParams;
}

const PAGE_SEGMENT_NAME = "__PAGE__";

function hasGenerateStaticParamsExport(
  segment: AppRouteSegmentConfigModule | null | undefined,
): boolean {
  return typeof segment?.generateStaticParams === "function";
}

const DEFAULT_SEGMENT_NAME = "__DEFAULT__";

/**
 * Collect the loader-tree segments of an App page route from its layout, page
 * and parallel-slot modules, for `lastDynamicSegmentHasGenerateStaticParams`.
 *
 * Children follow the loader tree Next.js's default build (Turbopack) makes:
 * `children` first, then every slot in folder-name order, whether it matched
 * a page or renders `default`. A default slot is a single `__DEFAULT__`
 * segment without the slot's layout.
 * https://github.com/vercel/next.js/blob/v16.2.7/crates/next-core/src/app_structure.rs#L1489-L1511
 * https://github.com/vercel/next.js/blob/v16.2.7/crates/next-core/src/app_structure.rs#L1515-L1548
 */
export function collectAppPageStaticParamsWalkSegments(
  options: Pick<
    ResolveAppPageSegmentConfigOptions,
    "layoutTreePositions" | "layouts" | "page" | "parallelBranches" | "routeSegments"
  > & { childrenSlot?: AppPageChildrenSlot | null },
): AppPageStaticParamsWalkSegment[] {
  // When children renders the owner's `default`, the route's deeper URL
  // segments come from a slot, and the main tree ends at the owner with a
  // `__DEFAULT__` segment in the children position.
  const childrenDefaultPosition = resolveChildrenDefaultTreePosition(options.childrenSlot);
  const routeSegments =
    childrenDefaultPosition === null
      ? (options.routeSegments ?? [])
      : (options.routeSegments ?? []).slice(0, childrenDefaultPosition);
  const layoutsByPosition = new Map<number, AppRouteSegmentConfigModule>();
  options.layouts?.forEach((layout, index) => {
    if (layout) layoutsByPosition.set(options.layoutTreePositions?.[index] ?? 0, layout);
  });

  const branchesByOwner = new Map<number, ParallelAppPageSegmentConfigBranch[]>();
  for (const branch of options.parallelBranches ?? []) {
    if (!branch) continue;
    const owner = Math.min(
      branch.ownerTreePosition ??
        routeSegments.length - (branch.isDefault ? 0 : (branch.routeSegments ?? []).length),
      routeSegments.length,
    );
    branchesByOwner.set(owner, [...(branchesByOwner.get(owner) ?? []), branch]);
  }

  const segments: AppPageStaticParamsWalkSegment[] = [];
  let treePath: number[] = [];
  // A folder's segment takes its module from the folder's layout. The page is
  // a child segment of the deepest folder.
  for (let position = 0; position <= routeSegments.length + 1; position++) {
    if (position <= routeSegments.length) {
      const name = position === 0 ? "" : routeSegments[position - 1];
      const layout = layoutsByPosition.get(position);
      segments.push({
        dynamic: position > 0 && isDynamicSegment(name),
        generateStaticParams: hasGenerateStaticParamsExport(layout),
        identity: [name, layout],
        treePath,
      });
    } else {
      segments.push({
        dynamic: false,
        generateStaticParams: hasGenerateStaticParamsExport(options.page),
        identity: [PAGE_SEGMENT_NAME, options.page ?? undefined],
        treePath,
      });
      break;
    }

    // `children` takes index 0; the slots follow it.
    const slots = [...(branchesByOwner.get(position) ?? [])].sort((a, b) =>
      compareFolderNames(a.name ?? "", b.name ?? ""),
    );
    slots.forEach((branch, index) => {
      const slotPath = [...treePath, index + 1];
      if (branch.isDefault && branch.nestedSlots?.length) {
        // A default renders inside the slot's root layout when one of that
        // layout's own slots matches (see findNestedParallelSlots).
        segments.push(
          {
            dynamic: false,
            generateStaticParams: hasGenerateStaticParamsExport(branch.layout),
            identity: [`@${branch.name ?? ""}`, branch.layout ?? undefined],
            treePath: slotPath,
          },
          {
            dynamic: false,
            generateStaticParams: hasGenerateStaticParamsExport(branch.page),
            identity: [DEFAULT_SEGMENT_NAME, branch.page ?? undefined],
            treePath: [...slotPath, 0],
          },
          ...collectNestedSlotChildSegments(branch.nestedSlots, slotPath),
        );
      } else if (branch.isDefault) {
        segments.push({
          dynamic: false,
          generateStaticParams: hasGenerateStaticParamsExport(branch.page),
          identity: [DEFAULT_SEGMENT_NAME, branch.page ?? undefined],
          treePath: slotPath,
        });
      } else {
        segments.push(...collectActiveSlotSegments(branch, slotPath));
      }
    });
    if (position === childrenDefaultPosition) {
      segments.push({
        dynamic: false,
        generateStaticParams: hasGenerateStaticParamsExport(options.page),
        identity: [DEFAULT_SEGMENT_NAME, options.page ?? undefined],
        treePath: [...treePath, 0],
      });
      break;
    }
    treePath = [...treePath, 0];
  }

  return segments;
}

function collectActiveSlotSegments(
  branch: ParallelAppPageSegmentConfigBranch,
  slotPath: readonly number[],
): AppPageStaticParamsWalkSegment[] {
  const branchSegments = branch.routeSegments ?? [];
  const configLayoutsByPosition = new Map<number, AppRouteSegmentConfigModule>();
  branch.configLayouts?.forEach((layout, index) => {
    if (layout) configLayoutsByPosition.set(branch.configLayoutTreePositions?.[index] ?? 0, layout);
  });

  const segments: AppPageStaticParamsWalkSegment[] = [
    {
      dynamic: false,
      generateStaticParams: hasGenerateStaticParamsExport(branch.layout),
      identity: [`@${branch.name ?? ""}`, branch.layout ?? undefined],
      treePath: slotPath,
    },
  ];
  // Each folder inside the slot has one child: the next folder, then the page.
  // Route groups are folders too, though `routeSegments` omits them: the
  // page sits below its own folder (`pageTreePosition`), and a group's layout
  // has a tree position.
  const depth = Math.max(
    branch.pageTreePosition ?? 0,
    branchSegments.length,
    ...(branch.configLayoutTreePositions ?? []),
  );
  let treePath = [...slotPath];
  for (let index = 0; index < depth; index++) {
    treePath = [...treePath, 0];
    const name = branchSegments[index];
    const layout = configLayoutsByPosition.get(index + 1);
    segments.push({
      dynamic: name !== undefined && isDynamicSegment(name),
      generateStaticParams: hasGenerateStaticParamsExport(layout),
      identity: [name ?? "", layout],
      treePath,
    });
  }
  segments.push({
    dynamic: false,
    generateStaticParams: hasGenerateStaticParamsExport(branch.page),
    identity: [PAGE_SEGMENT_NAME, branch.page ?? undefined],
    treePath: [...treePath, 0],
  });
  segments.push(...collectNestedSlotChildSegments(branch.nestedSlots, slotPath));
  return segments;
}

/**
 * The segments of a branch's nested slots, each a parallel route of the
 * folder that owns it, after that folder's `children` (Next.js's
 * collectAppPageSegments walks every parallel route of the loader tree).
 * `branchPath` is the tree path of the branch's root; a folder `p` levels
 * below it is its `p`-th `children` descendant.
 */
function collectNestedSlotChildSegments(
  nestedSlots: readonly NestedSlotSegmentModules[] | null | undefined,
  branchPath: readonly number[],
): AppPageStaticParamsWalkSegment[] {
  const byOwner = new Map<number, NestedSlotSegmentModules[]>();
  for (const nestedSlot of nestedSlots ?? []) {
    const owner = nestedSlot.ownerTreePosition ?? 0;
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), nestedSlot]);
  }
  const segments: AppPageStaticParamsWalkSegment[] = [];
  for (const [owner, ownedSlots] of byOwner) {
    const ownerPath = [...branchPath, ...Array.from({ length: owner }, () => 0)];
    [...ownedSlots]
      .sort((a, b) => compareFolderNames(a.name ?? "", b.name ?? ""))
      .forEach((nestedSlot, index) => {
        segments.push(...collectNestedSlotSegments(nestedSlot, [...ownerPath, index + 1]));
      });
  }
  return segments;
}

/**
 * A nested slot's segments. Its `generateStaticParams` aren't run, at build
 * or in a `dynamicParams = false` check, so none counts as having one: a
 * generator that never runs must not make the route SSG-eligible.
 */
function collectNestedSlotSegments(
  nestedSlot: NestedSlotSegmentModules,
  slotPath: readonly number[],
): AppPageStaticParamsWalkSegment[] {
  const layoutsByPosition = new Map<number, AppRouteSegmentConfigModule>();
  nestedSlot.layouts?.forEach((layout, index) => {
    if (layout) layoutsByPosition.set(nestedSlot.layoutTreePositions?.[index] ?? 0, layout);
  });
  const leafName = nestedSlot.page ? PAGE_SEGMENT_NAME : DEFAULT_SEGMENT_NAME;
  const leaf = nestedSlot.page ?? nestedSlot.default ?? undefined;
  if (!nestedSlot.page && layoutsByPosition.size === 0) {
    // An unmatched slot is a lone `__DEFAULT__` segment.
    return [
      {
        dynamic: false,
        generateStaticParams: false,
        identity: [leafName, leaf],
        treePath: slotPath,
      },
    ];
  }
  const rootLayout = layoutsByPosition.get(0);
  const segments: AppPageStaticParamsWalkSegment[] = [
    {
      dynamic: false,
      generateStaticParams: false,
      identity: [`@${nestedSlot.name ?? ""}`, rootLayout],
      treePath: slotPath,
    },
  ];
  const branchSegments = nestedSlot.page ? (nestedSlot.routeSegments ?? []) : [];
  const depth = nestedSlot.page
    ? Math.max(
        nestedSlot.pageTreePosition ?? 0,
        branchSegments.length,
        ...(nestedSlot.layoutTreePositions ?? []),
      )
    : 0;
  let treePath = [...slotPath];
  for (let index = 0; index < depth; index++) {
    treePath = [...treePath, 0];
    const name = branchSegments[index];
    const layout = layoutsByPosition.get(index + 1);
    segments.push({
      dynamic: name !== undefined && isDynamicSegment(name),
      generateStaticParams: false,
      identity: [name ?? "", layout],
      treePath,
    });
  }
  segments.push({
    dynamic: false,
    generateStaticParams: false,
    identity: [leafName, leaf],
    treePath: [...treePath, 0],
  });
  segments.push(...collectNestedSlotChildSegments(nestedSlot.nestedSlots, slotPath));
  return segments;
}

/**
 * Whether an App page route exports `generateStaticParams` at or below its last
 * dynamic segment, read from its layout, page and parallel-slot modules.
 */
export function hasAppPageGenerateStaticParamsAtLastDynamicSegment(
  options: Parameters<typeof collectAppPageStaticParamsWalkSegments>[0],
): boolean {
  return lastDynamicSegmentHasGenerateStaticParams(collectAppPageStaticParamsWalkSegments(options));
}

/**
 * Whether Next.js would classify an App page route as static or SSG from its
 * config alone. Only such routes are full-page cache candidates; every other
 * route renders per request with real values and is never ISR-cached.
 *
 * - `runtime = "edge"` disables static generation, whatever else the route
 *   sets.
 * - `dynamic = "force-dynamic"` and `revalidate = 0` are dynamic.
 * - `dynamic = "force-static"` and `dynamic = "error"` are static.
 * - Otherwise a route is static when it has no dynamic segments, or when
 *   `generateStaticParams` sits at or below its last dynamic segment.
 *
 * Next.js also treats a route as SSG when an ancestor's `generateStaticParams`
 * returns every pathname param (`hadAllParamsGenerated`). That depends on the
 * generator's output, so such a route is treated as dynamic here. Dispatch
 * stores it only once its `dynamicParams = false` check has run the
 * generators and shown that. Adding `generateStaticParams` to the last
 * dynamic segment (even returning `[]`) opts it in, on both.
 *
 * https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/build/index.ts#L2333-L2408
 */
export function isAppPageStaticEligible(options: {
  dynamicConfig?: string;
  hasGenerateStaticParams: boolean;
  isDynamicRoute: boolean;
  isStaticGenerationEdgeRuntime: boolean;
  revalidateSeconds: number | null;
}): boolean {
  if (options.isStaticGenerationEdgeRuntime) return false;
  if (options.dynamicConfig === "force-dynamic" || options.revalidateSeconds === 0) return false;
  if (options.dynamicConfig === "force-static" || options.dynamicConfig === "error") return true;
  return !options.isDynamicRoute || options.hasGenerateStaticParams;
}

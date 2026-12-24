import type { FetchCacheMode } from "vinext/shims/fetch-cache";
import {
  collectAppPageStaticGenerationRuntimes,
  collectAppPageStaticParamsWalkSegments,
  collectNestedSlotLeafModules,
  type NestedSlotSegmentModules,
  isAppPageStaticEligible,
  isEdgeRuntime,
  lastDynamicSegmentHasGenerateStaticParams,
  resolveAppPageDynamicParamsConfig,
  resolveAppPageSegmentConfig,
  resolveAppPageStaticGenerationRuntime,
} from "./app-segment-config.js";
import { SIBLING_PAGE_INTERCEPT_SLOT_KEY } from "./app-rsc-route-matching.js";
import { withoutInterceptionMarker } from "../routing/route-pattern.js";
import { isInvisibleSegment } from "../routing/utils.js";
import { compareFolderNames } from "../utils/compare.js";
import {
  resolveAppPageGenerateStaticParamsSources,
  type GenerateStaticParamsSource,
} from "./app-page-request.js";

type SegmentModule = Record<string, unknown>;

type AppPageInterceptSegmentConfigSlot = {
  configLayouts?: readonly (SegmentModule | null | undefined)[] | null;
  configLayoutTreePositions?: readonly number[] | null;
  default?: SegmentModule | null;
  layout?: SegmentModule | null;
  layoutIndex?: number;
  name?: string;
  nestedSlots?: readonly NestedSlotSegmentModules[] | null;
  ownerTreePosition?: number | null;
  page?: SegmentModule | null;
  pageTreePosition?: number | null;
  routeSegments?: readonly string[] | null;
};

/** The parts of the route an interception renders under that its config reads. */
export type AppPageInterceptSegmentConfigRoute = {
  layouts?: readonly (SegmentModule | null | undefined)[];
  layoutTreePositions?: readonly number[];
  routeSegments?: readonly string[];
  slots?: Readonly<Record<string, AppPageInterceptSegmentConfigSlot>> | null;
};

/** The parts of the interception's options its config reads. */
export type AppPageInterceptSegmentConfigOptions = {
  interceptBranchSegments?: readonly string[] | null;
  /**
   * The slots of the intercepting route's own layouts (an
   * `AppPageInterceptBranchSlots`, see app-page-route-wiring.tsx).
   */
  interceptBranchSlots?: unknown;
  interceptLayoutSegments?: readonly (readonly string[])[] | null;
  interceptLayouts?: readonly unknown[] | null;
  interceptOwnerDefault?: unknown;
  /**
   * The slot owner's `default`, which the interception's own loader tree puts
   * in children, for its generators and `dynamicParams` alone.
   */
  interceptOwnerDefaultForStaticParams?: unknown;
  interceptPage?: unknown;
  interceptSlotKey: string;
  interceptSourcePageSegments?: readonly string[] | null;
  rendersWholeInterceptingRoute?: boolean;
};

export type AppPageInterceptSegmentConfig = {
  dynamicConfig: string | undefined;
  dynamicParamsConfig: boolean | undefined;
  dynamicStaleTimeSeconds: number | undefined;
  fetchCacheMode: FetchCacheMode | null;
  /** The interception's own `generateStaticParams` chain, which its params must match. */
  generateStaticParams: GenerateStaticParamsSource[];
  /** Whether any segment of the interception exports `generateStaticParams`. */
  hasAnyGenerateStaticParams: boolean;
  /** Whether one sits at or below the interception's last dynamic segment. */
  hasGenerateStaticParams: boolean;
  /** Whether the interception's own segments choose the edge runtime. */
  isEdgeRuntime: boolean;
  /** Whether the interception's route has a dynamic segment. */
  isDynamicRoute: boolean;
  /** The interception's route segments, which its generators' implicit tags name. */
  routeSegments: readonly string[];
  isStaticEligible: boolean;
  isStaticGenerationEdgeRuntime: boolean;
  revalidateSeconds: number | null;
  /** The `dynamic` of the interception's own tree, which its params check reads. */
  staticParamsDynamicConfig: string | undefined;
  /** The `revalidate` of the interception's own tree, which its params check reads. */
  staticParamsRevalidateSeconds: number | null;
};

/**
 * The slots of a layout in the interception's own tree, as parallel branches
 * of that tree: each owned at its layout's folder (`ownerBase` plus the
 * nested slot's own owner position), with the layout at its root, its other
 * layouts, and its page, or its default.
 */
function toInterceptNestedSlotBranches(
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

/**
 * The interception's route as Next.js names it in errors, or null without its
 * page's directories. Next.js renders an interception as its own page, named
 * by normalizeAppPath from that page's path: without groups and slots, with
 * the marker (`app/feed/@modal/(.)photos/[id]/page` is `/feed/(.)photos/[id]`).
 * The route graph's branch segments drop the marker, so this reads the page's
 * own directories, with escaped underscores restored as Next.js's
 * normalizeAppPageEntryPathname restores them (`%5Fsites` is `_sites`), and
 * nothing else decoded.
 */
export function appPageInterceptRouteName(
  sourcePageSegments: readonly string[] | null | undefined,
): string | null {
  if (!sourcePageSegments) return null;
  const visible = sourcePageSegments.filter((segment) => !isInvisibleSegment(segment));
  return `/${visible.join("/")}`.replace(/%5F/g, "_");
}

/**
 * Next.js renders an interception as its own route, whose loader tree holds
 * the owner's layouts and the intercepting page, never the source's page, so
 * its segment config comes from those modules alone. A sibling intercept's
 * branch takes the children position below its owner folder; a slot
 * intercept's branch takes its slot, beside the other slots of the owner's
 * layouts, and children renders the owner's default. Rendered whole, for a
 * source that shares none of that tree, the other slots show their defaults
 * too, and the owner's default is one of its segments.
 */
export function resolveAppPageInterceptSegmentConfig(
  route: AppPageInterceptSegmentConfigRoute,
  interceptOpts: AppPageInterceptSegmentConfigOptions,
): AppPageInterceptSegmentConfig {
  const routeLayouts = route.layouts ?? [];
  const routeSegments = route.routeSegments ?? [];
  const isSiblingIntercept = interceptOpts.interceptSlotKey === SIBLING_PAGE_INTERCEPT_SLOT_KEY;
  const interceptedSlot = isSiblingIntercept
    ? undefined
    : route.slots?.[interceptOpts.interceptSlotKey];
  const branchSegments = (interceptOpts.interceptBranchSegments ?? []).map(
    withoutInterceptionMarker,
  );
  const interceptLayouts = (interceptOpts.interceptLayouts ?? []) as readonly (
    | SegmentModule
    | null
    | undefined
  )[];
  const interceptLayoutPositions = (interceptOpts.interceptLayoutSegments ?? []).map(
    (segments) => segments.length,
  );
  // The main-tree position of the folder that owns the interception.
  const ownerPosition = isSiblingIntercept
    ? interceptOpts.interceptSourcePageSegments
      ? interceptOpts.interceptSourcePageSegments.length - branchSegments.length
      : routeSegments.length
    : (interceptedSlot?.ownerTreePosition ??
      route.layoutTreePositions?.[interceptedSlot?.layoutIndex ?? -1] ??
      routeSegments.length);
  const ownerLayoutIndexes = routeLayouts.flatMap((_, index) =>
    (route.layoutTreePositions?.[index] ?? 0) <= ownerPosition ? [index] : [],
  );
  const ownerLayouts = ownerLayoutIndexes.map((index) => routeLayouts[index]);
  const ownerLayoutPositions = ownerLayoutIndexes.map(
    (index) => route.layoutTreePositions?.[index] ?? 0,
  );
  const ownerSegments = routeSegments.slice(0, ownerPosition);
  const page = interceptOpts.interceptPage as SegmentModule | null | undefined;
  const rendersWholeInterceptingRoute =
    !isSiblingIntercept && interceptOpts.rendersWholeInterceptingRoute === true;
  // The other slots of the owner's layouts render beside the interception:
  // a matched one with its own layouts and page, one without a page as a
  // lone `__DEFAULT__` segment, without the slot's layouts.
  const otherSlots = Object.entries(route.slots ?? {}).flatMap(([slotKey, slot]) =>
    slotKey === interceptOpts.interceptSlotKey ||
    (slot.ownerTreePosition ?? route.layoutTreePositions?.[slot.layoutIndex ?? 0] ?? 0) >
      ownerPosition
      ? []
      : [slot],
  );
  const retainedBranches = otherSlots.flatMap((slot) => {
    const slotPage = rendersWholeInterceptingRoute ? null : slot.page;
    return [
      {
        configLayouts: slotPage ? slot.configLayouts : null,
        configLayoutTreePositions: slotPage ? slot.configLayoutTreePositions : null,
        isDefault: !slotPage,
        layout:
          slotPage || (!rendersWholeInterceptingRoute && slot.nestedSlots?.length)
            ? slot.layout
            : null,
        name: slot.name,
        nestedSlots: rendersWholeInterceptingRoute ? null : slot.nestedSlots,
        ownerTreePosition: slot.ownerTreePosition,
        page: slotPage ?? slot.default,
        pageTreePosition: slotPage ? slot.pageTreePosition : null,
        routeSegments: slot.routeSegments,
      },
    ];
  });
  // Next.js visits children before the other slots, and the last segment's
  // value wins, while this reducer keeps the first parallel value, so the
  // owner's default goes after the other slots' defaults.
  if (rendersWholeInterceptingRoute) {
    retainedBranches.push({
      configLayouts: null,
      configLayoutTreePositions: null,
      isDefault: true,
      layout: null,
      name: "children",
      nestedSlots: null,
      ownerTreePosition: ownerPosition,
      page: (interceptOpts.interceptOwnerDefault as SegmentModule | null | undefined) ?? null,
      pageTreePosition: null,
      routeSegments: [],
    });
  }
  const interceptNestedSlots = (
    interceptOpts.interceptBranchSlots as
      | { nestedSlots?: readonly NestedSlotSegmentModules[] | null }
      | null
      | undefined
  )?.nestedSlots;
  const interceptBranch = {
    configLayouts: interceptLayouts,
    configLayoutTreePositions: interceptLayoutPositions,
    layout: interceptedSlot?.layout,
    name: interceptedSlot?.name,
    nestedSlots: interceptNestedSlots,
    ownerTreePosition: ownerPosition,
    page,
    routeSegments: branchSegments,
  };
  // The intercepting route's own layouts render their slots too. A sibling
  // interception's layouts sit on the main chain, from the owner's folder;
  // a slot interception's, inside its slot, a level below.
  const interceptNestedSlotBranches = toInterceptNestedSlotBranches(
    interceptNestedSlots,
    ownerPosition + (isSiblingIntercept ? 0 : 1),
  );
  const siblingTree = {
    layouts: [...ownerLayouts, ...interceptLayouts],
    layoutTreePositions: [
      ...ownerLayoutPositions,
      ...interceptLayoutPositions.map((position) => ownerPosition + position),
    ],
    page,
    routeSegments: [...ownerSegments, ...branchSegments],
  };
  const slotTree = {
    layouts: ownerLayouts,
    layoutTreePositions: ownerLayoutPositions,
    page: null,
    routeSegments: ownerSegments,
  };
  const ownerDefault = (interceptOpts.interceptOwnerDefault ??
    interceptOpts.interceptOwnerDefaultForStaticParams) as SegmentModule | null | undefined;
  // Next.js collects the generators and `dynamicParams` of the interception's
  // loader tree, breadth-first, into one chain, the intercepting page's as a
  // route page's. No other slot matches in that tree, nor does a slot
  // intercept's children, so they take part with their defaults, whatever
  // the source shows in them. A default follows its owner's child segment;
  // a slot intercept's branch starts a level below the slot, so the defaults
  // beside it come before its first segment.
  const defaults = [
    ...(isSiblingIntercept
      ? []
      : [
          {
            module: ownerDefault,
            ownerTreePosition: ownerPosition,
            slot: null,
          },
        ]),
    ...otherSlots.map((slot) => ({
      module: slot.default,
      ownerTreePosition: slot.ownerTreePosition ?? ownerPosition,
      slot: slot.name ?? "",
    })),
  ];
  const slotDepth = isSiblingIntercept ? 0 : 1;
  const chain = [
    ...ownerLayouts.map((module, index) => {
      const position = ownerLayoutPositions[index] ?? 0;
      return { depth: position, isDefault: false, module, position, slot: null };
    }),
    ...(isSiblingIntercept
      ? []
      : [
          {
            depth: ownerPosition + 1,
            isDefault: false,
            module: interceptedSlot?.layout,
            position: ownerPosition,
            slot: interceptedSlot?.name ?? "",
          },
        ]),
    ...defaults.map(({ module, ownerTreePosition, slot }) => ({
      depth: ownerTreePosition + 1,
      isDefault: true,
      module,
      position: ownerTreePosition,
      slot,
    })),
    ...interceptLayouts.map((module, index) => {
      const position = ownerPosition + (interceptLayoutPositions[index] ?? 0);
      return { depth: position + slotDepth, isDefault: false, module, position, slot: null };
    }),
  ].sort(
    // Beside each other, children comes first, then the slots by folder name.
    (a, b) =>
      a.depth - b.depth ||
      (a.slot === null ? (b.slot === null ? 0 : -1) : b.slot === null ? 1 : 0) ||
      compareFolderNames(a.slot ?? "", b.slot ?? ""),
  );
  const layoutChain = chain.filter((entry) => !entry.isDefault);
  const staticParamsTree = {
    fetchCachePerSource: true,
    layouts: chain.map((entry) => entry.module),
    layoutTreePositions: chain.map((entry) => entry.position),
    page,
    routeSegments: siblingTree.routeSegments,
  };
  const dynamicParamsTree = {
    layouts: layoutChain.map((entry) => entry.module),
    page,
    parallelBranches: defaults.map(({ module }) => ({ isDefault: true, page: module })),
  };
  // The intercepting page and its layouts are the route's own segments, so
  // their `dynamic` applies as a page's would, in a slot as well.
  const configLayouts = [
    ...ownerLayouts,
    ...(isSiblingIntercept ? [] : [interceptedSlot?.layout]),
    ...interceptLayouts,
  ];
  const configBranches = [...retainedBranches, ...interceptNestedSlotBranches];
  const config = resolveAppPageSegmentConfig({
    layouts: configLayouts,
    page,
    parallelBranches: configBranches,
    parallelPages: configBranches.flatMap((branch) => [
      branch.page,
      ...collectNestedSlotLeafModules(branch.nestedSlots),
    ]),
  });
  // Next.js classifies the interception from that same tree.
  const defaultBranches = otherSlots.map((slot) => ({
    isDefault: true,
    name: slot.name,
    ownerTreePosition: slot.ownerTreePosition,
    page: slot.default,
  }));
  const staticGenerationTree = isSiblingIntercept
    ? { ...siblingTree, parallelBranches: [...defaultBranches, ...interceptNestedSlotBranches] }
    : {
        ...slotTree,
        childrenSlot: { ownerTreePath: ownerSegments.join("/"), state: "default" as const },
        page: ownerDefault,
        parallelBranches: [...defaultBranches, interceptBranch],
      };
  // As for the whole intercepting route above, the owner's default goes
  // after the other slots' defaults.
  const staticParamsBranches = [
    ...defaultBranches,
    ...(isSiblingIntercept
      ? []
      : [
          {
            isDefault: true,
            name: "children",
            ownerTreePosition: ownerPosition,
            page: ownerDefault,
          },
        ]),
  ];
  const staticParamsTreeConfig = {
    layouts: configLayouts,
    page,
    parallelBranches: staticParamsBranches,
  };
  const staticParamsConfig = resolveAppPageSegmentConfig(staticParamsTreeConfig);
  const walkSegments = collectAppPageStaticParamsWalkSegments(staticGenerationTree);
  const hasGenerateStaticParams = lastDynamicSegmentHasGenerateStaticParams(walkSegments);
  const isDynamicRoute = walkSegments.some((segment) => segment.dynamic);
  const isStaticGenerationEdgeRuntime = isEdgeRuntime(
    resolveAppPageStaticGenerationRuntime(
      collectAppPageStaticGenerationRuntimes(staticGenerationTree),
    ),
  );
  return {
    dynamicConfig: config.dynamicConfig,
    dynamicParamsConfig: resolveAppPageDynamicParamsConfig(dynamicParamsTree),
    dynamicStaleTimeSeconds: config.dynamicStaleTimeSeconds,
    fetchCacheMode: config.fetchCache ?? null,
    // Next.js generates the interception's paths from its own loader tree, so
    // the target page's generators and `dynamicParams` never apply to it.
    generateStaticParams: resolveAppPageGenerateStaticParamsSources(staticParamsTree),
    hasAnyGenerateStaticParams: walkSegments.some((segment) => segment.generateStaticParams),
    hasGenerateStaticParams,
    isDynamicRoute,
    isEdgeRuntime: isEdgeRuntime(config.runtime),
    isStaticEligible: isAppPageStaticEligible({
      dynamicConfig: config.dynamicConfig,
      hasGenerateStaticParams,
      isDynamicRoute,
      isStaticGenerationEdgeRuntime,
      revalidateSeconds: config.revalidateSeconds,
    }),
    isStaticGenerationEdgeRuntime,
    revalidateSeconds: config.revalidateSeconds,
    staticParamsDynamicConfig: staticParamsConfig.dynamicConfig,
    staticParamsRevalidateSeconds: staticParamsConfig.revalidateSeconds,
    // As Next.js's interception page, `club/[slug]/(.)pics/[id]`, names it.
    routeSegments: [...ownerSegments, ...(interceptOpts.interceptBranchSegments ?? [])],
  };
}

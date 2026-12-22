import {
  mergeMetadataEntries,
  mergeParentMetadataEntries,
  mergeViewport,
  postProcessMetadata,
  resolveModuleMetadata as _resolveModuleMetadata,
  resolveModuleViewport,
  type Metadata,
  type MetadataMergeEntry,
  type MetadataMergeKeyCallback,
  type ResolvedViewport,
  type Viewport,
} from "vinext/shims/metadata";
import { runWithFetchDedupe } from "vinext/shims/fetch-cache";
import type { ThenableParamsObserver } from "vinext/shims/thenable-params";
import type { AppPageParams } from "./app-page-boundary.js";
import { tagAppPageMetadataError } from "./app-page-execution.js";
import { createAppMetadataModuleRoute, traceGenerateMetadata } from "./app-metadata-tracing.js";
import { createAppMetadataWarnings } from "./app-metadata-warnings.js";
import { resolveAppPageBranchParams, resolveAppPageSegmentParams } from "./app-page-params.js";
import { canonicalizeAppPageParams } from "./app-page-segment-state.js";
import type { AppPageSegmentFileRange, FileMetadataHeadDataCache } from "./file-based-metadata.js";
import {
  filterMetadataRoutesForSegments,
  routeSegmentsApply,
  routeSegmentsApplyThroughChildren,
} from "./metadata-route-segments.js";
import type { MetadataFileRoute } from "./metadata-routes.js";
import { extractRawRoutePatternParams, routePatternParts } from "../routing/route-pattern.js";
import { isInvisibleSegment, splitPathSegments } from "../routing/utils.js";
import { compareFolderNames } from "../utils/compare.js";
import { searchParamsToRecord } from "../utils/query.js";

/**
 * Wrapped {@link _resolveModuleMetadata} that tags any thrown error with the
 * `APP_PAGE_METADATA_ERROR_MARKER` symbol. The marker lets downstream special-
 * error handling distinguish a `generateMetadata()` redirect/notFound from a
 * page-component redirect/notFound, which matters because metadata is
 * suspended/streamed in Next.js. Its redirects no longer become a plain
 * HTTP 307: RSC navigation rides inside the flight payload (200), streaming
 * document SSR gets an HTML refresh meta tag (200), and html-limited bots
 * get a blocking 307 — whereas page redirects still emit a 307 for SSR.
 * See https://github.com/cloudflare/vinext/issues/1347
 * and Next.js test/e2e/app-dir/metadata-streaming.
 */
async function resolveModuleMetadata(
  moduleRoute: string,
  ...args: Parameters<typeof _resolveModuleMetadata>
): Promise<Metadata | null> {
  try {
    return await (typeof args[0].generateMetadata === "function"
      ? traceGenerateMetadata(moduleRoute, () => _resolveModuleMetadata(...args))
      : _resolveModuleMetadata(...args));
  } catch (error) {
    throw tagAppPageMetadataError(error);
  }
}

export type AppPageSearchParams = Record<string, string | string[]>;

export type AppPageHeadModule = Record<string, unknown>;

export type ApplyAppPageFileBasedMetadata =
  typeof import("./file-based-metadata.js").applyFileBasedMetadata;

type AppPageHeadSource = {
  metadata: Metadata | null;
  routeSegments: readonly string[];
  slotSegments?: readonly string[];
  slotTreePosition?: number;
  fallbackLeaf?: "children" | "default" | "slot";
  leafBranchSegments?: readonly string[];
  slotPageSegments?: readonly string[];
  boundarySegments?: readonly string[];
  /** A hidden branch's params, for the branch pass only (see startBranchImageFiles). */
  hiddenBranchParams?: AppPageParams;
  /** A shown slot's file params, for the branch pass only (see startBranchImageFiles). */
  slotFileParams?: AppPageParams;
};

export type OrderedAppPageMetadataSource<TModule extends AppPageHeadModule = AppPageHeadModule> = {
  /**
   * The opengraph-image and twitter-image files Next.js merges around the
   * source, so a later source's `parent` sees them (see
   * {@link placeAppPageSegmentFiles}).
   */
  files?: AppPageSegmentFiles;
  /** Preserve an empty result as the most specific file-metadata source. */
  includeWhenEmpty?: boolean;
  module: TModule;
  moduleRoute: string;
  params: AppPageParams;
  routeSegments: readonly string[];
  searchParams?: AppPageSearchParams;
  searchParamsObserver?: ThenableParamsObserver;
  /** A slot branch's place in the app tree (see AppPageHeadParallelRoute). */
  slotSegments?: readonly string[];
  /** Its directory depth below the slot root (see AppPageHeadParallelRoute). */
  slotTreePosition?: number;
  /**
   * An HTTP-access convention appended at a leaf, and the branch it closes,
   * whose place in the tree is `leafBranchSegments`: the page's directory for
   * `children`, the slot's for a slot. It orders that branch's file images,
   * never gives them its metadataBase. Like Next.js's errorMetadataItem, it
   * also carries the image files of its own directory, `boundarySegments`.
   */
  fallbackLeaf?: "children" | "default" | "slot";
  leafBranchSegments?: readonly string[];
  /**
   * A slot branch's folders from the slot root to its page, on a slot source
   * or a leaf closing a slot (see getSlotPageSegments).
   */
  slotPageSegments?: readonly string[];
  boundarySegments?: readonly string[];
  /**
   * A slot branch's params, on each of its sources, which the branch's image
   * files resolve with before any generateMetadata() runs (see
   * startBranchImageFiles). A leaf's convention can be another branch's, so
   * its own params never stand in for them.
   */
  slotFileParams?: AppPageParams;
};

type AppPageHeadLayout<TModule extends AppPageHeadModule> = {
  module: TModule;
  treePosition: number;
};

export type AppPageHeadParallelRoute<TModule extends AppPageHeadModule = AppPageHeadModule> = {
  /**
   * Each layout's directory in the app tree, raw folder names included, at or
   * below `slotSegments`: where the opengraph-image and twitter-image files
   * Next.js merges into `parent` around it are. `null` where it isn't known.
   */
  layoutDirectories?: readonly (readonly string[] | null)[] | null;
  layoutParams?: readonly AppPageParams[] | null;
  layoutModule?: TModule | null;
  layoutModules?: readonly (TModule | null | undefined)[] | null;
  /**
   * Whether each layout is in its page's own loader-tree segment, from the
   * filesystem: route groups are segments, and an intercept's
   * `layoutTreePositions` don't count its page's. Unmarked layouts are above it.
   */
  layoutsBesidePage?: readonly boolean[] | null;
  layoutTreePositions?: readonly number[] | null;
  moduleRoutePrefixSegments?: readonly string[] | null;
  moduleRouteSegments?: readonly string[] | null;
  /** The page's directory in the app tree, as `layoutDirectories`. */
  pageDirectory?: readonly string[] | null;
  pageModule?: TModule | null;
  params?: AppPageParams | null;
  routeSegments?: readonly string[] | null;
  /**
   * The slot directory's place in the app tree, its owner's segments and its
   * `@name`. A slot's `routeSegments` are relative to it, or an intercept's
   * source page's, so file-based metadata places the slot's sources by it.
   */
  slotSegments?: readonly string[] | null;
  /**
   * The directory depth below the slot root of each module, its layouts' then
   * its page's, route groups included, for file-based metadata. Unset when
   * the branch's tree positions don't count from the slot root, as an
   * intercept's.
   */
  slotTreePositions?: readonly number[] | null;
  /**
   * The folders from the slot root to its page, as on disk: route groups and
   * `@children` included, which a root page's `routeSegments` leave out.
   * Unset for an intercept, whose `routeSegments` are its filesystem path.
   */
  slotPageSegments?: readonly string[] | null;
  /**
   * Whether an unmatched slot renders Next.js's built-in default, having no
   * default.tsx of its own. `experimental.parallelRouteMetadata` selects a
   * real branch over it for the head.
   */
  builtinFallback?: boolean | null;
};

export type ActiveParallelRouteHeadInput<TModule extends AppPageHeadModule = AppPageHeadModule> = {
  head: AppPageHeadParallelRoute<TModule>;
  notFoundModule?: TModule | null;
  notFoundModuleRouteSegments?: readonly string[] | null;
  /**
   * The not-found convention's own directory in the app tree, for file-based
   * metadata: the slot's segments and its place below the slot root.
   */
  notFoundSegments?: readonly string[] | null;
  notFoundParams?: AppPageParams | null;
  ownerTreePosition: number;
  /** The `slots` key of the slot this branch renders in. */
  slotKey?: string;
};

/**
 * A branch whose head Next.js resolves but never shows: a slot intercept's
 * layouts and page beside the source page. It renders in the slot at
 * `parallelRouteIndex` of `parallelRoutes` and shares that slot's first
 * `sharedLayoutCount` layouts, which resolve once for both.
 */
export type AppPageHiddenParallelRoute<TModule extends AppPageHeadModule = AppPageHeadModule> = {
  parallelRouteIndex: number;
  route: AppPageHeadParallelRoute<TModule>;
  sharedLayoutCount: number;
};

type AppPageHeadSlot<TModule extends AppPageHeadModule = AppPageHeadModule> = {
  configLayouts?: readonly (TModule | null | undefined)[] | null;
  configLayoutTreePositions?: readonly number[] | null;
  default?: TModule | null;
  layout?: TModule | null;
  layoutIndex?: number;
  name?: string | null;
  notFound?: TModule | null;
  notFoundTreePosition?: number | null;
  /** Directory depth of the folder holding the `@slot` directory. */
  ownerTreePosition?: number | null;
  page?: TModule | null;
  /**
   * The folders from the slot's directory to its page, as named on disk, for
   * file-based metadata: `routeSegments` report an `@children` folder as
   * `(__SLOT__)`, as a route group really named so, and drop the route groups
   * above a slot page at its owner's URL.
   */
  pageDirectorySegments?: readonly string[] | null;
  /**
   * The active page's tree position below the slot root, route groups
   * included, in the coordinates of `configLayoutTreePositions`.
   */
  pageTreePosition?: number | null;
  routeSegments?: readonly string[] | null;
};

/** A route group whose name a slot's segments don't report. */
const UNNAMED_ROUTE_GROUP = "()";

/**
 * A slot folder's segments below the slot's directory down to `treePosition`,
 * as named on disk: the page's own folders when the manifest gives them, or
 * else the slot's segments, padded with unnamed route groups, which the tree
 * positions count but a slot page at its owner's URL doesn't report.
 */
function slotDirectorySegments(
  slot: Pick<AppPageHeadSlot, "pageDirectorySegments">,
  moduleRouteSegments: readonly string[],
  treePosition: number,
): string[] {
  const segments = (slot.pageDirectorySegments ?? moduleRouteSegments).slice(0, treePosition);
  return [
    ...segments,
    ...Array.from({ length: treePosition - segments.length }, () => UNNAMED_ROUTE_GROUP),
  ];
}

type ResolveActiveParallelRouteHeadInputsOptions<
  TModule extends AppPageHeadModule = AppPageHeadModule,
> = {
  interceptLayouts?: readonly (TModule | null | undefined)[] | null;
  interceptBranchSegments?: readonly string[] | null;
  interceptLayoutSegments?: readonly (readonly string[])[] | null;
  interceptPage?: TModule | null;
  interceptNotFoundBranchSegments?: readonly string[] | null;
  interceptNotFound?: TModule | null;
  interceptNotFoundTreePosition?: number | null;
  interceptParams?: AppPageParams | null;
  interceptSlotKey?: string | null;
  interceptSourcePageSegments?: readonly string[] | null;
  layoutTreePositions?: readonly number[] | null;
  params: AppPageParams;
  routeSegments: readonly string[];
  slotParams?: Readonly<Record<string, AppPageParams>> | null;
  slots?: Record<string, AppPageHeadSlot<TModule>> | null;
};

type ResolveAppPageHeadOptions<TModule extends AppPageHeadModule = AppPageHeadModule> = {
  applyFileBasedMetadata?: ApplyAppPageFileBasedMetadata;
  /**
   * Configured next.config `basePath`. Threaded into `applyFileBasedMetadata`
   * so file-based metadata route URLs (icon, opengraph-image, manifest, ...)
   * emitted in <head> are prefixed with the basePath. Empty string when no
   * basePath is configured.
   */
  basePath?: string;
  fallbackOnFileMetadataError?: boolean;
  /**
   * The params and app-tree segments the head's metadata files resolve for,
   * when they aren't the route's: an intercepted render's are the intercepting
   * page's, whose tree Next.js renders.
   */
  fileMetadataParams?: AppPageParams;
  fileMetadataRouteSegments?: readonly string[] | null;
  /**
   * Branches whose head Next.js resolves but never shows, such as a slot
   * intercept beside the source page. Their own generateMetadata() and
   * generateViewport() run once, after every branch before them in the loader
   * tree, and their errors reach `hiddenErrors` rather than the head.
   */
  hiddenParallelRoutes?: readonly AppPageHiddenParallelRoute<TModule>[] | null;
  layoutModules: readonly (TModule | null | undefined)[];
  layoutTreePositions?: readonly number[] | null;
  metadataRoutes: readonly MetadataFileRoute[];
  /**
   * The index in `parallelRoutes` of a shown branch whose own errors reach
   * `hiddenErrors` rather than `routeErrors`, such as a slot intercept that
   * heads the route: Next.js throws them in that page's own segment.
   */
  outletParallelRouteIndex?: number | null;
  pageModule?: TModule | null;
  parallelRoutes?: readonly AppPageHeadParallelRoute<TModule>[] | null;
  params: AppPageParams;
  /** The route's pathname, which `./` metadata URLs and URL-object alternates resolve against. */
  pathname?: string;
  routePath: string;
  routeSegments?: readonly string[] | null;
  searchParams?: URLSearchParams | null;
  searchParamsObserver?: ThenableParamsObserver;
  /** Configured next.config `trailingSlash`. */
  trailingSlash?: boolean;
  /**
   * `experimental.parallelRouteMetadata`: resolve each parallel-route branch's
   * metadata and viewport on its own and head the route with one of them (see
   * prepareParallelAppPageHead). Off, every branch merges into one head.
   */
  parallelRouteMetadata?: boolean;
  /**
   * Whether the route's `children` renders Next.js's built-in default, a slot
   * sub-route without a page or default.tsx of its own.
   */
  childrenBuiltinFallback?: boolean;
};

type AppPageMetadataOutputOptions = {
  applyFileBasedMetadata?: ApplyAppPageFileBasedMetadata;
  basePath?: string;
  fallbackOnFileMetadataError?: boolean;
  /** See {@link ResolveAppPageHeadOptions}. */
  fileMetadataParams?: AppPageParams;
  fileMetadataRouteSegments?: readonly string[] | null;
  metadataRoutes: readonly MetadataFileRoute[];
  params: AppPageParams;
  /** The route's pathname, which `./` metadata URLs and URL-object alternates resolve against. */
  pathname?: string;
  routePath: string;
  routeSegments?: readonly string[] | null;
  /** Configured next.config `trailingSlash`. */
  trailingSlash?: boolean;
};

export type ResolveOrderedAppPageMetadataOptions<
  TModule extends AppPageHeadModule = AppPageHeadModule,
> = AppPageMetadataOutputOptions & {
  sources: readonly OrderedAppPageMetadataSource<TModule>[];
};

export type ResolveAppPageHeadResult = {
  hasDynamicMetadata: boolean;
  hasSearchParams: boolean;
  metadata: Metadata | null;
  pageSearchParams: AppPageSearchParams;
  viewport: ResolvedViewport;
};

export type PreparedAppPageHead = Omit<ResolveAppPageHeadResult, "metadata" | "viewport"> & {
  /**
   * Rejects with the first own error, in loader-tree order, of an item of
   * `hiddenParallelRoutes` or of `outletParallelRouteIndex`, or with the
   * head's own failure when that outlet branch heads the route.
   */
  hiddenErrors: Promise<null>;
  metadata: Promise<Metadata | null>;
  /**
   * Rejects with the first own error, in loader-tree order, of every other
   * item, or with the head's own failure. Those errors never wait on the
   * outlet branch; what only the outlet branch settling makes known, a later
   * item's failed merge or its error after reading `parent`, counts after them.
   */
  routeErrors: Promise<null>;
  viewport: Promise<ResolvedViewport>;
  /**
   * With `parallelRouteMetadata`, each item of `parallelRoutes`'s branch's own
   * errors, from its fork's ancestors to its leaf, for its slot's outlet;
   * `routeErrors` are then the `children` branch's.
   */
  slotErrors?: readonly Promise<null>[];
  /**
   * With `parallelRouteMetadata`, the index in `parallelRoutes` of the branch
   * whose metadata and viewport head the route, or -1 for `children`.
   */
  selectedParallelRouteIndex?: number;
};

/**
 * A route's head as one render prepared it, for a later render to reuse. Each
 * branch already settled its own signals, so neither rejects.
 */
export type AppPagePreparedRouteHead = {
  /** The `dynamic = "error"` access error either branch dropped, which still fails the render. */
  accessError: Promise<Error | null>;
  metadata: Promise<Metadata | null>;
  /** Where that render places generateMetadata()'s tags: "body" streams them. */
  metadataPlacement: "body" | "head";
  /** `null` when its resolution failed, so the head has no viewport tags. */
  viewport: Promise<Viewport | null>;
};

/**
 * A special-error fallback for a signal the matched route's render threw keeps
 * the route's own head: the head that render prepared, or, when it never
 * started one, a fresh resolution with that render's query and placement.
 */
export type AppPageFallbackRouteHead = {
  /** Whether metadata's `searchParams` reads count as dynamic usage, as in the render. */
  observeSearchParams: boolean;
  prepared: AppPagePreparedRouteHead | null;
  /** The query the render read: a rewrite's, or none for a static render. */
  searchParams: URLSearchParams;
  /** Whether the render streams generated metadata into the body. */
  streamMetadata: boolean;
};

type AppPageSearchParamsCollection = {
  hasSearchParams: boolean;
  pageSearchParams: AppPageSearchParams;
};

/** A layout or page of the head's loader tree. */
type AppPageHeadSegment<TModule extends AppPageHeadModule> = {
  module: TModule;
  /** The route its generateMetadata() is traced under. */
  moduleRoute: string;
  /** Pages get `searchParams`; layouts don't. */
  page: boolean;
  /** A layout in the same loader-tree segment as its branch's page. */
  besidePage?: boolean;
  /**
   * The metadata files Next.js merges around the segment: `before` those of
   * the directories above it that have no layout, `after` its own directory's.
   */
  files?: AppPageSegmentFiles;
  params: AppPageParams;
  /** A slot segment's directory depth below the slot root (slotTreePositions). */
  slotTreePosition?: number;
};

/**
 * The metadata files Next.js merges around a loader-tree item: `before` it,
 * then `after` it, with the item's own value as the segment's metadata.
 */
export type AppPageSegmentFiles = {
  after?: AppPageSegmentFileRange;
  before?: AppPageSegmentFileRange;
  /**
   * The params the files' URLs fill, over the head's, when the item's branch
   * has its own: a slot's, which can hold values the route's don't.
   */
  params?: AppPageParams;
  /** The `after` files' own, when they aren't `params`: a slot's convention at another branch's leaf. */
  afterParams?: AppPageParams;
};

/** A branch's segments in loader-tree order: its layouts, then its page. */
type AppPageHeadBranch<TModule extends AppPageHeadModule> = {
  /** The route its metadata sources report. */
  routeSegments: readonly string[];
  segments: AppPageHeadSegment<TModule>[];
  /** A slot branch's place in the app tree (see AppPageHeadParallelRoute). */
  slotSegments?: readonly string[];
  /** A slot branch's folders down to its page (see getSlotPageSegments). */
  slotPageSegments?: readonly string[];
};

/**
 * A branch Next.js resolves but never shows. It starts in its slot's place,
 * `-1` for after every slot, after the first `sharedLayoutCount` of that
 * slot's layouts, which it shares.
 */
type AppPageHeadHiddenBranch<TModule extends AppPageHeadModule> = AppPageHeadBranch<TModule> & {
  parallelRouteIndex: number;
  sharedLayoutCount: number;
};

/** How metadata or viewport resolves a segment and merges its value. */
type AppPageHeadKind<TResolved, TValue> = {
  initial: TResolved;
  /**
   * `stashed` is everything resolved up to the last item that may set the
   * title template for this one: `resolved` itself, except for the page that
   * comes last (see {@link walkAppPageHead}).
   */
  merge: (resolved: TResolved, value: TValue, stashed: TResolved) => TResolved;
  /**
   * Merge a segment's metadata files (see {@link AppPageHeadSegment}) into
   * everything resolved so far. `own` is the segment's value, or `null` for
   * directories without one, and `params` its branch's own (see
   * {@link AppPageSegmentFiles}). Never rejects.
   */
  mergeFiles?: (
    resolved: TResolved,
    range: AppPageSegmentFileRange,
    own: TValue | null,
    params: AppPageParams | undefined,
  ) => Promise<TResolved>;
  resolve: (
    segment: AppPageHeadSegment<AppPageHeadModule>,
    parent: Promise<TResolved>,
  ) => Promise<TValue | null>;
};

/**
 * Whose errors an item's are: the route's, or the slot's, thrown inside the
 * slot by a hidden branch or the outlet branch.
 */
type AppPageHeadOwner = "route" | "slot";

type AppPageHeadItem<TResolved, TValue> = {
  /**
   * Rejects with the item's own error: its resolver's, but not one it took
   * from `parent`, or merging its value.
   */
  error: Promise<null>;
  /**
   * With `deferParentErrors`, `error` settles once the resolver settles or
   * reads `parent`, and this rejects with what is only known after `parent`:
   * merging its value, or its own error once it read `parent`.
   */
  deferredError: Promise<null> | null;
  /** Everything resolved before the item, with its value merged in. */
  resolved: Promise<TResolved>;
  result: Promise<TValue | null>;
};

/** Metadata or viewport, walked over the loader tree. */
type AppPageHeadWalk<TResolved, TValue> = {
  /** Every item's own error, in loader-tree order, hidden branches included. */
  errors: { error: Promise<null>; owner: AppPageHeadOwner }[];
  /** The route's items' errors known only after the outlet branch, in loader-tree order. */
  deferredErrors: Promise<null>[];
  /** Every shown item's value, merged in loader-tree order. */
  resolved: Promise<TResolved>;
  /** Each value of the route's segments. */
  route: Promise<TValue | null>[];
  /** Each value of each slot's segments. */
  slots: Promise<TValue | null>[][];
  /** Each hidden branch's last item's `resolved`, which the head doesn't wait for. */
  hidden: Promise<TResolved>[];
};

/** Whether each intercepting layout is in its intercepting page's own directory. */
export function resolveInterceptLayoutsBesidePage(
  layoutSegments: readonly (readonly string[])[] | null | undefined,
  branchSegments: readonly string[] | null | undefined,
): boolean[] {
  return (layoutSegments ?? []).map((segments) => segments.length === branchSegments?.length);
}

/**
 * A sibling intercept branch's place in the app tree, for file-based metadata:
 * the folder of its interception marker, like `feed/(.)photo`. Its sources
 * report the intercepting page's segments, below the marker's own files, so
 * the branch is placed at its root, as a slot is at its `@name` folder.
 */
export function resolveSiblingInterceptSlotSegments(
  sourcePageSegments: readonly string[] | null | undefined,
): readonly string[] | undefined {
  const markerIndex = sourcePageSegments?.findIndex((segment) => /^\(\.{1,3}\)/.test(segment));
  return sourcePageSegments && markerIndex !== undefined && markerIndex >= 0
    ? sourcePageSegments.slice(0, markerIndex + 1)
    : undefined;
}

/**
 * A sibling intercept branch's directories in the app tree (see
 * AppPageHeadParallelRoute): the intercepting page's, and its layouts', its
 * ancestors as deep below the marker's parent folder as their branch segments
 * reach. Its not-found's is resolveSiblingInterceptNotFoundSegments.
 */
export function resolveSiblingInterceptDirectories(options: {
  layoutSegments?: readonly (readonly string[])[] | null;
  sourcePageSegments?: readonly string[] | null;
}): Pick<AppPageHeadParallelRoute, "layoutDirectories" | "pageDirectory"> {
  const pageDirectory = options.sourcePageSegments ?? null;
  const parentDepth = (resolveSiblingInterceptSlotSegments(pageDirectory)?.length ?? 0) - 1;
  const directory = (depth: number | null | undefined) =>
    pageDirectory && parentDepth >= 0 && depth != null
      ? pageDirectory.slice(0, parentDepth + depth)
      : null;
  return {
    layoutDirectories: (options.layoutSegments ?? []).map((segments) => directory(segments.length)),
    pageDirectory: parentDepth >= 0 ? pageDirectory : null,
  };
}

/**
 * A sibling intercept's not-found directory in the app tree, for file-based
 * metadata. Its tree positions count from the folder holding the
 * interception marker, the marker's folder at 1, so the directory comes from
 * the source page's filesystem segments, which keep the marker, as file image
 * routes do: `feed/(.)photo/[id]` for a not-found at position 2.
 */
export function resolveSiblingInterceptNotFoundSegments(
  sourcePageSegments: readonly string[] | null | undefined,
  notFoundTreePosition: number | null | undefined,
): readonly string[] | undefined {
  const slotSegments = resolveSiblingInterceptSlotSegments(sourcePageSegments);
  return sourcePageSegments && slotSegments && notFoundTreePosition != null
    ? sourcePageSegments.slice(0, slotSegments.length - 1 + notFoundTreePosition)
    : undefined;
}

export function resolveActiveParallelRouteHeadInputs<TModule extends AppPageHeadModule>(
  options: ResolveActiveParallelRouteHeadInputsOptions<TModule>,
): ActiveParallelRouteHeadInput<TModule>[] {
  const slotEntries = Object.entries(options.slots ?? {});
  const inputs = slotEntries.map(([slotKey, slot]) => {
    const ownerTreePosition = options.layoutTreePositions?.[slot.layoutIndex ?? 0] ?? 0;
    const ownerRouteSegments = options.routeSegments.slice(0, ownerTreePosition);
    // The folder holding the slot's directory, which can sit below the layout
    // that renders it, as `app/(group)/@modal` does beneath `app/layout`.
    const slotSegments = [
      ...options.routeSegments.slice(0, slot.ownerTreePosition ?? ownerTreePosition),
      `@${slot.name ?? slotKey}`,
    ];
    const ownerParams = resolveAppPageSegmentParams(
      options.routeSegments,
      ownerTreePosition,
      options.params,
    );
    const slotParams = options.slotParams?.[slotKey] ?? options.params;
    const notFoundParams = slot.notFound
      ? {
          ...ownerParams,
          ...resolveParallelLayoutParams(
            slot.routeSegments ?? options.routeSegments,
            slot.notFoundTreePosition ?? 0,
            slotParams,
          ),
        }
      : null;
    if (options.interceptSlotKey === slotKey && options.interceptPage) {
      const interceptLayouts = options.interceptLayouts ?? [];
      // A slot's ordinary active page may have a not-found convention on a
      // sibling branch that is unrelated to the intercept. Only the slot-root
      // convention is a common ancestor when intercept discovery did not find
      // a nearer convention on the actual intercept branch.
      const inheritedSlotNotFound =
        slot.notFoundTreePosition === 0 ? (slot.notFound ?? null) : null;
      const interceptNotFound = options.interceptNotFound ?? inheritedSlotNotFound;
      const interceptRouteSegments = options.interceptSourcePageSegments ?? options.routeSegments;
      const interceptNotFoundRouteSegments = options.interceptNotFound
        ? (options.interceptNotFoundBranchSegments ?? interceptRouteSegments).slice(
            0,
            options.interceptNotFoundTreePosition ?? 0,
          )
        : [
            ...ownerRouteSegments,
            ...(slot.routeSegments ?? []).slice(0, slot.notFoundTreePosition ?? 0),
          ];
      // The intercepting page's folders, marker included, name its layouts'
      // directories: they are the page directory's ancestors,
      // as deep below the slot as their branch segments reach.
      const interceptPageDirectory =
        options.interceptSourcePageSegments &&
        slotSegments.every(
          (segment, index) => options.interceptSourcePageSegments?.[index] === segment,
        )
          ? options.interceptSourcePageSegments
          : null;
      const interceptDirectory = (depth: number | null | undefined) =>
        interceptPageDirectory && depth != null
          ? interceptPageDirectory.slice(0, slotSegments.length + depth)
          : null;
      const interceptNotFoundParams = interceptNotFound
        ? {
            ...ownerParams,
            ...resolveParallelLayoutParams(
              options.interceptNotFoundBranchSegments ??
                options.interceptBranchSegments ??
                options.routeSegments,
              options.interceptNotFound
                ? (options.interceptNotFoundTreePosition ?? 0)
                : (slot.notFoundTreePosition ?? 0),
              options.interceptParams ?? options.params,
            ),
          }
        : null;
      return {
        head: {
          layoutDirectories: [
            ...(slot.layout ? [slotSegments] : []),
            ...interceptLayouts
              .filter(isPresent)
              .map((_, index) =>
                interceptDirectory(options.interceptLayoutSegments?.[index]?.length),
              ),
          ],
          layoutModules: [slot.layout, ...interceptLayouts].filter(isPresent),
          layoutParams: [
            ...(slot.layout ? [ownerParams] : []),
            ...interceptLayouts.filter(isPresent).map((_, index) => {
              const segments = options.interceptLayoutSegments?.[index] ?? [];
              return {
                ...ownerParams,
                ...resolveParallelLayoutParams(
                  options.interceptBranchSegments ?? segments,
                  segments.length,
                  options.interceptParams ?? options.params,
                ),
              };
            }),
          ],
          layoutsBesidePage: [
            ...(slot.layout ? [false] : []),
            ...resolveInterceptLayoutsBesidePage(
              options.interceptLayoutSegments,
              options.interceptBranchSegments,
            ),
          ],
          layoutTreePositions: [
            ...(slot.layout ? [0] : []),
            ...interceptLayouts.filter(isPresent).map(() => options.routeSegments.length),
          ],
          pageDirectory: interceptPageDirectory,
          pageModule: options.interceptPage,
          params: options.interceptParams ?? options.params,
          routeSegments: interceptRouteSegments,
          slotSegments,
        },
        ...(interceptNotFound
          ? {
              notFoundModule: interceptNotFound,
              notFoundModuleRouteSegments: interceptNotFoundRouteSegments,
              // The intercept's tree positions start at the slot root. Its
              // branch segments drop the interception marker, so the
              // directory comes from the source page's filesystem segments,
              // which keep it, as file image routes do.
              notFoundSegments: options.interceptNotFound
                ? [
                    ...slotSegments,
                    ...(options.interceptSourcePageSegments?.[slotSegments.length - 1] ===
                    slotSegments[slotSegments.length - 1]
                      ? options.interceptSourcePageSegments.slice(slotSegments.length)
                      : (options.interceptNotFoundBranchSegments ??
                        options.interceptBranchSegments ??
                        [])
                    ).slice(0, options.interceptNotFoundTreePosition ?? 0),
                  ]
                : slotSegments,
              notFoundParams: interceptNotFoundParams,
            }
          : {}),
        ownerTreePosition,
        slotKey,
      };
    }

    const slotRouteSegments = slot.routeSegments ?? options.routeSegments;
    const moduleRouteSegments = slot.routeSegments ?? [];
    const layoutTreePositions = [
      ...(slot.layout ? [0] : []),
      ...(slot.configLayoutTreePositions ?? []),
    ];
    const pageTreePosition = slot.pageTreePosition;
    // The slot's folders down to its page, as on disk: the manifest's
    // pageDirectorySegments, which name an `@children` folder and a root
    // page's route groups as routeSegments don't. A directory deeper than they
    // reach isn't known.
    const slotFolders = slot.pageDirectorySegments ?? slot.routeSegments ?? [];
    const slotDirectory = (treePosition: number | null | undefined) =>
      treePosition != null && treePosition <= slotFolders.length
        ? [...slotSegments, ...slotFolders.slice(0, treePosition)]
        : null;
    return {
      head: {
        layoutDirectories: layoutTreePositions.map(slotDirectory),
        layoutModules: [slot.layout, ...(slot.configLayouts ?? [])].filter(isPresent),
        layoutParams: [
          ...(slot.layout ? [ownerParams] : []),
          ...(slot.configLayoutTreePositions ?? []).map((treePosition) => ({
            ...ownerParams,
            ...resolveParallelLayoutParams(
              slot.routeSegments ?? options.routeSegments,
              treePosition,
              options.slotParams?.[slotKey] ?? options.params,
            ),
          })),
        ],
        ...(pageTreePosition == null
          ? {}
          : {
              layoutsBesidePage: layoutTreePositions.map(
                (treePosition) => treePosition >= pageTreePosition,
              ),
            }),
        layoutTreePositions,
        pageDirectory:
          slot.routeSegments && (pageTreePosition ?? slotFolders.length) === slotFolders.length
            ? slotDirectory(slotFolders.length)
            : null,
        pageModule: slot.page,
        params: slotParams,
        ...(ownerRouteSegments.length > 0 ? { moduleRoutePrefixSegments: ownerRouteSegments } : {}),
        ...(slot.routeSegments ? {} : { moduleRouteSegments }),
        routeSegments: slotRouteSegments,
        slotSegments,
        ...(slot.page && slot.pageDirectorySegments
          ? { slotPageSegments: slot.pageDirectorySegments }
          : {}),
        slotTreePositions: [
          ...layoutTreePositions,
          ...(slot.page ? [pageTreePosition ?? moduleRouteSegments.length] : []),
        ],
        ...(!slot.page && !slot.default ? { builtinFallback: true } : {}),
      },
      // An unmatched slot renders its default.tsx as Next.js's `__DEFAULT__`
      // segment, which carries none of the slot directory's files, so the
      // slot's not-found never supplies the fallback's head.
      ...(slot.notFound && slot.page
        ? {
            notFoundModule: slot.notFound,
            notFoundModuleRouteSegments: [
              ...ownerRouteSegments,
              ...moduleRouteSegments.slice(0, slot.notFoundTreePosition ?? 0),
            ],
            // Its own directory on disk: an `@children` folder by its name,
            // and route groups above it counted.
            notFoundSegments: [
              ...slotSegments,
              ...slotDirectorySegments(slot, slotFolders, slot.notFoundTreePosition ?? 0),
            ],
            notFoundParams,
          }
        : {}),
      ownerTreePosition,
      slotKey,
    };
  });
  // Next.js walks the loader tree depth first, `children` before the named
  // slots, so the slots of a deeper directory come first. That is the slot's
  // own directory, not the layout that renders it: app/(group)/@zeta without a
  // (group) layout shares the root layout with app/@alpha, yet the walk
  // finishes (group) before root's own slots. Turbopack orders one directory's
  // slots by name.
  // https://github.com/vercel/next.js/blob/canary/crates/next-core/src/app_structure.rs
  return inputs
    .map((input, index) => {
      const [slotKey, slot] = slotEntries[index];
      return {
        directoryDepth: slot.ownerTreePosition ?? input.ownerTreePosition,
        input,
        name: slot.name ?? slotKey,
      };
    })
    .sort(
      (left, right) =>
        right.directoryDepth - left.directoryDepth || compareFolderNames(left.name, right.name),
    )
    .map(({ input }) => input);
}

/**
 * Whether a slot intercept keeps the source route's head. Next.js's client
 * renders the head of the first leaf on a children-first walk of its router
 * tree that skips `default` segments, and a slot intercept keeps the leaves
 * before its slot from the source route. When one of them is a page, such as
 * the source page in `children`, the source head stays; otherwise the walk
 * reaches the intercept's leaf, headed by the intercepting render.
 * `sourceParallelRoutes` are the source route's own slot branches, in the
 * walk's order (resolveActiveParallelRouteHeadInputs).
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/router-reducer/reducers/find-head-in-cache.ts
 */
export function slotInterceptKeepsSourceHead(options: {
  interceptSlotKey: string;
  /** The source route; its `children` is a page unless it renders a default. */
  route: { childrenSlot?: { state: string } | null; page?: unknown };
  sourceParallelRoutes: readonly ActiveParallelRouteHeadInput[];
}): boolean {
  const { route } = options;
  if (route.page != null && (route.childrenSlot?.state ?? "active") === "active") return true;
  const interceptIndex = options.sourceParallelRoutes.findIndex(
    (input) => input.slotKey === options.interceptSlotKey,
  );
  return options.sourceParallelRoutes
    .slice(0, interceptIndex === -1 ? undefined : interceptIndex)
    .some((input) => input.head.pageModule != null);
}

/**
 * The metadata files an intercepted render's head reads, and the segments and
 * params they resolve for: those of the intercepting route's tree, which
 * Next.js renders, not those of the segments and the other slots the client
 * keeps. A sibling intercept's tree is the intercepting page's path. A slot
 * intercept's is the segments down to the slot's owner and the slot's folders
 * down to the intercepting page, route groups and the marker's folder
 * included. The deepest file of each kind wins along that path, and a dynamic
 * one is filled with the intercepting route's params, whose segments above the
 * marker take the source URL's values, as Next.js's interception rewrite
 * captures them from it, even where the source route doesn't declare them.
 * Other renders read every file.
 */
export function resolveInterceptHeadFileMetadata(options: {
  interceptParams?: AppPageParams | null;
  interceptSourcePageSegments?: readonly string[] | null;
  /**
   * The slot of a slot intercept whose tree the head is: one that heads the
   * route, or the intercepting tree a render beneath its source renders.
   */
  interceptSlotKey?: string | null;
  /** The source URL the intercept was matched from. */
  interceptSourceMatchedUrl?: string | null;
  isSiblingIntercept: boolean;
  metadataRoutes: readonly MetadataFileRoute[];
  /** The rendered route's params: the source's, for an intercepted render. */
  params: AppPageParams;
  route: {
    layouts?: readonly unknown[] | null;
    layoutTreePositions?: readonly number[] | null;
    routeSegments?: readonly string[] | null;
    slots?: Readonly<
      Record<
        string,
        { layoutIndex?: number; name?: string | null; ownerTreePosition?: number | null }
      >
    > | null;
  };
}): Pick<
  ResolveAppPageHeadOptions,
  "fileMetadataParams" | "fileMetadataRouteSegments" | "metadataRoutes"
> {
  const { route } = options;
  const slot = options.interceptSlotKey ? route.slots?.[options.interceptSlotKey] : undefined;
  // The folder holding the slot's directory owns it, which can sit below the
  // layout that renders it, as `app/(group)/@modal` does beneath `app/layout`.
  const ownerTreePosition =
    slot?.layoutIndex === undefined
      ? undefined
      : (slot.ownerTreePosition ??
        route.layoutTreePositions?.[
          slot.layoutIndex >= 0 ? slot.layoutIndex : (route.layouts?.length ?? 0) - 1
        ]);
  const pageSegments = options.interceptSourcePageSegments;
  const slotSegment =
    ownerTreePosition === undefined ? null : `@${slot?.name ?? options.interceptSlotKey}`;
  const ownerSegments = (route.routeSegments ?? []).slice(0, ownerTreePosition ?? 0);
  const segments = options.isSiblingIntercept
    ? pageSegments
    : slotSegment === null
      ? null
      : pageSegments &&
          pageSegments[ownerSegments.length] === slotSegment &&
          ownerSegments.every((segment, index) => segment === pageSegments[index])
        ? pageSegments
        : [...ownerSegments, slotSegment];
  if (!segments) return { metadataRoutes: options.metadataRoutes };
  const markerIndex = segments.findIndex((segment) => /^\(\.{1,3}\)/.test(segment));
  const sourceSegments = markerIndex < 0 ? segments : segments.slice(0, markerIndex);
  // The source URL matched the intercepting route's pattern, its descendants
  // allowed, so each of its leading parts fills the segment at its position.
  const sourceCaptures = options.interceptSourceMatchedUrl
    ? extractRawRoutePatternParams(
        routePatternParts(
          sourceSegments.filter((segment) => !isInvisibleSegment(segment)).join("/"),
        ),
        splitPathSegments(options.interceptSourceMatchedUrl.split("?")[0]),
      )
    : {};
  canonicalizeAppPageParams(sourceCaptures);
  return {
    fileMetadataParams: {
      ...(options.interceptParams ?? options.params),
      ...resolveAppPageSegmentParams(sourceSegments, sourceSegments.length, options.params),
      ...sourceCaptures,
    },
    fileMetadataRouteSegments: segments,
    metadataRoutes: filterMetadataRoutesForSegments(options.metadataRoutes, segments),
  };
}

/**
 * Like Promise.all, but awaits the already-started promises one at a time, so
 * the first rejection in this order wins, not the first to settle. Next.js's
 * accumulateMetadata and accumulateViewport await their loader-tree items this
 * way, so an earlier segment's signal beats a later one's. Each promise is
 * handled up front, so none rejects unhandled.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
 */
async function allInOrder<T extends readonly unknown[]>(
  promises: readonly [...{ [K in keyof T]: Promise<T[K]> }],
): Promise<T> {
  for (const promise of promises) void promise.catch(() => null);
  const results: unknown[] = [];
  for (const promise of promises) results.push(await promise);
  return results as unknown as T;
}

/**
 * A segment's `parent` that records a rejection its resolver saw, through
 * `await` or any other `then()`, so that an error the resolver took from
 * `parent` can be told from its own, even when both are the same value.
 */
class ObservedParent<T> extends Promise<T> {
  static override get [Symbol.species]() {
    return Promise;
  }

  rejection: { error: unknown } | null = null;
  /** Whether the resolver read it, and what to call when it first does. */
  read = false;
  onRead: (() => void) | null = null;

  // A Promise subclass's then() is what `await` calls, which is the point.
  // oxlint-disable-next-line unicorn/no-thenable
  override then<TResult1 = T, TResult2 = never>(
    onFulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    if (!this.read) {
      this.read = true;
      this.onRead?.();
    }
    return super.then(onFulfilled, (error: unknown) => {
      this.rejection = { error };
      if (onRejected) return onRejected(error);
      throw error;
    });
  }
}

function observeParent<T>(parent: Promise<T>): ObservedParent<T> {
  const observed = new ObservedParent<T>((resolveParent, rejectParent) => {
    parent.then(resolveParent, rejectParent);
  });
  // Handled without counting as the resolver's own read.
  void Promise.prototype.then.call(observed, undefined, () => null);
  return observed;
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

function resolveParallelLayoutParams(
  routeSegments: readonly string[],
  treePosition: number,
  params: AppPageParams,
): AppPageParams {
  return resolveAppPageBranchParams(routeSegments, treePosition, params);
}

/** The metadata file types Next.js's resolveStaticMetadata runs as image modules. */
const DYNAMIC_IMAGE_FILE_TYPES: ReadonlySet<string> = new Set([
  "icon",
  "apple-icon",
  "opengraph-image",
  "twitter-image",
]);

function hasGenerateMetadata(module: AppPageHeadModule | null | undefined): boolean {
  return typeof module?.generateMetadata === "function";
}

export function collectAppPageSearchParams(
  searchParams: URLSearchParams | null | undefined,
): AppPageSearchParamsCollection {
  const pageSearchParams = searchParamsToRecord(searchParams);
  return { hasSearchParams: Object.keys(pageSearchParams).length > 0, pageSearchParams };
}

function createMetadataSources(
  metadataResults: readonly (Metadata | null)[],
  routeSegments: readonly string[],
  layoutTreePositions: readonly number[],
  pageMetadata: Metadata | null,
  includePageSource: boolean,
): AppPageHeadSource[] {
  const metadataSources: AppPageHeadSource[] = metadataResults.map((metadata, index) => ({
    routeSegments: routeSegments.slice(0, layoutTreePositions[index] ?? 0),
    metadata,
  }));

  if (includePageSource) {
    metadataSources.push({
      routeSegments,
      metadata: pageMetadata,
    });
  }

  return metadataSources;
}

/**
 * Start resolving the image files of the head's branch into `headDataCache`,
 * or `null` when none can reject. Next.js's resolveMetadataItems resolves
 * every loader-tree segment's image files, in order, before accumulateMetadata
 * calls any generateMetadata(), so each metadata resolver waits for this: a
 * file that rejects fails the head first, and no generateMetadata() runs.
 * Only a dynamic file can reject. Error-boundary heads, which fall back on a
 * file's failure, don't wait.
 *
 * `sources` are the head's items in loader-tree order, as the final step gets
 * them but without their metadata, which isn't known yet: they place each
 * active slot's files, which Next.js collects after the `children` branch's.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
 */
function startBranchImageFiles(
  options: AppPageMetadataOutputOptions,
  headDataCache: FileMetadataHeadDataCache,
  sources: readonly AppPageHeadSource[],
): Promise<unknown> | null {
  const { applyFileBasedMetadata } = options;
  if (!applyFileBasedMetadata || options.fallbackOnFileMetadataError) return null;
  const fileSegments = options.fileMetadataRouteSegments ?? options.routeSegments ?? [];
  // The directories of the slots that render here, as isInactiveSlotRoute
  // (file-based-metadata) reads them; it picks which of their files apply.
  const slotDirectories = sources.flatMap((source) => {
    const directory =
      source.fallbackLeaf === "slot"
        ? source.leafBranchSegments
        : source.fallbackLeaf
          ? undefined
          : source.slotSegments;
    return directory ? [directory] : [];
  });
  const hasDynamicImageFile = options.metadataRoutes.some((file) => {
    if (!file.isDynamic || !DYNAMIC_IMAGE_FILE_TYPES.has(file.type)) return false;
    const segments = file.routeSegments;
    return (
      !segments ||
      routeSegmentsApplyThroughChildren(fileSegments, segments, file.childrenFolderHasPage) ||
      slotDirectories.some((directory) => routeSegmentsApply(segments, directory))
    );
  });
  if (!hasDynamicImageFile) return null;
  const branchFiles = applyFileBasedMetadata(
    null,
    options.routePath,
    options.fileMetadataParams ?? options.params,
    options.metadataRoutes,
    { branchFiles: true, headDataCache, metadataSources: sources, routeSegments: fileSegments },
  );
  void branchFiles.catch(() => null);
  return branchFiles;
}

async function finalizeAppPageMetadata(
  metadata: Metadata | null,
  metadataSources: readonly AppPageHeadSource[],
  options: AppPageMetadataOutputOptions,
  headDataCache?: FileMetadataHeadDataCache,
): Promise<Metadata | null> {
  let resolvedMetadata = metadata;
  if (options.applyFileBasedMetadata && options.metadataRoutes.length > 0) {
    try {
      resolvedMetadata = await options.applyFileBasedMetadata(
        metadata,
        options.routePath,
        options.fileMetadataParams ?? options.params,
        options.metadataRoutes,
        {
          routeSegments: options.fileMetadataRouteSegments ?? options.routeSegments ?? [],
          metadataSources,
          basePath: options.basePath ?? "",
          headDataCache,
        },
      );
    } catch (error) {
      if (!options.fallbackOnFileMetadataError) {
        throw error;
      }
      console.error(
        `[vinext] File-based metadata resolution failed while rendering error boundary for ${options.routePath}:`,
        error,
      );
    }
  }

  return resolvedMetadata ? postProcessMetadata(resolvedMetadata) : null;
}

/**
 * The slot branches' sources, in loader-tree order, each with its result
 * (`results[slot][segment]`): scoped to its own branch, because the route
 * tree input does not carry per-layout segment positions inside it, with the
 * slot's own place in the tree.
 */
function createSlotMetadataSources(
  slots: readonly AppPageHeadBranch<AppPageHeadModule>[],
  results: readonly (readonly (Metadata | null)[])[],
): AppPageHeadSource[] {
  return results.flatMap((slotResults, index) => {
    const { routeSegments, segments, slotPageSegments, slotSegments } = slots[index];
    return slotResults.map((metadata, segmentIndex) => {
      const slotTreePosition = segments[segmentIndex]?.slotTreePosition;
      return {
        metadata,
        routeSegments,
        ...(slotSegments ? { slotSegments } : {}),
        ...(slotPageSegments ? { slotPageSegments } : {}),
        ...(slotTreePosition === undefined ? {} : { slotTreePosition }),
      };
    });
  });
}

function createLayoutInputs<TModule extends AppPageHeadModule>(
  layoutModules: readonly (TModule | null | undefined)[],
  layoutTreePositions: readonly number[],
): AppPageHeadLayout<TModule>[] {
  const layoutInputs: AppPageHeadLayout<TModule>[] = [];

  for (let index = 0; index < layoutModules.length; index++) {
    const layoutModule = layoutModules[index];
    if (!isPresent(layoutModule)) {
      continue;
    }
    layoutInputs.push({
      module: layoutModule,
      treePosition: layoutTreePositions[index] ?? 0,
    });
  }

  return layoutInputs;
}

type MetadataTitle = Metadata["title"];

/** The walk's accumulated metadata, with its resolved titles as the shown strings. */
function toShownMetadata(accumulated: Metadata): Metadata {
  const shown = (title: MetadataTitle) =>
    typeof title === "object" && title ? title.absolute || undefined : title;
  const result = { ...accumulated };
  if (typeof accumulated.title === "object") result.title = shown(accumulated.title);
  if (accumulated.openGraph) {
    result.openGraph = { ...accumulated.openGraph, title: shown(accumulated.openGraph.title) };
  }
  if (accumulated.twitter) {
    result.twitter = { ...accumulated.twitter, title: shown(accumulated.twitter.title) };
  }
  return result;
}

/**
 * The layouts a slot branch puts in the head. An unmatched slot renders its
 * default.tsx as Next.js's bare `['__DEFAULT__', {}, { defaultPage }]` node,
 * which carries none of the slot directory's modules, so its layouts take no
 * part in metadata or viewport.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/build/webpack/loaders/next-app-loader/index.ts (adjacentParallelSegments)
 */
export function getParallelRouteModules<TModule extends AppPageHeadModule>(
  parallelRoute: AppPageHeadParallelRoute<TModule>,
): TModule[] {
  if (!parallelRoute.pageModule) return [];
  return [...(parallelRoute.layoutModules ?? []), parallelRoute.layoutModule].filter(isPresent);
}

function parallelRouteHasDynamicMetadata<TModule extends AppPageHeadModule>(
  parallelRoute: AppPageHeadParallelRoute<TModule>,
): boolean {
  return (
    getParallelRouteModules(parallelRoute).some(hasGenerateMetadata) ||
    hasGenerateMetadata(parallelRoute.pageModule)
  );
}

function createRouteHeadBranch<TModule extends AppPageHeadModule>(
  layoutInputs: readonly AppPageHeadLayout<TModule>[],
  routeSegments: readonly string[],
  params: AppPageParams,
  pageModule: TModule | null | undefined,
): AppPageHeadBranch<TModule> {
  const segments: AppPageHeadSegment<TModule>[] = layoutInputs.map((layoutInput) => ({
    besidePage: layoutInput.treePosition >= routeSegments.length,
    module: layoutInput.module,
    moduleRoute: createAppMetadataModuleRoute(
      routeSegments.slice(0, layoutInput.treePosition),
      "layout",
    ),
    page: false,
    params: resolveAppPageSegmentParams(routeSegments, layoutInput.treePosition, params),
  }));
  if (pageModule) {
    segments.push({
      module: pageModule,
      moduleRoute: createAppMetadataModuleRoute(routeSegments, "page"),
      page: true,
      params,
    });
  }
  return { routeSegments, segments };
}

/** A loader-tree item's place for the metadata files Next.js merges around it. */
export type AppPageSegmentFileStep = {
  /**
   * The deepest directory whose files merge right before the item, with those
   * of the directories above it that the steps before haven't merged: a
   * page's own, a fallback's branch leaf, or `null` for none. Left out, the
   * one above `directory`.
   */
  beforeDirectory?: readonly string[] | null;
  /** The item's own directory in the app tree, whose files merge after it; `null` when unknown. */
  directory: readonly string[] | null;
};

/**
 * The directories whose files merged so far, each together with every
 * directory above it, keyed by {@link appPageDirectoryKey}. A later branch
 * starts placing files below the deepest of them on its own path (see
 * resolveMergedDirectoryDepth), so no folder merges twice and none is skipped.
 */
export type AppPageMergedDirectories = ReadonlySet<string>;

function appPageDirectoryKey(directory: readonly string[]): string {
  return directory.join("/");
}

/**
 * How deep along `directory` the folders merged without a gap, from the app
 * root: the length of its deepest merged ancestor-or-self, or -1 for none.
 * Only the actual path counts, so a merged folder on another branch at the
 * same depth (a sibling intercept's `dashboard/(.)photo` beside a slot's
 * `dashboard/settings`) never stands in for one of `directory`'s.
 */
function resolveMergedDirectoryDepth(
  directory: readonly string[],
  merged: AppPageMergedDirectories,
): number {
  let depth = -1;
  while (
    depth < directory.length &&
    merged.has(appPageDirectoryKey(directory.slice(0, depth + 1)))
  ) {
    depth++;
  }
  return depth;
}

/**
 * Place opengraph-image and twitter-image files where Next.js's
 * accumulateMetadata merges them: every directory is a loader-tree segment,
 * whose files merge after its layout, or right away when it has none, and the
 * page's directory's again after the page (mergeStaticMetadata). So a later
 * item's `parent` sees them. A branch starts below `startDepth`: the route's
 * at the app root, a slot's at its `@name` folder, whose ancestors the route
 * already merged. An item whose directory isn't known merges none.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
 */
export function placeAppPageSegmentFiles(
  steps: readonly AppPageSegmentFileStep[],
  startDepth: number,
  merged: AppPageMergedDirectories,
): {
  files: (AppPageSegmentFiles | undefined)[];
  /**
   * `merged` with the directories the steps merged together with every one
   * above them. A directory merged only after its item, with the ones above
   * it left out (`beforeDirectory: null`), or on another path than the
   * folders merged before it, doesn't count.
   */
  merged: AppPageMergedDirectories;
} {
  let nextMerged = merged;
  const recordMerged = (range: AppPageSegmentFileRange) => {
    for (let length = range.afterDepth + 1; length <= range.routeSegments.length; length++) {
      const key = appPageDirectoryKey(range.routeSegments.slice(0, length));
      if (nextMerged.has(key)) continue;
      if (
        length > 0 &&
        !nextMerged.has(appPageDirectoryKey(range.routeSegments.slice(0, length - 1)))
      ) {
        return;
      }
      if (nextMerged === merged) nextMerged = new Set(merged);
      (nextMerged as Set<string>).add(key);
    }
  };
  // The deepest directory merged so far, so none merges twice.
  let previousDepth = startDepth;
  const files = steps.map(({ beforeDirectory, directory }) => {
    if (!directory) return undefined;
    // A layout's own directory merges after it; a page's merges before it too
    // when no layout stands for that directory.
    const beforeSegments =
      beforeDirectory !== undefined
        ? beforeDirectory
        : directory.length > 0
          ? directory.slice(0, -1)
          : null;
    const before =
      beforeSegments && beforeSegments.length > previousDepth
        ? { afterDepth: previousDepth, routeSegments: beforeSegments }
        : undefined;
    const after = { afterDepth: directory.length - 1, routeSegments: directory };
    if (before) recordMerged(before);
    recordMerged(after);
    previousDepth = Math.max(previousDepth, directory.length, beforeSegments?.length ?? -1);
    return { after, before };
  });
  return { files, merged: nextMerged };
}

/**
 * The params a segment's metadata files fill their URLs with: the head's,
 * with its branch's own over them, as a slot's hold values the route's don't.
 * An intercepted render's file params are already the intercepting tree's,
 * their segments above the marker taken from the source URL, so they win.
 */
function resolveSegmentFileParams(
  options: Pick<AppPageMetadataOutputOptions, "fileMetadataParams" | "params">,
  params: AppPageParams | undefined,
): AppPageParams {
  if (!params) return options.fileMetadataParams ?? options.params;
  return options.fileMetadataParams
    ? { ...params, ...options.fileMetadataParams }
    : { ...options.params, ...params };
}

function isSocialImageFile(file: MetadataFileRoute): boolean {
  return file.type === "opengraph-image" || file.type === "twitter-image";
}

/** Only the placed ranges that hold an opengraph-image or twitter-image file. */
function filterSegmentFiles(
  files: AppPageSegmentFiles | undefined,
  socialFiles: readonly MetadataFileRoute[],
): AppPageSegmentFiles | undefined {
  const holdingFile = (range: AppPageSegmentFileRange | undefined) =>
    range &&
    socialFiles.some(
      (file) =>
        file.routeSegments &&
        file.routeSegments.length > range.afterDepth &&
        routeSegmentsApply(range.routeSegments, file.routeSegments),
    )
      ? range
      : undefined;
  const after = holdingFile(files?.after);
  const before = holdingFile(files?.before);
  return after || before ? { ...files, after, before } : undefined;
}

/**
 * Give a branch's segments, at `directories`, the files that merge around
 * them, and return the directories merged by its end (see
 * placeAppPageSegmentFiles). A slot's files fill their URLs with its
 * segments' params, which hold the slot's own values (see AppPageSegmentFiles).
 */
function placeBranchSegmentFiles<TModule extends AppPageHeadModule>(
  segments: readonly AppPageHeadSegment<TModule>[],
  directories: readonly (readonly string[] | null | undefined)[],
  startDepth: number,
  merged: AppPageMergedDirectories,
  socialFiles: readonly MetadataFileRoute[],
  ownParams = false,
): AppPageMergedDirectories {
  if (socialFiles.length === 0) return merged;
  const placed = placeAppPageSegmentFiles(
    segments.map((segment, index) => {
      const directory = directories[index] ?? null;
      return segment.page ? { beforeDirectory: directory, directory } : { directory };
    }),
    startDepth,
    merged,
  );
  segments.forEach((segment, index) => {
    const files = filterSegmentFiles(placed.files[index], socialFiles);
    if (files) segment.files = ownParams ? { ...files, params: segment.params } : files;
  });
  return placed.merged;
}

/**
 * Where a slot's branch starts placing files: just above its `@name` folder,
 * or higher when the branches walked before it didn't merge every directory
 * above that folder, as a route with no page of its own (a sibling intercept
 * heading it) merges only down to its last layout. Next.js's walk pushes
 * every folder's files before the parallel routes below it.
 */
export function resolveSlotFileStartDepth(
  slotSegments: readonly string[] | null | undefined,
  merged: AppPageMergedDirectories,
): number {
  return slotSegments ? resolveMergedDirectoryDepth(slotSegments.slice(0, -1), merged) : -1;
}

/**
 * A slot branch's folders from the slot root to its page, whose metadata
 * files Next.js collects (next-app-loader reads only the folders that lead to
 * the page it renders). An intercept's come from its `routeSegments`, its
 * source page's folders as named on disk, so a `(__SLOT__)` segment there is
 * a route group really named so.
 */
export function getSlotPageSegments(
  parallelRoute: Pick<
    AppPageHeadParallelRoute<AppPageHeadModule>,
    "routeSegments" | "slotPageSegments" | "slotSegments"
  >,
  fallbackRouteSegments: readonly string[],
): readonly string[] | undefined {
  const { slotSegments } = parallelRoute;
  if (!slotSegments) return undefined;
  if (parallelRoute.slotPageSegments) return parallelRoute.slotPageSegments;
  const routeSegments = parallelRoute.routeSegments ?? fallbackRouteSegments;
  return routeSegmentsApply(routeSegments, slotSegments)
    ? routeSegments.slice(slotSegments.length)
    : routeSegments;
}

function slotTreePositionAt(
  parallelRoute: AppPageHeadParallelRoute<AppPageHeadModule>,
  index: number,
): { slotTreePosition?: number } {
  const slotTreePosition = parallelRoute.slotTreePositions?.[index];
  return slotTreePosition === undefined ? {} : { slotTreePosition };
}

/**
 * A slot's branch, its files placed below the folders of its path in
 * `mergedDirectories` (see resolveSlotFileStartDepth), with the directories
 * merged by its end.
 */
function createParallelRouteHeadBranch<TModule extends AppPageHeadModule>(
  parallelRoute: AppPageHeadParallelRoute<TModule>,
  fallbackParams: AppPageParams,
  fallbackRouteSegments: readonly string[],
  socialFiles: readonly MetadataFileRoute[],
  mergedDirectories: AppPageMergedDirectories,
): AppPageHeadBranch<TModule> & { mergedDirectories: AppPageMergedDirectories } {
  const params = parallelRoute.params ?? fallbackParams;
  const routeSegments = parallelRoute.routeSegments ?? fallbackRouteSegments;
  const moduleRoutePrefixSegments = parallelRoute.moduleRoutePrefixSegments ?? [];
  const moduleRouteSegments = parallelRoute.moduleRouteSegments ?? routeSegments;
  const layoutTreePositions = parallelRoute.layoutTreePositions ?? [];
  const layoutParams = parallelRoute.layoutParams ?? [];
  const segments = getParallelRouteModules(parallelRoute).map(
    (module, index): AppPageHeadSegment<TModule> => ({
      besidePage: parallelRoute.layoutsBesidePage?.[index] ?? false,
      module,
      moduleRoute: createAppMetadataModuleRoute(
        [
          ...moduleRoutePrefixSegments,
          ...moduleRouteSegments.slice(0, layoutTreePositions[index] ?? 0),
        ],
        "layout",
      ),
      page: false,
      params:
        layoutParams[index] ??
        resolveParallelLayoutParams(routeSegments, layoutTreePositions[index] ?? 0, params),
      ...slotTreePositionAt(parallelRoute, index),
    }),
  );
  if (parallelRoute.pageModule) {
    segments.push({
      module: parallelRoute.pageModule,
      moduleRoute: createAppMetadataModuleRoute(
        [...moduleRoutePrefixSegments, ...moduleRouteSegments],
        "page",
      ),
      page: true,
      params,
      ...slotTreePositionAt(parallelRoute, segments.length),
    });
  }
  // The branches walked before merged `mergedDirectories`. An unmatched slot
  // is Next.js's `__DEFAULT__` node, without the slot's layouts, so no file
  // image merges at them.
  let merged = mergedDirectories;
  if (parallelRoute.slotSegments && parallelRoute.pageModule) {
    const layoutDirectories = parallelRoute.layoutDirectories ?? [];
    merged = placeBranchSegmentFiles(
      segments,
      segments.map((segment, index) =>
        segment.page ? parallelRoute.pageDirectory : layoutDirectories[index],
      ),
      resolveSlotFileStartDepth(parallelRoute.slotSegments, mergedDirectories),
      mergedDirectories,
      socialFiles,
      true,
    );
  }
  const slotPageSegments = getSlotPageSegments(parallelRoute, fallbackRouteSegments);
  return {
    mergedDirectories: merged,
    routeSegments,
    segments,
    ...(parallelRoute.slotSegments ? { slotSegments: parallelRoute.slotSegments } : {}),
    ...(slotPageSegments ? { slotPageSegments } : {}),
  };
}

/** A hidden branch without the layouts it shares with its slot, which resolve once. */
function createHiddenHeadBranch<TModule extends AppPageHeadModule>(
  hidden: AppPageHiddenParallelRoute<TModule>,
  slot: AppPageHeadBranch<TModule> | undefined,
  fallbackParams: AppPageParams,
  fallbackRouteSegments: readonly string[],
  socialFiles: readonly MetadataFileRoute[],
  mergedDirectories: AppPageMergedDirectories,
): AppPageHeadHiddenBranch<TModule> {
  // Its files are placed along the whole branch: the shared layouts' merged in
  // the slot, before the branch starts. `mergedDirectories` are those the
  // branches walked before its slot merged.
  const branch = createParallelRouteHeadBranch(
    hidden.route,
    fallbackParams,
    fallbackRouteSegments,
    socialFiles,
    mergedDirectories,
  );
  const sharedLayoutCount = slot
    ? Math.min(hidden.sharedLayoutCount, slot.segments.filter((segment) => !segment.page).length)
    : 0;
  return {
    parallelRouteIndex: slot ? hidden.parallelRouteIndex : -1,
    routeSegments: branch.routeSegments,
    segments: branch.segments.filter(
      (segment, index) => segment.page || index >= sharedLayoutCount,
    ),
    sharedLayoutCount,
  };
}

/**
 * Start an item with everything resolved before it as `parent`, and merge its
 * value into that once both settle. Like Next.js's getResult, the resolver
 * starts now; like its accumulateMetadata and accumulateViewport, the merge
 * waits for the items before it, and its failure is the item's own error.
 *
 * With `deferParentErrors`, `error` never waits on `parent`: what can only be
 * known after it goes to `deferredError` instead.
 */
function startAppPageHeadItem<TResolved, TValue>(
  kind: AppPageHeadKind<TResolved, TValue>,
  segment: AppPageHeadSegment<AppPageHeadModule>,
  parent: Promise<TResolved>,
  deferParentErrors = false,
  stashed: Promise<TResolved> = parent,
): AppPageHeadItem<TResolved, TValue> {
  const observedParent = observeParent(parent);
  const parentRead = new Promise<null>((resolve) => {
    observedParent.onRead = () => resolve(null);
  });
  const result = kind.resolve(segment, observedParent);
  void result.catch(() => null);
  const resolved = parent.then((resolvedParent) =>
    stashed.then((resolvedStashed) =>
      result.then((value) =>
        value ? kind.merge(resolvedParent, value, resolvedStashed) : resolvedParent,
      ),
    ),
  );
  void resolved.catch(() => null);
  // Once its value resolved, a failed merge is the item's own error, unless
  // the items before it failed first. Without a value there's nothing to
  // merge, so it doesn't wait for them.
  const mergeError = result.then(
    (value) =>
      value
        ? parent.then(
            () => resolved.then(() => null),
            () => null,
          )
        : null,
    () => null,
  );
  // A resolver's error counts unless it took it from `parent`.
  const ownError = result.then(
    () => null,
    (error: unknown) => {
      const rejection = observedParent.rejection;
      if (rejection && Object.is(rejection.error, error)) return null;
      throw error;
    },
  );
  void mergeError.catch(() => null);
  void ownError.catch(() => null);
  if (!deferParentErrors) {
    const error = ownError.then(() => mergeError);
    void error.catch(() => null);
    return { deferredError: null, error, resolved, result };
  }
  // Whether the resolver read `parent` before it settled. Until it does, its
  // error is its own, so it counts in place; once it does, it may wait on
  // `parent`, so its error is deferred with its merge.
  const readFirst = result.then(
    () => observedParent.read,
    () => observedParent.read,
  );
  const error = Promise.race([parentRead, readFirst.then((read) => (read ? null : ownError))]);
  const deferredError = readFirst.then((read) =>
    read ? ownError.then(() => mergeError) : mergeError,
  );
  void error.catch(() => null);
  void deferredError.catch(() => null);
  return { deferredError, error, resolved, result };
}

/**
 * Start metadata or viewport for every item, then merge their values one at
 * a time, in loader-tree order, as Next.js's prerenderMetadata and
 * accumulateMetadata (and their viewport twins) do. Next.js walks the tree
 * depth first, `children` before the named slots: the route's layouts and
 * page, then each slot's. A hidden branch starts in its slot's place, after
 * the layouts they share, from everything resolved there, and its values stay
 * out of the shown head.
 *
 * The items of a hidden branch and of the slot at `outletIndex` are the
 * slot's. Like Next.js, which throws only the first error, an error of theirs
 * counts only once everything before their branch resolved: one before it
 * belongs to that earlier item, and never also throws inside the slot.
 *
 * The route's errors never wait on the outlet branch, whose resolvers may
 * never settle. A route item after it counts its resolver's error in place
 * until the resolver reads `parent`; what is only known after `parent`, a
 * failed merge or an error after reading it, is deferred until every route
 * error in place is known.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
 */
function walkAppPageHead<TModule extends AppPageHeadModule, TResolved, TValue>(
  kind: AppPageHeadKind<TResolved, TValue>,
  route: AppPageHeadBranch<TModule>,
  slots: readonly AppPageHeadBranch<TModule>[],
  hiddenBranches: readonly AppPageHeadHiddenBranch<TModule>[],
  outletIndex: number,
): AppPageHeadWalk<TResolved, TValue> {
  const errors: AppPageHeadWalk<TResolved, TValue>["errors"] = [];
  const deferredErrors: Promise<null>[] = [];
  let resolved: Promise<TResolved> = Promise.resolve(kind.initial);
  // The branch parent the slot's items' errors wait for, or null for the route's.
  let slotBranchParent: Promise<TResolved> | null = null;
  // Whether the shown chain has passed an item of the outlet branch.
  let afterOutlet = false;
  // Next.js's last two items, the last branch's page and its segment, never
  // set the title template (`i < metadataItems.length - 2`), so that page's
  // title gets the template from before a layout beside it.
  const lastBranch = slots.at(-1) ?? route;
  const lastPage = lastBranch.segments.at(-1)?.page ? lastBranch.segments.at(-1) : undefined;
  const lastPageLayout = lastPage && lastBranch.segments.at(-2);
  let beforeLastPageLayout: Promise<TResolved> | undefined;
  const start = (
    segment: AppPageHeadSegment<TModule>,
    parent: Promise<TResolved>,
    stashed?: Promise<TResolved>,
  ) => {
    const item = startAppPageHeadItem(
      kind,
      segment,
      parent,
      !slotBranchParent && afterOutlet,
      stashed,
    );
    if (item.deferredError) deferredErrors.push(item.deferredError);
    if (slotBranchParent) {
      const error = slotBranchParent.then(
        () => item.error,
        () => null,
      );
      void error.catch(() => null);
      errors.push({ error, owner: "slot" });
    } else {
      errors.push({ error: item.error, owner: "route" });
    }
    return item;
  };
  // The segment's metadata files that merge before it, into its `parent`.
  const mergeBefore = (segment: AppPageHeadSegment<TModule>, parent: Promise<TResolved>) => {
    const { mergeFiles } = kind;
    const before = segment.files?.before;
    if (!mergeFiles || !before) return parent;
    const merged = parent.then((value) => mergeFiles(value, before, null, segment.files?.params));
    void merged.catch(() => null);
    return merged;
  };
  // Everything resolved through the segment, its own directory's files merged.
  const mergeAfter = (
    segment: AppPageHeadSegment<TModule>,
    item: AppPageHeadItem<TResolved, TValue>,
  ) => {
    const { mergeFiles } = kind;
    const after = segment.files?.after;
    if (!mergeFiles || !after) return item.resolved;
    const merged = item.resolved.then((value) =>
      item.result.then((own) => mergeFiles(value, after, own, segment.files?.params)),
    );
    void merged.catch(() => null);
    return merged;
  };
  const startShown = (segment: AppPageHeadSegment<TModule>) => {
    resolved = mergeBefore(segment, resolved);
    if (segment === lastPageLayout && segment.besidePage) beforeLastPageLayout = resolved;
    const item = start(segment, resolved, segment === lastPage ? beforeLastPageLayout : undefined);
    resolved = mergeAfter(segment, item);
    return item.result;
  };
  const hiddenResolved: Promise<TResolved>[] = [];
  const startHidden = (parallelRouteIndex: number, sharedLayoutCount: number) => {
    for (const hidden of hiddenBranches) {
      if (
        hidden.parallelRouteIndex !== parallelRouteIndex ||
        hidden.sharedLayoutCount !== sharedLayoutCount
      ) {
        continue;
      }
      const shownBranchParent = slotBranchParent;
      slotBranchParent = resolved;
      let parent = resolved;
      for (const segment of hidden.segments) {
        parent = mergeBefore(segment, parent);
        parent = mergeAfter(segment, start(segment, parent));
      }
      hiddenResolved.push(parent);
      slotBranchParent = shownBranchParent;
    }
  };

  const routeResults = route.segments.map(startShown);
  const slotResults = slots.map((slot, index) => {
    slotBranchParent = index === outletIndex ? resolved : null;
    let layoutCount = 0;
    const results = slot.segments.map((segment) => {
      startHidden(index, layoutCount);
      if (!segment.page) layoutCount++;
      return startShown(segment);
    });
    if (!slot.segments.at(-1)?.page) startHidden(index, layoutCount);
    slotBranchParent = null;
    if (index === outletIndex && results.length > 0) afterOutlet = true;
    return results;
  });
  startHidden(-1, 0);

  return {
    deferredErrors,
    errors,
    hidden: hiddenResolved,
    resolved,
    route: routeResults,
    slots: slotResults,
  };
}

/** How the head resolves and merges a segment's metadata (see AppPageHeadKind). */
function createMetadataHeadKind(
  options: ResolveAppPageHeadOptions<AppPageHeadModule>,
  headDataCache: FileMetadataHeadDataCache,
  branchFiles: Promise<unknown> | null,
  pageSearchParams: AppPageSearchParams,
  collect: MetadataMergeKeyCallback,
): AppPageHeadKind<Metadata, Metadata> {
  const { applyFileBasedMetadata } = options;
  return {
    initial: {},
    merge: (resolved, metadata, stashed) => {
      try {
        // `stashed` is everything resolved up to the last item that may set
        // the title templates. Merged after it as a page entry, `resolved`
        // keeps its values but hands `metadata` the templates of `stashed`,
        // even for a value it cleared, such as `openGraph: null`.
        // Both are merges already, whose URLs stay resolved against their
        // own segments' metadataBase.
        return mergeParentMetadataEntries(
          resolved === stashed
            ? [{ metadata: resolved, resolved: true }, { metadata }]
            : [
                { metadata: stashed, resolved: true },
                { isPage: true, metadata: resolved, resolved: true },
                { metadata },
              ],
          { pathname: options.pathname, trailingSlash: options.trailingSlash },
          collect,
        );
      } catch (error) {
        throw tagAppPageMetadataError(error);
      }
    },
    // A file that fails here leaves `parent` as it was; the head fails with
    // the same cached rejection where it applies the file, at the end. A
    // range can span several directories, so it waits for the branch's
    // files too: none of them runs after an ancestor's rejects.
    mergeFiles: (resolved, range, own, params) => {
      if (!applyFileBasedMetadata) return Promise.resolve(resolved);
      const mergeSegmentFiles = () =>
        applyFileBasedMetadata(
          resolved,
          options.routePath,
          resolveSegmentFileParams(options, params),
          options.metadataRoutes,
          {
            basePath: options.basePath ?? "",
            headDataCache,
            segment: { ...range, metadata: own },
          },
        ).then(
          (merged) => merged ?? resolved,
          () => resolved,
        );
      return branchFiles
        ? branchFiles.then(mergeSegmentFiles, () => resolved)
        : mergeSegmentFiles();
    },
    resolve: (segment, parent) => {
      const resolveSegment = () =>
        resolveModuleMetadata(
          segment.moduleRoute,
          segment.module,
          segment.params,
          segment.page ? pageSearchParams : undefined,
          parent,
          segment.page ? options.searchParamsObserver : undefined,
        );
      // When a file rejects, the head fails with its error (below), and no
      // segment resolves.
      return branchFiles ? branchFiles.then(resolveSegment, () => null) : resolveSegment();
    },
  };
}

/** How the head resolves and merges a segment's viewport (see AppPageHeadKind). */
function createViewportHeadKind(
  options: ResolveAppPageHeadOptions<AppPageHeadModule>,
  pageSearchParams: AppPageSearchParams,
): AppPageHeadKind<ResolvedViewport, Viewport> {
  return {
    initial: mergeViewport([]),
    merge: (resolved, viewport) => mergeViewport([resolved, viewport]),
    resolve: (segment, parent) =>
      resolveModuleViewport(
        segment.module,
        segment.params,
        segment.page ? pageSearchParams : undefined,
        parent,
        segment.page ? options.searchParamsObserver : undefined,
      ),
  };
}

/** An ordered source's place in the loader tree, with its resolved metadata. */
function toOrderedHeadSource(
  source: OrderedAppPageMetadataSource,
  metadata: Metadata | null,
): AppPageHeadSource {
  return {
    metadata,
    routeSegments: source.routeSegments,
    ...(source.slotSegments ? { slotSegments: source.slotSegments } : {}),
    ...(source.slotTreePosition === undefined ? {} : { slotTreePosition: source.slotTreePosition }),
    ...(source.fallbackLeaf ? { fallbackLeaf: source.fallbackLeaf } : {}),
    ...(source.leafBranchSegments ? { leafBranchSegments: source.leafBranchSegments } : {}),
    ...(source.slotPageSegments ? { slotPageSegments: source.slotPageSegments } : {}),
    ...(source.boundarySegments ? { boundarySegments: source.boundarySegments } : {}),
  };
}

/**
 * Resolve an explicit metadata-source sequence.
 *
 * Route-specific conventions own source selection and ordering. This resolver
 * only supplies each source with its accumulated parent, the metadata files
 * placed around the sources before it merged in, merges the results, and
 * applies file-based metadata at the end.
 */
export function resolveOrderedAppPageMetadata<TModule extends AppPageHeadModule>(
  options: ResolveOrderedAppPageMetadataOptions<TModule>,
): Promise<Metadata | null> {
  const urlOptions = { pathname: options.pathname, trailingSlash: options.trailingSlash };
  const { applyFileBasedMetadata } = options;
  // Only a generateMetadata() reads `parent`.
  const socialFiles =
    applyFileBasedMetadata && options.sources.some((source) => hasGenerateMetadata(source.module))
      ? options.metadataRoutes.filter(isSocialImageFile)
      : [];
  const headDataCache: FileMetadataHeadDataCache = new Map();
  // Merge a source's metadata files into the parent entries so far, which
  // become that one merge. A file that fails here leaves them as they were;
  // the head fails with the same cached rejection where it applies the file.
  const mergeFiles = (
    entries: MetadataMergeEntry[],
    range: AppPageSegmentFileRange,
    own: Metadata | null,
    params: AppPageParams | undefined,
  ): Promise<MetadataMergeEntry[]> => {
    if (!applyFileBasedMetadata) return Promise.resolve(entries);
    const parent = entries.length > 0 ? mergeParentMetadataEntries(entries, urlOptions) : {};
    return applyFileBasedMetadata(
      parent,
      options.routePath,
      resolveSegmentFileParams(options, params),
      options.metadataRoutes,
      { basePath: options.basePath ?? "", headDataCache, segment: { ...range, metadata: own } },
    ).then(
      (merged) => (merged && merged !== parent ? [{ metadata: merged, resolved: true }] : entries),
      () => entries,
    );
  };
  return runWithFetchDedupe(async () => {
    const metadataPromises: Promise<Metadata | null>[] = [];
    let accumulatedEntriesPromise = Promise.resolve<MetadataMergeEntry[]>([]);
    // What each source's `parent` merges: the entries so far, with the
    // metadata files Next.js merges between them (see placeAppPageSegmentFiles).
    let parentEntriesPromise = accumulatedEntriesPromise;
    const branchFiles = startBranchImageFiles(
      options,
      headDataCache,
      options.sources.map((source) => {
        const headSource = toOrderedHeadSource(source, null);
        // A slot's files fill their URLs with its own params, as in `parent`.
        return source.slotFileParams
          ? {
              ...headSource,
              slotFileParams: resolveSegmentFileParams(options, source.slotFileParams),
            }
          : headSource;
      }),
    );

    for (const source of options.sources) {
      const { after, afterParams, before, params } =
        filterSegmentFiles(source.files, socialFiles) ?? {};
      if (before) {
        parentEntriesPromise = parentEntriesPromise.then((entries) =>
          mergeFiles(entries, before, null, params),
        );
        void parentEntriesPromise.catch(() => null);
      }
      const parentPromise = parentEntriesPromise.then((entries) =>
        entries.length > 0 ? mergeParentMetadataEntries(entries, urlOptions) : {},
      );
      // A source without generateMetadata() never reads its parent, so a
      // failure before it would otherwise reject this promise unhandled. The
      // failure is still reported through `accumulatedEntriesPromise`.
      void parentPromise.catch(() => null);
      const resolveSource = () =>
        resolveModuleMetadata(
          source.moduleRoute,
          source.module,
          source.params,
          source.searchParams,
          parentPromise,
          source.searchParamsObserver,
        );
      // When a file rejects, the head fails with its error (below), and no
      // source resolves.
      const metadataPromise = branchFiles
        ? branchFiles.then(resolveSource, () => null)
        : resolveSource();
      metadataPromises.push(metadataPromise);
      void metadataPromise.catch(() => null);

      accumulatedEntriesPromise = Promise.all([accumulatedEntriesPromise, metadataPromise]).then(
        ([entries, metadata]) => (metadata ? [...entries, { metadata }] : entries),
      );
      void accumulatedEntriesPromise.catch(() => null);
      parentEntriesPromise = Promise.all([parentEntriesPromise, metadataPromise]).then(
        ([entries, metadata]) => {
          const merged = metadata ? [...entries, { metadata }] : entries;
          return after ? mergeFiles(merged, after, metadata, afterParams ?? params) : merged;
        },
      );
      void parentEntriesPromise.catch(() => null);
    }

    const [metadataEntries, metadataResults] = await Promise.all([
      accumulatedEntriesPromise,
      Promise.all(metadataPromises),
    ]);
    await branchFiles;
    const metadataSources = options.sources.flatMap((source, index) => {
      const metadata = metadataResults[index] ?? null;
      return metadata || source.includeWhenEmpty ? [toOrderedHeadSource(source, metadata)] : [];
    });

    // Each segment's metadata merges once here, so its warnings are
    // collected as it does.
    const warnings = createAppMetadataWarnings(options.routePath);
    const finalized = await finalizeAppPageMetadata(
      metadataEntries.length > 0
        ? mergeMetadataEntries(metadataEntries, urlOptions, warnings.collect)
        : null,
      metadataSources,
      options,
      headDataCache,
    );
    warnings.log();
    return finalized;
  });
}

export async function resolveAppPageHead<TModule extends AppPageHeadModule>(
  options: ResolveAppPageHeadOptions<TModule>,
): Promise<ResolveAppPageHeadResult> {
  const prepared = prepareAppPageHead(options);
  const [metadata, viewport] = await Promise.all([prepared.metadata, prepared.viewport]);
  return {
    hasDynamicMetadata: prepared.hasDynamicMetadata,
    hasSearchParams: prepared.hasSearchParams,
    metadata,
    pageSearchParams: prepared.pageSearchParams,
    viewport,
  };
}

/**
 * Whether any segment of the page's head exports `generateMetadata()`. Known
 * from the modules alone, so callers can place the head before resolving it.
 */
export function hasAppPageDynamicMetadata<TModule extends AppPageHeadModule>(
  options: Pick<
    ResolveAppPageHeadOptions<TModule>,
    "hiddenParallelRoutes" | "layoutModules" | "pageModule" | "parallelRoutes"
  >,
): boolean {
  return (
    options.layoutModules.some(hasGenerateMetadata) ||
    hasGenerateMetadata(options.pageModule) ||
    (options.parallelRoutes ?? []).some(parallelRouteHasDynamicMetadata) ||
    (options.hiddenParallelRoutes ?? []).some((hidden) =>
      parallelRouteHasDynamicMetadata(hidden.route),
    )
  );
}

/**
 * Start metadata and viewport resolution without coupling their completion.
 *
 * Live document renders can place the metadata promise behind Suspense while
 * still waiting for viewport tags before the shell is emitted. Blocking
 * callers use {@link resolveAppPageHead} and observe the same result as before.
 */
export function prepareAppPageHead<TModule extends AppPageHeadModule>(
  options: ResolveAppPageHeadOptions<TModule>,
): PreparedAppPageHead {
  return runWithFetchDedupe(() => prepareAppPageHeadInner(options));
}

/** The metadata file types whose presence in a folder makes its segment define head data. */
const HEAD_DEFINING_FILE_TYPES: ReadonlySet<string> = new Set([
  "icon",
  "apple-icon",
  "opengraph-image",
  "twitter-image",
  "manifest",
]);

/** Whether a segment's module defines head data, as Next.js's getDefinedMetadata and getDefinedViewport read it. */
function moduleDefinesHead(module: AppPageHeadModule | null | undefined): boolean {
  return Boolean(
    module &&
    (typeof module.generateMetadata === "function" ||
      module.metadata ||
      typeof module.generateViewport === "function" ||
      module.viewport),
  );
}

/**
 * Whether an HTTP access convention in `directory` defines head data, as
 * Next.js's hasHeadDefinition reads an error layer: its module's exports or
 * its folder's metadata files.
 */
export function appPageConventionDefinesHead(
  module: AppPageHeadModule | null | undefined,
  directory: readonly string[],
  metadataRoutes: readonly MetadataFileRoute[],
): boolean {
  if (!module) return false;
  const key = appPageDirectoryKey(directory);
  return (
    moduleDefinesHead(module) ||
    metadataRoutes.some(
      (file) =>
        file.routeSegments !== undefined &&
        HEAD_DEFINING_FILE_TYPES.has(file.type) &&
        appPageDirectoryKey(file.routeSegments) === key,
    )
  );
}

/**
 * A branch at a parallel-route fork, as Next.js's selectDefaultMetadataBranch
 * reads it. Depths count loader-tree segments from the root layout's: a
 * folder's segment is its depth, route groups included, a page is one segment
 * below its folder, and a slot adds a `(__SLOT__)` segment below its fork.
 * `definitionDepth` is the deepest segment on the branch's whole path that
 * defines head data, or -1 for none.
 */
export type AppPageHeadForkBranch = {
  definitionDepth: number;
  isBuiltinFallback: boolean;
  /** The depth of the branch's leaf, Next.js's `keyPath.length`. */
  keyPathLength: number;
};

export type AppPageHeadForkBranchAtFork<TBranch extends AppPageHeadForkBranch> = {
  branch: TBranch;
  /** The parallel route key: `children`, or the slot's name. */
  key: string;
};

/**
 * Pick the branch whose metadata and viewport head the route at a fork: a
 * real branch over a built-in default, then `children` when it defines head
 * data below the fork, otherwise a named slot that does, then the deepest
 * definition, the deepest leaf and the lexically first key.
 *
 * Ported verbatim from Next.js's selectDefaultMetadataBranch:
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata-parallel.ts
 */
export function selectAppPageHeadForkBranch<TBranch extends AppPageHeadForkBranch>(
  branches: readonly AppPageHeadForkBranchAtFork<TBranch>[],
  forkDepth: number,
): TBranch {
  if (branches.length === 0) {
    throw new Error("[vinext] Expected at least one metadata branch");
  }

  let selected = branches[0];
  for (let i = 1; i < branches.length; i++) {
    const candidate = branches[i];
    if (selected.branch.isBuiltinFallback !== candidate.branch.isBuiltinFallback) {
      if (!candidate.branch.isBuiltinFallback) {
        selected = candidate;
      }
      continue;
    }

    const selectedIsChildren = selected.key === "children";
    const candidateIsChildren = candidate.key === "children";
    if (selectedIsChildren !== candidateIsChildren) {
      const childrenBranch = selectedIsChildren ? selected : candidate;
      const namedBranch = selectedIsChildren ? candidate : selected;
      const childrenDefinesHead = childrenBranch.branch.definitionDepth > forkDepth;
      const namedDefinesHead = namedBranch.branch.definitionDepth > forkDepth;

      // Prefer children when it contributes to the head. Otherwise, allow a
      // named slot with its own definition to provide the selected metadata.
      selected = childrenDefinesHead || !namedDefinesHead ? childrenBranch : namedBranch;
      continue;
    }

    if (candidate.branch.definitionDepth > selected.branch.definitionDepth) {
      selected = candidate;
      continue;
    }
    if (candidate.branch.definitionDepth < selected.branch.definitionDepth) {
      continue;
    }
    const selectedDepth = selected.branch.keyPathLength;
    const candidateDepth = candidate.branch.keyPathLength;
    if (candidateDepth > selectedDepth) {
      selected = candidate;
      continue;
    }
    if (candidateDepth === selectedDepth && candidate.key < selected.key) {
      selected = candidate;
    }
  }

  return selected.branch;
}

/** A route's branches at its forks, for {@link resolveAppPageParallelHeadBranches}. */
export type AppPageParallelHeadBranchesInput = {
  /** `children` renders Next.js's built-in default. */
  childrenBuiltinFallback?: boolean;
  layoutModules: readonly (AppPageHeadModule | null | undefined)[];
  layoutTreePositions?: readonly number[] | null;
  metadataRoutes: readonly MetadataFileRoute[];
  pageModule?: AppPageHeadModule | null;
  parallelRoutes: readonly AppPageHeadParallelRoute<AppPageHeadModule>[];
  routeSegments: readonly string[];
  /**
   * The head of a page an HTTP access convention renders: whether the
   * convention appended at each branch's leaf defines head data, by index in
   * `parallelRoutes`, or -1 for `children`. Like Next.js's walkMetadataTree
   * with an `errorConvention`, a page's module then takes no part (each layer
   * loads only its layout), and a leaf whose convention defines head data
   * defines it one segment below the leaf.
   */
  leafConventionDefinesHead?: (index: number) => boolean;
};

/** One of a route's slots at its fork: its branch, the fork's depth and the slot's name. */
export type AppPageParallelHeadSlotBranch<TBranch extends AppPageHeadForkBranch> = {
  branch: TBranch;
  forkDepth: number;
  key: string;
};

/**
 * What Next.js's walkMetadataTree records for each of a route's branches,
 * `children` and every slot of `parallelRoutes`, in order: the deepest
 * segment on its path that defines head data, its leaf's depth and whether
 * it is a built-in default. Whether a segment defines head data is known
 * statically, from its module's exports and its folder's metadata files, as
 * hasHeadDefinition reads them. Each slot's branch inherits the deepest
 * definition on the route's folders down to its fork, as the walk passes
 * `state.definitionDepth` down.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata-parallel.ts
 */
export function resolveAppPageParallelHeadBranches(input: AppPageParallelHeadBranchesInput): {
  children: AppPageHeadForkBranch;
  slots: AppPageParallelHeadSlotBranch<AppPageHeadForkBranch>[];
} {
  const { routeSegments, leafConventionDefinesHead } = input;
  const layoutInputs = createLayoutInputs(input.layoutModules, input.layoutTreePositions ?? []);
  const headFileDirectories = new Set(
    input.metadataRoutes.flatMap((file) =>
      file.routeSegments && HEAD_DEFINING_FILE_TYPES.has(file.type)
        ? [appPageDirectoryKey(file.routeSegments)]
        : [],
    ),
  );
  const hasHeadFiles = (directory: readonly string[]) =>
    headFileDirectories.has(appPageDirectoryKey(directory));
  // A page's module defines head data only outside a convention's head.
  const pageDefinesHead = (module: AppPageHeadModule | null | undefined) =>
    !leafConventionDefinesHead && moduleDefinesHead(module);
  // The deepest definition on the route's folders down to `depth`.
  const routeDefinitionDepth = (depth: number) => {
    let definitionDepth = -1;
    for (let position = 0; position <= Math.min(depth, routeSegments.length); position++) {
      if (hasHeadFiles(routeSegments.slice(0, position))) definitionDepth = position;
    }
    for (const layoutInput of layoutInputs) {
      if (layoutInput.treePosition <= depth && moduleDefinesHead(layoutInput.module)) {
        definitionDepth = Math.max(definitionDepth, layoutInput.treePosition);
      }
    }
    return definitionDepth;
  };
  const childrenKeyPathLength = routeSegments.length + 1;
  let childrenDefinitionDepth = routeDefinitionDepth(routeSegments.length);
  if (input.pageModule) {
    // A page in an explicit `@children` folder is below its route's segments
    // (`app/foo/@children/page.tsx` is `["foo"]`), and so are that folder's files.
    const childrenFolderDefinesHead = input.metadataRoutes.some(
      (file) =>
        file.routeSegments !== undefined &&
        HEAD_DEFINING_FILE_TYPES.has(file.type) &&
        file.routeSegments.length === routeSegments.length + 1 &&
        routeSegmentsApplyThroughChildren(
          routeSegments,
          file.routeSegments,
          file.childrenFolderHasPage,
        ),
    );
    if (pageDefinesHead(input.pageModule) || childrenFolderDefinesHead) {
      childrenDefinitionDepth = childrenKeyPathLength;
    }
  }
  if (leafConventionDefinesHead?.(-1)) childrenDefinitionDepth = childrenKeyPathLength + 1;
  const slots = input.parallelRoutes.map((parallelRoute, index) => {
    const slotSegments = parallelRoute.slotSegments ?? [];
    const forkDepth = slotSegments.length - 1;
    let definitionDepth = routeDefinitionDepth(forkDepth);
    let keyPathLength = forkDepth + 1;
    if (parallelRoute.pageModule) {
      // Below its fork, a slot's branch starts with its `(__SLOT__)` segment,
      // the `@name` folder's, at slot tree position 0.
      const slotFolders = getSlotPageSegments(parallelRoute, routeSegments) ?? [];
      for (let position = 0; position <= slotFolders.length; position++) {
        if (hasHeadFiles([...slotSegments, ...slotFolders.slice(0, position)])) {
          definitionDepth = forkDepth + 1 + position;
        }
      }
      const modules = getParallelRouteModules(parallelRoute);
      modules.forEach((module, moduleIndex) => {
        const position = parallelRoute.slotTreePositions?.[moduleIndex] ?? 0;
        if (moduleDefinesHead(module)) {
          definitionDepth = Math.max(definitionDepth, forkDepth + 1 + position);
        }
      });
      const pagePosition = parallelRoute.slotTreePositions?.[modules.length] ?? 0;
      keyPathLength = forkDepth + 2 + pagePosition;
      if (
        pageDefinesHead(parallelRoute.pageModule) ||
        hasHeadFiles(parallelRoute.pageDirectory ?? [])
      ) {
        definitionDepth = keyPathLength;
      }
    }
    if (leafConventionDefinesHead?.(index)) definitionDepth = keyPathLength + 1;
    return {
      branch: {
        definitionDepth,
        isBuiltinFallback: parallelRoute.builtinFallback === true,
        keyPathLength,
      },
      forkDepth,
      key: slotSegments[forkDepth]?.slice(1) ?? "",
    };
  });
  return {
    children: {
      definitionDepth: childrenDefinitionDepth,
      isBuiltinFallback: input.childrenBuiltinFallback === true,
      keyPathLength: childrenKeyPathLength,
    },
    slots,
  };
}

/**
 * Select the branch heading a route at each of its forks, deepest first: the
 * branch selected below a fork is that fork's `children`.
 */
export function selectAppPageParallelHead<TBranch extends AppPageHeadForkBranch>(
  children: TBranch,
  slots: readonly AppPageParallelHeadSlotBranch<TBranch>[],
): TBranch {
  let selected = children;
  const forkDepths = [...new Set(slots.map((slot) => slot.forkDepth))].sort(
    (left, right) => right - left,
  );
  for (const forkDepth of forkDepths) {
    selected = selectAppPageHeadForkBranch(
      [
        { branch: selected, key: "children" },
        ...slots
          .filter((slot) => slot.forkDepth === forkDepth)
          .sort((left, right) => compareFolderNames(left.key, right.key))
          .map(({ branch, key }) => ({ branch, key })),
      ],
      forkDepth,
    );
  }
  return selected;
}

/** Whether `options` resolve their head with `experimental.parallelRouteMetadata`. */
function usesParallelRouteMetadata(options: ResolveAppPageHeadOptions<AppPageHeadModule>): boolean {
  const parallelRoutes = options.parallelRoutes ?? [];
  // A slot intercept's or a sibling intercept's head keeps the merged walk:
  // its branches aren't the route's own slots at their forks.
  return (
    options.parallelRouteMetadata === true &&
    parallelRoutes.length > 0 &&
    !options.hiddenParallelRoutes?.length &&
    options.outletParallelRouteIndex == null &&
    parallelRoutes.every((parallelRoute) => (parallelRoute.slotSegments?.length ?? 0) > 0)
  );
}

/** Metadata or viewport walked along one branch's own segments, from `parent`. */
type AppPageHeadBranchWalk<TResolved, TValue> = {
  /** Each item's own error, in loader-tree order. */
  errors: Promise<null>[];
  /** Everything resolved after each item, its files merged. */
  resolvedAfter: Promise<TResolved>[];
  /** Everything resolved through the branch. */
  resolved: Promise<TResolved>;
  results: Promise<TValue | null>[];
};

/**
 * Start each of a branch's items from everything resolved before it, as
 * walkAppPageHead does for the merged head. The branch's page takes its title
 * templates from before a layout in its own segment, as Next.js's
 * prepareMetadataAccumulatorForChild only passes a segment's templates to a
 * child that isn't a page.
 *
 * `startFiles` starts an item's image files right before its resolver, as
 * Next.js's collectMetadataAndViewport starts a layer's resolveStaticMetadata()
 * before it calls the layer's generators. Their failure is the item's, before
 * its own error and after those of the items above it, as accumulateMetadataLayer
 * awaits the parent accumulator, then the layer's files, then its generator.
 */
function walkAppPageHeadBranch<TResolved, TValue>(
  kindFor: (segment: AppPageHeadSegment<AppPageHeadModule>) => AppPageHeadKind<TResolved, TValue>,
  segments: readonly AppPageHeadSegment<AppPageHeadModule>[],
  parent: Promise<TResolved>,
  startFiles?: (index: number) => Promise<null> | null,
): AppPageHeadBranchWalk<TResolved, TValue> {
  const lastPage = segments.at(-1)?.page ? segments.at(-1) : undefined;
  const lastPageLayout = lastPage && segments.at(-2);
  let beforeLastPageLayout: Promise<TResolved> | undefined;
  let resolved = parent;
  const errors: Promise<null>[] = [];
  const resolvedAfter: Promise<TResolved>[] = [];
  const results: Promise<TValue | null>[] = [];
  for (const [index, segment] of segments.entries()) {
    const files = startFiles?.(index) ?? null;
    const kind = kindFor(segment);
    const before = segment.files?.before;
    if (kind.mergeFiles && before) {
      const { mergeFiles } = kind;
      const parentResolved = resolved;
      resolved = parentResolved.then((value) =>
        mergeFiles(value, before, null, segment.files?.params),
      );
      void resolved.catch(() => null);
    }
    if (segment === lastPageLayout && segment.besidePage) beforeLastPageLayout = resolved;
    const item = startAppPageHeadItem(
      kind,
      segment,
      resolved,
      false,
      segment === lastPage ? (beforeLastPageLayout ?? resolved) : resolved,
    );
    const after = segment.files?.after;
    if (kind.mergeFiles && after) {
      const { mergeFiles } = kind;
      resolved = item.resolved.then((value) =>
        item.result.then((own) => mergeFiles(value, after, own, segment.files?.params)),
      );
      void resolved.catch(() => null);
    } else {
      resolved = item.resolved;
    }
    if (files) {
      const error = allInOrder([files, item.error]).then(() => null);
      void error.catch(() => null);
      errors.push(error);
    } else {
      errors.push(item.error);
    }
    resolvedAfter.push(resolved);
    results.push(item.result);
  }
  return { errors, resolved, resolvedAfter, results };
}

/** A call of a metadata merge's MetadataMergeKeyCallback, recorded. */
type MetadataMergeKeyCall = Parameters<MetadataMergeKeyCallback>;

type AppPageParallelHeadBranch = AppPageHeadForkBranch & {
  /** Its own errors, metadata's and viewport's, which its outlet throws. */
  errors: Promise<null>;
  /** Index in `parallelRoutes`, or -1 for `children`. */
  index: number;
  metadata: Promise<Metadata | null>;
  viewport: Promise<ResolvedViewport>;
  /** The metadata warnings its items' merges collected. */
  warnings: readonly (readonly MetadataMergeKeyCall[])[];
};

/**
 * `experimental.parallelRouteMetadata`: resolve each parallel-route branch on
 * its own, from its fork, and head the route with the one Next.js selects.
 *
 * Every branch's items start at once, and the items above a fork resolve once
 * for every branch below it, as Next.js's walkMetadataTree shares its
 * accumulators until a fork and clones them there. Each branch's file-based
 * metadata is its own folders': the `children` branch has no slot's files,
 * and a slot has none of the folders below its fork on the `children` side.
 * The head waits only for the selected branch, and each branch's own errors
 * reach its outlet: `routeErrors` for `children`, `slotErrors` for a slot.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata-parallel.ts
 */
function prepareParallelAppPageHead<TModule extends AppPageHeadModule>(context: {
  options: ResolveAppPageHeadOptions<TModule>;
  route: AppPageHeadBranch<TModule>;
  layoutInputs: readonly AppPageHeadLayout<TModule>[];
  headDataCache: FileMetadataHeadDataCache;
  socialFiles: readonly MetadataFileRoute[];
  hasDynamicMetadata: boolean;
  hasSearchParams: boolean;
  pageSearchParams: AppPageSearchParams;
}): PreparedAppPageHead {
  const { options, route, layoutInputs, headDataCache, socialFiles, pageSearchParams } = context;
  const routeSegments = options.routeSegments ?? [];
  const parallelRoutes = options.parallelRoutes ?? [];
  const depths = resolveAppPageParallelHeadBranches({
    childrenBuiltinFallback: options.childrenBuiltinFallback,
    layoutModules: options.layoutModules,
    layoutTreePositions: options.layoutTreePositions,
    metadataRoutes: options.metadataRoutes,
    pageModule: options.pageModule,
    parallelRoutes,
    routeSegments,
  });
  // Each item records the warnings its merge collects, so only the selected
  // branch's are logged, as Next.js logs only the selected branch's.
  const warningsOf = new Map<AppPageHeadSegment<AppPageHeadModule>, MetadataMergeKeyCall[]>();
  const metadataKindFor = (segment: AppPageHeadSegment<AppPageHeadModule>) => {
    const warnings: MetadataMergeKeyCall[] = [];
    warningsOf.set(segment, warnings);
    return createMetadataHeadKind(options, headDataCache, null, pageSearchParams, (key, value) => {
      warnings.push([key, value]);
    });
  };
  const viewportKind = createViewportHeadKind(options, pageSearchParams);
  const viewportKindFor = () => viewportKind;
  const initialMetadata = Promise.resolve<Metadata>({});
  const initialViewport = Promise.resolve(viewportKind.initial);

  // Start a branch's image files into the shared cache its merges and its
  // final head read. No generator waits for them: a generateMetadata() may
  // wait for its own folder's generateImageMetadata(). Each folder is a layer
  // of Next.js's loader tree, which starts its resolveStaticMetadata() on its
  // own, so each folder's files start now, whatever an upper folder's do; the
  // first failure in folder order, from the top, wins.
  const startFiles = (
    outputOptions: AppPageMetadataOutputOptions,
    sources: readonly AppPageHeadSource[],
    metadataRoutes: readonly MetadataFileRoute[],
  ): Promise<null> | null => {
    const folders = new Map<string, MetadataFileRoute[]>();
    for (const file of metadataRoutes) {
      const key = file.routeSegments ? appPageDirectoryKey(file.routeSegments) : file.routePrefix;
      const folder = folders.get(key);
      if (folder) folder.push(file);
      else folders.set(key, [file]);
    }
    const started = [...folders.values()]
      .sort(
        (left, right) =>
          (left[0].routeSegments?.length ?? 0) - (right[0].routeSegments?.length ?? 0),
      )
      .flatMap((folder) => {
        const files = startBranchImageFiles(
          { ...outputOptions, metadataRoutes: folder },
          headDataCache,
          sources,
        );
        return files ? [files] : [];
      });
    if (started.length === 0) return null;
    const files = allInOrder(started).then(() => null);
    void files.catch(() => null);
    return files;
  };
  // Each of a branch's files belongs to the first of its items at or below the
  // file's folder, whose resolver its files start before, as Next.js's walk
  // reaches each folder's layer, and starts its files, before the layers below
  // it. A page's own folder can be below its route's (an explicit `@children`
  // folder's): those files are the page's. Without a page, the files of the
  // folders below the branch's last layout come last, at index
  // `directories.length`.
  const ownFiles = (
    metadataRoutes: readonly MetadataFileRoute[],
    directories: readonly (readonly string[])[],
    endsWithPage: boolean,
  ): MetadataFileRoute[][] => {
    const owned = Array.from({ length: directories.length + 1 }, (): MetadataFileRoute[] => []);
    for (const file of metadataRoutes) {
      const depth = file.routeSegments?.length ?? 0;
      let owner = directories.findIndex((directory) => directory.length >= depth);
      if (owner === -1) owner = endsWithPage ? directories.length - 1 : directories.length;
      owned[owner].push(file);
    }
    return owned;
  };

  // The `children` branch: the route's layouts and page.
  const routeLayoutCount = layoutInputs.length;
  const routeMetadataSources = (results: readonly (Metadata | null)[]) =>
    createMetadataSources(
      results.slice(0, routeLayoutCount),
      routeSegments,
      layoutInputs.map((input) => input.treePosition),
      options.pageModule ? (results[routeLayoutCount] ?? null) : null,
      Boolean(options.pageModule),
    );
  const routeFileSources = routeMetadataSources(route.segments.map(() => null));
  const routeDirectories = route.segments.map((segment, index) =>
    segment.page ? routeSegments : routeSegments.slice(0, layoutInputs[index]?.treePosition ?? 0),
  );
  const routeFiles = ownFiles(
    options.metadataRoutes,
    routeDirectories,
    route.segments.at(-1)?.page === true,
  );
  const routeMetadata = walkAppPageHeadBranch(
    metadataKindFor,
    route.segments,
    initialMetadata,
    (index) => startFiles(options, routeFileSources, routeFiles[index]),
  );
  const routeViewport = walkAppPageHeadBranch(viewportKindFor, route.segments, initialViewport);
  const childrenTrailingFiles = startFiles(
    options,
    routeFileSources,
    routeFiles[route.segments.length],
  );
  // How many of the route's layouts are at or above a fork's folder, and so
  // shared by its branches.
  const sharedLayoutCount = (forkDepth: number) =>
    layoutInputs.filter((input) => input.treePosition <= forkDepth).length;
  const sharedAt = <T>(
    walk: AppPageHeadBranchWalk<T, unknown>,
    initial: Promise<T>,
    count: number,
  ) => (count === 0 ? initial : walk.resolvedAfter[count - 1]);
  // The folders the route's shared layouts merged their files, where a slot
  // starts placing its own (see resolveSlotFileStartDepth).
  const mergedAt = (count: number): AppPageMergedDirectories =>
    socialFiles.length === 0
      ? new Set()
      : placeAppPageSegmentFiles(
          layoutInputs.slice(0, count).map((input) => ({
            directory: routeSegments.slice(0, input.treePosition),
          })),
          -1,
          new Set(),
        ).merged;

  const branchErrors = (
    trailingFiles: Promise<null> | null,
    metadataErrors: readonly Promise<null>[],
    viewportErrors: readonly Promise<null>[],
    metadata: Promise<Metadata | null>,
    resolvedMetadata: Promise<Metadata>,
  ) => {
    // The branch's file-based metadata fails it too, once its items merged.
    const headError = resolvedMetadata.then(
      () => metadata.then(() => null),
      () => null,
    );
    // Like Next.js's createOutletPromise, the first of metadata's and
    // viewport's errors fails the outlet, which settles once both resolve.
    // Each item's errors hold its image files' (walkAppPageHeadBranch).
    const errors = Promise.all([
      allInOrder([...metadataErrors, ...(trailingFiles ? [trailingFiles] : []), headError]),
      allInOrder([...viewportErrors]),
    ]).then(() => null);
    void errors.catch(() => null);
    return errors;
  };
  const finalizeBranch = (
    resolvedMetadata: Promise<Metadata>,
    results: readonly Promise<Metadata | null>[],
    sources: (results: readonly (Metadata | null)[]) => AppPageHeadSource[],
    outputOptions: AppPageMetadataOutputOptions,
  ) => {
    const metadata = resolvedMetadata.then(async (accumulated) => {
      const resolvedResults = await Promise.all(results);
      return finalizeAppPageMetadata(
        resolvedResults.some(isPresent) ? toShownMetadata(accumulated) : null,
        sources(resolvedResults),
        outputOptions,
        headDataCache,
      );
    });
    void metadata.catch(() => null);
    return metadata;
  };

  const childrenMetadata = finalizeBranch(
    routeMetadata.resolved,
    routeMetadata.results,
    routeMetadataSources,
    options,
  );
  const children: AppPageParallelHeadBranch = {
    ...depths.children,
    errors: branchErrors(
      childrenTrailingFiles,
      routeMetadata.errors,
      routeViewport.errors,
      childrenMetadata,
      routeMetadata.resolved,
    ),
    index: -1,
    metadata: childrenMetadata,
    viewport: routeViewport.resolved,
    warnings: route.segments.map((segment) => warningsOf.get(segment) ?? []),
  };

  // Each slot's branch: the route's layouts down to its fork, then its own.
  const slotBranches = parallelRoutes.map((parallelRoute, index) => {
    const slotSegments = parallelRoute.slotSegments ?? [];
    const forkDepth = slotSegments.length - 1;
    const sharedCount = sharedLayoutCount(forkDepth);
    const slot = createParallelRouteHeadBranch(
      parallelRoute,
      options.params,
      routeSegments,
      socialFiles,
      mergedAt(sharedCount),
    );
    // A slot's files fill their URLs with its own params, as in `parent`.
    const slotParams = slot.segments.at(-1)?.params;
    const sharedPositions = layoutInputs.slice(0, sharedCount).map((input) => input.treePosition);
    const slotMetadataSources = (results: readonly (Metadata | null)[]) => [
      ...createMetadataSources(
        results.slice(0, sharedCount),
        routeSegments,
        sharedPositions,
        null,
        false,
      ),
      ...createSlotMetadataSources([slot], [results.slice(sharedCount)]).map((source) =>
        slotParams && slot.slotSegments
          ? { ...source, slotFileParams: resolveSegmentFileParams(options, slotParams) }
          : source,
      ),
    ];
    // The folders of the slot's branch: those above its fork on the route's
    // path and its own. The `children` side's below the fork aren't on it.
    const sharedDirectory = routeSegments.slice(0, forkDepth);
    const metadataRoutes = options.metadataRoutes.filter(
      (file) =>
        !file.routeSegments ||
        routeSegmentsApply(file.routeSegments, slotSegments) ||
        routeSegmentsApply(sharedDirectory, file.routeSegments),
    );
    const slotOutputOptions = { ...options, metadataRoutes };
    const slotFileSources = slotMetadataSources(
      [...route.segments.slice(0, sharedCount), ...slot.segments].map(() => null),
    );
    // The folders of the slot's items, below the route's shared layouts.
    const slotFolders = getSlotPageSegments(parallelRoute, routeSegments) ?? [];
    const layoutDirectories = parallelRoute.layoutDirectories ?? [];
    const slotDirectories = [
      ...routeDirectories.slice(0, sharedCount),
      ...slot.segments.map(
        (segment, segmentIndex) =>
          (segment.page ? parallelRoute.pageDirectory : layoutDirectories[segmentIndex]) ?? [
            ...slotSegments,
            ...(segment.page
              ? slotFolders
              : slotFolders.slice(0, parallelRoute.slotTreePositions?.[segmentIndex] ?? 0)),
          ],
      ),
    ];
    // The shared layouts' files are the route walk's, in their errors.
    const slotFiles = ownFiles(
      metadataRoutes,
      slotDirectories,
      slot.segments.at(-1)?.page === true,
    );
    const sharedMetadata = sharedAt(routeMetadata, initialMetadata, sharedCount);
    const sharedViewport = sharedAt(routeViewport, initialViewport, sharedCount);
    const slotMetadata = walkAppPageHeadBranch(
      metadataKindFor,
      slot.segments,
      sharedMetadata,
      (segmentIndex) =>
        startFiles(slotOutputOptions, slotFileSources, slotFiles[sharedCount + segmentIndex]),
    );
    const slotViewport = walkAppPageHeadBranch(viewportKindFor, slot.segments, sharedViewport);
    const slotTrailingFiles = startFiles(
      slotOutputOptions,
      slotFileSources,
      slotFiles[slotDirectories.length],
    );
    const results = [...routeMetadata.results.slice(0, sharedCount), ...slotMetadata.results];
    const metadata = finalizeBranch(
      slotMetadata.resolved,
      results,
      slotMetadataSources,
      slotOutputOptions,
    );
    const branch: AppPageParallelHeadBranch = {
      ...depths.slots[index].branch,
      errors: branchErrors(
        slotTrailingFiles,
        [...routeMetadata.errors.slice(0, sharedCount), ...slotMetadata.errors],
        [...routeViewport.errors.slice(0, sharedCount), ...slotViewport.errors],
        metadata,
        slotMetadata.resolved,
      ),
      index,
      metadata,
      viewport: slotViewport.resolved,
      warnings: [
        ...route.segments.slice(0, sharedCount).map((segment) => warningsOf.get(segment) ?? []),
        ...slot.segments.map((segment) => warningsOf.get(segment) ?? []),
      ],
    };
    return { branch, forkDepth, key: depths.slots[index].key };
  });

  const selectedBranch = selectAppPageParallelHead(children, slotBranches);
  const metadata = selectedBranch.metadata.then((resolved) => {
    const warnings = createAppMetadataWarnings(options.routePath);
    for (const itemWarnings of selectedBranch.warnings) {
      for (const [key, value] of itemWarnings) warnings.collect(key, value);
    }
    warnings.log();
    return resolved;
  });
  void metadata.catch(() => null);
  const hiddenErrors = Promise.resolve(null);

  return {
    hasDynamicMetadata: context.hasDynamicMetadata,
    hasSearchParams: context.hasSearchParams,
    hiddenErrors,
    metadata,
    pageSearchParams,
    routeErrors: children.errors,
    selectedParallelRouteIndex: selectedBranch.index,
    slotErrors: slotBranches.map((slot) => slot.branch.errors),
    viewport: selectedBranch.viewport,
  };
}

function prepareAppPageHeadInner<TModule extends AppPageHeadModule>(
  options: ResolveAppPageHeadOptions<TModule>,
): PreparedAppPageHead {
  const routeSegments = options.routeSegments ?? [];
  const layoutTreePositions = options.layoutTreePositions ?? [];
  const layoutInputs = createLayoutInputs(options.layoutModules, layoutTreePositions);
  const layoutSourcePositions = layoutInputs.map((input) => input.treePosition);
  const { hasSearchParams, pageSearchParams } = collectAppPageSearchParams(options.searchParams);
  const parallelRoutes = options.parallelRoutes ?? [];
  const route = createRouteHeadBranch(
    layoutInputs,
    routeSegments,
    options.params,
    options.pageModule,
  );
  const hasDynamicMetadata = hasAppPageDynamicMetadata(options);
  const { applyFileBasedMetadata } = options;
  // Only a generateMetadata() reads `parent`; the shown head's file metadata
  // is applied once, at the end (finalizeAppPageMetadata), from the same
  // resolved files.
  const headDataCache: FileMetadataHeadDataCache = new Map();
  const socialFiles =
    hasDynamicMetadata && applyFileBasedMetadata
      ? options.metadataRoutes.filter(isSocialImageFile)
      : [];
  // The directories the branches walked so far merged their files, in walk
  // order: the route, then each slot.
  let mergedDirectories = placeBranchSegmentFiles(
    route.segments,
    route.segments.map((segment, index) =>
      routeSegments.slice(
        0,
        segment.page ? routeSegments.length : (layoutInputs[index]?.treePosition ?? 0),
      ),
    ),
    -1,
    new Set(),
    socialFiles,
  );
  if (usesParallelRouteMetadata(options)) {
    return prepareParallelAppPageHead({
      options,
      route,
      layoutInputs,
      headDataCache,
      socialFiles,
      hasDynamicMetadata,
      hasSearchParams,
      pageSearchParams,
    });
  }
  const slotMergedDirectories: AppPageMergedDirectories[] = [];
  const slots = parallelRoutes.map((parallelRoute) => {
    slotMergedDirectories.push(mergedDirectories);
    const slot = createParallelRouteHeadBranch(
      parallelRoute,
      options.params,
      routeSegments,
      socialFiles,
      mergedDirectories,
    );
    mergedDirectories = slot.mergedDirectories;
    return slot;
  });
  const hiddenBranches = (options.hiddenParallelRoutes ?? []).map((hidden) =>
    createHiddenHeadBranch(
      hidden,
      slots[hidden.parallelRouteIndex],
      options.params,
      routeSegments,
      socialFiles,
      slotMergedDirectories[hidden.parallelRouteIndex] ?? mergedDirectories,
    ),
  );
  // The shown items' places, as the final step gets them (below), before any
  // of their metadata is known, and each hidden branch's own items where
  // walkAppPageHead visits them: after the layouts it shares with its slot.
  // Next.js's tree holds it, so its files run before any generateMetadata()
  // too, with its own params.
  const hiddenSources = (options.hiddenParallelRoutes ?? []).map((hidden, index) => {
    const { parallelRouteIndex, segments, sharedLayoutCount } = hiddenBranches[index];
    // Only the branch's place is read here; its own segments place the files.
    const branch = createParallelRouteHeadBranch(
      hidden.route,
      options.params,
      routeSegments,
      [],
      mergedDirectories,
    );
    const hiddenBranchParams = hidden.route.params ?? options.fileMetadataParams ?? options.params;
    const sources = createSlotMetadataSources(
      [{ ...branch, segments }],
      [segments.map(() => null)],
    ).map((source) => ({ ...source, hiddenBranchParams }));
    return { parallelRouteIndex, sharedLayoutCount, sources };
  });
  const hiddenSourcesAt = (parallelRouteIndex: number, layoutCount: number) =>
    hiddenSources.flatMap((hidden) =>
      hidden.parallelRouteIndex === parallelRouteIndex && hidden.sharedLayoutCount === layoutCount
        ? hidden.sources
        : [],
    );
  const slotSources = slots.flatMap((slot, slotIndex) => {
    // A slot's files fill their URLs with its own params, as in `parent`.
    const slotParams = slot.segments.at(-1)?.params;
    const shown = createSlotMetadataSources([slot], [slot.segments.map(() => null)]).map((source) =>
      slotParams && slot.slotSegments
        ? { ...source, slotFileParams: resolveSegmentFileParams(options, slotParams) }
        : source,
    );
    let layoutCount = 0;
    const sources = slot.segments.flatMap((segment, segmentIndex) => {
      const before = hiddenSourcesAt(slotIndex, layoutCount);
      if (!segment.page) layoutCount++;
      return [...before, shown[segmentIndex]];
    });
    return slot.segments.at(-1)?.page
      ? sources
      : [...sources, ...hiddenSourcesAt(slotIndex, layoutCount)];
  });
  const branchFiles = startBranchImageFiles(options, headDataCache, [
    ...createMetadataSources(
      layoutInputs.map(() => null),
      routeSegments,
      layoutSourcePositions,
      null,
      Boolean(options.pageModule),
    ),
    ...slotSources,
    ...hiddenSourcesAt(-1, 0),
  ]);
  const outletIndex =
    options.outletParallelRouteIndex != null && options.outletParallelRouteIndex in slots
      ? options.outletParallelRouteIndex
      : -1;
  // Every item's metadata, hidden branches' included, merges once in
  // `merge`, so its warnings are collected as it does.
  const metadataWarnings = createAppMetadataWarnings(options.routePath);
  const metadataWalk = walkAppPageHead<TModule, Metadata, Metadata>(
    createMetadataHeadKind(
      options,
      headDataCache,
      branchFiles,
      pageSearchParams,
      metadataWarnings.collect,
    ),
    route,
    slots,
    hiddenBranches,
    outletIndex,
  );
  const viewportWalk = walkAppPageHead<TModule, ResolvedViewport, Viewport>(
    createViewportHeadKind(options, pageSearchParams),
    route,
    slots,
    hiddenBranches,
    outletIndex,
  );

  const metadata = metadataWalk.resolved.then(async (accumulated) => {
    await branchFiles;
    const [routeResults, slotResults] = await Promise.all([
      Promise.all(metadataWalk.route),
      Promise.all(metadataWalk.slots.map((results) => Promise.all(results))),
    ]);
    const layoutMetadataResults = routeResults.slice(0, layoutInputs.length);
    const pageMetadata = options.pageModule ? (routeResults[layoutInputs.length] ?? null) : null;

    // The walk merged every shown item once, in loader-tree order, and
    // Turbopack (Next.js 16's default bundler) always puts `children` before
    // the named slots, so a slot page's title, like every other field,
    // overrides the page's. Webpack builds can order slots first; vinext
    // follows Turbopack.
    //
    // Next.js's accumulateMetadata lets every loader-tree item but the last two
    // set the title template (`i < metadataItems.length - 2`). Each slot adds at
    // least two items, its directory and its page or default, so with a slot
    // after it a page's template wraps later titles: the route's page's, and
    // every slot page's but the last slot's. The last branch's page and a
    // layout beside it are the last two, which the walk handles.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts (accumulateMetadata)
    // https://github.com/vercel/next.js/blob/canary/crates/next-core/src/app_structure.rs
    const hasMetadata = [...routeResults, ...slotResults.flat()].some(isPresent);
    const metadataSources = createMetadataSources(
      layoutMetadataResults,
      routeSegments,
      layoutSourcePositions,
      pageMetadata,
      Boolean(options.pageModule),
    );
    metadataSources.push(...createSlotMetadataSources(slots, slotResults));
    const finalized = await finalizeAppPageMetadata(
      hasMetadata ? toShownMetadata(accumulated) : null,
      metadataSources,
      options,
      headDataCache,
    );
    // Like Next's accumulateMetadata(), log once every item has merged, and
    // nothing if one fails. Hidden branches merge too, but the head doesn't
    // wait for them.
    void Promise.all(metadataWalk.hidden).then(
      () => metadataWarnings.log(),
      () => {},
    );
    return finalized;
  });
  const viewport = viewportWalk.resolved;

  // Both branches begin eagerly. If a caller observes one rejection first,
  // keep the sibling branch from becoming an unhandled rejection while the
  // request switches to its error response.
  void metadata.catch(() => null);
  void viewport.catch(() => null);
  // The head's own failures once every item merged, such as file-based
  // metadata's. Next.js throws them from its single MetadataOutlet, in the
  // page that heads the route: the outlet branch's when there is one.
  const metadataHeadError = metadataWalk.resolved.then(
    () => metadata.then(() => null),
    () => null,
  );
  const headErrorOwner: AppPageHeadOwner = outletIndex === -1 ? "route" : "slot";
  // Each owner's items' own errors in loader-tree order, a hidden branch's in
  // its slot's place, then the route's deferred ones. Like Next.js's
  // MetadataOutlet, the first of metadata's and viewport's errors to settle
  // fails the outlet.
  const errorsOf = (owner: AppPageHeadOwner) => {
    const walkErrors = (walk: AppPageHeadWalk<unknown, unknown>, headErrors: Promise<null>[]) =>
      allInOrder([
        ...walk.errors.flatMap((item) => (item.owner === owner ? [item.error] : [])),
        ...headErrors,
      ]).then(() => (owner === "route" ? allInOrder(walk.deferredErrors) : null));
    return Promise.all([
      walkErrors(metadataWalk, headErrorOwner === owner ? [metadataHeadError] : []),
      walkErrors(viewportWalk, []),
    ]).then(() => null);
  };
  const hiddenErrors = errorsOf("slot");
  void hiddenErrors.catch(() => null);
  // The route's errors never wait on the outlet branch's resolvers, whose
  // generateMetadata() or generateViewport() may never settle, and leave out
  // an error a later slot took from it through `parent`.
  const routeErrors = errorsOf("route");
  void routeErrors.catch(() => null);

  return {
    hasDynamicMetadata,
    hasSearchParams,
    hiddenErrors,
    metadata,
    pageSearchParams,
    routeErrors,
    viewport,
  };
}

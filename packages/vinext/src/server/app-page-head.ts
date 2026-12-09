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

/** A module that exports no metadata, for a source with no module of its own. */
export const NO_APP_PAGE_HEAD_MODULE: AppPageHeadModule = Object.freeze({});

export type ApplyAppPageFileBasedMetadata =
  typeof import("./file-based-metadata.js").applyFileBasedMetadata;

type AppPageHeadSource = {
  metadata: Metadata | null;
  routeSegments: readonly string[];
  slotSegments?: readonly string[];
  slotTreePosition?: number;
  fallbackLeaf?: "children" | "default" | "slot";
  leafBranchSegments?: readonly string[];
  boundarySegments?: readonly string[];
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
  /**
   * The segment's module, or {@link NO_APP_PAGE_HEAD_MODULE} for a source
   * that stands only for its directory's files (a fallback leaf without a
   * convention module).
   */
  module: TModule | typeof NO_APP_PAGE_HEAD_MODULE;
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
  boundarySegments?: readonly string[];
};

type AppPageHeadLayout<TModule extends AppPageHeadModule> = {
  module: TModule;
  treePosition: number;
};

export type AppPageHeadParallelRoute<TModule extends AppPageHeadModule = AppPageHeadModule> = {
  /**
   * Each layout's directory in the app tree, raw folder names included, at or
   * below `slotSegments`: where the metadata image files Next.js resolves and
   * merges into `parent` around it are. `null` where it isn't known.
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
  /**
   * An unmatched slot's default.tsx, which renders in its place. Only
   * `experimental.parallelRouteMetadata` resolves it: Next.js's `__DEFAULT__`
   * segment replaces the slot's directory, its layout and files included.
   */
  defaultPageModule?: TModule | null;
  /**
   * The params down to the slot's owner, which Next.js's tree forks at: a
   * `__DEFAULT__` segment's and, below the slot's own, its files'.
   */
  ownerParams?: AppPageParams | null;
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
  /**
   * `experimental.parallelRouteMetadata`: resolve each of `parallelRoutes` on
   * its own branch and show one branch's head, each slot's errors reaching
   * `slotErrors`. Ignored with hidden or outlet branches, which keep the
   * single walk.
   */
  parallelRouteMetadata?: boolean;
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
  /**
   * With `parallelRouteMetadata`, each of `parallelRoutes`' outlet: the first
   * own error of its branch, the layouts it shares with the route included, or
   * the head's own failure when it heads the route. `routeErrors` then holds
   * the route's branch alone. Null otherwise.
   */
  slotErrors: readonly Promise<null>[] | null;
  /**
   * With `parallelRouteMetadata`, the branch the head shows: -1 for the
   * route's, else its index in `parallelRoutes`. Like Next.js's
   * `selectedKeyPath`, an access fallback's head resolves along it. Unset
   * otherwise.
   */
  shownParallelRouteIndex?: number;
  /**
   * With `parallelRouteMetadata`, the file metadata options of the shown
   * branch, which its access fallback's head resolves with too.
   */
  shownFileMetadata?: Pick<
    ResolveAppPageHeadOptions<AppPageHeadModule>,
    "fileMetadataParams" | "fileMetadataRouteSegments" | "metadataRoutes"
  >;
  viewport: Promise<ResolvedViewport>;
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
  /**
   * A slot's default.tsx, the page of Next.js's `__DEFAULT__` segment. Next's
   * walk gives `searchParams` only to a `page` module, so it gets none.
   */
  defaultPage?: boolean;
  /** A layout in the same loader-tree segment as its branch's page. */
  besidePage?: boolean;
  /**
   * The metadata files Next.js merges around the segment: `before` those of
   * the directories above it that have no layout, `after` its own directory's.
   */
  files?: AppPageSegmentFiles;
  params: AppPageParams;
  /**
   * With `experimental.parallelRouteMetadata`, the segment's directories'
   * metadata files resolved, which fail its branch before its own value.
   */
  fileError?: Promise<null>;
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
  /** An unmatched slot's `__DEFAULT__` segment: its default.tsx alone, at the slot root. */
  defaultPage?: boolean;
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

/** Each item's metadata keys its merge read, in order, for the warnings of the branches it's on. */
type AppPageMetadataWarningKeys = Map<
  AppPageHeadSegment<AppPageHeadModule>,
  [key: string, value: unknown][]
>;

/** How metadata or viewport resolves a segment and merges its value. */
type AppPageHeadKind<TResolved, TValue> = {
  initial: TResolved;
  /**
   * `stashed` is everything resolved up to the last item that may set the
   * title template for this one: `resolved` itself, except for the page that
   * comes last (see {@link walkAppPageHead}).
   */
  merge: (
    resolved: TResolved,
    value: TValue,
    stashed: TResolved,
    segment: AppPageHeadSegment<AppPageHeadModule>,
  ) => TResolved;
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
    // The params down to the folder holding the slot, which can sit below the
    // layout that renders it: `app/[team]/@panel` beneath `app/layout`.
    const ownerParams = resolveAppPageSegmentParams(
      options.routeSegments,
      slot.ownerTreePosition ?? ownerTreePosition,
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
    // The directories of the slot's layouts and page in the app tree, for the
    // file images Next.js merges into `parent` around them. The manifest's
    // `pageDirectorySegments` name the slot's folders as on disk, in the
    // coordinates of the tree positions. Without them, `routeSegments` stand
    // in, and a directory deeper than they reach (a root page's route groups,
    // which they drop) isn't known.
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
        ...(slot.page || !slot.default ? {} : { defaultPageModule: slot.default }),
        ownerParams,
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
        slotTreePositions: [
          ...layoutTreePositions,
          ...(slot.page ? [pageTreePosition ?? moduleRouteSegments.length] : []),
        ],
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
              ...slotDirectorySegments(slot, moduleRouteSegments, slot.notFoundTreePosition ?? 0),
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

/**
 * The metadata file types Next.js's resolveStaticMetadata runs as image
 * modules for a segment. It starts them together, in one Promise.all, so the
 * first of them to reject is the segment's error.
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/metadata/resolve-metadata.ts
 */
const SEGMENT_IMAGE_FILE_TYPES: ReadonlySet<string> = new Set([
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
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
 */
function startBranchImageFiles(
  options: AppPageMetadataOutputOptions,
  headDataCache: FileMetadataHeadDataCache,
): Promise<unknown> | null {
  const { applyFileBasedMetadata } = options;
  if (!applyFileBasedMetadata || options.fallbackOnFileMetadataError) return null;
  const fileSegments = options.fileMetadataRouteSegments ?? options.routeSegments ?? [];
  const hasDynamicImageFile = options.metadataRoutes.some(
    (file) =>
      file.isDynamic &&
      SEGMENT_IMAGE_FILE_TYPES.has(file.type) &&
      (!file.routeSegments ||
        routeSegmentsApplyThroughChildren(
          fileSegments,
          file.routeSegments,
          file.childrenFolderHasPage,
        )),
  );
  if (!hasDynamicImageFile) return null;
  const branchFiles = applyFileBasedMetadata(
    null,
    options.routePath,
    options.fileMetadataParams ?? options.params,
    options.metadataRoutes,
    { branchFiles: true, headDataCache, routeSegments: fileSegments },
  );
  void branchFiles.catch(() => null);
  return branchFiles;
}

async function finalizeAppPageMetadata(
  metadata: Metadata | null,
  metadataSources: readonly AppPageHeadSource[],
  options: AppPageMetadataOutputOptions,
  headDataCache?: FileMetadataHeadDataCache,
  segmentFileError?: { error: unknown } | null,
): Promise<Metadata | null> {
  let resolvedMetadata = metadata;
  if (options.applyFileBasedMetadata && options.metadataRoutes.length > 0) {
    try {
      // The walk's own rejection, the first of a segment's files to fail: the
      // walk started that segment's icon, apple and social image files
      // together, and ran no later segment's.
      if (segmentFileError) throw segmentFileError.error;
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
 * Place metadata image files where Next.js's accumulateMetadata merges them:
 * every directory is a loader-tree segment, whose files merge after its
 * layout, or right away when it has none, and the page's directory's again
 * after the page (mergeStaticMetadata). So a later item's `parent` sees them.
 * A branch starts below `startDepth`: the route's at the app root, a slot's at
 * its `@name` folder, whose ancestors the route already merged. An item whose
 * directory isn't known merges none.
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/metadata/resolve-metadata.ts
 */
export function placeAppPageSegmentFiles(
  steps: readonly AppPageSegmentFileStep[],
  startDepth: number,
): (AppPageSegmentFiles | undefined)[] {
  let previousDepth = startDepth;
  return steps.map(({ beforeDirectory, directory }) => {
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
    previousDepth = Math.max(previousDepth, directory.length, beforeSegments?.length ?? -1);
    return { after, before };
  });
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

/** Only the placed ranges that hold one of `files`. */
function filterSegmentFiles(
  placed: AppPageSegmentFiles | undefined,
  files: readonly MetadataFileRoute[],
): AppPageSegmentFiles | undefined {
  const holdingFile = (range: AppPageSegmentFileRange | undefined) =>
    range &&
    files.some(
      (file) =>
        file.routeSegments &&
        file.routeSegments.length > range.afterDepth &&
        routeSegmentsApply(range.routeSegments, file.routeSegments),
    )
      ? range
      : undefined;
  const after = holdingFile(placed?.after);
  const before = holdingFile(placed?.before);
  return after || before ? { ...placed, after, before } : undefined;
}

/**
 * Where a branch's segments, at `directories`, merge the files of their
 * directories, below `startDepth` (see placeAppPageSegmentFiles).
 */
function branchSegmentFileRanges<TModule extends AppPageHeadModule>(
  segments: readonly AppPageHeadSegment<TModule>[],
  directories: readonly (readonly string[] | null | undefined)[],
  startDepth: number,
): (AppPageSegmentFiles | undefined)[] {
  return placeAppPageSegmentFiles(
    segments.map((segment, index) => {
      const directory = directories[index] ?? null;
      return segment.page ? { beforeDirectory: directory, directory } : { directory };
    }),
    startDepth,
  );
}

/**
 * Give a branch's segments, at `directories`, the files that merge around
 * them. A slot's files fill their URLs with `fileParams`, its segments' own,
 * which hold the slot's values (see AppPageSegmentFiles).
 */
function placeBranchSegmentFiles<TModule extends AppPageHeadModule>(
  segments: readonly AppPageHeadSegment<TModule>[],
  directories: readonly (readonly string[] | null | undefined)[],
  startDepth: number,
  files: readonly MetadataFileRoute[],
  fileParams?: (segment: AppPageHeadSegment<TModule>) => AppPageParams,
): void {
  if (files.length === 0) return;
  const placed = branchSegmentFileRanges(segments, directories, startDepth);
  segments.forEach((segment, index) => {
    const segmentFiles = filterSegmentFiles(placed[index], files);
    if (segmentFiles) {
      segment.files = fileParams ? { ...segmentFiles, params: fileParams(segment) } : segmentFiles;
    }
  });
}

/** Those of `files` that one of a segment's placed ranges merges. */
function filesInRanges(
  files: readonly MetadataFileRoute[],
  ranges: AppPageSegmentFiles,
): MetadataFileRoute[] {
  return files.filter((file) =>
    [ranges.before, ranges.after].some(
      (range) =>
        range !== undefined &&
        file.routeSegments !== undefined &&
        file.routeSegments.length > range.afterDepth &&
        routeSegmentsApply(range.routeSegments, file.routeSegments),
    ),
  );
}

function slotTreePositionAt(
  parallelRoute: AppPageHeadParallelRoute<AppPageHeadModule>,
  index: number,
): { slotTreePosition?: number } {
  const slotTreePosition = parallelRoute.slotTreePositions?.[index];
  return slotTreePosition === undefined ? {} : { slotTreePosition };
}

function createParallelRouteHeadBranch<TModule extends AppPageHeadModule>(
  parallelRoute: AppPageHeadParallelRoute<TModule>,
  fallbackParams: AppPageParams,
  fallbackRouteSegments: readonly string[],
  stepFiles: readonly MetadataFileRoute[],
): AppPageHeadBranch<TModule> {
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
  // The route's walk merged the directories above the slot's `@name` folder.
  // An unmatched slot is Next.js's `__DEFAULT__` node, without the slot's
  // layouts, so no file image merges at them.
  if (parallelRoute.slotSegments && parallelRoute.pageModule) {
    const layoutDirectories = parallelRoute.layoutDirectories ?? [];
    placeBranchSegmentFiles(
      segments,
      segments.map((segment, index) =>
        segment.page ? parallelRoute.pageDirectory : layoutDirectories[index],
      ),
      parallelRoute.slotSegments.length - 1,
      stepFiles,
      (segment) => segment.params,
    );
  }
  return {
    routeSegments,
    segments,
    ...(parallelRoute.slotSegments ? { slotSegments: parallelRoute.slotSegments } : {}),
  };
}

/**
 * Each segment's directory in the app tree, for a slot branch's files: its
 * layouts' and page's, or none for an unmatched slot's `__DEFAULT__` segment,
 * which carries no files of its own (see {@link createDefaultHeadBranch}).
 */
function slotBranchDirectories<TModule extends AppPageHeadModule>(
  branch: AppPageHeadBranch<TModule>,
  parallelRoute: AppPageHeadParallelRoute<TModule>,
): (readonly string[] | null | undefined)[] {
  if (branch.defaultPage) return [];
  const layoutDirectories = parallelRoute.layoutDirectories ?? [];
  return branch.segments.map((segment, index) =>
    segment.page ? parallelRoute.pageDirectory : layoutDirectories[index],
  );
}

/**
 * Where a slot branch's segments merge their directories' files under
 * `experimental.parallelRouteMetadata`. Next.js merges every directory down to
 * the slot's owner, a layout-less one included, on the slot's own branch, after
 * the last layout it shares with the route, `sharedDepth`, so a slot segment's
 * `parent` sees them. An unmatched slot's default carries none of the slot
 * directory's files, only its owner's directories' below the shared layouts.
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/metadata/resolve-metadata-parallel.ts (accumulateMetadataLayer)
 */
function parallelSlotFileRanges<TModule extends AppPageHeadModule>(
  branch: AppPageHeadBranch<TModule>,
  parallelRoute: AppPageHeadParallelRoute<TModule>,
  sharedDepth: number,
): (AppPageSegmentFiles | undefined)[] {
  const slotSegments = parallelRoute.slotSegments;
  if (!slotSegments) return [];
  if (branch.defaultPage) {
    const ownerDirectory = slotSegments.slice(0, -1);
    return branch.segments.length > 0 && ownerDirectory.length > sharedDepth
      ? [{ before: { afterDepth: sharedDepth, routeSegments: ownerDirectory } }]
      : [];
  }
  return branchSegmentFileRanges(
    branch.segments,
    slotBranchDirectories(branch, parallelRoute),
    sharedDepth,
  );
}

/**
 * An unmatched slot's branch under `experimental.parallelRouteMetadata`:
 * Next.js's `__DEFAULT__` segment, whose page is the slot's default.tsx,
 * stands in the slot directory's place, without its layout or files.
 * https://github.com/vercel/next.js/blob/v16.4.6/crates/next-core/src/app_structure.rs (synthetic_default_route_tree)
 */
function createDefaultHeadBranch<TModule extends AppPageHeadModule>(
  parallelRoute: AppPageHeadParallelRoute<TModule>,
  fallbackParams: AppPageParams,
  fallbackRouteSegments: readonly string[],
): AppPageHeadBranch<TModule> {
  const defaultPage = parallelRoute.defaultPageModule;
  return {
    defaultPage: true,
    routeSegments: parallelRoute.routeSegments ?? fallbackRouteSegments,
    segments: defaultPage
      ? [
          {
            module: defaultPage,
            moduleRoute: createAppMetadataModuleRoute(
              parallelRoute.moduleRoutePrefixSegments ?? [],
              "page",
            ),
            defaultPage: true,
            page: true,
            params: parallelRoute.ownerParams ?? parallelRoute.params ?? fallbackParams,
            slotTreePosition: 0,
          },
        ]
      : [],
    ...(parallelRoute.slotSegments ? { slotSegments: parallelRoute.slotSegments } : {}),
  };
}

/** A hidden branch without the layouts it shares with its slot, which resolve once. */
function createHiddenHeadBranch<TModule extends AppPageHeadModule>(
  hidden: AppPageHiddenParallelRoute<TModule>,
  slot: AppPageHeadBranch<TModule> | undefined,
  fallbackParams: AppPageParams,
  fallbackRouteSegments: readonly string[],
  stepFiles: readonly MetadataFileRoute[],
): AppPageHeadHiddenBranch<TModule> {
  // Its files are placed along the whole branch: the shared layouts' merged in
  // the slot, before the branch starts.
  const branch = createParallelRouteHeadBranch(
    hidden.route,
    fallbackParams,
    fallbackRouteSegments,
    stepFiles,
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
        value ? kind.merge(resolvedParent, value, resolvedStashed, segment) : resolvedParent,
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

/** The metadata file types Next.js's loader tree carries on a segment. */
const HEAD_FILE_TYPES: ReadonlySet<string> = new Set([
  "apple-icon",
  "favicon",
  "icon",
  "manifest",
  "opengraph-image",
  "twitter-image",
]);

/** Whether a module defines metadata or a viewport (getDefinedMetadata/getDefinedViewport). */
function definesAppPageHead(module: AppPageHeadModule): boolean {
  return (
    typeof module.generateMetadata === "function" ||
    Boolean(module.metadata) ||
    typeof module.generateViewport === "function" ||
    Boolean(module.viewport)
  );
}

/** A branch at a fork of the loader tree, as selectDefaultMetadataBranch weighs it. */
export type AppPageHeadBranchCandidate = {
  /** -1 for the route's own branch, or the slot's index. */
  branch: number;
  /**
   * Whether the branch ends in Next.js's built-in default, the `__DEFAULT__`
   * page an unmatched slot without its own default.tsx gets.
   * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/metadata/resolve-metadata-parallel.ts (isBuiltinFallback)
   * https://github.com/vercel/next.js/blob/v16.4.6/crates/next-core/src/app_structure.rs (default_route_tree)
   */
  builtinFallback: boolean;
  /** The depth of the deepest segment on the branch that defines head. */
  definitionDepth: number;
  key: string;
  /** The depth of the branch's leaf. */
  leafDepth: number;
};

/**
 * Pick the branch whose head a fork shows: one that doesn't end in the
 * built-in default over one that does, then `children` when it defines head
 * below the fork, or a named slot that does, then the deepest definition, the
 * deepest leaf and the first slot name.
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/metadata/resolve-metadata-parallel.ts (selectDefaultMetadataBranch)
 */
export function selectAppPageHeadBranchAtFork(
  candidates: readonly AppPageHeadBranchCandidate[],
  forkDepth: number,
): AppPageHeadBranchCandidate {
  let selected = candidates[0];
  for (const candidate of candidates.slice(1)) {
    // Next.js weighs this before anything else: a built-in default never
    // replaces a branch the app defines, whatever its depth or slot name.
    if (selected.builtinFallback !== candidate.builtinFallback) {
      if (!candidate.builtinFallback) selected = candidate;
      continue;
    }
    const selectedIsChildren = selected.key === "children";
    if (selectedIsChildren !== (candidate.key === "children")) {
      const children = selectedIsChildren ? selected : candidate;
      const named = selectedIsChildren ? candidate : selected;
      selected =
        children.definitionDepth > forkDepth || named.definitionDepth <= forkDepth
          ? children
          : named;
    } else if (candidate.definitionDepth !== selected.definitionDepth) {
      if (candidate.definitionDepth > selected.definitionDepth) selected = candidate;
    } else if (
      candidate.leafDepth > selected.leafDepth ||
      (candidate.leafDepth === selected.leafDepth && candidate.key < selected.key)
    ) {
      selected = candidate;
    }
  }
  return selected;
}

/**
 * How `experimental.parallelRouteMetadata` resolves a route with slots: each
 * branch accumulates its own metadata and viewport from the segments above it,
 * which resolve once for all of them, and the head shows one branch's.
 */
type AppPageParallelHeadPlan = {
  /** For each slot, how many of the route's layouts it shares. */
  forkLayoutCounts: number[];
  /** Whether each slot's owner directory has its own layout, the last of the ones it shares. */
  forkLayoutOwned: boolean[];
  /**
   * Each branch's directories, the route's then each slot's: where its files
   * apply. A `__DEFAULT__` segment has its owner's, as it carries none of its own.
   */
  branchDirectories: readonly (readonly string[])[];
  /** The metadata files on each branch: the route's, then each slot's. */
  branchMetadataRoutes: readonly (readonly MetadataFileRoute[])[];
  /** The metadata files on the shown branch. */
  metadataRoutes: readonly MetadataFileRoute[];
  /** -1 when the route's own branch is shown, or the shown slot's index. */
  selected: number;
};

/**
 * Plan the per-branch head of a route with slots. Depths count loader-tree
 * segments as Turbopack builds them: one per directory, a slot's `@name`
 * folder included, and a page's `__PAGE__` below its directory, which also
 * carries that directory's files. Null when a slot's place in the tree isn't
 * known.
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/metadata/resolve-metadata-parallel.ts (walkMetadataTree)
 * https://github.com/vercel/next.js/blob/v16.4.6/crates/next-core/src/app_structure.rs
 */
function planParallelAppPageHead<TModule extends AppPageHeadModule>(options: {
  layoutInputs: readonly AppPageHeadLayout<TModule>[];
  metadataRoutes: readonly MetadataFileRoute[];
  pageModule: TModule | null | undefined;
  parallelRoutes: readonly AppPageHeadParallelRoute<TModule>[];
  routeFileSegments: readonly string[];
  routeSegments: readonly string[];
  slots: readonly AppPageHeadBranch<TModule>[];
}): AppPageParallelHeadPlan | null {
  const headFiles = options.metadataRoutes.filter(
    (file) => file.routeSegments && HEAD_FILE_TYPES.has(file.type),
  );
  // The depths of a branch's directories that hold head files, a page's
  // directory's counted at its page too.
  const fileDepths = (directories: readonly string[], minDepth: number, pageDepth: number | null) =>
    headFiles.flatMap((file) => {
      const segments = file.routeSegments ?? [];
      if (segments.length < minDepth || !routeSegmentsApply(directories, segments)) return [];
      return pageDepth !== null && segments.length === directories.length
        ? [segments.length, pageDepth]
        : [segments.length];
    });
  const maxDepth = (depths: readonly number[]) => depths.reduce((max, d) => Math.max(max, d), -1);

  const { layoutInputs, routeSegments } = options;
  const routePageDepth = routeSegments.length + 1;
  const routeDefinitionDepths = [
    ...layoutInputs.flatMap((layout) =>
      definesAppPageHead(layout.module) ? [layout.treePosition] : [],
    ),
    ...(options.pageModule && definesAppPageHead(options.pageModule) ? [routePageDepth] : []),
    ...fileDepths(
      options.routeFileSegments,
      0,
      options.pageModule && options.routeFileSegments.length === routeSegments.length
        ? routePageDepth
        : null,
    ),
  ];

  const slots: {
    builtinFallback: boolean;
    definitionDepth: number;
    /** The directories whose files the branch carries: a `__DEFAULT__` segment's owner's. */
    directories: readonly string[];
    forkDepth: number;
    leafDepth: number;
    name: string;
  }[] = [];
  for (const [index, parallelRoute] of options.parallelRoutes.entries()) {
    const slotSegments = parallelRoute.slotSegments;
    const name = slotSegments?.at(-1);
    if (!slotSegments || !name?.startsWith("@")) return null;
    const rootDepth = slotSegments.length;
    const branch = options.slots[index];
    const segments = branch?.segments ?? [];
    if (branch?.defaultPage) {
      // Next.js's `__DEFAULT__` segment stands in the slot directory's place,
      // with its default.tsx as the page and none of the directory's files.
      // The files above the fork, merged before it, stay its owner's.
      slots.push({
        // No default.tsx: Next.js gives the slot its built-in default.
        builtinFallback: !parallelRoute.defaultPageModule,
        definitionDepth: segments.some((segment) => definesAppPageHead(segment.module))
          ? rootDepth
          : -1,
        directories: slotSegments.slice(0, -1),
        forkDepth: rootDepth - 1,
        leafDepth: rootDepth,
        name: name.slice(1),
      });
      continue;
    }
    const page = segments.at(-1)?.page ? segments.at(-1) : undefined;
    const moduleSegments = parallelRoute.moduleRouteSegments ?? parallelRoute.routeSegments ?? [];
    const pageDirectoryPosition = page?.slotTreePosition ?? moduleSegments.length;
    const pageDepth = page ? rootDepth + pageDirectoryPosition + 1 : null;
    const ownDepths = segments.flatMap((segment, segmentIndex) => {
      if (!definesAppPageHead(segment.module)) return [];
      if (segment.page) return [pageDepth ?? rootDepth];
      return [rootDepth + (segment.slotTreePosition ?? segmentIndex)];
    });
    // The page's folders as on disk when the manifest names them (route
    // groups and an `@children` folder included), else its route segments.
    const directories = page
      ? (parallelRoute.pageDirectory ?? [
          ...slotSegments,
          ...moduleSegments.slice(0, pageDirectoryPosition),
        ])
      : slotSegments;
    slots.push({
      builtinFallback: false,
      definitionDepth: maxDepth([...ownDepths, ...fileDepths(directories, rootDepth, pageDepth)]),
      directories,
      forkDepth: rootDepth - 1,
      leafDepth: pageDepth ?? rootDepth,
      name: name.slice(1),
    });
  }

  // Each fork, deepest first, picks between `children`, whatever the forks
  // below it picked, and the slots of its own directory, in loader-tree order.
  let children: AppPageHeadBranchCandidate = {
    branch: -1,
    builtinFallback: false,
    definitionDepth: maxDepth(routeDefinitionDepths),
    key: "children",
    leafDepth: routePageDepth,
  };
  const forkDepths = [...new Set(slots.map((slot) => slot.forkDepth))].sort((a, b) => b - a);
  for (const forkDepth of forkDepths) {
    const sharedDefinitionDepth = maxDepth(
      routeDefinitionDepths.filter((depth) => depth <= forkDepth),
    );
    const named = slots.flatMap((slot, branch) =>
      slot.forkDepth === forkDepth
        ? [
            {
              branch,
              builtinFallback: slot.builtinFallback,
              definitionDepth: Math.max(sharedDefinitionDepth, slot.definitionDepth),
              key: slot.name,
              leafDepth: slot.leafDepth,
            },
          ]
        : [],
    );
    children = {
      ...selectAppPageHeadBranchAtFork([children, ...named], forkDepth),
      key: "children",
    };
  }

  const selected = children.branch;
  const branchDirectories = [options.routeFileSegments, ...slots.map((slot) => slot.directories)];
  const branchMetadataRoutes = branchDirectories.map((directories) =>
    filterMetadataRoutesForSegments(options.metadataRoutes, directories),
  );
  return {
    branchDirectories,
    branchMetadataRoutes,
    forkLayoutCounts: slots.map(
      (slot) => layoutInputs.filter((layout) => layout.treePosition <= slot.forkDepth).length,
    ),
    forkLayoutOwned: slots.map((slot) =>
      layoutInputs.some((layout) => layout.treePosition === slot.forkDepth),
    ),
    metadataRoutes: branchMetadataRoutes[selected + 1],
    selected,
  };
}

/** One branch of a per-branch walk: its items' values and own errors, in loader-tree order. */
type AppPageHeadBranchWalk<TResolved, TValue> = {
  errors: Promise<null>[];
  resolved: Promise<TResolved>;
  results: Promise<TValue | null>[];
};

/**
 * Walk each branch on its own, as Next.js's parallel resolver does: every
 * generator starts now, the route's layouts once for every branch, and each
 * slot continues from the layouts it shares with the route. A page takes its
 * title template from above its own directory's layout. Returns the route's
 * branch, then each slot's; a slot's errors include those of the layouts it
 * shares.
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/metadata/resolve-metadata-parallel.ts (walkMetadataTree, prepareMetadataAccumulatorForChild)
 */
function walkAppPageHeadBranches<TModule extends AppPageHeadModule, TResolved, TValue>(
  kind: AppPageHeadKind<TResolved, TValue>,
  route: AppPageHeadBranch<TModule>,
  slots: readonly AppPageHeadBranch<TModule>[],
  forkLayoutCounts: readonly number[],
  forkLayoutOwned: readonly boolean[],
  withFileErrors: boolean,
): AppPageHeadBranchWalk<TResolved, TValue>[] {
  const { mergeFiles } = kind;
  const walkChain = (
    segments: readonly AppPageHeadSegment<TModule>[],
    parent: Promise<TResolved>,
    pageStash?: Promise<TResolved>,
  ) => {
    let resolved = parent;
    let beforePageLayout = pageStash;
    const after: Promise<TResolved>[] = [];
    // What each segment starts from, its directory's `before` files merged.
    const before: Promise<TResolved>[] = [];
    // Each segment's errors: its files' (see AppPageHeadSegment.fileError),
    // as Next.js's accumulateMetadataLayer awaits them first, then its own.
    const errors: Promise<null>[][] = [];
    const results: Promise<TValue | null>[] = [];
    for (const [index, segment] of segments.entries()) {
      const files = segment.files ?? {};
      if (mergeFiles && files.before) {
        const range = files.before;
        resolved = resolved.then((value) => mergeFiles(value, range, null, files.params));
        void resolved.catch(() => null);
      }
      before.push(resolved);
      if (!segment.page && segment.besidePage && segments[index + 1]?.page) {
        beforePageLayout = resolved;
      }
      const item = startAppPageHeadItem(
        kind,
        segment,
        resolved,
        false,
        segment.page ? beforePageLayout : undefined,
      );
      errors.push(
        withFileErrors && segment.fileError ? [segment.fileError, item.error] : [item.error],
      );
      results.push(item.result);
      resolved = item.resolved;
      if (mergeFiles && files.after) {
        const range = files.after;
        resolved = item.resolved.then((value) =>
          item.result.then((own) =>
            mergeFiles(value, range, own, files.afterParams ?? files.params),
          ),
        );
        void resolved.catch(() => null);
      }
      after.push(resolved);
    }
    return { after, before, errors, resolved, results };
  };

  const initial = Promise.resolve(kind.initial);
  const routeWalk = walkChain(route.segments, initial);
  return [
    { errors: routeWalk.errors.flat(), resolved: routeWalk.resolved, results: routeWalk.results },
    ...slots.map((slot, index) => {
      const shared = forkLayoutCounts[index] ?? 0;
      // Next.js's `__DEFAULT__` segment is a page in its owner's segment
      // (isPageTree), so, like a page beside its layout, the owner's layout
      // gives it no title template.
      const pageStash =
        slot.defaultPage && shared > 0 && forkLayoutOwned[index]
          ? routeWalk.before[shared - 1]
          : undefined;
      const slotWalk = walkChain(
        slot.segments,
        shared > 0 ? routeWalk.after[shared - 1] : initial,
        pageStash,
      );
      return {
        errors: [...routeWalk.errors.slice(0, shared), ...slotWalk.errors].flat(),
        resolved: slotWalk.resolved,
        results: slotWalk.results,
      };
    }),
  ];
}

/**
 * The head of a route with slots under `experimental.parallelRouteMetadata`:
 * the planned branch's metadata and viewport, with only that branch's files.
 * Like Next.js's MetadataOutlet in every page segment, each branch's errors,
 * the layouts it shares included, reach its own outlet, so a slot the layout
 * never renders never fails the route.
 *
 * Unlike the single walk, no generateMetadata() waits for every image file of
 * the route: each layer's files resolve as its branch reaches it
 * (accumulateMetadataLayer), and fail that branch alone.
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/metadata/metadata-parallel.tsx
 */
function prepareParallelAppPageHead<TModule extends AppPageHeadModule>(input: {
  hasDynamicMetadata: boolean;
  hasSearchParams: boolean;
  layoutInputs: readonly AppPageHeadLayout<TModule>[];
  layoutSourcePositions: readonly number[];
  options: ResolveAppPageHeadOptions<TModule>;
  pageSearchParams: AppPageSearchParams;
  plan: AppPageParallelHeadPlan;
  route: AppPageHeadBranch<TModule>;
  routeDirectories: readonly (readonly string[])[];
  routeSegments: readonly string[];
  segmentFiles: readonly MetadataFileRoute[];
  slots: readonly AppPageHeadBranch<TModule>[];
  viewportKind: AppPageHeadKind<ResolvedViewport, Viewport>;
  resolveMetadata: AppPageHeadKind<Metadata, Metadata>["resolve"];
}): PreparedAppPageHead {
  const { layoutInputs, options, plan, route, slots } = input;
  const { applyFileBasedMetadata } = options;
  const headDataCache: FileMetadataHeadDataCache = new Map();
  const routeFileParams = options.fileMetadataParams ?? options.params;
  // A slot's files see its owner's params and its own, as Next.js's tree
  // forks at the owner, before children's dynamic segments.
  const branchFileParams = (index: number): AppPageParams => {
    if (index === 0) return routeFileParams;
    const parallelRoute = options.parallelRoutes?.[index - 1];
    return { ...(parallelRoute?.ownerParams ?? routeFileParams), ...parallelRoute?.params };
  };
  // The depth of the last layout a slot shares with the route; the
  // directories below it, its owner's included, merge on the slot's branch.
  const forkSharedDepth = (index: number): number => {
    const shared = plan.forkLayoutCounts[index] ?? 0;
    return shared > 0 ? (layoutInputs[shared - 1]?.treePosition ?? -1) : -1;
  };
  // A branch's files apply along its own directories, not the route's.
  const branchFileSegments = (index: number): readonly string[] =>
    plan.branchDirectories[index] ??
    options.fileMetadataRouteSegments ??
    options.routeSegments ??
    [];
  const slotFileRanges = slots.map((slot, index) => {
    const parallelRoute = options.parallelRoutes?.[index];
    return parallelRoute ? parallelSlotFileRanges(slot, parallelRoute, forkSharedDepth(index)) : [];
  });
  if (applyFileBasedMetadata) {
    // Next.js resolves each layer's files, generateImageMetadata() included,
    // as it walks the branch (accumulateMetadataLayer), so a branch the head
    // doesn't show still fails its own outlet with them, at that layer. They
    // resolve through the head's cache, once for the branches that share them.
    const placeFileErrors = (
      branch: AppPageHeadBranch<TModule>,
      ranges: readonly (AppPageSegmentFiles | undefined)[],
      index: number,
    ) => {
      const files = plan.branchMetadataRoutes[index] ?? [];
      ranges.forEach((range, segmentIndex) => {
        const segment = branch.segments[segmentIndex];
        const routes = range && segment ? filesInRanges(files, range) : [];
        if (routes.length === 0) return;
        const error = applyFileBasedMetadata(
          null,
          options.routePath,
          branchFileParams(index),
          routes,
          {
            basePath: options.basePath ?? "",
            headDataCache,
            routeSegments: branchFileSegments(index),
          },
        ).then(() => null);
        void error.catch(() => null);
        segment.fileError = error;
      });
    };
    placeFileErrors(route, branchSegmentFileRanges(route.segments, input.routeDirectories, -1), 0);
    slots.forEach((slot, index) => placeFileErrors(slot, slotFileRanges[index], index + 1));
  }
  // The single walk placed a slot's files from its `@name` folder, after the
  // route merged everything above it. Here the slot's branch merges the
  // directories below the layouts it shares, down to its owner, itself.
  slots.forEach((slot, index) => {
    for (const segment of slot.segments) delete segment.files;
    slotFileRanges[index].forEach((ranges, segmentIndex) => {
      const segment = slot.segments[segmentIndex];
      const files = segment && filterSegmentFiles(ranges, input.segmentFiles);
      if (files) segment.files = { ...files, params: branchFileParams(index + 1) };
    });
  });

  // Each branch collects its own warnings, cloned at the fork; only the shown
  // branch's are logged, once its head resolves (resolve-metadata-parallel.ts).
  const metadataWarnings = createAppMetadataWarnings(options.routePath);
  const metadataWarningKeys: AppPageMetadataWarningKeys = new Map();
  const metadataKind: AppPageHeadKind<Metadata, Metadata> = {
    initial: {},
    merge: (resolved, metadata, stashed, segment) =>
      mergeAppPageHeadMetadata(options, resolved, metadata, stashed, (key, value) => {
        let keys = metadataWarningKeys.get(segment);
        if (!keys) metadataWarningKeys.set(segment, (keys = []));
        keys.push([key, value]);
      }),
    // A file that fails here leaves `parent` as it was; its branch fails with
    // the same cached rejection, at its layer (`fileError`).
    mergeFiles: (resolved, range, own, params) =>
      applyFileBasedMetadata
        ? applyFileBasedMetadata(
            resolved,
            options.routePath,
            params ?? routeFileParams,
            options.metadataRoutes,
            {
              basePath: options.basePath ?? "",
              headDataCache,
              segment: { ...range, metadata: own },
            },
          ).then(
            (merged) => merged ?? resolved,
            () => resolved,
          )
        : Promise.resolve(resolved),
    resolve: input.resolveMetadata,
  };
  const metadataWalk = walkAppPageHeadBranches(
    metadataKind,
    route,
    slots,
    plan.forkLayoutCounts,
    plan.forkLayoutOwned,
    true,
  );
  const viewportWalk = walkAppPageHeadBranches(
    input.viewportKind,
    route,
    slots,
    plan.forkLayoutCounts,
    plan.forkLayoutOwned,
    false,
  );
  const shownIndex = plan.selected + 1;
  const shown = metadataWalk[shownIndex];
  const sharedLayoutCount =
    plan.selected === -1 ? layoutInputs.length : (plan.forkLayoutCounts[plan.selected] ?? 0);
  const includesPage = plan.selected === -1 && Boolean(options.pageModule);

  const shownFileMetadata = {
    fileMetadataParams: branchFileParams(shownIndex),
    fileMetadataRouteSegments: branchFileSegments(shownIndex),
    metadataRoutes: plan.metadataRoutes,
  };
  const metadata = shown.resolved.then(async (accumulated) => {
    // Only the shown branch's values: a branch beside it may never settle.
    const [layoutResults, ownResults] = await Promise.all([
      Promise.all(metadataWalk[0].results.slice(0, sharedLayoutCount)),
      Promise.all(
        plan.selected === -1 ? metadataWalk[0].results.slice(layoutInputs.length) : shown.results,
      ),
    ]);
    const pageMetadata = includesPage ? (ownResults[0] ?? null) : null;
    const slotResults = plan.selected === -1 ? [] : ownResults;
    const hasMetadata = [...layoutResults, pageMetadata, ...slotResults].some(isPresent);
    const metadataSources = createMetadataSources(
      layoutResults,
      input.routeSegments,
      input.layoutSourcePositions.slice(0, sharedLayoutCount),
      pageMetadata,
      includesPage,
    );
    if (plan.selected !== -1) {
      const slot = slots[plan.selected];
      metadataSources.push(
        ...slotResults.map((entry, segmentIndex) => {
          const slotTreePosition = slot.segments[segmentIndex]?.slotTreePosition;
          return {
            metadata: entry,
            routeSegments: slot.routeSegments,
            ...(slot.slotSegments ? { slotSegments: slot.slotSegments } : {}),
            ...(slotTreePosition === undefined ? {} : { slotTreePosition }),
          };
        }),
      );
    }
    const finalized = await finalizeAppPageMetadata(
      hasMetadata ? toShownMetadata(accumulated) : null,
      metadataSources,
      { ...options, ...shownFileMetadata },
      headDataCache,
    );
    // Like Next.js, log the shown branch's own warnings, the shared layouts'
    // included, once its head resolves.
    const shownSegments = [
      ...route.segments.slice(0, sharedLayoutCount),
      ...(plan.selected === -1
        ? route.segments.slice(layoutInputs.length)
        : slots[plan.selected].segments),
    ];
    for (const segment of shownSegments) {
      for (const [key, value] of metadataWarningKeys.get(segment) ?? []) {
        metadataWarnings.collect(key, value);
      }
    }
    metadataWarnings.log();
    return finalized;
  });
  const viewport = viewportWalk[shownIndex].resolved;
  void metadata.catch(() => null);
  void viewport.catch(() => null);

  const metadataHeadError = shown.resolved.then(
    () => metadata.then(() => null),
    () => null,
  );
  const branchErrors = (index: number) => {
    const errors = Promise.all([
      allInOrder([
        ...metadataWalk[index].errors,
        ...(index === shownIndex ? [metadataHeadError] : []),
      ]),
      allInOrder(viewportWalk[index].errors),
    ]).then(() => null);
    void errors.catch(() => null);
    return errors;
  };

  return {
    hasDynamicMetadata: input.hasDynamicMetadata,
    hasSearchParams: input.hasSearchParams,
    hiddenErrors: Promise.resolve(null),
    metadata,
    pageSearchParams: input.pageSearchParams,
    routeErrors: branchErrors(0),
    shownFileMetadata,
    shownParallelRouteIndex: plan.selected,
    slotErrors: slots.map((_, index) => branchErrors(index + 1)),
    viewport,
  };
}

/**
 * Merge a segment's metadata into everything resolved before it. `stashed` is
 * everything resolved up to the last item that may set the title templates.
 * Merged after it as a page entry, `resolved` keeps its values but hands
 * `metadata` the templates of `stashed`, even for a value it cleared, such as
 * `openGraph: null`. Both are merges already, whose URLs stay resolved against
 * their own segments' metadataBase.
 */
function mergeAppPageHeadMetadata(
  options: Pick<ResolveAppPageHeadOptions, "pathname" | "trailingSlash">,
  resolved: Metadata,
  metadata: Metadata,
  stashed: Metadata,
  onMergeKey: MetadataMergeKeyCallback,
): Metadata {
  try {
    return mergeParentMetadataEntries(
      resolved === stashed
        ? [{ metadata: resolved, resolved: true }, { metadata }]
        : [
            { metadata: stashed, resolved: true },
            { isPage: true, metadata: resolved, resolved: true },
            { metadata },
          ],
      { pathname: options.pathname, trailingSlash: options.trailingSlash },
      onMergeKey,
    );
  } catch (error) {
    throw tagAppPageMetadataError(error);
  }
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
  return runWithFetchDedupe(async () => {
    const metadataPromises: Promise<Metadata | null>[] = [];
    let accumulatedEntriesPromise = Promise.resolve<MetadataMergeEntry[]>([]);
    const headDataCache: FileMetadataHeadDataCache = new Map();
    const branchFiles = startBranchImageFiles(options, headDataCache);
    // Merge a source's metadata files into the parent entries so far, which
    // become that one merge. A file that fails here leaves them as they were;
    // the head fails with the same cached rejection where it applies the file.
    // It waits for the branch's files, so none runs after an ancestor's
    // rejects.
    const mergeFiles = (
      entries: MetadataMergeEntry[],
      range: AppPageSegmentFileRange,
      own: Metadata | null,
      params: AppPageParams | undefined,
    ): Promise<MetadataMergeEntry[]> => {
      if (!applyFileBasedMetadata) return Promise.resolve(entries);
      const mergeSourceFiles = () => {
        const parent = entries.length > 0 ? mergeParentMetadataEntries(entries, urlOptions) : {};
        return applyFileBasedMetadata(
          parent,
          options.routePath,
          resolveSegmentFileParams(options, params),
          options.metadataRoutes,
          { basePath: options.basePath ?? "", headDataCache, segment: { ...range, metadata: own } },
        ).then(
          (merged): MetadataMergeEntry[] =>
            merged && merged !== parent ? [{ metadata: merged, resolved: true }] : entries,
          () => entries,
        );
      };
      return branchFiles ? branchFiles.then(mergeSourceFiles, () => entries) : mergeSourceFiles();
    };
    // What each source's `parent` merges: the entries so far, with the
    // metadata files Next.js merges between them (see placeAppPageSegmentFiles).
    let parentEntriesPromise = accumulatedEntriesPromise;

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
      return metadata || source.includeWhenEmpty
        ? [
            {
              metadata,
              routeSegments: source.routeSegments,
              ...(source.slotSegments ? { slotSegments: source.slotSegments } : {}),
              ...(source.slotTreePosition === undefined
                ? {}
                : { slotTreePosition: source.slotTreePosition }),
              ...(source.fallbackLeaf ? { fallbackLeaf: source.fallbackLeaf } : {}),
              ...(source.leafBranchSegments
                ? { leafBranchSegments: source.leafBranchSegments }
                : {}),
              ...(source.boundarySegments ? { boundarySegments: source.boundarySegments } : {}),
            },
          ]
        : [];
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
    | "hiddenParallelRoutes"
    | "layoutModules"
    | "pageModule"
    | "parallelRouteMetadata"
    | "parallelRoutes"
  >,
): boolean {
  return (
    options.layoutModules.some(hasGenerateMetadata) ||
    hasGenerateMetadata(options.pageModule) ||
    (options.parallelRoutes ?? []).some(parallelRouteHasDynamicMetadata) ||
    // Only the per-branch resolver resolves an unmatched slot's default.tsx.
    (options.parallelRouteMetadata === true &&
      (options.parallelRoutes ?? []).some((parallelRoute) =>
        hasGenerateMetadata(parallelRoute.defaultPageModule),
      )) ||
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
  const stepFiles =
    hasDynamicMetadata && applyFileBasedMetadata
      ? options.metadataRoutes.filter((file) => SEGMENT_IMAGE_FILE_TYPES.has(file.type))
      : [];
  const routeDirectories = route.segments.map((segment, index) =>
    routeSegments.slice(
      0,
      segment.page ? routeSegments.length : (layoutInputs[index]?.treePosition ?? 0),
    ),
  );
  placeBranchSegmentFiles(route.segments, routeDirectories, -1, stepFiles);
  const slots = parallelRoutes.map((parallelRoute) =>
    createParallelRouteHeadBranch(parallelRoute, options.params, routeSegments, stepFiles),
  );
  const hiddenBranches = (options.hiddenParallelRoutes ?? []).map((hidden) =>
    createHiddenHeadBranch(
      hidden,
      slots[hidden.parallelRouteIndex],
      options.params,
      routeSegments,
      stepFiles,
    ),
  );
  const outletIndex =
    options.outletParallelRouteIndex != null && options.outletParallelRouteIndex in slots
      ? options.outletParallelRouteIndex
      : -1;
  // A slot's default.tsx is no `page` module, so it gets no `searchParams`.
  const segmentSearchParams = (segment: AppPageHeadSegment<AppPageHeadModule>) =>
    segment.page && !segment.defaultPage ? pageSearchParams : undefined;
  const segmentSearchParamsObserver = (segment: AppPageHeadSegment<AppPageHeadModule>) =>
    segment.page && !segment.defaultPage ? options.searchParamsObserver : undefined;
  const viewportKind: AppPageHeadKind<ResolvedViewport, Viewport> = {
    initial: mergeViewport([]),
    merge: (resolved, viewport) => mergeViewport([resolved, viewport]),
    resolve: (segment, parent) =>
      resolveModuleViewport(
        segment.module,
        segment.params,
        segmentSearchParams(segment),
        parent,
        segmentSearchParamsObserver(segment),
      ),
  };

  // Next.js 16.4's opt-in `experimental.parallelRouteMetadata` resolves each
  // branch on its own. vinext applies it to a route's own slots: hidden and
  // outlet branches (intercepts) keep the single walk.
  const usesParallelPlan =
    // A build-time define, so a build without the flag drops the per-branch
    // head code below.
    Boolean(process.env.__NEXT_PARALLEL_ROUTE_METADATA) &&
    options.parallelRouteMetadata === true &&
    slots.length > 0 &&
    hiddenBranches.length === 0 &&
    outletIndex === -1;
  if (usesParallelPlan) {
    // An unmatched slot's branch is its default.tsx alone.
    const parallelSlots = slots.map((slot, index) =>
      parallelRoutes[index].pageModule
        ? slot
        : createDefaultHeadBranch(parallelRoutes[index], options.params, routeSegments),
    );
    const plan = planParallelAppPageHead({
      layoutInputs,
      metadataRoutes: options.metadataRoutes,
      pageModule: options.pageModule,
      parallelRoutes,
      routeFileSegments: options.fileMetadataRouteSegments ?? routeSegments,
      routeSegments,
      slots: parallelSlots,
    });
    if (plan) {
      return prepareParallelAppPageHead({
        hasDynamicMetadata,
        hasSearchParams,
        layoutInputs,
        layoutSourcePositions,
        options,
        pageSearchParams,
        plan,
        resolveMetadata: (segment, parent) =>
          resolveModuleMetadata(
            segment.moduleRoute,
            segment.module,
            segment.params,
            segmentSearchParams(segment),
            parent,
            segmentSearchParamsObserver(segment),
          ),
        route,
        routeDirectories,
        routeSegments,
        segmentFiles: stepFiles,
        slots: parallelSlots,
        viewportKind,
      });
    }
  }

  // Only a generateMetadata() reads `parent`; the shown head's file metadata
  // is applied once, at the end (finalizeAppPageMetadata), from the same
  // resolved files.
  const headDataCache: FileMetadataHeadDataCache = new Map();
  const branchFiles = startBranchImageFiles(options, headDataCache);
  // The first rejection of a segment's files in the walk (see `mergeFiles`).
  let segmentFileError: { error: unknown } | null = null;
  // Every item's metadata, hidden branches' included, merges once in
  // `merge`, so its warnings are collected as it does.
  const metadataWarnings = createAppMetadataWarnings(options.routePath);
  const metadataWalk = walkAppPageHead<TModule, Metadata, Metadata>(
    {
      initial: {},
      merge: (resolved, metadata, stashed) =>
        mergeAppPageHeadMetadata(options, resolved, metadata, stashed, metadataWarnings.collect),
      // A file that fails here leaves `parent` as it was; the head fails with
      // this rejection where it applies the files, at the end. No later
      // segment's files run after it, as Next.js's walk stops there. A range
      // can span several directories, so it waits for the branch's files too:
      // none of them runs after an ancestor's rejects.
      mergeFiles: (resolved, range, own, params) => {
        if (!applyFileBasedMetadata) return Promise.resolve(resolved);
        const mergeSegmentFiles = () =>
          segmentFileError
            ? resolved
            : applyFileBasedMetadata(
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
                (error: unknown) => {
                  segmentFileError ??= { error };
                  return resolved;
                },
              );
        return branchFiles
          ? branchFiles.then(mergeSegmentFiles, () => resolved)
          : Promise.resolve(mergeSegmentFiles());
      },
      resolve: (segment, parent) => {
        const resolveSegment = () =>
          resolveModuleMetadata(
            segment.moduleRoute,
            segment.module,
            segment.params,
            segmentSearchParams(segment),
            parent,
            segmentSearchParamsObserver(segment),
          );
        // When a branch file rejects, the head fails with its error (in the
        // final step below), and no segment's generateMetadata() runs.
        return branchFiles ? branchFiles.then(resolveSegment, () => null) : resolveSegment();
      },
    },
    route,
    slots,
    hiddenBranches,
    outletIndex,
  );
  const viewportWalk = walkAppPageHead<TModule, ResolvedViewport, Viewport>(
    viewportKind,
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
    // Each slot's sources are scoped to its own branch, because the route tree
    // input does not carry per-layout segment positions inside it. The slot's
    // own place in the tree comes with them.
    metadataSources.push(
      ...slotResults.flatMap((results, index) => {
        const { routeSegments: slotRouteSegments, slotSegments } = slots[index];
        return results.map((entry, segmentIndex) => {
          const slotTreePosition = slots[index].segments[segmentIndex]?.slotTreePosition;
          return {
            metadata: entry,
            routeSegments: slotRouteSegments,
            ...(slotSegments ? { slotSegments } : {}),
            ...(slotTreePosition === undefined ? {} : { slotTreePosition }),
          };
        });
      }),
    );
    const finalized = await finalizeAppPageMetadata(
      hasMetadata ? toShownMetadata(accumulated) : null,
      metadataSources,
      options,
      headDataCache,
      segmentFileError,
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
    slotErrors: null,
    viewport,
  };
}

import { resolveSocialImages, withTwitterCard, type Metadata } from "vinext/shims/metadata";
import { makeThenableParams } from "vinext/shims/thenable-params";
import {
  fillRoutePatternSegments,
  routePattern,
  routePatternParamNames,
} from "../routing/route-pattern.js";
import { addBasePathToPathname, hasBasePath } from "../utils/base-path.js";
import {
  routeSegmentsApply,
  routeSegmentsApplyThroughChildren,
  routeSegmentsApplyWithParallelSlots,
} from "./metadata-route-segments.js";
import {
  getMetadataImageRouteKind,
  getMetadataRouteKind,
  isValidMetadataImageId,
  type MetadataFileRoute,
  type MetadataRouteHeadData,
} from "./metadata-routes.js";

type AppPageParams = Record<string, string | string[]>;

type IconEntry = {
  url: string | URL;
  sizes?: string;
  type?: string;
  media?: string;
};

type AppleIconEntry = {
  url: string | URL;
  sizes?: string;
  type?: string;
};

type SocialImageEntry = {
  url: string | URL;
  width?: number;
  height?: number;
  alt?: string;
  type?: string;
};

type DynamicImageSize = {
  width?: number;
  height?: number;
};

type DynamicImageMetadataSource = {
  id?: string | number;
  alt?: string;
  contentType?: string;
  size?: DynamicImageSize;
};

type FileBasedMetadataSource = {
  routeSegments: readonly string[];
  metadata: Metadata | null;
  /**
   * A parallel slot's source: the slot directory's segments in the app tree,
   * its owner's and its `@name`. Its `routeSegments` are relative to the slot.
   */
  slotSegments?: readonly string[];
  /**
   * A slot source's directory depth below the slot root, route groups
   * included. Unset when unknown, as for an intercept's.
   */
  slotTreePosition?: number;
  /**
   * An HTTP-access convention appended at a leaf, placed at the boundary's
   * directory (`boundarySegments`), and the branch it closes: `children` or a
   * slot, at `leafBranchSegments`, or a slot's default, which has no files.
   */
  fallbackLeaf?: "children" | "default" | "slot";
  /** The page's directory for a `children` leaf, the slot's for a slot's. */
  leafBranchSegments?: readonly string[];
  /**
   * A slot branch's folders from the slot root to its page, as on disk, on a
   * slot source or a leaf closing a slot.
   */
  slotPageSegments?: readonly string[];
  /** A fallback leaf's boundary directory in the app tree, `@name` included. */
  boundarySegments?: readonly string[];
  /**
   * Set only on a hidden branch's sources, such as a slot intercept's beside
   * the source page that heads the route: the params its own folders' files
   * resolve with in the branch pass (`branchFiles`), as the head's are the
   * source's. Only that pass reads hidden sources.
   */
  hiddenBranchParams?: AppPageParams;
  /**
   * A shown slot source's params for its branch's files in the branch pass:
   * the slot's own over the head's, as the walk merges those files into
   * `parent` with, so both resolve each file once with the same URL. Next.js
   * fills a segment's static files with the params known at that segment.
   */
  slotFileParams?: AppPageParams;
};

type FileBasedMetadataOptions = {
  routeSegments?: readonly string[] | null;
  metadataSources?: readonly FileBasedMetadataSource[] | null;
  /**
   * The configured next.config `basePath`, prefixed to all file-based
   * metadata URLs emitted in the page <head> (icons, opengraph-image,
   * twitter-image, manifest, apple-icon, favicon).
   *
   * Mirrors Next.js, which bakes basePath into static metadata route URLs
   * during webpack build and threads it through the dynamic image loader's
   * `pathnamePrefix = normalizePathSep(path.join(basePath, segment))`.
   *
   * @see https://github.com/vercel/next.js/blob/canary/packages/next/src/build/webpack/loaders/next-metadata-image-loader.ts#L63
   * @see https://github.com/vercel/next.js/blob/canary/packages/next/src/build/webpack/loaders/metadata/discover.ts#L88
   */
  basePath?: string;
  /** Shares file head data between the steps of one head (see {@link FileMetadataHeadDataCache}). */
  headDataCache?: FileMetadataHeadDataCache;
  /**
   * Merge only the opengraph-image and twitter-image files of some directories
   * into `metadata`, the metadata resolved so far, as Next.js's
   * mergeStaticMetadata does for each loader-tree segment, so a later
   * segment's `parent` sees them.
   */
  segment?: AppPageSegmentFileRange & {
    /** The own metadata of the segment at `routeSegments`; its explicit images keep its files out. */
    metadata: Metadata | null;
  };
  /**
   * Only resolve the image files of the route's own branch, and of the active
   * slots `metadataSources` places, into `headDataCache`, in loader-tree
   * order, and return `metadata` unchanged. Rejects with the first file's
   * rejection in that order. The sources' metadata isn't read.
   */
  branchFiles?: boolean;
};

/**
 * The directories along a branch whose files merge at one step of the
 * metadata walk: `routeSegments` and the directories above it that are deeper
 * than `afterDepth` segments.
 */
export type AppPageSegmentFileRange = {
  afterDepth: number;
  routeSegments: readonly string[];
};

type IconMap = {
  icon?: string | URL | IconEntry | IconEntry[];
  shortcut?: string | URL | Array<string | URL>;
  apple?: string | URL | AppleIconEntry | AppleIconEntry[];
  other?: Array<{ rel: string; url: string | URL; sizes?: string; type?: string }>;
};

function routeApplies(routePath: string, routePrefix: string): boolean {
  if (!routePrefix) {
    return true;
  }
  return routePath === routePrefix || routePath.startsWith(`${routePrefix}/`);
}

function routeScore(routePrefix: string): number {
  return routePrefix.split("/").filter(Boolean).length;
}

function routeSpecificity(route: MetadataFileRoute): number {
  return route.routeSegments?.length ?? routeScore(route.routePrefix);
}

/**
 * The file kinds Next.js's resolveStaticMetadata resolves for every segment,
 * in the order its Promise.all starts them.
 */
const BRANCH_IMAGE_KINDS: readonly (MetadataRouteHeadData["kind"] | null)[] = [
  "icon",
  "apple",
  "openGraph",
  "twitter",
];

function routeKindOf(route: MetadataFileRoute): MetadataRouteHeadData["kind"] | null {
  return route.headData?.kind ?? getMetadataRouteKind(route);
}

/** Whether a metadata file's directory is on the rendered branch. */
function metadataRouteApplies(
  route: MetadataFileRoute,
  routePath: string,
  params: AppPageParams,
  routeSegments: readonly string[] | null | undefined,
): boolean {
  if (routeSegments && route.routeSegments) {
    // Raw app-tree segments are authoritative when present. Falling back to
    // visible URL prefixes here would reintroduce route-group collisions.
    return routeSegmentsApplyWithParallelSlots(routeSegments, route.routeSegments);
  }

  const routePrefix = route.routePrefix;
  if (routeApplies(routePath, routePrefix) || routeApplies(routePath, routePattern(routePrefix))) {
    return true;
  }
  const resolvedRoutePrefix = fillRoutePatternSegments(routePrefix, params);
  return resolvedRoutePrefix ? routeApplies(routePath, resolvedRoutePrefix) : false;
}

/** An active slot's place in the app tree, and its folders down to its page. */
type ActiveSlotBranch = {
  /** The slot directory's segments, its owner's and its `@name`. */
  slotSegments: readonly string[];
  /** The folders below it down to its page, as on disk. */
  folders: readonly string[];
  /** A hidden branch's params (see FileBasedMetadataSource). */
  hiddenBranchParams?: AppPageParams;
  /** A shown branch's params, from all its sources (see FileBasedMetadataSource). */
  slotFileParams?: AppPageParams;
};

/**
 * The slots the head renders a page in, from its sources: a slot source, or a
 * fallback leaf closing a slot, carries its page's folders below the slot as
 * `slotPageSegments`. Without them, a slot source's `routeSegments` stand in.
 * A hidden branch can share its slot with a shown one, such as an intercept
 * beside the slot's page, so each branch keeps its own folders.
 */
function getActiveSlotBranches(sources: readonly FileBasedMetadataSource[]): ActiveSlotBranch[] {
  const branches = new Map<string, ActiveSlotBranch>();
  for (const source of sources) {
    const slotSegments =
      source.fallbackLeaf === "slot"
        ? source.leafBranchSegments
        : source.fallbackLeaf
          ? undefined
          : source.slotSegments;
    if (!slotSegments) continue;
    const folders =
      source.slotPageSegments ??
      (source.fallbackLeaf === "slot"
        ? []
        : routeSegmentsApply(source.routeSegments, slotSegments)
          ? source.routeSegments.slice(slotSegments.length)
          : source.routeSegments);
    const { hiddenBranchParams } = source;
    // A shown slot's sources are one branch, its page's the deepest; a
    // hidden branch's are each kept, beside the shown one.
    const key = hiddenBranchParams
      ? `hidden\0${slotSegments.join("/")}\0${folders.join("/")}`
      : slotSegments.join("/");
    const known = branches.get(key);
    const slotFileParams =
      known?.slotFileParams && source.slotFileParams
        ? { ...known.slotFileParams, ...source.slotFileParams }
        : (source.slotFileParams ?? known?.slotFileParams);
    const deeper = !known || folders.length > known.folders.length;
    branches.set(key, {
      slotSegments,
      folders: deeper ? folders : known.folders,
      ...(hiddenBranchParams ? { hiddenBranchParams } : {}),
      ...(slotFileParams && !hiddenBranchParams ? { slotFileParams } : {}),
    });
  }
  return [...branches.values()];
}

/**
 * Whether a file's directory is on an active slot's branch: its slot folder
 * or one of the folders down to the slot's page. A sibling folder, such as
 * another route group at the slot root or a page-less `@children` folder,
 * isn't: next-app-loader only reads the folders that lead to the page it
 * renders.
 */
function isOnSlotBranch(routeSegments: readonly string[], branch: ActiveSlotBranch): boolean {
  return (
    routeSegmentsApply(routeSegments, branch.slotSegments) &&
    routeSegmentsApply(branch.folders, routeSegments.slice(branch.slotSegments.length))
  );
}

/** Whether a file's directory is on the route's own branch (see selectBranchImageRoutes). */
function isOnRouteBranch(
  route: MetadataFileRoute,
  routeSegments: readonly string[],
): route is MetadataFileRoute & { routeSegments: readonly string[] } {
  return (
    route.routeSegments !== undefined &&
    routeSegmentsApplyThroughChildren(
      routeSegments,
      route.routeSegments,
      route.childrenFolderHasPage,
    )
  );
}

/**
 * The params a branch file resolves with: a hidden branch's own, for a file
 * only on that branch, since the head's are the source's; otherwise the
 * head's. A folder a hidden branch shares with a shown one, such as its slot
 * folder, keeps the head's.
 */
function getBranchFileParams(
  route: MetadataFileRoute,
  params: AppPageParams,
  routeSegments: readonly string[] | null | undefined,
  slotBranches: readonly ActiveSlotBranch[],
): AppPageParams {
  const segments = route.routeSegments;
  if (!segments || (routeSegments && isOnRouteBranch(route, routeSegments))) return params;
  let hiddenParams: AppPageParams | undefined;
  for (const branch of slotBranches) {
    if (!isOnSlotBranch(segments, branch)) continue;
    if (!branch.hiddenBranchParams) return branch.slotFileParams ?? params;
    hiddenParams ??= branch.hiddenBranchParams;
  }
  return hiddenParams ?? params;
}

/**
 * Where a slot file's directory falls in walkAppPageHead's order, which visits
 * a hidden branch where it leaves the shown branch of its slot: 0 for a
 * folder on both (or on neither), 1 for one only on the hidden branch, 2 for
 * one only on the shown branch. A slot's directories sort by this, then by
 * depth, so a hidden branch's files run before the shown branch's own.
 */
function getBranchFileRank(
  route: MetadataFileRoute,
  slotBranches: readonly ActiveSlotBranch[],
): number {
  const segments = route.routeSegments;
  if (!segments) return 0;
  let onShown = false;
  let onHidden = false;
  for (const branch of slotBranches) {
    if (!isOnSlotBranch(segments, branch)) continue;
    if (branch.hiddenBranchParams) onHidden = true;
    else onShown = true;
  }
  return onShown === onHidden ? 0 : onHidden ? 1 : 2;
}

/**
 * The icon, apple-icon, opengraph-image and twitter-image files of the
 * directories on the head's loader tree, which Next.js's collectMetadata
 * resolves (resolveStaticMetadata) whether or not they reach the head: those
 * of the route's own branch, and, with `sources`, those of each active
 * parallel slot's branch. An unmatched slot renders its default as a
 * `__DEFAULT__` segment, which carries none of its directory's files, so they
 * stay out. An `@children` folder isn't a slot but the `children` branch, so
 * its files are in when it holds the page the branch renders.
 */
function selectBranchImageRoutes(
  metadataRoutes: readonly MetadataFileRoute[],
  routePath: string,
  params: AppPageParams,
  routeSegments: readonly string[] | null | undefined,
  sources: readonly FileBasedMetadataSource[] | null | undefined,
): MetadataFileRoute[] {
  const slotBranches = sources ? getActiveSlotBranches(sources) : null;
  return metadataRoutes.filter((route) => {
    if (!BRANCH_IMAGE_KINDS.includes(routeKindOf(route))) return false;
    if (!routeSegments || !route.routeSegments) {
      return metadataRouteApplies(route, routePath, params, routeSegments);
    }
    const segments = route.routeSegments;
    return (
      isOnRouteBranch(route, routeSegments) ||
      (slotBranches?.some((branch) => isOnSlotBranch(segments, branch)) ?? false)
    );
  });
}

/**
 * Resolve branch files one loader-tree item at a time, as Next.js's
 * resolveMetadataItems awaits each segment's static metadata before the next
 * one's, depth first, `children` before the named slots. So an earlier item's
 * rejection wins, and a later item's files never run after it. With `sources`,
 * the items are placed as the final step places them (groupImageRoutesByItem);
 * without, they are the directories, from the root down. Within an item, the
 * files start by kind, in BRANCH_IMAGE_KINDS order, as its Promise.all does.
 * An item is one directory, so its files share their params
 * (getBranchFileParams).
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
 */
async function resolveBranchImageRoutes(
  routes: readonly MetadataFileRoute[],
  params: AppPageParams,
  cache: FileMetadataHeadDataCache,
  sources: readonly FileBasedMetadataSource[] | null | undefined,
  routeSegments: readonly string[] | null | undefined,
): Promise<void> {
  const kindOrder = (route: MetadataFileRoute) => BRANCH_IMAGE_KINDS.indexOf(routeKindOf(route));
  // Within a kind, by name: createStaticMetadataFromRoute sorts each kind's
  // file paths with localeCompare, whatever order the scanner found them in.
  // The runtime manifest has no filePath, but in one directory each file's
  // servedUrl is the same prefix and its name, so it sorts the same way.
  const byKind = (item: readonly MetadataFileRoute[]) =>
    [...item].sort(
      (left, right) =>
        kindOrder(left) - kindOrder(right) || left.servedUrl.localeCompare(right.servedUrl),
    );
  const slotBranches = sources ? getActiveSlotBranches(sources) : [];
  let items: MetadataFileRoute[][];
  if (sources) {
    items = groupImageRoutesByItem(routes, sources, (route) =>
      getBranchFileRank(route, slotBranches),
    );
  } else {
    const directories = new Map<number, MetadataFileRoute[]>();
    for (const route of routes) {
      const depth = routeSpecificity(route);
      const directory = directories.get(depth);
      if (directory) directory.push(route);
      else directories.set(depth, [route]);
    }
    items = [...directories.keys()]
      .sort((left, right) => left - right)
      .map((depth) => directories.get(depth) ?? []);
  }
  for (const item of items) {
    const itemParams =
      item.length > 0 ? getBranchFileParams(item[0], params, routeSegments, slotBranches) : params;
    await resolveHeadDataList(byKind(item), itemParams, cache);
  }
}

function selectApplicableRoutes(
  metadataRoutes: readonly MetadataFileRoute[] | null | undefined,
  kind: MetadataRouteHeadData["kind"],
  routePath: string,
  params: AppPageParams,
  routeSegments: readonly string[] | null | undefined,
): MetadataFileRoute[] {
  if (!metadataRoutes || metadataRoutes.length === 0) {
    return [];
  }

  return metadataRoutes.filter(
    (route) =>
      routeKindOf(route) === kind && metadataRouteApplies(route, routePath, params, routeSegments),
  );
}

function keepDeepestRoutes(routes: readonly MetadataFileRoute[]): MetadataFileRoute[] {
  let selectedScore = -1;
  const selectedRoutes: MetadataFileRoute[] = [];

  for (const route of routes) {
    const currentScore = routeSpecificity(route);
    if (currentScore > selectedScore) {
      selectedScore = currentScore;
      selectedRoutes.length = 0;
    }
    if (currentScore === selectedScore) {
      selectedRoutes.push(route);
    }
  }

  return selectedRoutes;
}

function selectDeepestRoutes(
  metadataRoutes: readonly MetadataFileRoute[] | null | undefined,
  kind: MetadataRouteHeadData["kind"],
  routePath: string,
  params: AppPageParams,
  routeSegments: readonly string[] | null | undefined,
): MetadataFileRoute[] {
  return keepDeepestRoutes(
    selectApplicableRoutes(metadataRoutes, kind, routePath, params, routeSegments),
  );
}

/**
 * The favicon or manifest files of the app directory itself. Next.js collects
 * them only for the root layout and page (discover.ts's
 * createStaticMetadataFromRoute with isRootLayoutOrRootPage), so the ones in a
 * parallel slot or a route group folder never reach the head.
 */
function selectAppRootRoutes(
  metadataRoutes: readonly MetadataFileRoute[] | null | undefined,
  kind: "favicon" | "manifest",
  routePath: string,
  params: AppPageParams,
  routeSegments: readonly string[] | null | undefined,
): MetadataFileRoute[] {
  return selectApplicableRoutes(metadataRoutes, kind, routePath, params, routeSegments).filter(
    (route) => !route.routeSegments || route.routeSegments.length === 0,
  );
}

function isStringOrUrl(value: unknown): value is string | URL {
  return typeof value === "string" || (typeof value === "object" && value instanceof URL);
}

function normalizeIconDescriptor(value: unknown): IconEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }

  const urlValue = Reflect.get(value, "url");
  if (!isStringOrUrl(urlValue)) {
    return null;
  }

  const entry: IconEntry = { url: urlValue };

  const sizesValue = Reflect.get(value, "sizes");
  if (typeof sizesValue === "string") {
    entry.sizes = sizesValue;
  }

  const typeValue = Reflect.get(value, "type");
  if (typeof typeValue === "string") {
    entry.type = typeValue;
  }

  const mediaValue = Reflect.get(value, "media");
  if (typeof mediaValue === "string") {
    entry.media = mediaValue;
  }

  return entry;
}

function normalizeIconValue(value: unknown): IconEntry | null {
  if (isStringOrUrl(value)) {
    return { url: value };
  }

  return normalizeIconDescriptor(value);
}

function normalizeIconValueList(values: readonly unknown[]): IconEntry[] {
  const normalizedEntries: IconEntry[] = [];
  for (const value of values) {
    const normalizedValue = normalizeIconValue(value);
    if (normalizedValue) {
      normalizedEntries.push(normalizedValue);
    }
  }
  return normalizedEntries;
}

function normalizeIconEntries(icon: NonNullable<Metadata["icons"]>): IconEntry[] {
  const normalizedTopLevelValue = normalizeIconValue(icon);
  if (normalizedTopLevelValue) {
    return [normalizedTopLevelValue];
  }

  if (Array.isArray(icon)) {
    return normalizeIconValueList(icon);
  }

  if (!isIconMap(icon)) {
    return [];
  }

  const iconValue = icon.icon;
  if (!iconValue) {
    return [];
  }

  if (Array.isArray(iconValue)) {
    return normalizeIconValueList(iconValue);
  }

  const normalizedValue = normalizeIconValue(iconValue);
  return normalizedValue ? [normalizedValue] : [];
}

function isIconMap(value: Metadata["icons"]): value is IconMap {
  if (!value || typeof value !== "object" || value instanceof URL || Array.isArray(value)) {
    return false;
  }
  return normalizeIconValue(value) === null;
}

function cloneIconMap(value: Metadata["icons"]): IconMap {
  if (!value) {
    return {};
  }

  if (isIconMap(value)) {
    return { ...value };
  }

  const iconEntries = normalizeIconEntries(value);
  return iconEntries.length > 0 ? { icon: iconEntries } : {};
}

function buildIconEntry(headData: MetadataRouteHeadData): IconEntry | null {
  if (headData.kind !== "favicon" && headData.kind !== "icon") {
    return null;
  }

  const iconEntry: IconEntry = {
    url: headData.href,
  };
  if (headData.sizes) {
    iconEntry.sizes = headData.sizes;
  }
  if (headData.type) {
    iconEntry.type = headData.type;
  }
  return iconEntry;
}

function buildAppleEntry(headData: MetadataRouteHeadData): AppleIconEntry | null {
  if (headData.kind !== "apple") {
    return null;
  }

  const appleEntry: AppleIconEntry = {
    url: headData.href,
  };
  if (headData.sizes) {
    appleEntry.sizes = headData.sizes;
  }
  if (headData.type) {
    appleEntry.type = headData.type;
  }
  return appleEntry;
}

function normalizeAppleEntry(value: string | URL | AppleIconEntry): AppleIconEntry {
  if (isStringOrUrl(value)) {
    return { url: value };
  }
  return { ...value };
}

function buildSocialEntry(headData: MetadataRouteHeadData): SocialImageEntry | null {
  if (headData.kind !== "openGraph" && headData.kind !== "twitter") {
    return null;
  }

  const socialEntry: SocialImageEntry = {
    url: headData.href,
  };
  if (headData.width !== undefined) {
    socialEntry.width = headData.width;
  }
  if (headData.height !== undefined) {
    socialEntry.height = headData.height;
  }
  if (headData.alt) {
    socialEntry.alt = headData.alt;
  }
  if (headData.type) {
    socialEntry.type = headData.type;
  }
  return socialEntry;
}

function normalizeMetadataImageId(route: MetadataFileRoute, id: string | number): string | null {
  const normalizedId = String(id);
  if (!isValidMetadataImageId(normalizedId)) {
    console.warn(
      `[vinext] Skipping metadata route ${route.servedUrl} image id "${normalizedId}" because metadata image ids must match /^[a-zA-Z0-9-_.]+$/.`,
    );
    return null;
  }
  return normalizedId;
}

function withContentHash(href: string, contentHash?: string): string {
  if (!contentHash) {
    return href;
  }
  return `${href}?${contentHash}`;
}

function hasOwnProperty(source: object | null | undefined, key: string): boolean {
  return Boolean(source && Object.prototype.hasOwnProperty.call(source, key));
}

function hasOpenGraphImages(metadata: Metadata | null | undefined): boolean {
  return hasOwnProperty(metadata?.openGraph, "images");
}

function hasTwitterImages(metadata: Metadata | null | undefined): boolean {
  return hasOwnProperty(metadata?.twitter, "images");
}

function hasIcons(metadata: Metadata | null | undefined): boolean {
  return Boolean(metadata?.icons);
}

function getMetadataSourceForRoute(
  route: MetadataFileRoute,
  options: FileBasedMetadataOptions | undefined,
  fallbackMetadata: Metadata | null,
): Metadata | null {
  if (!options?.metadataSources) {
    return fallbackMetadata;
  }

  if (!route.routeSegments) {
    return null;
  }

  for (let index = options.metadataSources.length - 1; index >= 0; index--) {
    const source = options.metadataSources[index];
    if (routeSegmentsApplyWithParallelSlots(source.routeSegments, route.routeSegments)) {
      return source.metadata;
    }
  }

  return null;
}

/**
 * The index of the source a file image route merges with. Next.js merges a
 * directory's image files with its layout and its page (next-app-loader
 * attaches them to both), in loader-tree order: `children` before the named
 * slots. So the file merges with the last source at or above its segment, a
 * slot's sources placed at their slot's directory. -1 when none applies.
 * A convention appended at a leaf counts as part of the branch it closes: it
 * orders that branch's items, but their images merge before it.
 *
 * Next.js's errorMetadataItem, appended at every leaf, carries the static
 * files of the boundary's own directory (collectMetadata), so those files
 * merge again with each leaf: `atLeaf`, after anything else merged there.
 */
function getSocialImageMerge(
  route: MetadataFileRoute,
  sources: readonly FileBasedMetadataSource[],
  /** Only the file's own item: a boundary's files merge again at the leaf, but resolve here. */
  ownItem = false,
): { atLeaf: boolean; index: number } {
  const imageSegments = route.routeSegments;
  if (!imageSegments) return { atLeaf: false, index: -1 };
  for (let index = sources.length - 1; index >= 0; index--) {
    const source = sources[index];
    if (source.fallbackLeaf) {
      const boundarySegments = source.boundarySegments ?? source.routeSegments;
      if (
        !ownItem &&
        boundarySegments.length === imageSegments.length &&
        routeSegmentsApply(imageSegments, boundarySegments)
      ) {
        return { atLeaf: true, index };
      }
      // Any other image merges at its own item, before the leaf. The head has
      // no page items, so the leaf stands in for its branch's: the images of
      // the children page's directory, or a slot's. A default has none.
      const branchSegments = source.leafBranchSegments;
      const inBranch =
        branchSegments !== undefined &&
        routeSegmentsApply(imageSegments, branchSegments) &&
        (source.fallbackLeaf === "slot" || imageSegments.length === branchSegments.length);
      if (inBranch) return { atLeaf: false, index };
      continue;
    }
    if (routeSegmentsApply(imageSegments, source.slotSegments ?? source.routeSegments)) {
      return { atLeaf: false, index };
    }
  }
  return { atLeaf: false, index: -1 };
}

/**
 * Whether a file sits in a parallel slot that renders here only through its
 * default, or not at all: no matched source's slot directory reaches its
 * innermost `@name` folder. Next.js's `__DEFAULT__` loader-tree node carries
 * none of the slot directory's files, so it never resolves them. A slot on
 * the head's own branch (`routeSegments`, an intercepting page's) is active.
 */
function isInactiveSlotRoute(
  route: MetadataFileRoute,
  sources: readonly FileBasedMetadataSource[],
  routeSegments: readonly string[] | null,
): boolean {
  const segments = route.routeSegments;
  if (!segments) return false;
  let slotIndex = -1;
  for (let index = segments.length - 1; index >= 0; index--) {
    // `@children` is the layout's `children` branch, not a named slot.
    if (segments[index].startsWith("@") && segments[index] !== "@children") {
      slotIndex = index;
      break;
    }
  }
  if (slotIndex === -1) return false;
  if (routeSegments && routeSegmentsApply(routeSegments, segments.slice(0, slotIndex + 1))) {
    return false;
  }
  return !sources.some((source) => {
    // An HTTP-access fallback leaf closing a slot stands in for its page, so
    // its branch is the slot's directory.
    const activeSlotSegments =
      source.fallbackLeaf === "slot"
        ? source.leafBranchSegments
        : source.fallbackLeaf
          ? undefined
          : source.slotSegments;
    return (
      activeSlotSegments !== undefined &&
      activeSlotSegments.length > slotIndex &&
      routeSegmentsApply(segments, activeSlotSegments)
    );
  });
}

/** Where a file image route merges in loader-tree order (getSocialImageMerge). */
function getSocialImageMergeOrder(
  route: MetadataFileRoute,
  sources: readonly FileBasedMetadataSource[],
): number {
  const merge = getSocialImageMerge(route, sources);
  return merge.index * 2 + (merge.atLeaf ? 1 : 0);
}

/**
 * The file image routes grouped by the loader-tree item that resolves them,
 * in loader-tree order. A directory's files are one item, placed at the
 * source they merge with (getSocialImageMerge), then by depth: a directory
 * without a layout of its own is still an item of Next.js's tree, after its
 * ancestor's. A boundary directory's files resolve at their own item;
 * collectMetadata reuses them for the leaf's errorMetadataItem.
 */
function groupImageRoutesByItem(
  routes: readonly MetadataFileRoute[],
  sources: readonly FileBasedMetadataSource[] | null | undefined,
  /** Orders a slot's directories before their depth (see getBranchFileRank). */
  rank?: (route: MetadataFileRoute) => number,
): MetadataFileRoute[][] {
  const items = new Map<
    string,
    { depth: number; order: number; rank: number; routes: MetadataFileRoute[] }
  >();
  for (const route of routes) {
    const order = sources ? getSocialImageMerge(route, sources, true).index : 0;
    const key = `${order}\0${route.routeSegments?.join("/") ?? route.routePrefix}`;
    const item = items.get(key);
    if (item) {
      item.routes.push(route);
    } else {
      items.set(key, {
        depth: routeSpecificity(route),
        order,
        rank: rank?.(route) ?? 0,
        routes: [route],
      });
    }
  }
  return [...items.values()]
    .sort(
      (left, right) =>
        left.order - right.order || left.rank - right.rank || left.depth - right.depth,
    )
    .map((item) => item.routes);
}

/**
 * The file image routes Next.js keeps: those of the last loader-tree item
 * they merge with, then the deepest within it. Next.js walks the tree
 * depth-first, the whole `children` branch before the named slots, and its
 * mergeStaticMetadata assigns target.openGraph / target.twitter, and
 * leafSegmentStaticIcons.icon / .apple, with each item's own image list. So a
 * later item's files, like a parallel slot's, replace an earlier one's
 * whatever their depth, while one directory's files combine. This runs before
 * the explicit-images and explicit-icons filters: a later item with its own
 * `images` keeps them over an earlier item's files, and any resolved `icons`
 * keeps out every icon file.
 */
function selectLastMergedImageRoutes(
  routes: MetadataFileRoute[],
  options: FileBasedMetadataOptions | undefined,
): MetadataFileRoute[] {
  const sources = options?.metadataSources;
  if (!sources || routes.length < 2) return keepDeepestRoutes(routes);
  const mergeOrders = routes.map((route) => getSocialImageMergeOrder(route, sources));
  const lastOrder = Math.max(...mergeOrders);
  return keepDeepestRoutes(routes.filter((_, index) => mergeOrders[index] === lastOrder));
}

/**
 * The metadataBase a file image route resolves with. mergeStaticMetadata
 * takes the metadataBase resolved so far, so the file takes the last
 * metadataBase set up to the source it merges with. When that is a
 * convention appended at the leaf of the image's branch, the image merges
 * just before it: the sources before the leaf apply, its own metadata doesn't.
 * A boundary's own file merges with the leaf, so the leaf's applies too.
 * Without sources, it is the merged metadata's.
 */
function getSocialImageMetadataBase(
  route: MetadataFileRoute,
  options: FileBasedMetadataOptions | undefined,
  fallbackMetadata: Metadata | null,
): Metadata["metadataBase"] {
  const sources = options?.metadataSources;
  if (!sources || !route.routeSegments) {
    return fallbackMetadata?.metadataBase;
  }

  const { atLeaf, index: mergeIndex } = getSocialImageMerge(route, sources);
  const lastIndex = !atLeaf && sources[mergeIndex]?.fallbackLeaf ? mergeIndex - 1 : mergeIndex;
  for (let index = lastIndex; index >= 0; index--) {
    const metadataBase = sources[index].metadata?.metadataBase;
    if (metadataBase !== undefined) return metadataBase;
  }

  return undefined;
}

/**
 * Where a file image route sits among the sources in loader-tree order: the
 * last source of the loader-tree item it merges with (`own`, -1 when its
 * directory has no layout or page of its own), and the first source merged
 * after it (`next`).
 */
function getSocialImageItem(
  route: MetadataFileRoute,
  imageSegments: readonly string[],
  sources: readonly FileBasedMetadataSource[],
): { own: number; next: number } {
  const { atLeaf, index: mergeIndex } = getSocialImageMerge(route, sources);
  const mergeSource = sources[mergeIndex];
  if (!mergeSource) return { own: -1, next: 0 };
  // A boundary's own files merge with its leaf. Any other image merges at
  // its own item, before the leaf that stands in for its branch's. In a
  // slot's branch, that item is among the slot's layouts just before it.
  if (mergeSource.fallbackLeaf) {
    if (atLeaf) return { own: mergeIndex, next: mergeIndex + 1 };
    const previous = sources[mergeIndex - 1];
    const inSlotLayouts =
      mergeSource.fallbackLeaf === "slot" &&
      previous?.slotSegments !== undefined &&
      !previous.fallbackLeaf &&
      routeSegmentsApply(imageSegments, previous.slotSegments);
    return inSlotLayouts
      ? getSocialImageItemAt(mergeIndex - 1, imageSegments, sources)
      : { own: -1, next: mergeIndex };
  }
  return getSocialImageItemAt(mergeIndex, imageSegments, sources);
}

/** getSocialImageItem for a file that merges at or after `mergeIndex`'s source. */
function getSocialImageItemAt(
  mergeIndex: number,
  imageSegments: readonly string[],
  sources: readonly FileBasedMetadataSource[],
): { own: number; next: number } {
  const mergeSource = sources[mergeIndex];
  const slotSegments = mergeSource.slotSegments;
  if (slotSegments) {
    // A slot's sources all sit at its directory: place them by their depth
    // below it. The source sharing the file's directory is its item; those
    // deeper merge after it. Without the depths, the matched source stands
    // in for the item.
    const depth = imageSegments.length - slotSegments.length;
    let own = -1;
    let next = mergeIndex + 1;
    for (let index = mergeIndex; index >= 0; index--) {
      const source = sources[index];
      const sameSlot =
        source.slotSegments?.length === slotSegments.length &&
        !source.fallbackLeaf &&
        routeSegmentsApply(source.slotSegments, slotSegments);
      if (!sameSlot) break;
      if (source.slotTreePosition === undefined) return { own: mergeIndex, next: mergeIndex + 1 };
      if (source.slotTreePosition > depth) next = index;
      else if (source.slotTreePosition === depth && own < 0) own = index;
    }
    return { own, next };
  }
  // A directory without a layout or page is still a loader-tree item of its
  // own, `[null, staticFiles]`, after the ancestor's.
  const own = mergeSource.routeSegments.length < imageSegments.length ? -1 : mergeIndex;
  return { own, next: mergeIndex + 1 };
}

/**
 * Whether a file image route's images give way to explicit ones. Next.js's
 * mergeStaticMetadata adds an item's files unless that item's own metadata
 * sets the kind's `images`, and mergeMetadata replaces the whole `openGraph`
 * or `twitter` object with any later item's own value, `images` or not. So
 * the file gives way when the source of its own item sets the kind's
 * `images`, or any source after it sets the kind at all.
 */
function socialRouteHasExplicitImagesAtSource(
  route: MetadataFileRoute,
  kind: "openGraph" | "twitter",
  options: FileBasedMetadataOptions | undefined,
  fallbackMetadata: Metadata | null,
): boolean {
  const hasImages = kind === "openGraph" ? hasOpenGraphImages : hasTwitterImages;
  const sources = options?.metadataSources;
  if (!sources) return hasImages(fallbackMetadata);
  if (!route.routeSegments) return false;
  const { own, next } = getSocialImageItem(route, route.routeSegments, sources);
  if (own >= 0 && hasImages(sources[own].metadata)) return true;
  for (let index = next; index < sources.length; index++) {
    if (hasOwnProperty(sources[index].metadata, kind)) return true;
  }
  return false;
}

function iconRouteHasExplicitIconsAtSource(
  route: MetadataFileRoute,
  options: FileBasedMetadataOptions | undefined,
  fallbackMetadata: Metadata | null,
): boolean {
  // Next suppresses file icon routes when any resolved icons metadata exists.
  // Social image routes stay segment-scoped instead of using this merged fallback.
  return hasIcons(fallbackMetadata) || hasIcons(getMetadataSourceForRoute(route, options, null));
}

function readStringProperty(source: object, key: string): string | undefined {
  const value = Reflect.get(source, key);
  return typeof value === "string" ? value : undefined;
}

function readNumberProperty(source: object, key: string): number | undefined {
  const value = Reflect.get(source, key);
  return typeof value === "number" ? value : undefined;
}

function readStringOrNumberProperty(source: object, key: string): string | number | undefined {
  const value = Reflect.get(source, key);
  if (typeof value === "string" || typeof value === "number") {
    return value;
  }
  return undefined;
}

function readSizeProperty(source: object): DynamicImageSize | undefined {
  const sizeValue = Reflect.get(source, "size");
  if (typeof sizeValue !== "object" || sizeValue === null) {
    return undefined;
  }

  const width = readNumberProperty(sizeValue, "width");
  const height = readNumberProperty(sizeValue, "height");
  if (width === undefined && height === undefined) {
    return undefined;
  }

  return { width, height };
}

function readDynamicImageMetadataSource(source: object): DynamicImageMetadataSource {
  return {
    id: readStringOrNumberProperty(source, "id"),
    alt: readStringProperty(source, "alt"),
    contentType: readStringProperty(source, "contentType"),
    size: readSizeProperty(source),
  };
}

async function resolveDynamicImageMetadataSources(
  route: MetadataFileRoute,
  params: AppPageParams,
): Promise<DynamicImageMetadataSource[]> {
  if (!route.module || typeof route.module !== "object") {
    return [];
  }

  const generateImageMetadata = Reflect.get(route.module, "generateImageMetadata");
  if (typeof generateImageMetadata !== "function") {
    return [readDynamicImageMetadataSource(route.module)];
  }

  const result = await generateImageMetadata({ params: makeThenableParams(params) });
  if (!Array.isArray(result)) {
    return [];
  }

  const sources: DynamicImageMetadataSource[] = [];
  for (const entry of result) {
    if (typeof entry === "object" && entry !== null) {
      const source = readDynamicImageMetadataSource(entry);
      if (source.id === undefined) {
        console.warn(
          `[vinext] Skipping metadata route ${route.servedUrl} image metadata entry because generateImageMetadata entries must include an id.`,
        );
        continue;
      }
      sources.push(source);
    }
  }
  return sources;
}

/**
 * One head's resolved file head data, so each dynamic file's
 * generateImageMetadata() runs once for it, whichever steps read it.
 */
export type FileMetadataHeadDataCache = Map<MetadataFileRoute, Promise<MetadataRouteHeadData[]>>;

/**
 * A file's head data, with the params of its own segments only, the ones its
 * served URL is filled with: Next.js passes each loader-tree segment's static
 * metadata the params known down to that segment (`currentParams` in
 * collectMetadata), never a deeper one's.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
 */
function resolveRouteHeadData(
  route: MetadataFileRoute,
  params: AppPageParams,
  cache: FileMetadataHeadDataCache | undefined,
): Promise<MetadataRouteHeadData[]> {
  const cached = cache?.get(route);
  if (cached) return cached;
  // Null-prototype, so a param named `__proto__` is kept as a param.
  const segmentParams: AppPageParams = Object.create(null);
  for (const name of routePatternParamNames(route.servedUrl)) {
    if (params[name] !== undefined) segmentParams[name] = params[name];
  }
  const headData = resolveRouteHeadDataForParams(route, segmentParams);
  cache?.set(route, headData);
  return headData;
}

async function resolveRouteHeadDataForParams(
  route: MetadataFileRoute,
  params: AppPageParams,
): Promise<MetadataRouteHeadData[]> {
  if (!route.isDynamic || !route.module || typeof route.module !== "object") {
    return route.headData ? [route.headData] : [];
  }

  const routeKind = getMetadataImageRouteKind(route);
  if (!routeKind) {
    return route.headData ? [route.headData] : [];
  }

  // servedUrl must stay query-free here; content hashes are appended after dynamic segment filling.
  const resolvedUrl = fillRoutePatternSegments(route.servedUrl, params);
  if (!resolvedUrl) {
    console.warn(
      `[vinext] Skipping metadata route ${route.servedUrl} because params did not fill all dynamic segments.`,
    );
    return [];
  }
  const metadataSources = await resolveDynamicImageMetadataSources(route, params);
  const resolvedHeadData: MetadataRouteHeadData[] = [];

  for (const metadataSource of metadataSources) {
    let hrefBase = resolvedUrl;
    if (metadataSource.id !== undefined) {
      const normalizedId = normalizeMetadataImageId(route, metadataSource.id);
      if (!normalizedId) {
        continue;
      }
      hrefBase = `${resolvedUrl}/${normalizedId}`;
    }
    const href = withContentHash(hrefBase, route.contentHash);
    const contentType = metadataSource.contentType ?? route.contentType;
    const size = metadataSource.size;

    if (routeKind === "icon" || routeKind === "apple") {
      let sizes: string | undefined;
      if (size?.width !== undefined && size.height !== undefined) {
        sizes = `${size.width}x${size.height}`;
      }

      resolvedHeadData.push({
        kind: routeKind,
        href,
        sizes,
        type: contentType,
      });
      continue;
    }

    resolvedHeadData.push({
      kind: routeKind,
      href,
      alt: metadataSource.alt,
      height: size?.height,
      type: contentType,
      width: size?.width,
    });
  }

  return resolvedHeadData;
}

async function resolveHeadDataList(
  routes: MetadataFileRoute[],
  params: AppPageParams,
  cache: FileMetadataHeadDataCache | undefined,
): Promise<MetadataRouteHeadData[]> {
  const headDataList = await Promise.all(
    routes.map((route) => resolveRouteHeadData(route, params, cache)),
  );
  return headDataList.flat();
}

/**
 * Prepend the configured basePath to a file-based metadata href.
 *
 * Hrefs at this point are framework-built strings of the form
 *   "/<route>/<file>[?<contentHash>]"
 * The basePath must go before the path portion only; the query (cache-busting
 * content hash) must be preserved verbatim. External URLs (http://, https://,
 * //, data:, blob:) are left untouched — those are user-controlled and the
 * framework has no business prefixing them.
 *
 * Idempotent: when the path already starts with `basePath` (or equals it),
 * the path is returned unchanged so consumers may safely apply the prefix
 * at any layer without risking `/base/base/icon.png`.
 */
function prefixMetadataHrefWithBasePath(href: string, basePath: string): string {
  if (!basePath) return href;
  // External / scheme-relative / data URLs: not a framework-owned route.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) {
    return href;
  }
  // Must start with "/" to be a framework-owned pathname. Defensive guard —
  // resolveRouteHeadData / metadata-route-build-data always emit absolute paths.
  if (!href.startsWith("/")) return href;

  // Split off the optional query so addBasePathToPathname only sees the path.
  const queryIndex = href.indexOf("?");
  const pathname = queryIndex === -1 ? href : href.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : href.slice(queryIndex);

  if (hasBasePath(pathname, basePath)) return href;
  return `${addBasePathToPathname(pathname, basePath)}${search}`;
}

function applyBasePathToHeadDataList(
  headDataList: MetadataRouteHeadData[],
  basePath: string,
): MetadataRouteHeadData[] {
  if (!basePath) return headDataList;
  return headDataList.map((entry) => ({
    ...entry,
    href: prefixMetadataHrefWithBasePath(entry.href, basePath),
  }));
}

/** A file image's head data, with the metadataBase of the route it comes from. */
type SocialHeadData = {
  headData: MetadataRouteHeadData;
  metadataBase: Metadata["metadataBase"];
};

async function resolveSocialHeadDataList(
  routes: MetadataFileRoute[],
  params: AppPageParams,
  options: FileBasedMetadataOptions | undefined,
  metadata: Metadata | null,
): Promise<SocialHeadData[]> {
  const lists = await Promise.all(
    routes.map(async (route) => {
      const metadataBase = getSocialImageMetadataBase(route, options, metadata);
      const headDataList = await resolveRouteHeadData(route, params, options?.headDataCache);
      return headDataList.map((headData) => ({ headData, metadataBase }));
    }),
  );
  return lists.flat();
}

function applyBasePathToSocialHeadDataList(
  list: SocialHeadData[],
  basePath: string,
): SocialHeadData[] {
  if (!basePath) return list;
  return list.map((entry) => ({
    ...entry,
    headData: {
      ...entry.headData,
      href: prefixMetadataHrefWithBasePath(entry.headData.href, basePath),
    },
  }));
}

/** Each file image, resolved against its own route's metadataBase (Next.js's resolveImages). */
function buildSocialImages(list: readonly SocialHeadData[]): SocialImageEntry[] {
  const images: SocialImageEntry[] = [];
  for (const { headData, metadataBase } of list) {
    const socialEntry = buildSocialEntry(headData);
    if (socialEntry) {
      images.push(...(resolveSocialImages(socialEntry, metadataBase, true) ?? []));
    }
  }
  return images;
}

/**
 * Next.js's mergeStaticMetadata for the opengraph-image and twitter-image
 * files of the directories in `segment`: each directory's files replace the
 * images resolved so far, so the deepest one in the range wins, unless the
 * segment's own metadata sets that kind's `images`. They resolve against the
 * metadataBase resolved so far, which already holds the segment's own.
 * A parallel slot's files apply only to a range of its own branch, whose
 * directories hold its `@name` folder.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
 */
async function mergeSegmentSocialImages(
  metadata: Metadata,
  params: AppPageParams,
  metadataRoutes: readonly MetadataFileRoute[],
  segment: NonNullable<FileBasedMetadataOptions["segment"]>,
  options: FileBasedMetadataOptions,
): Promise<Metadata> {
  const routes = metadataRoutes.filter(
    (route) =>
      route.routeSegments &&
      route.routeSegments.length > segment.afterDepth &&
      routeSegmentsApply(segment.routeSegments, route.routeSegments),
  );
  const kinds = [
    ["openGraph", hasOpenGraphImages(segment.metadata)],
    ["twitter", hasTwitterImages(segment.metadata)],
  ] as const;
  const merged = await Promise.all(
    kinds.map(async ([kind, explicit]) => {
      if (explicit) return null;
      const selected = selectDeepestRoutes(routes, kind, "", params, segment.routeSegments);
      if (selected.length === 0) return null;
      // Without sources, each file resolves against the metadataBase so far.
      const headData = await resolveSocialHeadDataList(
        selected,
        params,
        { headDataCache: options.headDataCache },
        metadata,
      );
      const images = buildSocialImages(
        applyBasePathToSocialHeadDataList(headData, options.basePath ?? ""),
      );
      // Like Next.js's collectStaticImagesFiles, a directory's files that
      // generate no images still replace the images so far, with none.
      return images;
    }),
  );
  const [openGraphImages, twitterImages] = merged;
  if (!openGraphImages && !twitterImages) return metadata;

  const nextMetadata: Metadata = { ...metadata };
  if (openGraphImages) {
    nextMetadata.openGraph = { ...nextMetadata.openGraph, images: openGraphImages };
  }
  if (twitterImages) {
    nextMetadata.twitter = withTwitterCard({ ...nextMetadata.twitter, images: twitterImages });
  }
  return nextMetadata;
}

export async function applyFileBasedMetadata(
  metadata: Metadata | null,
  routePath: string,
  params: AppPageParams,
  metadataRoutes: readonly MetadataFileRoute[] | null | undefined,
  options?: FileBasedMetadataOptions,
): Promise<Metadata | null> {
  if (!metadataRoutes || metadataRoutes.length === 0) {
    return metadata;
  }

  if (options?.segment) {
    return mergeSegmentSocialImages(
      metadata ?? {},
      params,
      metadataRoutes,
      options.segment,
      options,
    );
  }

  const routeSegments = options?.routeSegments ?? null;
  if (options?.branchFiles) {
    const sources = options.metadataSources;
    await resolveBranchImageRoutes(
      selectBranchImageRoutes(metadataRoutes, routePath, params, routeSegments, sources),
      params,
      options.headDataCache ?? new Map(),
      sources,
      routeSegments,
    );
    return metadata;
  }

  const faviconRoutes = selectAppRootRoutes(
    metadataRoutes,
    "favicon",
    routePath,
    params,
    routeSegments,
  );
  // An inactive slot's files stay out of both the selection and the
  // resolution: Next.js's `__DEFAULT__` node carries none of them.
  const sources = options?.metadataSources;
  const selectActiveImageRoutes = (kind: MetadataRouteHeadData["kind"]) => {
    const routes = selectApplicableRoutes(metadataRoutes, kind, routePath, params, routeSegments);
    return sources
      ? routes.filter((route) => !isInactiveSlotRoute(route, sources, routeSegments))
      : routes;
  };
  const applicableIconRoutes = selectActiveImageRoutes("icon");
  const applicableAppleRoutes = selectActiveImageRoutes("apple");
  const applicableOpenGraphRoutes = selectActiveImageRoutes("openGraph");
  const applicableTwitterRoutes = selectActiveImageRoutes("twitter");
  const iconRoutes = selectLastMergedImageRoutes(applicableIconRoutes, options).filter(
    (route) => !iconRouteHasExplicitIconsAtSource(route, options, metadata),
  );
  const appleRoutes = selectLastMergedImageRoutes(applicableAppleRoutes, options).filter(
    (route) => !iconRouteHasExplicitIconsAtSource(route, options, metadata),
  );
  const openGraphRoutes = selectLastMergedImageRoutes(applicableOpenGraphRoutes, options).filter(
    (route) => !socialRouteHasExplicitImagesAtSource(route, "openGraph", options, metadata),
  );
  const twitterRoutes = selectLastMergedImageRoutes(applicableTwitterRoutes, options).filter(
    (route) => !socialRouteHasExplicitImagesAtSource(route, "twitter", options, metadata),
  );
  // Next.js's collectMetadata awaits each loader-tree item's image files
  // (resolveStaticMetadata: icon, apple, openGraph and twitter together)
  // before it walks into the next item, whatever mergeStaticMetadata keeps
  // later. So every applicable file's generateImageMetadata() runs, a
  // replaced one's too, one item after another: a rejection stops the walk
  // before a later item's generators start. Resolve them that way, through
  // the head's cache, so the kept ones, a subset, run once.
  const headDataCache: FileMetadataHeadDataCache = options?.headDataCache ?? new Map();
  const socialOptions: FileBasedMetadataOptions = { ...options, headDataCache };
  const imageRoutes = [
    ...applicableIconRoutes,
    ...applicableAppleRoutes,
    ...applicableOpenGraphRoutes,
    ...applicableTwitterRoutes,
  ];
  for (const itemRoutes of groupImageRoutesByItem(imageRoutes, sources)) {
    await resolveHeadDataList(itemRoutes, params, headDataCache);
  }
  const manifestRoutes = selectAppRootRoutes(
    metadataRoutes,
    "manifest",
    routePath,
    params,
    routeSegments,
  );

  const basePath = options?.basePath ?? "";

  // The image routes are resolved above; these read them through the cache.
  const [
    rawFaviconHeadData,
    rawIconHeadData,
    rawAppleHeadData,
    rawOpenGraphHeadData,
    rawTwitterHeadData,
    rawManifestHeadData,
  ] = await Promise.all([
    resolveHeadDataList(faviconRoutes, params, headDataCache),
    resolveHeadDataList(iconRoutes, params, headDataCache),
    resolveHeadDataList(appleRoutes, params, headDataCache),
    resolveSocialHeadDataList(openGraphRoutes, params, socialOptions, metadata),
    resolveSocialHeadDataList(twitterRoutes, params, socialOptions, metadata),
    resolveHeadDataList(manifestRoutes, params, headDataCache),
  ]);

  // Prefix every file-based metadata href with the configured basePath.
  // Matches Next.js, which bakes basePath into both static and dynamic
  // metadata route URLs at build time. Doing it here keeps the metadata route
  // request matching (which operates on basePath-stripped pathnames) and the
  // <head> URL emission (which must include basePath) symmetric.
  const faviconHeadData = applyBasePathToHeadDataList(rawFaviconHeadData, basePath);
  const iconHeadData = applyBasePathToHeadDataList(rawIconHeadData, basePath);
  const appleHeadData = applyBasePathToHeadDataList(rawAppleHeadData, basePath);
  const openGraphHeadData = applyBasePathToSocialHeadDataList(rawOpenGraphHeadData, basePath);
  const twitterHeadData = applyBasePathToSocialHeadDataList(rawTwitterHeadData, basePath);
  const manifestHeadData = applyBasePathToHeadDataList(rawManifestHeadData, basePath);

  // Selected social routes count even when they generate no images: Next.js
  // still creates `openGraph` / `twitter` with `images: []` for them.
  if (
    !metadata &&
    faviconHeadData.length === 0 &&
    iconHeadData.length === 0 &&
    appleHeadData.length === 0 &&
    openGraphRoutes.length === 0 &&
    twitterRoutes.length === 0 &&
    manifestHeadData.length === 0
  ) {
    return null;
  }

  const nextMetadata: Metadata = metadata ? { ...metadata } : {};

  const faviconEntries: IconEntry[] = [];
  for (const headData of faviconHeadData) {
    const iconEntry = buildIconEntry(headData);
    if (iconEntry) {
      faviconEntries.push(iconEntry);
    }
  }
  if (faviconEntries.length > 0) {
    const nextIcons = cloneIconMap(nextMetadata.icons);
    const normalizedIcons = normalizeIconEntries(nextIcons);
    nextIcons.icon = [...faviconEntries, ...normalizedIcons];
    nextMetadata.icons = nextIcons;
  }

  {
    const nextIcons = cloneIconMap(nextMetadata.icons);

    const iconEntries: IconEntry[] = [];
    for (const headData of iconHeadData) {
      const iconEntry = buildIconEntry(headData);
      if (iconEntry) {
        iconEntries.push(iconEntry);
      }
    }
    if (iconEntries.length > 0) {
      const normalizedIcons = normalizeIconEntries(nextIcons);
      nextIcons.icon = [...iconEntries, ...normalizedIcons];
    }

    const appleEntries: AppleIconEntry[] = [];
    for (const headData of appleHeadData) {
      const appleEntry = buildAppleEntry(headData);
      if (appleEntry) {
        appleEntries.push(appleEntry);
      }
    }
    if (appleEntries.length > 0) {
      const existingApple = nextIcons.apple;
      const normalizedAppleEntries: AppleIconEntry[] = [];
      if (Array.isArray(existingApple)) {
        for (const entry of existingApple) {
          normalizedAppleEntries.push(normalizeAppleEntry(entry));
        }
      } else if (existingApple) {
        normalizedAppleEntries.push(normalizeAppleEntry(existingApple));
      }
      nextIcons.apple = [...appleEntries, ...normalizedAppleEntries];
    }

    if (iconEntries.length > 0 || appleEntries.length > 0) {
      nextMetadata.icons = nextIcons;
    }
  }

  // Like Next.js's collectStaticImagesFiles and mergeStaticMetadata, the
  // selected files replace the images so far, even when they generate none.
  if (openGraphRoutes.length > 0) {
    const nextOpenGraph: NonNullable<Metadata["openGraph"]> = nextMetadata.openGraph
      ? { ...nextMetadata.openGraph }
      : {};
    nextOpenGraph.images = buildSocialImages(openGraphHeadData);
    nextMetadata.openGraph = nextOpenGraph;
  }

  if (twitterRoutes.length > 0) {
    const nextTwitter: NonNullable<Metadata["twitter"]> = nextMetadata.twitter
      ? { ...nextMetadata.twitter }
      : {};
    nextTwitter.images = buildSocialImages(twitterHeadData);
    // Like Next.js's mergeStaticMetadata, which re-resolves
    // `{ ...target.twitter, images }`: a card already picked stays.
    nextMetadata.twitter = withTwitterCard(nextTwitter);
  }

  if (manifestHeadData.length > 0 && manifestHeadData[0].kind === "manifest") {
    nextMetadata.manifest = manifestHeadData[0].href;
  }

  return nextMetadata;
}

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
  /**
   * A `fallbackLeaf`'s branch leaf directory, which the walk steps through at
   * that boundary's place even when no source sits there; null for a leaf
   * that walks none, a slot's `__DEFAULT__`.
   */
  leafSegments?: readonly string[] | null;
  routeSegments: readonly string[];
  metadata: Metadata | null;
  /**
   * A parallel slot's source: its own directory's segments in the app tree,
   * from its owner's and the slot's `@name` down, or the slot directory's
   * when its place in the slot isn't known. Its `routeSegments` are relative
   * to the slot.
   */
  slotSegments?: readonly string[];
  /**
   * A layout of a slot that renders its default.tsx. Next.js's `__DEFAULT__`
   * loader-tree node holds the default page alone, so no file image merges
   * at it.
   */
  unmatchedSlot?: boolean;
  /**
   * An HTTP-access convention appended at a leaf of the walk, after every
   * segment's own step, placed at the boundary's directory
   * (`boundarySegments`), and the kind of branch it closes: `children`, a
   * slot, or a slot's default, which has no files. Only its own directory's
   * files merge again after it.
   */
  fallbackLeaf?: "children" | "default" | "slot";
  /** The page's directory for a `children` leaf, the slot's for a slot's. */
  leafBranchSegments?: readonly string[];
  /** A fallback leaf's boundary directory in the app tree, `@name` included. */
  boundarySegments?: readonly string[];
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

  return metadataRoutes.filter((route) => {
    const routeKind = route.headData?.kind ?? getMetadataRouteKind(route);

    if (routeKind !== kind) {
      return false;
    }

    if (routeSegments && route.routeSegments) {
      // Raw app-tree segments are authoritative when present. Falling back to
      // visible URL prefixes here would reintroduce route-group collisions.
      return routeSegmentsApplyWithParallelSlots(routeSegments, route.routeSegments);
    }

    const routePrefix = route.routePrefix;
    const resolvedRoutePrefix = fillRoutePatternSegments(routePrefix, params);
    const normalizedRoutePrefix = routePattern(routePrefix);
    return (
      routeApplies(routePath, routePrefix) ||
      routeApplies(routePath, normalizedRoutePrefix) ||
      Boolean(resolvedRoutePrefix && routeApplies(routePath, resolvedRoutePrefix))
    );
  });
}

/** The routes with the highest `score`, in their order. */
function selectHighestRoutes(
  routes: readonly MetadataFileRoute[],
  score: (route: MetadataFileRoute) => number,
): MetadataFileRoute[] {
  let selectedScore = -Infinity;
  const selectedRoutes: MetadataFileRoute[] = [];
  for (const route of routes) {
    const currentScore = score(route);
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

/** The deepest routes, in their order. */
function keepDeepestRoutes(routes: readonly MetadataFileRoute[]): MetadataFileRoute[] {
  return selectHighestRoutes(routes, routeSpecificity);
}

function selectDeepestRoutes(
  metadataRoutes: readonly MetadataFileRoute[] | null | undefined,
  kind: MetadataRouteHeadData["kind"],
  routePath: string,
  params: AppPageParams,
  routeSegments: readonly string[] | null | undefined,
): MetadataFileRoute[] {
  return selectHighestRoutes(
    selectApplicableRoutes(metadataRoutes, kind, routePath, params, routeSegments),
    routeSpecificity,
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

  // A slot's file belongs to its slot's sources, placed by their directory
  // in the tree: `children` ones with the same URL segments aren't its own.
  const fileSegments = route.routeSegments;
  const inSlot = fileSegments.some((segment) => segment.startsWith("@"));
  for (let index = options.metadataSources.length - 1; index >= 0; index--) {
    const source = options.metadataSources[index];
    if (
      inSlot
        ? routeSegmentsApply(getSourceDirectory(source), fileSegments)
        : routeSegmentsApplyWithParallelSlots(source.routeSegments, fileSegments)
    ) {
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
): { atLeaf: boolean; index: number } {
  const imageSegments = route.routeSegments;
  if (!imageSegments) return { atLeaf: false, index: -1 };
  for (let index = sources.length - 1; index >= 0; index--) {
    const source = sources[index];
    if (source.unmatchedSlot) continue;
    if (source.fallbackLeaf) {
      const boundarySegments = source.boundarySegments ?? source.routeSegments;
      if (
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
 * none of the slot directory's files, so it never resolves them.
 */
function isInactiveSlotRoute(
  route: MetadataFileRoute,
  sources: readonly FileBasedMetadataSource[],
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
  return !sources.some((source) => {
    // An HTTP-access fallback leaf closing a slot stands in for its page, so
    // its branch is the slot's directory.
    const activeSlotSegments =
      source.fallbackLeaf === "slot"
        ? source.leafBranchSegments
        : source.unmatchedSlot || source.fallbackLeaf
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

  for (
    let index = getSocialImageMergePosition(route.routeSegments, sources) - 1;
    index >= 0;
    index--
  ) {
    const metadataBase = sources[index].metadata?.metadataBase;
    if (metadataBase !== undefined) return metadataBase;
  }

  return undefined;
}

/**
 * Whether the walk steps through `segments` at `source`: the source's
 * directory is at or below it, or, for a leaf boundary, its branch leaf is.
 * The fallback head repeats the final boundary at every leaf, so each
 * occurrence stands for its leaf, never for the boundary's own directory,
 * which steps in at its own branch's leaf or source.
 */
function sourceWalksDirectory(
  source: FileBasedMetadataSource,
  segments: readonly string[],
): boolean {
  if (source.unmatchedSlot || source.leafSegments === null) return false;
  return routeSegmentsApply(source.leafSegments ?? getSourceDirectory(source), segments);
}

/**
 * A source's directory in the app tree (see {@link FileBasedMetadataSource}):
 * a fallback leaf's boundary directory, a slot source's, or its segments.
 */
function getSourceDirectory(source: FileBasedMetadataSource): readonly string[] {
  return source.boundarySegments ?? source.slotSegments ?? source.routeSegments;
}

/**
 * How many sources merge before a file's directory's files last merge, in
 * loader-tree order. Its directory is a segment between those at or above it
 * and those below it, so its files merge right before the first source below
 * it, or else after the last source of the walk at or above it: an error
 * convention appended at a leaf comes after the file's directory however high
 * its own sits. Each source of that directory itself merges them again after
 * it, as Next.js's collectMetadata pairs a segment's files with its layout or
 * page and with its error convention, which the fallback head appends at the
 * leaf (`errorMetadataItem`).
 */
function getSocialImageMergePosition(
  fileSegments: readonly string[],
  sources: readonly FileBasedMetadataSource[],
): number {
  return getSocialImageMergePlace(fileSegments, sources).position;
}

/**
 * Where a file's directory's files last merge in loader-tree order, for
 * ranking files against each other: at {@link getSocialImageMergePosition},
 * where files merged right before the first source below their directory
 * come after files merged right after a source at or above theirs. The walk
 * leaves that source's branch, such as `children`, before it steps into the
 * next one, such as a slot's root, so the slot's files merge later.
 */
function getSocialImageMergeRank(
  fileSegments: readonly string[],
  sources: readonly FileBasedMetadataSource[],
): number {
  const { beforeSource, position } = getSocialImageMergePlace(fileSegments, sources);
  return beforeSource ? position : position - 0.5;
}

/** See {@link getSocialImageMergePosition} and {@link getSocialImageMergeRank}. */
function getSocialImageMergePlace(
  fileSegments: readonly string[],
  sources: readonly FileBasedMetadataSource[],
): { beforeSource: boolean; position: number } {
  let position = 0;
  // A source below the directory, or a leaf boundary whose branch leaf is at
  // or below it: the walk reaches the leaf, merging its files, right before
  // the boundary. A default slot's layouts are Next.js's `__DEFAULT__` node,
  // where no file merges.
  const below = sources.findIndex((source) => {
    if (source.unmatchedSlot) return false;
    // A leaf that walks none (null) stands for no directory, not the boundary's.
    if (source.leafSegments !== undefined) {
      return source.leafSegments !== null && routeSegmentsApply(source.leafSegments, fileSegments);
    }
    const directory = getSourceDirectory(source);
    return directory.length > fileSegments.length && routeSegmentsApply(directory, fileSegments);
  });
  let beforeSource = below >= 0;
  if (below >= 0) {
    position = below;
  } else {
    for (let index = sources.length - 1; index >= 0; index--) {
      const source = sources[index];
      if (
        !source.fallbackLeaf &&
        !source.unmatchedSlot &&
        routeSegmentsApply(fileSegments, getSourceDirectory(source))
      ) {
        position = index + 1;
        break;
      }
    }
  }
  for (let index = sources.length - 1; index >= position; index--) {
    if (sources[index].unmatchedSlot) continue;
    const directory = getSourceDirectory(sources[index]);
    if (directory.length === fileSegments.length && routeSegmentsApply(fileSegments, directory)) {
      return { beforeSource: false, position: index + 1 };
    }
  }
  return { beforeSource, position };
}

/**
 * The opengraph-image or twitter-image files the head shows. Next.js's
 * accumulateMetadata walks the loader tree, `children` before the named
 * slots: mergeMetadata replaces the whole resolved `openGraph` or `twitter`
 * with a segment's own (resolveOpenGraph, resolveTwitter), and
 * mergeStaticMetadata then replaces its images with the segment's directory's
 * files, unless the segment's own metadata sets `images`. So the files that
 * merge last show, the deepest of those at one place, unless a later source
 * sets that kind, with or without `images`. Without sources, the deepest
 * files show.
 *
 * `walked` are the files of every directory the walk steps through, at or
 * above a source's or a fallback head's branch leaf (`leafSegments`):
 * collectStaticImagesFiles runs all of them before merging,
 * so each dynamic one's generateImageMetadata() runs even when replaced.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
 */
function selectSocialRoutes(
  metadataRoutes: readonly MetadataFileRoute[],
  kind: "openGraph" | "twitter",
  routePath: string,
  params: AppPageParams,
  options: FileBasedMetadataOptions | undefined,
  metadata: Metadata | null,
): SocialRouteSelection {
  const routes = selectApplicableRoutes(
    metadataRoutes,
    kind,
    routePath,
    params,
    options?.routeSegments ?? null,
  );
  const sources = options?.metadataSources;
  if (!sources || routes.some((route) => !route.routeSegments)) {
    const selected = selectHighestRoutes(routes, routeSpecificity).filter(
      (route) => !socialRouteHasExplicitImagesAtSource(route, kind, options, metadata),
    );
    return { selected, walked: selected };
  }

  const walked = routes.filter((route) =>
    sources.some((source) => sourceWalksDirectory(source, route.routeSegments ?? [])),
  );

  const position = (route: MetadataFileRoute) =>
    getSocialImageMergePosition(route.routeSegments ?? [], sources);
  const rank = (route: MetadataFileRoute) =>
    getSocialImageMergeRank(route.routeSegments ?? [], sources);
  const selected = selectHighestRoutes(
    selectHighestRoutes(
      routes.filter(
        (route) => !socialRouteHasExplicitImagesAtSource(route, kind, options, metadata),
      ),
      rank,
    ),
    routeSpecificity,
  );
  if (selected.length === 0) return { selected, walked };
  const replaced = sources
    .slice(position(selected[0]))
    .some((source) => hasOwnProperty(source.metadata, kind));
  return { selected: replaced ? [] : selected, walked };
}

type SocialRouteSelection = {
  /** The files whose images the head shows. */
  selected: MetadataFileRoute[];
  /** The files whose head data resolves, shown or not. */
  walked: MetadataFileRoute[];
};

function socialRouteHasExplicitImagesAtSource(
  route: MetadataFileRoute,
  kind: "openGraph" | "twitter",
  options: FileBasedMetadataOptions | undefined,
  fallbackMetadata: Metadata | null,
): boolean {
  const sourceMetadata = getMetadataSourceForRoute(route, options, fallbackMetadata);
  return kind === "openGraph"
    ? hasOpenGraphImages(sourceMetadata)
    : hasTwitterImages(sourceMetadata);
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

/**
 * Resolve the walked opengraph-image and twitter-image files' head data one
 * directory at a time, in loader-tree order: Next.js's collectMetadata awaits
 * a segment's resolveStaticMetadata() before it walks below it, so an earlier
 * segment's rejection is the one the head fails with, and stops the
 * generators after it. A directory's own files run together. A directory
 * steps in at the first source at or below it, or whose branch leaf is (a
 * fallback head's leaf boundary, at that leaf's place), the shallower first.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
 */
async function resolveWalkedSocialFiles(
  routes: readonly MetadataFileRoute[],
  sources: readonly FileBasedMetadataSource[] | null | undefined,
  params: AppPageParams,
  cache: FileMetadataHeadDataCache,
): Promise<void> {
  if (!sources) return;
  await resolveSocialFilesInOrder(
    routes,
    (segments) => sources.findIndex((source) => sourceWalksDirectory(source, segments)),
    params,
    cache,
  );
}

/** The order Next.js's resolveStaticMetadata starts a segment's files in. */
const SEGMENT_FILE_KIND_ORDER = ["icon", "apple-icon", "opengraph-image", "twitter-image"];

/**
 * Each directory's files together, in Next.js's kind order, by `step`, then
 * the shallower first.
 */
async function resolveSocialFilesInOrder(
  routes: readonly MetadataFileRoute[],
  step: (segments: readonly string[]) => number,
  params: AppPageParams,
  cache: FileMetadataHeadDataCache,
): Promise<void> {
  const directories = new Map<string, { routes: MetadataFileRoute[]; segments: string[] }>();
  for (const route of routes) {
    const segments = route.routeSegments ?? [];
    const key = JSON.stringify(segments);
    const directory = directories.get(key) ?? { routes: [], segments: [...segments] };
    directory.routes.push(route);
    directories.set(key, directory);
  }
  const ordered = [...directories.values()].sort(
    (left, right) =>
      step(left.segments) - step(right.segments) || left.segments.length - right.segments.length,
  );
  const kindOrder = (route: MetadataFileRoute) => SEGMENT_FILE_KIND_ORDER.indexOf(route.type);
  for (const directory of ordered) {
    const routesInKindOrder = [...directory.routes].sort(
      (left, right) => kindOrder(left) - kindOrder(right),
    );
    await Promise.all(routesInKindOrder.map((route) => resolveRouteHeadData(route, params, cache)));
  }
}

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
 * Parallel slot files stay out: their directories are no step of this branch.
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
  // Each directory of the range is a segment of its own, walked from the top,
  // and all of its files run, shown or not (see resolveWalkedSocialFiles):
  // its icon and apple files with its social image files, as Next.js's
  // resolveStaticMetadata starts them in one Promise.all, so the first of them
  // to reject is the segment's error.
  const headDataCache: FileMetadataHeadDataCache = options.headDataCache ?? new Map();
  await resolveSocialFilesInOrder(
    routes.filter(
      (route) =>
        route.type === "icon" ||
        route.type === "apple-icon" ||
        route.type === "opengraph-image" ||
        route.type === "twitter-image",
    ),
    () => 0,
    params,
    headDataCache,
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
        { headDataCache },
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
  const faviconRoutes = selectAppRootRoutes(
    metadataRoutes,
    "favicon",
    routePath,
    params,
    routeSegments,
  );
  const applicableIconRoutes = selectApplicableRoutes(
    metadataRoutes,
    "icon",
    routePath,
    params,
    routeSegments,
  );
  const applicableAppleRoutes = selectApplicableRoutes(
    metadataRoutes,
    "apple",
    routePath,
    params,
    routeSegments,
  );
  const iconRoutes = selectLastMergedImageRoutes(applicableIconRoutes, options).filter(
    (route) => !iconRouteHasExplicitIconsAtSource(route, options, metadata),
  );
  const appleRoutes = selectLastMergedImageRoutes(applicableAppleRoutes, options).filter(
    (route) => !iconRouteHasExplicitIconsAtSource(route, options, metadata),
  );
  const openGraphRoutes = selectSocialRoutes(
    metadataRoutes,
    "openGraph",
    routePath,
    params,
    options,
    metadata,
  );
  const twitterRoutes = selectSocialRoutes(
    metadataRoutes,
    "twitter",
    routePath,
    params,
    options,
    metadata,
  );
  // Next.js's collectMetadata resolves each item's image files, in
  // loader-tree order and its icon and apple files first
  // (resolveStaticMetadata), before mergeStaticMetadata replaces an earlier
  // item's. So a replaced slot's icon generateImageMetadata() still runs,
  // before a later item's, and its errors still surface. Start the deepest
  // applicable icon files too, in that order, through the head's cache, so
  // the kept ones run once. An inactive slot's icon files stay out of that
  // start: Next.js never resolves them. The opengraph-image and twitter-image
  // files resolve through their walk (resolveWalkedSocialFiles).
  const headDataCache: FileMetadataHeadDataCache = options?.headDataCache ?? new Map();
  const sources = options?.metadataSources;
  const keepDeepestActiveRoutes = (routes: readonly MetadataFileRoute[]) =>
    keepDeepestRoutes(
      sources ? routes.filter((route) => !isInactiveSlotRoute(route, sources)) : routes,
    );
  const iconImageRoutes = [
    ...new Set([
      ...keepDeepestActiveRoutes(applicableIconRoutes),
      ...iconRoutes,
      ...keepDeepestActiveRoutes(applicableAppleRoutes),
      ...appleRoutes,
    ]),
  ];
  const orderedIconImageRoutes = sources
    ? iconImageRoutes
        .map((route) => ({ order: getSocialImageMergeOrder(route, sources), route }))
        .sort((left, right) => left.order - right.order)
        .map(({ route }) => route)
    : iconImageRoutes;
  const manifestRoutes = selectAppRootRoutes(
    metadataRoutes,
    "manifest",
    routePath,
    params,
    routeSegments,
  );

  const basePath = options?.basePath ?? "";
  // The shown files resolve from the walked ones, which hold them.
  const socialOptions = { ...options, headDataCache };
  const resolveSocialFiles = async () => {
    await resolveWalkedSocialFiles(
      [...openGraphRoutes.walked, ...twitterRoutes.walked],
      options?.metadataSources,
      params,
      headDataCache,
    );
    return Promise.all([
      resolveSocialHeadDataList(openGraphRoutes.selected, params, socialOptions, metadata),
      resolveSocialHeadDataList(twitterRoutes.selected, params, socialOptions, metadata),
    ]);
  };

  const [
    // The icon image routes, started first in merge order and read through the lists.
    ,
    rawFaviconHeadData,
    rawIconHeadData,
    rawAppleHeadData,
    [rawOpenGraphHeadData, rawTwitterHeadData],
    rawManifestHeadData,
  ] = await Promise.all([
    resolveHeadDataList(orderedIconImageRoutes, params, headDataCache),
    resolveHeadDataList(faviconRoutes, params, options?.headDataCache),
    resolveHeadDataList(iconRoutes, params, headDataCache),
    resolveHeadDataList(appleRoutes, params, headDataCache),
    resolveSocialFiles(),
    resolveHeadDataList(manifestRoutes, params, options?.headDataCache),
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

  if (
    !metadata &&
    faviconHeadData.length === 0 &&
    iconHeadData.length === 0 &&
    appleHeadData.length === 0 &&
    openGraphHeadData.length === 0 &&
    twitterHeadData.length === 0 &&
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
  if (openGraphRoutes.selected.length > 0) {
    const nextOpenGraph: NonNullable<Metadata["openGraph"]> = nextMetadata.openGraph
      ? { ...nextMetadata.openGraph }
      : {};
    nextOpenGraph.images = buildSocialImages(openGraphHeadData);
    nextMetadata.openGraph = nextOpenGraph;
  }

  if (twitterRoutes.selected.length > 0) {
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

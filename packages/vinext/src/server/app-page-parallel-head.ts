/**
 * `experimental.parallelRouteMetadata`: the App Router head resolved on its own
 * for each parallel-route branch, with one selected branch heading the route.
 *
 * Only apps that turn the flag on load this module: its callers import it
 * behind `process.env.__NEXT_PARALLEL_ROUTE_METADATA`, as Next.js's
 * lib/metadata/index.ts picks its parallel-route resolver behind the same
 * define, so the build of an app without the flag leaves it out.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata-parallel.ts
 */
import { Suspense, createElement } from "react";
import type { Metadata, MetadataMergeKeyCallback, ResolvedViewport } from "vinext/shims/metadata";
import { runWithFetchDedupe } from "vinext/shims/fetch-cache";
import { createAppMetadataModuleRoute } from "./app-metadata-tracing.js";
import { createAppMetadataWarnings } from "./app-metadata-warnings.js";
import { resolveAppPageSpecialError } from "./app-page-execution.js";
import { resolveAppPageRouteHeadRef, type AppPageRouteHeadRef } from "./app-page-route-head-ref.js";
import type { AppPageModule, AppPageSlotOverride } from "./app-page-route-wiring.js";
import { sanitizeErrorForClient } from "./app-rsc-errors.js";
import { logRequestError } from "./request-error-log.js";
import {
  allInOrder,
  appPageDirectoryKey,
  createLayoutInputs,
  createMetadataHeadKind,
  createMetadataSources,
  createParallelRouteHeadBranch,
  createSlotMetadataSources,
  createViewportHeadKind,
  filterSegmentFiles,
  finalizeAppPageMetadata,
  getParallelRouteModules,
  getSlotPageSegments,
  isPresent,
  placeAppPageSegmentFiles,
  resolveSegmentFileParams,
  resolveSlotFileStartDepth,
  startAppPageHeadItem,
  startAppPageHeadRoute,
  startBranchImageFiles,
  toShownMetadata,
  type ActiveParallelRouteHeadInput,
  type AppPageHeadKind,
  type AppPageHeadModule,
  type AppPageHeadParallelRoute,
  type AppPageHeadSegment,
  type AppPageHeadSource,
  type AppPageMergedDirectories,
  type AppPageMetadataOutputOptions,
  type PreparedAppPageHead,
  type ResolveAppPageHeadOptions,
} from "./app-page-head.js";
import {
  createRouteNotFoundHeadPlanOptions,
  type HttpAccessFallbackMetadataPlanOptions,
} from "./app-page-http-access-fallback-metadata.js";
import { resolveAppPageSegmentParams } from "./app-page-params.js";
import {
  routeSegmentsApply,
  routeSegmentsApplyThroughChildren,
} from "./metadata-route-segments.js";
import type { MetadataFileRoute } from "./metadata-routes.js";
import { compareFolderNames } from "../utils/compare.js";

/**
 * The metadata file types whose presence in a folder makes its segment define
 * head data, as Next.js's hasStaticMetadataFiles reads them: the root folder's
 * favicon.ico counts as one of its icons (metadata/discover.ts).
 */
const HEAD_DEFINING_FILE_TYPES: ReadonlySet<string> = new Set([
  "icon",
  "apple-icon",
  "favicon",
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
  // A convention's head leaves out the page's module, but its loader-tree leaf
  // still holds its folder's files (collectMetadataAndViewport resolves every
  // layer's static files whatever the error convention).
  if (input.pageModule || leafConventionDefinesHead) {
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
    } else if (pageDefinesHead(parallelRoute.defaultModule)) {
      // An unmatched slot's default.tsx is its `__DEFAULT__` leaf, right below
      // its fork, with none of the slot folder's files.
      definitionDepth = keyPathLength;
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
 * `leafStashed`, when given, is what the branch's last item takes its title
 * templates from instead of everything resolved before it.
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
  leafStashed?: Promise<TResolved>,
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
      segment === lastPage
        ? (beforeLastPageLayout ?? resolved)
        : ((index === segments.length - 1 ? leafStashed : undefined) ?? resolved),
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

/** A slot-shaped branch's own walk, which a hidden branch continues past the layouts it shares. */
type AppPageParallelSlotWalk = {
  branch: AppPageParallelHeadBranch;
  forkDepth: number;
  key: string;
  /** Its own items' errors, results and warnings, after the route's layouts it shares. */
  ownMetadata: AppPageHeadBranchWalk<Metadata, Metadata>;
  ownViewport: AppPageHeadBranchWalk<ResolvedViewport, unknown>;
  ownWarnings: MetadataMergeKeyCall[][];
  /** How many of its own items are layouts. */
  layoutCount: number;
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
 * reach its outlet, as Next.js's create-component-tree.tsx renders a
 * MetadataOutlet in every branch: `routeErrors` for `children`, `slotErrors`
 * for each slot, and `hiddenErrors` for the slot an intercept renders in (the
 * outlet branch's, or a hidden branch's).
 *
 * An intercepted render's branches are those of the tree it renders: a sibling
 * intercept's page is `children` below its fork (`childrenParallelRouteIndex`),
 * and a slot intercept's is its slot's. A hidden branch, a slot intercept the
 * client shows beside the source route's head, continues its slot's branch past
 * the layouts they share, and never heads the route.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata-parallel.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
 */
export function prepareParallelAppPageHead<TModule extends AppPageHeadModule>(
  options: ResolveAppPageHeadOptions<TModule>,
): PreparedAppPageHead {
  return runWithFetchDedupe(() => prepareParallelAppPageHeadInner(options));
}

function prepareParallelAppPageHeadInner<TModule extends AppPageHeadModule>(
  options: ResolveAppPageHeadOptions<TModule>,
): PreparedAppPageHead {
  const {
    hasDynamicMetadata,
    hasSearchParams,
    headDataCache,
    layoutInputs,
    pageSearchParams,
    route,
    routeSegments,
    socialFiles,
  } = startAppPageHeadRoute(options);
  const parallelRoutes = options.parallelRoutes ?? [];
  const childrenIndex =
    options.childrenParallelRouteIndex != null &&
    options.childrenParallelRouteIndex in parallelRoutes
      ? options.childrenParallelRouteIndex
      : -1;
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
  const warningsFor = (segments: readonly AppPageHeadSegment<AppPageHeadModule>[]) =>
    segments.map((segment) => warningsOf.get(segment) ?? []);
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
    metadataRoutes: readonly MetadataFileRoute[] | undefined,
  ): Promise<null> | null => {
    const folders = new Map<string, MetadataFileRoute[]>();
    for (const file of metadataRoutes ?? []) {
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

  // The route's own branch: its layouts and page.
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

  /**
   * A slot's branch, or another branch shaped like one (a sibling intercept's,
   * a hidden branch): the route's layouts down to its fork, then its own.
   * `continues` is the walk of the slot whose first `sharedCount` layouts it
   * shares, which resolve once for both.
   */
  const walkSlotBranch = (
    parallelRoute: AppPageHeadParallelRoute<TModule>,
    index: number,
    continues?: { slot: AppPageParallelSlotWalk; sharedCount: number },
  ): AppPageParallelSlotWalk => {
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
    const layoutCount = slot.segments.filter((segment) => !segment.page).length;
    // The folders of the slot's branch: those above its fork on the route's
    // path and its own. The `children` side's below the fork aren't on it,
    // and neither is an unmatched slot's own folder.
    const sharedDirectory = routeSegments.slice(0, forkDepth);
    // An unmatched slot's default.tsx is Next.js's `__DEFAULT__` leaf, right
    // below the fork, without the slot's layouts. Next.js counts it as the
    // branch's page (getLayoutOrPageModule), but passes it no searchParams and
    // no files of its own: the slot's folder isn't on its branch. Its params
    // are those walkMetadataTree accumulated down to the fork, and the folders
    // below the fork's last layout merge their files into its `parent` first,
    // as each is a layer of the walk above it.
    let defaultSegment: AppPageHeadSegment<AppPageHeadModule> | null = null;
    if (!parallelRoute.pageModule && parallelRoute.defaultModule) {
      const before = placeAppPageSegmentFiles(
        [{ beforeDirectory: sharedDirectory, directory: sharedDirectory }],
        resolveSlotFileStartDepth(slotSegments, mergedAt(sharedCount)),
        new Set(),
      ).files[0]?.before;
      const files = filterSegmentFiles(before && { before }, socialFiles);
      defaultSegment = {
        module: parallelRoute.defaultModule,
        moduleRoute: createAppMetadataModuleRoute(
          [...(parallelRoute.moduleRoutePrefixSegments ?? []), "__DEFAULT__"],
          "page",
        ),
        page: false,
        params: resolveAppPageSegmentParams(routeSegments, forkDepth, options.params),
        ...(files ? { files } : {}),
      };
    }
    const skip = continues
      ? Math.min(continues.sharedCount, layoutCount, continues.slot.layoutCount)
      : 0;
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
      ...createSlotMetadataSources(
        [slot],
        [results.slice(sharedCount, sharedCount + slot.segments.length)],
      ).map((source) =>
        slotParams && slot.slotSegments
          ? { ...source, slotFileParams: resolveSegmentFileParams(options, slotParams) }
          : source,
      ),
      // The default sits below its fork's folder, as a page in it would.
      ...(defaultSegment
        ? [
            {
              metadata: results[sharedCount + slot.segments.length] ?? null,
              routeSegments: sharedDirectory,
            },
          ]
        : []),
    ];
    const metadataRoutes = options.metadataRoutes.filter(
      (file) =>
        !file.routeSegments ||
        (parallelRoute.pageModule && routeSegmentsApply(file.routeSegments, slotSegments)) ||
        routeSegmentsApply(sharedDirectory, file.routeSegments),
    );
    const slotOutputOptions = { ...options, metadataRoutes };
    const slotFileSources = slotMetadataSources(
      [
        ...route.segments.slice(0, sharedCount),
        ...slot.segments,
        ...(defaultSegment ? [defaultSegment] : []),
      ].map(() => null),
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
    // The shared layouts' files are the route walk's, in their errors, and a
    // hidden branch's shared slot layouts' are its slot's.
    const slotFiles = ownFiles(
      metadataRoutes,
      slotDirectories,
      slot.segments.at(-1)?.page === true,
    );
    const ownSegments = [...slot.segments.slice(skip), ...(defaultSegment ? [defaultSegment] : [])];
    const sharedMetadata = continues
      ? sharedAt(
          continues.slot.ownMetadata,
          sharedAt(routeMetadata, initialMetadata, sharedCount),
          skip,
        )
      : sharedAt(routeMetadata, initialMetadata, sharedCount);
    const sharedViewport = continues
      ? sharedAt(
          continues.slot.ownViewport,
          sharedAt(routeViewport, initialViewport, sharedCount),
          skip,
        )
      : sharedAt(routeViewport, initialViewport, sharedCount);
    // A page takes its title templates from before a layout in its own
    // segment, as the default does from before its fork's layout.
    const forkLayoutIndex = sharedCount - 1;
    const defaultStashed =
      defaultSegment && layoutInputs[forkLayoutIndex]?.treePosition === forkDepth
        ? sharedAt(routeMetadata, initialMetadata, forkLayoutIndex)
        : undefined;
    const slotMetadata = walkAppPageHeadBranch(
      metadataKindFor,
      ownSegments,
      sharedMetadata,
      // The folders below the shared layouts down to the fork are a default's
      // own, before it; otherwise they come last.
      (segmentIndex) =>
        startFiles(
          slotOutputOptions,
          slotFileSources,
          slotFiles[
            skip + segmentIndex < slot.segments.length
              ? sharedCount + skip + segmentIndex
              : slotDirectories.length
          ],
        ),
      defaultStashed,
    );
    const slotViewport = walkAppPageHeadBranch(viewportKindFor, ownSegments, sharedViewport);
    const slotTrailingFiles = defaultSegment
      ? null
      : startFiles(slotOutputOptions, slotFileSources, slotFiles[slotDirectories.length]);
    const sharedSlot = continues?.slot;
    const prefix = <T>(fromRoute: readonly T[], fromSlot: readonly T[] | undefined) => [
      ...fromRoute.slice(0, sharedCount),
      ...(fromSlot ?? []).slice(0, skip),
    ];
    const results = [
      ...prefix(routeMetadata.results, sharedSlot?.ownMetadata.results),
      ...slotMetadata.results,
    ];
    const metadata = finalizeBranch(
      slotMetadata.resolved,
      results,
      slotMetadataSources,
      slotOutputOptions,
    );
    const ownWarnings = warningsFor(ownSegments);
    const depth = depths.slots[index] ?? {
      branch: { definitionDepth: -1, isBuiltinFallback: false, keyPathLength: forkDepth + 1 },
      key: slotSegments[forkDepth]?.slice(1) ?? "",
    };
    return {
      branch: {
        ...depth.branch,
        errors: branchErrors(
          slotTrailingFiles,
          [...prefix(routeMetadata.errors, sharedSlot?.ownMetadata.errors), ...slotMetadata.errors],
          [...prefix(routeViewport.errors, sharedSlot?.ownViewport.errors), ...slotViewport.errors],
          metadata,
          slotMetadata.resolved,
        ),
        index,
        metadata,
        viewport: slotViewport.resolved,
        warnings: [...prefix(warningsFor(route.segments), sharedSlot?.ownWarnings), ...ownWarnings],
      },
      forkDepth,
      key: depth.key,
      layoutCount: ownSegments.filter((segment) => !segment.page && segment !== defaultSegment)
        .length,
      ownMetadata: slotMetadata,
      ownViewport: slotViewport,
      ownWarnings,
    };
  };

  // Each slot's branch, in `parallelRoutes` order.
  const slotWalks = parallelRoutes.map((parallelRoute, index) =>
    walkSlotBranch(parallelRoute, index),
  );

  // The `children` branch: the route's layouts and page, or the layouts down
  // to its fork and the sibling intercept that replaces its page.
  let children: AppPageParallelHeadBranch;
  if (childrenIndex === -1) {
    const childrenTrailingFiles = startFiles(
      options,
      routeFileSources,
      routeFiles[route.segments.length],
    );
    const childrenMetadata = finalizeBranch(
      routeMetadata.resolved,
      routeMetadata.results,
      routeMetadataSources,
      options,
    );
    children = {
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
      warnings: warningsFor(route.segments),
    };
  } else {
    children = { ...slotWalks[childrenIndex].branch, isBuiltinFallback: false, index: -1 };
  }

  // A hidden branch continues its slot's branch past the layouts they share.
  const hiddenBranchErrors = (options.hiddenParallelRoutes ?? []).map((hidden) => {
    const slot =
      hidden.parallelRouteIndex !== childrenIndex
        ? slotWalks[hidden.parallelRouteIndex]
        : undefined;
    return walkSlotBranch(
      hidden.route,
      -1,
      slot ? { slot, sharedCount: hidden.sharedLayoutCount } : undefined,
    ).branch.errors;
  });

  const selectedBranch = selectAppPageParallelHead(
    children,
    slotWalks.filter((_, index) => index !== childrenIndex),
  );
  const metadata = selectedBranch.metadata.then((resolved) => {
    const warnings = createAppMetadataWarnings(options.routePath);
    for (const itemWarnings of selectedBranch.warnings) {
      for (const [key, value] of itemWarnings) warnings.collect(key, value);
    }
    warnings.log();
    return resolved;
  });
  void metadata.catch(() => null);
  const slotErrors = slotWalks.map((slot, index) =>
    index === childrenIndex ? children.errors : slot.branch.errors,
  );
  // The slot an intercept renders in throws its branch's errors: the outlet
  // branch's, or a hidden branch's.
  const outletIndex =
    options.outletParallelRouteIndex != null &&
    options.outletParallelRouteIndex in slotErrors &&
    options.outletParallelRouteIndex !== childrenIndex
      ? options.outletParallelRouteIndex
      : -1;
  const hiddenErrors = allInOrder([
    ...(outletIndex === -1 ? [] : [slotErrors[outletIndex]]),
    ...hiddenBranchErrors,
  ]).then(() => null);
  void hiddenErrors.catch(() => null);

  return {
    hasDynamicMetadata,
    hasSearchParams,
    hiddenErrors,
    metadata,
    pageSearchParams,
    routeErrors: children.errors,
    selectedParallelRouteIndex: selectedBranch.index,
    slotErrors,
    viewport: selectedBranch.viewport,
  };
}

/** An HTTP access convention module and its folder's depth in the route's tree. */
export type HttpAccessFallbackConventionAt<TModule> = { module: TModule; treePosition: number };

/**
 * `experimental.parallelRouteMetadata` for the head of a page an HTTP access
 * convention renders in place of a route with parallel routes: the plan of
 * only the branch Next.js selects, as metadata-parallel.tsx resolves such a
 * render through resolveMetadataResolution with its error convention.
 *
 * Its walkMetadataTree then loads only each layer's layout, so a page takes
 * no part, and appends the nearest convention on each branch's path at its
 * leaf: that convention defines head data one segment below the leaf. Each
 * fork's branch is selected as for the route's own head
 * (selectDefaultMetadataBranch). A slot's leaf takes its own not-found when
 * it has one, otherwise the route's nearest convention at or above its fork
 * (`resolveConventionAtOrAbove`). The selected slot's branch keeps the
 * route's layouts down to its fork. A sibling intercept's branch, which
 * replaces `children` (`primaryParallelBranch`), is `children` below its fork,
 * and is planned as a selected slot's is: the route's layouts and nearest
 * convention down to its fork, its leaf its own not-found or that convention.
 *
 * Branches without their place in the tree are left as they are.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata-parallel.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/metadata-parallel.tsx
 */
export function selectHttpAccessFallbackHeadBranch<TModule extends AppPageHeadModule>(
  options: HttpAccessFallbackMetadataPlanOptions<TModule>,
  context: {
    childrenBuiltinFallback?: boolean;
    metadataRoutes: readonly MetadataFileRoute[];
    resolveConventionAtOrAbove: (depth: number) => HttpAccessFallbackConventionAt<TModule> | null;
  },
): HttpAccessFallbackMetadataPlanOptions<TModule> {
  const branches = options.parallelBranches ?? [];
  const primary = options.primaryParallelBranch ?? null;
  if (
    (branches.length === 0 && !primary) ||
    [...branches, ...(primary ? [primary] : [])].some((branch) => !branch.head.slotSegments)
  ) {
    return options;
  }
  // The branches at their forks: the sibling intercept's first, as `children`.
  const forkBranches = [...(primary ? [primary] : []), ...branches];
  const childrenIndex = primary ? 0 : -1;
  const routeSegments = options.routeSegments ?? [];
  const boundaryRouteSegments = options.boundaryRouteSegments ?? [];
  // A branch's not-found replaces the route's at its leaf (createHttpAccessFallbackPlan).
  const ownConvention = (branch: ActiveParallelRouteHeadInput<TModule>) =>
    options.errorConvention === "not-found" && options.branchNotFoundConventions !== false
      ? (branch.notFoundModule ?? null)
      : null;
  const routeConventionAt = (
    forkDepth: number,
  ): { module: TModule | null; treePosition: number | null } => {
    if (options.boundaryModule && boundaryRouteSegments.length <= forkDepth) {
      return { module: options.boundaryModule, treePosition: boundaryRouteSegments.length };
    }
    const convention = context.resolveConventionAtOrAbove(forkDepth);
    return convention ?? { module: null, treePosition: null };
  };
  const boundaryDefinesHead = () =>
    appPageConventionDefinesHead(
      options.boundaryModule,
      boundaryRouteSegments,
      context.metadataRoutes,
    );
  const leafConventionDefinesHead = (index: number) => {
    if (index === -1) return boundaryDefinesHead();
    const branch = forkBranches[index];
    const slotSegments = branch.head.slotSegments ?? [];
    const own = ownConvention(branch);
    if (own) {
      return appPageConventionDefinesHead(
        own,
        branch.notFoundSegments ?? slotSegments,
        context.metadataRoutes,
      );
    }
    const route = routeConventionAt(slotSegments.length - 1);
    return appPageConventionDefinesHead(
      route.module,
      routeSegments.slice(0, route.treePosition ?? 0),
      context.metadataRoutes,
    );
  };
  const depths = resolveAppPageParallelHeadBranches({
    childrenBuiltinFallback: context.childrenBuiltinFallback,
    layoutModules: options.layoutModules,
    layoutTreePositions: options.layoutTreePositions,
    leafConventionDefinesHead,
    metadataRoutes: context.metadataRoutes,
    pageModule: null,
    parallelRoutes: forkBranches.map((branch) => branch.head),
    routeSegments,
  });
  const slots = depths.slots.map((slot, index) => ({
    ...slot,
    branch: { ...slot.branch, index },
  }));
  const selected = selectAppPageParallelHead(
    childrenIndex === -1
      ? { ...depths.children, index: -1 }
      : { ...slots[childrenIndex].branch, isBuiltinFallback: false, index: -1 },
    slots.filter((_, index) => index !== childrenIndex),
  );
  if (selected.index === -1 && !primary) return { ...options, parallelBranches: [] };

  // A selected branch below a fork, a sibling intercept's as `children`
  // included, keeps the route's layouts down to that fork and the nearest
  // convention at or above it, as Next.js's walk carries its error layer.
  const branch = selected.index === -1 && primary ? primary : forkBranches[selected.index];
  const forkDepth = (branch.head.slotSegments ?? []).length - 1;
  const route = ownConvention(branch) ? null : routeConventionAt(forkDepth);
  return {
    ...options,
    ...(route
      ? {
          boundaryModule: route.module,
          boundaryParams:
            route.module && route.treePosition !== null
              ? resolveAppPageSegmentParams(routeSegments, route.treePosition, options.params)
              : {},
          boundaryRouteSegments: routeSegments.slice(0, route.treePosition ?? 0),
        }
      : {}),
    childrenLeaf: false,
    layoutModules: options.layoutModules.map((layoutModule, index) =>
      (options.layoutTreePositions?.[index] ?? 0) <= forkDepth ? layoutModule : null,
    ),
    parallelBranches: [branch],
    primaryParallelBranch: null,
  };
}

/** A route's HTTP access conventions, by folder and beside its layouts. */
type HttpAccessConventionRoute<TModule> = {
  forbiddens?: readonly (TModule | null | undefined)[] | null;
  layoutTreePositions?: readonly number[] | null;
  notFounds?: readonly (TModule | null | undefined)[] | null;
  segmentForbiddens?: readonly (TModule | null | undefined)[] | null;
  segmentForbiddenTreePositions?: readonly number[] | null;
  segmentNotFounds?: readonly (TModule | null | undefined)[] | null;
  segmentNotFoundTreePositions?: readonly number[] | null;
  segmentUnauthorizeds?: readonly (TModule | null | undefined)[] | null;
  segmentUnauthorizedTreePositions?: readonly number[] | null;
  unauthorizeds?: readonly (TModule | null | undefined)[] | null;
};

/**
 * The deepest convention for `statusCode` on the route's own folders at or
 * above `depth`, whether or not its folder has a layout, as Next.js's
 * metadata walk carries the nearest error layer down to a fork. Without
 * segment data, the conventions beside the route's layouts, then the root's.
 */
export function resolveHttpAccessConventionAtOrAbove<TModule>(
  route: HttpAccessConventionRoute<TModule> | null | undefined,
  statusCode: number,
  depth: number,
  rootModule: TModule | null | undefined,
): HttpAccessFallbackConventionAt<TModule> | null {
  const [modules, treePositions] =
    statusCode === 403
      ? [route?.segmentForbiddens, route?.segmentForbiddenTreePositions]
      : statusCode === 401
        ? [route?.segmentUnauthorizeds, route?.segmentUnauthorizedTreePositions]
        : [route?.segmentNotFounds, route?.segmentNotFoundTreePositions];
  const [conventionModules, conventionTreePositions] = treePositions
    ? [modules, treePositions]
    : [
        statusCode === 403
          ? route?.forbiddens
          : statusCode === 401
            ? route?.unauthorizeds
            : route?.notFounds,
        route?.layoutTreePositions,
      ];
  let deepest: HttpAccessFallbackConventionAt<TModule> | null = null;
  for (const [index, module] of (conventionModules ?? []).entries()) {
    const treePosition = conventionTreePositions?.[index];
    if (!module || treePosition === undefined || treePosition > depth) continue;
    if (!deepest || treePosition >= deepest.treePosition) deepest = { module, treePosition };
  }
  if (deepest) return deepest;
  // Segment data already holds the root folder's own conventions.
  return !treePositions && rootModule ? { module: rootModule, treePosition: 0 } : null;
}

/**
 * The branch heading the route, from a prepared head's
 * `selectedParallelRouteIndex` into `branches`, the branches of its
 * `parallelRoutes`: `null` for the route's own `children`, or, for a sibling
 * intercept's, which is `children` below its fork, that branch.
 */
export function resolveSelectedParallelHeadBranch<TBranch>(
  selectedParallelRouteIndex: number | undefined,
  branches: readonly TBranch[],
  childrenParallelRouteIndex: number | null | undefined,
): TBranch | null {
  const index =
    selectedParallelRouteIndex === undefined || selectedParallelRouteIndex === -1
      ? childrenParallelRouteIndex
      : selectedParallelRouteIndex;
  return index == null ? null : (branches[index] ?? null);
}

/**
 * The not-found head a route's own head falls back to when the branch
 * `selectedParallelBranch` heads it: `null` for `children`, or a slot's. Like
 * Next.js's resolveMetadataForBranch, it walks only that branch: the route's
 * layouts down to the slot's fork, the slot's own, and the deepest not-found
 * convention on that path at its leaf, including one in a folder without a
 * layout above the fork, as its walk carries the nearest `errorLayer` down.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/metadata-parallel.tsx
 */
export function createSelectedBranchNotFoundHeadPlanOptions<TModule extends AppPageHeadModule>(
  options: Parameters<typeof createRouteNotFoundHeadPlanOptions<TModule>>[0] & {
    selectedParallelBranch: ActiveParallelRouteHeadInput<TModule> | null;
  },
): HttpAccessFallbackMetadataPlanOptions<TModule> {
  const { route, selectedParallelBranch } = options;
  if (!selectedParallelBranch) {
    return { ...createRouteNotFoundHeadPlanOptions(options), parallelBranches: [] };
  }
  const slotSegments = selectedParallelBranch.head.slotSegments;
  let branchRoute = route;
  if (slotSegments) {
    // A slot's branch shares the route's folders down to its fork.
    const forkDepth = slotSegments.length - 1;
    const layoutTreePositions = route.layoutTreePositions ?? [];
    const notFound =
      route.notFound && (route.notFoundTreePosition ?? 0) <= forkDepth
        ? { module: route.notFound, treePosition: route.notFoundTreePosition ?? 0 }
        : resolveSegmentNotFoundAtOrAbove(route, forkDepth);
    branchRoute = {
      ...route,
      layouts: (route.layouts ?? []).filter(
        (_, index) => (layoutTreePositions[index] ?? 0) <= forkDepth,
      ),
      notFound: notFound?.module ?? null,
      notFoundTreePosition: notFound?.treePosition ?? null,
    };
  }
  return {
    ...createRouteNotFoundHeadPlanOptions({ ...options, route: branchRoute }),
    childrenLeaf: false,
    parallelBranches: [selectedParallelBranch],
    // A selected slot's branch leaves out a sibling intercept's, which is `children`.
    primaryParallelBranch: null,
  };
}

/**
 * The deepest not-found.tsx on the route's own folders at or above
 * `forkDepth`, whether or not its segment has a layout.
 */
function resolveSegmentNotFoundAtOrAbove<TModule extends AppPageHeadModule>(
  route: Pick<
    HttpAccessConventionRoute<TModule>,
    "segmentNotFounds" | "segmentNotFoundTreePositions"
  >,
  forkDepth: number,
): HttpAccessFallbackConventionAt<TModule> | null {
  let deepest: HttpAccessFallbackConventionAt<TModule> | null = null;
  for (const [index, module] of (route.segmentNotFounds ?? []).entries()) {
    const treePosition = route.segmentNotFoundTreePositions?.[index];
    if (!module || treePosition === undefined || treePosition > forkDepth) continue;
    if (!deepest || treePosition > deepest.treePosition) deepest = { module, treePosition };
  }
  return deepest;
}

/** A route head as the element builder resolves it, with each slot's outlet. */
type AppPageParallelSlotOutletsHead = {
  /** Each slot's own errors, by slot key. Rejects unsanitized. */
  slotOutlets?: Readonly<Record<string, Promise<null>>>;
};

/** A branch of the head's `parallelRoutes`, as the element builder has it. */
type AppPageParallelHeadBranchInput = {
  head: AppPageHeadParallelRoute<AppPageHeadModule>;
  slotKey?: string;
};

/** Each slot's own errors, from a prepared head's `slotErrors`, by its slot key. */
export function resolveParallelSlotOutlets(
  slotErrors: PreparedAppPageHead["slotErrors"],
  branches: readonly AppPageParallelHeadBranchInput[],
): Record<string, Promise<null>> {
  const slotOutlets: Record<string, Promise<null>> = {};
  slotErrors?.forEach((errors, index) => {
    const slotKey = branches[index]?.slotKey;
    if (slotKey !== undefined) slotOutlets[slotKey] = errors;
  });
  return slotOutlets;
}

/**
 * Throws a slot's own head errors inside the slot. Like Next.js's server, which
 * logs an outlet's error as Flight serializes it, it reports one in production
 * too, where the client only gets a sanitized digest that Flight's error
 * handler leaves unlogged.
 */
async function AppPageSlotMetadataOutlet(props: {
  head: AppPageRouteHeadRef<AppPageParallelSlotOutletsHead>;
  isProduction: boolean;
  slotKey: string;
}): Promise<null> {
  try {
    await resolveAppPageRouteHeadRef(props.head).slotOutlets?.[props.slotKey];
    return null;
  } catch (error) {
    if (!props.isProduction) throw error;
    if (!resolveAppPageSpecialError(error)) logRequestError("[vinext] Server render error:", error);
    throw sanitizeErrorForClient(error, "production");
  }
}
AppPageSlotMetadataOutlet.displayName = "Vinext.SlotMetadataOutlet";

/**
 * `overrides` with a metadata outlet for each slot of `branches` that renders
 * a page or its default.tsx, rendered beside it inside the slot's boundaries,
 * as Next.js's create-component-tree.tsx renders a MetadataOutlet in every
 * slot's page or `__DEFAULT__` segment with the flag. A slot its layout
 * doesn't render never throws it.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
 */
export function withParallelSlotMetadataOutlets<TModule extends AppPageModule>(
  overrides: Readonly<Record<string, AppPageSlotOverride<TModule>>> | null,
  options: {
    branches: readonly AppPageParallelHeadBranchInput[];
    head: AppPageRouteHeadRef<AppPageParallelSlotOutletsHead>;
    isProduction: boolean;
    streamGeneratedHead: boolean;
  },
): Readonly<Record<string, AppPageSlotOverride<TModule>>> | null {
  let merged: Record<string, AppPageSlotOverride<TModule>> | null = null;
  for (const { head, slotKey } of options.branches) {
    if (!slotKey || (!head.pageModule && !head.defaultModule)) continue;
    merged ??= { ...overrides };
    const existing = merged[slotKey];
    // An intercept's override already carries its own outlet.
    if (existing?.metadataOutlet) continue;
    const outlet = createElement(AppPageSlotMetadataOutlet, {
      head: options.head,
      isProduction: options.isProduction,
      slotKey,
    });
    merged[slotKey] = {
      ...existing,
      metadataOutlet: options.streamGeneratedHead
        ? createElement(Suspense, { fallback: null }, outlet)
        : outlet,
    };
  }
  return merged ?? overrides;
}

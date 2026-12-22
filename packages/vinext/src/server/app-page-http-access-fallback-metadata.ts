import {
  mergeViewport,
  resolveModuleViewport,
  type Metadata,
  type ResolvedViewport,
  type Viewport,
} from "vinext/shims/metadata";
import { isStaticGenerationAccessError } from "vinext/shims/internal/headers-state";
import { resolveAppPageParentHttpAccessBoundary, type AppPageParams } from "./app-page-boundary.js";
import { resolveAppPageSpecialError } from "./app-page-execution.js";
import {
  appPageConventionDefinesHead,
  getParallelRouteModules,
  getSlotPageSegments,
  placeAppPageSegmentFiles,
  resolveAppPageParallelHeadBranches,
  resolveSlotFileStartDepth,
  resolveOrderedAppPageMetadata,
  selectAppPageParallelHead,
  type ActiveParallelRouteHeadInput,
  type AppPageHeadModule,
  type AppPageMergedDirectories,
  type AppPageSegmentFileStep,
  type ApplyAppPageFileBasedMetadata,
  type OrderedAppPageMetadataSource,
} from "./app-page-head.js";
import { createAppMetadataModuleRoute } from "./app-metadata-tracing.js";
import { resolveAppPageBranchParams, resolveAppPageSegmentParams } from "./app-page-params.js";
import type { MetadataFileRoute } from "./metadata-routes.js";

type HttpAccessFallbackMetadataPlanOptions<TModule extends AppPageHeadModule = AppPageHeadModule> =
  {
    boundaryModule?: TModule | null;
    boundaryParams: AppPageParams;
    boundaryRouteSegments?: readonly string[] | null;
    /** Whether active branches may replace the fallback with their local not-found convention. */
    branchNotFoundConventions?: boolean;
    /** Whether the route's `children` closes a leaf; `false` for a slot's branch alone. */
    childrenLeaf?: boolean;
    errorConvention: "forbidden" | "not-found" | "unauthorized";
    layoutModules: readonly (TModule | null | undefined)[];
    layoutTreePositions?: readonly number[] | null;
    parallelBranches?: readonly ActiveParallelRouteHeadInput<TModule>[] | null;
    params: AppPageParams;
    primaryParallelBranch?: ActiveParallelRouteHeadInput<TModule> | null;
    routeSegments?: readonly string[] | null;
  };

type ResolveHttpAccessFallbackMetadataOptions<
  TModule extends AppPageHeadModule = AppPageHeadModule,
> = HttpAccessFallbackMetadataPlanOptions<TModule> & {
  applyFileBasedMetadata?: ApplyAppPageFileBasedMetadata;
  basePath?: string;
  fallbackOnFileMetadataError?: boolean;
  fileMetadataParams?: AppPageParams;
  fileMetadataRouteSegments?: readonly string[] | null;
  metadataRoutes: readonly MetadataFileRoute[];
  /** The route's pathname, which `./` metadata URLs and URL-object alternates resolve against. */
  pathname?: string;
  routePath: string;
  /** Configured next.config `trailingSlash`. */
  trailingSlash?: boolean;
};

/**
 * The branch a fallback leaf closes: `children`, with its page's directory,
 * a slot, with its slotSegments, or a slot showing its default, whose
 * branch has no files.
 */
type FallbackLeafBranch =
  | { kind: "children"; segments: readonly string[] }
  /** `pageSegments` are the folders from the slot root to its page. */
  | { kind: "slot"; segments: readonly string[]; pageSegments: readonly string[] }
  | { kind: "default" };

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

/**
 * Translate HTTP-access boundary semantics into the exact metadata source
 * order used by Next.js's loader-tree walk.
 *
 * The not-found convention is appended at every active leaf. A sibling
 * intercept is the primary leaf and therefore precedes the ordinary slot
 * branches; otherwise the convention also represents the primary page leaf.
 */
function createHttpAccessFallbackPlan<TModule extends AppPageHeadModule>(
  options: HttpAccessFallbackMetadataPlanOptions<TModule>,
  fallbackLeafMode: "final" | "snapshot",
): OrderedAppPageMetadataSource<TModule>[] {
  const routeSegments = options.routeSegments ?? [];
  // Each source's directory in the app tree, where the opengraph-image and
  // twitter-image files Next.js merges into a later `parent` are, and each
  // branch's start: the route's at the app root, a slot's just above its
  // `@name` folder (`slotSegments`), or higher when the branches before it
  // didn't merge every folder above that one.
  const plan: (
    | { kind: "branch"; params?: AppPageParams; slotSegments?: readonly string[] }
    | {
        directory: readonly string[] | null;
        kind: "source";
        source: OrderedAppPageMetadataSource<TModule>;
      }
    | {
        branch: FallbackLeafBranch;
        kind: "fallback-leaf";
        leafDirectory: readonly string[] | null;
      }
  )[] = [{ kind: "branch" }];

  for (const [index, layoutModule] of options.layoutModules.entries()) {
    if (!isPresent(layoutModule)) continue;

    const treePosition = options.layoutTreePositions?.[index] ?? 0;
    plan.push({
      directory: routeSegments.slice(0, treePosition),
      kind: "source",
      source: {
        includeWhenEmpty: true,
        module: layoutModule,
        moduleRoute: createAppMetadataModuleRoute(
          routeSegments.slice(0, treePosition),
          options.errorConvention,
        ),
        params: resolveAppPageSegmentParams(routeSegments, treePosition, options.params),
        routeSegments: routeSegments.slice(0, treePosition),
      },
    });
  }

  let activeBoundaryModule = options.boundaryModule;
  let activeBoundaryParams = options.boundaryParams;
  let activeBoundaryRouteSegments = options.boundaryRouteSegments ?? [];
  // The boundary's own directory in the app tree, whose image files every
  // leaf carries. A slot's not-found sits in the slot's branch, below its
  // `@name` folder, so its routeSegments alone don't place it.
  let activeBoundarySegments: readonly string[] = activeBoundaryRouteSegments;
  // A slot's convention fills its own directory's files with its own params,
  // whichever branch's leaf it is appended at.
  let activeBoundarySlotParams: AppPageParams | undefined;
  // A leaf stays in the branch it closes whichever convention fills it, so a
  // file image of the children branch never ranks after the slot's. The head
  // has no page items, so the leaf stands in for its branch's: that branch's
  // images merge just before it, and their metadataBase never comes from it.
  // Every leaf also carries the image files of the boundary's own directory,
  // as Next.js's errorMetadataItem does (see file-based-metadata).
  const createBoundarySource = (
    module: TModule,
    branch: FallbackLeafBranch,
  ): OrderedAppPageMetadataSource<TModule> => ({
    fallbackLeaf: branch.kind,
    includeWhenEmpty: true,
    module,
    moduleRoute: createAppMetadataModuleRoute(activeBoundaryRouteSegments, options.errorConvention),
    params: activeBoundaryParams,
    routeSegments: activeBoundaryRouteSegments,
    boundarySegments: activeBoundarySegments,
    ...(branch.kind === "default" ? {} : { leafBranchSegments: branch.segments }),
    ...(branch.kind === "slot" ? { slotPageSegments: branch.pageSegments } : {}),
  });
  // `leafDirectory` is the branch's leaf, whose directories Next.js walks
  // before the convention it appends there.
  const appendFallbackLeaf = (
    branch: FallbackLeafBranch,
    leafDirectory: readonly string[] | null,
  ) => {
    if (fallbackLeafMode === "final") {
      plan.push({ branch, kind: "fallback-leaf", leafDirectory });
      return;
    }
    if (!activeBoundaryModule) return;
    plan.push({
      directory: activeBoundarySegments,
      kind: "source",
      source: createBoundarySource(activeBoundaryModule, branch),
    });
  };

  if (!options.primaryParallelBranch && options.childrenLeaf !== false) {
    appendFallbackLeaf({ kind: "children", segments: routeSegments }, routeSegments);
  }

  const parallelBranches = [
    ...(options.primaryParallelBranch ? [options.primaryParallelBranch] : []),
    ...[...(options.parallelBranches ?? [])].sort(
      (left, right) => right.ownerTreePosition - left.ownerTreePosition,
    ),
  ];

  for (const branch of parallelBranches) {
    const parallelRoute = branch.head;
    const parallelParams = parallelRoute.params ?? options.params;
    const parallelRouteSegments = parallelRoute.routeSegments ?? routeSegments;
    const parallelModuleRoutePrefix = parallelRoute.moduleRoutePrefixSegments ?? [];
    const parallelModuleRouteSegments = parallelRoute.moduleRouteSegments ?? parallelRouteSegments;
    const slotPageSegments = getSlotPageSegments(parallelRoute, routeSegments);
    // An unmatched slot is Next.js's `__DEFAULT__` node, without the slot's
    // layouts, so they take no part in the fallback's head.
    const layoutModules = getParallelRouteModules(parallelRoute);
    const layoutTreePositions = parallelRoute.layoutTreePositions ?? [];
    const layoutParams = parallelRoute.layoutParams ?? [];
    // Without its place in the tree, none of the branch's directories is
    // known, and an unmatched slot's layouts merge no files.
    const slotSegments = parallelRoute.slotSegments ?? null;
    const placesFiles = slotSegments !== null && parallelRoute.pageModule != null;
    // A slot's files fill their URLs with its own params, as its page's.
    plan.push({
      kind: "branch",
      ...(slotSegments ? { params: parallelParams, slotSegments } : {}),
    });

    for (const [index, layoutModule] of layoutModules.entries()) {
      plan.push({
        directory: placesFiles ? (parallelRoute.layoutDirectories?.[index] ?? null) : null,
        kind: "source",
        source: {
          includeWhenEmpty: true,
          module: layoutModule,
          moduleRoute: createAppMetadataModuleRoute(
            [
              ...parallelModuleRoutePrefix,
              ...parallelModuleRouteSegments.slice(0, layoutTreePositions[index] ?? 0),
            ],
            options.errorConvention,
          ),
          params:
            layoutParams[index] ??
            resolveAppPageBranchParams(
              parallelRouteSegments,
              layoutTreePositions[index] ?? 0,
              parallelParams,
            ),
          routeSegments: parallelRouteSegments,
          // A slot's routeSegments are relative to it, so file-based metadata
          // places its sources by the slot's own place in the tree.
          ...(parallelRoute.slotSegments ? { slotSegments: parallelRoute.slotSegments } : {}),
          ...(slotPageSegments ? { slotPageSegments } : {}),
          ...(parallelRoute.slotTreePositions?.[index] === undefined
            ? {}
            : { slotTreePosition: parallelRoute.slotTreePositions[index] }),
        },
      });
    }
    if (options.branchNotFoundConventions !== false && branch.notFoundModule) {
      activeBoundaryModule = branch.notFoundModule;
      activeBoundaryParams = branch.notFoundParams ?? parallelParams;
      activeBoundaryRouteSegments = branch.notFoundModuleRouteSegments ?? [
        ...parallelModuleRoutePrefix,
        ...parallelModuleRouteSegments,
      ];
      activeBoundarySegments =
        branch.notFoundSegments ?? parallelRoute.slotSegments ?? activeBoundaryRouteSegments;
      activeBoundarySlotParams = slotSegments ? activeBoundaryParams : undefined;
    }
    // An unmatched slot renders its default.tsx as Next.js's `__DEFAULT__`
    // segment, without the slot directory's files, so its leaf ranks none.
    // A sibling intercept stands in for `children`.
    appendFallbackLeaf(
      !parallelRoute.pageModule
        ? { kind: "default" }
        : parallelRoute.slotSegments
          ? {
              kind: "slot",
              segments: parallelRoute.slotSegments,
              pageSegments: slotPageSegments ?? [],
            }
          : branch === options.primaryParallelBranch
            ? { kind: "children", segments: routeSegments }
            : { kind: "default" },
      placesFiles ? (parallelRoute.pageDirectory ?? null) : null,
    );
  }

  const sources: OrderedAppPageMetadataSource<TModule>[] = [];
  // One branch's sources, with where each merges its files.
  let run: {
    /** The params of the convention's own directory, when it is a slot's. */
    afterParams?: AppPageParams;
    source: OrderedAppPageMetadataSource<TModule>;
    step: AppPageSegmentFileStep;
  }[] = [];
  let startDepth = -1;
  // The directories the runs so far merged their files.
  let mergedDirectories: AppPageMergedDirectories = new Set();
  let runParams: AppPageParams | undefined;
  const placeRun = () => {
    const placed = placeAppPageSegmentFiles(
      run.map((entry) => entry.step),
      startDepth,
      mergedDirectories,
    );
    const { files } = placed;
    mergedDirectories = placed.merged;
    run.forEach(({ afterParams, source }, index) => {
      const sourceFiles = files[index];
      sources.push({
        ...source,
        ...(sourceFiles
          ? {
              files: {
                ...sourceFiles,
                ...(runParams ? { params: runParams } : {}),
                ...(afterParams ? { afterParams } : {}),
              },
            }
          : {}),
        // Every source of a slot's run, whichever convention fills its leaf.
        ...(runParams ? { slotFileParams: runParams } : {}),
      });
    });
    run = [];
  };
  for (const item of plan) {
    if (item.kind === "branch") {
      placeRun();
      startDepth = resolveSlotFileStartDepth(item.slotSegments, mergedDirectories);
      runParams = item.params;
    } else if (item.kind === "source") {
      run.push({ source: item.source, step: { directory: item.directory } });
    } else if (activeBoundaryModule) {
      // In final mode, every leaf appends the deepest convention on the walk.
      run.push({
        ...(activeBoundarySlotParams ? { afterParams: activeBoundarySlotParams } : {}),
        source: createBoundarySource(activeBoundaryModule, item.branch),
        step: {
          beforeDirectory: resolveFallbackLeafDirectory(item.leafDirectory, activeBoundarySegments),
          directory: activeBoundarySegments,
        },
      });
    } else if (item.leafDirectory) {
      // Without a convention, Next.js's walk still merges the leaf's
      // directories (collectMetadata pushes every segment's files), so a
      // later source's `parent` sees them: a source with no metadata of its
      // own carries them, as the page's segment would. It still closes its
      // branch in the final head, so an active slot's files stay in it.
      run.push({
        source: {
          fallbackLeaf: item.branch.kind,
          includeWhenEmpty: true,
          ...(item.branch.kind === "default" ? {} : { leafBranchSegments: item.branch.segments }),
          ...(item.branch.kind === "slot" ? { slotPageSegments: item.branch.pageSegments } : {}),
          module: {} as TModule,
          moduleRoute: createAppMetadataModuleRoute(item.leafDirectory, options.errorConvention),
          params: runParams ?? options.params,
          routeSegments: item.leafDirectory,
        },
        step: { beforeDirectory: item.leafDirectory, directory: item.leafDirectory },
      });
    }
  }
  placeRun();
  return sources;
}

/**
 * The directory down to which Next.js's walk merges files before a fallback
 * leaf: the branch's leaf, or the convention's own directory below it, which
 * the walk passes too. One below it through a `@slot` folder is in another
 * branch, such as a slot's convention appended at the route's leaf.
 */
function resolveFallbackLeafDirectory(
  leafDirectory: readonly string[] | null,
  boundaryDirectory: readonly string[] | null,
): readonly string[] | null {
  return leafDirectory &&
    boundaryDirectory &&
    boundaryDirectory.length > leafDirectory.length &&
    leafDirectory.every((segment, index) => boundaryDirectory[index] === segment) &&
    !boundaryDirectory.slice(leafDirectory.length).some((segment) => segment.startsWith("@"))
    ? boundaryDirectory
    : leafDirectory;
}

export function createHttpAccessFallbackMetadataPlan<TModule extends AppPageHeadModule>(
  options: HttpAccessFallbackMetadataPlanOptions<TModule>,
): OrderedAppPageMetadataSource<TModule>[] {
  return createHttpAccessFallbackPlan(options, "final");
}

export function resolveHttpAccessFallbackMetadata<TModule extends AppPageHeadModule>(
  options: ResolveHttpAccessFallbackMetadataOptions<TModule>,
): Promise<Metadata | null> {
  return resolveOrderedAppPageMetadata({
    applyFileBasedMetadata: options.applyFileBasedMetadata,
    basePath: options.basePath,
    fallbackOnFileMetadataError: options.fallbackOnFileMetadataError,
    fileMetadataParams: options.fileMetadataParams,
    fileMetadataRouteSegments: options.fileMetadataRouteSegments,
    metadataRoutes: options.metadataRoutes,
    params: options.params,
    pathname: options.pathname,
    routePath: options.routePath,
    routeSegments: options.routeSegments,
    sources: createHttpAccessFallbackMetadataPlan(options),
    trailingSlash: options.trailingSlash,
  });
}

type RouteNotFoundHeadPlanRoute<TModule extends AppPageHeadModule> = {
  layouts?: readonly (TModule | null | undefined)[];
  layoutTreePositions?: readonly number[] | null;
  notFound?: TModule | null;
  notFounds?: readonly (TModule | null | undefined)[] | null;
  notFoundTreePosition?: number | null;
  routeSegments?: readonly string[] | null;
  segmentNotFounds?: readonly (TModule | null | undefined)[] | null;
  segmentNotFoundTreePositions?: readonly number[] | null;
};

/**
 * The deepest not-found.tsx on the route's own folders at or above
 * `forkDepth`, whether or not its segment has a layout, as Next.js's walk
 * carries the nearest `errorLayer` down to a fork.
 */
function resolveSegmentNotFoundAtOrAbove<TModule extends AppPageHeadModule>(
  route: RouteNotFoundHeadPlanRoute<TModule>,
  forkDepth: number,
): { module: TModule; treePosition: number } | null {
  let deepest: { module: TModule; treePosition: number } | null = null;
  for (const [index, module] of (route.segmentNotFounds ?? []).entries()) {
    const treePosition = route.segmentNotFoundTreePositions?.[index];
    if (!module || treePosition === undefined || treePosition > forkDepth) continue;
    if (!deepest || treePosition > deepest.treePosition) deepest = { module, treePosition };
  }
  return deepest;
}

/**
 * The not-found head a route's own head falls back to. Like Next.js's
 * metadata tree, every HTTP access signal from generateMetadata() or
 * generateViewport() resolves through the not-found convention, whichever
 * signal the route's render threw.
 */
export function createRouteNotFoundHeadPlanOptions<TModule extends AppPageHeadModule>(options: {
  parallelBranches: readonly ActiveParallelRouteHeadInput<TModule>[];
  params: AppPageParams;
  primaryParallelBranch: ActiveParallelRouteHeadInput<TModule> | null;
  rootNotFoundModule?: TModule | null;
  route: RouteNotFoundHeadPlanRoute<TModule>;
  /**
   * With `experimental.parallelRouteMetadata`, the branch heading the route:
   * `null` for `children`, or a slot's. Like Next.js's resolveMetadataForBranch,
   * the not-found head then walks only that branch: the route's layouts down
   * to the slot's fork, the slot's own, and the deepest not-found convention
   * on that path at its leaf. Left out, every active branch takes part.
   */
  selectedParallelBranch?: ActiveParallelRouteHeadInput<TModule> | null;
}): HttpAccessFallbackMetadataPlanOptions<TModule> {
  const { route, selectedParallelBranch } = options;
  const routeSegments = route.routeSegments ?? [];
  const slotSegments = selectedParallelBranch?.head.slotSegments ?? null;
  // A slot's branch shares the route's folders down to its fork.
  const forkDepth = slotSegments ? slotSegments.length - 1 : null;
  const onBranch = (treePosition: number | null | undefined) =>
    forkDepth === null || (treePosition ?? 0) <= forkDepth;
  const layoutModules = (route.layouts ?? []).map((layoutModule, index) =>
    onBranch(route.layoutTreePositions?.[index]) ? layoutModule : null,
  );
  let boundaryModule = onBranch(route.notFoundTreePosition) ? (route.notFound ?? null) : null;
  let boundaryTreePosition = boundaryModule ? route.notFoundTreePosition : null;
  if (!boundaryModule && forkDepth !== null) {
    // The route's nearest not-found is below the slot's fork: the slot's
    // branch takes the deepest one on the folders it shares, layout or not.
    const segmentBoundary = resolveSegmentNotFoundAtOrAbove(route, forkDepth);
    if (segmentBoundary) {
      boundaryModule = segmentBoundary.module;
      boundaryTreePosition = segmentBoundary.treePosition;
    }
  }
  if (!boundaryModule) {
    const parentBoundary = resolveAppPageParentHttpAccessBoundary({
      layoutIndex:
        forkDepth === null
          ? layoutModules.length
          : (route.layoutTreePositions ?? []).filter((treePosition) => treePosition <= forkDepth)
              .length,
      // Segment data already holds the not-found files of the route's own
      // tree. The manifest's root file stands in only without it: with several
      // root layouts it can belong to another root layout's tree.
      rootNotFoundModule: route.segmentNotFoundTreePositions ? null : options.rootNotFoundModule,
      routeNotFoundModules: route.notFounds,
      statusCode: 404,
    });
    boundaryModule = parentBoundary.module;
    boundaryTreePosition =
      parentBoundary.layoutIndex === null
        ? null
        : route.layoutTreePositions?.[parentBoundary.layoutIndex];
  }
  return {
    boundaryModule,
    boundaryParams:
      boundaryModule && boundaryTreePosition != null
        ? resolveAppPageSegmentParams(routeSegments, boundaryTreePosition, options.params)
        : {},
    boundaryRouteSegments: routeSegments.slice(0, boundaryTreePosition ?? 0),
    errorConvention: "not-found",
    layoutModules,
    layoutTreePositions: route.layoutTreePositions,
    parallelBranches:
      selectedParallelBranch === undefined
        ? options.parallelBranches
        : selectedParallelBranch
          ? [selectedParallelBranch]
          : [],
    params: options.params,
    primaryParallelBranch: options.primaryParallelBranch,
    routeSegments: route.routeSegments ?? null,
    ...(selectedParallelBranch ? { childrenLeaf: false } : {}),
  };
}

/** An HTTP access convention module and its folder's depth in the route's tree. */
type HttpAccessFallbackConventionAt<TModule> = { module: TModule; treePosition: number };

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
 * route's layouts down to its fork.
 *
 * A sibling intercept's head, whose primary branch replaces `children`, and
 * branches without their place in the tree are left as they are.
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
  if (
    options.primaryParallelBranch ||
    branches.length === 0 ||
    branches.some((branch) => !branch.head.slotSegments)
  ) {
    return options;
  }
  const routeSegments = options.routeSegments ?? [];
  const boundaryRouteSegments = options.boundaryRouteSegments ?? [];
  // A slot's not-found replaces the route's at its leaf (createHttpAccessFallbackPlan).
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
  const leafConventionDefinesHead = (index: number) => {
    if (index === -1) {
      return appPageConventionDefinesHead(
        options.boundaryModule,
        boundaryRouteSegments,
        context.metadataRoutes,
      );
    }
    const branch = branches[index];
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
    parallelRoutes: branches.map((branch) => branch.head),
    routeSegments,
  });
  const selected = selectAppPageParallelHead(
    { ...depths.children, index: -1 },
    depths.slots.map((slot, index) => ({ ...slot, branch: { ...slot.branch, index } })),
  );
  if (selected.index === -1) return { ...options, parallelBranches: [] };

  const branch = branches[selected.index];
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
  };
}

/**
 * Settle each branch of a route's head on its own, as Next.js's MetadataTree
 * and ViewportTree do: an HTTP access signal from generateMetadata() keeps the
 * resolved viewport and resolves the metadata through the not-found
 * convention, and the same holds the other way round. Any other error leaves
 * that branch empty; the route's render reports it where it renders.
 *
 * A `dynamic = "error"` access error leaves its branch empty too, but
 * `accessError` keeps it, whether the route's head or the not-found head it
 * recovers through threw it: Next.js fails such a render even where its
 * metadata trees drop the error, so a fallback without the route's outlet
 * rethrows it.
 */
export function recoverAppPageRouteHead<TModule extends AppPageHeadModule>(
  head: { metadata: Promise<Metadata | null>; viewport: Promise<ResolvedViewport> },
  options: Omit<
    ResolveHttpAccessFallbackMetadataOptions<TModule>,
    keyof HttpAccessFallbackMetadataPlanOptions<TModule>
  > & {
    resolvePlanOptions: () => HttpAccessFallbackMetadataPlanOptions<TModule>;
  },
): {
  accessError: Promise<Error | null>;
  metadata: Promise<Metadata | null>;
  /** `null` when the branch failed: like Next.js's, the head then has no viewport tags. */
  viewport: Promise<Viewport | null>;
} {
  const { resolvePlanOptions, ...metadataOptions } = options;
  type Settled<T> = { accessError: Error | null; value: T };
  const settleEmpty = <T>(error: unknown, empty: T): Settled<T> => ({
    accessError: isStaticGenerationAccessError(error) ? error : null,
    value: empty,
  });
  const recover = <T>(
    branch: Promise<T>,
    recoverBranch: () => Promise<T>,
    empty: T,
  ): Promise<Settled<T>> =>
    branch.then(
      (value) => ({ accessError: null, value }),
      (error: unknown) =>
        resolveAppPageSpecialError(error)?.kind === "http-access-fallback"
          ? recoverBranch().then(
              (value) => ({ accessError: null, value }),
              (recoveryError: unknown) => settleEmpty(recoveryError, empty),
            )
          : settleEmpty(error, empty),
    );
  const metadata = recover<Metadata | null>(
    head.metadata,
    () => resolveHttpAccessFallbackMetadata({ ...metadataOptions, ...resolvePlanOptions() }),
    null,
  );
  // Next.js's Viewport renders null for a failed branch, not its defaults.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/metadata.tsx (createMetadataComponents)
  const viewport = recover<Viewport | null>(
    head.viewport,
    () => resolveHttpAccessFallbackViewport(resolvePlanOptions()),
    null,
  );
  return {
    accessError: Promise.all([metadata, viewport]).then(
      ([metadataResult, viewportResult]) =>
        metadataResult.accessError ?? viewportResult.accessError,
    ),
    metadata: metadata.then((result) => result.value),
    viewport: viewport.then((result) => result.value),
  };
}

export async function resolveHttpAccessFallbackViewport<TModule extends AppPageHeadModule>(
  options: HttpAccessFallbackMetadataPlanOptions<TModule>,
): Promise<ResolvedViewport> {
  let accumulatedViewport = Promise.resolve(mergeViewport([]));

  for (const source of createHttpAccessFallbackPlan(options, "snapshot")) {
    const parentForSource = accumulatedViewport;
    const viewportPromise = resolveModuleViewport(
      source.module,
      source.params,
      undefined,
      parentForSource,
    );
    void viewportPromise.catch(() => null);
    accumulatedViewport = Promise.all([parentForSource, viewportPromise]).then(
      ([parent, viewport]) => (viewport ? mergeViewport([parent, viewport]) : parent),
    );
    void accumulatedViewport.catch(() => null);
  }

  return accumulatedViewport;
}

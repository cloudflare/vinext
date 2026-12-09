import { toSlash } from "pathslash";
import {
  appRouteHasMainTreeLoadingBoundary,
  appRouteLayoutStaticParamsGroups,
  computeAppRouteStaticSiblings,
  convertSegmentsToRouteParts,
  type AppRoute,
} from "../routing/app-router.js";
import {
  findSlotPageDirectorySegments,
  findSlotPageTreePosition,
  interceptLayoutSlotModuleList,
  interceptLayoutSlotModulePaths,
} from "../routing/app-route-graph.js";
import { resolveShimRuntimeModule } from "./runtime-entry-module.js";
import { createMetadataRouteEntriesSource } from "../server/metadata-route-build-data.js";
import type { MetadataFileRoute } from "../server/metadata-routes.js";
import {
  resolveAppRouteBuildRuntime,
  type AppRouteRuntime,
  type ReadMdxEsm,
} from "../build/app-route-runtime.js";
import {
  isAppRouteRuntimeSharedModule,
  withAppRouteRuntime,
} from "../plugins/app-route-runtime.js";

type AppRscManifestCode = {
  imports: string[];
  importInitializers: string[];
  routeEntries: string[];
  metaRouteEntries: string[];
  generateStaticParamsEntries: string[];
  rootParamNameEntries: string[];
  rootNotFoundVar: string | null;
  rootForbiddenVar: string | null;
  rootUnauthorizedVar: string | null;
  rootLayoutVars: string[];
  /** Whether `app/layout` exists, rather than only route-group root layouts. */
  hasAppRootLayout: boolean;
  /** `app/not-found` when the app has no `app/layout`. */
  appNotFoundVar: string | null;
  globalErrorVar: string | null;
  /**
   * Path expression for the `app/global-not-found.{tsx,ts,js,jsx}` module
   * suitable for embedding in a generated `import()` call (already JSON-encoded
   * with platform path separators normalized). `null` when the user did not
   * define `global-not-found.tsx`.
   *
   * We intentionally do NOT register this module as a static `import * as`
   * in the manifest. Statically importing it puts global-not-found.tsx in
   * the same JS chunk as the root layout, which causes the CSS bundler to
   * concatenate their stylesheets into a single CSS file. The CSS minifier
   * (lightningcss) then drops overlapping declarations as dead code, so any
   * rule in global-not-found's CSS that the layout's CSS also defines gets
   * silently removed — breaking the cascade on route-miss 404s where only
   * global-not-found is supposed to render.
   *
   * By emitting a dynamic `import()` instead, the bundler gives
   * global-not-found.tsx its own chunk with its own CSS asset.
   *
   * @see Next.js test: test/e2e/app-dir/initial-css-order/initial-css-order.test.ts
   */
  globalNotFoundImportSpecifier: string | null;
};

type BuildAppRscManifestCodeOptions = {
  deferEagerImports?: boolean;
  routes: AppRoute[];
  /** Precomputed effective runtimes aligned with `routes`. */
  routeRuntimes?: readonly AppRouteRuntime[];
  /** Reads the ESM of `.mdx` segments when `routeRuntimes` isn't given. */
  readMdxEsm?: ReadMdxEsm | null;
  metadataRoutes?: MetadataFileRoute[];
  globalErrorPath?: string | null;
  /**
   * Optional `app/global-not-found.tsx` path. When present, route-miss 404s
   * render this module standalone (it provides its own <html>/<body>) instead
   * of wrapping the regular not-found boundary inside the root layout.
   * Mirrors Next.js 16's `experimental.globalNotFound` behavior.
   * @see https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx
   */
  globalNotFoundPath?: string | null;
  /** Optional `app/not-found.tsx` path, which renders without `app/layout`. */
  appNotFoundPath?: string | null;
  /**
   * Optional `app/layout.tsx` path. A route reveals it otherwise; an app with
   * no App page has none, but its route miss still renders in that layout.
   */
  appLayoutPath?: string | null;
  /** From experimental.explicitParallelRouteChildren; defaults to `true`, as in Next.js 16.4. */
  explicitParallelRouteChildren?: boolean;
};

/**
 * A slot sub-route whose `children` nothing matches renders Next.js's
 * built-in parallel route default, which calls notFound(), when that layout
 * has a `children` slot: always without
 * `experimental.explicitParallelRouteChildren`, and with it only when ordinary
 * route content declares `children`. Otherwise the layout has no `children`
 * slot at all, which the route marks as `omitted`.
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/webpack/loaders/next-app-loader/index.ts
 */
function withParallelRouteDefaultChildren(
  route: AppRoute,
  explicitParallelRouteChildren: boolean,
): AppRoute {
  const childrenSlot = route.childrenSlot;
  if (route.pagePath || !childrenSlot?.synthetic || childrenSlot.state !== "unmatched") {
    return route;
  }
  if (explicitParallelRouteChildren && !childrenSlot.declared) {
    return { ...route, childrenSlot: { ...childrenSlot, omitted: true } };
  }
  return { ...route, pagePath: resolveShimRuntimeModule("parallel-route-default") };
}

function findRootBoundaryRoute(routes: readonly AppRoute[]): AppRoute | undefined {
  return (
    routes.find((route) => route.pattern === "/") ??
    routes.find((route) => route.layouts.length > 0 && route.layoutTreePositions.length > 0)
  );
}

// Tree position 0 is the app directory itself.
function hasAppDirectoryLayout(route: AppRoute): boolean {
  return route.layouts.length > 0 && route.layoutTreePositions[0] === 0;
}

/**
 * `app/layout` when no route reveals it, as in an app with no App page. A
 * route miss there still renders `app/not-found` in it, as Next.js's
 * /_not-found page holds the app directory's layout whether or not any page
 * shares it.
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/webpack/loaders/next-app-loader/index.ts
 */
function unrevealedAppLayoutPath(
  routes: readonly AppRoute[],
  appLayoutPath: string | null | undefined,
): string | null {
  return routes.some(hasAppDirectoryLayout) ? null : (appLayoutPath ?? null);
}

/**
 * `app/not-found` in an app without `app/layout`. Next.js' /_not-found page
 * renders it in a default layout there, rather than any route group's root
 * layout.
 * https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/webpack/loaders/next-app-loader/index.ts
 */
export function appDirectoryNotFoundPath(
  routes: readonly AppRoute[],
  appNotFoundPath: string | null | undefined,
  appLayoutPath?: string | null,
): string | null {
  if (routes.some(hasAppDirectoryLayout) || appLayoutPath) return null;
  return appNotFoundPath ?? null;
}

// With app/layout, Next.js' /_not-found page holds only the app directory's
// own layout and boundaries, even when / sits in a route group with its own.
// https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/webpack/loaders/next-app-loader/index.ts
function rootRouteLayoutPaths(route: AppRoute | undefined): readonly string[] {
  if (!route) return [];
  if (route.pattern === "/" && !hasAppDirectoryLayout(route)) return route.layouts;

  const rootPosition = route.layoutTreePositions[0];
  return route.layouts.filter((_, index) => route.layoutTreePositions[index] === rootPosition);
}

function rootRouteBoundaryPath(
  route: AppRoute | undefined,
  boundaryPaths: readonly (string | null)[] | undefined,
  fallbackPath: string | null | undefined,
): string | null {
  if (!route) return null;
  // Boundary arrays are aligned with layouts, so the first entry is app/'s.
  if (hasAppDirectoryLayout(route)) return boundaryPaths?.[0] ?? null;
  if (route.pattern === "/") return fallbackPath ?? null;
  // Boundary arrays are ordered from the root layout outward by the route
  // scanner, so the first entry is the root boundary for non-root routes.
  return boundaryPaths?.[0] ?? fallbackPath ?? null;
}

/**
 * The root not-found, forbidden and unauthorized boundaries, which a route
 * without its own boundary falls back to. Without `app/layout`, a route group's
 * boundaries render only with its own routes, which list them.
 */
export function rootBoundaryFiles(routes: readonly AppRoute[]): string[] {
  if (!routes.some(hasAppDirectoryLayout)) return [];
  const rootRoute = findRootBoundaryRoute(routes);
  return [
    rootRouteBoundaryPath(rootRoute, rootRoute?.notFoundPaths, rootRoute?.notFoundPath),
    rootRouteBoundaryPath(rootRoute, rootRoute?.forbiddenPaths, rootRoute?.forbiddenPath),
    rootRouteBoundaryPath(rootRoute, rootRoute?.unauthorizedPaths, rootRoute?.unauthorizedPath),
  ].filter((file): file is string => file !== null);
}

/**
 * The files a render without a matched route shows (a route-miss 404, or a
 * forbidden or unauthorized boundary): the root layouts and root boundaries.
 * Without `app/layout`, that render is only the 404 of `app/not-found`.
 */
export function rootBoundaryRouteFiles(
  routes: readonly AppRoute[],
  appNotFoundPath: string | null | undefined,
  appLayoutPath?: string | null,
): string[] {
  if (!routes.some(hasAppDirectoryLayout)) {
    const layoutPath = unrevealedAppLayoutPath(routes, appLayoutPath);
    return [...(layoutPath ? [layoutPath] : []), ...(appNotFoundPath ? [appNotFoundPath] : [])];
  }
  return [...rootRouteLayoutPaths(findRootBoundaryRoute(routes)), ...rootBoundaryFiles(routes)];
}

/**
 * With `app/layout`, the files a route miss renders at any URL: the app
 * directory's layout and its not-found. Next.js's /_not-found entry holds
 * them, so their server actions run wherever a route miss renders; no route
 * pattern names an unmatched URL. Without `app/layout`, see
 * {@link appDirectoryNotFoundPath}.
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/webpack/loaders/next-app-loader/index.ts
 */
export function appLayoutRouteMissFiles(
  routes: readonly AppRoute[],
  unrevealed?: { appLayoutPath?: string | null; appNotFoundPath?: string | null },
): string[] {
  if (!routes.some(hasAppDirectoryLayout)) {
    const layoutPath = unrevealedAppLayoutPath(routes, unrevealed?.appLayoutPath);
    if (!layoutPath) return [];
    const notFoundPath = unrevealed?.appNotFoundPath;
    return [layoutPath, ...(notFoundPath ? [notFoundPath] : [])];
  }
  const rootRoute = findRootBoundaryRoute(routes);
  const notFoundPath = rootRouteBoundaryPath(
    rootRoute,
    rootRoute?.notFoundPaths,
    rootRoute?.notFoundPath,
  );
  return [...rootRouteLayoutPaths(rootRoute), ...(notFoundPath ? [notFoundPath] : [])];
}

type ImportAllocator = {
  getImportVar(filePath: string): string;
  /**
   * Emit a `const load_N = () => import(path)` lazy loader thunk for a module
   * that should be code-split out of the RSC entry's top-level evaluation
   * (page modules of static routes, and all route-handler modules). Returns the
   * loader variable name. Deduplicated independently of eager imports.
   *
   * With `runtime: "edge"`, the loader imports the Edge route's own copy of
   * the module (see plugins/app-route-runtime.ts).
   */
  getLazyLoaderVar(filePath: string, runtime?: AppRouteRuntime): string;
  importMap: ReadonlyMap<string, string>;
  imports: string[];
  importInitializers: string[];
};

function createImportAllocator(deferEagerImports: boolean): ImportAllocator {
  const imports: string[] = [];
  const importInitializers: string[] = [];
  const importMap = new Map<string, string>();
  const lazyMap = new Map<string, string>();
  let importIdx = 0;
  let lazyIdx = 0;

  return {
    importMap,
    imports,
    importInitializers,
    getImportVar(filePath) {
      const existing = importMap.get(filePath);
      if (existing) return existing;

      const varName = `mod_${importIdx++}`;
      const absPath = toSlash(filePath);
      if (deferEagerImports) {
        imports.push(`let ${varName};`);
        importInitializers.push(`${varName} = await import(${JSON.stringify(absPath)});`);
      } else {
        imports.push(`import * as ${varName} from ${JSON.stringify(absPath)};`);
      }
      importMap.set(filePath, varName);
      return varName;
    },
    getLazyLoaderVar(filePath, runtime) {
      // Framework modules (such as the parallel-route-default shim) keep one
      // identity in every runtime, as the runtime plugin keeps them canonical.
      const qualifiedRuntime =
        runtime === "edge" && !isAppRouteRuntimeSharedModule(filePath) ? runtime : undefined;
      const key = qualifiedRuntime ? `${qualifiedRuntime}:${filePath}` : filePath;
      const existing = lazyMap.get(key);
      if (existing) return existing;

      const varName = `load_${lazyIdx++}`;
      const absPath = qualifiedRuntime
        ? withAppRouteRuntime(toSlash(filePath), qualifiedRuntime)
        : toSlash(filePath);
      // `filePath` is a trusted filesystem-scan result (route.pagePath /
      // route.routePath), the same input and trust model as the eager
      // `import * as ${var} from ${JSON.stringify(absPath)}` in getImportVar
      // above. CodeQL flags the `import()` form as dynamic code construction,
      // but this is a build-time codegen template with a JSON-encoded absolute
      // path, not runtime-attacker-controlled input — a false positive.
      imports.push(`const ${varName} = () => import(${JSON.stringify(absPath)});`);
      lazyMap.set(key, varName);
      return varName;
    },
  };
}

function registerRouteModules(routes: AppRoute[], imports: ImportAllocator): void {
  for (const route of routes) {
    // All page modules are lazy-loaded so route modules — including dynamic
    // routes and routes nested under a dynamic segment — stay out of the RSC
    // entry's top-level evaluation. Their generateStaticParams (if any) is
    // reached via lazy `{ load }` sources in generateStaticParamsMap, resolved
    // on demand at prerender time.
    if (route.pagePath) imports.getLazyLoaderVar(route.pagePath);
    // Route handlers stay lazy. Dynamic handlers that export
    // generateStaticParams are reached through a lazy source in
    // generateStaticParamsMap, just like page modules.
    if (route.routePath) imports.getLazyLoaderVar(route.routePath);
    for (const layout of route.layouts) imports.getLazyLoaderVar(layout);
    for (const tmpl of route.templates) imports.getLazyLoaderVar(tmpl);
    if (route.loadingPath) imports.getLazyLoaderVar(route.loadingPath);
    for (const loadingPath of route.loadingPaths ?? []) {
      imports.getLazyLoaderVar(loadingPath);
    }
    if (route.errorPath) imports.getLazyLoaderVar(route.errorPath);
    if (route.layoutErrorPaths) {
      for (const ep of route.layoutErrorPaths) {
        if (ep) imports.getLazyLoaderVar(ep);
      }
    }
    if (route.errorPaths) {
      for (const ep of route.errorPaths) {
        imports.getLazyLoaderVar(ep);
      }
    }
    if (route.notFoundPath) imports.getLazyLoaderVar(route.notFoundPath);
    if (route.notFoundPaths) {
      for (const nfp of route.notFoundPaths) {
        if (nfp) imports.getLazyLoaderVar(nfp);
      }
    }
    if (route.forbiddenPath) imports.getLazyLoaderVar(route.forbiddenPath);
    if (route.forbiddenPaths) {
      for (const fp of route.forbiddenPaths) {
        if (fp) imports.getLazyLoaderVar(fp);
      }
    }
    if (route.unauthorizedPath) imports.getLazyLoaderVar(route.unauthorizedPath);
    if (route.unauthorizedPaths) {
      for (const up of route.unauthorizedPaths) {
        if (up) imports.getLazyLoaderVar(up);
      }
    }
    for (const boundaryPath of [
      ...(route.segmentNotFoundPaths ?? []),
      ...(route.segmentForbiddenPaths ?? []),
      ...(route.segmentUnauthorizedPaths ?? []),
    ]) {
      imports.getLazyLoaderVar(boundaryPath);
    }
    for (const slot of route.parallelSlots) {
      if (slot.pagePath) imports.getLazyLoaderVar(slot.pagePath);
      if (slot.defaultPath) imports.getLazyLoaderVar(slot.defaultPath);
      if (slot.layoutPath) imports.getLazyLoaderVar(slot.layoutPath);
      for (const layoutPath of slot.configLayoutPaths ?? []) {
        imports.getLazyLoaderVar(layoutPath);
      }
      for (const modulePath of interceptLayoutSlotModulePaths({
        layoutSlots: slot.configLayoutSlots,
      })) {
        imports.getLazyLoaderVar(modulePath);
      }
      if (slot.loadingPath) imports.getLazyLoaderVar(slot.loadingPath);
      for (const loadingPath of slot.loadingPaths ?? []) {
        imports.getLazyLoaderVar(loadingPath);
      }
      if (slot.errorPath) imports.getLazyLoaderVar(slot.errorPath);
      for (const errorPath of slot.errorPaths ?? []) {
        imports.getLazyLoaderVar(errorPath);
      }
      if (slot.notFoundPath) imports.getLazyLoaderVar(slot.notFoundPath);
      for (const notFoundPath of slot.notFoundPaths ?? []) {
        imports.getLazyLoaderVar(notFoundPath);
      }
      for (const ir of slot.interceptingRoutes) {
        imports.getLazyLoaderVar(ir.pagePath);
        if (ir.ownerDefaultPath) imports.getLazyLoaderVar(ir.ownerDefaultPath);
        if (ir.notFoundPath) imports.getLazyLoaderVar(ir.notFoundPath);
        for (const forbiddenPath of ir.forbiddenPaths ?? []) {
          imports.getLazyLoaderVar(forbiddenPath);
        }
        for (const unauthorizedPath of ir.unauthorizedPaths ?? []) {
          imports.getLazyLoaderVar(unauthorizedPath);
        }
        for (const errorPath of ir.errorPaths ?? []) {
          imports.getLazyLoaderVar(errorPath);
        }
        for (const notFoundPath of ir.notFoundPaths ?? []) {
          imports.getLazyLoaderVar(notFoundPath);
        }
        for (const layoutPath of ir.layoutPaths) {
          imports.getLazyLoaderVar(layoutPath);
        }
        for (const loadingPath of ir.loadingPaths ?? []) {
          imports.getLazyLoaderVar(loadingPath);
        }
        for (const modulePath of interceptLayoutSlotModulePaths(ir)) {
          imports.getLazyLoaderVar(modulePath);
        }
      }
    }
    for (const ir of route.siblingIntercepts ?? []) {
      // Lazy-load sibling intercept modules like slot intercept modules so
      // their CSS chunks stay isolated in production (#1738) without pulling
      // their layout chains into the entry's top-level evaluation.
      imports.getLazyLoaderVar(ir.pagePath);
      if (ir.notFoundPath) imports.getLazyLoaderVar(ir.notFoundPath);
      for (const forbiddenPath of ir.forbiddenPaths ?? []) {
        imports.getLazyLoaderVar(forbiddenPath);
      }
      for (const unauthorizedPath of ir.unauthorizedPaths ?? []) {
        imports.getLazyLoaderVar(unauthorizedPath);
      }
      for (const errorPath of ir.errorPaths ?? []) {
        imports.getLazyLoaderVar(errorPath);
      }
      for (const notFoundPath of ir.notFoundPaths ?? []) {
        imports.getLazyLoaderVar(notFoundPath);
      }
      for (const layoutPath of ir.layoutPaths) {
        imports.getLazyLoaderVar(layoutPath);
      }
      for (const loadingPath of ir.loadingPaths ?? []) {
        imports.getLazyLoaderVar(loadingPath);
      }
      for (const modulePath of interceptLayoutSlotModulePaths(ir)) {
        imports.getLazyLoaderVar(modulePath);
      }
    }
  }
}

function moduleArray(length: number): string {
  return `[${Array.from({ length }, () => "null").join(", ")}]`;
}

function lazyLoaderArray(
  filePaths: readonly (string | null | undefined)[],
  imports: ImportAllocator,
): string {
  return `[${filePaths.map((filePath) => (filePath ? imports.getLazyLoaderVar(filePath) : "null")).join(", ")}]`;
}

/**
 * The slots an intercepting route's layouts render beside its page: which
 * prop of each layout the page goes in, and for every other slot its layout
 * and its segments' count, with their modules flattened as
 * interceptLayoutSlotModuleList orders them (see InterceptLayoutSlot).
 */
function interceptLayoutSlotFields(
  ir: Pick<AppRoute["siblingIntercepts"][number], "layoutPageSlots" | "layoutSlots">,
  imports: ImportAllocator,
): string {
  return layoutSlotFields("interceptLayout", "InterceptLayout", ir, imports);
}

/**
 * The slots the layouts of a parallel slot's active branch hold, emitted as
 * interceptLayoutSlotFields emits an intercepting route's (see
 * resolveSlotConfigLayouts).
 */
function configLayoutSlotFields(
  slot: Pick<AppRoute["parallelSlots"][number], "configLayoutPageSlots" | "configLayoutSlots">,
  imports: ImportAllocator,
): string {
  return layoutSlotFields(
    "configLayout",
    "ConfigLayout",
    { layoutPageSlots: slot.configLayoutPageSlots, layoutSlots: slot.configLayoutSlots },
    imports,
  );
}

function layoutSlotFields(
  prefix: string,
  loaderPrefix: string,
  ir: Pick<AppRoute["siblingIntercepts"][number], "layoutPageSlots" | "layoutSlots">,
  imports: ImportAllocator,
): string {
  const slots = ir.layoutSlots ?? [];
  const modulePaths = interceptLayoutSlotModuleList(ir);
  return [
    `${prefix}PageSlots: ${JSON.stringify(ir.layoutPageSlots ?? [])}`,
    `${prefix}Slots: ${JSON.stringify(
      slots.map((slot) => ({
        isDefault: slot.isDefault,
        layoutIndex: slot.layoutIndex,
        name: slot.name,
        segmentCount: slot.segments.length,
      })),
    )}`,
    `${prefix}SlotModules: ${moduleArray(modulePaths.length)}`,
    `__load${loaderPrefix}SlotModules: ${lazyLoaderArray(modulePaths, imports)}`,
  ].join(", ");
}

function buildRouteEntries(
  routes: AppRoute[],
  allImports: ImportAllocator,
  routeRuntimes: readonly AppRouteRuntime[],
): string[] {
  return routes.map((route, routeIdx) => {
    // An Edge route loads its own runtime-qualified module graph, so its
    // layouts, page and boundaries (and everything they import) observe
    // `process.env.NEXT_RUNTIME === "edge"`, as in Next.js's separate Edge
    // bundle (cloudflare/vinext#2935). Node.js routes keep the canonical graph.
    const routeRuntime = routeRuntimes[routeIdx] ?? resolveAppRouteBuildRuntime(route);
    const imports: ImportAllocator =
      routeRuntime === "edge"
        ? {
            ...allImports,
            getLazyLoaderVar: (filePath) => allImports.getLazyLoaderVar(filePath, "edge"),
          }
        : allImports;
    // Pre-compute static-sibling segment names for the matched route's
    // dynamic URL levels. The client router uses this to decide if a cached
    // dynamic-route prefetch can be reused when navigating to a static
    // sibling URL (issue cloudflare/vinext#1525). Emitted only when there are
    // siblings so static routes get an empty literal and stay lean.
    const staticSiblings = route.isDynamic ? computeAppRouteStaticSiblings(routes, route) : [];
    // Root layouts also have eager namespace imports for route-miss boundary
    // rendering. Keep them in this positional loader array too so matched-route
    // hydration has one uniform path; for a Node.js route their dynamic import
    // resolves from the module cache after the eager import rather than
    // evaluating them twice. An Edge route evaluates its own copy.
    const layoutLoaders = lazyLoaderArray(route.layouts, imports);
    const templateLoaders = lazyLoaderArray(route.templates, imports);
    const loadingPaths = route.loadingPaths ?? [];
    const notFoundPaths = route.notFoundPaths ?? [];
    const forbiddenPaths = route.forbiddenPaths ?? [];
    const unauthorizedPaths = route.unauthorizedPaths ?? [];
    const notFoundLoaders = lazyLoaderArray(notFoundPaths, imports);
    const loadingLoaders = lazyLoaderArray(loadingPaths, imports);
    const forbiddenLoaders = lazyLoaderArray(forbiddenPaths, imports);
    const unauthorizedLoaders = lazyLoaderArray(unauthorizedPaths, imports);
    const siblingInterceptEntries = (route.siblingIntercepts ?? []).map(
      (ir) => `    {
      id: ${JSON.stringify(ir.id ?? null)},
      convention: ${JSON.stringify(ir.convention)},
      targetPattern: ${JSON.stringify(ir.targetPattern)},
      sourceMatchPattern: ${JSON.stringify(ir.sourceMatchPattern)},
      sourcePageSegments: ${JSON.stringify(ir.sourcePageSegments)},
      slotId: ${JSON.stringify(ir.slotId ?? null)},
      interceptLayouts: ${moduleArray(ir.layoutPaths.length)},
      __loadInterceptLayouts: ${lazyLoaderArray(ir.layoutPaths, imports)},
      interceptLayoutSegments: ${JSON.stringify(ir.layoutSegments ?? [])},
      ${interceptLayoutSlotFields(ir, imports)},
      interceptBranchSegments: ${JSON.stringify(ir.branchSegments ?? [])},
      interceptLoadings: ${moduleArray(ir.loadingPaths?.length ?? 0)},
      __loadInterceptLoadings: ${lazyLoaderArray(ir.loadingPaths ?? [], imports)},
      interceptLoadingTreePositions: ${JSON.stringify(ir.loadingTreePositions ?? [])},
      interceptNotFoundBranchSegments: ${JSON.stringify(ir.notFoundBranchSegments ?? ir.branchSegments ?? [])},
      interceptNotFounds: ${moduleArray(ir.notFoundPaths?.length ?? 0)},
      __loadInterceptNotFounds: ${lazyLoaderArray(ir.notFoundPaths ?? [], imports)},
      interceptNotFoundTreePositions: ${JSON.stringify(ir.notFoundTreePositions ?? [])},
      page: null,
      __pageLoader: ${imports.getLazyLoaderVar(ir.pagePath)},
      notFound: null,
      __loadNotFound: ${ir.notFoundPath ? imports.getLazyLoaderVar(ir.notFoundPath) : "null"},
      notFoundTreePosition: ${ir.notFoundTreePosition ?? "null"},
      interceptForbiddens: ${moduleArray(ir.forbiddenPaths?.length ?? 0)},
      __loadInterceptForbiddens: ${lazyLoaderArray(ir.forbiddenPaths ?? [], imports)},
      interceptForbiddenTreePositions: ${JSON.stringify(ir.forbiddenTreePositions ?? [])},
      interceptUnauthorizeds: ${moduleArray(ir.unauthorizedPaths?.length ?? 0)},
      __loadInterceptUnauthorizeds: ${lazyLoaderArray(ir.unauthorizedPaths ?? [], imports)},
      interceptUnauthorizedTreePositions: ${JSON.stringify(ir.unauthorizedTreePositions ?? [])},
      interceptErrors: ${moduleArray(ir.errorPaths?.length ?? 0)},
      __loadInterceptErrors: ${lazyLoaderArray(ir.errorPaths ?? [], imports)},
      interceptErrorTreePositions: ${JSON.stringify(ir.errorTreePositions ?? [])},
      params: ${JSON.stringify(ir.params)},
    }`,
    );
    const slotEntries = route.parallelSlots.map((slot) => {
      const interceptEntries = slot.interceptingRoutes.map(
        (ir) => `        {
          convention: ${JSON.stringify(ir.convention)},
          targetPattern: ${JSON.stringify(ir.targetPattern)},
          sourceMatchPattern: ${JSON.stringify(ir.sourceMatchPattern)},
          sourcePageSegments: ${JSON.stringify(ir.sourcePageSegments)},
          interceptLayouts: ${moduleArray(ir.layoutPaths.length)},
          __loadInterceptLayouts: ${lazyLoaderArray(ir.layoutPaths, imports)},
          interceptLayoutSegments: ${JSON.stringify(ir.layoutSegments ?? [])},
          ${interceptLayoutSlotFields(ir, imports)},
          interceptBranchChildren: ${JSON.stringify(ir.branchChildren ?? [])},
          interceptBranchSegments: ${JSON.stringify(ir.branchSegments ?? [])},
          interceptLoadings: ${moduleArray(ir.loadingPaths?.length ?? 0)},
          __loadInterceptLoadings: ${lazyLoaderArray(ir.loadingPaths ?? [], imports)},
          interceptLoadingTreePositions: ${JSON.stringify(ir.loadingTreePositions ?? [])},
          interceptNotFoundBranchSegments: ${JSON.stringify(ir.notFoundBranchSegments ?? ir.branchSegments ?? [])},
          interceptNotFounds: ${moduleArray(ir.notFoundPaths?.length ?? 0)},
          __loadInterceptNotFounds: ${lazyLoaderArray(ir.notFoundPaths ?? [], imports)},
          interceptNotFoundTreePositions: ${JSON.stringify(ir.notFoundTreePositions ?? [])},
          page: null,
          __pageLoader: ${imports.getLazyLoaderVar(ir.pagePath)},
          ownerDefault: null,
          __loadOwnerDefault: ${ir.ownerDefaultPath ? imports.getLazyLoaderVar(ir.ownerDefaultPath) : "null"},
          notFound: null,
          __loadNotFound: ${ir.notFoundPath ? imports.getLazyLoaderVar(ir.notFoundPath) : "null"},
          notFoundTreePosition: ${ir.notFoundTreePosition ?? "null"},
          interceptForbiddens: ${moduleArray(ir.forbiddenPaths?.length ?? 0)},
          __loadInterceptForbiddens: ${lazyLoaderArray(ir.forbiddenPaths ?? [], imports)},
          interceptForbiddenTreePositions: ${JSON.stringify(ir.forbiddenTreePositions ?? [])},
          interceptUnauthorizeds: ${moduleArray(ir.unauthorizedPaths?.length ?? 0)},
          __loadInterceptUnauthorizeds: ${lazyLoaderArray(ir.unauthorizedPaths ?? [], imports)},
          interceptUnauthorizedTreePositions: ${JSON.stringify(ir.unauthorizedTreePositions ?? [])},
          interceptErrors: ${moduleArray(ir.errorPaths?.length ?? 0)},
          __loadInterceptErrors: ${lazyLoaderArray(ir.errorPaths ?? [], imports)},
          interceptErrorTreePositions: ${JSON.stringify(ir.errorTreePositions ?? [])},
          params: ${JSON.stringify(ir.params)},
        }`,
      );
      return `      ${JSON.stringify(slot.key)}: {
        id: ${JSON.stringify(slot.id ?? null)},
        name: ${JSON.stringify(slot.name)},
        ownerTreePosition: ${slot.ownerTreePosition ?? "null"},
        page: null,
        __loadPage: ${slot.pagePath ? imports.getLazyLoaderVar(slot.pagePath) : "null"},
        default: null,
        __loadDefault: ${slot.defaultPath ? imports.getLazyLoaderVar(slot.defaultPath) : "null"},
        layout: null,
        __loadLayout: ${slot.layoutPath ? imports.getLazyLoaderVar(slot.layoutPath) : "null"},
        configLayouts: ${moduleArray(slot.configLayoutPaths?.length ?? 0)},
        __loadConfigLayouts: ${lazyLoaderArray(slot.configLayoutPaths ?? [], imports)},
        configLayoutTreePositions: ${JSON.stringify(slot.configLayoutTreePositions ?? [])},
        ${configLayoutSlotFields(slot, imports)},
        pageTreePosition: ${findSlotPageTreePosition(slot) ?? "null"},
        pageDirectorySegments: ${JSON.stringify(findSlotPageDirectorySegments(slot))},
        loading: null,
        __loadLoading: ${slot.loadingPath ? imports.getLazyLoaderVar(slot.loadingPath) : "null"},
        loadings: ${moduleArray(slot.loadingPaths?.length ?? 0)},
        __loadLoadings: ${lazyLoaderArray(slot.loadingPaths ?? [], imports)},
        loadingTreePositions: ${JSON.stringify(slot.loadingTreePositions ?? [])},
        error: null,
        __loadError: ${slot.errorPath ? imports.getLazyLoaderVar(slot.errorPath) : "null"},
        errors: ${moduleArray(slot.errorPaths?.length ?? 0)},
        __loadErrors: ${lazyLoaderArray(slot.errorPaths ?? [], imports)},
        errorTreePositions: ${JSON.stringify(slot.errorTreePositions ?? [])},
        notFound: null,
        __loadNotFound: ${slot.notFoundPath ? imports.getLazyLoaderVar(slot.notFoundPath) : "null"},
        notFoundTreePosition: ${slot.notFoundTreePosition ?? "null"},
        notFounds: ${moduleArray(slot.notFoundPaths?.length ?? 0)},
        __loadNotFounds: ${lazyLoaderArray(slot.notFoundPaths ?? [], imports)},
        notFoundTreePositions: ${JSON.stringify(slot.notFoundTreePositions ?? [])},
        layoutIndex: ${slot.layoutIndex},
        routeSegments: ${JSON.stringify(slot.routeSegments)},
        slotPatternParts: ${slot.slotPatternParts ? JSON.stringify(slot.slotPatternParts) : "null"},
        slotParamNames: ${slot.slotParamNames ? JSON.stringify(slot.slotParamNames) : "null"},
        intercepts: [
${interceptEntries.join(",\n")}
        ],
      }`;
    });
    const layoutErrorPaths = route.layoutErrorPaths ?? [];
    const segmentNotFoundPaths = route.segmentNotFoundPaths ?? [];
    const segmentForbiddenPaths = route.segmentForbiddenPaths ?? [];
    const segmentUnauthorizedPaths = route.segmentUnauthorizedPaths ?? [];
    const errorPaths = route.errorPaths ?? [];
    const layoutErrorLoaders = lazyLoaderArray(layoutErrorPaths, imports);
    const errorLoaders = lazyLoaderArray(errorPaths, imports);
    // Page and route handler are always lazy-loaded; hydrated onto route.page /
    // route.routeHandler by ensureAppRouteModulesLoaded before any read.
    const loadPageField = route.pagePath ? imports.getLazyLoaderVar(route.pagePath) : "null";
    const loadRouteHandlerField = route.routePath
      ? imports.getLazyLoaderVar(route.routePath)
      : "null";
    return `  {
    canUseCanonicalLoadingShell: ${appRouteHasMainTreeLoadingBoundary(route)},
    ids: ${JSON.stringify(route.ids ?? null)},
    pattern: ${JSON.stringify(route.pattern)},
    patternParts: ${JSON.stringify(route.patternParts)},
    isDynamic: ${route.isDynamic},
    params: ${JSON.stringify(route.params)},
    staticSiblings: ${JSON.stringify(staticSiblings)},
    rootParamNames: ${JSON.stringify(route.rootParamNames ?? [])},
    page: null,
    __loadPage: ${loadPageField},
    routeHandler: null,
    __loadRouteHandler: ${loadRouteHandlerField},
    layouts: ${moduleArray(route.layouts.length)},
    __loadLayouts: ${layoutLoaders},
    routeSegments: ${JSON.stringify(route.routeSegments)},
    childrenRouteSegments: ${JSON.stringify(route.childrenRouteSegments ?? null)},
    templateTreePositions: ${JSON.stringify(route.templateTreePositions)},
    layoutTreePositions: ${JSON.stringify(route.layoutTreePositions)},
    templates: ${moduleArray(route.templates.length)},
    __loadTemplates: ${templateLoaders},
    loadings: ${moduleArray(loadingPaths.length)},
    __loadLoadings: ${loadingLoaders},
    loadingTreePositions: ${JSON.stringify(route.loadingTreePositions ?? null)},
    errors: ${moduleArray(layoutErrorPaths.length)},
    __loadErrors: ${layoutErrorLoaders},
    errorPaths: ${moduleArray(errorPaths.length)},
    __loadErrorPaths: ${errorLoaders},
    errorTreePositions: ${JSON.stringify(route.errorTreePositions ?? null)},
    slots: {
${slotEntries.join(",\n")}
    },
    childrenSlot: ${JSON.stringify(route.childrenSlot ?? null)},
    siblingIntercepts: [
${siblingInterceptEntries.join(",\n")}
    ],
    loading: null,
    __loadLoading: ${route.loadingPath ? imports.getLazyLoaderVar(route.loadingPath) : "null"},
    error: null,
    __loadError: ${route.errorPath ? imports.getLazyLoaderVar(route.errorPath) : "null"},
    notFound: null,
    __loadNotFound: ${route.notFoundPath ? imports.getLazyLoaderVar(route.notFoundPath) : "null"},
    notFoundTreePosition: ${route.notFoundTreePosition ?? "null"},
    notFounds: ${moduleArray(notFoundPaths.length)},
    __loadNotFounds: ${notFoundLoaders},
    forbidden: null,
    __loadForbidden: ${route.forbiddenPath ? imports.getLazyLoaderVar(route.forbiddenPath) : "null"},
    forbiddenTreePosition: ${route.forbiddenTreePosition ?? "null"},
    forbiddens: ${moduleArray(forbiddenPaths.length)},
    __loadForbiddens: ${forbiddenLoaders},
    unauthorized: null,
    __loadUnauthorized: ${route.unauthorizedPath ? imports.getLazyLoaderVar(route.unauthorizedPath) : "null"},
    unauthorizedTreePosition: ${route.unauthorizedTreePosition ?? "null"},
    unauthorizeds: ${moduleArray(unauthorizedPaths.length)},
    __loadUnauthorizeds: ${unauthorizedLoaders},
    segmentNotFounds: ${moduleArray(segmentNotFoundPaths.length)},
    __loadSegmentNotFounds: ${lazyLoaderArray(segmentNotFoundPaths, imports)},
    segmentNotFoundTreePositions: ${JSON.stringify(route.segmentNotFoundTreePositions ?? [])},
    segmentForbiddens: ${moduleArray(segmentForbiddenPaths.length)},
    __loadSegmentForbiddens: ${lazyLoaderArray(segmentForbiddenPaths, imports)},
    segmentForbiddenTreePositions: ${JSON.stringify(route.segmentForbiddenTreePositions ?? [])},
    segmentUnauthorizeds: ${moduleArray(segmentUnauthorizedPaths.length)},
    __loadSegmentUnauthorizeds: ${lazyLoaderArray(segmentUnauthorizedPaths, imports)},
    segmentUnauthorizedTreePositions: ${JSON.stringify(route.segmentUnauthorizedTreePositions ?? [])},
  }`;
  });
}

type RoutePatternPrefix = {
  pattern: string;
  paramNames: string[];
};

function createRoutePatternPrefix(
  routeSegments: readonly string[],
  treePosition: number,
): RoutePatternPrefix | null {
  // treePosition is always non-negative (represents tree depth).
  const limit = Math.min(treePosition, routeSegments.length);
  const converted = convertSegmentsToRouteParts(routeSegments.slice(0, limit));
  if (!converted) return null;

  return {
    pattern: converted.urlSegments.length === 0 ? "/" : `/${converted.urlSegments.join("/")}`,
    paramNames: converted.params,
  };
}

function appendStaticParamSource(
  sourcesByPattern: Map<string, string[]>,
  pattern: string | null,
  sourceVar: string,
): void {
  if (!pattern || pattern === "/" || !pattern.includes(":")) return;
  const sources = sourcesByPattern.get(pattern) ?? [];
  // ImportAllocator is path-stable, so the generated member expression is a
  // deterministic key for deduping the same module across inherited routes.
  if (!sources.includes(sourceVar)) sources.push(sourceVar);
  sourcesByPattern.set(pattern, sources);
}

function buildRootParamNamesByPattern(routes: AppRoute[]): Map<string, string[]> {
  const namesByPattern = new Map<string, string[]>();

  function append(
    pattern: string | null,
    rootParamNames: readonly string[] | undefined,
    paramNames: readonly string[],
  ): void {
    if (!pattern || pattern === "/" || !pattern.includes(":")) return;
    const patternParams = new Set(paramNames);
    const names = (rootParamNames ?? []).filter((name) => patternParams.has(name));
    if (names.length === 0) return;

    const existing = namesByPattern.get(pattern) ?? [];
    for (const name of names) {
      if (!existing.includes(name)) existing.push(name);
    }
    namesByPattern.set(pattern, existing);
  }

  for (const route of routes) {
    if (!route.isDynamic) continue;
    append(route.pattern, route.rootParamNames, route.params);
    for (const treePosition of route.layoutTreePositions) {
      const prefix = createRoutePatternPrefix(route.routeSegments, treePosition);
      append(prefix?.pattern ?? null, route.rootParamNames, prefix?.paramNames ?? []);
    }
  }

  return namesByPattern;
}

function buildGenerateStaticParamsEntries(
  routes: AppRoute[],
  imports: ImportAllocator,
  namesByPattern: Map<string, string[]>,
): string[] {
  const sourcesByPattern = new Map<string, string[]>();
  // A route's params come only from its own tree: never from the page at a
  // prefix, which belongs to a sibling route, nor from another route group's
  // layout there. Key each layout alone, by its directory, for deeper routes.
  const layoutGroupsByKey = new Map<string, { pattern: string; sources: string[] }>();
  const layoutSource = (layoutPath: string) => `{ load: ${imports.getLazyLoaderVar(layoutPath)} }`;

  for (const route of routes) {
    if (!route.isDynamic) continue;

    const layoutGroups = appRouteLayoutStaticParamsGroups(route);
    for (const group of layoutGroups) {
      if (group.pattern === route.pattern) {
        appendStaticParamSource(sourcesByPattern, route.pattern, layoutSource(group.layoutPath));
      }
      if (layoutGroupsByKey.has(group.key)) continue;
      layoutGroupsByKey.set(group.key, {
        pattern: group.pattern,
        sources: [layoutSource(group.layoutPath)],
      });
    }

    if (route.pagePath) {
      // Page modules are lazy; the resolver imports them on demand at prerender
      // time and reads `.generateStaticParams` then (see
      // createAppPrerenderStaticParamsResolver).
      appendStaticParamSource(
        sourcesByPattern,
        route.pattern,
        `{ load: ${imports.getLazyLoaderVar(route.pagePath)} }`,
      );
    }
    if (!route.pagePath && route.routePath) {
      // Next.js permits dynamic Route Handlers to enumerate their concrete
      // cache identities with generateStaticParams.
      appendStaticParamSource(
        sourcesByPattern,
        route.pattern,
        `{ load: ${imports.getLazyLoaderVar(route.routePath)} }`,
      );
    }
  }

  const entry = (key: string, pattern: string, sources: string[]): string => {
    const rootParamNames = namesByPattern.get(pattern) ?? [];
    return `  ${JSON.stringify(key)}: __createAppPrerenderStaticParamsResolver([${sources.join(
      ", ",
    )}], ${JSON.stringify(rootParamNames)}),`;
  };
  return [
    ...Array.from(sourcesByPattern, ([pattern, sources]) => entry(pattern, pattern, sources)),
    ...Array.from(layoutGroupsByKey, ([key, group]) => entry(key, group.pattern, group.sources)),
  ];
}

function buildRootParamNameEntries(namesByPattern: Map<string, string[]>): string[] {
  return Array.from(namesByPattern.entries()).map(
    ([pattern, names]) => `  ${JSON.stringify(pattern)}: ${JSON.stringify(names)},`,
  );
}

export function buildAppRscManifestCode(
  options: BuildAppRscManifestCodeOptions,
): AppRscManifestCode {
  const imports = createImportAllocator(options.deferEagerImports === true);
  const metadataRoutes = options.metadataRoutes ?? [];
  const explicitParallelRouteChildren = options.explicitParallelRouteChildren !== false;
  const routes = options.routes.map((route) =>
    withParallelRouteDefaultChildren(route, explicitParallelRouteChildren),
  );

  registerRouteModules(routes, imports);
  const routeEntries = buildRouteEntries(
    routes,
    imports,
    options.routeRuntimes ??
      routes.map((route) => resolveAppRouteBuildRuntime(route, options.readMdxEsm)),
  );

  const rootRoute = findRootBoundaryRoute(routes);
  const rootNotFoundPath = rootRouteBoundaryPath(
    rootRoute,
    rootRoute?.notFoundPaths,
    rootRoute?.notFoundPath,
  );
  const rootForbiddenPath = rootRouteBoundaryPath(
    rootRoute,
    rootRoute?.forbiddenPaths,
    rootRoute?.forbiddenPath,
  );
  const rootUnauthorizedPath = rootRouteBoundaryPath(
    rootRoute,
    rootRoute?.unauthorizedPaths,
    rootRoute?.unauthorizedPath,
  );
  // No route reveals app/layout, so app/not-found is its root not-found.
  const appLayoutPath = unrevealedAppLayoutPath(routes, options.appLayoutPath);
  const rootNotFoundFile =
    rootNotFoundPath ?? (appLayoutPath ? (options.appNotFoundPath ?? null) : null);
  const rootNotFoundVar = rootNotFoundFile ? imports.getImportVar(rootNotFoundFile) : null;
  const rootForbiddenVar = rootForbiddenPath ? imports.getImportVar(rootForbiddenPath) : null;
  const rootUnauthorizedVar = rootUnauthorizedPath
    ? imports.getImportVar(rootUnauthorizedPath)
    : null;
  const rootLayoutVars = (appLayoutPath ? [appLayoutPath] : rootRouteLayoutPaths(rootRoute)).map(
    (layoutPath) => imports.getImportVar(layoutPath),
  );
  const hasAppRootLayout = routes.some(hasAppDirectoryLayout) || appLayoutPath !== null;
  const appNotFoundPath = appDirectoryNotFoundPath(
    routes,
    options.appNotFoundPath,
    options.appLayoutPath,
  );
  const appNotFoundVar = appNotFoundPath ? imports.getImportVar(appNotFoundPath) : null;
  const globalErrorVar = options.globalErrorPath
    ? imports.getImportVar(options.globalErrorPath)
    : null;
  // Intentionally NOT registered as a static `import * as` — see the docstring
  // on `AppRscManifestCode.globalNotFoundImportSpecifier` for the chunk/CSS
  // isolation rationale. We emit a dynamic `import()` from the entry instead.
  const globalNotFoundImportSpecifier = options.globalNotFoundPath
    ? JSON.stringify(toSlash(options.globalNotFoundPath))
    : null;

  const dynamicMetadataRoutes = metadataRoutes.filter((r) => r.isDynamic);
  for (const route of dynamicMetadataRoutes) {
    imports.getImportVar(route.filePath);
  }

  const namesByPattern = buildRootParamNamesByPattern(routes);

  return {
    imports: imports.imports,
    importInitializers: imports.importInitializers,
    routeEntries,
    metaRouteEntries: createMetadataRouteEntriesSource(metadataRoutes, imports.importMap),
    generateStaticParamsEntries: buildGenerateStaticParamsEntries(routes, imports, namesByPattern),
    rootParamNameEntries: buildRootParamNameEntries(namesByPattern),
    rootNotFoundVar,
    rootForbiddenVar,
    rootUnauthorizedVar,
    rootLayoutVars,
    hasAppRootLayout,
    appNotFoundVar,
    globalErrorVar,
    globalNotFoundImportSpecifier,
  };
}

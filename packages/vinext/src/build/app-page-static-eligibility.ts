import fs from "node:fs";
import path from "pathslash";
import type { AppRoute } from "../routing/app-router.js";
import {
  collectAppPageStaticGenerationRuntimes,
  collectAppPageStaticParamsWalkSegments,
  hasAppPageGenerateStaticParamsAtLastDynamicSegment,
  isAppPageStaticEligible,
  isEdgeRuntime,
  lastDynamicSegmentHasGenerateStaticParams,
  resolveAppPageSegmentConfig,
  resolveAppPageStaticGenerationRuntime,
} from "../server/app-segment-config.js";
import {
  createEnsureStaticTree,
  EnsureStaticLevel,
  readEnsureStaticFromSource,
  resolveEnsureStaticLevel,
} from "../server/app-ensure-static.js";
import {
  extractExportConstBoolean,
  extractExportConstNumber,
  extractExportConstString,
  extractInstantPrefetchConfig,
  hasPartialPrefetchingConfig,
  hasRuntimeExportedName,
  readSegmentConfigExports,
} from "./report.js";
import { getAppPageSegmentParamName } from "../server/app-page-params.js";

/**
 * Read the segment config exports of App layout and page sources. A source MDX
 * without the MDX parser leaves the reader "unreadable".
 */
function readSegmentConfigFromCode(code: string) {
  const dynamic = extractExportConstString(code, "dynamic");
  const dynamicParams = extractExportConstBoolean(code, "dynamicParams");
  const revalidate = extractExportConstNumber(code, "revalidate");
  const runtime = extractExportConstString(code, "runtime");
  return {
    ...(dynamic === null ? {} : { dynamic }),
    ...(dynamicParams === null ? {} : { dynamicParams }),
    ...(hasRuntimeExportedName(code, "generateStaticParams") ? { generateStaticParams() {} } : {}),
    ...(revalidate === null ? {} : { revalidate }),
    ...(runtime === null ? {} : { runtime }),
  };
}

type SegmentConfigExports = ReturnType<typeof readSegmentConfigFromCode>;

// Segment config exports by source text. Every route reads its layouts and
// page, so a shared layout is read once per route below it, and a build
// classifies each route more than once (the RSC entry's prerender list, the
// link prefetch plan). Keyed by the text, an edited file is read anew. The
// parsed-module cache in report.ts can't hold an app's every route file, so
// without this each read parsed its file again. The configs are only read.
// Bounded so a long dev session doesn't keep every version of every file.
const SEGMENT_CONFIG_CACHE_LIMIT = 8192;
const segmentConfigsByCode = new Map<string, SegmentConfigExports>();

function readCachedSegmentConfig(code: string): SegmentConfigExports {
  let config = segmentConfigsByCode.get(code);
  if (config === undefined) {
    config = readSegmentConfigFromCode(code);
    segmentConfigsByCode.set(code, config);
    if (segmentConfigsByCode.size > SEGMENT_CONFIG_CACHE_LIMIT) {
      segmentConfigsByCode.delete(segmentConfigsByCode.keys().next().value!);
    }
  }
  return config;
}

function createSegmentConfigReader(readMdxEsm: ((source: string) => string) | null) {
  let unreadable = false;
  const read = (filePath: string | null | undefined) => {
    if (!filePath) return null;
    const code = fs.readFileSync(filePath, "utf8");
    if (!filePath.toLowerCase().endsWith(".mdx")) return readCachedSegmentConfig(code);
    let esm: string | null = null;
    try {
      esm = readMdxEsm?.(code) ?? null;
    } catch {
      // A source MDX can't parse can't build either.
    }
    unreadable ||= esm === null;
    return readSegmentConfigFromCode(esm ?? "");
  };
  return { isUnreadable: () => unreadable, read };
}

/**
 * Whether Next.js classifies an App page route as static or SSG, read from its
 * layout, page and parallel-slot sources with the helpers dispatch applies to
 * the loaded modules. Only such a route has listed paths.
 *
 * An MDX source read without the MDX parser has unknown exports, so its route
 * is "unreadable". Its paths are still listed: the built runtime reads the real
 * exports and never stores a route that isn't static, while an unlisted path's
 * render failure would be dropped instead of failing. But no probe renders an
 * unreadable route's fallback, so it never certifies one.
 *
 * A dynamic route whose last dynamic segment has no `generateStaticParams` is
 * "every-param" when it sets `dynamicParams = false` and its config is
 * otherwise static: it is SSG only if its generators give every
 * row every param, which only running them tells. vinext's runtime check
 * learns that per request and stores such a route only then, and never where a
 * parallel route slot exports `generateStaticParams`.
 */
export function classifyAppPageRouteStaticEligibility(
  route: AppRoute,
  readMdxEsm: ((source: string) => string) | null,
): "eligible" | "every-param" | "ineligible" | "unreadable" {
  const { isUnreadable, read: readSegmentConfig } = createSegmentConfigReader(readMdxEsm);
  const layouts = route.layouts.map(readSegmentConfig);
  const page = readSegmentConfig(route.pagePath);
  const parallelBranches = route.parallelSlots.map((slot) => ({
    configLayouts: (slot.configLayoutPaths ?? []).map(readSegmentConfig),
    configLayoutTreePositions: slot.configLayoutTreePositions ?? [],
    isDefault: !slot.pagePath,
    layout: readSegmentConfig(slot.layoutPath),
    name: slot.name,
    ownerTreePosition: slot.ownerTreePosition ?? null,
    page: readSegmentConfig(slot.pagePath ?? slot.defaultPath),
    routeSegments: slot.routeSegments,
  }));
  if (isUnreadable()) return "unreadable";
  const segmentConfig = resolveAppPageSegmentConfig({
    layouts,
    layoutTreePositions: route.layoutTreePositions,
    page,
    parallelBranches,
    routeSegments: route.routeSegments,
  });
  const tree = {
    childrenSlot: route.childrenSlot ?? null,
    layouts,
    layoutTreePositions: route.layoutTreePositions,
    page,
    parallelBranches,
    routeSegments: route.routeSegments,
  };
  const walkSegments = collectAppPageStaticParamsWalkSegments(tree);
  const classify = (hasGenerateStaticParams: boolean) =>
    isAppPageStaticEligible({
      dynamicConfig: segmentConfig.dynamicConfig,
      hasGenerateStaticParams,
      isDynamicRoute: route.isDynamic,
      isStaticGenerationEdgeRuntime: isEdgeRuntime(
        resolveAppPageStaticGenerationRuntime(collectAppPageStaticGenerationRuntimes(tree)),
      ),
      revalidateSeconds: segmentConfig.revalidateSeconds,
    });
  if (classify(lastDynamicSegmentHasGenerateStaticParams(walkSegments))) return "eligible";
  // The runtime never stores such a route with a slot generator.
  const hasSlotGenerator = parallelBranches.some((branch) =>
    [branch.layout, ...branch.configLayouts, branch.page].some(
      (config) => config?.generateStaticParams !== undefined,
    ),
  );
  return segmentConfig.dynamicParamsConfig === false && !hasSlotGenerator && classify(true)
    ? "every-param"
    : "ineligible";
}

/**
 * Whether the route's segment config rules out static generation, so Next.js
 * renders it on every request. An "unreadable" route or a source that can't be
 * read counts as not dynamic.
 */
export function isAppPageRouteRenderedDynamically(
  route: AppRoute,
  readMdxEsm: ((source: string) => string) | null,
): boolean {
  try {
    // An "every-param" route is SSG only for some generator results, so its
    // prefetches stay those of a dynamic route.
    const eligibility = classifyAppPageRouteStaticEligibility(route, readMdxEsm);
    return eligibility === "ineligible" || eligibility === "every-param";
  } catch {
    return false;
  }
}

/**
 * The route's `unstable_instant` config, read from every segment, parallel
 * slots included, as Next.js reads it (`anySegmentHasRuntimePrefetchEnabled`):
 * "runtime" when a segment opts into a runtime prefetch, "static" when a
 * segment sets any other config, and null when none does. A source that can't
 * be read counts as unset.
 */
export function readAppPageRouteInstantConfig(
  route: AppRoute,
  readMdxEsm: ((source: string) => string) | null,
): "runtime" | "static" | null {
  return readInstantConfig(
    [
      ...route.layouts,
      route.pagePath,
      ...route.parallelSlots.flatMap((slot) => [
        ...(slot.configLayoutPaths ?? []),
        slot.layoutPath,
        slot.pagePath ?? slot.defaultPath,
      ]),
    ],
    readMdxEsm,
  );
}

/**
 * An intercepting page's `unstable_instant` config, read from it and the
 * layouts above it, as for a route. `layoutPaths` are the candidate layouts;
 * those outside the page's folder chain are ignored, as in
 * `isAppInterceptRenderedDynamically`.
 */
export function readAppInterceptInstantConfig(
  intercept: AppRouteIntercept,
  layoutPaths: readonly string[],
  readMdxEsm: ((source: string) => string) | null,
): "runtime" | "static" | null {
  return readInstantConfig(
    [...ancestorLayoutsOf(intercept, layoutPaths), intercept.pagePath],
    readMdxEsm,
  );
}

/** The candidate layouts on the intercepting page's folder chain. */
function ancestorLayoutsOf(intercept: AppRouteIntercept, layoutPaths: readonly string[]): string[] {
  const pageDir = path.dirname(intercept.pagePath);
  return layoutPaths.filter((layoutPath) => {
    const relative = path.relative(path.dirname(layoutPath), pageDir);
    return !relative.startsWith("..") && !path.isAbsolute(relative);
  });
}

/**
 * Whether a segment of the route, a parallel slot's included, opts into
 * Partial Prefetching, as Next.js's `anySegmentHasPartialPrefetchingEnabled`
 * reads the route's loader tree. An unreadable source doesn't opt in.
 */
export function readAppPageRouteHasPartialPrefetching(
  route: AppRoute,
  readMdxEsm: ((source: string) => string) | null,
): boolean {
  const filePaths = [
    ...route.layouts,
    route.pagePath,
    ...route.parallelSlots.flatMap((slot) => [
      ...(slot.configLayoutPaths ?? []),
      slot.layoutPath,
      slot.pagePath ?? slot.defaultPath,
    ]),
  ];
  return filePaths.some((filePath) => {
    if (!filePath) return false;
    try {
      let code = fs.readFileSync(filePath, "utf8");
      if (filePath.toLowerCase().endsWith(".mdx")) code = readMdxEsm?.(code) ?? "";
      return hasPartialPrefetchingConfig(code);
    } catch {
      return false;
    }
  });
}

/**
 * Prefetch hints a route's segment config gives the client, as Next.js's
 * route tree carries them:
 * - `prefetchDisabled`: the page exports `prefetch = "force-disabled"`
 *   (`PrefetchHint.PrefetchDisabled`). The opt-out is the segment's own, so a
 *   layout's only keeps its data out of a prefetch, which vinext's one-request
 *   page prefetch can't split. A page's means the route is never prefetched.
 * - `instantFalse`: a segment exports `instant = false`
 *   (`PrefetchHint.SubtreeHasInstantFalse`), which only silences the dev
 *   warning for a `<Link prefetch={true}>` to a route without Partial
 *   Prefetching.
 */
export type AppPagePrefetchHints = { prefetchDisabled?: true; instantFalse?: true };

function readSegmentPrefetchHints(
  filePath: string | null | undefined,
  readMdxEsm: ((source: string) => string) | null,
): { prefetchDisabled: boolean; instantFalse: boolean } {
  const none = { prefetchDisabled: false, instantFalse: false };
  if (!filePath) return none;
  let code: string;
  try {
    code = fs.readFileSync(filePath, "utf8");
    if (filePath.toLowerCase().endsWith(".mdx")) code = readMdxEsm?.(code) ?? "";
  } catch {
    return none;
  }
  if (!/\b(?:unstable_)?(?:instant|prefetch)\b/.test(code)) return none;
  const prefetch =
    extractExportConstString(code, "prefetch") ??
    extractExportConstString(code, "unstable_prefetch");
  const instant =
    extractExportConstBoolean(code, "instant") ??
    extractExportConstBoolean(code, "unstable_instant");
  return { prefetchDisabled: prefetch === "force-disabled", instantFalse: instant === false };
}

function toPrefetchHints(
  pagePath: string | null | undefined,
  segmentPaths: readonly (string | null | undefined)[],
  readMdxEsm: ((source: string) => string) | null,
): AppPagePrefetchHints {
  const prefetchDisabled = readSegmentPrefetchHints(pagePath, readMdxEsm).prefetchDisabled;
  const instantFalse = [pagePath, ...segmentPaths].some(
    (filePath) => readSegmentPrefetchHints(filePath, readMdxEsm).instantFalse,
  );
  return {
    ...(prefetchDisabled ? { prefetchDisabled: true as const } : {}),
    ...(instantFalse ? { instantFalse: true as const } : {}),
  };
}

/** The route's `AppPagePrefetchHints`, parallel slots' segments included. */
export function readAppPageRoutePrefetchHints(
  route: AppRoute,
  readMdxEsm: ((source: string) => string) | null,
): AppPagePrefetchHints {
  return toPrefetchHints(
    route.pagePath,
    [
      ...route.layouts,
      ...route.parallelSlots.flatMap((slot) => [
        ...(slot.configLayoutPaths ?? []),
        slot.layoutPath,
        slot.pagePath ?? slot.defaultPath,
      ]),
    ],
    readMdxEsm,
  );
}

/**
 * An intercepting page's `AppPagePrefetchHints`, read from it and the layouts
 * above it, as `readAppInterceptInstantConfig` reads its `instant` config.
 */
export function readAppInterceptPrefetchHints(
  intercept: AppRouteIntercept,
  layoutPaths: readonly string[],
  readMdxEsm: ((source: string) => string) | null,
): AppPagePrefetchHints {
  return toPrefetchHints(intercept.pagePath, ancestorLayoutsOf(intercept, layoutPaths), readMdxEsm);
}

/**
 * Whether the route's segments export `ensureStatic = "navigation"`, read
 * from their sources as Next.js's build reads the loader tree
 * (`resolveEnsureStaticConfig`). An unreadable source has no config.
 */
export function isAppPageRouteEnsureStaticNavigation(route: AppRoute): boolean {
  const readSegment = (filePath: string) => {
    let code = "";
    try {
      code = fs.readFileSync(filePath, "utf8");
    } catch {
      // An unreadable segment exports nothing.
    }
    return { config: readEnsureStaticFromSource(code), filePath };
  };
  const tree = createEnsureStaticTree<string>(
    {
      layouts: route.layouts,
      page: route.pagePath,
      slots: Object.fromEntries(
        route.parallelSlots.map((slot) => [
          slot.name,
          {
            configLayouts: slot.configLayoutPaths ?? [],
            default: slot.defaultPath,
            layout: slot.layoutPath,
            layoutIndex: slot.layoutIndex,
            page: slot.pagePath,
          },
        ]),
      ),
    },
    readSegment,
  );
  return resolveEnsureStaticLevel(tree, false, () => {}) === EnsureStaticLevel.Navigation;
}

function readInstantConfig(
  filePaths: readonly (string | null | undefined)[],
  readMdxEsm: ((source: string) => string) | null,
): "runtime" | "static" | null {
  let config: "runtime" | "static" | null = null;
  for (const filePath of filePaths) {
    if (!filePath) continue;
    let segmentConfig: "runtime" | "static" | null;
    try {
      let code = fs.readFileSync(filePath, "utf8");
      if (filePath.toLowerCase().endsWith(".mdx")) code = readMdxEsm?.(code) ?? "";
      segmentConfig = extractInstantPrefetchConfig(code);
    } catch {
      continue;
    }
    if (segmentConfig === "runtime") return "runtime";
    config ??= segmentConfig;
  }
  return config;
}

/**
 * A segment's `instant` export: false, another value, or none. An MDX
 * segment's is read from its ESM. An unreadable source exports none, as does
 * an MDX one without the MDX parser, which can't build either.
 */
function readSegmentInstant(
  filePath: string | null | undefined,
  readMdxEsm: ((source: string) => string) | null,
): "false" | "set" | null {
  if (!filePath) return null;
  let code: string;
  try {
    code = fs.readFileSync(filePath, "utf8");
    if (filePath.toLowerCase().endsWith(".mdx")) code = readMdxEsm?.(code) ?? "";
  } catch {
    return null;
  }
  if (!/\binstant\b/.test(code) || !hasRuntimeExportedName(code, "instant")) return null;
  return extractExportConstBoolean(code, "instant") === false ? "false" : "set";
}

/**
 * Whether a Cache Components page may render blocking, without a static
 * shell, as Next.js's `isPageAllowedToBlock` walks the loader tree
 * (server/app-render/instant-validation/instant-config.tsx:80-110): from the
 * root, the first segment with an `instant` export decides, `instant = false`
 * allowing it and any other value requiring the shell; a segment without one
 * looks at its children and parallel slots, any of which may allow it. So a
 * page's `instant = false` under a layout's `instant = true` still requires
 * the shell (test/e2e/app-dir/instant-validation-static-shells).
 */
export function isAppPageRouteAllowedToBlock(
  route: AppRoute,
  readMdxEsm: ((source: string) => string) | null,
): boolean {
  const readSegment = (filePath: string | null | undefined) =>
    readSegmentInstant(filePath, readMdxEsm);
  const slotChainAllows = (slot: AppRoute["parallelSlots"][number]): boolean => {
    for (const filePath of [
      slot.layoutPath,
      ...(slot.configLayoutPaths ?? []),
      slot.pagePath ?? slot.defaultPath,
    ]) {
      const instant = readSegment(filePath);
      if (instant !== null) return instant === "false";
    }
    return false;
  };
  const innermost = route.layouts.length - 1;
  const fromLayout = (index: number): boolean => {
    if (index > innermost) {
      const instant = readSegment(route.pagePath);
      return instant === "false";
    }
    const instant = readSegment(route.layouts[index]);
    if (instant !== null) return instant === "false";
    if (fromLayout(index + 1)) return true;
    return route.parallelSlots.some(
      (slot) =>
        (slot.layoutIndex === -1 ? innermost : slot.layoutIndex) === index && slotChainAllows(slot),
    );
  };
  return fromLayout(0);
}

type AppRouteIntercept = AppRoute["siblingIntercepts"][number];

const INTERCEPTION_MARKER_RE = /^(?:\(\.\.\.\)|\(\.\.\)\(\.\.\)|\(\.\.\)|\(\.\))/;

/**
 * Whether Next.js renders an intercepted page on every request. Next.js builds
 * the intercepting page as its own route (`/feed/(.)photos/[id]`): the
 * layouts of every folder from `app/` down to the intercepting page, then the
 * page, with a slot intercept's owner default in the owner's children and
 * `slotDefaultPaths`, the other slots' defaults, beside it. `layoutPaths` are
 * the candidate layouts; those outside the page's folder chain are ignored. An
 * unreadable source counts as not dynamic.
 */
export function isAppInterceptRenderedDynamically(
  intercept: AppRouteIntercept,
  layoutPaths: readonly string[],
  readMdxEsm: ((source: string) => string) | null,
  slotDefaultPaths: readonly (string | null)[] = [],
): boolean {
  if (!intercept.sourcePageSegments) return false;
  // The marker isn't part of the segment: `(.)[slug]` is the dynamic `[slug]`.
  const routeSegments = intercept.sourcePageSegments.map((segment) =>
    segment.replace(INTERCEPTION_MARKER_RE, ""),
  );
  try {
    const pageDir = path.dirname(intercept.pagePath);
    // The tree position of a folder on the page's folder chain, or null.
    const treePositionOf = (dir: string) => {
      const relative = path.relative(dir, pageDir);
      if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
      return routeSegments.length - relative.split("/").filter(Boolean).length;
    };
    const layoutsByPosition = new Map<number, string>();
    for (const layoutPath of layoutPaths) {
      const position = treePositionOf(path.dirname(layoutPath));
      if (position !== null) layoutsByPosition.set(position, layoutPath);
    }
    const layoutTreePositions = [...layoutsByPosition.keys()].sort((a, b) => a - b);
    const { isUnreadable, read } = createSegmentConfigReader(readMdxEsm);
    const layouts = layoutTreePositions.map((position) => read(layoutsByPosition.get(position)));
    const page = read(intercept.pagePath);
    // A slot intercept's route renders the owner's default in its children,
    // and every other slot's default, each a `__DEFAULT__` segment beside the
    // slot at its owner's position. Next.js visits children before the other
    // slots, and the last segment's value wins, while the reducer keeps the
    // first parallel value, so the owner's default goes last. The
    // `generateStaticParams` walk orders the branches by name itself.
    const defaults: [name: string, ownerDir: string, defaultPath: string][] = [];
    for (const defaultPath of slotDefaultPaths) {
      if (!defaultPath) continue;
      const slotDir = path.dirname(defaultPath);
      defaults.push([path.basename(slotDir).slice(1), path.dirname(slotDir), defaultPath]);
    }
    if (intercept.ownerDefaultPath) {
      defaults.push(["", path.dirname(intercept.ownerDefaultPath), intercept.ownerDefaultPath]);
    }
    const parallelBranches = defaults.flatMap(([name, ownerDir, defaultPath]) => {
      const ownerTreePosition = treePositionOf(ownerDir);
      if (ownerTreePosition === null) return [];
      return [{ isDefault: true, name, ownerTreePosition, page: read(defaultPath) }];
    });
    if (isUnreadable()) return false;
    const tree = { layouts, layoutTreePositions, page, parallelBranches, routeSegments };
    const segmentConfig = resolveAppPageSegmentConfig(tree);
    return !isAppPageStaticEligible({
      dynamicConfig: segmentConfig.dynamicConfig,
      hasGenerateStaticParams: hasAppPageGenerateStaticParamsAtLastDynamicSegment(tree),
      isDynamicRoute: routeSegments.some(
        (segment) => segment.startsWith("[") && segment.endsWith("]"),
      ),
      isStaticGenerationEdgeRuntime: isEdgeRuntime(
        resolveAppPageStaticGenerationRuntime(collectAppPageStaticGenerationRuntimes(tree)),
      ),
      revalidateSeconds: segmentConfig.revalidateSeconds,
    });
  } catch {
    return false;
  }
}

/** A dynamic segment whose module exports `dynamicParams = false`. */
export type AppPageDynamicParamsFalseSegment = { filePath: string; paramName: string };

/**
 * The dynamic segments of an App page route whose module exports
 * `dynamicParams = false`, in the order Next.js visits its loader tree
 * (breadth first, children before the other slots).
 *
 * Next.js reads each loader tree node's layout, else its page or default
 * (server/lib/app-dir-module.ts getLayoutOrPageModule), and gives the node the
 * param of its own segment (build/segment-config/app/app-segments.ts
 * collectAppPageSegments). A page sits in a `__PAGE__` leaf of its own, and a
 * default in a `__DEFAULT__` one, so neither has a param: only a layout in a
 * dynamic segment's directory, of the route or of one of its parallel slots,
 * is such a segment. A client module has no segment config.
 *
 * A route handler's only module is its route file, which Next.js gives the
 * last segment of its pathname (collectAppRouteSegments), layouts aside.
 */
export function collectAppPageDynamicParamsFalseSegments(
  route: Pick<
    AppRoute,
    "layouts" | "layoutTreePositions" | "pagePath" | "parallelSlots" | "routePath" | "routeSegments"
  >,
  readMdxEsm: ((source: string) => string) | null,
): AppPageDynamicParamsFalseSegment[] {
  if (route.routePath && !route.pagePath) {
    // Route groups and slots aren't in the pathname.
    const lastSegment = route.routeSegments
      .filter(
        (segment) =>
          !(segment.startsWith("(") && segment.endsWith(")")) && !segment.startsWith("@"),
      )
      .at(-1);
    const paramName = lastSegment === undefined ? null : getAppPageSegmentParamName(lastSegment);
    return paramName !== null && exportsDynamicParamsFalse(route.routePath, readMdxEsm)
      ? [{ filePath: route.routePath, paramName }]
      : [];
  }
  const candidates: (AppPageDynamicParamsFalseSegment & { depth: number })[] = [];
  const add = (filePath: string, segments: readonly string[], position: number, depth: number) => {
    // The root layout (position 0) sits above every segment.
    const segment = position > 0 ? segments[position - 1] : undefined;
    const paramName = segment === undefined ? null : getAppPageSegmentParamName(segment);
    if (paramName === null || !exportsDynamicParamsFalse(filePath, readMdxEsm)) return;
    candidates.push({ depth, filePath, paramName });
  };
  for (const [index, layoutPath] of route.layouts.entries()) {
    const position = route.layoutTreePositions[index] ?? 0;
    add(layoutPath, route.routeSegments, position, position);
  }
  for (const slot of route.parallelSlots) {
    if (!slot.routeSegments) continue;
    // The slot's own `@name` directory is a segment below its owner.
    const slotRootDepth = (slot.ownerTreePosition ?? 0) + 1;
    const positions = slot.configLayoutTreePositions ?? [];
    for (const [index, layoutPath] of (slot.configLayoutPaths ?? []).entries()) {
      const position = positions[index] ?? 0;
      add(layoutPath, slot.routeSegments, position, slotRootDepth + position);
    }
  }
  // Stable, so at one depth the route's own layouts stay before its slots'.
  return candidates
    .sort((a, b) => a.depth - b.depth)
    .map(({ filePath, paramName }) => ({ filePath, paramName }));
}

function exportsDynamicParamsFalse(
  filePath: string,
  readMdxEsm: ((source: string) => string) | null,
): boolean {
  let code = fs.readFileSync(filePath, "utf8");
  if (filePath.toLowerCase().endsWith(".mdx")) {
    try {
      code = readMdxEsm?.(code) ?? "";
    } catch {
      // A source MDX can't parse can't build either.
      return false;
    }
  }
  if (extractExportConstBoolean(code, "dynamicParams") !== false) return false;
  return readSegmentConfigExports(code, [])?.isClientModule !== true;
}

/**
 * Next.js's build error for a generated row that leaves out the param of a
 * segment exporting `dynamicParams = false` (build/static-paths/app.ts:1087-1107):
 * such a segment can never render a param it didn't generate. The file is
 * named relative to the project directory. Null when every row has every such
 * param.
 */
export function createDynamicParamsFalseMissingParamError(
  segments: readonly AppPageDynamicParamsFalseSegment[],
  routeParams: readonly Record<string, unknown>[],
  projectDir: string,
): Error | null {
  for (const segment of segments) {
    for (const params of routeParams) {
      if (segment.paramName in params) continue;
      const relative = path.relative(projectDir, segment.filePath);
      return new Error(
        `Segment "${relative}" exports "dynamicParams: false" but the param "${segment.paramName}" is missing from the generated route params.`,
      );
    }
  }
  return null;
}

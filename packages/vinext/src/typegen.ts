import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "pathslash";
import { isInvisibleSegment } from "./routing/app-route-graph.js";
import { appRouteGraph } from "./routing/app-router.js";
import { apiRouter, pagesRouter } from "./routing/pages-router.js";
import { patternToNextFormat } from "./routing/route-validation.js";
import { decodeRouteSegment } from "./routing/utils.js";
import { normalizePageExtensions, scanWithExtensions } from "./routing/file-matcher.js";
import { compareStrings } from "./utils/compare.js";
import {
  normalizePathTokens,
  parsePathPattern,
  pathTokensToRegExpSource,
  type PathToken,
} from "./utils/path-to-regexp.js";
import { findDir } from "./utils/project.js";
import { isUnknownRecord } from "./utils/record.js";

type CustomRouteSource = { source: string };

type GenerateRouteTypesOptions = {
  root: string;
  appDir?: string | null;
  /** The Pages Router directory, or null for none. Found under `root` when omitted. */
  pagesDir?: string | null;
  pageExtensions?: readonly string[];
  /** next.config `typedRoutes`: also write `.next/types/link.d.ts`. */
  typedRoutes?: boolean;
  /** next.config redirects, before i18n locale prefixing: typed links accept their sources. */
  redirects?: readonly CustomRouteSource[];
  /** next.config rewrites, before i18n locale prefixing: typed links accept their sources. */
  rewrites?: {
    beforeFiles: readonly CustomRouteSource[];
    afterFiles: readonly CustomRouteSource[];
    fallback: readonly CustomRouteSource[];
  };
};

export type GenerateRouteTypesResult = {
  routeTypesPath: string;
  /** `.next/types/link.d.ts`, or null when `typedRoutes` is off. */
  linkTypesPath: string | null;
  nextEnvPath: string;
  nextEnvStatus: "created" | "updated" | "unchanged";
};

type ParamShape = Map<string, "string" | "string[]" | "string[]?">;

function nextEnvFileContent(
  hasNext: boolean,
  hasAppDir: boolean,
  typedRoutes: boolean,
  eol = "\n",
): string {
  const typeReference = hasNext
    ? `/// <reference types="next" />
/// <reference types="next/image-types/global" />
import "vinext/types/augmentations";
`
    : `import "vinext/types";
`;

  // Next.js loads link.d.ts through the tsconfig `.next/types/**/*.ts`
  // include. vinext doesn't manage tsconfig, so import it here like routes.d.ts.
  const linkTypesImport = typedRoutes ? `import "./.next/types/link.d.ts";\n` : "";

  return `${typeReference}import "./.next/types/routes.d.ts";
${linkTypesImport}
// NOTE: This file should not be edited
// see https://nextjs.org/docs/${hasAppDir ? "app" : "pages"}/api-reference/config/typescript for more information.
`.replaceAll("\n", eol);
}

/**
 * The App and Pages Router directories the vinext plugin uses: under
 * `vinext({ appDir })` when given, else under the root when it has `app/` or
 * `pages/`, else under `src/`; no App Router under `disableAppRouter`.
 * Mirrors the plugin's `config` hook in index.ts, for CLI commands.
 */
export function resolveProjectRouteDirs(
  root: string,
  options: { appDir?: string; disableAppRouter?: boolean },
): { appDir: string | null; pagesDir: string | null } {
  let baseDir = root;
  if (options.appDir) {
    baseDir = path.resolve(root, options.appDir);
  } else if (
    !existsSync(path.join(root, "app")) &&
    !existsSync(path.join(root, "pages")) &&
    (existsSync(path.join(root, "src", "app")) || existsSync(path.join(root, "src", "pages")))
  ) {
    baseDir = path.join(root, "src");
  }
  const appDir = path.join(baseDir, "app");
  const pagesDir = path.join(baseDir, "pages");
  return {
    appDir: !options.disableAppRouter && existsSync(appDir) ? appDir : null,
    pagesDir: existsSync(pagesDir) ? pagesDir : null,
  };
}

export async function generateRouteTypes(
  options: GenerateRouteTypesOptions,
): Promise<GenerateRouteTypesResult> {
  const root = path.resolve(options.root);
  const appDir =
    options.appDir === null
      ? null
      : options.appDir
        ? path.resolve(options.appDir)
        : findDir(root, "app", "src/app");
  const outPath = path.join(root, ".next", "types", "routes.d.ts");
  const linkTypesPath = path.join(root, ".next", "types", "link.d.ts");
  const pagesDir =
    options.pagesDir === null
      ? null
      : options.pagesDir
        ? path.resolve(options.pagesDir)
        : findDir(root, "pages", "src/pages");
  const typedRoutes = options.typedRoutes === true;

  const model = appDir
    ? await collectRouteTypeModel(appDir, options.pageExtensions)
    : emptyRouteTypeModel();
  const content = renderRouteTypes(model, appDir !== null && pagesDir !== null);

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, content, "utf-8");
  if (typedRoutes) {
    const linkRoutes = await collectLinkRoutes(root, model, pagesDir, options);
    await fs.writeFile(linkTypesPath, renderLinkTypes(linkRoutes), "utf-8");
  } else {
    // `next build` starts from an empty distDir, so turning the option off
    // drops the typed links there; do the same for vinext's persistent .next.
    await fs.rm(linkTypesPath, { force: true });
  }
  const nextEnv = await ensureNextEnvFile(root, appDir !== null, typedRoutes);
  return {
    routeTypesPath: outPath,
    linkTypesPath: typedRoutes ? linkTypesPath : null,
    nextEnvPath: nextEnv.path,
    nextEnvStatus: nextEnv.status,
  };
}

async function ensureNextEnvFile(
  root: string,
  hasAppDir: boolean,
  typedRoutes: boolean,
): Promise<{ path: string; status: GenerateRouteTypesResult["nextEnvStatus"] }> {
  const envPath = path.join(root, "next-env.d.ts");
  let eol = os.EOL;
  let existing: string | undefined;
  try {
    existing = await fs.readFile(envPath, "utf-8");
    const newline = existing.indexOf("\n", 1);
    if (newline !== -1) eol = existing[newline - 1] === "\r" ? "\r\n" : "\n";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const hasNext = await hasNextPackage(root);
  const content = nextEnvFileContent(hasNext, hasAppDir, typedRoutes, eol);
  if (existing === content) return { path: envPath, status: "unchanged" };
  await fs.writeFile(envPath, content, "utf-8");
  return { path: envPath, status: existing === undefined ? "created" : "updated" };
}

async function hasNextPackage(root: string): Promise<boolean> {
  const manifestPath = path.join(root, "package.json");
  let declaresNext: boolean | undefined;
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(manifestPath, "utf-8"));
    const manifest: Record<string, unknown> = isUnknownRecord(parsed) ? parsed : {};
    declaresNext = [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ].some((field) => {
      const dependencies = manifest[field];
      return (
        typeof dependencies === "object" &&
        dependencies !== null &&
        Object.hasOwn(dependencies, "next")
      );
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (declaresNext === false) return false;

  try {
    const packageJsonPath = createRequire(manifestPath).resolve("next/package.json");
    // Node caches successful resolution paths. Confirm the package still
    // exists so a running dev process also handles Next.js being removed.
    await fs.access(packageJsonPath);
    return true;
  } catch {
    return false;
  }
}

type RouteTypeModel = {
  pageRoutes: string[];
  layoutRoutes: string[];
  routeHandlerRoutes: string[];
  params: Map<string, ParamShape>;
  layoutSlots: Map<string, string[]>;
  /** App Router pages typed links accept, as [Next.js route, absolute file]. */
  linkPages: LinkRoute[];
  /** App Router route handlers typed links accept, as [Next.js route, absolute file]. */
  linkRouteHandlers: LinkRoute[];
};

function emptyRouteTypeModel(): RouteTypeModel {
  return {
    pageRoutes: [],
    layoutRoutes: [],
    routeHandlerRoutes: [],
    params: new Map(),
    layoutSlots: new Map(),
    linkPages: [],
    linkRouteHandlers: [],
  };
}

async function collectRouteTypeModel(
  appDir: string,
  pageExtensions?: readonly string[],
): Promise<RouteTypeModel> {
  const graph = await appRouteGraph(appDir, pageExtensions);
  const model = emptyRouteTypeModel();
  const segmentGraph = graph.routeManifest.segmentGraph;
  const layoutRouteKeys = createLayoutRouteKeyMap(segmentGraph.layouts.values());
  const pageRouteSet = new Set<string>();
  const layoutRouteSet = new Set<string>();
  const routeHandlerRouteSet = new Set<string>();

  // Typed links take App Router routes the way Next.js maps app files to
  // routes (createPagesMapping, processAppRoutes and createRouteTypesManifest
  // in packages/next/src/build/route-discovery.ts and route-types-utils.ts):
  // the raw directory names, with only `%5F` decoded; intercepting pages
  // resolved to the route they intercept; and pages only from `page.ts`,
  // `page.tsx`, `.mdx` and `.md` files.
  const addLinkPage = (route: string, file: string) => {
    if (NEXT_TYPED_PAGE_FILE_RE.test(file)) model.linkPages.push([route, file]);
  };
  model.linkRouteHandlers = await collectLinkRouteHandlers(appDir, pageExtensions);
  for (const route of graph.routes) {
    const linkRoute = nextAppRoute(route.routeSegments);
    // A synthetic slot sub-route's page is a fallback from another route;
    // its own pages are the slot pages below.
    if (route.pagePath && !route.childrenSlot?.synthetic) addLinkPage(linkRoute, route.pagePath);
    for (const slot of route.parallelSlots) {
      if (slot.pagePath) addLinkPage(linkRoute, slot.pagePath);
      for (const intercept of slot.interceptingRoutes) {
        addLinkPage(interceptTargetRoute(intercept), intercept.pagePath);
      }
    }
    for (const intercept of route.siblingIntercepts) {
      addLinkPage(interceptTargetRoute(intercept), intercept.pagePath);
    }
  }

  for (const route of segmentGraph.pages.values()) {
    const routeEntry = segmentGraph.routes.get(route.routeId);
    addRoute(
      model.pageRoutes,
      pageRouteSet,
      model.params,
      patternToNextFormat(route.pattern),
      paramsForPatternParts(routeEntry?.patternParts ?? []),
    );
  }

  for (const route of segmentGraph.routeHandlers.values()) {
    const routeEntry = segmentGraph.routes.get(route.routeId);
    addRoute(
      model.routeHandlerRoutes,
      routeHandlerRouteSet,
      model.params,
      patternToNextFormat(route.pattern),
      paramsForPatternParts(routeEntry?.patternParts ?? []),
    );
  }

  for (const layout of segmentGraph.layouts.values()) {
    const route = layoutRouteKeys.get(layout.treePath) ?? treePathToRouteLiteral(layout.treePath);
    addRoute(
      model.layoutRoutes,
      layoutRouteSet,
      model.params,
      route,
      paramsForPatternParts(layout.patternParts),
    );
  }

  const layoutSlotSets = new Map<string, Set<string>>();
  for (const slot of segmentGraph.slots.values()) {
    const layoutRoute = layoutRouteKeyForSlot(slot, segmentGraph.layouts, layoutRouteKeys);
    if (!layoutRoute) continue;

    let slotNames = layoutSlotSets.get(layoutRoute);
    if (!slotNames) {
      slotNames = new Set();
      layoutSlotSets.set(layoutRoute, slotNames);
      model.layoutSlots.set(layoutRoute, []);
    }
    if (!slotNames.has(slot.name)) {
      slotNames.add(slot.name);
      model.layoutSlots.get(layoutRoute)?.push(slot.name);
    }
  }

  // Sort all collected route lists once after collection. addRoute() and the
  // slot loop above intentionally skip per-insertion sorts to keep collection
  // O(n) — the rendered output relies on stable sorted order, so the single
  // pass here is enough.
  model.pageRoutes.sort(compareStrings);
  model.layoutRoutes.sort(compareStrings);
  model.routeHandlerRoutes.sort(compareStrings);
  for (const slotNames of model.layoutSlots.values()) slotNames.sort(compareStrings);

  return model;
}

function renderRouteTypes(model: RouteTypeModel, hasPagesCompat: boolean): string {
  const allRoutes = uniqueSorted([
    ...model.pageRoutes,
    ...model.layoutRoutes,
    ...model.routeHandlerRoutes,
  ]);

  const navigationCompat = hasPagesCompat
    ? `
declare module "next/navigation" {
  function useSearchParams(): import("next/navigation").ReadonlyURLSearchParams | null;
  function usePathname(): string | null;
  function useParams<
    T extends Record<string, string | string[]> = Record<string, string | string[]>,
  >(): T | null;
  function useSelectedLayoutSegments(): string[] | null;
  function useSelectedLayoutSegment(): string | null;
}
`
    : "";

  return `// This file is generated by vinext. Do not edit.
import type * as React from "react";

declare global {
  type PageProps<Route extends VinextRouteTypes.PageRoute = VinextRouteTypes.PageRoute> = {
    params: Promise<VinextRouteTypes.ParamMap[Route]>;
    searchParams: Promise<Record<string, string | string[] | undefined>>;
  };

  type LayoutProps<Route extends VinextRouteTypes.LayoutRoute> = {
    params: Promise<VinextRouteTypes.ParamMap[Route]>;
    children: React.ReactNode;
  } & {
    [K in VinextRouteTypes.LayoutSlotMap[Route]]: React.ReactNode;
  };

  type RouteContext<Route extends VinextRouteTypes.RouteHandlerRoute = VinextRouteTypes.RouteHandlerRoute> = {
    params: Promise<VinextRouteTypes.ParamMap[Route]>;
  };
}

declare namespace VinextRouteTypes {
  type PageRoute = ${routeUnion(model.pageRoutes)};
  type LayoutRoute = ${routeUnion(model.layoutRoutes)};
  type RouteHandlerRoute = ${routeUnion(model.routeHandlerRoutes)};
  type AppRoute = ${routeUnion(allRoutes)};

  interface ParamMap {
${renderParamMap(allRoutes, model.params)}
  }

  interface LayoutSlotMap {
${renderLayoutSlotMap(model.layoutRoutes, model.layoutSlots)}
  }
}

${navigationCompat}

export {};
`;
}

function renderParamMap(
  routes: readonly string[],
  params: ReadonlyMap<string, ParamShape>,
): string {
  if (routes.length === 0) return "    [route: string]: {};\n";

  return routes
    .map((route) => `    ${quote(route)}: ${renderParamShape(params.get(route) ?? new Map())};`)
    .join("\n");
}

function renderParamShape(params: ParamShape): string {
  if (params.size === 0) return "{}";

  const fields = Array.from(params.entries())
    .sort(([left], [right]) => compareStrings(left, right))
    .map(([name, kind]) => {
      const optional = kind === "string[]?";
      const valueType = optional ? "string[]" : kind;
      return `${propertyName(name)}${optional ? "?" : ""}: ${valueType};`;
    });

  return `{ ${fields.join(" ")} }`;
}

function renderLayoutSlotMap(
  layoutRoutes: readonly string[],
  layoutSlots: ReadonlyMap<string, readonly string[]>,
): string {
  if (layoutRoutes.length === 0) return "    [route: string]: never;\n";

  return layoutRoutes
    .map((route) => {
      const slots = layoutSlots.get(route) ?? [];
      return `    ${quote(route)}: ${routeUnion(slots)};`;
    })
    .join("\n");
}

function paramsForPatternParts(patternParts: readonly string[]): ParamShape {
  const params: ParamShape = new Map();
  for (const part of patternParts) {
    if (!part.startsWith(":")) continue;

    if (part.endsWith("+")) {
      params.set(part.slice(1, -1), "string[]");
    } else if (part.endsWith("*")) {
      params.set(part.slice(1, -1), "string[]?");
    } else {
      params.set(part.slice(1), "string");
    }
  }
  return params;
}

function createLayoutRouteKeyMap(layouts: Iterable<{ treePath: string }>): Map<string, string> {
  const treePathsByRoute = new Map<string, string[]>();
  for (const { treePath } of layouts) {
    const route = treePathToRouteLiteral(treePath);
    const treePaths = treePathsByRoute.get(route) ?? [];
    treePaths.push(treePath);
    treePathsByRoute.set(route, treePaths);
  }

  const keys = new Map<string, string>();
  for (const [route, treePaths] of treePathsByRoute) {
    for (const treePath of treePaths) {
      keys.set(
        treePath,
        treePaths.length === 1 ? route : treePathToScopedLayoutRouteLiteral(treePath),
      );
    }
  }
  return keys;
}

function layoutRouteKeyForSlot(
  slot: { id: string; ownerLayoutId: string | null },
  layouts: ReadonlyMap<string, { treePath: string }>,
  layoutRouteKeys: ReadonlyMap<string, string>,
): string | null {
  if (!slot.ownerLayoutId) return null;

  const layout = layouts.get(slot.ownerLayoutId);
  if (!layout) {
    throw new Error(
      `[vinext] App route graph invariant violated: slot ${slot.id} references missing owner layout ${slot.ownerLayoutId}`,
    );
  }

  return layoutRouteKeys.get(layout.treePath) ?? treePathToRouteLiteral(layout.treePath);
}

/** Convert a layout tree path to its URL route literal, stripping invisible segments. */
function treePathToRouteLiteral(treePath: string): string {
  if (treePath === "/") return "/";

  const segments = treePath
    .split("/")
    .filter(Boolean)
    .filter((segment) => !isInvisibleSegment(segment))
    .map((segment) => decodeRouteSegment(segment));
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

/**
 * Convert a layout tree path to a scoped route literal that preserves
 * route-group and `@slot` segments. Used only as a fallback key when multiple
 * layouts collapse to the same URL route literal, so consumers can keep their
 * slot/params typings distinct.
 */
function treePathToScopedLayoutRouteLiteral(treePath: string): string {
  if (treePath === "/") return "/";

  const segments = treePath
    .split("/")
    .filter(Boolean)
    .filter((segment) => segment !== ".")
    .map((segment) => decodeRouteSegment(segment));
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

function addRoute(
  routes: string[],
  seen: Set<string>,
  params: Map<string, ParamShape>,
  route: string,
  paramShape: ParamShape,
): void {
  if (!seen.has(route)) {
    seen.add(route);
    routes.push(route);
  }
  const existingParamShape = params.get(route);
  if (existingParamShape) {
    if (!paramShapesEqual(existingParamShape, paramShape)) {
      throw new Error(`[vinext] Conflicting route param shapes generated for ${route}`);
    }
    return;
  }
  params.set(route, paramShape);
}

function paramShapesEqual(left: ParamShape, right: ParamShape): boolean {
  if (left.size !== right.size) return false;
  for (const [name, kind] of left) {
    if (right.get(name) !== kind) return false;
  }
  return true;
}

function uniqueSorted(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort(compareStrings);
}

function routeUnion(routes: readonly string[]): string {
  if (routes.length === 0) return "never";
  return routes.map(quote).join(" | ");
}

function propertyName(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : quote(name);
}

function quote(value: string): string {
  return JSON.stringify(value);
}

type LinkRoute = [route: string, cause: string];

/**
 * The hrefs typed links accept, in the order Next.js's `generateLinkTypesFile`
 * reads them: App Router pages, Pages Router pages, redirect sources, rewrite
 * sources, App Router route handlers, then Pages Router API routes, which
 * Next.js lists by file path. The first occurrence of a route wins.
 *
 * Ported from Next.js: packages/next/src/server/lib/router-utils/route-types-utils.ts
 * (createRouteTypesManifest) and packages/next/src/build/route-discovery.ts.
 */
async function collectLinkRoutes(
  root: string,
  model: RouteTypeModel,
  pagesDir: string | null,
  options: GenerateRouteTypesOptions,
): Promise<LinkRoute[]> {
  const relativeFile = (file: string) => path.relative(root, file);
  const appEntries = (entries: readonly LinkRoute[]): LinkRoute[] =>
    entries.map(([route, file]) => [route, relativeFile(file)]);
  const customRouteEntries = (sources: readonly CustomRouteSource[]): LinkRoute[] =>
    sources.flatMap(({ source }) =>
      convertCustomRouteSource(source).map((route): LinkRoute => [route, route]),
    );

  // Next.js splits Pages Router files by their page key: `/api/*` are API
  // routes, listed by file path; the other reserved pages are skipped.
  // processPageRoutes in packages/next/src/build/route-discovery.ts.
  const pageRoutes: LinkRoute[] = [];
  const apiRoutes: LinkRoute[] = [];
  if (pagesDir) {
    const [pages, apis] = await Promise.all([
      pagesRouter(pagesDir, options.pageExtensions),
      apiRouter(pagesDir, options.pageExtensions),
    ]);
    const extensions = normalizePageExtensions(options.pageExtensions);
    for (const { filePath } of [...pages, ...apis]) {
      const page = getPageFromPath(`/${path.relative(pagesDir, filePath)}`, extensions);
      const file = relativeFile(filePath);
      if (page.startsWith("/api/")) apiRoutes.push([file, file]);
      else if (!RESERVED_PAGE.test(page)) pageRoutes.push([page, file]);
    }
  }
  const rewrites = options.rewrites;

  const routes: LinkRoute[] = [
    ...appEntries(model.linkPages),
    ...pageRoutes,
    ...customRouteEntries(options.redirects ?? []),
    ...customRouteEntries(
      rewrites ? [...rewrites.beforeFiles, ...rewrites.afterFiles, ...rewrites.fallback] : [],
    ),
    ...appEntries(model.linkRouteHandlers),
    ...apiRoutes,
  ];

  const visited = new Set<string>();
  return routes.filter(([route]) => {
    if (visited.has(route)) return false;
    visited.add(route);
    return true;
  });
}

// Pages Next.js keeps out of the Pages Router routes: packages/next/src/build/utils.ts
const RESERVED_PAGE = /^\/(_app|_error|_document|api(\/|$))/;

// App files whose routes Next.js types as pages (createRouteTypesManifest).
const NEXT_TYPED_PAGE_FILE_RE = /(?:page\.ts|page\.tsx|\.mdx|\.md)$/;

/** The route an intercepting page intercepts, spelled from its raw segments like other routes. */
function interceptTargetRoute(intercept: { targetPattern: string; targetSegments?: string[] }) {
  return intercept.targetSegments
    ? nextAppRoute(intercept.targetSegments)
    : patternToNextFormat(intercept.targetPattern);
}

/**
 * A route's raw directory segments as a Next.js app route: route groups and
 * `@slot` segments dropped, `%5F` decoded to `_` (normalizeAppPath and
 * createPagesMapping in Next.js).
 */
function nextAppRoute(routeSegments: readonly string[]): string {
  const segments = routeSegments.filter(
    (segment) =>
      segment !== "" && !(segment.startsWith("(") && segment.endsWith(")")) && segment[0] !== "@",
  );
  return `/${segments.join("/")}`.replace(/%5F/g, "_");
}

/**
 * App route handlers as typed links take them, from every `route.*` file
 * outside private `_` folders, including those below `@slot`s and
 * interception markers, which the route graph doesn't route. Like other app
 * routes, groups and slots are dropped, and an intercepting handler resolves
 * to the route it intercepts.
 *
 * Ported from Next.js: collectAppFiles and processAppRoutes in
 * packages/next/src/build/route-discovery.ts, and resolveInterceptingRoute in
 * packages/next/src/server/lib/router-utils/route-types-utils.ts
 */
async function collectLinkRouteHandlers(
  appDir: string,
  pageExtensions?: readonly string[],
): Promise<LinkRoute[]> {
  const files: string[] = [];
  for await (const file of scanWithExtensions(
    "**/route",
    appDir,
    normalizePageExtensions(pageExtensions),
    (name) => name.startsWith("_"),
  )) {
    files.push(file);
  }
  return files.sort(compareStrings).map((file) => {
    const route = nextAppRoute(
      path
        .dirname(file)
        .split("/")
        .filter((s) => s !== "."),
    );
    return [resolveInterceptingRoute(route), path.join(appDir, file)];
  });
}

// Ported from Next.js: packages/next/src/shared/lib/router/utils/interception-routes.ts
const INTERCEPTION_ROUTE_MARKERS = ["(..)(..)", "(.)", "(..)", "(...)"] as const;

/**
 * The route an intercepting app route intercepts, or the route itself. Like
 * Next.js, a route it can't resolve stays as it is.
 *
 * Ported from Next.js: resolveInterceptingRoute and
 * extractInterceptionRouteInformation
 */
function resolveInterceptingRoute(route: string): string {
  for (const segment of route.split("/")) {
    const marker = INTERCEPTION_ROUTE_MARKERS.find((m) => segment.startsWith(m));
    if (!marker) continue;
    const [interceptingPath, interceptedPath] = route.split(marker, 2);
    if (!interceptingPath || !interceptedPath) return route;
    const interceptingRoute = nextAppRoute(interceptingPath.split("/"));
    switch (marker) {
      case "(.)":
        return interceptingRoute === "/"
          ? `/${interceptedPath}`
          : `${interceptingRoute}/${interceptedPath}`;
      case "(..)":
        if (interceptingRoute === "/") return route;
        return interceptingRoute.split("/").slice(0, -1).concat(interceptedPath).join("/");
      case "(...)":
        return `/${interceptedPath}`;
      case "(..)(..)": {
        const parts = interceptingRoute.split("/");
        if (parts.length <= 2) return route;
        return parts.slice(0, -2).concat(interceptedPath).join("/");
      }
    }
  }
  return route;
}

/**
 * A Pages Router file's page key: its path from the pages directory without
 * the page extension (longest first) or a trailing `/index`.
 *
 * Ported from Next.js: getPageFromPath in packages/next/src/build/route-discovery.ts
 */
function getPageFromPath(pagePath: string, pageExtensions: readonly string[]): string {
  let page = pagePath;
  const sorted = [...pageExtensions].sort((a, b) => b.length - a.length);
  for (const extension of sorted) {
    if (page.endsWith(`.${extension}`)) {
      page = page.slice(0, -(extension.length + 1));
      break;
    }
  }
  if (page.endsWith("/index")) page = page.slice(0, -"/index".length);
  return page === "" ? "/" : page;
}

/**
 * Convert a redirect or rewrite source (`/blog/:slug`, `/docs/:path*`) to the
 * bracket routes it can match, or none when it uses a regex Next.js can't type.
 *
 * Ported from Next.js: convertCustomRouteSource in
 * packages/next/src/server/lib/router-utils/route-types-utils.ts
 */
function convertCustomRouteSource(source: string): string[] {
  const tokens = tryToParsePath(source);

  if (!tokens) {
    // Fallback to original source if parsing fails
    return source.startsWith("/") ? [source] : ["/" + source];
  }

  const possibleNormalizedRoutes = [""];
  let slugCnt = 1;

  function append(suffix: string) {
    for (let i = 0; i < possibleNormalizedRoutes.length; i++) {
      possibleNormalizedRoutes[i] += suffix;
    }
  }

  function fork(suffix: string) {
    const currentLength = possibleNormalizedRoutes.length;
    for (let i = 0; i < currentLength; i++) {
      possibleNormalizedRoutes.push(possibleNormalizedRoutes[i] + suffix);
    }
  }

  for (const token of tokens) {
    if (typeof token === "object") {
      // Make sure the slug is always named.
      const slug = token.name || (slugCnt++ === 1 ? "slug" : `slug${slugCnt}`);
      if (token.modifier === "*") {
        append(`${token.prefix}[[...${slug}]]`);
      } else if (token.modifier === "+") {
        append(`${token.prefix}[...${slug}]`);
      } else if (token.modifier === "") {
        if (token.pattern === "[^\\/#\\?]+?") {
          // A safe slug
          append(`${token.prefix}[${slug}]`);
        } else if (token.pattern === ".*") {
          // An optional catch-all slug
          append(`${token.prefix}[[...${slug}]]`);
        } else if (token.pattern === ".+") {
          // A catch-all slug
          append(`${token.prefix}[...${slug}]`);
        } else {
          // Other regex patterns are not supported. Skip this route.
          return [];
        }
      } else if (token.modifier === "?") {
        if (/^[a-zA-Z0-9_/]*$/.test(token.pattern)) {
          // An optional slug with plain text only, fork the route.
          append(token.prefix);
          fork(token.pattern);
        } else {
          // Optional modifier `?` and regex patterns are not supported.
          return [];
        }
      }
    } else {
      append(token);
    }
  }

  // Ensure leading slash
  return possibleNormalizedRoutes.map((route) => (route.startsWith("/") ? route : "/" + route));
}

/**
 * path-to-regexp's `parse` with its default options, or null when the source
 * can't be parsed or compiled. Mirrors Next.js's tryToParsePath, which also
 * retries compiling with normalized repeat tokens.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/try-to-parse-path.ts
 */
function tryToParsePath(source: string): PathToken[] | null {
  try {
    const tokens = parsePathPattern(source);
    try {
      new RegExp(pathTokensToRegExpSource(tokens));
    } catch {
      new RegExp(pathTokensToRegExpSource(normalizePathTokens(tokens)));
    }
    return tokens;
  } catch {
    return null;
  }
}

// Identify /[param]/ in route string. Ported from Next.js isDynamicRoute
// (strict mode) in packages/next/src/shared/lib/router/utils/is-dynamic.ts.
const TEST_STRICT_ROUTE = /\/\[[^/]+\](?=\/|$)/;

function formatRouteToRouteType(route: string): { isDynamic: boolean; routeType: string } {
  const isDynamic = TEST_STRICT_ROUTE.test(route);
  if (isDynamic) {
    route = route
      .split("/")
      .map((part) => {
        if (part.startsWith("[") && part.endsWith("]")) {
          if (part.startsWith("[...")) {
            // /[...slug]
            return "${CatchAllSlug<T>}";
          } else if (part.startsWith("[[...") && part.endsWith("]]")) {
            // /[[...slug]]
            return "${OptionalCatchAllSlug<T>}";
          }
          // /[slug]
          return "${SafeSlug<T>}";
        }
        return part;
      })
      .join("/");
  }

  return { isDynamic, routeType: route };
}

function serializeRouteTypes(routeTypes: LinkRoute[]): string {
  // Sort the way Next.js does, so the file is stable across runs.
  routeTypes.sort(([a], [b]) => a.localeCompare(b));
  let union = "";
  for (const [route, cause] of routeTypes) {
    union += `\n    | \`${route}\` // ${cause}`;
  }
  return union;
}

/**
 * Render `.next/types/link.d.ts`, which types `href` in `next/link`, the
 * `useRouter`, `redirect` and `permanentRedirect` of `next/navigation`,
 * `action` in `next/form`, and `Route` from `next`.
 *
 * Ported from Next.js: generateLinkTypesFile in
 * packages/next/src/server/lib/router-utils/typegen.ts
 */
function renderLinkTypes(routes: readonly LinkRoute[]): string {
  const staticRouteTypes: LinkRoute[] = [];
  const dynamicRouteTypes: LinkRoute[] = [];

  for (const [route, cause] of routes) {
    const { isDynamic, routeType } = formatRouteToRouteType(route);
    if (isDynamic) {
      dynamicRouteTypes.push([routeType, cause]);
    } else {
      staticRouteTypes.push([routeType, cause]);
    }
  }

  const serializedStaticRouteTypes = serializeRouteTypes(staticRouteTypes);
  const serializedDynamicRouteTypes = serializeRouteTypes(dynamicRouteTypes);

  // If both StaticRoutes and DynamicRoutes are empty, fallback to type 'string & {}'.
  const routeTypesFallback =
    !serializedStaticRouteTypes && !serializedDynamicRouteTypes ? "string & {}" : "";

  return `// This file is generated automatically by Next.js
// Do not edit this file manually

// Type definitions for Next.js routes

/**
 * Internal types used by the Next.js router and Link component.
 * These types are not meant to be used directly.
 * @internal
 */
declare namespace __next_route_internal_types__ {
  type SearchOrHash = \`?\${string}\` | \`#\${string}\`
  type WithProtocol = \`\${string}:\${string}\`

  type Suffix = '' | SearchOrHash

  type SafeSlug<S extends string> = S extends \`\${string}/\${string}\`
    ? never
    : S extends \`\${string}\${SearchOrHash}\`
    ? never
    : S extends ''
    ? never
    : S

  type CatchAllSlug<S extends string> = S extends \`\${string}\${SearchOrHash}\`
    ? never
    : S extends ''
    ? never
    : S

  type OptionalCatchAllSlug<S extends string> =
    S extends \`\${string}\${SearchOrHash}\` ? never : S

  type StaticRoutes = ${serializedStaticRouteTypes || "never"}
  type DynamicRoutes<T extends string = string> = ${serializedDynamicRouteTypes || "never"}

  type RouteImpl<T> = ${
    routeTypesFallback ||
    `
    ${
      // This keeps autocompletion working for static routes.
      "| StaticRoutes"
    }
    | SearchOrHash
    | WithProtocol
    | \`\${StaticRoutes}\${SearchOrHash}\`
    | (T extends \`\${DynamicRoutes<infer _>}\${Suffix}\` ? T : never)
    `
  }
}

declare module 'next' {
  export { default } from 'next/types.js'
  export * from 'next/types.js'

  export type Route<T extends string = string> =
    __next_route_internal_types__.RouteImpl<T>
}

declare module 'next/link' {
  export { useLinkStatus } from 'next/dist/client/link.js'

  import type { LinkProps as OriginalLinkProps } from 'next/dist/client/link.js'
  import type { AnchorHTMLAttributes, DetailedHTMLProps } from 'react'
  import type { UrlObject } from 'url'

  type LinkRestProps = Omit<
    Omit<
      DetailedHTMLProps<
        AnchorHTMLAttributes<HTMLAnchorElement>,
        HTMLAnchorElement
      >,
      keyof OriginalLinkProps
    > &
      OriginalLinkProps,
    'href'
  >

  export type LinkProps<RouteInferType> = LinkRestProps & {
    /**
     * The path or URL to navigate to. This is the only required prop. It can also be an object.
     * @see https://nextjs.org/docs/api-reference/next/link
     */
    href: __next_route_internal_types__.RouteImpl<RouteInferType> | UrlObject
  }

  export default function Link<RouteType>(props: LinkProps<RouteType>): JSX.Element
}

declare module 'next/navigation' {
  export * from 'next/dist/client/components/navigation.js'

  import type { NavigateOptions, PrefetchOptions, AppRouterInstance as OriginalAppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime.js'
  import type { RedirectType } from 'next/dist/client/components/redirect-error.js'
  
  interface AppRouterInstance extends OriginalAppRouterInstance {
    /**
     * Navigate to the provided href.
     * Pushes a new history entry.
     */
    push<RouteType>(href: __next_route_internal_types__.RouteImpl<RouteType>, options?: NavigateOptions): void
    /**
     * Navigate to the provided href.
     * Replaces the current history entry.
     */
    replace<RouteType>(href: __next_route_internal_types__.RouteImpl<RouteType>, options?: NavigateOptions): void
    /**
     * Prefetch the provided href.
     */
    prefetch<RouteType>(href: __next_route_internal_types__.RouteImpl<RouteType>, options?: PrefetchOptions): void
  }

  export function useRouter(): AppRouterInstance;
  
  /**
   * This function allows you to redirect the user to another URL. It can be used in
   * [Server Components](https://nextjs.org/docs/app/building-your-application/rendering/server-components),
   * [Route Handlers](https://nextjs.org/docs/app/building-your-application/routing/route-handlers), and
   * [Server Actions](https://nextjs.org/docs/app/building-your-application/data-fetching/server-actions-and-mutations).
   *
   * - In a Server Component, this will insert a meta tag to redirect the user to the target page.
   * - In a Route Handler, it will serve a 307 to the caller.
   * - In a Server Action, it will perform a client-side navigation when JavaScript is available or serve a 303 for a progressive enhancement form submission.
   * - In a Server Action, type defaults to 'push' and 'replace' elsewhere.
   *
   * Read more: [Next.js Docs: redirect](https://nextjs.org/docs/app/api-reference/functions/redirect)
   */
  export function redirect<RouteType>(
    /** The URL to redirect to */
    url: __next_route_internal_types__.RouteImpl<RouteType>,
    type?: RedirectType
  ): never;
  
  /**
   * This function allows you to redirect the user to another URL. It can be used in
   * [Server Components](https://nextjs.org/docs/app/building-your-application/rendering/server-components),
   * [Route Handlers](https://nextjs.org/docs/app/building-your-application/routing/route-handlers), and
   * [Server Actions](https://nextjs.org/docs/app/building-your-application/data-fetching/server-actions-and-mutations).
   *
   * - In a Server Component, this will insert a meta tag to redirect the user to the target page.
   * - In a Route Handler, it will serve a 308 to the caller.
   * - In a Server Action, it will perform a client-side navigation when JavaScript is available or serve a 303 for a progressive enhancement form submission.
   *
   * Read more: [Next.js Docs: redirect](https://nextjs.org/docs/app/api-reference/functions/redirect)
   */
  export function permanentRedirect<RouteType>(
    /** The URL to redirect to */
    url: __next_route_internal_types__.RouteImpl<RouteType>,
    type?: RedirectType
  ): never;
}

declare module 'next/form' {
  import type { FormProps as OriginalFormProps } from 'next/dist/client/form.js'

  type FormRestProps = Omit<OriginalFormProps, 'action'>

  export type FormProps<RouteInferType> = {
    /**
     * \`action\` can be either a \`string\` or a function.
     * - If \`action\` is a string, it will be interpreted as a path or URL to navigate to when the form is submitted.
     *   The path will be prefetched when the form becomes visible.
     * - If \`action\` is a function, it will be called when the form is submitted. See the [React docs](https://react.dev/reference/react-dom/components/form#props) for more.
     */
    action: __next_route_internal_types__.RouteImpl<RouteInferType> | ((formData: FormData) => void)
  } & FormRestProps

  export default function Form<RouteType>(props: FormProps<RouteType>): JSX.Element
}
`;
}

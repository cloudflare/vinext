/**
 * Checks that every App Router segment file a render uses default-exports a
 * React component, as Next.js does in development and while prerendering.
 *
 * Ported from Next.js: packages/next/src/server/app-render/create-component-tree.tsx
 * (`errorMissingDefaultExport` and the `isValidElementType` checks in
 * `createComponentTreeInternal`).
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
 *
 * Kept out of the shared request path: the element builder imports it only
 * when the render checks segments (dev, or the build's prerender).
 */
import { isAppPageRouteGroupSegment } from "./app-page-segment-state.js";
import { SIBLING_PAGE_INTERCEPT_SLOT_KEY } from "./app-rsc-route-matching.js";
import {
  VINEXT_PRERENDER_NOT_FOUND_RENDER_ERROR,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
} from "./headers.js";

type SegmentConvention =
  | "page"
  | "layout"
  | "error"
  | "loading"
  | "not-found"
  | "forbidden"
  | "unauthorized";

type SegmentModule = Readonly<Record<string, unknown>> | null | undefined;
type SegmentModules = readonly SegmentModule[] | null | undefined;

const REACT_FRAGMENT_TYPE = Symbol.for("react.fragment");
const REACT_PROFILER_TYPE = Symbol.for("react.profiler");
const REACT_STRICT_MODE_TYPE = Symbol.for("react.strict_mode");
const REACT_SUSPENSE_TYPE = Symbol.for("react.suspense");
const REACT_SUSPENSE_LIST_TYPE = Symbol.for("react.suspense_list");
const REACT_VIEW_TRANSITION_TYPE = Symbol.for("react.view_transition");
const REACT_OBJECT_TYPES = new Set<unknown>([
  Symbol.for("react.lazy"),
  Symbol.for("react.memo"),
  Symbol.for("react.context"),
  Symbol.for("react.consumer"),
  Symbol.for("react.forward_ref"),
  Symbol.for("react.client.reference"),
]);

/**
 * React's `isValidElementType` (react-is 19, the copy Next.js compiles in as
 * `next/dist/compiled/react-is`).
 */
export function isValidElementType(type: unknown): boolean {
  if (typeof type === "string" || typeof type === "function") return true;
  if (
    type === REACT_FRAGMENT_TYPE ||
    type === REACT_PROFILER_TYPE ||
    type === REACT_STRICT_MODE_TYPE ||
    type === REACT_SUSPENSE_TYPE ||
    type === REACT_SUSPENSE_LIST_TYPE ||
    type === REACT_VIEW_TRANSITION_TYPE
  ) {
    return true;
  }
  if (typeof type !== "object" || type === null) return false;
  return (
    REACT_OBJECT_TYPES.has(Reflect.get(type, "$$typeof")) ||
    Reflect.get(type, "getModuleId") !== undefined
  );
}

/**
 * Next.js's App path for a route's segments (`normalizeAppPath`): route groups
 * and parallel slots are left out, so `(group)/blog/[slug]` is `/blog/[slug]`.
 */
export function createAppPageSegmentPagePath(routeSegments: readonly string[]): string {
  const segments = routeSegments.filter(
    (segment) => segment !== "" && !isAppPageRouteGroupSegment(segment) && !segment.startsWith("@"),
  );
  return `/${segments.join("/")}`;
}

const MISSING_DEFAULT_EXPORT_ERROR = Symbol.for("vinext.missingDefaultExportError");

/** Next.js's `errorMissingDefaultExport`. */
export function createMissingDefaultExportError(
  pagePath: string,
  convention: SegmentConvention,
): Error {
  const normalizedPagePath = pagePath === "/" ? "" : pagePath;
  const error = new Error(
    `The default export is not a React Component in "${normalizedPagePath}/${convention}"`,
  );
  Object.defineProperty(error, MISSING_DEFAULT_EXPORT_ERROR, { value: true });
  return error;
}

/**
 * Next.js's StaticGenBailoutError for a force-dynamic segment in a static
 * export, which fails the page like the missing default export error does.
 * Ported from Next.js: packages/next/src/server/app-render/create-component-tree.tsx
 */
function createForceDynamicExportError(): Error {
  const error = new Error(
    'Page with `dynamic = "force-dynamic"` couldn\'t be exported. `output: "export"` requires all pages be renderable statically because there is no runtime server to dynamically render routes in this output format. Learn more: https://nextjs.org/docs/app/building-your-application/deploying/static-exports',
  );
  Object.defineProperty(error, MISSING_DEFAULT_EXPORT_ERROR, { value: true });
  return error;
}

export function isMissingDefaultExportError(error: unknown): error is Error {
  return error instanceof Error && Reflect.get(error, MISSING_DEFAULT_EXPORT_ERROR) === true;
}

/**
 * The build's prerender response for a page whose tree threw the missing
 * default export error: a 500 marked as a render error, so the build fails,
 * with the error as its body, which the build prints. `null` for any other
 * error.
 */
export function createMissingDefaultExportPrerenderResponse(
  error: unknown,
  marker: "1" | typeof VINEXT_PRERENDER_NOT_FOUND_RENDER_ERROR = "1",
): Response | null {
  if (!isMissingDefaultExportError(error)) return null;
  return createPrerenderRenderErrorResponse(error, marker);
}

/**
 * The build's prerender response for any error of a render it fails: a 500
 * marked as a render error, with the error as its body, which the build
 * prints.
 */
export function createPrerenderRenderErrorResponse(
  error: unknown,
  marker: "1" | typeof VINEXT_PRERENDER_NOT_FOUND_RENDER_ERROR,
): Response {
  return new Response(String(error), {
    status: 500,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      [VINEXT_PRERENDER_RENDER_ERROR_HEADER]: marker,
    },
  });
}

/**
 * Next.js's App path of the page a route miss renders, whose root segment holds
 * the root layout (or global-not-found) and the root boundary files.
 */
export const APP_NOT_FOUND_PAGE_PATH = "/_not-found";

/** A segment module's component, read as Next.js's `interopDefault` reads it. */
function hasValidDefaultExport(module: Readonly<Record<string, unknown>>): boolean {
  return isValidElementType(module.default || module);
}

/**
 * A segment file the render uses, at the depth of the segment it belongs to in
 * the tree (the app directory is 0, a page is one below its folder).
 */
export type AppPageSegmentFile = {
  module: SegmentModule;
  convention: SegmentConvention;
  depth: number;
};

// Within a segment, Next.js checks its layout (or, for a page segment, its
// page), then its error, loading, not-found, forbidden and unauthorized files.
const CONVENTION_ORDER: Readonly<Record<SegmentConvention, number>> = {
  layout: 0,
  page: 0,
  error: 1,
  loading: 2,
  "not-found": 3,
  forbidden: 4,
  unauthorized: 5,
};

/**
 * Throws Next.js's "The default export is not a React Component" error for the
 * first segment file the render uses whose default export isn't a React
 * component. A missing file (`null`/`undefined`) is fine. `pagePath` is the
 * render's App path, as Next.js names every segment of the render by it.
 *
 * Next.js checks a segment's files before it renders the segments below it,
 * so the files are checked from the root down, a segment's in the order above.
 * Next.js renders sibling parallel routes concurrently, so between files of
 * different branches at the same depth either can be reported.
 *
 * While prerendering, Next.js bails out of a segment whose layout (or page)
 * exports `dynamic = "force-dynamic"`, or `revalidate = 0` without force-static
 * in effect, before it checks that segment's files, so neither they nor the
 * files below it are checked: the route renders at runtime instead
 * (createComponentTreeInternal). In a static export, a force-dynamic segment
 * throws Next.js's export error there instead, in dev too. Each segment that sets `dynamic`, other than
 * to "error", decides whether force-static is in effect from there down.
 */
export function assertAppPageSegmentDefaultExports(
  pagePath: string,
  files: readonly AppPageSegmentFile[],
): void {
  const isPrerendering = process.env.VINEXT_PRERENDER === "1";
  // With output: "export", Next.js reads a segment without `dynamic` (or with
  // "auto") as "error", and a force-dynamic segment throws its export error
  // there instead of bailing out.
  const isExport = process.env.__NEXT_CONFIG_OUTPUT === "export";
  const ordered = [...files].sort(
    (left, right) =>
      left.depth - right.depth ||
      CONVENTION_ORDER[left.convention] - CONVENTION_ORDER[right.convention],
  );
  const checked = new Set<object>();
  let forceStatic = false;
  for (const { module, convention } of ordered) {
    // An export rejects a force-dynamic segment before the prerender-only
    // bailouts below, so dev throws it too.
    if (
      isExport &&
      module?.dynamic === "force-dynamic" &&
      (convention === "layout" || convention === "page")
    ) {
      throw createForceDynamicExportError();
    }
    if (isPrerendering && module && (convention === "layout" || convention === "page")) {
      const dynamic =
        isExport && (module.dynamic === undefined || module.dynamic === "auto")
          ? "error"
          : module.dynamic;
      if (dynamic === "force-dynamic") return;
      // `dynamic = "error"` keeps the force-static it inherits.
      if (typeof dynamic === "string" && dynamic !== "error") {
        forceStatic = dynamic === "force-static";
      }
      if (module.revalidate === 0 && !forceStatic) return;
    }
    if (!module || checked.has(module)) continue;
    checked.add(module);
    if (!hasValidDefaultExport(module)) {
      throw createMissingDefaultExportError(pagePath, convention);
    }
  }
}

type PositionedModules = {
  modules: SegmentModules;
  positions?: readonly number[] | null;
};

type AppPageSegmentSlot = {
  name: string;
  layoutIndex: number;
  ownerTreePosition?: number | null;
  configLayouts?: SegmentModules;
  configLayoutTreePositions?: readonly number[] | null;
  default?: SegmentModule;
  error?: SegmentModule;
  errors?: SegmentModules;
  errorTreePositions?: readonly number[] | null;
  layout?: SegmentModule;
  loading?: SegmentModule;
  loadings?: SegmentModules;
  loadingTreePositions?: readonly number[] | null;
  notFound?: SegmentModule;
  notFoundTreePosition?: number | null;
  notFounds?: SegmentModules;
  notFoundTreePositions?: readonly number[] | null;
  page?: SegmentModule;
  pageTreePosition?: number | null;
  routeSegments?: readonly string[] | null;
};

type AppPageSegmentRoute = {
  routeSegments?: readonly string[] | null;
  layouts: SegmentModules;
  layoutTreePositions?: readonly number[] | null;
  error?: SegmentModule;
  errors?: SegmentModules;
  errorPaths?: SegmentModules;
  errorTreePositions?: readonly number[] | null;
  loading?: SegmentModule;
  loadings?: SegmentModules;
  loadingTreePositions?: readonly number[] | null;
  notFound?: SegmentModule;
  notFoundTreePosition?: number | null;
  notFounds?: SegmentModules;
  segmentNotFounds?: SegmentModules;
  segmentNotFoundTreePositions?: readonly number[] | null;
  forbidden?: SegmentModule;
  forbiddenTreePosition?: number | null;
  forbiddens?: SegmentModules;
  segmentForbiddens?: SegmentModules;
  segmentForbiddenTreePositions?: readonly number[] | null;
  unauthorized?: SegmentModule;
  unauthorizedTreePosition?: number | null;
  unauthorizeds?: SegmentModules;
  segmentUnauthorizeds?: SegmentModules;
  segmentUnauthorizedTreePositions?: readonly number[] | null;
  slots?: Readonly<Record<string, AppPageSegmentSlot>> | null;
};

type AppPageSegmentIntercept = {
  interceptSlotKey?: string | null;
  interceptPage?: SegmentModule;
  interceptSourcePageSegments?: readonly string[] | null;
  interceptBranchSegments?: readonly string[] | null;
  interceptLayouts?: SegmentModules;
  interceptLayoutSegments?: readonly (readonly string[])[] | null;
  interceptErrors?: SegmentModules;
  interceptErrorTreePositions?: readonly number[] | null;
  interceptLoadings?: SegmentModules;
  interceptLoadingTreePositions?: readonly number[] | null;
  interceptNotFound?: SegmentModule;
  interceptNotFoundTreePosition?: number | null;
  interceptNotFounds?: SegmentModules;
  interceptNotFoundTreePositions?: readonly number[] | null;
  interceptForbiddens?: SegmentModules;
  interceptForbiddenTreePositions?: readonly number[] | null;
  interceptUnauthorizeds?: SegmentModules;
  interceptUnauthorizedTreePositions?: readonly number[] | null;
};

const INTERCEPTION_MARKER_PREFIXES = ["(.)", "(..)", "(...)"] as const;

/**
 * The slot an interception replaces the page, layouts and boundaries of, found
 * as the route wiring finds its override: by key, or by name when unambiguous.
 */
function findInterceptedSlotKey(
  slots: Readonly<Record<string, AppPageSegmentSlot>>,
  interceptSlotKey: string,
): string | null {
  if (interceptSlotKey in slots) return interceptSlotKey;
  const byName = Object.keys(slots).filter((key) => slots[key]?.name === interceptSlotKey);
  return byName.length === 1 ? byName[0]! : null;
}

/**
 * The tree position of the segment that renders a slot: the folder holding the
 * slot's directory, or else the layout it belongs to (the innermost one when
 * it names none), as the route wiring places it.
 */
function slotOwnerTreePosition(route: AppPageSegmentRoute, slot: AppPageSegmentSlot): number {
  if (slot.ownerTreePosition != null) return slot.ownerTreePosition;
  const layoutIndex = slot.layoutIndex >= 0 ? slot.layoutIndex : (route.layouts?.length ?? 0) - 1;
  return route.layoutTreePositions?.[layoutIndex] ?? Math.max(layoutIndex, 0);
}

/**
 * The App path and segment files of a matched route's render, as Next.js's
 * createComponentTree reaches them: the route's layouts and boundaries, its
 * page (or the default a layout-only render shows), each parallel slot's, and
 * an interception's files in place of the slot (or page) it replaces.
 */
export function collectAppPageSegmentFiles(options: {
  route: AppPageSegmentRoute;
  /** The page the render shows in the route's children. */
  page: SegmentModule;
  rootNotFound?: SegmentModule;
  rootForbidden?: SegmentModule;
  rootUnauthorized?: SegmentModule;
  /**
   * next.config `experimental.authInterrupts`. Next.js loads forbidden and
   * unauthorized files only when it is on (createComponentTreeInternal), so
   * without it none of them is checked, an interception's included.
   */
  authInterrupts?: boolean;
  intercept?: AppPageSegmentIntercept | null;
  /**
   * The render is a slot interception beneath its source route, which the
   * client keeps below the intercepted slot's owner: its page, its segments
   * below the owner and its other slots. As in Next.js, which renders the
   * intercepting route's tree (the segments down to the slot's owner, the
   * intercepting branch, and a default in every other slot), none of those is
   * checked.
   */
  retainsInterceptionSource?: boolean;
  /**
   * Whether a soft navigation keeps the client's mounted content of an
   * unmatched slot. Next.js's client then reuses the slot's active segment and
   * never asks for its default (reuseActiveSegmentInDefaultSlot in
   * client/components/render-tree.ts), so the default isn't checked.
   */
  keepsMountedSlot?: (slot: AppPageSegmentSlot) => boolean;
  /**
   * The indices of the route's layouts the render leaves to the client, which
   * holds them (an uncacheable soft navigation). They aren't rendered, so
   * aren't checked.
   */
  skippedLayoutIndices?: ReadonlySet<number>;
}): { pagePath: string; files: AppPageSegmentFile[] } {
  const { route, intercept } = options;
  let files: AppPageSegmentFile[] = [];
  const withoutAuthInterrupts = (all: AppPageSegmentFile[]) =>
    options.authInterrupts === true
      ? all
      : all.filter((file) => file.convention !== "forbidden" && file.convention !== "unauthorized");
  const add = (module: SegmentModule, convention: SegmentConvention, depth: number): void => {
    if (module) files.push({ module, convention, depth });
  };
  const addAll = (
    { modules, positions }: PositionedModules,
    convention: SegmentConvention,
    base: number,
    fallbackDepth: (index: number) => number,
  ): void => {
    for (const [index, module] of (modules ?? []).entries()) {
      const position = positions?.[index];
      add(module, convention, position === undefined ? fallbackDepth(index) : base + position);
    }
  };

  const routeSegments = route.routeSegments ?? [];
  const leafDepth = routeSegments.length;
  const atLayout = (index: number) => route.layoutTreePositions?.[index] ?? index;
  const atLeaf = () => leafDepth;
  const isIntercepting = !!intercept?.interceptSlotKey && !!intercept.interceptPage;
  const isSiblingIntercept =
    isIntercepting && intercept.interceptSlotKey === SIBLING_PAGE_INTERCEPT_SLOT_KEY;
  const slots = route.slots ?? {};
  const interceptedSlotKey =
    isIntercepting && !isSiblingIntercept
      ? findInterceptedSlotKey(slots, intercept.interceptSlotKey!)
      : null;
  const interceptedSlot = interceptedSlotKey === null ? undefined : slots[interceptedSlotKey];
  // The deepest of the route's own segments the render reaches.
  const retainedSourceCutoff =
    options.retainsInterceptionSource === true && interceptedSlot
      ? slotOwnerTreePosition(route, interceptedSlot)
      : null;

  const skippedLayoutIndices = options.skippedLayoutIndices;
  addAll(
    {
      modules: skippedLayoutIndices?.size
        ? route.layouts?.map((layout, index) => (skippedLayoutIndices.has(index) ? null : layout))
        : route.layouts,
      positions: route.layoutTreePositions,
    },
    "layout",
    0,
    (index) => index,
  );
  // A sibling interception renders its own page in place of the route's.
  if (!isSiblingIntercept) add(options.page, "page", leafDepth + 1);
  // As the route wiring reads them: the per-segment error files at their tree
  // positions, or, for a route without them (a synthetic slot-only route),
  // the error files aligned with its layouts.
  addAll(
    route.errorTreePositions
      ? { modules: route.errorPaths ?? route.errors, positions: route.errorTreePositions }
      : { modules: route.errors, positions: route.layoutTreePositions },
    "error",
    0,
    route.errorTreePositions ? atLeaf : atLayout,
  );
  add(route.error, "error", leafDepth);
  addAll({ modules: route.loadings, positions: route.loadingTreePositions }, "loading", 0, atLeaf);
  add(route.loading, "loading", leafDepth);
  for (const [convention, own, ownPosition, perLayout, perSegment, segmentPositions, root] of [
    [
      "not-found",
      route.notFound,
      route.notFoundTreePosition,
      route.notFounds,
      route.segmentNotFounds,
      route.segmentNotFoundTreePositions,
      options.rootNotFound,
    ],
    [
      "forbidden",
      route.forbidden,
      route.forbiddenTreePosition,
      route.forbiddens,
      route.segmentForbiddens,
      route.segmentForbiddenTreePositions,
      options.rootForbidden,
    ],
    [
      "unauthorized",
      route.unauthorized,
      route.unauthorizedTreePosition,
      route.unauthorizeds,
      route.segmentUnauthorizeds,
      route.segmentUnauthorizedTreePositions,
      options.rootUnauthorized,
    ],
  ] as const) {
    // The route's segment files already hold the root segment's, as the route
    // wiring reads them; without them, the root file stands in.
    if (!segmentPositions) add(root, convention, 0);
    // Aligned with the layouts.
    addAll({ modules: perLayout, positions: route.layoutTreePositions }, convention, 0, atLayout);
    addAll({ modules: perSegment, positions: segmentPositions }, convention, 0, atLeaf);
    add(own, convention, ownPosition ?? leafDepth);
  }

  if (retainedSourceCutoff !== null) {
    files = files.filter((file) => file.depth <= retainedSourceCutoff);
  }

  for (const [slotKey, slot] of Object.entries(slots)) {
    const isInterceptedSlot = slotKey === interceptedSlotKey;
    if (retainedSourceCutoff !== null && !isInterceptedSlot) continue;
    // The slot's own directory, one below the segment that renders it.
    const base = slotOwnerTreePosition(route, slot) + 1;
    const atSlotRoot = () => base;
    // An unmatched slot renders its default as Next.js's `__DEFAULT__`
    // segment, which holds only the default, none of the slot directory's
    // files.
    if (!isInterceptedSlot && !slot.page) {
      if (!options.keepsMountedSlot?.(slot)) add(slot.default, "page", base + 1);
      continue;
    }
    add(slot.layout, "layout", base);
    add(slot.error, "error", base);
    add(slot.loading, "loading", base);
    // An interception replaces the rest of the slot's branch with its own.
    if (isInterceptedSlot) continue;
    addAll(
      { modules: slot.configLayouts, positions: slot.configLayoutTreePositions },
      "layout",
      base,
      atSlotRoot,
    );
    // One below its folder. The manifest's pageTreePosition counts route
    // groups, which are loader-tree segments but absent from routeSegments.
    add(slot.page, "page", base + (slot.pageTreePosition ?? slot.routeSegments?.length ?? 0) + 1);
    addAll({ modules: slot.errors, positions: slot.errorTreePositions }, "error", base, atSlotRoot);
    addAll(
      { modules: slot.loadings, positions: slot.loadingTreePositions },
      "loading",
      base,
      atSlotRoot,
    );
    add(slot.notFound, "not-found", base + (slot.notFoundTreePosition ?? 0));
    addAll(
      { modules: slot.notFounds, positions: slot.notFoundTreePositions },
      "not-found",
      base,
      atSlotRoot,
    );
  }

  if (!isIntercepting) {
    return {
      pagePath: createAppPageSegmentPagePath(routeSegments),
      files: withoutAuthInterrupts(files),
    };
  }

  // An interception's tree positions count from the directory that owns its
  // marker.
  const sourcePageSegments = intercept.interceptSourcePageSegments ?? null;
  const markerIndex =
    sourcePageSegments?.findIndex((segment) =>
      INTERCEPTION_MARKER_PREFIXES.some((prefix) => segment.startsWith(prefix)),
    ) ?? -1;
  const interceptBase = markerIndex >= 0 ? markerIndex : leafDepth;
  const atInterceptLeaf = () => interceptBase + (intercept.interceptBranchSegments?.length ?? 0);
  for (const [index, module] of (intercept.interceptLayouts ?? []).entries()) {
    const segments = intercept.interceptLayoutSegments?.[index];
    add(module, "layout", segments ? interceptBase + segments.length : atInterceptLeaf());
  }
  add(intercept.interceptPage, "page", atInterceptLeaf() + 1);
  for (const [modules, positions, convention] of [
    [intercept.interceptErrors, intercept.interceptErrorTreePositions, "error"],
    [intercept.interceptLoadings, intercept.interceptLoadingTreePositions, "loading"],
    [intercept.interceptNotFounds, intercept.interceptNotFoundTreePositions, "not-found"],
    [intercept.interceptForbiddens, intercept.interceptForbiddenTreePositions, "forbidden"],
    [
      intercept.interceptUnauthorizeds,
      intercept.interceptUnauthorizedTreePositions,
      "unauthorized",
    ],
  ] as const) {
    addAll({ modules, positions }, convention, interceptBase, atInterceptLeaf);
  }
  add(
    intercept.interceptNotFound,
    "not-found",
    intercept.interceptNotFoundTreePosition == null
      ? atInterceptLeaf()
      : interceptBase + intercept.interceptNotFoundTreePosition,
  );

  // Next.js renders the interception as the intercepting route, and names the
  // render by that route's App path.
  return {
    pagePath: createAppPageSegmentPagePath(sourcePageSegments ?? routeSegments),
    files: withoutAuthInterrupts(files),
  };
}

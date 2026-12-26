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
 * when the render checks segments (dev, the build's prerender, or a runtime
 * render of a page that may be stored). The route wiring reports each segment
 * file as it renders it, and the builder checks them afterwards.
 */
import { isAppPageRouteGroupSegment } from "./app-page-segment-state.js";
import {
  VINEXT_PRERENDER_NOT_FOUND_RENDER_ERROR,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
} from "./headers.js";

export type AppPageSegmentConvention =
  | "page"
  | "layout"
  | "error"
  | "loading"
  | "not-found"
  | "forbidden"
  | "unauthorized";

type SegmentModule = Readonly<Record<string, unknown>> | null | undefined;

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
  convention: AppPageSegmentConvention,
): Error {
  const normalizedPagePath = pagePath === "/" ? "" : pagePath;
  const error = new Error(
    `The default export is not a React Component in "${normalizedPagePath}/${convention}"`,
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
  convention: AppPageSegmentConvention;
  depth: number;
};

// Within a segment, Next.js checks its layout (or, for a page segment, its
// page), then its error, loading, not-found, forbidden and unauthorized files.
const CONVENTION_ORDER: Readonly<Record<AppPageSegmentConvention, number>> = {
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
 * While prerendering (the build's prerender, or a runtime render of a page that
 * may be stored), Next.js bails out of a segment whose layout (or page) exports
 * `dynamic = "force-dynamic"`, or `revalidate = 0` without force-static in
 * effect, before it checks that segment's files, so neither they nor the files
 * below it are checked: the route renders dynamically instead
 * (createComponentTreeInternal). Each segment that sets `dynamic`, other than
 * to "error", decides whether force-static is in effect from there down.
 *
 * Returns the config it bailed out at, so the render is dynamic, or null.
 */
export function assertAppPageSegmentDefaultExports(
  pagePath: string,
  files: readonly AppPageSegmentFile[],
  options: { bailsOutOfDynamicSegments?: boolean } = {},
): DynamicSegmentBailout | null {
  const bailsOutOfDynamicSegments =
    options.bailsOutOfDynamicSegments ?? process.env.VINEXT_PRERENDER === "1";
  const ordered = [...files].sort(
    (left, right) =>
      left.depth - right.depth ||
      CONVENTION_ORDER[left.convention] - CONVENTION_ORDER[right.convention],
  );
  const checked = new Set<object>();
  const bailsOutAt = createDynamicSegmentBailoutCheck();
  for (const { module, convention } of ordered) {
    if (bailsOutOfDynamicSegments && (convention === "layout" || convention === "page")) {
      const bailout = bailsOutAt(module);
      if (bailout) return bailout;
    }
    if (!module || checked.has(module)) continue;
    checked.add(module);
    if (!hasValidDefaultExport(module)) {
      throw createMissingDefaultExportError(pagePath, convention);
    }
  }
  return null;
}

/**
 * The config a prerender bails out of a segment at: `dynamic =
 * "force-dynamic"`, or `revalidate = 0` without force-static in effect.
 */
export type DynamicSegmentBailout = "force-dynamic" | "revalidate";

/**
 * Returns a check that, called on each layout (or page) module from the root
 * down, returns the config the render bails out at in that segment, as
 * createComponentTreeInternal reads it: `dynamic` before `revalidate`, and a
 * segment that sets `dynamic`, other than to "error", deciding whether
 * force-static is in effect from there down.
 */
function createDynamicSegmentBailoutCheck(): (
  module: SegmentModule,
) => DynamicSegmentBailout | null {
  let forceStatic = false;
  return (module) => {
    if (!module) return null;
    const dynamic = module.dynamic;
    if (dynamic === "force-dynamic") return "force-dynamic";
    // `dynamic = "error"` keeps the force-static it inherits.
    if (typeof dynamic === "string" && dynamic !== "error") {
      forceStatic = dynamic === "force-static";
    }
    return module.revalidate === 0 && !forceStatic ? "revalidate" : null;
  };
}

/**
 * The config a prerender of the given layout and page modules, from the root
 * down, first bails out at, or null.
 */
export function findDynamicSegmentBailout(
  modules: readonly SegmentModule[],
): DynamicSegmentBailout | null {
  const bailsOutAt = createDynamicSegmentBailoutCheck();
  for (const module of modules) {
    const bailout = bailsOutAt(module);
    if (bailout) return bailout;
  }
  return null;
}

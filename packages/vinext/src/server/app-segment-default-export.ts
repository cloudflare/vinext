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

type AppPageSegmentSlotModules = {
  configLayouts?: SegmentModules;
  default?: SegmentModule;
  error?: SegmentModule;
  errors?: SegmentModules;
  layout?: SegmentModule;
  loading?: SegmentModule;
  loadings?: SegmentModules;
  notFound?: SegmentModule;
  notFounds?: SegmentModules;
  page?: SegmentModule;
};

export type AppPageSegmentModules = {
  /** The page, or the `default` file a layout-only route renders. */
  pages?: SegmentModules;
  layouts?: SegmentModules;
  errors?: SegmentModules;
  loadings?: SegmentModules;
  notFounds?: SegmentModules;
  forbiddens?: SegmentModules;
  unauthorizeds?: SegmentModules;
  slots?: Readonly<Record<string, AppPageSegmentSlotModules>> | null;
};

/**
 * Throws Next.js's "The default export is not a React Component" error for the
 * first segment file the render uses whose default export isn't a React
 * component. A missing file (`null`/`undefined`) is fine. `pagePath` is the
 * route's App path, as Next.js names every segment of the render by it.
 */
export function assertAppPageSegmentDefaultExports(
  pagePath: string,
  modules: AppPageSegmentModules,
): void {
  const checked = new Set<object>();
  const check = (module: SegmentModule, convention: SegmentConvention): void => {
    if (!module || checked.has(module)) return;
    checked.add(module);
    if (!hasValidDefaultExport(module)) {
      throw createMissingDefaultExportError(pagePath, convention);
    }
  };
  const checkAll = (list: SegmentModules, convention: SegmentConvention): void => {
    for (const module of list ?? []) check(module, convention);
  };

  // Next.js checks each segment's layout or page, then its error, loading,
  // not-found, forbidden and unauthorized files.
  checkAll(modules.layouts, "layout");
  checkAll(modules.pages, "page");
  checkAll(modules.errors, "error");
  checkAll(modules.loadings, "loading");
  checkAll(modules.notFounds, "not-found");
  checkAll(modules.forbiddens, "forbidden");
  checkAll(modules.unauthorizeds, "unauthorized");

  for (const slot of Object.values(modules.slots ?? {})) {
    check(slot.layout, "layout");
    checkAll(slot.configLayouts, "layout");
    // A slot renders its page when it has one, and its default otherwise.
    check(slot.page ?? slot.default, "page");
    check(slot.error, "error");
    checkAll(slot.errors, "error");
    check(slot.loading, "loading");
    checkAll(slot.loadings, "loading");
    check(slot.notFound, "not-found");
    checkAll(slot.notFounds, "not-found");
  }
}

/**
 * Next.js's check that every file of a rendered App Router tree default-exports
 * a React component, ported from
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/app-render/create-component-tree.tsx
 * (`errorMissingDefaultExport`, lines 113-120, and its callers, lines 428-461).
 *
 * Next.js runs it only in development and while prerendering: a production
 * request skips it, so a broken file can't cost every request the check. A
 * file that's missing stays out of it, as Next.js reads only the files the
 * route has.
 */
import { patternToNextFormat } from "../routing/route-validation.js";

/** The file conventions Next.js names in the error, its `modType` included. */
export type AppPageDefaultExportConvention =
  | "page"
  | "layout"
  | "error"
  | "loading"
  | "not-found"
  | "forbidden"
  | "unauthorized";

export type AppPageDefaultExportEntry = {
  convention: AppPageDefaultExportConvention;
  module: unknown;
};

// The element types react-is's `isValidElementType` accepts, by the symbols
// React registers them under, so the check needs no copy of react-is.
const REACT_ELEMENT_TYPE_SYMBOLS = new Set<unknown>([
  Symbol.for("react.fragment"),
  Symbol.for("react.profiler"),
  Symbol.for("react.strict_mode"),
  Symbol.for("react.suspense"),
  Symbol.for("react.suspense_list"),
  Symbol.for("react.view_transition"),
]);
const REACT_OBJECT_TYPE_SYMBOLS = new Set<unknown>([
  Symbol.for("react.lazy"),
  Symbol.for("react.memo"),
  Symbol.for("react.context"),
  Symbol.for("react.consumer"),
  Symbol.for("react.forward_ref"),
  Symbol.for("react.client.reference"),
]);

function isValidElementType(type: unknown): boolean {
  if (typeof type === "string" || typeof type === "function") return true;
  if (REACT_ELEMENT_TYPE_SYMBOLS.has(type)) return true;
  if (typeof type !== "object" || type === null) return false;
  const candidate = type as { $$typeof?: unknown; getModuleId?: unknown };
  return REACT_OBJECT_TYPE_SYMBOLS.has(candidate.$$typeof) || candidate.getModuleId !== undefined;
}

/**
 * Whether a render reports a file whose default export isn't a component:
 * in development, and in the build's prerender, as Next.js does.
 */
export function reportsInvalidAppPageDefaultExports(isProduction: boolean): boolean {
  return !isProduction || process.env.VINEXT_PRERENDER === "1";
}

/**
 * Next.js's error, with the route's path as Next.js writes it: route groups
 * already dropped by the pattern, and `[param]` segments. Next.js names the
 * page's path for every file, a layout's included.
 */
export function createAppPageDefaultExportError(
  routePattern: string,
  convention: AppPageDefaultExportConvention,
): Error {
  const pagePath = patternToNextFormat(routePattern);
  const normalizedPagePath = pagePath === "/" ? "" : pagePath;
  return new Error(
    `The default export is not a React Component in "${normalizedPagePath}/${convention}"`,
  );
}

/**
 * Throws Next.js's error for the first file whose default export isn't a
 * component. Entries go root first, each segment's files in Next.js's order,
 * as its tree walk reaches them. Like Next.js's `interopDefault`, a module
 * without a default export stands for its own export, which is never a
 * component.
 */
export function assertAppPageDefaultExports(
  routePattern: string,
  entries: Iterable<AppPageDefaultExportEntry>,
): void {
  const checked = new Set<unknown>();
  for (const { convention, module } of entries) {
    if (module === null || module === undefined || checked.has(module)) continue;
    checked.add(module);
    const exported = (module as { default?: unknown }).default || module;
    if (!isValidElementType(exported)) {
      throw createAppPageDefaultExportError(routePattern, convention);
    }
  }
}

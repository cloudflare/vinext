/**
 * The stylesheets of each route segment a render includes, which the payload
 * carries for `RouteStylesheets` (shims/route-stylesheets.tsx) to link in the
 * browser as that segment renders.
 */
import { createElement, type ReactElement, type ReactNode } from "react";
import { getPagesClientAssets } from "vinext/server/pages-client-assets";
import { RouteStylesheets } from "vinext/shims/route-stylesheets";

const routeModuleStylesheetKeys = new WeakMap<object, string>();

/**
 * Records, as a route module loads in a production build, the key its
 * stylesheets are listed under in the build's `routeStylesheets` (plugin-rsc's
 * `serverResources` key: the module's path from the root). Returns the module,
 * so it chains onto the module's `import()`.
 */
export function registerRouteModuleStylesheetKey<TModule>(module: TModule, key: string): TModule {
  if (typeof module === "object" && module !== null) routeModuleStylesheetKeys.set(module, key);
  return module;
}

/**
 * The crossOrigin the route's stylesheets link with: next.config's, as vinext
 * links client stylesheets (server/app-streamed-client-references.ts), and
 * anonymous when that's unset, as plugin-rsc and Vite's preload helper do.
 */
function routeStylesheetCrossOrigin(): "anonymous" | "use-credentials" {
  return getPagesClientAssets().crossOrigin || "anonymous";
}

/** The stylesheets of a route segment's module. */
function routeModuleStylesheets(module: unknown): readonly string[] {
  const routeStylesheets = getPagesClientAssets().routeStylesheets;
  if (!routeStylesheets || typeof module !== "object" || module === null) return [];
  const key = routeModuleStylesheetKeys.get(module);
  return key === undefined ? [] : (routeStylesheets[key] ?? []);
}

/**
 * Wraps the element a route segment renders (a layout, a template, a page or a
 * slot's default) in the `RouteStylesheets` that links its module's
 * stylesheets, where the segment renders: in the order the layouts above it
 * render it, and only when they do. A segment with none (any segment in dev)
 * renders as it is.
 */
export function wrapSegmentStylesheets(
  element: ReactElement,
  module: unknown,
): ReturnType<typeof createElement>;
export function wrapSegmentStylesheets(element: ReactNode, module: unknown): ReactNode;
export function wrapSegmentStylesheets(element: ReactNode, module: unknown): ReactNode {
  if (element == null) return element;
  const hrefs = routeModuleStylesheets(module);
  if (hrefs.length === 0) return element;
  return createElement(
    RouteStylesheets,
    { hrefs, crossOrigin: routeStylesheetCrossOrigin() },
    element,
  );
}

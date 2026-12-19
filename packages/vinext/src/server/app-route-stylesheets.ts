/**
 * The stylesheets of the route segments a render includes, which the payload
 * carries for `RouteStylesheets` (shims/route-stylesheets.tsx) to link in the
 * browser before the route's segments render.
 */
import { getPagesClientAssets } from "vinext/server/pages-client-assets";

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
export function routeStylesheetCrossOrigin(): "anonymous" | "use-credentials" {
  return getPagesClientAssets().crossOrigin || "anonymous";
}

/** The stylesheets of `modules`, in order, each once. */
export function collectRouteModuleStylesheets(modules: Iterable<unknown>): string[] {
  const routeStylesheets = getPagesClientAssets().routeStylesheets;
  if (!routeStylesheets) return [];
  const hrefs = new Set<string>();
  for (const module of modules) {
    if (typeof module !== "object" || module === null) continue;
    const key = routeModuleStylesheetKeys.get(module);
    if (key === undefined) continue;
    for (const href of routeStylesheets[key] ?? []) hrefs.add(href);
  }
  return [...hrefs];
}

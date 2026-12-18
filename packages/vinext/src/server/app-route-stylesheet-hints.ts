/**
 * Flight stylesheet hints for the route segments a render includes.
 *
 * @vitejs/plugin-rsc links a server component's CSS with `<link
 * rel="stylesheet" precedence>` elements, which React inserts into the
 * document only as it commits. A client render (the error shell's fallback,
 * a soft navigation) can load a `next/dynamic` chunk before that: React.lazy
 * calls its loader as it renders, and Vite's preload helper then appends the
 * chunk's stylesheets at the end of `<head>`. A global stylesheet the route
 * also links then lands after the route's CSS modules and overrides them.
 *
 * `ReactDOM.preinit` in the RSC render emits a hint that the Flight client
 * applies as soon as it reads the row, before it renders anything, so the
 * route's stylesheets are in the document, in the order the route links them,
 * before any chunk the render loads looks for them. In SSR, Fizz links them
 * from the same hints, and React dedupes them with plugin-rsc's links by href.
 */
import { preinit } from "react-dom";
import { getPagesClientAssets } from "vinext/server/pages-client-assets";

/**
 * The precedence plugin-rsc links server components' CSS with (see also
 * STYLESHEET_PRECEDENCE_ANCHOR in app-ssr-stream.ts).
 */
const SERVER_STYLESHEET_PRECEDENCE = "vite-rsc/importer-resources";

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

/** Emits a stylesheet hint for each href while Flight renders it. Renders nothing. */
export function RouteStylesheetHints({ hrefs }: { hrefs: readonly string[] }): null {
  for (const href of hrefs) {
    preinit(href, {
      as: "style",
      precedence: SERVER_STYLESHEET_PRECEDENCE,
      // As plugin-rsc's links: React keeps the first props it sees for a href.
      crossOrigin: "anonymous",
    });
  }
  return null;
}

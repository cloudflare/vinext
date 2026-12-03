export type PagesRouterComponentsMap = Record<
  string,
  { __appRouter: true } | Record<string, unknown>
>;

const COMPONENTS_KEY = Symbol.for("vinext.pagesRouter.components");
type GlobalWithComponents = typeof globalThis & {
  [COMPONENTS_KEY]?: PagesRouterComponentsMap;
};

export function getPagesRouterComponentsMap(): PagesRouterComponentsMap {
  const globalState = globalThis as GlobalWithComponents;
  let components = globalState[COMPONENTS_KEY];
  if (!components) {
    components = {};
    globalState[COMPONENTS_KEY] = components;
  }
  return components;
}

const RENDERED_ROUTES_KEY = Symbol.for("vinext.pagesRouter.renderedRoutes");
type GlobalWithRenderedRoutes = typeof globalThis & {
  [RENDERED_ROUTES_KEY]?: Set<string>;
};

function getRenderedPagesRoutes(): Set<string> {
  const globalState = globalThis as GlobalWithRenderedRoutes;
  let routes = globalState[RENDERED_ROUTES_KEY];
  if (!routes) {
    routes = new Set();
    globalState[RENDERED_ROUTES_KEY] = routes;
  }
  return routes;
}

/**
 * Remember a Pages route (`__NEXT_DATA__.page`) the router has rendered.
 * Next.js keeps the route info of every rendered route in `components`, so a
 * prefetch never replaces it with the App Router marker, and storing it
 * replaces a marker a prefetch wrote while the route was loading. vinext's
 * `components` only holds markers, so it tracks those routes here.
 */
export function recordRenderedPagesRoute(route: string | undefined): void {
  if (route === undefined) return;
  getRenderedPagesRoutes().add(route);
  const components = getPagesRouterComponentsMap();
  const entry = components[route];
  if (entry !== undefined && "__appRouter" in entry) delete components[route];
}

/** Whether the router has rendered the Pages route `route`. */
export function hasRenderedPagesRoute(route: string): boolean {
  return getRenderedPagesRoutes().has(route);
}

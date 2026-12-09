import { resolveClientRuntimeModule, resolveRuntimeEntryModule } from "./runtime-entry-module.js";
import type {
  VinextLinkPrefetchIntercept,
  VinextLinkPrefetchRoute,
  VinextPagesLinkPrefetchRoute,
} from "../client/vinext-next-data.js";
import { toClientRewrites } from "../client/client-rewrites.js";
import type { AppRoute } from "../routing/app-router.js";
import { patternsStructurallyEquivalent, type RouteManifest } from "../routing/app-route-graph.js";
import { toBrowserRouteManifestWire } from "../routing/browser-route-manifest.js";
import { hashRoutePatternParts } from "../routing/hashed-route-patterns.js";
import type { NextI18nConfig, NextRewrite } from "../config/next-config.js";

/**
 * Generate the virtual browser entry module.
 *
 * This runs in the client (browser). It hydrates the page from the
 * embedded RSC payload and handles client-side navigation by re-fetching
 * RSC streams.
 */
export function generateBrowserEntry(
  routes: readonly AppRoute[] = [],
  pagesPrefetchRoutes: readonly VinextPagesLinkPrefetchRoute[] = [],
  rewrites: { afterFiles: NextRewrite[]; beforeFiles: NextRewrite[]; fallback: NextRewrite[] } = {
    afterFiles: [],
    beforeFiles: [],
    fallback: [],
  },
  i18n: Pick<NextI18nConfig, "defaultLocale" | "domains" | "locales"> | null | undefined = null,
  classifier?: AppRouteDynamicRenderClassifier,
  instantConfigReader?: AppRouteInstantConfigReader,
  hasPartialPrefetching?: (route: AppRoute) => boolean,
  prefetchHintsReader?: AppRoutePrefetchHintsReader,
): string {
  const entryPath = resolveRuntimeEntryModule("app-browser-entry");
  const reactInstanceBootstrapPath = resolveClientRuntimeModule("react-instance-bootstrap");
  const canonicalLocationPath = resolveClientRuntimeModule("canonical-location");
  const prefetchRoutes = toLinkPrefetchRoutes(
    routes,
    classifier,
    instantConfigReader,
    hasPartialPrefetching,
    prefetchHintsReader,
  );
  // Route handlers only feed hybrid App/Pages ownership. An App-only client
  // learns a handler URL from its non-Flight response (a prefetch miss, then a
  // document navigation), like Next.js, so it gets none (issue #3624).
  const routeHandlers = pagesPrefetchRoutes.length > 0 ? toHashedRouteHandlerRoutes(routes) : [];
  const clientRewrites = toClientRewrites(rewrites);
  // Hybrid route ownership matches config rewrites against the
  // default-locale-prefixed pathname, as the server does.
  const configDefaultLocale = i18n
    ? {
        defaultLocale: i18n.defaultLocale,
        domains: i18n.domains?.map(({ domain, defaultLocale, http }) => ({
          domain,
          defaultLocale,
          ...(http ? { http } : {}),
        })),
      }
    : undefined;

  return `import ${JSON.stringify(reactInstanceBootstrapPath)};
import ${JSON.stringify(canonicalLocationPath)};

window.__VINEXT_LINK_PREFETCH_ROUTES__ = ${JSON.stringify(prefetchRoutes)};
window.__VINEXT_APP_ROUTE_HANDLERS__ = ${JSON.stringify(routeHandlers)};
// Pages route manifest for hybrid ownership decisions. In a hybrid
// app+pages build the user can land on an App page, so the App browser
// entry must also expose the Pages manifest (the Pages client entry does
// the same — whichever entry runs first emits both globals).
window.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = ${JSON.stringify(pagesPrefetchRoutes)};
window.__VINEXT_CLIENT_REWRITES__ = ${JSON.stringify(clientRewrites)};
window.__VINEXT_LOCALES__ = ${JSON.stringify(i18n?.locales ?? [])};
window.__VINEXT_CONFIG_DEFAULT_LOCALE__ = ${JSON.stringify(configDefaultLocale)};
import ${JSON.stringify(entryPath)};`;
}

/**
 * Filter for routes that should appear in the `__VINEXT_LINK_PREFETCH_ROUTES__`
 * manifest. Exported so the Pages Router client entry can reuse it when
 * emitting the same manifest for hybrid builds — see issue #1526 and
 * `pages-client-entry.ts`.
 */
function isLinkPrefetchRoute(route: AppRoute): boolean {
  if (route.pagePath !== null) return true;
  return route.routePath === null && route.layouts.length > 0;
}

/**
 * App route handlers for hybrid App/Pages ownership, with their static
 * segments hashed so the client never receives their paths in plain text.
 */
export function toHashedRouteHandlerRoutes(routes: readonly AppRoute[]): VinextLinkPrefetchRoute[] {
  return routes.flatMap((route) =>
    isLinkPrefetchRoute(route)
      ? []
      : [
          {
            canPrefetchLoadingShell: false,
            documentOnly: true,
            isDynamic: route.isDynamic,
            patternParts: hashRoutePatternParts(route.patternParts),
          },
        ],
  );
}

function requiresDynamicNavigationRequest(route: AppRoute): boolean {
  return route.isDynamic && route.parallelSlots.length > 0;
}

function splitPatternParts(pattern: string): string[] {
  return pattern.split("/").filter(Boolean);
}

type AppRouteIntercept = AppRoute["siblingIntercepts"][number];

/** Reads, at build time, which App pages Next.js renders on every request. */
/** Reads `unstable_instant` configs, as `AppRouteDynamicRenderClassifier` reads segment configs. */
export type AppRouteInstantConfigReader = {
  route(route: AppRoute): "runtime" | "static" | null;
  intercept(
    intercept: AppRouteIntercept,
    layoutPaths: readonly string[],
  ): "runtime" | "static" | null;
};

/**
 * Reads the prefetch hints segment configs give the client
 * (`AppPagePrefetchHints`), for routes and intercepting pages alike.
 */
export type AppRoutePrefetchHintsReader = {
  route(route: AppRoute): AppRoutePrefetchHints;
  intercept(intercept: AppRouteIntercept, layoutPaths: readonly string[]): AppRoutePrefetchHints;
};

type AppRoutePrefetchHints = { prefetchDisabled?: true; instantFalse?: true };

export type AppRouteDynamicRenderClassifier = {
  route(route: AppRoute): boolean;
  /**
   * `layoutPaths` holds the layouts above the intercepting page outside its
   * own branch: the source route's, and the slot's. `slotDefaultPaths` holds
   * the defaults of the other slots of those layouts down to a slot
   * intercept's owner.
   */
  intercept(
    intercept: AppRouteIntercept,
    layoutPaths: readonly string[],
    slotDefaultPaths: readonly (string | null)[],
  ): boolean;
};

function interceptTargetsRoute(interceptTargetPattern: string, route: AppRoute): boolean {
  return patternsStructurallyEquivalent(
    splitPatternParts(interceptTargetPattern),
    route.patternParts,
  );
}

function hasLoadingBoundary(route: AppRoute, hasSiblingInterceptLoading: boolean): boolean {
  return (
    route.loadingPath !== null ||
    (route.loadingPaths?.some((_, index) => (route.loadingTreePositions?.[index] ?? 0) > 0) ??
      false) ||
    // Position 0 is already shared only for the main route tree. For a parallel
    // slot or intercepted subtree it is that subtree's local root and must
    // still be advertised as a loading shell.
    route.parallelSlots.some(
      (slot) =>
        slot.loadingPath !== null ||
        (slot.loadingPaths?.length ?? 0) > 0 ||
        slot.interceptingRoutes.some(
          (intercept) =>
            interceptTargetsRoute(intercept.targetPattern, route) &&
            (intercept.loadingPaths?.length ?? 0) > 0,
        ),
    ) ||
    hasSiblingInterceptLoading
  );
}

/**
 * The client router filter's dynamic prefixes for interception routes, which
 * vinext keeps as metadata rather than as App routes. Next.js converts a
 * dynamic interception path (`/feed/(.)photo/[id]`) to the route it
 * intercepts and stores that route's static prefix (`/feed/photo`). An
 * interception path is dynamic when its intercepting route or its target is.
 * A static one stays in Next's static filter with its `(.)` marker, which no
 * URL matches, so it is left out.
 *
 * Ported from Next.js: `packages/next/src/lib/create-client-router-filter.ts`.
 */
export function toClientRouterFilterInterceptPrefixes(routes: readonly AppRoute[]): string[] {
  const prefixes = new Set<string>();
  const isDynamic = (parts: readonly string[]) => parts.some((part) => part.startsWith(":"));
  for (const route of routes) {
    const intercepts = [
      ...route.siblingIntercepts,
      ...route.parallelSlots.flatMap((slot) => slot.interceptingRoutes),
    ];
    for (const intercept of intercepts) {
      const targetParts = splitPatternParts(intercept.targetPattern);
      if (!isDynamic(targetParts) && !isDynamic(splitPatternParts(intercept.sourceMatchPattern))) {
        continue;
      }
      const dynamicIndex = targetParts.findIndex((part) => part.startsWith(":"));
      const prefix = targetParts.slice(0, dynamicIndex === -1 ? undefined : dynamicIndex);
      if (prefix.length > 0) prefixes.add("/" + prefix.join("/"));
    }
  }
  return [...prefixes];
}

/** Project an `AppRoute` down to the public `VinextLinkPrefetchRoute` shape. */
export function toLinkPrefetchRoute(
  route: AppRoute,
  hasSiblingInterceptLoading = route.siblingIntercepts.some(
    (intercept) =>
      interceptTargetsRoute(intercept.targetPattern, route) &&
      (intercept.loadingPaths?.length ?? 0) > 0,
  ),
  rendersDynamically = false,
): VinextLinkPrefetchRoute {
  return {
    canPrefetchLoadingShell: hasLoadingBoundary(route, hasSiblingInterceptLoading),
    patternParts: [...route.patternParts],
    isDynamic: route.isDynamic,
    ...(rendersDynamically ? { rendersDynamically: true } : {}),
    ...(requiresDynamicNavigationRequest(route) ? { requiresDynamicNavigationRequest: true } : {}),
    ...((route.rootParamNames?.length ?? 0) > 0 ? { hasRootParams: true } : {}),
  };
}

/**
 * Project App routes together so sibling-intercept loading is applied to its
 * target route. `classifier` reads each route's segment config, and each
 * intercepting page's, which applies to its target route. `instantConfigReader`
 * reads their `unstable_instant` configs the same way.
 */
export function toLinkPrefetchRoutes(
  routes: readonly AppRoute[],
  classifier?: AppRouteDynamicRenderClassifier,
  instantConfigReader?: AppRouteInstantConfigReader,
  hasPartialPrefetching?: (route: AppRoute) => boolean,
  prefetchHintsReader?: AppRoutePrefetchHintsReader,
): VinextLinkPrefetchRoute[] {
  const siblingInterceptLoadingTargets: string[][] = [];
  for (const route of routes) {
    for (const intercept of route.siblingIntercepts) {
      if ((intercept.loadingPaths?.length ?? 0) > 0) {
        siblingInterceptLoadingTargets.push(splitPatternParts(intercept.targetPattern));
      }
    }
  }
  const intercepts =
    classifier || instantConfigReader || prefetchHintsReader
      ? collectClassifiedIntercepts(routes, classifier, instantConfigReader, prefetchHintsReader)
      : [];

  return routes.filter(isLinkPrefetchRoute).map((route) => {
    const prefetchRoute = toLinkPrefetchRoute(
      route,
      siblingInterceptLoadingTargets.some((targetParts) =>
        patternsStructurallyEquivalent(targetParts, route.patternParts),
      ),
      classifier?.route(route) ?? false,
    );
    const instant = instantConfigReader?.route(route) ?? null;
    const instantRoute = instant !== null ? { ...prefetchRoute, instant } : prefetchRoute;
    const partialRoute =
      hasPartialPrefetching?.(route) === true
        ? { ...instantRoute, partialPrefetching: true as const }
        : instantRoute;
    const classifiedRoute = { ...partialRoute, ...prefetchHintsReader?.route(route) };
    const routeIntercepts = intercepts
      .filter(({ targetPatternParts }) =>
        interceptTargetMayMatchRoute(targetPatternParts, route.patternParts),
      )
      .map(({ intercept }) => intercept);
    return routeIntercepts.length > 0
      ? { ...classifiedRoute, intercepts: routeIntercepts }
      : classifiedRoute;
  });
}

/**
 * Whether some URL matches both the intercept's target and the route:
 * `/foo/:id` also intercepts a static `/foo/static` route, and `/:name/static`
 * crosses `/foo/:id` at `/foo/static`. A catch-all counts as overlapping; the
 * client checks the URL against the intercept's own target pattern anyway.
 */
function interceptTargetMayMatchRoute(
  targetPatternParts: readonly string[],
  routePatternParts: readonly string[],
): boolean {
  const isParam = (part: string) => part.startsWith(":");
  const isCatchAll = (part: string) => isParam(part) && (part.endsWith("+") || part.endsWith("*"));
  for (let index = 0; ; index++) {
    const target = targetPatternParts[index];
    const route = routePatternParts[index];
    if (target === undefined || route === undefined) {
      const rest = target ?? route;
      return rest === undefined || (isCatchAll(rest) && rest.endsWith("*"));
    }
    if (isCatchAll(target) || isCatchAll(route)) return true;
    if (!isParam(target) && !isParam(route) && target !== route) return false;
  }
}

/**
 * Every intercepting page once, with its classification. A slot's intercepts
 * are listed on each route that shares the slot. The intercepted response also
 * renders branches of its source route that the intercepting page's tree
 * doesn't cover, such as other slots, so a source route that renders
 * dynamically makes the intercept dynamic too. The client also counts the
 * descendant route an interception context resolves to.
 */
function collectClassifiedIntercepts(
  routes: readonly AppRoute[],
  classifier: AppRouteDynamicRenderClassifier | undefined,
  instantConfigReader: AppRouteInstantConfigReader | undefined,
  prefetchHintsReader: AppRoutePrefetchHintsReader | undefined,
): { intercept: VinextLinkPrefetchIntercept; targetPatternParts: string[] }[] {
  const sources = new Map<
    string,
    {
      intercept: AppRouteIntercept;
      layoutPaths: readonly string[];
      route: AppRoute;
      slotDefaultPaths: readonly (string | null)[];
    }
  >();
  const add = (
    intercept: AppRouteIntercept,
    layoutPaths: readonly string[],
    route: AppRoute,
    slotDefaultPaths: readonly (string | null)[] = [],
  ) => {
    const key = `${intercept.sourceMatchPattern}\0${intercept.pagePath}`;
    const seen = sources.get(key);
    // Prefer the route that owns the intercept over one that shares its slot.
    if (
      seen &&
      (seen.route.pattern === intercept.sourceMatchPattern ||
        route.pattern !== intercept.sourceMatchPattern)
    ) {
      return;
    }
    sources.set(key, { intercept, layoutPaths, route, slotDefaultPaths });
  };
  for (const route of routes) {
    for (const slot of route.parallelSlots) {
      const slotLayoutPaths = slot.layoutPath ? [...route.layouts, slot.layoutPath] : route.layouts;
      // The intercepting route's tree shows every other slot of the layouts
      // down to the slot's owner in its default.
      const slotDefaultPaths = route.parallelSlots
        .filter(
          (other) =>
            other !== slot && (other.ownerTreePosition ?? 0) <= (slot.ownerTreePosition ?? 0),
        )
        .map((other) => other.defaultPath);
      for (const intercept of slot.interceptingRoutes) {
        add(intercept, slotLayoutPaths, route, slotDefaultPaths);
      }
    }
    for (const intercept of route.siblingIntercepts) add(intercept, route.layouts, route);
  }
  return [...sources.values()].map(({ intercept, layoutPaths, route, slotDefaultPaths }) => {
    const allLayoutPaths = [...layoutPaths, ...intercept.layoutPaths];
    const rendersDynamically =
      classifier !== undefined &&
      (classifier.intercept(intercept, allLayoutPaths, slotDefaultPaths) ||
        classifier.route(route));
    const instant = instantConfigReader?.intercept(intercept, allLayoutPaths) ?? null;
    const targetPatternParts = splitPatternParts(intercept.targetPattern);
    return {
      intercept: {
        sourcePatternParts: splitPatternParts(intercept.sourceMatchPattern),
        targetPatternParts,
        ...(rendersDynamically ? { rendersDynamically: true } : {}),
        ...(instant !== null ? { instant } : {}),
        ...prefetchHintsReader?.intercept(intercept, allLayoutPaths),
      },
      targetPatternParts,
    };
  });
}

/**
 * Generate the virtual module that holds the browser RouteManifest.
 *
 * The App browser runtime imports it dynamically when hydration starts, so the
 * manifest, which grows with every route, stays out of the entry chunk. The
 * JSON string keeps the parse on V8's fast JSON path.
 */
export function generateBrowserRouteManifestModule(routeManifest: RouteManifest | null): string {
  if (routeManifest === null) return "export default null;";
  return `export default JSON.parse(${JSON.stringify(
    JSON.stringify(toBrowserRouteManifestWire(routeManifest)),
  )});`;
}

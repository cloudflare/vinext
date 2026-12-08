/**
 * Pages Router client hydration entry generator.
 *
 * Generates the virtual client entry module (`virtual:vinext-client-entry`).
 * This is the entry point for `vite build` (client bundle). It maps route
 * patterns to dynamic imports of page modules so Vite code-splits each page
 * into its own chunk. At runtime it reads __NEXT_DATA__ to determine which
 * page to hydrate.
 *
 * Extracted from index.ts.
 */
import { readFile } from "node:fs/promises";
import {
  pagesRouter,
  patternToNextFormat as pagesPatternToNextFormat,
  type Route,
} from "../routing/pages-router.js";
import { createValidFileMatcher } from "../routing/file-matcher.js";
import { type ResolvedNextConfig } from "../config/next-config.js";
import type {
  VinextLinkPrefetchRoute,
  VinextPagesLinkPrefetchRoute,
} from "../client/vinext-next-data.js";
import { toClientRedirects } from "../client/client-redirects.js";
import { toClientRewrites } from "../client/client-rewrites.js";
import { findRouteFileWithExts } from "./pages-entry-helpers.js";
import { toSlash } from "pathslash";
import { hasExportedName, type StaticMiddlewareMatcher } from "../build/report.js";
import { resolveClientRuntimeModule } from "./runtime-entry-module.js";
import { compileMiddlewareMatcherPattern } from "../server/middleware-matcher-pattern.js";

export function compileClientMiddlewareMatchers(
  matcher: StaticMiddlewareMatcher | undefined,
): unknown[] | undefined {
  if (matcher === undefined) return undefined;

  const entries = typeof matcher === "string" ? [matcher] : matcher;
  return entries.map((entry) => {
    const source = typeof entry === "string" ? entry : entry.source;
    const compiled = compileMiddlewareMatcherPattern(source);
    if (!compiled.regexp) return entry;
    return {
      ...(typeof entry === "string" ? { source } : entry),
      regexp: compiled.regexp.source,
      flags: compiled.regexp.flags,
    };
  });
}

/**
 * Project a Pages `Route` down to the public `VinextPagesLinkPrefetchRoute`
 * shape used for client-side hybrid ownership decisions. Mirrors
 * `toLinkPrefetchRoute` in `app-browser-entry.ts`.
 *
 * Lives here (not in `routing/pages-router.ts`) so the routing module
 * stays free of `vitext/client` type imports.
 */
function toPagesLinkPrefetchRoute(route: Route): VinextPagesLinkPrefetchRoute {
  return {
    canPrefetchLoadingShell: false,
    isDynamic: route.isDynamic,
    patternParts: [...route.patternParts],
  };
}

async function hasGetStaticPropsExport(filePath: string): Promise<boolean> {
  return hasExportedName(await readFile(filePath, "utf8"), "getStaticProps");
}

async function hasGetServerSidePropsExport(filePath: string): Promise<boolean> {
  return hasExportedName(await readFile(filePath, "utf8"), "getServerSideProps");
}

export async function generateClientEntry(
  pagesDir: string,
  nextConfig: ResolvedNextConfig,
  fileMatcher: ReturnType<typeof createValidFileMatcher>,
  options: {
    appPrefetchRoutes?: readonly VinextLinkPrefetchRoute[];
    appRouteHandlers?: readonly VinextLinkPrefetchRoute[];
    clientRouterFilterIntercepts?: readonly string[];
    instrumentationClientPath?: string | null;
    middlewareMatcher?: StaticMiddlewareMatcher | undefined;
    reactPreamble?: boolean;
  } = {},
): Promise<string> {
  const pageRoutes = await pagesRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher);

  const appFilePath = findRouteFileWithExts(pagesDir, "_app", fileMatcher);
  const errorFilePath = findRouteFileWithExts(pagesDir, "_error", fileMatcher);
  const hasApp = appFilePath !== null;
  const appPrefetchRoutes = options.appPrefetchRoutes ?? [];
  const appRouteHandlers = options.appRouteHandlers ?? [];
  const clientRouterFilterIntercepts = options.clientRouterFilterIntercepts ?? [];
  // Static prefixes of the routes that dynamic interception routes intercept,
  // for the client router filter (see client-router-filter.ts). Only apps
  // with interception routes emit them.
  const clientRouterFilterInterceptsScript =
    clientRouterFilterIntercepts.length > 0
      ? `window.__VINEXT_CLIENT_ROUTER_FILTER_INTERCEPTS__ = ${JSON.stringify(clientRouterFilterIntercepts)};\n`
      : "";
  const pagesPrefetchRoutes: VinextPagesLinkPrefetchRoute[] =
    pageRoutes.map(toPagesLinkPrefetchRoute);
  const pagesSsgPatterns = (
    await Promise.all(
      pageRoutes.map(async (route) =>
        (await hasGetStaticPropsExport(route.filePath))
          ? pagesPatternToNextFormat(route.pattern)
          : null,
      ),
    )
  ).filter((pattern): pattern is string => pattern !== null);
  const pagesSspPatterns = (
    await Promise.all(
      pageRoutes.map(async (route) =>
        (await hasGetServerSidePropsExport(route.filePath))
          ? pagesPatternToNextFormat(route.pattern)
          : null,
      ),
    )
  ).filter((pattern): pattern is string => pattern !== null);
  const instrumentationClientPath = options.instrumentationClientPath ?? null;
  const clientRedirects = toClientRedirects(nextConfig.redirects);
  const clientRewrites = toClientRewrites(nextConfig.rewrites);
  // Static redirect sources of the client router filter, published only with
  // `experimental.clientRouterFilterRedirects` (see client-router-filter.ts).
  // `experimental.clientRouterFilter: false` turns the filter off, so a
  // prefetch never marks a path as an App route (see client-router-filter.ts).
  const clientRouterFilterRedirectsScript =
    (nextConfig.clientRouterFilter
      ? ""
      : "window.__VINEXT_CLIENT_ROUTER_FILTER_DISABLED__ = true;\n") +
    (nextConfig.clientRouterFilterRedirects.length > 0
      ? `window.__VINEXT_CLIENT_ROUTER_FILTER_REDIRECTS__ = ${JSON.stringify(nextConfig.clientRouterFilterRedirects)};\n`
      : "");
  const clientMiddlewareMatchers = compileClientMiddlewareMatchers(options.middlewareMatcher);
  const reactInstanceBootstrapPath = resolveClientRuntimeModule("react-instance-bootstrap");
  const canonicalLocationPath = resolveClientRuntimeModule("canonical-location");

  // Build a map of route pattern -> dynamic import.
  // Keys must use Next.js bracket format (e.g. "/user/[id]") to match
  // __NEXT_DATA__.page which is set via patternToNextFormat() during SSR.
  const loaderEntries = pageRoutes.map((r: Route) => {
    const absPath = r.filePath;
    const nextFormatPattern = pagesPatternToNextFormat(r.pattern);
    // JSON.stringify safely escapes quotes, backslashes, and special chars in
    // both the route pattern and the absolute file path.
    // lgtm[js/bad-code-sanitization]
    return `  ${JSON.stringify(nextFormatPattern)}: () => import(${JSON.stringify(absPath)})`;
  });
  loaderEntries.push(
    errorFilePath !== null
      ? `  "/_error": () => import(${JSON.stringify(errorFilePath)})`
      : '  "/_error": () => import("next/error")',
  );

  const appFileBase = appFilePath ?? undefined;

  // Refs #1474: Side-effect-import the user's `instrumentation-client.{ts,js}`
  // (when present at project root or in `src/`) before the Pages application
  // runtime so its top-level statements run before `hydrateRoot()` is called.
  // The framework-owned React instance bootstrap is intentionally earlier so
  // Module Federation remotes observe the host React from instrumentation too.
  // This mirrors Next.js's `page-bootstrap.ts`, which side-effect-imports
  // `require-instrumentation-client` ahead of `initialize`/`hydrate`
  // (.nextjs-ref/packages/next/src/client/page-bootstrap.ts L1).
  //
  // The `vinext/instrumentation-client` import below pulls in the hook
  // surface (`onRouterTransitionStart`) for navigation events. It also
  // re-imports the user file via the `private-next-instrumentation-client`
  // alias, but tree-shakers can be conservative about the side effects of
  // an indirectly-loaded module. Importing the user's file directly here
  // makes the contract explicit: bare side-effect imports are always
  // preserved by Vite/Rolldown's import-analysis pipeline.
  const userInstrumentationImport = instrumentationClientPath
    ? `import ${JSON.stringify(toSlash(instrumentationClientPath))};\n`
    : "";
  const reactPreambleImport =
    options.reactPreamble === false ? "" : 'import "@vitejs/plugin-react/preamble";\n';

  // Pages Router React Strict Mode flag. Next.js resolves the `null`/unset
  // default to OFF for the Pages Router (`reactStrictMode === null ? false` in
  // .nextjs-ref/packages/next/src/build/define-env.ts), so the wrap is enabled
  // only when the option is explicitly `true`. The actual <React.StrictMode>
  // wrap lives in `wrapWithRouterContext` (next/router), which runs for both
  // the initial hydration here and every client-side navigation — mirroring
  // Next.js's `process.env.__NEXT_STRICT_MODE` branch in `client/index.tsx`.
  const reactStrictModeEnabled = nextConfig.reactStrictMode === true;

  return `import ${JSON.stringify(reactInstanceBootstrapPath)};
import ${JSON.stringify(canonicalLocationPath)};
${userInstrumentationImport}${reactPreambleImport}
import "vinext/instrumentation-client";
import React from "react";
import { hydrateRoot } from "react-dom/client";
import Router from "next/router";
import { PagesRouteAnnouncer } from "vinext/route-announcer";

// next/router exports only Next.js's names; the entry's hooks ride on its
// default (PAGES_CLIENT_ENTRY_HOOKS in shims/router.ts).
const {
  wrapWithRouterContext,
  _initializePagesRouterReadyFromNextData,
  _registerPagesRouteAnnouncer,
} = Router[Symbol.for("vinext.pagesClientEntryHooks")];

// Mounted from the client entry only, as Next.js's client/index.tsx does.
_registerPagesRouteAnnouncer(PagesRouteAnnouncer);

const pageLoaders = {
${loaderEntries.join(",\n")}
};
${
  hasApp
    ? `
const appLoader = () => import(${JSON.stringify(appFileBase!)});
`
    : `
const appLoader = undefined;
`
}
// Expose the code-split loader manifest on window so client-side
// _next/data navigations in shims/router.ts can resolve the correct page
// chunk for any route. Without this, navigateClient() would have to extract
// the chunk URL from an HTML response — the whole point of switching to the
// JSON data endpoint is to avoid that round trip.
//
// Keys are route patterns in Next.js bracket format (matching __NEXT_DATA__.page
// and the keys of pageLoaders above). The patterns list is the same as
// Object.keys(pageLoaders), exposed separately so navigateClient() can iterate
// it without re-keying the map. Ordering is the insertion order of pageRoutes,
// which pagesRouter() has already sorted by specificity (static → dynamic →
// catch-all → optional catch-all) via sortRoutes — so matchPagesPattern()
// can iterate in order and trust the first match.
window.__VINEXT_PAGE_LOADERS__ = pageLoaders;
window.__VINEXT_PAGE_PATTERNS__ = Object.keys(pageLoaders);
// reactStrictMode flag — read by wrapWithRouterContext (next/router) so the
// <React.StrictMode> wrap is applied on initial hydration and every navigation.
window.__VINEXT_REACT_STRICT_MODE__ = ${JSON.stringify(reactStrictModeEnabled)};
window.__VINEXT_PAGES_SSG_PATTERNS__ = ${JSON.stringify(pagesSsgPatterns)};
window.__VINEXT_PAGES_SSP_PATTERNS__ = ${JSON.stringify(pagesSspPatterns)};
window.__VINEXT_MIDDLEWARE_MATCHER__ = ${JSON.stringify(clientMiddlewareMatchers)};
window.__VINEXT_APP_LOADER__ = appLoader;
// Expose the App Router prefetch manifest so Pages Router \`<Link>\`s and
// \`Router.prefetch\` can detect when a prefetch target is actually an App
// Router route, and mark it on \`Router.components[urlPathname]\` with
// \`{ __appRouter: true }\`. Mirrors Next.js's \`_bfl\`-driven marker write at
// .nextjs-ref/packages/next/src/shared/lib/router/router.ts:2525, which the
// Next.js deploy test
//   test/e2e/app-dir/app/index.test.ts → "should successfully detect app
//   route during prefetch"
// asserts via \`window.next.router.components[<path>]\`. Issue #1526.
//
// In a hybrid Pages + App Router build, this entry runs when the user lands
// on a Pages Router page. The App Router browser entry sets the same global
// when the user lands on an App Router page (see app-browser-entry.ts) — the
// two writes do not race because only one entry executes per page load.
window.__VINEXT_LINK_PREFETCH_ROUTES__ = ${JSON.stringify(appPrefetchRoutes)};
// App route handlers with hashed static segments, for the same ownership
// decisions (see hashed-route-patterns.ts).
window.__VINEXT_APP_ROUTE_HANDLERS__ = ${JSON.stringify(appRouteHandlers)};
${clientRouterFilterInterceptsScript}// Pages route manifest, exposed so the App Router runtime can decide when
// a soft-navigated URL is actually owned by Pages (and must hard-navigate
// instead of issuing an RSC request). Set here AND in app-browser-entry.ts
// so whichever entry runs first emits the Pages manifest.
window.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = ${JSON.stringify(pagesPrefetchRoutes)};
window.__VINEXT_CLIENT_REDIRECTS__ = ${JSON.stringify(clientRedirects)};
${clientRouterFilterRedirectsScript}window.__VINEXT_CLIENT_REWRITES__ = ${JSON.stringify(clientRewrites)};

const nextDataElement = document.getElementById("__NEXT_DATA__");
if (nextDataElement?.textContent) {
  window.__NEXT_DATA__ = JSON.parse(nextDataElement.textContent);
  window.__VINEXT_LOCALE__ = window.__NEXT_DATA__.locale;
  window.__VINEXT_LOCALES__ = window.__NEXT_DATA__.locales;
  window.__VINEXT_DEFAULT_LOCALE__ = window.__NEXT_DATA__.defaultLocale;
}

async function hydrate() {
  const nextData = window.__NEXT_DATA__;
  if (!nextData) {
    console.error("[vinext] No __NEXT_DATA__ found");
    return;
  }

  _initializePagesRouterReadyFromNextData(nextData);

  let hydrateRootOptions;
  if (import.meta.env.DEV) {
    const overlay = await import("vinext/dev-error-overlay");
    overlay.installDevErrorOverlay();
    overlay.installViteHmrErrorHandler(import.meta.hot);
    overlay.reportInitialDevServerErrors();
    hydrateRootOptions = {
      onCaughtError: overlay.devOnCaughtError,
      onUncaughtError: overlay.devOnUncaughtError,
    };
  }

  const props = nextData.props && typeof nextData.props === "object" ? nextData.props : {};
  const rawPageProps = props.pageProps;
  const pageProps = rawPageProps && typeof rawPageProps === "object" ? rawPageProps : {};
  const loader = pageLoaders[nextData.page];
  if (!loader) {
    console.error("[vinext] No page loader for route:", nextData.page);
    return;
  }

  // _app loads before the page, as Next.js's hydrate() awaits the /_app
  // entrypoint before the page's (client/index.tsx:836-891). The order is
  // observable: each module's CSS is inserted when it evaluates, so loading
  // the page first put the page's styles before _app's global CSS
  // (test/e2e/css-features css-modules-ordering).
  ${
    hasApp
      ? `
  let AppComponent;
  try {
    const appModule = await appLoader();
    AppComponent = appModule.default;
  } catch {}
  `
      : ""
  }
  const pageModule = await loader();
  const PageComponent = pageModule.default;
  if (!PageComponent) {
    console.error("[vinext] Page module has no default export");
    return;
  }

  let element;
  ${
    hasApp
      ? `
  if (AppComponent) {
    window.__VINEXT_APP__ = AppComponent;
    element = React.createElement(AppComponent, {
      ...props,
      Component: PageComponent,
      router: Router,
    });
  } else {
    element = React.createElement(PageComponent, pageProps);
  }
  `
      : `
  element = React.createElement(PageComponent, pageProps);
  `
  }

  // Load the next/dynamic modules the server rendered so hydration renders
  // them in place instead of their loading state, like Next.js.
  await window.__NEXT_PRELOADREADY?.(nextData.dynamicIds);

  let resolveHydrationCommit;
  const hydrationCommitted = new Promise((resolve) => {
    resolveHydrationCommit = resolve;
  });

  // Wrap with RouterContext.Provider so next/router and next/compat/router work during hydration.
  // When reactStrictMode is enabled, wrapWithRouterContext also wraps the tree
  // in <React.StrictMode> (see next/router) — applied here and on every
  // navigation render, matching Next.js.
  element = wrapWithRouterContext(element, resolveHydrationCommit);

  const container = document.getElementById("__next");
  if (!container) {
    console.error("[vinext] No #__next element found");
    return;
  }

  const root = hydrateRoot(container, element, hydrateRootOptions);
  window.__VINEXT_ROOT__ = root;
  await hydrationCommitted;
  const hydratedAt = performance.now();
  window.__VINEXT_HYDRATED_AT = hydratedAt;
  window.__NEXT_HYDRATED = true;
  window.__NEXT_HYDRATED_AT = hydratedAt;
  window.__NEXT_HYDRATED_CB?.();

  const initialMatchesMiddleware =
    nextData.__vinext?.hasMiddleware === true || nextData.__vinext?.hasRewrites === true;
  const shouldHydrateQuery =
    nextData.isFallback ||
    (nextData.gsp === true && (initialMatchesMiddleware || window.location.search !== ""));
  if (shouldHydrateQuery) {
    const currentUrl = window.location.pathname + window.location.search + window.location.hash;
    const routeUrl = nextData.isFallback ? nextData.__vinext?.routeUrl : undefined;
    await Router.replace(
      routeUrl || currentUrl,
      routeUrl ? currentUrl : undefined,
      { _h: 1, scroll: false, shallow: !nextData.isFallback && !initialMatchesMiddleware },
    );
  }
}

hydrate();
`;
}

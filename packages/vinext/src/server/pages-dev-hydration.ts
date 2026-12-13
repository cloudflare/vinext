import { createNonceAttribute, escapeHtmlAttr, safeJsonStringify } from "./html.js";
import { resolveClientRuntimeModule } from "../entries/runtime-entry-module.js";

const HYDRATION_ENTRY_MARKER = "<!--vinext:pages-dev-hydration-->";

export function wirePagesDevHydration(html: string, base: string, nonce?: string): string {
  const modulePath = resolveClientRuntimeModule("pages-dev-hmr");
  const moduleUrl = encodeURI(modulePath).replaceAll("#", "%23").replaceAll("?", "%3F");
  const hmrUrl = `${base}@fs/${moduleUrl}`;
  // Load the Pages listeners in the same module evaluation as Vite's client,
  // before socket messages can dispatch and before the hydration graph loads.
  return html
    .replace(
      `src="${escapeHtmlAttr(`${base}@vite/client`)}"`,
      () => `src="${escapeHtmlAttr(hmrUrl)}"`,
    )
    .replace(
      // Vite rewrites the inline hydration entry to a script with an HTML proxy URL.
      /<!--vinext:pages-dev-hydration-->\s*<script\b([^>]*?)\bsrc="([^"]+)"([^>]*)><\/script>/,
      (_match, before: string, source: string, after: string) => {
        const nonceAttr = /\bnonce=/.test(before + after) ? "" : createNonceAttribute(nonce);
        return `<script${before}data-vinext-hydration-entry="${source}"${after}${nonceAttr}>
import { startPagesDevHydration } from ${safeJsonStringify(hmrUrl)};
const entry = document.querySelector("script[data-vinext-hydration-entry]");
void startPagesDevHydration(() => import(entry.dataset.vinextHydrationEntry));
</script>`;
      },
    );
}

export type PagesDevHydrationOptions = {
  appModuleSource: string | null;
  forceRouterReady?: boolean;
  normalizePageProps?: boolean;
  pageModuleSource: string;
  /** Lazily importable page routes, matching the production client manifest. */
  pageLoaders?: readonly {
    pattern: string;
    moduleSource: string;
    dataKind?: "static" | "server" | "none";
  }[];
  reactStrictMode: boolean;
  replaceFallbackRoute?: boolean;
  scriptNonce?: string;
  setPagePatternsFromNextData?: boolean;
};

export function createPagesDevHydrationScript(options: PagesDevHydrationOptions): string {
  const nonceAttr = createNonceAttribute(options.scriptNonce);
  const reactInstanceBootstrapPath = resolveClientRuntimeModule("react-instance-bootstrap");
  const canonicalLocationPath = resolveClientRuntimeModule("canonical-location");
  const initializeRouter = options.forceRouterReady
    ? "_initializePagesRouterReadyFromNextData(nextData, true);"
    : "_initializePagesRouterReadyFromNextData(nextData);";
  const pagePatterns = options.setPagePatternsFromNextData
    ? options.pageLoaders
      ? "window.__VINEXT_PAGE_PATTERNS__ = Object.keys(window.__VINEXT_PAGE_LOADERS__);"
      : "window.__VINEXT_PAGE_PATTERNS__ = [nextData.page];"
    : "";
  const pageLoaders = `{ ${[
    ...(options.pageLoaders?.map(({ pattern, moduleSource }) => {
      const importer =
        moduleSource === "next/error"
          ? 'import("next/error")'
          : `loadDevPage(import.meta.env.BASE_URL + ${safeJsonStringify(moduleSource.slice(1))})`;
      return `${safeJsonStringify(pattern)}: () => ${importer}`;
    }) ?? []),
    `[nextData.page]: () => import(${safeJsonStringify(options.pageModuleSource)})`,
  ].join(", ")} }`;
  const ssgPatterns = options.pageLoaders
    ?.filter((route) => route.dataKind === "static")
    .map((route) => route.pattern);
  const sspPatterns = options.pageLoaders
    ?.filter((route) => route.dataKind === "server")
    .map((route) => route.pattern);
  const pageProps =
    options.normalizePageProps === false
      ? "const pageProps = rawPageProps ?? {};"
      : 'const pageProps = rawPageProps && typeof rawPageProps === "object" ? rawPageProps : {};';
  const hydrationQueryUpdate = options.replaceFallbackRoute
    ? `
  const initialMatchesMiddleware =
    nextData.__vinext?.hasMiddleware === true || nextData.__vinext?.hasRewrites === true;
  const shouldHydrateQuery =
    nextData.isFallback ||
    (nextData.gsp === true && (initialMatchesMiddleware || window.location.search !== ""));
  if (shouldHydrateQuery) {
    const currentUrl = window.location.pathname + window.location.search + window.location.hash;
    const routeUrl = nextData.isFallback ? nextData.__vinext?.routeUrl : undefined;
    await Router.replace(routeUrl || currentUrl, routeUrl ? currentUrl : undefined, { _h: 1, scroll: false, shallow: !nextData.isFallback && !initialMatchesMiddleware });
  }`
    : "";
  const createElement = options.appModuleSource
    ? `
  const appModule = await import(${safeJsonStringify(options.appModuleSource)});
  const AppComponent = appModule.default;
  window.__VINEXT_APP__ = AppComponent;
  const appRouter = ${options.forceRouterReady ? "{ ...Router, isReady: true }" : "Router"};
  element = React.createElement(AppComponent, {
    ...props,
    Component: PageComponent,
    router: appRouter,
  });
  `
    : `
  element = React.createElement(PageComponent, pageProps);
  `;

  return `
${HYDRATION_ENTRY_MARKER}
<script type="module"${nonceAttr}>
import ${safeJsonStringify(reactInstanceBootstrapPath)};
import ${safeJsonStringify(canonicalLocationPath)};
import "vinext/instrumentation-client";
import React from "react";
import { hydrateRoot } from "react-dom/client";
import Router, { wrapWithRouterContext, _initializePagesRouterReadyFromNextData, _registerPagesRouteAnnouncer, _waitForPagesRouterReady } from "next/router";
import { PagesRouteAnnouncer } from "vinext/route-announcer";

_registerPagesRouteAnnouncer(PagesRouteAnnouncer);

const nextDataElement = document.getElementById("__NEXT_DATA__");
if (nextDataElement?.textContent) {
  window.__NEXT_DATA__ = JSON.parse(nextDataElement.textContent);
  window.__VINEXT_LOCALE__ = window.__NEXT_DATA__.locale;
  window.__VINEXT_LOCALES__ = window.__NEXT_DATA__.locales;
  window.__VINEXT_DEFAULT_LOCALE__ = window.__NEXT_DATA__.defaultLocale;
}
const nextData = window.__NEXT_DATA__;
window.__VINEXT_MIDDLEWARE_MATCHER__ = nextData.__vinext?.clientMiddlewareMatcher;
${initializeRouter}
const props = nextData.props && typeof nextData.props === "object" ? nextData.props : {};
const rawPageProps = props.pageProps;
${pageProps}
// Other pages must not become static dependencies of this page's HMR proxy.
// Vite adds ?import to variable imports, so source URLs are bare and base-qualified here.
const loadDevPage = (source) => import(/* @vite-ignore */ source);
window.__VINEXT_PAGE_LOADERS__ = ${pageLoaders};
${pagePatterns}
${ssgPatterns ? `window.__VINEXT_PAGES_SSG_PATTERNS__ = ${safeJsonStringify(ssgPatterns)};` : ""}
${sspPatterns ? `window.__VINEXT_PAGES_SSP_PATTERNS__ = ${safeJsonStringify(sspPatterns)};` : ""}
window.__VINEXT_APP_LOADER__ = ${options.appModuleSource ? `() => import(${safeJsonStringify(options.appModuleSource)})` : "undefined"};
window.__VINEXT_REACT_STRICT_MODE__ = ${JSON.stringify(options.reactStrictMode)};

export default async function hydrate() {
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

  const pageModule = await import(${safeJsonStringify(options.pageModuleSource)});
  const PageComponent = pageModule.default;
  let element;
  ${createElement}
  let resolveHydrationCommit;
  let rejectHydrationCommit;
  const hydrationCommitted = new Promise((resolve, reject) => {
    resolveHydrationCommit = resolve;
    rejectHydrationCommit = reject;
  });
  element = wrapWithRouterContext(element, resolveHydrationCommit, rejectHydrationCommit);
  const root = hydrateRoot(document.getElementById("__next"), element, hydrateRootOptions);
  window.__VINEXT_ROOT__ = root;
  await hydrationCommitted;
  const hydratedAt = performance.now();
  window.__VINEXT_HYDRATED_AT = hydratedAt;
  window.__NEXT_HYDRATED = true;
  window.__NEXT_HYDRATED_AT = hydratedAt;
  window.__NEXT_HYDRATED_CB?.();${hydrationQueryUpdate}

  await _waitForPagesRouterReady();
  return Router;
}
</script>`;
}

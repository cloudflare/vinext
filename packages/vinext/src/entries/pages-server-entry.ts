/**
 * Pages Router server entry generator.
 *
 * Generates the virtual SSR server entry module (`virtual:vinext-server-entry`).
 * This is the entry point for `vite build --ssr`. It handles SSR, API routes,
 * middleware, ISR, and i18n for the Pages Router.
 *
 * Extracted from index.ts.
 */
import { readFile } from "node:fs/promises";
import { resolveEntryPath } from "./runtime-entry-module.js";
import { VIRTUAL_USE_CACHE_MEMORY_SIZE } from "./use-cache-memory-size-module.js";
import { pagesRouter, apiRouter, type Route } from "../routing/pages-router.js";
import { createValidFileMatcher } from "../routing/file-matcher.js";
import { type ResolvedNextConfig } from "../config/next-config.js";
import { isProxyFile } from "../server/middleware.js";
import { findRouteFileWithExts } from "./pages-entry-helpers.js";
import { BUILD_ID_REFERENCE, PRERENDER_SECRET_REFERENCE } from "../build/build-values-module.js";
import { hasExportedName } from "../build/report.js";
import {
  DEV_PAGES_FONT_OWNERS_ID,
  PAGES_FONT_OWNER_MANIFEST_ID,
} from "../plugins/font-owner-manifest.js";
import { DEV_PAGES_GLOBAL_CSS_ERROR_ID } from "../plugins/pages-dev-global-css-error-module.js";

const _requestContextShimPath = resolveEntryPath("../shims/request-context.js", import.meta.url);
const _middlewareRuntimePath = resolveEntryPath("../server/middleware-runtime.js", import.meta.url);
const _routeTriePath = resolveEntryPath("../routing/route-trie.js", import.meta.url);
const _pagesI18nPath = resolveEntryPath("../server/pages-i18n.js", import.meta.url);
const _pagesDataRoutePath = resolveEntryPath("../server/pages-data-route.js", import.meta.url);
const _pagesDefault404Path = resolveEntryPath("../server/pages-default-404.js", import.meta.url);
const _pagesApiRoutePath = resolveEntryPath("../server/pages-api-route.js", import.meta.url);
const _requestErrorLogPath = resolveEntryPath("../server/request-error-log.js", import.meta.url);
const _serverGlobalsPath = resolveEntryPath("../server/server-globals.js", import.meta.url);
const _queryUtilsPath = resolveEntryPath("../utils/query.js", import.meta.url);
const _pagesPageHandlerPath = resolveEntryPath("../server/pages-page-handler.js", import.meta.url);
const _pagesRouteDataKindPath = resolveEntryPath(
  "../server/pages-route-data-kind.js",
  import.meta.url,
);
const _isrCachePath = resolveEntryPath("../server/isr-cache.js", import.meta.url);
const _revalidationRequestPath = resolveEntryPath(
  "../server/revalidation-request.js",
  import.meta.url,
);
const _instrumentationRuntimePath = resolveEntryPath(
  "../server/instrumentation-runtime.js",
  import.meta.url,
);
const _isolateSharedPromisePath = resolveEntryPath(
  "../server/isolate-shared-promise.js",
  import.meta.url,
);

type PagesRouteData = { dataKind: "static" | "server" | "none"; runsInitialProps: boolean };

const GET_INITIAL_PROPS_NAME = /\bgetInitialProps\b/;

/**
 * Whether a module's source names getInitialProps. Next.js serves a page
 * without data functions as one static file only when neither it nor a
 * custom _app defines getInitialProps, which it checks on the loaded modules:
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/build/utils.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/build/index.ts
 * The source is all the request stage has. A getInitialProps an imported
 * wrapper attaches is only seen once the page renders.
 */
async function namesGetInitialProps(filePath: string | null): Promise<boolean> {
  if (filePath === null) return false;
  return GET_INITIAL_PROPS_NAME.test(await readFile(filePath, "utf8"));
}

async function getPagesRouteData(
  filePath: string,
  appRunsInitialProps: boolean,
): Promise<PagesRouteData> {
  const source = await readFile(filePath, "utf8");
  if (hasExportedName(source, "getStaticProps")) {
    return { dataKind: "static", runsInitialProps: false };
  }
  if (hasExportedName(source, "getServerSideProps")) {
    return { dataKind: "server", runsInitialProps: false };
  }
  return {
    dataKind: "none",
    runsInitialProps: appRunsInitialProps || GET_INITIAL_PROPS_NAME.test(source),
  };
}

type GeneratePagesServerEntryOptions = {
  /**
   * Read each page's font owners from the dev module graph rather than the
   * build's Pages font manifest.
   */
  devFontOwners?: boolean;
  /**
   * Check each rendered page's client graph for the css-global error through
   * the dev server (plugins/pages-dev-global-css-error-module.ts).
   */
  devGlobalCssErrors?: boolean;
  includeMiddlewareRuntime?: boolean;
  nodeOpenTelemetryLoader?: boolean;
};

/**
 * Dev: the generated function that resolves to the css-global error of the
 * client graph of `_app` and the page at `filePath` (null: the built-in error
 * page), or null. The dev server computes it
 * (plugins/pages-dev-global-css-error-module.ts).
 */
function devGlobalCssImportErrorLookupCode(): string {
  return `function _getDevGlobalCssImportError(filePath) {
  return import(/* @vite-ignore */ ${JSON.stringify(`/@id/__x00__${DEV_PAGES_GLOBAL_CSS_ERROR_ID}?file=`)} + encodeURIComponent(filePath ?? "")).then((m) => m.default);
}`;
}

/**
 * Generate the request-only Pages Worker entry used by a multi-stage output.
 * It intentionally contains no page/API module imports or render runtime.
 */
export async function generatePagesRequestEntry(
  pagesDir: string,
  nextConfig: ResolvedNextConfig,
  fileMatcher: ReturnType<typeof createValidFileMatcher>,
  middlewarePath: string | null,
  instrumentationPath: string | null,
  publicFiles: string[] = [],
  options: Pick<GeneratePagesServerEntryOptions, "devGlobalCssErrors"> = {},
): Promise<string> {
  const pageRoutes = await pagesRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher);
  const apiRoutes = await apiRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher);
  // Dev: the css-global checks of the responses this stage sends without
  // rendering, which the response stage's render would otherwise make.
  const devGlobalCssErrorsCode = options.devGlobalCssErrors
    ? `${devGlobalCssImportErrorLookupCode()}
const _devPageFiles = new Map(${JSON.stringify(pageRoutes.map((route: Route) => [route.pattern, route.filePath]))});
// The page that answers a 404: 404, else _error (null: the built-in one).
const _devNotFoundPageFile = ${JSON.stringify(
        pageRoutes.find((route: Route) => route.pattern === "/404")?.filePath ??
          findRouteFileWithExts(pagesDir, "_error", fileMatcher),
      )};
export function getDevPageGlobalCssImportError(routePattern) {
  return _devPageFiles.has(routePattern)
    ? _getDevGlobalCssImportError(_devPageFiles.get(routePattern))
    : Promise.resolve(null);
}
export function getDevNotFoundPageGlobalCssImportError() {
  return _getDevGlobalCssImportError(_devNotFoundPageFile);
}`
    : `export const getDevPageGlobalCssImportError = null;
export const getDevNotFoundPageGlobalCssImportError = null;`;
  const documentPath = findRouteFileWithExts(pagesDir, "_document", fileMatcher);
  // A custom Document can attach getInitialProps dynamically or through an
  // imported base class. Keep the request-independent stage conservative
  // instead of growing a second JavaScript analyzer for this cache optimization.
  const hasRequestAwareDocument = documentPath !== null;
  const appRunsInitialProps = await namesGetInitialProps(
    findRouteFileWithExts(pagesDir, "_app", fileMatcher),
  );
  const pageRouteEntries = await Promise.all(
    pageRoutes.map(async (route: Route) => {
      const { dataKind, runsInitialProps } = await getPagesRouteData(
        route.filePath,
        appRunsInitialProps,
      );
      return `  { pattern: ${JSON.stringify(route.pattern)}, patternParts: ${JSON.stringify(route.patternParts)}, isDynamic: ${route.isDynamic}, params: ${JSON.stringify(route.params)}, dataKind: ${JSON.stringify(dataKind)}, runsInitialProps: ${runsInitialProps} }`;
    }),
  );
  const apiRouteEntries = apiRoutes.map(
    (route: Route) =>
      `  { pattern: ${JSON.stringify(route.pattern)}, patternParts: ${JSON.stringify(route.patternParts)}, isDynamic: ${route.isDynamic}, params: ${JSON.stringify(route.params)} }`,
  );
  const i18nConfigJson = nextConfig?.i18n
    ? JSON.stringify({
        locales: nextConfig.i18n.locales,
        defaultLocale: nextConfig.i18n.defaultLocale,
        localeDetection: nextConfig.i18n.localeDetection,
        domains: nextConfig.i18n.domains,
      })
    : "null";
  const vinextConfigJson = JSON.stringify({
    basePath: nextConfig?.basePath ?? "",
    assetPrefix: nextConfig?.assetPrefix ?? "",
    trailingSlash: nextConfig?.trailingSlash ?? false,
    skipTrailingSlashRedirect: nextConfig?.skipTrailingSlashRedirect ?? false,
    skipProxyUrlNormalize: nextConfig?.skipProxyUrlNormalize ?? false,
    output: nextConfig?.output ?? "",
    redirects: nextConfig?.redirects ?? [],
    rewrites: nextConfig?.rewrites ?? { beforeFiles: [], afterFiles: [], fallback: [] },
    headers: nextConfig?.headers ?? [],
    expireTime: nextConfig?.expireTime,
    allowedRevalidateHeaderKeys: nextConfig?.allowedRevalidateHeaderKeys ?? [],
    cacheMaxMemorySize: nextConfig?.cacheMaxMemorySize,
    htmlLimitedBots: nextConfig?.htmlLimitedBots,
    i18n: nextConfig?.i18n ?? null,
    disableOptimizedLoading: nextConfig?.disableOptimizedLoading === true,
    crossOrigin: nextConfig?.crossOrigin,
    clientTraceMetadata: nextConfig?.clientTraceMetadata,
    images: {
      deviceSizes: nextConfig?.images?.deviceSizes,
      imageSizes: nextConfig?.images?.imageSizes,
      qualities: nextConfig?.images?.qualities,
      localPatterns: nextConfig?.images?.localPatterns,
      dangerouslyAllowSVG: nextConfig?.images?.dangerouslyAllowSVG,
      dangerouslyAllowLocalIP: nextConfig?.images?.dangerouslyAllowLocalIP,
      contentDispositionType: nextConfig?.images?.contentDispositionType,
      contentSecurityPolicy: nextConfig?.images?.contentSecurityPolicy,
      minimumCacheTTL: nextConfig?.images?.minimumCacheTTL,
      maximumResponseBody: nextConfig?.images?.maximumResponseBody,
      maximumRedirects: nextConfig?.images?.maximumRedirects,
    },
  });
  const instrumentationImportCode = instrumentationPath
    ? `import * as _instrumentation from ${JSON.stringify(instrumentationPath)};
import { ensureInstrumentationRegistered as __ensureInstrumentationRegistered } from ${JSON.stringify(_instrumentationRuntimePath)};
import { shareIsolatePromise as __shareIsolatePromise } from ${JSON.stringify(_isolateSharedPromisePath)};`
    : "";
  const instrumentationInitCode = instrumentationPath
    ? `let __applicationInitialization;
async function __initializeApplication() {
  await __ensureInstrumentationRegistered(_instrumentation, ${JSON.stringify(instrumentationPath)});
  ${middlewarePath ? `middlewareModule = await import(${JSON.stringify(middlewarePath)});` : ""}
}
export function __ensureInstrumentation(ctx) {
  return __applicationInitialization ??= __shareIsolatePromise(__initializeApplication(), ctx);
}`
    : "export function __ensureInstrumentation() {}";
  const middlewareImportCode = middlewarePath
    ? instrumentationPath
      ? "let middlewareModule;"
      : `import * as middlewareModule from ${JSON.stringify(middlewarePath)};`
    : "";
  const middlewareExportCode = middlewarePath
    ? `export async function runMiddleware(request, ctx, options) {
  ${instrumentationPath ? "await __ensureInstrumentation(ctx);" : ""}
  return __runGeneratedMiddleware({
    basePath: vinextConfig.basePath,
    ctx,
    filePath: ${JSON.stringify(middlewarePath)},
    i18nConfig,
    isDataRequest: options?.isDataRequest === true,
    isStaleDataRequest: options?.isStaleDataRequest === true,
    isProxy: ${JSON.stringify(isProxyFile(middlewarePath))},
    module: middlewareModule,
    request,
    restoreLocaleRootTrailingSlash: options?.restoreLocaleRootTrailingSlash === true,
    skipTrailingSlashRedirect: vinextConfig.skipTrailingSlashRedirect,
    trailingSlash: vinextConfig.trailingSlash,
  });
}`
    : `export async function runMiddleware(request, ctx) {
  ${instrumentationPath ? "await __ensureInstrumentation(ctx);" : ""}
  return { continue: true };
}`;

  return `
import ${JSON.stringify(_serverGlobalsPath)};
// Sizes plain "use cache" memory before middleware or instrumentation evaluates.
import ${JSON.stringify(VIRTUAL_USE_CACHE_MEMORY_SIZE)};
import { runGeneratedMiddleware as __runGeneratedMiddleware } from ${JSON.stringify(_middlewareRuntimePath)};
import { buildRouteTrie as _buildRouteTrie, buildRouteTrieExcluding as _buildRouteTrieExcluding, trieMatch as _trieMatch } from ${JSON.stringify(_routeTriePath)};
import { resolvePagesI18nRequest } from ${JSON.stringify(_pagesI18nPath)};
import { normalizePagesDataRequest as __normalizePagesDataRequest, shouldAddTrailingSlashToPagesDataPath as __shouldAddTrailingSlashToPagesDataPath } from ${JSON.stringify(_pagesDataRoutePath)};
import { isOnDemandRevalidateRequest as __isOnDemandRevalidateRequest } from ${JSON.stringify(_revalidationRequestPath)};
import __pagesClientAssets from "virtual:vinext-pages-client-assets";
${instrumentationImportCode}

${instrumentationInitCode}
${middlewareImportCode}

export const authorizeOnDemandRevalidate = __isOnDemandRevalidateRequest;
export const buildId = ${BUILD_ID_REFERENCE} ?? null;
export const prerenderSecret = ${PRERENDER_SECRET_REFERENCE} ?? null;
// The development server's request stage sends its page responses with the
// development Cache-Control.
export const isDev = process.env.NODE_ENV !== "production";
const i18nConfig = ${i18nConfigJson};
export const hasMiddleware = ${JSON.stringify(Boolean(middlewarePath))};
export const hasRequestAwareDocument = ${JSON.stringify(hasRequestAwareDocument)};
export const vinextConfig = ${vinextConfigJson};
export const publicFiles = new Set(${JSON.stringify(publicFiles)});
export const clientBuildFiles = new Set(__pagesClientAssets.clientBuildFiles ?? []);
${devGlobalCssErrorsCode}

// The Worker request stage strips basePath before calling this, so the data
// path must not lose it again: with basePath "/docs", "/docs/docs/_next/data/..."
// is the page path "/docs/_next/data/...", not a data request.
export function normalizeDataRequest(request) {
  return __normalizePagesDataRequest(
    request,
    buildId,
    "",
    __shouldAddTrailingSlashToPagesDataPath(
      hasMiddleware,
      vinextConfig.trailingSlash,
      vinextConfig.skipProxyUrlNormalize,
    ),
  );
}

const pageRoutes = [
${pageRouteEntries.join(",\n")}
];
const pageRouteTrie = _buildRouteTrie(pageRoutes);
const apiRoutes = [
${apiRouteEntries.join(",\n")}
];
const apiRouteTrie = _buildRouteTrie(apiRoutes);

function matchRoute(url, trie) {
  const pathname = url.split("?")[0];
  const normalizedUrl = pathname === "/" ? "/" : pathname.replace(/\\/$/, "");
  return _trieMatch(trie, normalizedUrl.split("/").filter(Boolean));
}

function resolveI18nRouteUrl(url, request) {
  return i18nConfig && request
    ? resolvePagesI18nRequest(
        url,
        i18nConfig,
        request.headers,
        new URL(request.url).hostname,
        vinextConfig.basePath,
        vinextConfig.trailingSlash,
      ).url
    : url;
}

// \`excludedPatterns\` lists \`fallback: false\` pages that already rejected the
// path; resumed routing matches without them.
export function matchPageRoute(url, request, excludedPatterns) {
  return matchRoute(
    resolveI18nRouteUrl(url, request),
    excludedPatterns?.size ? _buildRouteTrieExcluding(pageRoutes, excludedPatterns) : pageRouteTrie,
  );
}

export function matchApiRoute(url, request) {
  return matchRoute(resolveI18nRouteUrl(url, request), apiRouteTrie);
}

${middlewareExportCode}
`;
}

/**
 * Generate the virtual SSR server entry module.
 * This is the entry point for `vite build --ssr`.
 */
export function generatePagesResponseEntry(
  pagesDir: string,
  nextConfig: ResolvedNextConfig,
  fileMatcher: ReturnType<typeof createValidFileMatcher>,
  middlewarePath: string | null,
  instrumentationPath: string | null,
  dev = false,
): Promise<string> {
  return generateServerEntry(
    pagesDir,
    nextConfig,
    fileMatcher,
    middlewarePath,
    instrumentationPath,
    [],
    {
      devFontOwners: dev,
      devGlobalCssErrors: dev,
      includeMiddlewareRuntime: false,
    },
  );
}

export async function generateServerEntry(
  pagesDir: string,
  nextConfig: ResolvedNextConfig,
  fileMatcher: ReturnType<typeof createValidFileMatcher>,
  middlewarePath: string | null,
  instrumentationPath: string | null,
  publicFiles: string[] = [],
  options: GeneratePagesServerEntryOptions = {},
): Promise<string> {
  const includeMiddlewareRuntime = options.includeMiddlewareRuntime !== false;
  const devFontOwners = options.devFontOwners === true;
  const devGlobalCssErrors = options.devGlobalCssErrors === true;
  const pageRoutes = await pagesRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher);
  const apiRoutes = await apiRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher);

  // Generate import statements using absolute paths since virtual
  // modules don't have a real file location for relative resolution.
  const pageImports = pageRoutes.map((r: Route, i: number) =>
    instrumentationPath
      ? `let page_${i};`
      : `import * as page_${i} from ${JSON.stringify(r.filePath)};`,
  );
  const pageImportInitializers = pageRoutes.map(
    (r: Route, i: number) => `page_${i} = await import(${JSON.stringify(r.filePath)});`,
  );

  const apiImports = apiRoutes.map((r: Route, i: number) =>
    instrumentationPath
      ? `let api_${i};`
      : `import * as api_${i} from ${JSON.stringify(r.filePath)};`,
  );
  const apiImportInitializers = apiRoutes.map(
    (r: Route, i: number) => `api_${i} = await import(${JSON.stringify(r.filePath)});`,
  );

  // Build the route table — include filePath for SSR manifest lookup
  const appRunsInitialProps = await namesGetInitialProps(
    findRouteFileWithExts(pagesDir, "_app", fileMatcher),
  );
  const pageRouteEntries = await Promise.all(
    pageRoutes.map(async (r: Route, i: number) => {
      const { dataKind, runsInitialProps } = await getPagesRouteData(
        r.filePath,
        appRunsInitialProps,
      );
      return `  { pattern: ${JSON.stringify(r.pattern)}, patternParts: ${JSON.stringify(r.patternParts)}, isDynamic: ${r.isDynamic}, params: ${JSON.stringify(r.params)}, module: ${instrumentationPath ? "null" : `page_${i}`}, filePath: ${JSON.stringify(r.filePath)}, dataKind: ${JSON.stringify(dataKind)}, runsInitialProps: ${runsInitialProps} }`;
    }),
  );

  const apiRouteEntries = apiRoutes.map(
    (r: Route, i: number) =>
      `  { pattern: ${JSON.stringify(r.pattern)}, patternParts: ${JSON.stringify(r.patternParts)}, isDynamic: ${r.isDynamic}, params: ${JSON.stringify(r.params)}, module: ${instrumentationPath ? "null" : `api_${i}`} }`,
  );

  // Check for _app, _document, and _error.
  const appFilePath = findRouteFileWithExts(pagesDir, "_app", fileMatcher);
  const docFilePath = findRouteFileWithExts(pagesDir, "_document", fileMatcher);
  const errorFilePath = findRouteFileWithExts(pagesDir, "_error", fileMatcher);
  // Embed the resolved _app path (or null) so the runtime can look it up
  // in the SSR manifest and include any CSS/JS chunks `_app` brings in
  // (e.g. global stylesheets imported by `_app.tsx`) alongside the page's
  // own assets. Without this, `_app`-imported CSS is emitted by Vite but
  // never `<link>`ed from the rendered HTML — see LHF-5 cluster.
  const appAssetPathJson = appFilePath !== null ? JSON.stringify(appFilePath) : "null";
  const appImportCode =
    appFilePath !== null
      ? instrumentationPath
        ? "let AppComponent;"
        : `import { default as AppComponent } from ${JSON.stringify(appFilePath)};`
      : `const AppComponent = null;`;

  const docImportCode =
    docFilePath !== null
      ? instrumentationPath
        ? "let DocumentComponent;"
        : `import { default as DocumentComponent } from ${JSON.stringify(docFilePath)};`
      : `const DocumentComponent = null;`;

  const errorAssetPathJson = errorFilePath !== null ? JSON.stringify(errorFilePath) : "null";
  const errorImportCode =
    errorFilePath !== null
      ? instrumentationPath
        ? "let ErrorPageModule;"
        : `import * as ErrorPageModule from ${JSON.stringify(errorFilePath)};`
      : instrumentationPath
        ? "let ErrorPageModule;"
        : `import * as ErrorPageModule from "next/error";`;

  // Serialize i18n config for embedding in the server entry
  const i18nConfigJson = nextConfig?.i18n
    ? JSON.stringify({
        locales: nextConfig.i18n.locales,
        defaultLocale: nextConfig.i18n.defaultLocale,
        localeDetection: nextConfig.i18n.localeDetection,
        domains: nextConfig.i18n.domains,
      })
    : "null";

  // Serialize the full resolved config for the production server.
  // This embeds redirects, rewrites, headers, basePath, trailingSlash
  // so prod-server.ts can apply them without loading next.config.js at runtime.
  const vinextConfigJson = JSON.stringify({
    basePath: nextConfig?.basePath ?? "",
    assetPrefix: nextConfig?.assetPrefix ?? "",
    trailingSlash: nextConfig?.trailingSlash ?? false,
    skipTrailingSlashRedirect: nextConfig?.skipTrailingSlashRedirect ?? false,
    skipProxyUrlNormalize: nextConfig?.skipProxyUrlNormalize ?? false,
    output: nextConfig?.output ?? "",
    redirects: nextConfig?.redirects ?? [],
    rewrites: nextConfig?.rewrites ?? { beforeFiles: [], afterFiles: [], fallback: [] },
    headers: nextConfig?.headers ?? [],
    expireTime: nextConfig?.expireTime,
    allowedRevalidateHeaderKeys: nextConfig?.allowedRevalidateHeaderKeys ?? [],
    cacheMaxMemorySize: nextConfig?.cacheMaxMemorySize,
    htmlLimitedBots: nextConfig?.htmlLimitedBots,
    i18n: nextConfig?.i18n ?? null,
    // Mirrors Next.js `experimental.disableOptimizedLoading` — when false
    // (the default), page scripts are emitted with `defer` in <head>. See
    // `.nextjs-ref/packages/next/src/pages/_document.tsx` getScripts().
    disableOptimizedLoading: nextConfig?.disableOptimizedLoading === true,
    crossOrigin: nextConfig?.crossOrigin,
    clientTraceMetadata: nextConfig?.clientTraceMetadata,
    images: {
      deviceSizes: nextConfig?.images?.deviceSizes,
      imageSizes: nextConfig?.images?.imageSizes,
      qualities: nextConfig?.images?.qualities,
      localPatterns: nextConfig?.images?.localPatterns,
      dangerouslyAllowSVG: nextConfig?.images?.dangerouslyAllowSVG,
      dangerouslyAllowLocalIP: nextConfig?.images?.dangerouslyAllowLocalIP,
      contentDispositionType: nextConfig?.images?.contentDispositionType,
      contentSecurityPolicy: nextConfig?.images?.contentSecurityPolicy,
      minimumCacheTTL: nextConfig?.images?.minimumCacheTTL,
      maximumResponseBody: nextConfig?.images?.maximumResponseBody,
      maximumRedirects: nextConfig?.images?.maximumRedirects,
    },
  });

  // Generate instrumentation code if instrumentation.ts exists.
  // For production (Cloudflare Workers), instrumentation.ts is bundled into the
  // Worker and register() is awaited by the cached request-time initializer before
  // any user module is imported. This mirrors App Router behavior (generateRscEntry)
  // without making Worker module evaluation depend on an asynchronous user graph.
  //
  // The onRequestError handler is stored on globalThis so it is visible across
  // all code within the Worker (same global scope).
  const instrumentationImportCode = instrumentationPath
    ? `import * as _instrumentation from ${JSON.stringify(instrumentationPath)};
import { ensureInstrumentationRegistered as __ensureInstrumentationRegistered } from ${JSON.stringify(_instrumentationRuntimePath)};
import { shareIsolatePromise as __shareIsolatePromise } from ${JSON.stringify(_isolateSharedPromisePath)};`
    : "";

  const specialModuleInitializers = instrumentationPath
    ? [
        appFilePath
          ? `({ default: AppComponent } = await import(${JSON.stringify(appFilePath)}));`
          : "",
        docFilePath
          ? `({ default: DocumentComponent } = await import(${JSON.stringify(docFilePath)}));`
          : "",
        `ErrorPageModule = await import(${JSON.stringify(errorFilePath ?? "next/error")});`,
      ].filter(Boolean)
    : [];
  const instrumentationInitCode = instrumentationPath
    ? `let __applicationInitialization;
async function __initializeApplication() {
  await __ensureInstrumentationRegistered(_instrumentation, ${JSON.stringify(instrumentationPath)});
  ${includeMiddlewareRuntime && middlewarePath ? `middlewareModule = await import(${JSON.stringify(middlewarePath)});` : ""}
  ${pageImportInitializers.join("\n  ")}
  ${apiImportInitializers.join("\n  ")}
  ${specialModuleInitializers.join("\n  ")}
  ${pageRoutes.map((_, index) => `pageRoutes[${index}].module = page_${index};`).join("\n  ")}
  ${apiRoutes.map((_, index) => `apiRoutes[${index}].module = api_${index};`).join("\n  ")}
  _errorPageRoute.module = ErrorPageModule;
  _renderPage = __createRenderPage();
}
export function __ensureInstrumentation(ctx) {
  return __applicationInitialization ??= __shareIsolatePromise(__initializeApplication(), ctx);
}`
    : "export function __ensureInstrumentation() {}";
  const openTelemetryLoaderCode = options.nodeOpenTelemetryLoader
    ? `import { register as __registerOpenTelemetryLoader } from "node:module";
const __openTelemetryLoaderKey = Symbol.for("vinext.openTelemetryLoader");
if (process.env.VINEXT_PRERENDER !== "1" && !globalThis[__openTelemetryLoaderKey]) {
  globalThis[__openTelemetryLoaderKey] = true;
  __registerOpenTelemetryLoader("@opentelemetry/instrumentation/hook.mjs", import.meta.url);
}`
    : "";

  // Generate middleware code if middleware.ts exists
  const middlewareImportCode =
    includeMiddlewareRuntime && middlewarePath
      ? instrumentationPath
        ? "let middlewareModule;"
        : `import * as middlewareModule from ${JSON.stringify(middlewarePath)};`
      : "";
  const middlewareRuntimeImportCode = includeMiddlewareRuntime
    ? `import { runGeneratedMiddleware as __runGeneratedMiddleware } from ${JSON.stringify(_middlewareRuntimePath)};`
    : "";

  // The matcher config is read from the middleware module at request time.
  // The generated entry only wires the user module into the shared runtime
  // helper; matcher, execution, waitUntil, and result shaping live in normal
  // TypeScript modules so dev/prod paths cannot drift.
  const middlewareExportCode = includeMiddlewareRuntime
    ? middlewarePath
      ? `
export async function runMiddleware(request, ctx, options) {
  ${instrumentationPath ? "await __ensureInstrumentation(ctx);" : ""}
  return __runGeneratedMiddleware({
    basePath: vinextConfig.basePath,
    ctx,
    filePath: ${JSON.stringify(middlewarePath)},
    i18nConfig,
    isDataRequest: options?.isDataRequest === true,
    isStaleDataRequest: options?.isStaleDataRequest === true,
    isProxy: ${JSON.stringify(isProxyFile(middlewarePath))},
    module: middlewareModule,
    request,
    restoreLocaleRootTrailingSlash: options?.restoreLocaleRootTrailingSlash === true,
    skipTrailingSlashRedirect: vinextConfig.skipTrailingSlashRedirect,
    trailingSlash: vinextConfig.trailingSlash,
  });
}
`
      : `
export async function runMiddleware(request, ctx) {
  ${instrumentationPath ? "await __ensureInstrumentation(ctx);" : ""}
  return { continue: true };
}
`
    : "";

  // The server entry is a self-contained module that uses Web-standard APIs
  // (Request/Response, renderToReadableStream) so it runs on Cloudflare Workers.
  return `
import ${JSON.stringify(_serverGlobalsPath)};
// Sizes plain "use cache" memory before any user module evaluates.
import ${JSON.stringify(VIRTUAL_USE_CACHE_MEMORY_SIZE)};
import React from "react";
import { renderToReadableStream } from "react-dom/server";
import { resetSSRHead, getSSRHeadHTML, setDocumentInitialHead } from "next/head";
import { flushPreloads } from "next/dynamic";
import Router, { setSSRContext, wrapWithRouterContext, getPagesNavigationIsReadyFromSerializedState } from "next/router";
import __DefaultPagesApp from "next/app";
import { StyledJsxCollectorContext as __StyledJsxCollectorContext } from "vinext/shims/styled-jsx-registry";
import "vinext/shims/cache-request-state";
import { configureMemoryCacheHandler as __configureMemoryCacheHandler } from "vinext/shims/cache-handler";
import { registerConfiguredCacheAdapters as __registerConfiguredCacheAdapters } from "virtual:vinext-cache-adapters";
import __pagesClientAssets from "virtual:vinext-pages-client-assets";
import { setPagesClientAssets as __setPagesClientAssets } from "vinext/server/pages-client-assets";
import "vinext/cache-runtime";
import { ensureFetchPatch } from "vinext/fetch-cache";
import "vinext/router-state";
import "vinext/navigation-state";
import "vinext/head-state";
import "vinext/i18n-state";
import { setI18nContext } from "vinext/i18n-context";
import { safeJsonStringify } from "vinext/html";
import { mergeRouteParamsIntoQuery, parseQueryString as parseQuery } from ${JSON.stringify(_queryUtilsPath)};
import { getSSRFontLinks as _getSSRFontLinks, getSSRFontStyles as _getSSRFontStylesGoogle, getSSRFontPreloads as _getSSRFontPreloadsGoogle } from "next/font/google";
import { getSSRFontStyles as _getSSRFontStylesLocal, getSSRFontPreloads as _getSSRFontPreloadsLocal } from "next/font/local";
${
  devFontOwners
    ? `// The modules whose fonts a page's document carries: its own and _app's.
// The resolved virtual id's URL form: import analysis rewrites only literals.
function _getFontOwners(routePattern) {
  return import(/* @vite-ignore */ ${JSON.stringify(`/@id/__x00__${DEV_PAGES_FONT_OWNERS_ID}?page=`)} + encodeURIComponent(routePattern)).then((m) => m.default);
}`
    : `import __vinextPagesFontOwners from ${JSON.stringify(PAGES_FONT_OWNER_MANIFEST_ID)};
// The modules whose fonts a page's document carries: its own and _app's.
// null carries every font.
function _getFontOwners(routePattern) {
  return __vinextPagesFontOwners ? (__vinextPagesFontOwners.routes[routePattern] ?? []) : null;
}`
}
${devGlobalCssErrors ? devGlobalCssImportErrorLookupCode() : ""}
import { sanitizeDestination as sanitizeDestinationLocal } from ${JSON.stringify(resolveEntryPath("../config/config-matchers.js", import.meta.url))};
import { runWithExecutionContext as _runWithExecutionContext } from ${JSON.stringify(_requestContextShimPath)};
${middlewareRuntimeImportCode}
import { buildRouteTrie as _buildRouteTrie, buildRouteTrieExcluding as _buildRouteTrieExcluding, trieMatch as _trieMatch } from ${JSON.stringify(_routeTriePath)};
import { reportRequestError as _reportRequestError } from "vinext/instrumentation";
import { resolvePagesI18nRequest } from ${JSON.stringify(_pagesI18nPath)};
import { handlePagesApiRoute as __handlePagesApiRoute } from ${JSON.stringify(_pagesApiRoutePath)};
import { logRequestError as __logRequestError } from ${JSON.stringify(_requestErrorLogPath)};
import { normalizePagesDataRequest as __normalizePagesDataRequest, shouldAddTrailingSlashToPagesDataPath as __shouldAddTrailingSlashToPagesDataPath, buildNextDataNotFoundResponse as __buildNextDataNotFoundResponse } from ${JSON.stringify(_pagesDataRoutePath)};
import { buildDefaultPagesNotFoundResponse as __buildDefaultPagesNotFoundResponse } from ${JSON.stringify(_pagesDefault404Path)};
import { createPagesPageHandler as __createPagesPageHandler } from ${JSON.stringify(_pagesPageHandlerPath)};
import { getRuntimePagesDataKind as __getRuntimePagesDataKind } from ${JSON.stringify(_pagesRouteDataKindPath)};
import { isOnDemandRevalidateRequest as __isOnDemandRevalidateRequest } from ${JSON.stringify(_isrCachePath)};
${openTelemetryLoaderCode}
${instrumentationImportCode}

${instrumentationInitCode}
${middlewareImportCode}

// The outer Node production pipeline runs outside this generated bundle, so
// it cannot safely validate against its own development fallback secret. Give
// it a verifier closed over this entry's build-time-baked secret instead.
export const authorizeOnDemandRevalidate = __isOnDemandRevalidateRequest;

// i18n config (embedded at build time)
const i18nConfig = ${i18nConfigJson};

// Build ID (read from the build's server define). Exported so the production
// server can match _next/data requests against the embedded buildId without
// needing to load next.config.js at runtime.
export const buildId = ${BUILD_ID_REFERENCE} ?? null;
// Per-build capability used by Worker entries to authorize remote path
// discovery. It is never included in responses or exposed to user modules.
export const prerenderSecret = ${PRERENDER_SECRET_REFERENCE} ?? null;
// The development server's request stage sends its page responses with the
// development Cache-Control.
export const isDev = process.env.NODE_ENV !== "production";
// The Worker request stage strips basePath before calling this, so the data
// path must not lose it again: with basePath "/docs", "/docs/docs/_next/data/..."
// is the page path "/docs/_next/data/...", not a data request.
export function normalizeDataRequest(request) {
  return __normalizePagesDataRequest(
    request,
    buildId,
    "",
    __shouldAddTrailingSlashToPagesDataPath(
      hasMiddleware,
      vinextConfig.trailingSlash,
      vinextConfig.skipProxyUrlNormalize,
    ),
  );
}
export const hasMiddleware = ${JSON.stringify(Boolean(middlewarePath))};

// Full resolved config for production server (embedded at build time)
export const vinextConfig = ${vinextConfigJson};

// Default to the in-memory data cache; a configured cache.data/cache.cdn adapter
// overrides it on the first request via registerConfiguredCacheAdapters (called
// from renderPage/handleApiRoute below, and with env from the worker entry on
// Cloudflare). The registration self-guards, so the first call wins.
__configureMemoryCacheHandler({ cacheMaxMemorySize: vinextConfig.cacheMaxMemorySize });

// Path to the user's pages/_app file (or null). Used to look up the
// _app's CSS/JS chunks in the SSR manifest so any global styles imported
// by _app are included in every page's <link rel="stylesheet"> set.
const _appAssetPath = ${appAssetPathJson};

${pageImports.join("\n")}
${apiImports.join("\n")}

${appImportCode}
${docImportCode}
${errorImportCode}

export const pageRoutes = [
${pageRouteEntries.join(",\n")}
];
// The custom _app component (null without one), for the prerender's
// static-paths endpoint, which decides whether next build prerenders a page.
export function getPagesAppComponent() {
  return AppComponent;
}
// The _error page, which the build renders as the static 404 when there is no
// custom /404. The prerender's static-paths endpoint checks its data methods.
export function getPagesErrorPageRoute() {
  return _errorPageRoute;
}
export const publicFiles = new Set(${JSON.stringify(publicFiles)});
export const clientBuildFiles = new Set(__pagesClientAssets.clientBuildFiles ?? []);
const _pageRouteTrie = _buildRouteTrie(pageRoutes);
const _errorPageRoute = {
  pattern: "/_error",
  patternParts: ["_error"],
  isDynamic: false,
  params: [],
  module: ${instrumentationPath ? "null" : "ErrorPageModule"},
  filePath: ${errorAssetPathJson},
};

const apiRoutes = [
${apiRouteEntries.join(",\n")}
];
const _apiRouteTrie = _buildRouteTrie(apiRoutes);

function matchRoute(url, routes, excludedPatterns) {
  const pathname = url.split("?")[0];
  let normalizedUrl = pathname === "/" ? "/" : pathname.replace(/\\/$/, "");
  // Static route selection uses raw encoded identity (/%61bout must not
  // select /about). _trieMatch decodes dynamic captures exactly once.
  const urlParts = normalizedUrl.split("/").filter(Boolean);
  // \`excludedPatterns\` lists \`fallback: false\` pages that already rejected
  // the path; resumed routing matches without them.
  const trie = excludedPatterns?.size
    ? _buildRouteTrieExcluding(routes, excludedPatterns)
    : routes === pageRoutes
      ? _pageRouteTrie
      : _apiRouteTrie;
  return _trieMatch(trie, urlParts);
}

export function matchPageRoute(url, request, excludedPatterns) {
  const routeUrl = i18nConfig && request
    ? resolvePagesI18nRequest(
        url,
        i18nConfig,
        request.headers,
        new URL(request.url).hostname,
        vinextConfig.basePath,
        vinextConfig.trailingSlash,
      ).url
    : url;
  return matchRoute(routeUrl, pageRoutes, excludedPatterns);
}

export function getRuntimePageDataKind(url, request, excludedPatterns) {
  const match = matchPageRoute(url, request, excludedPatterns);
  if (!match) return "none";
  return __getRuntimePagesDataKind(match.route.module, AppComponent);
}

export function matchApiRoute(url, request) {
  const routeUrl = i18nConfig && request
    ? resolvePagesI18nRequest(
        url,
        i18nConfig,
        request.headers,
        new URL(request.url).hostname,
        vinextConfig.basePath,
        vinextConfig.trailingSlash,
      ).url
    : url;
  return matchRoute(routeUrl, apiRoutes);
}

// ── Pages render orchestrator — delegates to server/pages-page-handler.ts ──
//
// All next/*-derived values are passed as closures so the handler module
// stays importable in test environments (the root vite.config.ts only
// aliases vinext/shims/*, not next/*).
__setPagesClientAssets(__pagesClientAssets);
function __createRenderPage() {
  return __createPagesPageHandler({
  pageRoutes,
  isDev: process.env.NODE_ENV !== "production",
  errorPageRoute: _errorPageRoute,
  matchRoute: (url) => matchRoute(url, pageRoutes),
  i18nConfig,
  vinextConfig: {
    basePath: vinextConfig.basePath,
    assetPrefix: vinextConfig.assetPrefix,
    trailingSlash: vinextConfig.trailingSlash,
    expireTime: vinextConfig.expireTime,
    htmlLimitedBots: vinextConfig.htmlLimitedBots,
    clientTraceMetadata: vinextConfig.clientTraceMetadata,
    disableOptimizedLoading: vinextConfig.disableOptimizedLoading,
    crossOrigin: vinextConfig.crossOrigin,
  },
  buildId,
  hasMiddleware,
  appAssetPath: _appAssetPath,
  hasRewrites:
    vinextConfig.rewrites.beforeFiles.length > 0 ||
    vinextConfig.rewrites.afterFiles.length > 0 ||
    vinextConfig.rewrites.fallback.length > 0,

  // next/*-derived closures
  setSSRContext: typeof setSSRContext === "function" ? setSSRContext : null,
  getPagesNavigationIsReadyFromSerializedState:
    typeof getPagesNavigationIsReadyFromSerializedState === "function"
      ? getPagesNavigationIsReadyFromSerializedState
      : null,
  setI18nContext: typeof setI18nContext === "function" ? setI18nContext : null,
  wrapWithRouterContext: typeof wrapWithRouterContext === "function" ? wrapWithRouterContext : null,
  router: Router,
  resetSSRHead: typeof resetSSRHead === "function" ? resetSSRHead : undefined,
  getSSRHeadHTML: typeof getSSRHeadHTML === "function" ? getSSRHeadHTML : undefined,
  setDocumentInitialHead: typeof setDocumentInitialHead === "function" ? setDocumentInitialHead : undefined,
  flushPreloads: typeof flushPreloads === "function" ? flushPreloads : undefined,
  getFontOwners: _getFontOwners,
  getDevGlobalCssImportError: ${devGlobalCssErrors ? "_getDevGlobalCssImportError" : "null"},
  getFontLinks(owners) {
    try { return typeof _getSSRFontLinks === "function" ? _getSSRFontLinks(owners) : []; } catch { return []; }
  },
  getFontStyles(owners) {
    try {
      const styles = [];
      if (typeof _getSSRFontStylesGoogle === "function") styles.push(..._getSSRFontStylesGoogle(owners));
      if (typeof _getSSRFontStylesLocal === "function") styles.push(..._getSSRFontStylesLocal(owners));
      return styles;
    } catch { return []; }
  },
  getFontPreloads(owners) {
    try {
      const preloads = [];
      if (typeof _getSSRFontPreloadsGoogle === "function") preloads.push(..._getSSRFontPreloadsGoogle(owners));
      if (typeof _getSSRFontPreloadsLocal === "function") preloads.push(..._getSSRFontPreloadsLocal(owners));
      return preloads;
    } catch { return []; }
  },
  renderToReadableStream,
  safeJsonStringify,
  sanitizeDestination: sanitizeDestinationLocal,
  createPageElement(PageComponent, AppComponent, props) {
    const rawPageProps = props?.pageProps;
    const pageProps = rawPageProps && typeof rawPageProps === "object"
      ? props.pageProps
      : {};
    return AppComponent
      ? React.createElement(AppComponent, {
          ...props,
          Component: PageComponent,
          router: Router,
        })
      : React.createElement(PageComponent, pageProps);
  },
  enhancePageElement(PageComponent, AppComponent, props, opts) {
    const rawPageProps = props?.pageProps;
    const pageProps = rawPageProps && typeof rawPageProps === "object"
      ? props.pageProps
      : {};
    let FinalApp = AppComponent;
    let FinalComp = PageComponent;
    // Next.js always hands enhanceApp an App: the built-in next/app default
    // when the app has no custom pages/_app.
    if (opts && typeof opts.enhanceApp === "function") FinalApp = opts.enhanceApp(FinalApp ?? __DefaultPagesApp);
    if (opts && typeof opts.enhanceComponent === "function") FinalComp = opts.enhanceComponent(FinalComp);
    return FinalApp
      ? React.createElement(FinalApp, {
          ...props,
          Component: FinalComp,
          router: Router,
        })
      : React.createElement(FinalComp, pageProps);
  },
  AppComponent,
  DocumentComponent,
  styledJsx: __StyledJsxCollectorContext,
  });
}
${instrumentationPath ? "let _renderPage;" : "const _renderPage = __createRenderPage();"}

export async function renderPage(request, url, manifest, ctx, middlewareHeaders, options, initialResponseHeaders) {
  ${instrumentationPath ? "await __ensureInstrumentation(ctx);" : ""}
  __registerConfiguredCacheAdapters();
  if (ctx) return _runWithExecutionContext(ctx, () => _renderPage(request, url, manifest, middlewareHeaders, options, initialResponseHeaders));
  return _renderPage(request, url, manifest, middlewareHeaders, options, initialResponseHeaders);
}



export async function handleApiRoute(request, url, ctx, trustedRevalidateOrigin, edgeRuntime = "worker", initialResponseHeaders) {
  ${instrumentationPath ? "await __ensureInstrumentation(ctx);" : ""}
  __registerConfiguredCacheAdapters();
  const match = matchRoute(url, apiRoutes);
  return __handlePagesApiRoute({
    ctx,
    edgeRuntime,
    initialResponseHeaders,
    match,
    nextConfig: vinextConfig,
    request,
    trustedRevalidateOrigin,
    url,
    reportRequestError(error, routePattern) {
      __logRequestError("[vinext] API error:", error);
      return _reportRequestError(
        error,
        { path: url, method: request.method, headers: Object.fromEntries(request.headers.entries()) },
        {
          routerKind: "Pages Router",
          routePath: routePattern,
          routeType: "route",
          revalidateReason: undefined,
        },
      );
    },
  });
}

${middlewareExportCode}
`;
}

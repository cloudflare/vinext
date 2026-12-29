/// <reference types="@vitejs/plugin-rsc/types" />

import "./server-globals.js";
import type { ReactElement, ReactNode } from "react";
import type { ReactFormState } from "react-dom/client";
import {
  preinit,
  preinitModule,
  preloadModule,
  type PreinitModuleOptions,
  type PreloadModuleOptions,
} from "react-dom";
import { Fragment, createElement as createReactElement, use } from "react";
import { createFromReadableStream } from "@vitejs/plugin-rsc/ssr";
// Resolved per environment: React's Node build on Node and the edge build under
// workerd/edge-light, matching how Next.js loads `react-dom/server`.
import {
  renderToReadableStream,
  renderToStaticMarkup,
  type RenderToReadableStreamOptions,
} from "react-dom/server";
import clientReferences, { routeClientReferences } from "virtual:vite-rsc/client-references";
import assetsManifest from "virtual:vite-rsc/assets-manifest";
import type { NavigationContext } from "vinext/shims/navigation-server";
import {
  ServerInsertedHTMLContext,
  clearServerInsertedHTML,
  getBfcacheIdMapContext,
  registerServerInsertedHTMLCallback,
  renderServerInsertedHTML,
  setNavigationContext,
} from "vinext/shims/navigation-server";
import { runWithNavigationContext } from "vinext/shims/navigation-state";
import { startCandidateSearchParamsGate } from "./app-ssr-search-params-gate.js";
import {
  isRenderDynamicLatched,
  onRenderDynamicLatched,
} from "vinext/shims/internal/headers-state";
import { createClientPageSsrSearchParamsSource } from "./app-page-search-params-observation.js";
import { runWithRootParamsScope, type RootParams } from "vinext/shims/root-params";
import { isOpenRedirectShaped, repeatedSlashRedirectResponse } from "./open-redirect.js";
import { notFoundResponse } from "./http-error-responses.js";
import { isSrvxAbsoluteFormTarget } from "./srvx-request-target.js";
import { withScriptNonce } from "vinext/shims/script-nonce-context";
import { withAppRouterTree } from "vinext/shims/app-router-tree-context";
import {
  CAUGHT_NOT_FOUND_BOUNDARIES_GLOBAL,
  countPageEntryRejections,
  withCaughtNotFoundBoundaries,
  withRenderedPageEntry,
  type CaughtNotFoundBoundaries,
  type RenderedPageEntry,
} from "vinext/shims/caught-not-found-boundaries";
import {
  BeforeInteractiveContext,
  type BeforeInteractiveInlineScript,
} from "vinext/shims/before-interactive-context";
import {
  createInlineScriptTag,
  createNonceAttribute,
  escapeHtmlAttr,
  safeJsonStringify,
} from "./html.js";
import { renderBeforeInteractiveInlineScripts } from "./before-interactive-head.js";
import {
  createNavigationRuntimeRenderedSearchScript,
  createNavigationRuntimeRscCompatibilityScript,
  createNavigationRuntimeRscMetadataScript,
  createRscEmbedTransform,
  createTickBufferedTransform,
  removeStylesheetPrecedenceAnchorLink,
  rewriteInlineCssStylesheetLinks,
  STYLESHEET_PRECEDENCE_ANCHOR,
  waitAtLeastOneReactRenderTask,
  type InitialNavigationCacheMetadata,
} from "./app-ssr-stream.js";
import type { AppSsrRenderResult } from "./app-page-stream.js";
import { trackQueuedFlightRuns } from "./queued-flight-runs.js";
import { deferUntilStreamConsumed } from "./defer-until-stream-consumed.js";
import { createSsrErrorMetaRenderer } from "./app-ssr-error-meta.js";
import { createInitialDevServerErrorScript } from "./dev-initial-server-error.js";
import {
  getClientTraceMetadataHTML,
  markClientTraceMetadataBlock,
} from "./client-trace-metadata.js";
import { AppElementsWire, type AppWireElements } from "./app-elements.js";
import { createInitialBfcacheMaps } from "./app-bfcache-identity.js";
import { createAppRouteTree } from "./app-route-tree.js";
import { BfcacheIdentityMapContext, ElementStylesheetsContext } from "vinext/shims/slot";
import { AppRouterContext } from "vinext/shims/internal/app-router-context";
import {
  createClientReferencePreloader,
  resolveRouteClientReferences,
} from "./app-client-reference-preloader.js";
import {
  createStreamedClientReferences,
  resetStreamedClientReferences,
  renderStreamedStylesheets,
  renderElementStylesheets,
  runWithStreamedClientReferences,
  setPayloadElements,
  wrapClientReferenceRequire,
} from "./app-streamed-client-references.js";
import { RSC_FORM_STATE_GLOBAL } from "../client/browser-globals.js";
import { ssrServerConsumerManifest } from "./app-client-reference-manifest.js";
import { isPprFallbackShellAbortError } from "vinext/shims/ppr-fallback-shell";
import DefaultGlobalError from "vinext/shims/default-global-error";
import { appendAssetDeploymentIdQuery } from "../utils/deployment-id.js";
import { ssrAppRouterInstance } from "./app-ssr-router-instance.js";
import { createRenderStreamCancellation, isAppRenderAbortError } from "./app-render-abort-error.js";
import { getNextErrorDigest, parseNextHttpErrorDigest } from "./next-error-digest.js";
import { isBailoutToCSRError, isDynamicServerError } from "vinext/shims/navigation-errors";
import { isNavigationSignalError } from "../utils/navigation-signal.js";
import { installSyncPlatformIOTracking, isPrerenderInterruptedError } from "./sync-platform-io.js";
// @ts-expect-error — resolved by the vinext Vite plugin in SSR environments.
import pagesClientAssets from "virtual:vinext-pages-client-assets";
import {
  getSubresourceIntegrity,
  setPagesClientAssets,
  type PagesClientAssets,
} from "./pages-client-assets.js";

setPagesClientAssets(pagesClientAssets as PagesClientAssets);

// Before any Client Component module evaluates, as Next.js installs its
// platform extensions before the app loads, so a module that captures
// `Date.now` or `Math.random` captures the tracked one.
if (String(process.env.__NEXT_CACHE_COMPONENTS) === "true") {
  installSyncPlatformIOTracking();
}

/**
 * The `integrity` of a framework script this render names, from the build's
 * `experimental.sri` hashes. Next.js adds it to the scripts it names itself
 * (required-scripts.tsx), never to chunks the Flight client loads.
 */
function scriptIntegrity(url: string): string | undefined {
  return getSubresourceIntegrity(pagesClientAssets as PagesClientAssets, url);
}

function createIntegrityAttribute(url: string): string {
  const integrity = scriptIntegrity(url);
  return integrity === undefined ? "" : ` integrity="${escapeHtmlAttr(integrity)}"`;
}

/**
 * `@types/react-dom` does not yet type `maxHeadersLength` (it pairs with the
 * already-typed `onHeaders` to cap the emitted preload `Link` header). React
 * supports it at runtime, so augment the option type locally.
 */
type SsrRenderOptions = RenderToReadableStreamOptions & {
  maxHeadersLength?: number;
};

/**
 * Default cap for the preload `Link` header, matching Next.js's
 * `defaultConfig.reactMaxHeadersLength`. Used when no config value threads
 * through (e.g. error-boundary renders) so React's internal cap agrees with
 * the response-layer combine cap.
 */
const DEFAULT_REACT_MAX_HEADERS_LENGTH = 6000;

/**
 * plugin-rsc's SSR `createFromReadableStream` spreads these over its own
 * options, whose type leaves out the consumer manifest.
 */
const SSR_FLIGHT_OPTIONS: NonNullable<Parameters<typeof createFromReadableStream>[1]> & {
  serverConsumerManifest: typeof ssrServerConsumerManifest;
} = { serverConsumerManifest: ssrServerConsumerManifest };

export type FontPreload = {
  href: string;
  type: string;
};

export type FontData = {
  links?: string[];
  styles?: string[];
  preloads?: FontPreload[];
};

type StaticPrerender = typeof import("react-dom/static").prerender;

function isStaticPrerenderModule(value: unknown): value is { prerender: StaticPrerender } {
  return (
    typeof value === "object" &&
    value !== null &&
    "prerender" in value &&
    typeof value.prerender === "function"
  );
}

async function loadStaticPrerender(): Promise<StaticPrerender> {
  // Every react-dom/static build exports prerender() from React 19.3, the
  // minimum vinext supports.
  const staticRenderer: unknown = await import("react-dom/static");
  if (isStaticPrerenderModule(staticRenderer)) {
    return staticRenderer.prerender;
  }
  throw new Error("[vinext] react-dom/static did not expose prerender().");
}

type ClientPrerenderModule = typeof import("./app-ssr-client-prerender.js");
let clientPrerenderModule: Promise<ClientPrerenderModule> | undefined;

/** Only Cache Components prerenders load the client prerender. */
function loadClientPrerender(): Promise<ClientPrerenderModule> {
  return (clientPrerenderModule ??= import("./app-ssr-client-prerender.js"));
}

function createUtf8Stream(html: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(html));
      controller.close();
    },
  });
}

function buildBootstrapModuleScript(
  bootstrapModuleUrl?: string,
  nonce?: string,
  crossOrigin?: string,
): string {
  if (!bootstrapModuleUrl) return "";
  // As React's bootstrapModules emits it.
  const crossOriginAttribute =
    crossOrigin === undefined
      ? ""
      : ` crossorigin="${crossOrigin === "use-credentials" ? "use-credentials" : ""}"`;
  return (
    `<script type="module"${createNonceAttribute(nonce)} src="` +
    escapeHtmlAttr(bootstrapModuleUrl) +
    `"${createIntegrityAttribute(bootstrapModuleUrl)}${crossOriginAttribute} id="_R_" async="" fetchPriority="low"></script>`
  );
}

/**
 * With SRI on, the error document's `<link rel="modulepreload">` for each
 * bootstrap chunk the browser entry imports. Integrity on the entry's script
 * doesn't cover its imports: a modulepreload with integrity does, as the
 * entry's imports reuse it. Next.js's error document preinits its required
 * scripts with their integrity
 * (packages/next/src/server/app-render/app-render.tsx, `errorPreinitScripts`).
 * Without SRI there's no hash, so the document stays as it was.
 */
function buildErrorShellIntegrityPreloads(nonce?: string, crossOrigin?: string): string {
  if (!pagesClientAssets.subresourceIntegrity) return "";
  const crossOriginAttribute =
    crossOrigin === undefined
      ? ""
      : ` crossorigin="${crossOrigin === "use-credentials" ? "use-credentials" : ""}"`;
  let links = "";
  for (const moduleUrl of [
    ...(pagesClientAssets.appBootstrapPreinitModules ?? []),
    ...(pagesClientAssets.appBootstrapPreloadModules ?? []),
    ...(pagesClientAssets.appRouteManifestModule ? [pagesClientAssets.appRouteManifestModule] : []),
  ]) {
    const integrityAttribute = createIntegrityAttribute(moduleUrl);
    if (!integrityAttribute) continue;
    links +=
      `<link rel="modulepreload"${createNonceAttribute(nonce)} href="` +
      escapeHtmlAttr(moduleUrl) +
      `"${integrityAttribute}${crossOriginAttribute} fetchPriority="low"/>`;
  }
  return links;
}

function renderSsrErrorDocumentShell(
  bootstrapModuleUrl?: string,
  nonce?: string,
  crossOrigin?: string,
): ReadableStream<Uint8Array> {
  const html = renderToStaticMarkup(
    createReactElement(DefaultGlobalError, {
      error: null,
    }),
  )
    // Like Next.js's NonIndex, which the error document's 500 status turns on.
    .replace("<head>", '<head><meta name="robots" content="noindex"/>')
    .replace("<style>", '<style data-vinext-error-shell-style="">');
  const bootstrapModuleScript = buildBootstrapModuleScript(bootstrapModuleUrl, nonce, crossOrigin);
  if (!bootstrapModuleScript) {
    return createUtf8Stream(`<!DOCTYPE html>${html}`);
  }
  // Ahead of the entry's script, so its imports reuse these fetches.
  const bootstrapScript =
    buildErrorShellIntegrityPreloads(nonce, crossOrigin) + bootstrapModuleScript;

  const documentClose = "</body></html>";
  if (!html.endsWith(documentClose)) {
    return createUtf8Stream(`<!DOCTYPE html>${html}${bootstrapScript}`);
  }

  return createUtf8Stream(
    `<!DOCTYPE html>${html.slice(0, -documentClose.length)}${bootstrapScript}${documentClose}`,
  );
}

// Client references load through a wrapped loader, which must see every load
// from the first. It hints their scripts with the render's nonce, and streams
// the references whose modules evaluate asynchronously. The build fills
// `async` in as chunks render; should it ever not (a plugin rewrote the
// placeholder first), nothing streams. Development hints no scripts.
if (process.env.NODE_ENV === "production") {
  const async = routeClientReferences?.async;
  wrapClientReferenceRequire(
    new Set(
      Array.isArray(async) ? async.map((index) => routeClientReferences!.references[index]!) : [],
    ),
    (id) => (clientReferences as Record<string, (() => Promise<unknown>) | undefined>)[id],
    // A client prerender links the assets of the references it hasn't loaded.
    String(process.env.__NEXT_CACHE_COMPONENTS) === "true"
      ? assetsManifest.clientReferenceDeps
      : undefined,
  );
}

const clientReferencePreloader = createClientReferencePreloader({
  getReferences() {
    return clientReferences;
  },
  getClientRequire() {
    return globalThis.__vite_rsc_client_require__;
  },
  onPreloadError(id, error) {
    if (process.env.NODE_ENV !== "production") {
      console.warn("[vinext] failed to preload client ref:", id, error);
    }
  },
});
const BfcacheIdMapContext = getBfcacheIdMapContext();

function ssrErrorDigest(input: string): string {
  let hash = 5381;
  for (let i = input.length - 1; i >= 0; i--) {
    hash = (hash * 33) ^ input.charCodeAt(i);
  }
  return (hash >>> 0).toString();
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return Object.prototype.toString.call(error);
}

function renderInsertedHtml(insertedElements: readonly unknown[]): string {
  let insertedHTML = "";

  for (const element of insertedElements) {
    try {
      insertedHTML += renderToStaticMarkup(
        createReactElement(Fragment, null, element as ReactNode),
      );
    } catch {
      // Ignore individual callback failures so the rest of the page can render.
    }
  }

  return insertedHTML;
}

function renderFontHtml(
  fontData?: FontData,
  nonce?: string,
  options: { includeStyles?: boolean } = {},
): string {
  if (!fontData) return "";

  let fontHTML = "";
  const nonceAttr = createNonceAttribute(nonce);
  const includeStyles = options.includeStyles ?? true;

  for (const url of fontData.links ?? []) {
    fontHTML += `<link rel="stylesheet"${nonceAttr} href="${escapeHtmlAttr(appendAssetDeploymentIdQuery(url))}" />\n`;
  }

  for (const preload of fontData.preloads ?? []) {
    // Font files are content-hashed immutable assets. Keep the preload URL
    // byte-identical to the @font-face source so the browser consumes it;
    // deployment IDs are only needed to cache-bust mutable static assets.
    fontHTML += `<link rel="preload"${nonceAttr} href="${escapeHtmlAttr(preload.href)}" as="font" type="${escapeHtmlAttr(preload.type)}" crossorigin />\n`;
  }

  if (includeStyles && fontData.styles && fontData.styles.length > 0) {
    fontHTML += `<style data-vinext-fonts${nonceAttr}>${fontData.styles.join("\n")}</style>\n`;
  }

  return fontHTML;
}

function hasInlineCssManifest(manifest: Record<string, string> | undefined): boolean {
  return manifest !== undefined && Object.keys(manifest).length > 0;
}

/**
 * Extract the bootstrap module URL from the `import("...")` string that
 * `import.meta.viteRsc.loadBootstrapScriptContent("index")` returns.
 *
 * The plugin-rsc helper returns the bootstrap as an inline call so we can
 * inject it via `bootstrapScriptContent`. We instead pass the URL to
 * React's `bootstrapModules` option so a real
 * `<script type="module" src="…">` tag ends up in the streamed HTML —
 * this exposes the URL to anything that reads `script.attribs.src` (e.g.
 * the Next.js asset-prefix fixture test). The same URL also feeds the
 * `<link rel="modulepreload">` we emit ahead of the bootstrap.
 *
 * Returns `undefined` when the helper produced no URL (older plugin-rsc
 * versions, or a custom client entry that disables bootstrap content).
 */
function extractBootstrapModuleUrl(bootstrapScriptContent?: string): string | undefined {
  if (!bootstrapScriptContent) return undefined;
  // Accept either quote style — plugin-rsc currently emits double quotes
  // (`import("…")`) but a future version could switch to single quotes,
  // and there's no public contract documenting which is used.
  const match = bootstrapScriptContent.match(/import\(["']([^"']+)["']\)/);
  return match?.[1] ?? undefined;
}

function buildModulePreloadHtml(bootstrapModuleUrl?: string, nonce?: string): string {
  if (!bootstrapModuleUrl) return "";
  return `<link rel="modulepreload"${createNonceAttribute(nonce)} href="${escapeHtmlAttr(bootstrapModuleUrl)}"${createIntegrityAttribute(bootstrapModuleUrl)} crossorigin="${pagesClientAssets.crossOrigin ?? ""}" fetchPriority="low" />\n`;
}

function buildHeadInjectionHtml(
  navContext: NavigationContext,
  bootstrapPreloadUrl: string | undefined,
  formState: ReactFormState | null,
  insertedHTML: string,
  fontHTML: string,
  dynamicStaleTimeSeconds?: number,
  searchParamsFromBrowser?: boolean,
  scriptNonce?: string,
): string {
  const navPayload = {
    pathname: navContext.pathname,
    searchParams: [...navContext.searchParams.entries()],
  };
  const rscMetadataScript = createInlineScriptTag(
    createNavigationRuntimeRscMetadataScript(
      navContext.params,
      navPayload,
      dynamicStaleTimeSeconds,
      searchParamsFromBrowser,
    ),
    scriptNonce,
  );
  // Rendered with the page, so a cached page keeps the ID of the deployment
  // that rendered its embedded payload.
  const compatibilityScript = createNavigationRuntimeRscCompatibilityScript();
  const rscCompatibilityScript =
    compatibilityScript === "" ? "" : createInlineScriptTag(compatibilityScript, scriptNonce);
  const formStateScript =
    formState === null
      ? ""
      : createInlineScriptTag(
          "self[" + safeJsonStringify(RSC_FORM_STATE_GLOBAL) + "]=" + safeJsonStringify(formState),
          scriptNonce,
        );

  return (
    rscMetadataScript +
    rscCompatibilityScript +
    formStateScript +
    buildModulePreloadHtml(bootstrapPreloadUrl, scriptNonce) +
    insertedHTML +
    fontHTML
  );
}

function requireNavigationContext(navContext: NavigationContext | null): NavigationContext {
  if (!navContext) {
    // Guaranteed by the RSC handler (app-rsc-handler.ts) before every main
    // render and by the ISR/revalidation path (app-page-dispatch.ts). Fallback
    // boundary renderers synthesize one (app-page-boundary-render.ts) when
    // request scope is gone.
    throw new Error("App SSR requires navigation context for BFCache state keys");
  }
  return navContext;
}

export async function handleSsr(
  rscStream: ReadableStream<Uint8Array>,
  navContext: NavigationContext | null,
  fontData?: FontData,
  options?: {
    scriptNonce?: string;
    /** Pre-split side stream for embed+capture fusion. When provided,
     *  rscStream is fed directly to createFromReadableStream (no internal tee).
     *  The embed transform accumulates raw bytes. */
    sideStream?: ReadableStream<Uint8Array>;
    /** Out-parameter: filled with accumulated raw RSC bytes when sideStream is consumed. */
    capturedRscDataRef?: { value: Promise<ArrayBuffer> | null };
    pprFallbackShellSignal?: AbortSignal;
    /** Aborts a streaming render whose document is given up. */
    signal?: AbortSignal;
    /**
     * Pattern of the route this render shows, whose client references load
     * before it starts, or null for a render without a route (a route-miss
     * 404). Omitted, every client reference loads first.
     */
    preloadRoutePattern?: string | null;
    /**
     * A boundary's document, which replaces the route's page and the layouts
     * below the boundary, so it doesn't link the stylesheets of the route's
     * rendered files (`RouteClientReferenceSet.linked`), as Next.js doesn't.
     */
    isBoundaryRender?: boolean;
    formState?: ReactFormState | null;
    basePath?: string;
    /**
     * Allow-list of OpenTelemetry propagation keys (from
     * `experimental.clientTraceMetadata`) to render as `<meta>` tags in the
     * SSR head. Undefined or empty disables emission entirely.
     */
    clientTraceMetadata?: readonly string[];
    /** Private marker used to identify only this render's injected trace tags. */
    clientTraceMetadataMarker?: string;
    /**
     * Maximum total length (in characters) of the preload `Link` header React
     * emits during SSR. `0` disables emission. From `reactMaxHeadersLength` in
     * `next.config`. Undefined falls back to React's own default.
     */
    reactMaxHeadersLength?: number;
    rootParams?: RootParams;
    /** Dev-only: original server error to surface in the browser overlay. */
    initialDevServerError?: unknown;
    /** Report an SSR/Fizz render failure through instrumentation. */
    onSsrError?: (error: unknown) => unknown;
    /** Mirror inline Flight chunks into Next.js's `self.__next_f` transport, or start
     *  mirroring once a function returns true. */
    mirrorNextFlight?: boolean | (() => boolean);
    /** When true, wait for the full React tree (including Suspense boundaries)
     *  to resolve before returning the HTML stream. Used for static prerender
     *  and ISR cache writes to avoid caching fallback content. */
    waitForAllReady?: boolean;
    /** Render is producing a static/prerendered HTML artifact. */
    isStaticGeneration?: boolean;
    /** `dynamic = "force-static"` suppresses the useSearchParams bailout. */
    isForceStatic?: boolean;
    /**
     * Production render that may be stored under a query-free key. SSR
     * `useSearchParams()` waits on a per-request gate, and the navigation
     * payload leaves the query for the browser to read.
     */
    isCacheCandidate?: boolean;
    fallbackToErrorDocumentOnShellError?: boolean;
    /**
     * Whether a caught document that can't render answers with its error
     * shell. Defaults to fallbackToErrorDocumentOnShellError; a regeneration,
     * which takes no error document for its own shell's failure, stores this
     * one as a request render does.
     */
    fallbackToErrorDocumentOnCaughtShellError?: boolean;
    /**
     * Whether the RSC render threw the given shell error. As in Next.js, in
     * dev the error document carries only an error that the HTML render alone
     * threw, for the overlay: the browser reports the others itself.
     */
    isServerComponentError?: (error: unknown) => boolean;
    /**
     * Whether the RSC render threw the given error as a `dynamic = "error"`
     * route's request API access, which fails static generation.
     */
    isStaticGenerationError?: (error: unknown) => boolean;
    /**
     * The boundaries that catch the error that rejected the shell, a parallel
     * slot's not-found or the route's own, or null when none catches it. The
     * document then renders again from the same payload with them caught.
     * `countPageRejections` counts the copies with the given error's digest
     * that only the route's page entry rendered, from the page's component or
     * any component in its subtree.
     */
    resolveCaughtNotFoundBoundaries?: (
      error: unknown,
      countPageRejections: (rendered: unknown) => number,
    ) => readonly string[] | null;
    dynamicStaleTimeSeconds?: number;
    getInitialNavigationCacheMetadata?: () => InitialNavigationCacheMetadata;
  },
): Promise<AppSsrRenderResult> {
  return runWithNavigationContext(async () => {
    const assetCrossOrigin = pagesClientAssets.crossOrigin ?? "";
    // Static generation already bails out at once, and force-static reads an
    // empty query, so neither needs the gate.
    const searchParamsGate =
      options?.isCacheCandidate === true &&
      options.isStaticGeneration !== true &&
      options.isForceStatic !== true
        ? startCandidateSearchParamsGate()
        : null;
    // The gate stops listening once it settles, but a client page behind a
    // later boundary can still turn the render dynamic.
    let rendersDynamic = false;
    const stopWatchingDynamic = searchParamsGate
      ? onRenderDynamicLatched(() => {
          rendersDynamic = true;
        })
      : null;
    const requiredNavigationContext = requireNavigationContext(navContext);
    const ssrNavigationContext = {
      ...requiredNavigationContext,
      isStaticGeneration: options?.isStaticGeneration,
      isForceStatic: options?.isForceStatic,
      searchParamsGate: searchParamsGate?.gate,
      // A client page reading this marks the render dynamic, like a server
      // page's searchParams.
      getClientPageSearchParams: createClientPageSsrSearchParamsSource(
        requiredNavigationContext.searchParams,
        {
          isForceStatic: options?.isForceStatic,
          isPprFallbackShell: options?.pprFallbackShellSignal !== undefined,
        },
      ),
    };

    const pprFallbackShellSignal = options?.pprFallbackShellSignal;
    // A Cache Components render that produces a static document no client
    // waits on (its build prerender, a regeneration, a deployment warm-up or a
    // PPR fallback shell) is a client prerender, which a Client Component's
    // synchronous platform I/O read aborts, as in Next.js (see
    // `app-ssr-client-prerender.ts`).
    const clientPrerender =
      String(process.env.__NEXT_CACHE_COMPONENTS) === "true" &&
      (options?.isStaticGeneration === true ||
        pprFallbackShellSignal !== undefined ||
        (options?.isCacheCandidate === true && options.waitForAllReady === true))
        ? await loadClientPrerender()
        : null;

    // A render waits for its route's client references, so a cold render
    // shows the same document as a warm one, except for those whose modules
    // evaluate asynchronously, which it streams like Next.js. A PPR fallback
    // shell aborts on the next tick, so it loads every reference first.
    const resolvedReferences = options?.pprFallbackShellSignal
      ? undefined
      : resolveRouteClientReferences(routeClientReferences, options?.preloadRoutePattern);
    const routeReferences =
      resolvedReferences && options?.isBoundaryRender
        ? { ...resolvedReferences, linked: [] }
        : resolvedReferences;
    const streamedReferences = createStreamedClientReferences(
      routeReferences,
      options?.scriptNonce,
      assetCrossOrigin,
    );
    // A client prerender preloads none of them: as in Next.js, which never
    // evaluates a client module the render doesn't use, a reference loads
    // once the Flight client asks for it, and the prerender waits for the
    // loads its payload starts before it aborts (see
    // `wrapClientReferenceRequire`). So a module the render never names
    // doesn't run, nor start imports the prerender would wait for (see
    // `shims/internal/track-dynamic-import.ts`). That holds without a route
    // plan too (`rsc: false`). Only a PPR fallback shell, which aborts on the
    // next tick, still loads every reference first.
    if (!clientPrerender || pprFallbackShellSignal !== undefined) {
      await clientReferencePreloader.preload(
        routeReferences?.references,
        streamedReferences?.streamed,
      );
    }

    setNavigationContext(ssrNavigationContext);

    clearServerInsertedHTML();

    const cleanup = (): void => {
      stopWatchingDynamic?.();
      setNavigationContext(null);
      clearServerInsertedHTML();
    };

    const rootParams = options?.rootParams ?? {};
    return runWithRootParamsScope(rootParams, async () => {
      try {
        // Fused tee path (#981): caller pre-split the stream. No internal tee needed.
        // sideStream carries both the embed transform and raw byte accumulation.
        // rscStream is used directly for createFromReadableStream (SSR).
        let ssrStream: ReadableStream<Uint8Array>;
        let rscEmbed;

        if (options?.sideStream) {
          ssrStream = rscStream;
          rscEmbed = createRscEmbedTransform(options.sideStream, {
            mirrorNextFlight: options?.mirrorNextFlight,
            scriptNonce: options?.scriptNonce,
            getInitialNavigationCacheMetadata: options?.getInitialNavigationCacheMetadata,
          });
          if (options.capturedRscDataRef) {
            options.capturedRscDataRef.value = rscEmbed.getRawBuffer();
          }
        } else {
          const [s1, s2] = rscStream.tee();
          ssrStream = s1;
          rscEmbed = createRscEmbedTransform(s2, {
            mirrorNextFlight: options?.mirrorNextFlight,
            scriptNonce: options?.scriptNonce,
            getInitialNavigationCacheMetadata: options?.getInitialNavigationCacheMetadata,
          });
        }

        if (searchParamsGate) {
          ssrStream = searchParamsGate.settleWhenConsumed(ssrStream);
        }

        let flightRoot: PromiseLike<AppWireElements> | null = null;
        // The inline CSS manifest is set before any request (see below).
        const renderStylesheetsForElement = (elementId: string): ReactNode =>
          renderElementStylesheets(streamedReferences, elementId, globalThis.__VINEXT_INLINE_CSS__);

        function VinextFlightRoot(): ReactNode {
          // Before the payload's client references link any stylesheet, so the
          // layouts' link ahead of them (see STYLESHEET_PRECEDENCE_ANCHOR).
          preinit(STYLESHEET_PRECEDENCE_ANCHOR.href, {
            as: "style",
            precedence: STYLESHEET_PRECEDENCE_ANCHOR.precedence,
          });
          // Browsers fetch module scripts at high priority, ahead of the
          // document's own content. Next.js loads these chunks with classic
          // async scripts, which they fetch at low priority, and React
          // already preloads the bootstrap module at low priority.
          for (const moduleUrl of pagesClientAssets.appBootstrapPreinitModules ?? []) {
            // React forwards fetchPriority; its types leave it out.
            preinitModule(moduleUrl, {
              as: "script",
              crossOrigin: assetCrossOrigin,
              fetchPriority: "low",
              integrity: scriptIntegrity(moduleUrl),
              nonce: options?.scriptNonce,
            } as PreinitModuleOptions);
          }
          // Evaluating these starts hydration, which needs the whole shell, so
          // only React's bootstrap script at the end of the shell may run them.
          for (const moduleUrl of pagesClientAssets.appBootstrapPreloadModules ?? []) {
            // React forwards fetchPriority; its types leave it out.
            preloadModule(moduleUrl, {
              as: "script",
              crossOrigin: assetCrossOrigin,
              fetchPriority: "low",
              integrity: scriptIntegrity(moduleUrl),
              nonce: options?.scriptNonce,
            } as PreloadModuleOptions);
          }
          // The browser entry imports the RouteManifest chunk as it boots.
          // Browsers fetch a dynamic import() at high priority, ahead of the
          // document's own content; the import reuses this low-priority
          // preload instead.
          if (pagesClientAssets.appRouteManifestModule) {
            // React forwards fetchPriority; its types leave it out.
            preloadModule(pagesClientAssets.appRouteManifestModule, {
              as: "script",
              crossOrigin: assetCrossOrigin,
              fetchPriority: "low",
              integrity: scriptIntegrity(pagesClientAssets.appRouteManifestModule),
              nonce: options?.scriptNonce,
            } as PreloadModuleOptions);
          }
          if (!flightRoot) {
            // The root renders once the Flight client has decoded every chunk
            // queued with the one that completed it, so the tree it renders
            // doesn't stop at a chunk of the same flush (#4770).
            const flight = trackQueuedFlightRuns(ssrStream);
            // Settles the completion of the render attempt this decode is for.
            if (flightComplete) void flight.untilEnded().then(settleFlightComplete);
            flightRoot = flight.afterCurrentRun(
              createFromReadableStream<AppWireElements>(flight.stream, SSR_FLIGHT_OPTIONS),
            );
          }
          const wireElements = use(flightRoot);
          const elements = AppElementsWire.decode(wireElements);
          setPayloadElements(streamedReferences, Object.keys(elements));
          const metadata = AppElementsWire.readMetadata(elements);
          const bfcacheMaps = createInitialBfcacheMaps({
            elements,
            metadata,
          });
          const routeTree = createAppRouteTree({
            elements,
            historyCommit: null,
            routeAnnouncer: null,
            routeId: metadata.routeId,
          });
          const identityMapTree = createReactElement(
            BfcacheIdentityMapContext.Provider,
            { value: bfcacheMaps.identities },
            createReactElement(
              ElementStylesheetsContext.Provider,
              { value: renderStylesheetsForElement },
              routeTree,
            ),
          );
          // During SSR we only provide the id *map*, seeded entirely with the
          // INITIAL_BFCACHE_ID sentinel. BfcacheSlotBoundary may still publish a
          // BfcacheSegmentIdContext value here, but every map entry is the "0"
          // sentinel, so formatPublicBfcacheId resolves useRouter().bfcacheId to
          // the public hydration sentinel ("_b_0_") regardless until the client
          // context takes over. Per-segment minted ids are browser-only.
          return BfcacheIdMapContext
            ? createReactElement(
                BfcacheIdMapContext.Provider,
                { value: bfcacheMaps.bfcacheIds },
                identityMapTree,
              )
            : identityMapTree;
        }

        const flightRootElement = createReactElement(VinextFlightRoot);
        const root = AppRouterContext
          ? createReactElement(
              AppRouterContext.Provider,
              { value: ssrAppRouterInstance },
              flightRootElement,
            )
          : flightRootElement;
        const ssrTree = ServerInsertedHTMLContext
          ? createReactElement(
              ServerInsertedHTMLContext.Provider,
              { value: registerServerInsertedHTMLCallback },
              root,
            )
          : root;

        // Capture inline `<Script strategy="beforeInteractive">` content so the
        // SSR stream transform can emit it immediately after `<head ...>`
        // opens — ahead of every React-emitted resource hint. The Script shim
        // pushes here when it sees an inline beforeInteractive Script and
        // returns `null` from its render so React does not also serialize the
        // tag where the user wrote it (where Fizz would push it *after* the
        // hoisted stylesheets/modulepreloads). See
        // packages/vinext/src/shims/script.tsx for the capture side.
        const beforeInteractiveInlineScripts: BeforeInteractiveInlineScript[] = [];
        const registerBeforeInteractiveInlineScript = (
          script: BeforeInteractiveInlineScript,
        ): void => {
          beforeInteractiveInlineScripts.push(script);
        };
        const treeWithBeforeInteractive = createReactElement(
          BeforeInteractiveContext.Provider,
          { value: registerBeforeInteractiveInlineScript },
          ssrTree,
        );
        // The page entry the document renders, so a shell error can be traced
        // to the page's subtree.
        const renderedPageEntry: RenderedPageEntry = {};
        const ssrRoot = withScriptNonce(
          withAppRouterTree(withRenderedPageEntry(renderedPageEntry, treeWithBeforeInteractive)),
          options?.scriptNonce,
        );

        // plugin-rsc returns the bootstrap as `import("<url>")` so callers can
        // inject it via `bootstrapScriptContent`. We hand the URL to React's
        // `bootstrapModules` option instead so the streamed HTML contains a
        // real `<script type="module" src="<url>">` tag — exposing the URL
        // to anything that inspects `script.attribs.src` (e.g. the Next.js
        // asset-prefix fixture test "bundles should return 200 on served
        // assetPrefix"). Mirrors Next.js's app-render path which passes
        // `bootstrapScripts: [{ src }]` for the same reason; we use
        // `bootstrapModules` because vinext's chunks are native ES modules
        // (Vite output) so a `type="module"` tag is the correct loader.
        //
        // In dev, `<url>` is a Vite dev URL like
        // `/@id/__x00__virtual:vinext-app-browser-entry`; the browser fetches
        // it as a module from the dev server. In prod it's the hashed bundle
        // URL (e.g. `/_next/static/index-abc123.js`, optionally prefixed by
        // `assetPrefix`). Both are valid `<script type="module" src=…>` targets.
        const bootstrapScriptContent = await import.meta.viteRsc.loadBootstrapScriptContent(
          "index",
        );
        // Keep the bootstrap URL exactly as emitted by plugin-rsc. Appending a
        // deployment query here happens after Vite has generated the client
        // module graph, so the bootstrap entry gets a different module identity
        // from references to the same entry inside that graph. That splits the
        // React/RSC client singleton state and breaks hydration and server-action
        // FormData encoding. Normal built assets are versioned earlier through
        // Vite's renderBuiltUrl hook.
        const bootstrapModuleUrl = extractBootstrapModuleUrl(bootstrapScriptContent);
        const errorMetaRenderer = createSsrErrorMetaRenderer({
          basePath: options?.basePath,
        });

        const clientPrerenderRoute =
          options?.preloadRoutePattern ?? requiredNavigationContext.pathname;
        // When the Flight client has the whole payload, for a client
        // prerender's abort. The root renders after this, so it is set first.
        let settleFlightComplete = (): void => {};
        // One per render attempt: a caught shell error replays the payload
        // into a new decode, whose end the replacement prerender waits for,
        // not the discarded one's.
        const createFlightComplete = (): Promise<void> | null =>
          clientPrerender
            ? new Promise<void>((resolve) => {
                settleFlightComplete = resolve;
              })
            : null;
        let flightComplete = createFlightComplete();
        // Calls `listener` once the render uses a dynamic API, at once if it
        // already has. Such a render is never stored, and its Flight payload
        // may never end (a "use cache" fill after cookies() is a hole the
        // prerender never fills), so the client prerender ends then instead
        // of waiting for it, as `renderToReadableStream` returned at the shell.
        const watchRenderDynamic = (listener: () => void): (() => void) => {
          if (isRenderDynamicLatched()) {
            listener();
            return () => {};
          }
          return onRenderDynamicLatched(listener);
        };
        const htmlCancellation = createRenderStreamCancellation();
        // React emits a preload `Link` header (capped to `maxHeadersLength`)
        // via `onHeaders`. It fires before the shell resolves, so `linkHeader`
        // is populated by the time `renderToReadableStream` resolves below.
        // `0` disables emission entirely — skip the callback so React doesn't
        // warn about a non-positive `maxHeadersLength`. Fall back to the same
        // 6000 default the response-layer cap uses (React's own default is
        // 2000) so both caps agree when no config value threads through.
        let reactLinkHeader = "";
        const maxHeadersLength = options?.reactMaxHeadersLength ?? DEFAULT_REACT_MAX_HEADERS_LENGTH;
        const captureHeaders = maxHeadersLength > 0;

        const renderOptions: SsrRenderOptions = {
          // `bootstrapScriptContent` was previously how vinext injected the
          // dynamic-import call. `bootstrapModules` performs the same work
          // natively (and exposes the URL in the DOM), so passing both would
          // load the bootstrap module twice.
          //
          // CSP implications of using `bootstrapModules` instead of inline
          // `bootstrapScriptContent`:
          //  - Apps no longer need `script-src 'unsafe-inline'` to load the
          //    bootstrap (improvement — inline imports required `'unsafe-inline'`).
          //  - Apps that restrict script sources need `'self'` for the
          //    common case, or the CDN origin when `assetPrefix` is an
          //    absolute URL like `https://cdn.example.com`.
          //  - React still applies `nonce` to the emitted
          //    `<script type="module" src=…>` tag, so nonce-based CSP
          //    (`script-src 'nonce-…' 'strict-dynamic'`) keeps working.
          bootstrapModules: bootstrapModuleUrl
            ? [
                {
                  src: bootstrapModuleUrl,
                  crossOrigin: assetCrossOrigin,
                  integrity: scriptIntegrity(bootstrapModuleUrl),
                },
              ]
            : undefined,
          formState: options?.formState ?? null,
          nonce: options?.scriptNonce,
          onHeaders: captureHeaders
            ? (headers: Headers) => {
                const link = removeStylesheetPrecedenceAnchorLink(headers.get("Link") ?? "");
                if (link) {
                  reactLinkHeader = link;
                }
              }
            : undefined,
          maxHeadersLength: captureHeaders ? maxHeadersLength : undefined,
          signal: options?.signal,
          onError(error: unknown) {
            if (pprFallbackShellSignal && isPprFallbackShellAbortError(error)) {
              return undefined;
            }
            // A Cache Components prerender a synchronous platform I/O read
            // aborted leaves what it stopped on its fallback.
            if (clientPrerender && isPrerenderInterruptedError(error)) {
              return undefined;
            }
            if (isAppRenderAbortError(error) || htmlCancellation.isReason(error)) {
              return undefined;
            }

            errorMetaRenderer.capture(error);

            const instrumentationDigest = options?.onSsrError?.(error);
            if (typeof instrumentationDigest === "string") {
              return instrumentationDigest;
            }

            const existingDigest = getNextErrorDigest(error);
            if (existingDigest !== null) return existingDigest;

            if (process.env.NODE_ENV === "production" && error) {
              const message = getErrorMessage(error);
              const stack = error instanceof Error ? (error.stack ?? "") : "";
              return ssrErrorDigest(message + stack);
            }

            return undefined;
          },
        };

        let htmlStream: ReadableStream<Uint8Array>;
        let renderComplete = Promise.resolve();
        let shellErrorRecovered = false;
        let ssrOnlyShellError: unknown;
        let caughtShellError: unknown;
        let caughtBoundaries: CaughtNotFoundBoundaries | null = null;
        let shouldDelayInitialHtmlPull = false;
        // Fizz has no error boundaries, so a parallel slot's notFound(), or the
        // page's own signal in a route with parallel slots, rejects the shell.
        // The root to render the document again with, from the same
        // payload, with the boundaries that catch it on the client rendering
        // their fallback, or null when any copy isn't caught in the tree. No
        // server component runs again.
        const resolveCaughtNotFoundBoundaries = (error: unknown): readonly string[] | null =>
          options?.resolveCaughtNotFoundBoundaries?.(error, (rendered) =>
            countPageEntryRejections(renderedPageEntry, rendered),
          ) ?? null;
        const prepareCaughtNotFoundRoot = (error: unknown): ReactElement | null => {
          const caughtNotFoundBoundaries = resolveCaughtNotFoundBoundaries(error);
          if (!caughtNotFoundBoundaries || caughtNotFoundBoundaries.length === 0) return null;
          return prepareCaughtRoot(error, caughtNotFoundBoundaries);
        };
        // The Flight render goes on after the shell rejected, so a signal it
        // throws later, such as an async page's forbidden() after a slot's
        // notFound(), can reject the caught render. When the boundaries that
        // catch every signal thrown so far include the render's and more, it
        // renders again with them. Each render adds at least one, so this ends.
        const widenCaughtNotFoundRoot = (
          error: unknown,
          caughtRenderError: unknown,
        ): ReactElement | null => {
          const digest = getNextErrorDigest(caughtRenderError);
          const previous = caughtBoundaries?.ids;
          if (digest === null || parseNextHttpErrorDigest(digest) === null || !previous) {
            return null;
          }
          const caughtNotFoundBoundaries = resolveCaughtNotFoundBoundaries(error);
          if (
            !caughtNotFoundBoundaries ||
            caughtNotFoundBoundaries.length <= previous.size ||
            !Array.from(previous).every((id) => caughtNotFoundBoundaries.includes(id))
          ) {
            return null;
          }
          return prepareCaughtRoot(error, caughtNotFoundBoundaries);
        };
        const prepareCaughtRoot = (
          error: unknown,
          caughtNotFoundBoundaries: readonly string[],
        ): ReactElement | null => {
          // Decode the payload again inside this render, so that it hints the
          // client references' stylesheets and modules to this document, like
          // the render it replaces. A fallback shell's stays open, as its SSR
          // stream does, so the references its aborted prerender omitted stay
          // suspended. Without the payload's bytes, the shell's error goes on
          // to the fallback above the slot's layout.
          const replayedRscStream = rscEmbed.replay({
            keepOpen: pprFallbackShellSignal !== undefined,
          });
          if (!replayedRscStream) return null;
          ssrStream = replayedRscStream;
          flightRoot = null;
          flightComplete = createFlightComplete();
          beforeInteractiveInlineScripts.length = 0;
          clearServerInsertedHTML();
          // The document's head carries the shell signal's tags, and none for
          // what the discarded renders threw.
          errorMetaRenderer.restart([error]);
          // The caught boundaries replace the files below them, which the
          // route's linked stylesheets include. Next.js sends an error shell
          // without stylesheets here, so link only what this render reads.
          resetStreamedClientReferences(
            streamedReferences,
            routeReferences && { ...routeReferences, linked: [] },
          );
          const boundaries: CaughtNotFoundBoundaries = {
            ids: new Set(caughtNotFoundBoundaries),
            rendered: new Set(),
          };
          caughtBoundaries = boundaries;
          return withCaughtNotFoundBoundaries(boundaries, ssrRoot);
        };
        // A caught document that can't render answers by how it failed. A
        // notFound(), forbidden() or unauthorized() outside the caught
        // boundaries leaves the shell's own error to its fallback document,
        // which a boundary above catches, as does any failure of a render
        // that takes no error document. A client-rendering bailout or dynamic
        // usage goes on as the shell's own would, and a `dynamic = "error"`
        // request API access fails the render. Any other failure, a
        // boundary's file or a slot beside it that redirects or throws,
        // answers as Next.js does there: its error shell with the shell
        // error's status, and the payload, which the browser renders. Its
        // boundaries catch the signal, and their files redirect or throw
        // there.
        const renderCaughtErrorShell = (
          error: unknown,
          caughtRenderError: unknown,
        ): ReadableStream<Uint8Array> => {
          if (
            isBailoutToCSRError(caughtRenderError) ||
            isDynamicServerError(caughtRenderError) ||
            options?.isStaticGenerationError?.(caughtRenderError) === true
          ) {
            throw caughtRenderError;
          }
          const digest = getNextErrorDigest(caughtRenderError);
          if (
            (options?.fallbackToErrorDocumentOnCaughtShellError ??
              options?.fallbackToErrorDocumentOnShellError) !== true ||
            (digest !== null && parseNextHttpErrorDigest(digest) !== null)
          ) {
            throw error;
          }
          caughtBoundaries = null;
          caughtShellError = error;
          shellErrorRecovered = true;
          // Nor does the error shell: Next.js's carries no refresh tag for a
          // redirect the failed render threw, which the browser follows from
          // the payload.
          errorMetaRenderer.restart([error]);
          streamedReferences.unlinked = streamedReferences.unlinked.filter((id) =>
            streamedReferences.streamed.has(id),
          );
          // A failure only this render hits reaches the dev overlay, as the
          // shell's own does. A redirect the browser follows is none.
          if (
            !isNavigationSignalError(caughtRenderError) &&
            options?.isServerComponentError?.(caughtRenderError) !== true
          ) {
            ssrOnlyShellError = caughtRenderError;
          }
          return renderSsrErrorDocumentShell(
            bootstrapModuleUrl,
            options?.scriptNonce,
            assetCrossOrigin,
          );
        };
        if (pprFallbackShellSignal) {
          const prerender = await loadStaticPrerender();
          const prerenderFallbackShell = async (
            root: ReactElement,
          ): Promise<ReadableStream<Uint8Array>> => {
            const htmlAbortController = new AbortController();
            const renderFallbackShell = () =>
              prerender(root, {
                ...renderOptions,
                signal: htmlAbortController.signal,
              });
            const pendingHtml = runWithStreamedClientReferences(streamedReferences, () =>
              clientPrerender
                ? clientPrerender.runInClientPrerender(
                    htmlAbortController,
                    htmlAbortController.signal,
                    clientPrerenderRoute,
                    renderFallbackShell,
                  )
                : renderFallbackShell(),
            );
            // Known limitation: unlike Next.js, nothing waits for modules that
            // are still loading. A next/dynamic() without `loading` whose import
            // is pending here has no Suspense boundary of its own, so it
            // suspends to the nearest one; with no loading.js above it, the
            // shell is empty.
            setTimeout(() => htmlAbortController.abort(), 0);
            return (await pendingHtml).prelude;
          };
          try {
            htmlStream = await prerenderFallbackShell(ssrRoot);
          } catch (error) {
            let caughtRoot = prepareCaughtNotFoundRoot(error);
            if (!caughtRoot) throw error;
            for (;;) {
              try {
                htmlStream = await prerenderFallbackShell(caughtRoot);
                caughtShellError = error;
              } catch (caughtRenderError) {
                const widenedRoot = widenCaughtNotFoundRoot(error, caughtRenderError);
                if (widenedRoot) {
                  caughtRoot = widenedRoot;
                  continue;
                }
                htmlStream = renderCaughtErrorShell(error, caughtRenderError);
              }
              break;
            }
          }
        } else {
          type HtmlRenderStream = Awaited<ReturnType<typeof renderToReadableStream>>;
          // A client prerender finishes the whole document before it returns.
          const renderHtmlStream = async (root: ReactElement): Promise<HtmlRenderStream> => {
            if (!clientPrerender) return renderToReadableStream(root, renderOptions);
            const document = await clientPrerender.prerenderClientDocument(
              await loadStaticPrerender(),
              root,
              renderOptions,
              clientPrerenderRoute,
              flightComplete ?? Promise.resolve(),
              watchRenderDynamic,
            );
            return Object.assign(document, { allReady: Promise.resolve() });
          };
          let streamingHtmlStream: HtmlRenderStream | undefined;
          try {
            streamingHtmlStream = await runWithStreamedClientReferences(streamedReferences, () =>
              renderHtmlStream(ssrRoot),
            );
            renderComplete = streamingHtmlStream.allReady;

            if (options?.waitForAllReady === true) {
              await streamingHtmlStream.allReady;
            } else {
              shouldDelayInitialHtmlPull = true;
            }

            htmlStream = streamingHtmlStream;
          } catch (error) {
            void streamingHtmlStream?.cancel().catch(() => {});
            let caughtRoot = prepareCaughtNotFoundRoot(error);
            if (caughtRoot) {
              for (;;) {
                let caughtHtmlStream: HtmlRenderStream | undefined;
                try {
                  const root = caughtRoot;
                  caughtHtmlStream = await runWithStreamedClientReferences(streamedReferences, () =>
                    renderHtmlStream(root),
                  );
                  if (options?.waitForAllReady === true) await caughtHtmlStream.allReady;
                  renderComplete = caughtHtmlStream.allReady;
                  shouldDelayInitialHtmlPull = options?.waitForAllReady !== true;
                  caughtShellError = error;
                  htmlStream = caughtHtmlStream;
                } catch (caughtRenderError) {
                  void caughtHtmlStream?.cancel().catch(() => {});
                  const widenedRoot = widenCaughtNotFoundRoot(error, caughtRenderError);
                  if (widenedRoot) {
                    caughtRoot = widenedRoot;
                    continue;
                  }
                  htmlStream = renderCaughtErrorShell(error, caughtRenderError);
                }
                break;
              }
            } else if (
              options?.fallbackToErrorDocumentOnShellError !== true ||
              isNavigationSignalError(error) ||
              isBailoutToCSRError(error) ||
              isDynamicServerError(error)
            ) {
              throw error;
            } else {
              // Like Next.js, any other error answers with the error document,
              // carrying the payload this render already produced. The browser
              // renders that payload, and the error boundary it carries catches
              // the error, so no server component runs, or reports, again.
              // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx (getErrorRSCPayload)
              shellErrorRecovered = true;
              // The error document shows none of the route's files, so it
              // links none of their stylesheets, as Next.js's doesn't.
              streamedReferences.unlinked = streamedReferences.unlinked.filter((id) =>
                streamedReferences.streamed.has(id),
              );
              if (options?.isServerComponentError?.(error) !== true) ssrOnlyShellError = error;
              htmlStream = renderSsrErrorDocumentShell(
                bootstrapModuleUrl,
                options?.scriptNonce,
                assetCrossOrigin,
              );
            }
          }
        }

        // Populated before any SSR request runs: at prod-server startup
        // (prod-server.ts) or via build-time bundle injection (index.ts). Left
        // undefined in dev, which naturally disables inline CSS there.
        const inlineCssManifest = globalThis.__VINEXT_INLINE_CSS__;
        const fontStyles = fontData?.styles ?? [];
        const mergeFontStylesIntoInlineCss =
          fontStyles.length > 0 && hasInlineCssManifest(inlineCssManifest);
        const inlineCssFontStyles = mergeFontStylesIntoInlineCss ? fontStyles.join("\n") : "";
        const inlineCssFontStyleFallbackHTML = mergeFontStylesIntoInlineCss
          ? renderFontHtml({ styles: fontStyles }, options?.scriptNonce)
          : "";
        const fontHTML = renderFontHtml(fontData, options?.scriptNonce, {
          includeStyles: !mergeFontStylesIntoInlineCss,
        });
        // Trace meta tags only need to land in the document head once.
        // Read the active OTel context lazily so the value reflects the
        // span that was active when the SSR shell rendered. When
        // clientTraceMetadata is unset (the common case) this is empty.
        let traceMetaHTML: string | null = null;
        const getTraceMetaHTML = (): string => {
          if (traceMetaHTML === null) {
            traceMetaHTML = markClientTraceMetadataBlock(
              getClientTraceMetadataHTML(options?.clientTraceMetadata, options?.isStaticGeneration),
              options?.clientTraceMetadataMarker,
            );
          }
          return traceMetaHTML;
        };
        let didInjectHeadHTML = false;
        // The head's links for the streamed and linked references' stylesheets
        // (set below, before React writes its head).
        let streamedStylesheetsHTML = "";
        let headHidQuery = false;
        let didSendRenderedSearch = false;
        // A render that turns dynamic after the head hid its query won't be
        // stored either, so a later flush sends the query its client pages
        // read, ahead of their HTML (see `client-page-root.tsx`).
        const getRenderedSearchHTML = (): string => {
          if (!headHidQuery || !rendersDynamic || didSendRenderedSearch) return "";
          didSendRenderedSearch = true;
          const search = ssrNavigationContext.searchParams.toString();
          return createInlineScriptTag(
            createNavigationRuntimeRenderedSearchScript(search ? `?${search}` : ""),
            options?.scriptNonce,
          );
        };
        const getInsertedHTML = (): string => {
          const insertedHTML = renderInsertedHtml(renderServerInsertedHTML());
          const errorMetaHTML = errorMetaRenderer.flush();
          const initialDevServerErrorHTML = createInitialDevServerErrorScript(
            options?.initialDevServerError ?? ssrOnlyShellError,
            options?.scriptNonce,
          );
          if (didInjectHeadHTML) return insertedHTML + errorMetaHTML + getRenderedSearchHTML();

          didInjectHeadHTML = true;
          // A stored document must not carry the request's query, so the
          // browser reads it from its own URL instead. A gate that has
          // already opened means the render won't be stored, so it keeps the
          // effective query (which a rewrite may have changed).
          const hidesQuery = searchParamsGate !== null && searchParamsGate.gate.decision !== "real";
          headHidQuery = hidesQuery;
          const isSearchParamsFromBrowser =
            hidesQuery ||
            (options?.isStaticGeneration === true ? options.isForceStatic !== true : undefined);
          return buildHeadInjectionHtml(
            hidesQuery
              ? { ...ssrNavigationContext, searchParams: new URLSearchParams() }
              : ssrNavigationContext,
            // React preloads the bootstrap module of a document it renders.
            shellErrorRecovered ? bootstrapModuleUrl : undefined,
            options?.formState ?? null,
            insertedHTML +
              errorMetaHTML +
              (caughtBoundaries === null
                ? ""
                : createInlineScriptTag(
                    `self.${CAUGHT_NOT_FOUND_BOUNDARIES_GLOBAL}=${safeJsonStringify([...caughtBoundaries.rendered])}`,
                    options?.scriptNonce,
                  )) +
              getTraceMetaHTML() +
              initialDevServerErrorHTML +
              // The transform inlines Fizz's stylesheet links before it adds
              // this HTML, so inline the streamed ones here.
              rewriteInlineCssStylesheetLinks(
                streamedStylesheetsHTML,
                inlineCssManifest,
                "",
                options?.scriptNonce,
              ).html,
            fontHTML,
            options?.dynamicStaleTimeSeconds,
            isSearchParamsFromBrowser,
            options?.scriptNonce,
          );
        };

        // The transform calls this once when it splices after `<head ...>`.
        // By that point React Fizz has rendered the layout's `<head>` children
        // (which is where the Script shim registers), so the captured array is
        // populated. We deliberately return a snapshot — `flushBuffered` will
        // not re-invoke us. A beforeInteractive Script that renders after this
        // snapshot (for example inside a Suspense boundary that resolves
        // later) still registers and returns null, so it is never emitted. A render that
        // waits for `allReady` first registers every such Script before this
        // runs. Next.js renders a late Script's queue push in place, but its
        // bootstrap has usually drained the queue by then, so it doesn't run
        // there either; Next.js documents these scripts for the root layout.
        const getBeforeInteractiveHeadHTML = (): string =>
          renderBeforeInteractiveInlineScripts(beforeInteractiveInlineScripts);

        if (shouldDelayInitialHtmlPull) {
          await waitAtLeastOneReactRenderTask();
        }

        // The pipe below pulls React's stream as it starts, which writes the
        // shell's head; a stylesheet linked after that only gets a late
        // preload. So the head's streamed stylesheets are decided here, not
        // when the transform splices them a tick or more later, by when a
        // reference the Flight client read would count as linked.
        streamedStylesheetsHTML = renderStreamedStylesheets(streamedReferences);

        const finalStream = deferUntilStreamConsumed(
          htmlStream.pipeThrough(
            createTickBufferedTransform(
              rscEmbed,
              getInsertedHTML,
              getBeforeInteractiveHeadHTML,
              inlineCssManifest,
              inlineCssFontStyles,
              inlineCssFontStyleFallbackHTML,
              options?.scriptNonce,
            ),
          ),
          cleanup,
          undefined,
          htmlCancellation.record,
        );

        return {
          htmlStream: finalStream,
          // `metadataReady` resolves eagerly precisely *because* `allReady` was
          // already awaited above when `waitForAllReady` is set (the prerender
          // path). At that point the React tree is fully rendered, so all
          // render-time metadata (cache life, headers, captured RSC errors) is
          // already settled and there is nothing left for the lifecycle to wait
          // on. The promise exists to keep `renderAppPageLifecycle` agnostic to
          // *where* the blocking happens — do not move the `allReady` await onto
          // this promise expecting it to be load-bearing in production.
          metadataReady: Promise.resolve(),
          renderComplete,
          capturedRscData: options?.capturedRscDataRef?.value ?? null,
          shellErrorRecovered,
          ...(caughtShellError === undefined ? {} : { caughtShellError }),
          linkHeader: reactLinkHeader,
        };
      } catch (error) {
        cleanup();
        throw error;
      }
    });
  }) as Promise<AppSsrRenderResult>;
}

export default {
  async fetch(request: Request): Promise<Response> {
    // Nitro's Node server takes request.url's origin from an absolute-form
    // request target, which `vinext start` 404s before routing.
    if (isSrvxAbsoluteFormTarget(request)) return notFoundResponse();
    const url = new URL(request.url);
    // Redirect repeated slashes / backslashes like Next.js and block encoded
    // protocol-relative shapes (/%5Cevil.com/). See
    // `guardProtocolRelativeUrl` in request-pipeline.ts for details.
    const slashRedirect = repeatedSlashRedirectResponse(url.pathname + url.search);
    if (slashRedirect) return slashRedirect;
    if (isOpenRedirectShaped(url.pathname)) {
      return notFoundResponse();
    }

    const rscModule = await import.meta.viteRsc.loadModule<{
      default(request: Request): Promise<Response | string | null | undefined>;
    }>("rsc", "index");
    const result = await rscModule.default(request);

    if (result instanceof Response) {
      return result;
    }

    if (result == null) {
      return notFoundResponse();
    }

    return new Response(String(result), { status: 200 });
  },
};

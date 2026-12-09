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
import { Fragment, captureOwnerStack, createElement as createReactElement, use } from "react";
import { createFromReadableStream } from "@vitejs/plugin-rsc/ssr";
// Resolved per environment: React's Node build on Node and the edge build under
// workerd/edge-light, matching how Next.js loads `react-dom/server`.
import {
  renderToReadableStream,
  renderToStaticMarkup,
  resume,
  type RenderToReadableStreamOptions,
} from "react-dom/server";
import type { PostponedState } from "react-dom/static";
import clientReferences, { routeClientReferences } from "virtual:vite-rsc/client-references";
import type { NavigationContext } from "vinext/shims/navigation-server";
import {
  ServerInsertedHTMLContext,
  clearServerInsertedHTML,
  getBfcacheIdMapContext,
  registerServerInsertedHTMLCallback,
  renderServerInsertedHTML,
  renderServerInsertedHTMLEntries,
  setNavigationContext,
} from "vinext/shims/navigation-server";
import { runWithNavigationContext } from "vinext/shims/navigation-state";
import {
  createClientPageSearchParamsHang,
  resolveClientPageSearchParamsGate,
  resolveSsrSearchParams,
  startCandidateSearchParamsGate,
} from "./app-ssr-search-params-gate.js";
import { markDynamicUsage, onRenderDynamicLatched } from "vinext/shims/internal/headers-state";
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
  type BeforeInteractiveRegistration,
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
  getInlineCss,
  removeStylesheetPrecedenceAnchorLink,
  rewriteInlineCssStylesheetLinks,
  STYLESHEET_PRECEDENCE_ANCHOR,
  STYLESHEET_PRECEDENCE_ANCHOR_LINK_LENGTH,
  waitAtLeastOneReactRenderTask,
  type InitialNavigationCacheMetadata,
} from "./app-ssr-stream.js";
import type {
  AppPagePprShellResume,
  AppPprShellPrelude,
  AppSsrRenderResult,
} from "./app-page-stream.js";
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
  preloadFlightRowChunks,
  resetStreamedClientReferences,
  renderStreamedStylesheets,
  renderElementStylesheets,
  runWithStreamedClientReferences,
  setPayloadElements,
  wrapClientReferenceRequire,
} from "./app-streamed-client-references.js";
import { INLINE_FONT_HREFS_ATTRIBUTE, RSC_FORM_STATE_GLOBAL } from "../client/browser-globals.js";
import { createSsrServerConsumerManifest } from "./app-client-reference-manifest.js";
import { readFlightAhead } from "./flight-read-ahead.js";
import { isPprFallbackShellAbortError } from "vinext/shims/ppr-fallback-shell";
import { isSuspenseAboveBodyHole } from "./app-suspense-above-body.js";
import DefaultGlobalError from "vinext/shims/default-global-error";
import { appendAssetDeploymentIdQuery } from "../utils/deployment-id.js";
import { ssrAppRouterInstance } from "./app-ssr-router-instance.js";
import { createRenderStreamCancellation, isAppRenderAbortError } from "./app-render-abort-error.js";
import { getNextErrorDigest, parseNextHttpErrorDigest } from "./next-error-digest.js";
import { anyAbortSignal } from "../utils/any-abort-signal.js";
import {
  BailoutToCSRError,
  isBailoutToCSRError,
  isDynamicServerError,
} from "vinext/shims/navigation-errors";
import { isNavigationSignalError } from "../utils/navigation-signal.js";
import { isPrerenderInterruptedError } from "vinext/shims/internal/sync-io";
import { isClientSyncIOTracked, runWithClientSyncIOTracking } from "./app-ssr-sync-io.js";
import { memoizeModuleLoader } from "../utils/memoize-module-loader.js";
// @ts-expect-error — resolved by the vinext Vite plugin in SSR environments.
import pagesClientAssets from "virtual:vinext-pages-client-assets";
import { setPagesClientAssets, type PagesClientAssets } from "./pages-client-assets.js";

setPagesClientAssets(pagesClientAssets as PagesClientAssets);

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
 * The chunk URLs each client reference's Flight row names (see
 * `toFlightChunks`): the chunk that registers it, or the host chunk that runs
 * it, then the chunks it preloads. Empty without chunk data (development).
 */
const flightRowChunks = new Map<string, readonly string[]>();
{
  const referenceChunks = (pagesClientAssets as PagesClientAssets).appClientReferenceChunks;
  if (referenceChunks) {
    const moduleChunks = referenceChunks.modules.map((module) => [
      ...new Set([module.host?.file ?? module.file, ...module.imports]),
    ]);
    for (const [id, index] of Object.entries(referenceChunks.references)) {
      const chunks = moduleChunks[index];
      if (chunks) flightRowChunks.set(id, chunks);
    }
  }
}

/**
 * plugin-rsc's SSR `createFromReadableStream` spreads these over its own
 * options, whose type leaves out the consumer manifest. As the Flight client
 * resolves a client reference's row, the render preloads the chunks the row
 * names, as Next.js's SSR does whether the reference renders or not.
 */
const ssrServerConsumerManifest = createSsrServerConsumerManifest((id) => {
  const chunks = flightRowChunks.get(id);
  if (chunks) preloadFlightRowChunks(chunks);
});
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

// Memoized: resolved once, not on every static render (cloudflare/vinext#2663).
const loadStaticPrerender = memoizeModuleLoader(loadStaticPrerenderImpl);

async function loadStaticPrerenderImpl(): Promise<StaticPrerender> {
  // Every react-dom/static build exports prerender() from React 19.3, the
  // minimum vinext supports.
  const staticRenderer: unknown = await import("react-dom/static");
  if (isStaticPrerenderModule(staticRenderer)) {
    return staticRenderer.prerender;
  }
  throw new Error("[vinext] react-dom/static did not expose prerender().");
}

/**
 * Next.js's `resumeAndAbort` (app-render.tsx) for a static prerender whose
 * boundaries only postponed on hanging client input: resumes the render with
 * an already aborted signal, whose `BailoutToCSRError` reason makes React
 * leave each postponed boundary to the browser ($RX), and appends that output
 * to the prelude in place of its closing `</body></html>`, as Next.js's
 * `continueStaticPrerender` moves the suffix after the chained streams.
 */
async function renderPostponedInBrowser(
  prelude: ReadableStream<Uint8Array>,
  root: ReactElement,
  postponed: PostponedState,
  nonce: string | undefined,
): Promise<ReadableStream<Uint8Array>> {
  const controller = new AbortController();
  controller.abort(new BailoutToCSRError("Render in Browser"));
  const resumed = await resume(root, JSON.parse(JSON.stringify(postponed)) as PostponedState, {
    nonce,
    signal: controller.signal,
    onError: (error: unknown) => getNextErrorDigest(error) ?? undefined,
  });
  const [preludeHtml, resumedHtml] = await Promise.all([
    new Response(prelude).text(),
    new Response(resumed).text(),
  ]);
  const suffix = "</body></html>";
  const head = preludeHtml.endsWith(suffix) ? preludeHtml.slice(0, -suffix.length) : preludeHtml;
  return createUtf8Stream(head + resumedHtml);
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

/** `stream`, after `html`. */
function prependUtf8(html: string, stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let sentHtml = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentHtml) {
        sentHtml = true;
        controller.enqueue(new TextEncoder().encode(html));
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/**
 * `integrity` attribute for a bootstrap chunk URL when `experimental.sri`
 * recorded a hash for it at build time (production only, as in Next.js).
 */
function createIntegrityAttribute(url: string): string {
  const integrity = pagesClientAssets.integrity?.[url];
  return integrity ? ` integrity="${escapeHtmlAttr(integrity)}"` : "";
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
    `"${crossOriginAttribute}${createIntegrityAttribute(bootstrapModuleUrl)} id="_R_" async="" fetchPriority="low"></script>`
  );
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
  const bootstrapScript = buildBootstrapModuleScript(bootstrapModuleUrl, nonce, crossOrigin);
  if (!bootstrapScript) {
    return createUtf8Stream(`<!DOCTYPE html>${html}`);
  }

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

/**
 * React's owner stack, which only its development build has, as Next.js's
 * addErrorContext reads it (dynamic-rendering-validation.ts:794-798). The
 * production build doesn't export it, so it's checked, as the dev overlay
 * checks it (client/dev-error-overlay.tsx).
 */
function captureReactOwnerStack(): string | null {
  return typeof captureOwnerStack === "function" ? captureOwnerStack() : null;
}

function renderInsertedHtml(element: unknown): string {
  try {
    return renderToStaticMarkup(createReactElement(Fragment, null, element as ReactNode));
  } catch {
    // Ignore an individual callback's output if React cannot render it, so the
    // rest of the page can render.
    return "";
  }
}

function renderFontHtml(
  fontData?: FontData,
  nonce?: string,
  options: { includeStyles?: boolean; inlinedFontHrefs?: string } = {},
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
    const fontHrefsAttr = options.inlinedFontHrefs
      ? ` ${INLINE_FONT_HREFS_ATTRIBUTE}="${escapeHtmlAttr(options.inlinedFontHrefs)}"`
      : "";
    fontHTML += `<style data-vinext-fonts${nonceAttr}${fontHrefsAttr}>${fontData.styles.join("\n")}</style>\n`;
  }

  return fontHTML;
}

function hasInlineCssManifest(
  manifest: Record<string, string> | undefined,
): manifest is Record<string, string> {
  return manifest !== undefined && Object.keys(manifest).length > 0;
}

/**
 * With `experimental.inlineCss`, Next.js inlines every stylesheet, the
 * next/font CSS included. The font stylesheets (the extracted
 * next/font/local rules and the self-hosted Google CSS) are linked from the
 * head by the font collector, not rendered as React stylesheet resources, so
 * the Fizz link rewrite never sees them. Swap each one the inline manifest
 * knows for its CSS, which then joins the font styles merged into the first
 * inline `<style>`. Links the manifest doesn't know stay links.
 */
function inlineFontStylesheets(
  fontData: FontData | undefined,
  manifest: Record<string, string> | undefined,
): FontData | undefined {
  if (!fontData?.links?.length || !hasInlineCssManifest(manifest)) return fontData;
  const links: string[] = [];
  const styles: string[] = [];
  for (const url of fontData.links) {
    const css = getInlineCss(manifest, url);
    if (css === null) links.push(url);
    else styles.push(css);
  }
  return { ...fontData, links, styles: [...styles, ...(fontData.styles ?? [])] };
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
  const urls = [bootstrapModuleUrl];
  // With experimental.sri, the error shell also preloads the chunks the
  // replaced React render preinitialised, with their hashes: a module's
  // static imports do not inherit its integrity check, so without these the
  // browser would fetch them unverified.
  if (pagesClientAssets.integrity) {
    urls.push(
      ...(pagesClientAssets.appBootstrapPreinitModules ?? []),
      ...(pagesClientAssets.appBootstrapPreloadModules ?? []),
    );
    if (pagesClientAssets.appRouteManifestModule) {
      urls.push(pagesClientAssets.appRouteManifestModule);
    }
  }
  return urls
    .map(
      (url) =>
        `<link rel="modulepreload"${createNonceAttribute(nonce)} href="${escapeHtmlAttr(url)}"${createIntegrityAttribute(url)} crossorigin="${pagesClientAssets.crossOrigin ?? ""}" fetchPriority="low" />\n`,
    )
    .join("");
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
    /**
     * Whether the fallback shell's payload left holes, so that its document is
     * a prelude even where React completed its HTML.
     */
    isPprFallbackShellPartial?: () => boolean;
    /**
     * A stored shell this render resumes: its prelude is sent first, then the
     * HTML of its holes, the payload and the document's end.
     */
    pprShellResume?: AppPagePprShellResume;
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
    // A resumed shell's holes read the query its head told the browser to.
    const { searchParams, gate } = resolveSsrSearchParams(
      requiredNavigationContext.searchParams,
      options?.pprShellResume?.browserSearch,
      searchParamsGate?.gate,
    );
    // With Cache Components, a client page's searchParams wait on the gate
    // like useSearchParams(), as Next.js's prerender stores a route whose
    // only query read is a client page's as static.
    const clientPageSearchParamsGate =
      String(process.env.__NEXT_CACHE_COMPONENTS) === "true"
        ? resolveClientPageSearchParamsGate(gate, options?.isStaticGeneration === true)
        : undefined;
    // A fallback shell and force-static never hand a client page the gate.
    const clientPageSearchParamsHang =
      clientPageSearchParamsGate &&
      options?.pprFallbackShellSignal === undefined &&
      options?.isForceStatic !== true
        ? createClientPageSearchParamsHang(
            options?.signal,
            options?.preloadRoutePattern ?? requiredNavigationContext.pathname,
          )
        : null;
    const ssrNavigationContext = {
      ...requiredNavigationContext,
      searchParams,
      isStaticGeneration: options?.isStaticGeneration,
      isForceStatic: options?.isForceStatic,
      searchParamsGate: gate,
      // A client page reading this marks the render dynamic, like a server
      // page's searchParams. With Cache Components, awaiting it waits on the
      // gate, and hangs once a static render settles.
      getClientPageSearchParams: createClientPageSsrSearchParamsSource(searchParams, {
        isForceStatic: options?.isForceStatic,
        isPprFallbackShell: options?.pprFallbackShellSignal !== undefined,
        searchParamsGate: clientPageSearchParamsGate,
        onSearchParamsHang: clientPageSearchParamsHang?.onHang,
      }),
    };
    const renderSignal = clientPageSearchParamsHang?.signal ?? options?.signal;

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
    // Read the Flight stream from here on, before the wait below. The Flight
    // server writes rows only while its stream is read, and writes a flush's
    // import rows ahead of its model rows. Read only after a cold render's
    // wait, it got every row completed meanwhile in one flush, a page's
    // client reference rows ahead of the root row, and the document embedded
    // them in another order than a warm render's.
    const flightStream = readFlightAhead(rscStream);
    await clientReferencePreloader.preload(
      routeReferences?.references,
      streamedReferences?.streamed,
    );

    setNavigationContext(ssrNavigationContext);

    clearServerInsertedHTML();

    const cleanup = (): void => {
      stopWatchingDynamic?.();
      clientPageSearchParamsHang?.dispose();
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
          ssrStream = flightStream;
          rscEmbed = createRscEmbedTransform(options.sideStream, {
            mirrorNextFlight: options?.mirrorNextFlight,
            scriptNonce: options?.scriptNonce,
            getInitialNavigationCacheMetadata: options?.getInitialNavigationCacheMetadata,
          });
          if (options.capturedRscDataRef) {
            options.capturedRscDataRef.value = rscEmbed.getRawBuffer();
          }
        } else {
          const [s1, s2] = flightStream.tee();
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
        if (clientPageSearchParamsHang) {
          ssrStream = clientPageSearchParamsHang.trackFlightConsumed(ssrStream);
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
            // `integrity` is the experimental.sri hash recorded at build
            // time, or undefined when the option is off (Next.js's
            // required-scripts.tsx preinits its root main files the same way).
            preinitModule(moduleUrl, {
              as: "script",
              crossOrigin: assetCrossOrigin,
              fetchPriority: "low",
              integrity: pagesClientAssets.integrity?.[moduleUrl],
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
              integrity: pagesClientAssets.integrity?.[moduleUrl],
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
              integrity: pagesClientAssets.integrity?.[pagesClientAssets.appRouteManifestModule],
              nonce: options?.scriptNonce,
            } as PreloadModuleOptions);
          }
          if (!flightRoot) {
            // The root renders once the Flight client has decoded every chunk
            // queued with the one that completed it, so the tree it renders
            // doesn't stop at a chunk of the same flush (#4770).
            const flight = trackQueuedFlightRuns(ssrStream);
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
        // Set once the shell's head snapshot is taken (see
        // getBeforeInteractiveHeadHTML). A Script registering after that can't
        // be hoisted, so the shim renders its queue record in place instead.
        let beforeInteractiveHeadSent = false;
        const registerBeforeInteractiveInlineScript = (
          script: BeforeInteractiveInlineScript,
        ): BeforeInteractiveRegistration => {
          if (beforeInteractiveHeadSent) return "app-runtime";
          beforeInteractiveInlineScripts.push(script);
          return "hoisted";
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

        const pprFallbackShellSignal = options?.pprFallbackShellSignal;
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
                  integrity: pagesClientAssets.integrity?.[bootstrapModuleUrl],
                },
              ]
            : undefined,
          formState: options?.formState ?? null,
          nonce: options?.scriptNonce,
          onHeaders: captureHeaders
            ? (headers: Headers) => {
                const link = removeStylesheetPrecedenceAnchorLink(
                  headers.get("Link") ?? "",
                  maxHeadersLength,
                );
                if (link) {
                  reactLinkHeader = link;
                }
              }
            : undefined,
          // Room for the anchor's preload, which onHeaders drops, so the real
          // preloads keep all of `maxHeadersLength`.
          maxHeadersLength: captureHeaders
            ? maxHeadersLength + STYLESHEET_PRECEDENCE_ANCHOR_LINK_LENGTH
            : undefined,
          signal: renderSignal,
          onError: handleRenderError,
        };
        function handleRenderError(renderError: unknown): string | undefined {
          const error = clientPageSearchParamsHang?.reportedError(renderError) ?? renderError;
          if (pprFallbackShellSignal && isPprFallbackShellAbortError(error)) {
            return undefined;
          }
          if (isAppRenderAbortError(error) || htmlCancellation.isReason(error)) {
            return undefined;
          }
          // Sync IO's abort of a prerender is the render's own, not a failure.
          if (isPrerenderInterruptedError(error)) return undefined;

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
        }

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
        // React's postponed state for a fallback shell's prelude.
        let pprPostponed: PostponedState | null = null;
        // Whether a hole the shell's prerender left sits below a Suspense
        // above the body, Next.js's `hasSuspenseAboveBody`.
        let pprSuspenseAboveBody = false;
        // Each hole the shell's abort left, which dev's shell validation reads
        // (server/app-page-dev-shell-validation.ts), and the error of a
        // Client Component's sync IO that aborted it.
        let pprHoles: NonNullable<AppPprShellPrelude["holes"]> = [];
        let pprSyncIOError: Error | undefined;
        const pprShellResume = options?.pprShellResume;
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
            pprSuspenseAboveBody = false;
            pprHoles = [];
            pprSyncIOError = undefined;
            // Like Next.js's client prerender, sync IO in a Client Component
            // aborts the shell, leaving its boundary to the browser.
            const recordSyncIO = (error: Error) => {
              pprSyncIOError ??= error;
            };
            const pendingHtml = runWithClientSyncIOTracking(
              htmlAbortController,
              undefined,
              () =>
                runWithStreamedClientReferences(streamedReferences, () =>
                  prerender(root, {
                    ...renderOptions,
                    signal: htmlAbortController.signal,
                    // Like Next.js's final HTML prerender (app-render.tsx:9990-10014),
                    // each hole the abort leaves is read for a Suspense above the
                    // body, which lets the route's static shell be empty
                    // (dynamic-rendering-validation.ts:869).
                    onError: (
                      renderError: unknown,
                      errorInfo?: { componentStack?: string | null },
                    ) => {
                      if (
                        (htmlAbortController.signal.aborted ||
                          isPprFallbackShellAbortError(renderError)) &&
                        typeof errorInfo?.componentStack === "string"
                      ) {
                        if (isSuspenseAboveBodyHole(errorInfo.componentStack)) {
                          pprSuspenseAboveBody = true;
                        }
                        // Dev's shell validation reads each hole, and reports it
                        // with its owner stack where React has one, as Next.js's
                        // addErrorContext (dynamic-rendering-validation.ts:790-809).
                        pprHoles.push({
                          componentStack: errorInfo.componentStack,
                          ownerStack: captureReactOwnerStack(),
                        });
                      }
                      return handleRenderError(renderError);
                    },
                  }),
                ),
              recordSyncIO,
            );
            // Known limitation: unlike Next.js, nothing waits for modules that
            // are still loading. A next/dynamic() without `loading` whose import
            // is pending here has no Suspense boundary of its own, so it
            // suspends to the nearest one; with no loading.js above it, the
            // shell is empty.
            setTimeout(() => htmlAbortController.abort(), 0);
            const result = await pendingHtml;
            pprPostponed = result.postponed;
            return result.prelude;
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
        } else if (pprShellResume) {
          // Like Next.js, only the shell's holes render: React replays the
          // tree to them from the shell's postponed state. A shell whose
          // holes are all in its payload has no HTML left to render.
          if (pprShellResume.postponed === null) {
            htmlStream = createUtf8Stream("");
          } else {
            const resumedHtmlStream = await runWithStreamedClientReferences(
              streamedReferences,
              () =>
                resume(ssrRoot, pprShellResume.postponed as PostponedState, {
                  nonce: options?.scriptNonce,
                  onError: handleRenderError,
                  signal: renderSignal,
                }),
            );
            renderComplete = resumedHtmlStream.allReady;
            if (options?.waitForAllReady === true) await resumedHtmlStream.allReady;
            htmlStream = resumedHtmlStream;
          }
        } else {
          let streamingHtmlStream: Awaited<ReturnType<typeof renderToReadableStream>> | undefined;
          try {
            // A Cache Components prerender's document is Next.js's final
            // client prerender (app-render.tsx, `prerender-client`): React's
            // static `prerender`, which sync IO in a Client Component halts
            // (io-utils.tsx:40-56 → abortOnSynchronousPlatformIOAccess). A
            // halt keeps the prelude and postpones the boundaries still
            // rendering instead of rendering them in the browser.
            const clientSyncIOController =
              options?.isStaticGeneration === true &&
              options.waitForAllReady === true &&
              isClientSyncIOTracked()
                ? new AbortController()
                : null;
            if (clientSyncIOController) {
              const prerender = await loadStaticPrerender();
              // Input a Client Component waits on that never settles
              // (`use(io())`) ends the render on the next task, as Next.js
              // aborts its final client prerender after the task it started
              // in (app-render.tsx, `runInSequentialTasks`). Without it, the
              // render, and the build, would wait forever.
              const hangingInputController = new AbortController();
              let hangingInputTimer: ReturnType<typeof setTimeout> | undefined;
              const onHangingInput = (): void => {
                hangingInputTimer ??= setTimeout(() => hangingInputController.abort(), 0);
              };
              const prerenderSignal = renderSignal
                ? anyAbortSignal(renderSignal, hangingInputController.signal)
                : hangingInputController.signal;
              let result: Awaited<ReturnType<StaticPrerender>>;
              try {
                result = await runWithClientSyncIOTracking(
                  clientSyncIOController,
                  prerenderSignal,
                  (signal) =>
                    runWithStreamedClientReferences(streamedReferences, () =>
                      prerender(ssrRoot, { ...renderOptions, signal }),
                    ),
                  undefined,
                  onHangingInput,
                );
              } finally {
                clearTimeout(hangingInputTimer);
              }
              if (
                !clientSyncIOController.signal.aborted &&
                renderSignal?.aborted !== true &&
                hangingInputController.signal.aborted &&
                result.postponed !== null
              ) {
                // Only hanging client input postponed boundaries: the page is
                // still static. Like Next.js ("We postponed but nothing dynamic
                // was used", app-render.tsx), resume the render already aborted,
                // so each postponed boundary renders in the browser, and store
                // the prelude followed by the resume's output.
                htmlStream = await renderPostponedInBrowser(
                  result.prelude,
                  ssrRoot,
                  result.postponed,
                  options?.scriptNonce,
                );
              } else {
                // Postponed boundaries make the document a prelude, which only
                // the shell render stores with its postponed state: the page is
                // dynamic here, as a request API read in SSR makes it, and the
                // lifecycle prerenders its shell instead.
                if (clientSyncIOController.signal.aborted || result.postponed !== null) {
                  markDynamicUsage();
                }
                htmlStream = result.prelude;
              }
            } else {
              streamingHtmlStream = await runWithStreamedClientReferences(streamedReferences, () =>
                renderToReadableStream(ssrRoot, {
                  ...renderOptions,
                  signal: renderSignal,
                }),
              );
              renderComplete = streamingHtmlStream.allReady;

              if (options?.waitForAllReady === true) {
                await streamingHtmlStream.allReady;
              } else {
                shouldDelayInitialHtmlPull = true;
              }

              htmlStream = streamingHtmlStream;
            }
          } catch (error) {
            void streamingHtmlStream?.cancel().catch(() => {});
            let caughtRoot = prepareCaughtNotFoundRoot(error);
            if (caughtRoot) {
              for (;;) {
                let caughtHtmlStream:
                  | Awaited<ReturnType<typeof renderToReadableStream>>
                  | undefined;
                try {
                  const root = caughtRoot;
                  caughtHtmlStream = await runWithStreamedClientReferences(streamedReferences, () =>
                    renderToReadableStream(root, renderOptions),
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
        const pageFontData = inlineFontStylesheets(fontData, inlineCssManifest);
        const fontStyles = pageFontData?.styles ?? [];
        const mergeFontStylesIntoInlineCss =
          fontStyles.length > 0 && hasInlineCssManifest(inlineCssManifest);
        const inlineCssFontStyles = mergeFontStylesIntoInlineCss ? fontStyles.join("\n") : "";
        // The font stylesheets whose CSS the inline styles now hold.
        const inlinedFontHrefs = mergeFontStylesIntoInlineCss
          ? (fontData?.links ?? []).filter((url) => !pageFontData?.links?.includes(url)).join(" ")
          : "";
        const inlineCssFontStyleFallbackHTML = mergeFontStylesIntoInlineCss
          ? renderFontHtml({ styles: fontStyles }, options?.scriptNonce, { inlinedFontHrefs })
          : "";
        const fontHTML = renderFontHtml(pageFontData, options?.scriptNonce, {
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
        // A fallback shell whose payload or HTML left holes is a prelude. It
        // keeps no payload and no end, which a request resuming it sends.
        const isPprShellPrelude =
          pprFallbackShellSignal !== undefined &&
          (pprPostponed !== null || options?.isPprFallbackShellPartial?.() === true);
        // A resumed shell's prelude already holds the head.
        let didInjectHeadHTML = pprShellResume !== undefined;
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
        // Next.js prerenders the document as one prelude, so each
        // useServerInsertedHTML callback is polled once into the stored HTML
        // (app-render.tsx prerenderToStream → continueStaticPrerender). This
        // stream flushes the prerender several times, and a callback that
        // returns the same style on every poll would land in the stored
        // document once per flush (cloudflare/vinext#4741). During static
        // generation, keep polling every callback but drop output identical to
        // what the same callback already emitted. Request-time renders keep
        // Next.js's per-flush polling.
        const prerenderedInsertions =
          options?.isStaticGeneration === true ? new WeakMap<() => unknown, string>() : undefined;
        const getServerInsertedMarkup = (): string => {
          if (!prerenderedInsertions) {
            return renderServerInsertedHTML().map(renderInsertedHtml).join("");
          }
          let insertedHTML = "";
          for (const { element, callback } of renderServerInsertedHTMLEntries()) {
            const html = renderInsertedHtml(element);
            if (!html || prerenderedInsertions.get(callback) === html) continue;
            prerenderedInsertions.set(callback, html);
            insertedHTML += html;
          }
          return insertedHTML;
        };
        const getInsertedHTML = (): string => {
          const insertedHTML = getServerInsertedMarkup();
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
                renderStreamedStylesheets(streamedReferences),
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
        // later) is told so by the registrar and renders Next.js's
        // `(self.__next_s=...).push(...)` record in place, which the App
        // Router bootstrap loads in order, before hydrating when the record
        // arrived first (server/app-before-interactive-runtime.ts, like
        // Next.js's client/app-bootstrap.ts). A render that waits for
        // `allReady` first registers every such Script before this runs. A
        // resume, whose prelude already sent the head, calls this before each
        // batch for the scripts its holes registered since, so it keeps
        // hoisting them.
        const getBeforeInteractiveHeadHTML = (): string => {
          if (pprShellResume) {
            return renderBeforeInteractiveInlineScripts(beforeInteractiveInlineScripts.splice(0));
          }
          beforeInteractiveHeadSent = true;
          return renderBeforeInteractiveInlineScripts(beforeInteractiveInlineScripts);
        };

        if (shouldDelayInitialHtmlPull) {
          await waitAtLeastOneReactRenderTask();
        }

        const transformedStream = htmlStream.pipeThrough(
          createTickBufferedTransform(
            rscEmbed,
            getInsertedHTML,
            getBeforeInteractiveHeadHTML,
            inlineCssManifest,
            inlineCssFontStyles,
            inlineCssFontStyleFallbackHTML,
            options?.scriptNonce,
            isPprShellPrelude ? "prelude" : pprShellResume ? "resume" : "document",
            inlinedFontHrefs,
          ),
        );
        const finalStream = deferUntilStreamConsumed(
          pprShellResume
            ? prependUtf8(pprShellResume.prelude, transformedStream)
            : transformedStream,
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
          ...(isPprShellPrelude
            ? {
                pprShellPrelude: {
                  postponed: pprPostponed,
                  ...(pprSuspenseAboveBody ? { suspenseAboveBody: true } : {}),
                  ...(pprHoles.length > 0 ? { holes: pprHoles } : {}),
                  ...(pprSyncIOError ? { syncIOError: pprSyncIOError } : {}),
                },
              }
            : {}),
          linkHeader: reactLinkHeader,
        };
      } catch (error) {
        cleanup();
        throw error;
      }
    });
  }) as Promise<AppSsrRenderResult>;
}

type RscEntryModule = {
  default(request: Request): Promise<Response | string | null | undefined>;
};

const loadRscModuleInProduction = memoizeModuleLoader(() =>
  import.meta.viteRsc.loadModule<RscEntryModule>("rsc", "index"),
);

function loadRscModule(): Promise<RscEntryModule> {
  // In dev the module runner must re-import, so HMR invalidations of the RSC
  // entry (which bundles user code) are picked up. In a build the module never
  // changes, so it's loaded once instead of on every request, each of which
  // re-runs module resolution (a synchronous hooks-thread round trip with ESM
  // loader hooks registered). Gated on Vite's build mode rather than NODE_ENV,
  // which a project may define as "production" under vite dev.
  // cloudflare/vinext#2663 (@jlucaso1).
  if (!import.meta.env.PROD) {
    return import.meta.viteRsc.loadModule<RscEntryModule>("rsc", "index");
  }
  return loadRscModuleInProduction();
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

    const rscModule = await loadRscModule();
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

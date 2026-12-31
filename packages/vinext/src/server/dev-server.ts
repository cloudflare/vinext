import type { ViteDevServer } from "vite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { Route } from "../routing/pages-router.js";
import { matchRoute, patternToNextFormat } from "../routing/pages-router.js";
import { matchRouteWithTrieRawPathnameExcluding } from "../routing/route-matching.js";
import type { ModuleImporter } from "./instrumentation.js";
import { importModule, reportRequestError } from "./instrumentation.js";
import type { NextI18nConfig } from "../config/next-config.js";
import { NEXTJS_CACHE_HEADER, NEXTJS_DEPLOYMENT_ID_HEADER } from "./headers.js";
import { buildMissIsrCacheControl, ISR_NEVER_CACHE_CONTROL } from "./isr-decision.js";
import { DEV_DOCUMENT_CACHE_CONTROL } from "./cache-control.js";
import {
  PRERENDER_REVALIDATE_HEADER,
  PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER,
  isOnDemandRevalidateRequest,
} from "./isr-cache.js";
import { ensureFetchPatch, setCurrentFetchDraftMode } from "vinext/shims/fetch-cache";
import {
  closeAfterResponse,
  createRequestContext,
  runWithRequestContext,
} from "vinext/shims/unified-request-context";
// Import server-only state modules to register ALS-backed accessors.
// These modules must be imported before any rendering occurs.
import "vinext/shims/router-state";
import { withScriptNonce } from "vinext/shims/script-nonce-context";
import { createInlineScriptTag, createNonceAttribute, safeJsonStringify } from "./html.js";
import {
  applyDocumentAssetProps,
  extractDocumentAssetProps,
  markDocumentAssetPropsProtectedTags,
  stripDocumentAssetPropsProtectionMarkers,
  type DocumentAssetProps,
} from "./pages-document-asset-props.js";
import {
  insertBeforeRootContainer,
  spliceDocumentHeadClose,
  spliceDocumentHeadOpen,
  spliceDocumentScripts,
  spliceRootContainerMarker,
  splitDocumentAtMain,
} from "./pages-document-splice.js";
import {
  createDocumentPlaceholderToken,
  getDocumentHeadOpenMarker,
} from "vinext/shims/document-placeholders";
import { getClientTraceMetadataHTML } from "./client-trace-metadata.js";
import { getScriptNonceFromNodeHeaderSources } from "./csp.js";
import { mergeRouteParamsIntoQuery, parseQueryString as parseQuery } from "../utils/query.js";
import { stripViteModuleQuery } from "../utils/path.js";
import type React from "react";
// Rendering uses the app's React from `loadPagesDevReact()`. This import only
// keeps loading `react-dom/server` natively when the plugin loads, as `react`
// is by the modules imported here. Node picks both packages' CommonJS builds
// from NODE_ENV at that moment. `vite build` sets NODE_ENV=production after
// the plugin has loaded, so a renderer first loaded later (by a prerender or
// the production server in the same process) would be the production build
// next to a development `react`, and React fails ("dispatcher.getOwner is
// not a function").
import "react-dom/server";
import { logRequest, now } from "./request-log.js";
import {
  createValidFileMatcher,
  findRouteFileWithExts,
  type ValidFileMatcher,
} from "../routing/file-matcher.js";
import {
  extractLocaleFromUrl as extractLocaleFromUrlShared,
  resolvePagesI18nRequest,
} from "./pages-i18n.js";
import { buildDefaultPagesNotFoundResponse } from "./pages-default-404.js";
import {
  isNonHtmlSubresourceRequest,
  isPages404SubresourceRequest,
} from "./http-error-responses.js";
import { buildPagesReadinessNextData } from "./pages-readiness.js";
import { resolvePagesPageMethodResponse } from "./pages-page-method.js";
import {
  assertPages404DoesNotReturnNotFound,
  buildPagesRedirectProps,
  getPagesRouteParams,
  matchesPagesStaticPath,
  mergePagesDataProps,
  resolvePagesRedirect,
  resolvePagesRedirectLocation,
  resolvePagesRevalidateSeconds,
  resolvePagesStatusPageRenderPath,
  type PagesRedirectResult,
  type PagesStaticPathsEntry,
} from "./pages-page-data.js";
import { sanitizeDestination } from "../config/config-matchers.js";
import {
  assertPagesDevGlobalCssImports,
  collectPagesDevInitialStylesheetHeadHTML,
  PagesDevGlobalCssImportError,
} from "./pages-dev-stylesheets.js";
import {
  assertPagesStaticPathsUsage,
  callPagesStaticPaths,
  rendersPagesStaticPathsUsageCheck,
} from "./pages-static-paths-usage.js";
import { createPagesDevModuleUrl } from "./pages-dev-module-url.js";
import {
  createPagesDevHydrationScript,
  type PagesDevHydrationOptions,
} from "./pages-dev-hydration.js";
import { isSerializableProps } from "./pages-serializable-props.js";
import { isDangerousScheme } from "vinext/shims/url-safety";
import DefaultPagesApp from "vinext/shims/app";
import {
  loadUserDocumentInitialProps,
  type RenderPageEnhancers,
  runDocumentRenderPage,
} from "./pages-document-initial-props.js";
import { callDocumentGetInitialProps } from "./document-initial-head.js";
import {
  hasPagesGetInitialProps,
  loadDevAppInitialProps,
  loadPagesGetInitialProps,
} from "./pages-get-initial-props.js";
import { attachPagesRequestCookies } from "./pages-node-compat.js";
import {
  appendPagesPreviewClearCookies,
  getPagesPreviewState,
  PAGES_PREVIEW_CACHE_CONTROL,
  type PagesPreviewState,
} from "./pages-preview.js";
import { isBotUserAgent } from "../utils/html-limited-bots.js";
import {
  tracePagesData,
  tracePagesDocument,
  tracePagesDocumentStream,
  traceFindPageComponents,
} from "./pages-execution-tracing.js";
import { logRequestError } from "./request-error-log.js";
import type { FontOwners } from "vinext/shims/font-utils";
import type { PagesDevGlobalCssImportCheck } from "../plugins/pages-global-css-imports.js";
import { isPagesDevOwnFaviconRequest } from "./pages-dev-favicon.js";
import {
  createPagesStyleRegistry,
  isEdgeRuntimePage,
  readPagesDocumentStylesHTML,
  type PagesStyleRegistry,
  type StyledJsxCollectorContext,
} from "./pages-styled-jsx.js";

type PagesDevReact = typeof import("./pages-dev-react.js");
type RenderToReadableStream = PagesDevReact["renderToReadableStream"];

/**
 * Load React and `react-dom/server` through the dev module runner, the way
 * pages, `_app`, `_document` and the shims get them. A native import here
 * would resolve vinext's own copy, which differs from the app's when the
 * install holds several, and leave the app's hooks without a dispatcher.
 * `runner.import()` caches the module, so later calls are a lookup.
 */
function loadPagesDevReact(runner: ModuleImporter): Promise<PagesDevReact> {
  return runner.import("vinext/pages-dev-react") as Promise<PagesDevReact>;
}

/**
 * The styled-jsx collector context, from the module runner: the instance the
 * compiled `<style jsx>` modules it loads read.
 */
async function loadPagesDevStyledJsx(runner: ModuleImporter): Promise<StyledJsxCollectorContext> {
  const registry = (await runner.import(
    "vinext/shims/styled-jsx-registry",
  )) as typeof import("vinext/shims/styled-jsx-registry");
  return registry.StyledJsxCollectorContext;
}

/**
 * Render a React element to a string using renderToReadableStream.
 *
 * Uses the edge-compatible Web Streams API. Waits for all Suspense
 * boundaries to resolve via stream.allReady before collecting output.
 * Used for _document rendering and error pages (small, non-streaming).
 */
async function renderToStringAsync(
  renderToReadableStream: RenderToReadableStream,
  element: React.ReactElement,
): Promise<string> {
  const stream = await renderToReadableStream(element);
  await stream.allReady;
  return new Response(stream).text();
}

function applyDevPagesPreviewHeaders(
  headers: Record<string, string | string[] | number>,
  preview: PagesPreviewState,
): void {
  const removeHeader = (name: string) => {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === name) delete headers[key];
    }
  };
  if (preview.data !== false) {
    removeHeader("cache-control");
    headers["Cache-Control"] = PAGES_PREVIEW_CACHE_CONTROL;
  }
  if (preview.shouldClear) {
    const clearHeaders = new Headers();
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() !== "set-cookie") continue;
      if (Array.isArray(value)) {
        for (const cookie of value) clearHeaders.append("Set-Cookie", String(cookie));
      } else {
        clearHeaders.append("Set-Cookie", String(value));
      }
      delete headers[key];
    }
    appendPagesPreviewClearCookies(clearHeaders);
    headers["Set-Cookie"] = clearHeaders.getSetCookie();
  }
}

function applyDevPagesPreviewResponse(res: ServerResponse, preview: PagesPreviewState): void {
  const headers = res.getHeaders() as Record<string, string | string[] | number>;
  applyDevPagesPreviewHeaders(headers, preview);
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
}

const DEV_PAGES_CACHE_CONTROL = DEV_DOCUMENT_CACHE_CONTROL;

/**
 * Next.js dev answers a rendered 404 with its development page Cache-Control,
 * over any value user code set, then the private draft-mode policy under a
 * valid preview. An invalid preview cookie's cleanup isn't draft mode
 * (tryGetPreviewData() returns false), so it keeps `no-store`.
 */
function devPagesNotFoundCacheControl(preview: PagesPreviewState): string {
  return preview.data === false ? DEV_PAGES_CACHE_CONTROL : PAGES_PREVIEW_CACHE_CONTROL;
}

/**
 * Next.js derives draft mode for every Pages route, error pages included
 * (route-module.ts), and pages-handler.ts sends the private draft-mode policy
 * over the development `no-store` when the request carries valid preview data.
 */
export function devPagesErrorCacheControl(req: IncomingMessage): string {
  const preview = getPagesPreviewState(req.headers.cookie, {
    isOnDemandRevalidate: isOnDemandRevalidateRequest(req.headers[PRERENDER_REVALIDATE_HEADER]),
  });
  return preview.data === false ? DEV_PAGES_CACHE_CONTROL : PAGES_PREVIEW_CACHE_CONTROL;
}
const PAGES_CACHE_ONE_YEAR_SECONDS = 31_536_000;

function applyDevPagesCacheHeaders(
  res: ServerResponse,
  state: "MISS" | "HIT" | "REVALIDATED",
  cacheControl = DEV_PAGES_CACHE_CONTROL,
): void {
  res.setHeader(NEXTJS_CACHE_HEADER, state);
  res.setHeader("Cache-Control", cacheControl);
}

function buildDevPagesTerminalCacheControl(
  revalidateSeconds: number | false,
  expireSeconds: number,
): string {
  // Next's Pages handler converts `revalidate: false` to its one-year HTTP
  // sentinel only when formatting the terminal response. It does not attach
  // stale-while-revalidate without an expire value in this case.
  if (revalidateSeconds === false) return `s-maxage=${PAGES_CACHE_ONE_YEAR_SECONDS}`;
  return buildMissIsrCacheControl(revalidateSeconds, expireSeconds);
}

/**
 * Emit a `getServerSideProps` / `getStaticProps` `{ redirect }` result.
 *
 * For an HTML request we write a real HTTP redirect (`Location`). For a
 * `_next/data` request we instead reply 200 with `__N_REDIRECT` /
 * `__N_REDIRECT_STATUS` in pageProps so the client router re-dispatches a
 * fresh client navigation (which supersedes the in-flight one) rather than
 * the fetch transparently following an HTTP redirect to non-JSON HTML. This
 * mirrors the production path in `pages-page-data.ts`
 * (`buildPagesRedirectResponse`) and Next.js's `render.tsx` `__N_REDIRECT`
 * handling. See AGENTS.md "dev and prod server parity".
 */
function writeGsspRedirect(
  res: ServerResponse,
  redirect: PagesRedirectResult,
  isDataReq: boolean,
  props: Record<string, unknown>,
  options: {
    basePath: string;
    method: "getStaticProps" | "getServerSideProps";
    routeUrl: string;
    /** Status of a `_next/data` redirect response; defaults to 200. */
    dataStatus?: number;
  },
): void {
  const resolved = resolvePagesRedirect(redirect, {
    method: options.method,
    routeUrl: options.routeUrl,
    sanitizeDestination,
  });
  const redirectProps = buildPagesRedirectProps(resolved, {
    ...props,
    pageProps: props.pageProps,
  });
  // Next.js pages-handler.ts gives a getServerSideProps result `revalidate: 0`,
  // so its redirect is answered private/no-store unless the handler set its own.
  if (options.method === "getServerSideProps" && !res.getHeader("Cache-Control")) {
    res.setHeader("Cache-Control", ISR_NEVER_CACHE_CONTROL);
  }
  // `getServerSideProps` may set response headers before returning a redirect.
  // Pass them explicitly to writeHead: unlike the normal render path, redirects
  // return before the later gSSP-header capture/forwarding step runs.
  const gsspHeaders = Object.fromEntries(
    Object.entries(res.getHeaders()).filter(
      (entry): entry is [string, string | number | string[]] => entry[1] !== undefined,
    ),
  );

  if (isDangerousScheme(resolved.destination)) {
    const deploymentId = process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
    const headers: Record<string, string | number | string[]> = {
      ...gsspHeaders,
      "Cache-Control": "private, no-cache, no-store, max-age=0, must-revalidate",
      "Content-Type": "text/plain; charset=utf-8",
    };
    if (deploymentId) {
      headers[NEXTJS_DEPLOYMENT_ID_HEADER] = deploymentId;
    }
    res.writeHead(500, headers);
    res.end("Invalid redirect destination");
    return;
  }

  if (isDataReq) {
    // Mirror Next.js pages-handler.ts: set x-nextjs-deployment-id on all
    // `_next/data` redirect exits for deployment-skew protection. Fixes #1829.
    const deploymentId = process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
    const dataHeaders: Record<string, string | number | string[]> = {
      ...gsspHeaders,
      "Content-Type": "application/json",
    };
    if (deploymentId) {
      dataHeaders[NEXTJS_DEPLOYMENT_ID_HEADER] = deploymentId;
    }
    // Serialize first, as for a data response.
    const dataJson = JSON.stringify({ ...redirectProps });
    endDevPagesDataResponse(res, options.dataStatus ?? 200, dataHeaders, dataJson);
    return;
  }

  const location = resolvePagesRedirectLocation(resolved, options.basePath);
  res.writeHead(resolved.statusCode, {
    ...gsspHeaders,
    Location: location,
    ...(resolved.statusCode === 308 ? { Refresh: `0;url=${location}` } : {}),
  });
  res.end(location);
}

/**
 * End a `_next/data` JSON response. Node drops the body for 204 and 304 but
 * not for 205, which production sends with no body; there, framing headers
 * getServerSideProps set would describe bytes that never arrive.
 */
function endDevPagesDataResponse(
  res: ServerResponse,
  status: number,
  headers: Record<string, string | string[] | number>,
  json: string,
): void {
  if (status !== 205) {
    res.writeHead(status, headers);
    res.end(json);
    return;
  }
  const framing = new Set(["content-encoding", "content-length", "transfer-encoding"]);
  const bodylessHeaders = Object.fromEntries(
    Object.entries(headers).filter(([name]) => !framing.has(name.toLowerCase())),
  );
  for (const name of framing) res.removeHeader(name);
  res.writeHead(status, bodylessHeaders);
  res.end();
}

function stripDevPagesNotFoundFramingHeaders(res: ServerResponse): void {
  res.removeHeader("Content-Length");
  res.removeHeader("Transfer-Encoding");
}

/**
 * Vite's `transformIndexHtml` treats its URL as the HTML document's path, so
 * the request query carries no meaning there. Since Vite 8.3.3 it also maps
 * `/?q` onto the project root directory and then watches the filesystem root
 * for each inline `<style>` proxy module, so pass the bare path.
 */
function toHtmlTransformPath(url: string): string {
  return stripViteModuleQuery(url);
}

/**
 * Stream a Pages Router page response using progressive SSR.
 *
 * Sends the HTML shell (head, layout, Suspense fallbacks) immediately
 * when the React shell is ready, then streams Suspense content as it
 * resolves. This gives the browser content to render while slow data
 * loads are still in flight.
 *
 * `__NEXT_DATA__` and the hydration script are appended after the body
 * stream completes (the data is known before rendering starts, but
 * deferring them reduces TTFB and lets the browser start parsing the
 * shell sooner).
 */
async function streamPageToResponseImpl(
  routePattern: string,
  res: ServerResponse,
  element: React.ReactElement,
  options: {
    url: string;
    server: ViteDevServer;
    runner: ModuleImporter;
    fontHeadHTML: string;
    assetHeadHTML?: string;
    scripts: string;
    DocumentComponent: React.ComponentType | null;
    statusCode?: number;
    extraHeaders?: Record<string, string | string[]>;
    /** Called after renderToReadableStream resolves (shell ready) to collect head HTML */
    getHeadHTML: () => string;
    /** Called after the shell renders to collect metadata emitted at the tail of `<head>`. */
    getTailHeadHTML?: () => string;
    /**
     * Build the React tree with optional App/Component enhancers applied.
     * Used by the Pages Router `_document.getInitialProps` contract:
     *
     *   ctx.renderPage({ enhanceApp, enhanceComponent })
     *
     * When provided alongside a `DocumentComponent.getInitialProps`, the
     * body is rendered to a string inside `renderPage` (mirroring Next.js's
     * `loadDocumentInitialProps`) so CSS-in-JS libraries can collect styles.
     * Must NOT apply `withScriptNonce` — the shared helper owns that.
     */
    enhancePageElement?: ((opts: RenderPageEnhancers) => React.ReactElement) | undefined;
    /** Per-request CSP nonce forwarded to the shared renderPage helper. */
    scriptNonce?: string | undefined;
    /**
     * Minimal `DocumentContext` fields (`pathname`/`query`/`asPath`) forwarded
     * to `getInitialProps`. Mirrors the prod pipeline for parity.
     */
    documentContext?: Record<string, unknown> | undefined;
    /**
     * Optional: hand a list of `<head>` ReactNodes (returned by user
     * `_document.getInitialProps()`) to the head shim so they're merged
     * into `getSSRHeadHTML()`'s output. Called before `getHeadHTML()`.
     */
    setDocumentInitialHead?: (head: React.ReactNode[]) => void;
    crossOrigin?: string;
    /** Buffer the body before writing headers so error-page fallback remains safe. */
    bufferBodyBeforeHeaders?: boolean;
    /** Keep a response Content-Type set before rendering a notFound page. */
    preserveExistingContentType?: boolean;
    onDocumentBody?: (stream: ReadableStream<Uint8Array>) => void;
    /**
     * The render's styled-jsx registry (`createPagesStyleRegistry`), which the
     * `AppTree` of `_app.getInitialProps` registered in too.
     */
    styleRegistry?: PagesStyleRegistry | null;
    /** Whether the page renders on the edge runtime (`isEdgeRuntimePage`). */
    isEdgeRuntime?: boolean;
  },
): Promise<void> {
  const {
    url,
    server,
    runner,
    fontHeadHTML,
    assetHeadHTML = "",
    scripts,
    DocumentComponent,
    statusCode,
    extraHeaders,
    getHeadHTML,
    getTailHeadHTML,
    enhancePageElement,
    scriptNonce,
    documentContext,
    setDocumentInitialHead,
    crossOrigin,
    bufferBodyBeforeHeaders = false,
    preserveExistingContentType = false,
    onDocumentBody,
    styleRegistry = null,
    isEdgeRuntime = false,
  } = options;
  const { React, renderToReadableStream } = await loadPagesDevReact(runner);

  // Custom `_document.getInitialProps()` may opt in to wrapping the page tree
  // via `ctx.renderPage({ enhanceApp, enhanceComponent })` (e.g. styled-
  // components / emotion style collection). When that contract is in use the
  // body must be a single complete string before `_document` renders. The
  // streaming path stays as the default for the common case. The contract
  // (including `withScriptNonce` and `styles` rendering) lives in the shared
  // helper so dev and prod stay in lockstep.
  const renderDocument = async () => {
    const documentRenderPage = await runDocumentRenderPage({
      DocumentComponent,
      enhancePageElement,
      styleRegistry,
      renderToReadableStream,
      renderStylesToString: (styles) => renderToStringAsync(renderToReadableStream, styles),
      scriptNonce,
      context: documentContext,
    });
    if (res.headersSent || res.writableEnded) return { documentRenderPage, responseSent: true };

    let bodyStream: ReadableStream<Uint8Array>;
    if (documentRenderPage.status === "rendered") {
      const synthesised = documentRenderPage.bodyHtml;
      bodyStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(synthesised));
          controller.close();
        },
      });
    } else {
      // Start the body render before collecting its head state, then let the
      // tracing adapter keep the span alive without delaying the response.
      bodyStream = await renderToReadableStream(styleRegistry?.wrap(element) ?? element);
    }

    // Without a `getInitialProps` of its own, the document's `styles` are the
    // styled-jsx rules the whole body registered, as in production.
    const bodyStylesHTML =
      documentRenderPage.status === "skipped" && styleRegistry
        ? await readPagesDocumentStylesHTML(
            styleRegistry,
            bodyStream,
            DocumentComponent,
            scriptNonce,
            isEdgeRuntime,
          )
        : "";

    if (documentRenderPage.status === "skipped") {
      await callDocumentGetInitialProps(DocumentComponent, setDocumentInitialHead);
    } else {
      setDocumentInitialHead?.(documentRenderPage.head);
    }

    return {
      bodyStream,
      documentRenderPage,
      responseSent: false,
      bodyStylesHTML,
      waitForBody: documentRenderPage.status === "skipped",
    };
  };
  const documentResult = await tracePagesDocumentStream(routePattern, renderDocument);
  if (documentResult.responseSent) return;
  const { bodyStream, documentRenderPage } = documentResult;
  if (!bodyStream) throw new Error("Pages document render did not produce a body stream");
  onDocumentBody?.(bodyStream);

  // Now that the shell has rendered (and any _document.getInitialProps
  // has injected its tags), collect head HTML.
  const headHTML = getHeadHTML();
  // Head content can legally include arbitrary inline script/style text, so
  // fixed sentinels would be user-collidable and could truncate the extracted
  // block. A per-response UUID keeps the transform markers unambiguous.
  const ssrHeadMarkerId = randomUUID();
  const ssrHeadStartMarker = `<!--VINEXT_SSR_HEAD_START:${ssrHeadMarkerId}-->`;
  const ssrHeadEndMarker = `<!--VINEXT_SSR_HEAD_END:${ssrHeadMarkerId}-->`;
  // Body placeholder used to split the transformed shell for streaming.
  const streamBodyMarker = `<!--VINEXT_STREAM_BODY:${ssrHeadMarkerId}-->`;
  // styled-jsx rules a `_document` render left unreturned go ahead of the
  // root container, as in Next.js. The marker keeps that place while Vite's
  // HTML transforms run, since they may rewrite the container's tag.
  const styledJsxInsertedHTML =
    documentRenderPage.status === "rendered" ? documentRenderPage.styledJsxInsertedHTML : "";
  const rootContainerMarker = styledJsxInsertedHTML
    ? `<!--VINEXT_ROOT_CONTAINER:${ssrHeadMarkerId}-->`
    : "";
  const documentToken = createDocumentPlaceholderToken();
  let tailHeadHTML = getTailHeadHTML?.() ?? "";
  const stylesHTML =
    documentRenderPage.status === "rendered"
      ? documentRenderPage.stylesHTML
      : documentResult.bodyStylesHTML;
  if (stylesHTML) {
    if (tailHeadHTML) tailHeadHTML += "\n  ";
    tailHeadHTML += stylesHTML;
  }

  // Build the document shell with a placeholder for the body
  let shellTemplate: string;
  let documentAssetProps: DocumentAssetProps = {};
  const protectedAssetMarker = `data-vinext-document-asset-props-protected-${randomUUID()}`;
  const protectAssetTags = (html: string): string =>
    markDocumentAssetPropsProtectedTags(html, protectedAssetMarker);
  const applyGeneratedAssetProps = (
    html: string,
    props: DocumentAssetProps,
    scriptOwner: "head" | "next-script",
  ): string =>
    protectAssetTags(
      applyDocumentAssetProps(html, props, {
        configuredCrossOrigin: crossOrigin,
        scriptOwner,
      }),
    );
  if (DocumentComponent) {
    // When the renderPage path already invoked getInitialProps, reuse its
    // resolved props instead of calling it a second time.
    // `skipped` means it was never invoked → fall through to the fast path.
    const docProps =
      documentRenderPage.status === "skipped"
        ? await loadUserDocumentInitialProps(DocumentComponent)
        : documentRenderPage.docProps;
    const docElement = docProps
      ? React.createElement(DocumentComponent, docProps)
      : React.createElement(DocumentComponent);
    // The Document and its `next/document` shims load through the module
    // runner, so its placeholder context must come from the runner too.
    const { withDocumentPlaceholders } = (await runner.import(
      "vinext/document-placeholders",
    )) as typeof import("vinext/shims/document-placeholders");
    const renderedDocument = extractDocumentAssetProps(
      await renderToStringAsync(
        renderToReadableStream,
        withDocumentPlaceholders(docElement, documentToken),
      ),
      documentToken,
    );
    documentAssetProps = renderedDocument.props;
    let docHtml = protectAssetTags(renderedDocument.html);
    const generatedScripts = applyGeneratedAssetProps(
      scripts,
      renderedDocument.props,
      "next-script",
    );
    const generatedAssetHeadHTML = applyGeneratedAssetProps(
      assetHeadHTML,
      renderedDocument.props,
      "next-script",
    );
    docHtml = spliceDocumentHeadClose(
      docHtml,
      documentToken,
      headHTML || fontHeadHTML || generatedAssetHeadHTML || tailHeadHTML
        ? `${ssrHeadStartMarker}${protectAssetTags(headHTML)}${ssrHeadEndMarker}` +
            `  ${protectAssetTags(fontHeadHTML)}\n  ${generatedAssetHeadHTML}\n` +
            `  ${protectAssetTags(tailHeadHTML)}\n`
        : "",
    );
    docHtml = spliceDocumentScripts(docHtml, documentToken, generatedScripts);
    const main = splitDocumentAtMain(docHtml, documentToken);
    shellTemplate =
      insertBeforeRootContainer(main.prefix, rootContainerMarker) + streamBodyMarker + main.suffix;
  } else {
    // charset + viewport are emitted via getSSRHeadHTML() (next/head's
    // defaultHead seeds them with data-next-head=""), matching Next.js's
    // canonical ordering. Don't duplicate them here.
    const generatedScripts = applyGeneratedAssetProps(scripts, {}, "next-script");
    const generatedAssetHeadHTML = applyGeneratedAssetProps(assetHeadHTML, {}, "next-script");
    shellTemplate = `<!DOCTYPE html>
<html>
<head${getDocumentHeadOpenMarker(documentToken)}>
  ${ssrHeadStartMarker}${protectAssetTags(headHTML)}${ssrHeadEndMarker}
  ${protectAssetTags(fontHeadHTML)}
  ${generatedAssetHeadHTML}
  ${protectAssetTags(tailHeadHTML)}
</head>
<body>
  ${rootContainerMarker}<div id="__next">${streamBodyMarker}</div>
  ${generatedScripts}
</body>
</html>`;
  }

  // Apply Vite's HTML transforms (injects HMR client, etc.) on the full
  // shell template, then split at the body marker.
  let transformedShell = await server.transformIndexHtml(toHtmlTransformPath(url), shellTemplate);
  transformedShell = stripDocumentAssetPropsProtectionMarkers(
    applyDocumentAssetProps(transformedShell, documentAssetProps, {
      configuredCrossOrigin: crossOrigin,
      protectedAssetMarker,
      // Vite's dev client is the analogue of Next.js buildManifest.devFiles,
      // which NextScript owns independently of optimized page scripts.
      scriptOwner: "next-script",
    }),
    protectedAssetMarker,
  );
  // Keep collected head tags in the template while Vite transforms it, then
  // move the transformed block ahead of Vite's prepended dev scripts and any
  // custom Document children. This preserves both Vite's HTML transforms and
  // Next.js's canonical charset, viewport, and user-tag ordering.
  const ssrHeadStart = transformedShell.indexOf(ssrHeadStartMarker);
  const ssrHeadEnd = transformedShell.indexOf(ssrHeadEndMarker);
  let transformedHeadHTML = "";
  if (ssrHeadStart !== -1 && ssrHeadEnd > ssrHeadStart) {
    const ssrHeadHTML = transformedShell.slice(
      ssrHeadStart + ssrHeadStartMarker.length,
      ssrHeadEnd,
    );
    // If a transform dropped <Head>'s marker, keep the block where it is.
    const moveToHeadOpen = transformedShell.includes(getDocumentHeadOpenMarker(documentToken));
    if (moveToHeadOpen) transformedHeadHTML = ssrHeadHTML;
    transformedShell =
      transformedShell.slice(0, ssrHeadStart) +
      (moveToHeadOpen ? "" : ssrHeadHTML) +
      transformedShell.slice(ssrHeadEnd + ssrHeadEndMarker.length);
  }
  transformedShell = spliceDocumentHeadOpen(transformedShell, documentToken, transformedHeadHTML);
  const markerIdx = transformedShell.indexOf(streamBodyMarker);
  const prefix = spliceRootContainerMarker(
    transformedShell.slice(0, markerIdx),
    rootContainerMarker,
    styledJsxInsertedHTML,
  );
  const suffix = transformedShell.slice(markerIdx + streamBodyMarker.length);
  const bufferedBody = bufferBodyBeforeHeaders ? await new Response(bodyStream).text() : null;

  // Send headers and start streaming.
  // Set array-valued headers (e.g. Set-Cookie from gSSP) via setHeader()
  // before writeHead(), since writeHead()'s headers object doesn't handle
  // arrays portably. Then writeHead() merges with any setHeader() calls.
  const headers: Record<string, string> = { "Transfer-Encoding": "chunked" };
  if (!preserveExistingContentType || !res.hasHeader("Content-Type")) {
    headers["Content-Type"] = "text/html; charset=utf-8";
  }
  if (extraHeaders) {
    for (const [key, val] of Object.entries(extraHeaders)) {
      if (Array.isArray(val)) {
        res.setHeader(key, val);
      } else {
        headers[key] = val;
      }
    }
  }
  res.writeHead(statusCode ?? res.statusCode, headers);

  // Write the document prefix (head, opening body)
  res.write(prefix);

  if (bufferedBody !== null) {
    res.end(bufferedBody + suffix);
    return;
  }

  // Pipe the React body stream through (Suspense content streams progressively)
  const reader = bodyStream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } finally {
    reader.releaseLock();
  }

  // Write the document suffix (closing tags, scripts)
  res.end(suffix);
}

async function streamPageToResponse(
  ...args: Parameters<typeof streamPageToResponseImpl>
): Promise<void> {
  let bodyStream: ReadableStream<Uint8Array> | undefined;
  try {
    await streamPageToResponseImpl(args[0], args[1], args[2], {
      ...args[3],
      onDocumentBody(stream) {
        bodyStream = stream;
      },
    });
  } catch (error) {
    if (bodyStream && !bodyStream.locked) await bodyStream.cancel(error).catch(() => {});
    throw error;
  }
}

/**
 * Extract locale prefix from a URL path.
 * e.g. /fr/about -> { locale: "fr", url: "/about", hadPrefix: true }
 *      /about    -> { locale: "en", url: "/about", hadPrefix: false } (defaultLocale)
 */
export function extractLocaleFromUrl(
  url: string,
  i18nConfig: NextI18nConfig,
): { locale: string; url: string; hadPrefix: boolean } {
  return extractLocaleFromUrlShared(url, i18nConfig);
}

/**
 * Send Next.js's plain-text 404 for a subresource request (an image, a
 * font...) that reaches router-server.ts's 404 case, instead of rendering the
 * 404 page (`isNonHtmlSecFetchDest()`).
 */
function sendSubresourceNotFound(res: ServerResponse): void {
  res.removeHeader("content-encoding");
  res.removeHeader("content-length");
  res.removeHeader("transfer-encoding");
  res.writeHead(404, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": ISR_NEVER_CACHE_CONTROL,
  });
  res.end("Not Found");
}

/**
 * Check the client graph of the page that answers a 404 (`404`, else
 * `_error`), for a `_next/data` miss that answers without rendering it: no
 * page matches, or the build ID is stale. Next.js answers such a miss without
 * middleware by rendering /404 (router-server.ts `invokeRender`, base-server.ts
 * `handleNextDataRequest()`), which `next dev` compiles first, so its
 * css-global error answers the request, as renderErrorPage() checks for a page
 * miss. With middleware, Next.js answers `{}` before rendering /404.
 */
export async function assertPagesDevNotFoundPageGlobalCssImports(
  server: ViteDevServer,
  pagesDir: string,
  matcher: ValidFileMatcher,
  hasMiddleware: boolean,
  checkGlobalCssImport: PagesDevGlobalCssImportCheck | undefined,
): Promise<void> {
  if (!checkGlobalCssImport || hasMiddleware) return;
  await assertPagesDevGlobalCssImports(
    server,
    [
      findRouteFileWithExts(pagesDir, "_app", matcher),
      findRouteFileWithExts(pagesDir, "404", matcher) ??
        findRouteFileWithExts(pagesDir, "_error", matcher),
    ],
    checkGlobalCssImport,
  );
}

/**
 * Check the client graph of `_app` and the page at `pageFilePath`. `next dev`
 * fails the page's compilation on a css-global error, so none of its code
 * runs and no response of its own answers it.
 */
export async function assertPagesDevPageGlobalCssImports(
  server: ViteDevServer,
  pagesDir: string,
  matcher: ValidFileMatcher,
  pageFilePath: string,
  checkGlobalCssImport: PagesDevGlobalCssImportCheck | undefined,
): Promise<void> {
  if (!checkGlobalCssImport) return;
  await assertPagesDevGlobalCssImports(
    server,
    [findRouteFileWithExts(pagesDir, "_app", matcher), pageFilePath],
    checkGlobalCssImport,
  );
}

/**
 * Create an SSR request handler for the Pages Router.
 *
 * For each request:
 * 1. Match the URL against discovered routes
 * 2. Load the page module via the ModuleRunner
 * 3. Call getServerSideProps/getStaticProps if present
 * 4. Render the component to HTML
 * 5. Wrap in _document shell and send response
 */
export function createSSRHandler(
  server: ViteDevServer,
  runner: ModuleImporter,
  routes: Route[],
  pagesDir: string,
  i18nConfig?: NextI18nConfig | null,
  fileMatcher?: ValidFileMatcher,
  basePath = "",
  trailingSlash = false,
  hasMiddleware = false,
  hasRewrites = false,
  /**
   * Allow-list of OpenTelemetry propagation keys to emit as `<meta>` tags
   * in the SSR head. Sourced from `experimental.clientTraceMetadata` in
   * `next.config`. When undefined or empty, no meta tags are emitted.
   */
  clientTraceMetadata?: readonly string[],
  htmlLimitedBots?: string,
  /**
   * Whether `reactStrictMode: true` is set in next.config. When true, the dev
   * hydration script sets `window.__VINEXT_REACT_STRICT_MODE__` so
   * `wrapWithRouterContext` wraps the tree in `<React.StrictMode>` on the
   * initial hydration and every navigation. Pages Router default is OFF
   * (Next.js: `reactStrictMode === null ? false`), so callers pass
   * `nextConfig?.reactStrictMode === true`.
   */
  reactStrictMode = false,
  /** Next.js `expireTime`, used when formatting terminal GSP responses. */
  expireTime = PAGES_CACHE_ONE_YEAR_SECONDS,
  crossOrigin?: string,
  /** Resolved Pages Router build ID shared with the dev data-route parser. */
  buildId = process.env.__VINEXT_BUILD_ID ?? "development",
  clientMiddlewareMatcher?: unknown,
  classifyPageRoute?: (route: Route) => "static" | "server" | "none",
  /**
   * The owner keys of the fonts a page's document carries, from the modules
   * `_app` and the page reach. null carries every font.
   */
  getFontOwners?: (files: readonly (string | null)[]) => Promise<FontOwners>,
  /**
   * The css-global check, applied to the client graph of `_app`, the page and
   * the client runtime modules before the page's code runs, like `next dev`
   * checks the page it compiles.
   */
  checkGlobalCssImport?: PagesDevGlobalCssImportCheck,
) {
  const matcher = fileMatcher ?? createValidFileMatcher();

  // Page route patterns in Next.js bracket format, sorted by specificity
  // (sortRoutes via pagesRouter). Mirrors the production client entry's
  // `window.__VINEXT_PAGE_PATTERNS__ = Object.keys(pageLoaders)` so the
  // `next/navigation` compat hooks (resolvePagesRoutePatternForPath in
  // shims/router.ts) can resolve a dynamic pattern from a resolved path in
  // dev exactly as they do in production. Without this, dev would fall back
  // to `__NEXT_DATA__.page` only — a dev/prod parity gap.
  const pagePatterns = routes.map((r) => patternToNextFormat(r.pattern));
  const pageLoaders = routes.map((route) => ({
    pattern: patternToNextFormat(route.pattern),
    moduleSource: createPagesDevModuleUrl(server.config.root, route.filePath, "/"),
    dataKind: classifyPageRoute?.(route) ?? "none",
  }));
  const errorFile = findRouteFileWithExts(pagesDir, "_error", matcher);
  pageLoaders.push({
    pattern: "/_error",
    moduleSource: errorFile
      ? createPagesDevModuleUrl(server.config.root, errorFile, "/")
      : "next/error",
    dataKind: "none",
  });

  // Register ALS-backed accessors in the SSR module graph so head and
  // router state are per-request isolated under concurrent load.
  // runner.import() caches internally.
  const _alsRegistration = Promise.all([
    runner.import("vinext/head-state"),
    runner.import("vinext/router-state"),
  ]);
  // Suppress unhandled-rejection if the server closes before the first
  // request (common in tests). Errors still propagate when the first
  // request handler awaits _alsRegistration.
  _alsRegistration.catch(() => {});

  return async (
    req: IncomingMessage,
    res: ServerResponse,
    url: string,
    /** Status code override — propagated from middleware rewrite status. */
    statusCode?: number,
    /**
     * True when the request originated as `/_next/data/<buildId>/<page>.json`.
     * When true the handler emits a `{ pageProps }` JSON envelope instead of
     * rendering the React tree to HTML — matching Next.js' behavior for
     * client-side navigations in the Pages Router.
     */
    isDataReq: boolean = false,
    originalUrl: string = url,
    renderOptions?: {
      /** Patterns of `fallback: false` routes that rejected this path; matching skips them. */
      excludedPatterns?: readonly string[];
      /**
       * Called when a `fallback: false` page rejects the path, before anything
       * is written. Resolves true once routing went on to answer the request.
       */
      resume?: (pattern: string) => Promise<boolean>;
      /**
       * Whether the request had `RSC: 1` before middleware, when
       * middleware's request-header override removed it.
       */
      isRscRequest?: boolean;
      /** A rewrite resolved this /favicon.ico render (see prepareNotFoundPage). */
      resolvedByRewrite?: boolean;
    },
  ): Promise<void> => {
    const noFallbackRoutes = renderOptions?.excludedPatterns?.length
      ? new Set(renderOptions.excludedPatterns)
      : null;
    const isFaviconRequest = new URL(url, "http://vinext.local").pathname === "/favicon.ico";
    const _reqStart = now();
    let _compileEnd: number | undefined;
    let _renderEnd: number | undefined;
    // A `fallback: false` retry continues the request its first pass set up.
    if (!noFallbackRoutes) {
      attachPagesRequestCookies(req);
      res.on("finish", () => {
        const totalMs = now() - _reqStart;
        const compileMs =
          _compileEnd !== undefined ? Math.round(_compileEnd - _reqStart) : undefined;
        // renderMs = time from end of compile to end of stream.
        // _renderEnd is set just after streamPageToResponse resolves.
        const renderMs =
          _renderEnd !== undefined && _compileEnd !== undefined
            ? Math.round(_renderEnd - _compileEnd)
            : undefined;
        logRequest({
          method: req.method ?? "GET",
          url,
          status: res.statusCode,
          totalMs,
          compileMs,
          renderMs,
        });
      });
    }

    // --- i18n: extract locale from URL prefix ---
    let locale: string | undefined;
    let localeStrippedUrl = url;
    let currentDefaultLocale: string | undefined;
    const domainLocales = i18nConfig?.domains;

    if (i18nConfig) {
      const resolved = resolvePagesI18nRequest(
        url,
        i18nConfig,
        req.headers as Record<string, string | string[] | undefined>,
        req.headers.host,
        basePath,
        trailingSlash,
      );
      locale = resolved.locale;
      localeStrippedUrl = resolved.url;
      currentDefaultLocale = resolved.domainLocale?.defaultLocale ?? i18nConfig.defaultLocale;

      if (resolved.redirectUrl) {
        res.writeHead(307, { Location: resolved.redirectUrl });
        res.end();
        return;
      }
    }

    const errorPageContext = {
      basePath,
      buildId,
      clientTraceMetadata,
      pageLoaders,
      hasMiddleware,
      clientMiddlewareMatcher,
      locale: locale ?? currentDefaultLocale,
      locales: i18nConfig?.locales,
      defaultLocale: currentDefaultLocale,
      crossOrigin,
      trailingSlash,
      requestPathname: new URL(originalUrl, "http://vinext.local").pathname,
      checkGlobalCssImport,
    };
    // `next dev` answers an unmatched /favicon.ico, which browsers request on
    // every page load, with an empty 404 instead of building the 404 page
    // (router-server.ts), also once a `fallback: false` page rejected it and
    // routing found nothing else. Returns the context to render the 404 page
    // with, or null once that 404 is sent. Next.js reads its final pathname,
    // which keeps the request's basePath and locale prefix, so with a basePath
    // or i18n the request's own /favicon.ico renders the checked 404 page
    // (isPagesDevOwnFaviconRequest). A rewrite that resolved to /favicon.ico
    // there, from any source, the request's own /favicon.ico included
    // (`resolvedByRewrite`), renders it as before the css-global check,
    // without that check: vinext's resolved URL doesn't tell a rewrite to a
    // bare /favicon.ico, which Next.js answers with the empty 404, from one to
    // a prefixed one.
    const prepareNotFoundPage = (): typeof errorPageContext | null => {
      if (!isFaviconRequest) return errorPageContext;
      if (basePath || i18nConfig) {
        return renderOptions?.resolvedByRewrite !== true &&
          isPagesDevOwnFaviconRequest(
            errorPageContext.requestPathname,
            basePath,
            i18nConfig?.locales,
          )
          ? errorPageContext
          : { ...errorPageContext, checkGlobalCssImport: undefined };
      }
      res.setHeader("Cache-Control", ISR_NEVER_CACHE_CONTROL);
      res.statusCode = 404;
      res.end("");
      return null;
    };

    const match = noFallbackRoutes
      ? matchRouteWithTrieRawPathnameExcluding(localeStrippedUrl, routes, noFallbackRoutes)
      : matchRoute(localeStrippedUrl, routes);

    if (!match) {
      // A subresource (an image, a font...) can't display the 404 page, so it
      // gets the plain-text 404 without rendering it, as in Next.js's
      // router-server.ts `isNonHtmlSecFetchDest()` check, which runs before
      // its `_next/data` miss response too.
      if (isNonHtmlSubresourceRequest(req.method, req.headers["sec-fetch-dest"])) {
        sendSubresourceNotFound(res);
        return;
      }
      if (isDataReq) {
        await assertPagesDevNotFoundPageGlobalCssImports(
          server,
          pagesDir,
          matcher,
          hasMiddleware,
          checkGlobalCssImport,
        );
        // A data miss is a JSON 404, which the client router answers with a
        // hard navigation. With middleware, Next.js's router-server.ts
        // `invokeRender` answers it with `{}` and the requested matched path
        // before any page renders; without, it renders /404.
        // Mirror Next.js pages-handler.ts: set x-nextjs-deployment-id on
        // `_next/data` notFound exits for deployment-skew protection. Fixes #1829.
        const deploymentId = process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
        const notFoundHeaders: Record<string, string> = { "Content-Type": "application/json" };
        // Next.js's router-server.ts sets its never-cache 404 policy for this
        // miss. With middleware it then answers the soft miss before any page
        // renders; without, it renders /404, which pages-handler.ts sends with
        // the development `no-store`, or the private draft-mode policy under a
        // valid preview.
        if (hasMiddleware) {
          notFoundHeaders["x-nextjs-matched-path"] =
            `${locale ? `/${locale}` : ""}${localeStrippedUrl}`;
          notFoundHeaders["Cache-Control"] = ISR_NEVER_CACHE_CONTROL;
        } else {
          notFoundHeaders["Cache-Control"] = devPagesErrorCacheControl(req);
        }
        if (deploymentId) notFoundHeaders[NEXTJS_DEPLOYMENT_ID_HEADER] = deploymentId;
        res.writeHead(404, notFoundHeaders);
        res.end("{}");
        return;
      }
      const notFoundPageContext = prepareNotFoundPage();
      if (!notFoundPageContext) return;
      // No route matched — try to render custom 404 page
      const requestContext = createRequestContext({
        isOnDemandRevalidate: isOnDemandRevalidateRequest(req.headers[PRERENDER_REVALIDATE_HEADER]),
      });
      const closeRequest = () => void closeAfterResponse(requestContext);
      res.on("finish", closeRequest);
      res.on("close", closeRequest);
      await runWithRequestContext(requestContext, async () => {
        await _alsRegistration;
        try {
          await renderErrorPage(
            server,
            runner,
            req,
            res,
            url,
            pagesDir,
            404,
            undefined,
            matcher,
            undefined,
            reactStrictMode,
            notFoundPageContext,
          );
        } catch (fallbackErr) {
          // base-server.ts answers a failed error page with a 500 sent through
          // `pipe()`, whose development branch sends `no-store`. The error
          // still goes on to Vite's error page, the development error UI.
          if (!res.headersSent) res.setHeader("Cache-Control", DEV_PAGES_CACHE_CONTROL);
          throw fallbackErr;
        }
      });
      return;
    }

    const { route, params } = match;
    // Like Next.js (base-server.ts, then the route module's `prepare`), decide
    // the data request's matched path before the page renders, and before a
    // direct /404 or /500 request gets its status: a status getServerSideProps
    // sets, a notFound or a failed render keeps it.
    if (isDataReq && (statusCode ?? res.statusCode) === 200) {
      // Like Next.js's removeTrailingSlash, a locale root is `/fr`, not `/fr/`.
      const routePathname = patternToNextFormat(route.pattern);
      res.setHeader(
        "x-nextjs-matched-path",
        locale
          ? routePathname === "/"
            ? `/${locale}`
            : `/${locale}${routePathname}`
          : routePathname,
      );
    }
    // Like Next.js base-server.ts, a direct /404 or /500 page request answers
    // with that status. Next exempts only /404 data requests, and only for a
    // page with data methods (decided once the page module loads, below). As
    // in the prod handler, a middleware rewrite status wins.
    if (statusCode === undefined) {
      if (route.pattern === "/404" && !isDataReq) res.statusCode = 404;
      else if (route.pattern === "/500") res.statusCode = 500;
    }
    // Implements the Next.js `req.url` contract: data-fetching methods observe
    // the original request URL. For ordinary page requests this defaults to
    // `url`, so the assignment is a no-op.
    req.url = originalUrl;
    const parsedResolvedUrl = new URL(localeStrippedUrl, "http://vinext.local");
    const originalRequestSearch = new URL(originalUrl, "http://vinext.local").search;
    const gsspResolvedUrl = parsedResolvedUrl.pathname + originalRequestSearch;
    let requestAsPath = isDataReq
      ? gsspResolvedUrl
      : i18nConfig
        ? extractLocaleFromUrlShared(originalUrl, i18nConfig, locale).url
        : originalUrl;
    // Next.js exposes `params: null` to data-fetching contexts (gSSP, gSP) on
    // non-dynamic routes — see render.tsx's `...(pageIsDynamic ? { params } : undefined)`.
    // Internal use (query merging, _app router context) keeps the matched
    // object since those expect a record shape, not null.
    const userFacingParams: Record<string, string | string[]> | null = route.isDynamic
      ? params
      : null;
    let query = mergeRouteParamsIntoQuery(parseQuery(url), params);
    // Wrap the entire request in a single unified AsyncLocalStorage scope.
    // An authorized res.revalidate() request skips data cache reads, as in
    // Next.js.
    const requestContext = createRequestContext({
      isOnDemandRevalidate: isOnDemandRevalidateRequest(req.headers[PRERENDER_REVALIDATE_HEADER]),
    });
    let isStaticPropsRender = false;
    // The page's runtime, which an error page rendered for it keeps, as in
    // Next.js's edge entry (`build/templates/edge-ssr.ts`).
    let isEdgeRuntimeRender = false;
    const closeRequest = () => void closeAfterResponse(requestContext);
    res.on("finish", closeRequest);
    res.on("close", closeRequest);
    return runWithRequestContext(requestContext, async () => {
      ensureFetchPatch();
      try {
        await _alsRegistration;

        // `next dev` fails the page's compilation on a css-global error, so
        // none of its code runs and no data request, redirect or notFound
        // answers it: check the page's client graph before loading it. With
        // middleware, a `_next/data` request for /404 gets `{}` before
        // `next dev` compiles /404 (router-server.ts `invokeRender`).
        if (!(isDataReq && hasMiddleware && route.pattern === "/404")) {
          await assertPagesDevPageGlobalCssImports(
            server,
            pagesDir,
            matcher,
            route.filePath,
            checkGlobalCssImport,
          );
        }

        // Resolve the Pages Router shim now; the SSR navigation context is
        // published below (after the page/_app modules load) in a single call
        // that includes `navigationIsReady` — computed from the loaded modules'
        // data-fetching exports. Publishing a partial context here first would
        // be dead work and could expose `navigationIsReady: undefined` (→ true)
        // to any module-eval that reads it, diverging from the prod handler
        // which always sets readiness before rendering.
        const routerShim = await importModule(runner, "next/router");

        // Set per-request i18n context for Link component locale
        // prop support during SSR.  Use runner.import to set it on
        // the SSR environment's module instance (same pattern as
        // setSSRContext above).
        if (i18nConfig) {
          // Register ALS-backed i18n accessors in the SSR module graph so
          // next/link and other SSR imports read from the unified store.
          await runner.import("vinext/i18n-state");
          const i18nCtx = await importModule(runner, "vinext/i18n-context");
          if (typeof i18nCtx.setI18nContext === "function") {
            i18nCtx.setI18nContext({
              locale: locale ?? currentDefaultLocale,
              locales: i18nConfig.locales,
              defaultLocale: currentDefaultLocale,
              domainLocales,
              hostname: req.headers.host?.split(":", 1)[0],
            });
          }
        }

        // Match Next.js loadComponents: resolve the page, _app, and _document
        // beneath one findPageComponents span before data methods run.
        const { pageModule, AppComponent, appFilePath, DocumentComponent } =
          await traceFindPageComponents(route.pattern, async () => {
            const pageModule = await importModule(runner, route.filePath);
            const appFilePath = findRouteFileWithExts(pagesDir, "_app", matcher);
            const appModule = appFilePath ? await importModule(runner, appFilePath) : null;
            const docFilePath = findRouteFileWithExts(pagesDir, "_document", matcher);
            const docModule = docFilePath
              ? ((await runner.import(docFilePath)) as Record<string, unknown>)
              : null;
            return {
              pageModule,
              // oxlint-disable-next-line typescript/no-explicit-any
              AppComponent: (appModule?.default ?? null) as any,
              appFilePath,
              // oxlint-disable-next-line typescript/no-explicit-any
              DocumentComponent: (docModule?.default ?? null) as any,
            };
          });
        // As in the prod handler and Next.js base-server.ts, a /404 render for
        // a subresource (an image, a font...) gets the plain-text 404. Next.js
        // loads the page first (findPageComponents) and skips only its render.
        if (
          route.pattern === "/404" &&
          isPages404SubresourceRequest(
            req.method,
            req.headers["sec-fetch-dest"],
            renderOptions?.isRscRequest ?? req.headers.rsc === "1",
            isDataReq &&
              (typeof pageModule.getStaticProps === "function" ||
                typeof pageModule.getServerSideProps === "function"),
          )
        ) {
          sendSubresourceNotFound(res);
          return;
        }
        isEdgeRuntimeRender = isEdgeRuntimePage(pageModule);
        // Next.js's `isNextDataRequest` needs getStaticProps or
        // getServerSideProps (base-server.ts), so a data request for a /404
        // page without them still gets the direct /404 render's status.
        // The status is chosen when the data response is written, after
        // getServerSideProps may have set one. An RSC request is exempt
        // (base-server.ts `!isRSCRequest`).
        const isPages404DataRender =
          route.pattern === "/404" &&
          typeof pageModule.getStaticProps !== "function" &&
          typeof pageModule.getServerSideProps !== "function" &&
          !(renderOptions?.isRscRequest ?? req.headers.rsc === "1");
        isStaticPropsRender =
          typeof pageModule.getStaticProps === "function" &&
          typeof pageModule.getServerSideProps !== "function";
        if (isStaticPropsRender) {
          // Match Next.js's Pages handler: getStaticProps renders receive only
          // route params and a resolved asPath without request search state.
          query = mergeRouteParamsIntoQuery({}, params);
          const routePattern = patternToNextFormat(route.pattern);
          requestAsPath =
            routePattern === "/404" || routePattern === "/500"
              ? resolvePagesStatusPageRenderPath(
                  routePattern,
                  trailingSlash,
                  errorPageContext.requestPathname,
                )
              : localeStrippedUrl.split("?")[0];
        }
        const supportsPreview =
          typeof pageModule.getStaticProps === "function" ||
          typeof pageModule.getServerSideProps === "function";
        const requestPreview = supportsPreview
          ? getPagesPreviewState(req.headers.cookie, {
              isOnDemandRevalidate: isOnDemandRevalidateRequest(
                req.headers[PRERENDER_REVALIDATE_HEADER],
              ),
            })
          : ({ data: false, shouldClear: false } satisfies PagesPreviewState);
        const requestPreviewData = requestPreview.data;
        // Next.js derives draft mode from the request alone (route-module.ts
        // `isDraftMode`), whatever data methods the page has, and skips the
        // getStaticPaths admission gate below for it (pages-handler.ts
        // `hasStaticPaths && !isDraftMode`). A page without either props
        // method (getStaticPaths alone) then reaches the render's usage error.
        // An edge page keeps its previous behaviour here (no draft mode).
        // Next.js never runs this gate for one: next-server.ts
        // `renderPageComponent` runs edge pages before base-server.ts's dev
        // getStaticPaths block.
        const isDraftModeRequest = supportsPreview
          ? requestPreviewData !== false
          : !isEdgeRuntimeRender &&
            getPagesPreviewState(req.headers.cookie, {
              isOnDemandRevalidate: isOnDemandRevalidateRequest(
                req.headers[PRERENDER_REVALIDATE_HEADER],
              ),
            }).data !== false;
        setCurrentFetchDraftMode(requestPreviewData !== false);
        const pagesNextData = {
          ...buildPagesReadinessNextData({
            pageModule,
            appComponent: AppComponent,
            hasRewrites,
          }),
          ...(requestPreviewData === false ? {} : { isPreview: true as const }),
        };
        // Next.js's ServerRouter is never ready during an SSG render. Keep
        // this independent of the triggering request query because ISR output
        // is shared by pathname; the client still publishes its live URL state
        // after hydration. See packages/next/src/server/render.tsx.
        const navigationIsReady = isStaticPropsRender
          ? false
          : typeof routerShim.getPagesNavigationIsReadyFromSerializedState === "function"
            ? routerShim.getPagesNavigationIsReadyFromSerializedState(
                patternToNextFormat(route.pattern),
                new URL(url, "http://_").search,
                pagesNextData,
              )
            : true;
        if (typeof routerShim.setSSRContext === "function") {
          routerShim.setSSRContext({
            pathname: patternToNextFormat(route.pattern),
            query,
            asPath: requestAsPath,
            navigationIsReady,
            nextData: pagesNextData,
            locale: locale ?? currentDefaultLocale,
            locales: i18nConfig?.locales,
            defaultLocale: currentDefaultLocale,
            domainLocales,
            isPreview: requestPreviewData !== false,
          });
        }
        // Mark end of compile phase: everything from here is rendering.
        _compileEnd = now();

        // Get the page component (default export)
        const PageComponent = pageModule.default;
        if (!PageComponent) {
          console.error(`[vinext] Page ${route.filePath} has no default export`);
          res.statusCode = 500;
          // Next.js's render.tsx throws for a page without a component, and
          // the error document goes out with the development policy.
          res.setHeader("Cache-Control", devPagesErrorCacheControl(req));
          res.end("Page has no default export");
          return;
        }

        // Refs #1463: reject non-GET/HEAD methods on static (no
        // getServerSideProps) Pages routes with 405 + Allow: GET, HEAD.
        // Skip for error/status pages (/_error, /404, /500), data requests
        // (those go through the JSON envelope path), and renders that are
        // already a status-override (e.g. middleware-set 404). Mirrors
        // Next.js's base-server.ts L2277 carve-outs.
        //
        // A page with getStaticPaths but no getStaticProps never gets that
        // 405: Next.js answers it only for a getStaticProps page (base-server.ts
        // `isSSG`), so the request reaches getStaticPaths below and then the
        // render's usage error (render.tsx), for any method.
        {
          const routePattern = patternToNextFormat(route.pattern);
          if (
            !(pageModule.getStaticPaths && !pageModule.getStaticProps) &&
            !isDataReq &&
            routePattern !== "/_error" &&
            routePattern !== "/404" &&
            routePattern !== "/500" &&
            statusCode === undefined
          ) {
            const methodResponse = resolvePagesPageMethodResponse({
              hasGetServerSideProps: typeof pageModule.getServerSideProps === "function",
              method: req.method ?? "GET",
            });
            if (methodResponse) {
              res.statusCode = methodResponse.status;
              const allow = methodResponse.headers.get("allow");
              if (allow) res.setHeader("Allow", allow);
              res.setHeader("Content-Type", "text/plain;charset=UTF-8");
              res.end(await methodResponse.text());
              return;
            }
          }
        }

        // Collect page props via data fetching methods
        let pageProps: Record<string, unknown> = {};
        let renderProps: Record<string, unknown> = { pageProps };
        if (requestPreviewData !== false) renderProps.__N_PREVIEW = true;
        let isOnDemandRevalidate = false;
        let staticPropsRevalidateSeconds: number | false = false;
        // Set when `getStaticPaths: { fallback: true }` is configured and the
        // requested path is NOT in the pre-rendered list. Triggers the loading
        // shell render below: `getStaticProps`/`getServerSideProps` are skipped
        // and `useRouter().isFallback === true`, matching Next.js render.tsx.
        let isFallbackRender = false;

        // Handle getStaticPaths for dynamic routes: validate the path,
        // respect `fallback: false` (return 404 for unlisted paths), and
        // render the loading shell for unlisted paths under `fallback: true`.
        // Next.js dev calls any truthy export (base-server.ts), so one that
        // isn't a function fails the request. An edge page never reaches that
        // call (next-server.ts `renderPageComponent` runs it as an edge
        // function first), so it keeps its previous behaviour: only a function
        // is called.
        if (
          pageModule.getStaticPaths &&
          route.isDynamic &&
          (!isEdgeRuntimeRender || typeof pageModule.getStaticPaths === "function")
        ) {
          const pathsResult = await callPagesStaticPaths<
            { fallback?: boolean | "blocking"; paths?: PagesStaticPathsEntry[] } | undefined
          >(pageModule.getStaticPaths, {
            locales: i18nConfig?.locales ?? [],
            defaultLocale: i18nConfig?.defaultLocale ?? "",
          });
          const fallback = pathsResult?.fallback ?? false;

          const paths: PagesStaticPathsEntry[] = pathsResult?.paths ?? [];
          const routePattern = patternToNextFormat(route.pattern);
          const routeParams = getPagesRouteParams(routePattern);
          const isValidPath = paths.some((pathEntry) =>
            matchesPagesStaticPath(pathEntry, params, routeParams, localeStrippedUrl, {
              locale,
              locales: i18nConfig?.locales,
              defaultLocale: i18nConfig?.defaultLocale,
            }),
          );

          if (fallback === false && !isValidPath && !isDraftModeRequest) {
            // Next.js throws `NoFallbackError` here and routes the request on
            // to the next matching route (router-server.ts). This page's 404
            // answers only when the request pipeline finds none.
            if (await renderOptions?.resume?.(route.pattern)) return;
            // Nothing else answers, so Next.js reaches router-server.ts's 404
            // case, where a subresource gets the plain-text 404.
            if (isNonHtmlSubresourceRequest(req.method, req.headers["sec-fetch-dest"])) {
              sendSubresourceNotFound(res);
              return;
            }
            if (isDataReq) {
              await assertPagesDevNotFoundPageGlobalCssImports(
                server,
                pagesDir,
                matcher,
                hasMiddleware,
                checkGlobalCssImport,
              );
              // Data requests get Next.js's canonical notFound JSON so the
              // client router can render the 404 route without parsing HTML.
              // Mirror Next.js pages-handler.ts: set x-nextjs-deployment-id on
              // `_next/data` notFound exits for deployment-skew protection. Fixes #1829.
              const deploymentId =
                process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
              const notFoundHeaders: Record<string, string> = {
                "Content-Type": "application/json",
                // router-server.ts's 404 case sets its never-cache policy, then
                // answers a data request with the middleware soft miss, or
                // renders /404, which the development server sends with
                // `no-store` (or the draft-mode policy).
                "Cache-Control": hasMiddleware
                  ? ISR_NEVER_CACHE_CONTROL
                  : devPagesErrorCacheControl(req),
              };
              if (deploymentId) notFoundHeaders[NEXTJS_DEPLOYMENT_ID_HEADER] = deploymentId;
              res.writeHead(404, notFoundHeaders);
              res.end('{"notFound":true}');
              return;
            }
            const notFoundPageContext = prepareNotFoundPage();
            if (!notFoundPageContext) return;
            await renderErrorPage(
              server,
              runner,
              req,
              res,
              url,
              pagesDir,
              404,
              routerShim.wrapWithRouterContext,
              matcher,
              undefined,
              reactStrictMode,
              notFoundPageContext,
            );
            return;
          }

          // Render the loading shell for `fallback: true` when the path
          // wasn't pre-rendered. Data requests still resolve real props so
          // the client can swap in after the shell ships.
          const userAgentHeader = req.headers["user-agent"];
          const userAgent = Array.isArray(userAgentHeader) ? userAgentHeader[0] : userAgentHeader;
          const isBotRequest = !!userAgent && isBotUserAgent(userAgent, htmlLimitedBots);
          if (
            fallback === true &&
            !isValidPath &&
            !isDataReq &&
            !isBotRequest &&
            !isDraftModeRequest
          ) {
            // Next.js never reads the Pages response cache in development, so
            // an unlisted fallback:true HTML request always renders the
            // fallback shell. The matching data request performs the real GSP
            // render independently.
            isFallbackRender = true;
            if (isFallbackRender && typeof routerShim.setSSRContext === "function") {
              routerShim.setSSRContext({
                pathname: patternToNextFormat(route.pattern),
                query: {},
                asPath: patternToNextFormat(route.pattern),
                navigationIsReady: false,
                locale: locale ?? currentDefaultLocale,
                locales: i18nConfig?.locales,
                defaultLocale: currentDefaultLocale,
                domainLocales,
                isFallback: true,
              });
            }
          }
        }

        // The render's data-method checks (render.tsx). Next.js dev calls a
        // dynamic page's getStaticPaths before rendering, even without
        // getStaticProps, so an unlisted `fallback: false` path 404s above
        // first (base-server.ts, pages-handler.ts `NoFallbackError`), unless
        // the request is in draft mode. An edge page never throws them on
        // request (`rendersPagesStaticPathsUsageCheck`).
        if (rendersPagesStaticPathsUsageCheck(pageModule, isEdgeRuntimeRender, false)) {
          assertPagesStaticPathsUsage(
            pageModule,
            patternToNextFormat(route.pattern),
            route.isDynamic,
          );
        }

        // Headers set by getServerSideProps for explicit forwarding to
        // streamPageToResponse. Without this, they survive only through
        // Node.js writeHead() implicitly merging setHeader() calls, which
        // would silently break if streamPageToResponse is refactored.
        const gsspExtraHeaders: Record<string, string | string[]> = {};

        const hasAppGetInitialProps = hasPagesGetInitialProps(AppComponent);
        // The render's styled-jsx registry, as Next.js's `jsxStyleRegistry`:
        // the `AppTree` that `_app.getInitialProps` renders registers in it too.
        let styleRegistry: PagesStyleRegistry | null | undefined;
        const getStyleRegistry = async () =>
          (styleRegistry ??= createPagesStyleRegistry(await loadPagesDevStyledJsx(runner)));

        // Thin glue over loadDevAppInitialProps: build the React AppTree closure,
        // delegate the decision to the tested helper, and apply the result.
        // Returns true when the App ended the response (caller must stop).
        async function loadAppInitialProps(): Promise<boolean> {
          if (!hasAppGetInitialProps) {
            return false;
          }
          const { React } = await loadPagesDevReact(runner);
          const appStyleRegistry = await getStyleRegistry();
          const appResult = await loadDevAppInitialProps({
            appComponent: AppComponent,
            appTree: (appTreeProps: Record<string, unknown>) => {
              const appTree = React.createElement(AppComponent, {
                ...appTreeProps,
                Component: PageComponent,
                router: routerShim.default,
              });
              const tree =
                typeof routerShim.wrapWithRouterContext === "function"
                  ? routerShim.wrapWithRouterContext(appTree)
                  : appTree;
              return appStyleRegistry?.wrap(tree) ?? tree;
            },
            component: PageComponent,
            req,
            res,
            pathname: patternToNextFormat(route.pattern),
            query,
            asPath: requestAsPath,
            router: routerShim.default,
            locale: locale ?? currentDefaultLocale,
            locales: i18nConfig?.locales,
            defaultLocale: currentDefaultLocale,
          });

          if (appResult.kind === "response-sent") {
            return true;
          }
          if (appResult.kind === "render") {
            pageProps = appResult.pageProps;
            renderProps = appResult.renderProps;
            if (requestPreviewData !== false) renderProps.__N_PREVIEW = true;
          }
          return false;
        }

        if (typeof pageModule.getServerSideProps === "function" && !isFallbackRender) {
          if (await loadAppInitialProps()) {
            return;
          }
          renderProps = { ...renderProps, __N_SSP: true };
          // Snapshot existing headers so we can detect what gSSP adds.
          const headersBeforeGSSP = new Set(Object.keys(res.getHeaders()));
          const previewData = requestPreviewData;
          const previewContext =
            previewData === false
              ? {}
              : {
                  draftMode: true as const,
                  preview: true as const,
                  previewData,
                };

          const context = {
            params: userFacingParams,
            req,
            res,
            query,
            resolvedUrl: gsspResolvedUrl,
            locale: locale ?? currentDefaultLocale,
            locales: i18nConfig?.locales,
            defaultLocale: currentDefaultLocale,
            ...previewContext,
          };
          const result = await tracePagesData("getServerSideProps", route.pattern, () =>
            pageModule.getServerSideProps!(context),
          );
          // If gSSP called res.end() directly (short-circuit pattern),
          // the response is already sent. Do not continue rendering.
          // Note: middleware headers are already on `res` (middleware runs
          // before this handler in the connect chain), so they are included
          // in the short-circuited response. The prod path achieves the same
          // result via the worker entry merging middleware headers after
          // renderPage() returns.
          if (res.writableEnded) {
            return;
          }
          if (result && "props" in result) {
            // Next.js explicitly supports a Promise value for `props`. Await
            // it before serialising; otherwise pageProps would be a Promise
            // and the rendered page would receive empty props. See
            // packages/next/src/server/render.tsx (deferredContent).
            pageProps = mergePagesDataProps(
              renderProps.pageProps,
              await Promise.resolve(result.props),
            );
            renderProps = { ...renderProps, pageProps };
          }
          if (result && "redirect" in result) {
            writeGsspRedirect(res, result.redirect, isDataReq, renderProps, {
              basePath,
              method: "getServerSideProps",
              routeUrl: url,
              // Next.js ends a data redirect on the same res getServerSideProps
              // wrote, so a status it set there is kept. A middleware rewrite
              // status wins, as in production.
              dataStatus: statusCode ?? res.statusCode,
            });
            return;
          }
          if (result && "notFound" in result && result.notFound) {
            applyDevPagesPreviewResponse(res, requestPreview);
            if (isDataReq) {
              // Mirror Next.js pages-handler.ts: set x-nextjs-deployment-id on
              // `_next/data` notFound exits for deployment-skew protection. Fixes #1829.
              const deploymentId =
                process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
              stripDevPagesNotFoundFramingHeaders(res);
              if (!res.hasHeader("Content-Type")) {
                res.setHeader("Content-Type", "application/json");
              }
              // Same getServerSideProps `revalidate: 0` default as the redirect.
              if (!res.getHeader("Cache-Control")) {
                res.setHeader("Cache-Control", ISR_NEVER_CACHE_CONTROL);
              }
              if (deploymentId && !res.hasHeader(NEXTJS_DEPLOYMENT_ID_HEADER)) {
                res.setHeader(NEXTJS_DEPLOYMENT_ID_HEADER, deploymentId);
              }
              res.writeHead(404);
              res.end('{"notFound":true}');
              return;
            }
            // Next.js sets the gSSP `revalidate: 0` default before render404(),
            // so a 404 render that ends early or throws still carries it.
            if (!res.getHeader("Cache-Control")) {
              res.setHeader("Cache-Control", ISR_NEVER_CACHE_CONTROL);
            }
            await renderErrorPage(
              server,
              runner,
              req,
              res,
              url,
              pagesDir,
              404,
              routerShim.wrapWithRouterContext,
              undefined,
              undefined,
              reactStrictMode,
              {
                ...errorPageContext,
                notFoundSrcPage: patternToNextFormat(route.pattern),
                cacheControl: devPagesNotFoundCacheControl(requestPreview),
                // Next.js answers notFound with render404(), which loads the
                // 404 page and then reaches the base-server.ts `is404Page`
                // check a direct /404 request does, so a subresource gets the
                // plain-text 404 over the headers already set.
                subresourceNotFound: isPages404SubresourceRequest(
                  req.method,
                  req.headers["sec-fetch-dest"],
                  renderOptions?.isRscRequest ?? req.headers.rsc === "1",
                  false,
                ),
              },
            );
            return;
          }
          // Validate that gSSP returned JSON-serializable props. Mirrors
          // Next.js render.tsx (`isSerializableProps(pathname, "getServerSideProps", data.props)`,
          // gated on `!metadata.isRedirect && !metadata.isNotFound` — both
          // short-circuit above). Without this, returning `{ props: { date: new Date() } }`
          // renders an empty page instead of a clear error. The throw is caught
          // by the outer try/catch which renders the 500 page. Tracked in
          // vinext#1478.
          if (result && "props" in result) {
            isSerializableProps(
              patternToNextFormat(route.pattern),
              "getServerSideProps",
              pageProps,
            );
          }
          // Preserve any status code set by gSSP (e.g. res.statusCode = 201).
          // This takes precedence over the default 200 but not over middleware status.
          if (!statusCode && res.statusCode !== 200) {
            statusCode = res.statusCode;
          }

          // Capture headers newly set by gSSP and forward them explicitly.
          // Remove from `res` to prevent duplication when writeHead() merges.
          const headersAfterGSSP = res.getHeaders();
          for (const [key, val] of Object.entries(headersAfterGSSP)) {
            if (headersBeforeGSSP.has(key) || val == null) continue;
            res.removeHeader(key);
            if (Array.isArray(val)) {
              gsspExtraHeaders[key] = val.map(String);
            } else {
              gsspExtraHeaders[key] = String(val);
            }
          }

          // Default Cache-Control for getServerSideProps responses, matching
          // Next.js's pages-handler.ts (revalidate: 0 → getCacheControlHeader).
          // Skip when gSSP already set one via res.setHeader (case-insensitive)
          // or when ISR is layered on top below — that branch overwrites this
          // default with the ISR cache-control. Fixes #1461.
          const hasUserCacheControl = Object.keys(gsspExtraHeaders).some(
            (k) => k.toLowerCase() === "cache-control",
          );
          if (!hasUserCacheControl) {
            gsspExtraHeaders["Cache-Control"] = ISR_NEVER_CACHE_CONTROL;
          }
        }
        const responseHeaders = typeof res.getHeaders === "function" ? res.getHeaders() : undefined;
        const scriptNonce = getScriptNonceFromNodeHeaderSources(req.headers, responseHeaders);

        if (typeof pageModule.getStaticProps === "function" && !isFallbackRender) {
          // An authenticated res.revalidate() request executes GSP once with the
          // on-demand reason, but Pages response entries are never read or
          // written in development. Ordinary requests independently rerun GSP
          // with the stale reason.
          isOnDemandRevalidate = isOnDemandRevalidateRequest(
            req.headers[PRERENDER_REVALIDATE_HEADER],
          );
          if (
            isOnDemandRevalidate &&
            req.headers[PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER] !== undefined
          ) {
            // Dev has no generated Pages response entries, so onlyGenerated is
            // always a successful no-op.
            res.writeHead(404, { [NEXTJS_CACHE_HEADER]: "REVALIDATED" });
            res.end("This page could not be found");
            return;
          }

          const previewData = requestPreviewData;
          const previewContext =
            previewData === false
              ? {}
              : {
                  draftMode: true as const,
                  preview: true as const,
                  previewData,
                };
          const context = {
            params: userFacingParams,
            locale: locale ?? currentDefaultLocale,
            locales: i18nConfig?.locales,
            defaultLocale: currentDefaultLocale,
            revalidateReason: (isOnDemandRevalidate ? "on-demand" : "stale") as
              | "on-demand"
              | "stale",
            ...previewContext,
          };

          if (await loadAppInitialProps()) {
            return;
          }

          const result = await tracePagesData("getStaticProps", route.pattern, () =>
            pageModule.getStaticProps!(context),
          );
          const routePattern = patternToNextFormat(route.pattern);
          assertPages404DoesNotReturnNotFound(routePattern, result);
          if (result) {
            staticPropsRevalidateSeconds = resolvePagesRevalidateSeconds(result, routePattern);
          }

          if (result && "props" in result) {
            pageProps = mergePagesDataProps(
              renderProps.pageProps,
              await Promise.resolve(result.props),
            );
            renderProps = { ...renderProps, pageProps };
          }

          if (result && "redirect" in result) {
            if (previewData === false) {
              resolvePagesRedirect(result.redirect, {
                method: "getStaticProps",
                routeUrl: url,
                sanitizeDestination,
              });
            }
            applyDevPagesCacheHeaders(
              res,
              isOnDemandRevalidate ? "REVALIDATED" : "HIT",
              buildDevPagesTerminalCacheControl(staticPropsRevalidateSeconds, expireTime),
            );
            writeGsspRedirect(res, result.redirect, isDataReq, renderProps, {
              basePath,
              method: "getStaticProps",
              routeUrl: url,
            });
            return;
          }

          if (result && "notFound" in result && result.notFound) {
            applyDevPagesCacheHeaders(
              res,
              isOnDemandRevalidate ? "REVALIDATED" : "HIT",
              isDataReq
                ? buildDevPagesTerminalCacheControl(staticPropsRevalidateSeconds, expireTime)
                : DEV_PAGES_CACHE_CONTROL,
            );
            applyDevPagesPreviewResponse(res, requestPreview);
            if (isDataReq) {
              const deploymentId =
                process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
              const notFoundHeaders: Record<string, string> = {
                "Content-Type": "application/json",
              };
              if (deploymentId) {
                notFoundHeaders[NEXTJS_DEPLOYMENT_ID_HEADER] = deploymentId;
              }
              res.writeHead(404, notFoundHeaders);
              res.end('{"notFound":true}');
              return;
            }
            await renderErrorPage(
              server,
              runner,
              req,
              res,
              url,
              pagesDir,
              404,
              routerShim.wrapWithRouterContext,
              undefined,
              undefined,
              reactStrictMode,
              {
                ...errorPageContext,
                notFoundSrcPage: patternToNextFormat(route.pattern),
                cacheControl: devPagesNotFoundCacheControl(requestPreview),
                // Next.js answers notFound with render404(), which loads the
                // 404 page and then reaches the base-server.ts `is404Page`
                // check a direct /404 request does, so a subresource gets the
                // plain-text 404 over the headers already set.
                subresourceNotFound: isPages404SubresourceRequest(
                  req.method,
                  req.headers["sec-fetch-dest"],
                  renderOptions?.isRscRequest ?? req.headers.rsc === "1",
                  false,
                ),
              },
            );
            return;
          }

          if (result && "props" in result) {
            isSerializableProps(routePattern, "getStaticProps", pageProps);
          }
        }

        if (
          typeof pageModule.getServerSideProps !== "function" &&
          typeof pageModule.getStaticProps !== "function" &&
          hasAppGetInitialProps
        ) {
          if (await loadAppInitialProps()) {
            return;
          }
        }

        if (
          typeof pageModule.getServerSideProps !== "function" &&
          typeof pageModule.getStaticProps !== "function" &&
          !hasAppGetInitialProps
        ) {
          const initialProps = await loadPagesGetInitialProps(PageComponent, {
            req,
            res,
            pathname: patternToNextFormat(route.pattern),
            query,
            asPath: requestAsPath,
            locale: locale ?? currentDefaultLocale,
            locales: i18nConfig?.locales,
            defaultLocale: currentDefaultLocale,
          });

          if (res.headersSent || res.writableEnded) {
            return;
          }

          if (initialProps) {
            pageProps = { ...pageProps, ...initialProps };
            renderProps = { ...renderProps, pageProps };
          }
        }

        // ── _next/data JSON envelope short-circuit (dev) ──────────────
        // Client-side navigations fetch /_next/data/<buildId>/<page>.json and
        // expect the full Pages props object as JSON. We have renderProps; skip the React
        // tree render and the _document shell entirely. Headers set on `res`
        // by getServerSideProps (cookies, status codes, etc.) are preserved
        // because we already let gSSP mutate `res` above. `/500` answers its
        // HTML document instead, as in Next.js.
        if (isDataReq && route.pattern !== "/500") {
          const dataHeaders: Record<string, string | string[] | number> = {
            "Content-Type": "application/json",
          };
          if (typeof pageModule.getStaticProps === "function") {
            dataHeaders["Cache-Control"] = DEV_PAGES_CACHE_CONTROL;
            dataHeaders[NEXTJS_CACHE_HEADER] = isOnDemandRevalidate ? "REVALIDATED" : "HIT";
          }
          if (gsspExtraHeaders) {
            for (const [k, v] of Object.entries(gsspExtraHeaders)) {
              dataHeaders[k] = v;
            }
          }
          dataHeaders["Cache-Control"] = DEV_PAGES_CACHE_CONTROL;
          applyDevPagesPreviewHeaders(dataHeaders, requestPreview);
          // Mirror Next.js pages-handler.ts: set x-nextjs-deployment-id on
          // every _next/data response so the client router can detect a new
          // deployment and trigger a hard navigation (deployment-skew
          // protection). Next.js skips the success path for /_error, and
          // renders /500 as HTML (`!isErrorPage && !is500Page`). Fixes #1829.
          if (patternToNextFormat(route.pattern) !== "/_error") {
            const deploymentId =
              process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
            if (deploymentId) {
              dataHeaders[NEXTJS_DEPLOYMENT_ID_HEADER] = deploymentId;
            }
          }
          // Serialize first, so props JSON can't serialize still fail the
          // request.
          const dataJson = JSON.stringify(renderProps);
          endDevPagesDataResponse(
            res,
            statusCode ?? (isPages404DataRender ? 404 : 200),
            dataHeaders,
            dataJson,
          );
          _renderEnd = now();
          return;
        }

        const { React } = await loadPagesDevReact(runner);
        const createElement = React.createElement;
        let element: React.ReactElement;

        // wrapWithRouterContext wraps the element in RouterContext.Provider so that
        // next/router and next/compat/router return the real Pages Router.
        const wrapWithRouterContext = routerShim.wrapWithRouterContext;

        if (AppComponent) {
          element = createElement(AppComponent, {
            ...renderProps,
            Component: PageComponent,
            router: routerShim.default,
          });
        } else {
          element = createElement(PageComponent, pageProps);
        }

        if (wrapWithRouterContext) {
          element = wrapWithRouterContext(element);
        }

        // Reset SSR head collector before rendering so <Head> tags are captured
        const headShim = await importModule(runner, "next/head");
        if (typeof headShim.resetSSRHead === "function") {
          headShim.resetSSRHead();
        }

        // Flush any pending dynamic() preloads so components are ready
        const dynamicShim = await importModule(runner, "next/dynamic");
        if (typeof dynamicShim.flushPreloads === "function") {
          await dynamicShim.flushPreloads();
        }

        // Collect any <Head> tags that were rendered during data fetching
        // (shell head tags — Suspense children's head tags arrive late,
        // matching Next.js behavior)
        const nonceAttr = createNonceAttribute(scriptNonce);

        // Collect SSR font links (Google Fonts <link> tags) and font class styles
        let fontHeadHTML = "";
        const appAssetPath = AppComponent ? appFilePath : null;
        const assetHeadHTML = await collectPagesDevInitialStylesheetHeadHTML(
          server,
          runner,
          [appAssetPath, route.filePath],
          nonceAttr,
          checkGlobalCssImport,
        );
        const allFontStyles: string[] = [];
        const allFontPreloads: Array<{ href: string; type: string }> = [];
        // The page's own and _app's fonts, whatever the server served before.
        const fontOwners = getFontOwners
          ? await getFontOwners([appFilePath, route.filePath])
          : null;
        try {
          const fontGoogle = await importModule(runner, "next/font/google");
          if (typeof fontGoogle.getSSRFontLinks === "function") {
            const fontUrls = fontGoogle.getSSRFontLinks(fontOwners);
            for (const fontUrl of fontUrls) {
              const safeFontUrl = fontUrl.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
              fontHeadHTML += `<link rel="stylesheet"${nonceAttr} href="${safeFontUrl}" />\n  `;
            }
          }
          if (typeof fontGoogle.getSSRFontStyles === "function") {
            allFontStyles.push(...fontGoogle.getSSRFontStyles(fontOwners));
          }
          // Collect preloads from self-hosted Google fonts
          if (typeof fontGoogle.getSSRFontPreloads === "function") {
            allFontPreloads.push(...fontGoogle.getSSRFontPreloads(fontOwners));
          }
        } catch {
          // next/font/google not used — skip
        }
        try {
          const fontLocal = await importModule(runner, "next/font/local");
          if (typeof fontLocal.getSSRFontStyles === "function") {
            allFontStyles.push(...fontLocal.getSSRFontStyles(fontOwners));
          }
          // Collect preloads from local font files
          if (typeof fontLocal.getSSRFontPreloads === "function") {
            allFontPreloads.push(...fontLocal.getSSRFontPreloads(fontOwners));
          }
        } catch {
          // next/font/local not used — skip
        }
        // Emit <link rel="preload"> for all collected font files (Google + local)
        for (const { href, type } of allFontPreloads) {
          // Escape href/type to prevent HTML attribute injection (defense-in-depth;
          // Vite-resolved asset paths should never contain special chars).
          const safeHref = href.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
          const safeType = type.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
          fontHeadHTML += `<link rel="preload"${nonceAttr} href="${safeHref}" as="font" type="${safeType}" crossorigin="anonymous" />\n  `;
        }
        if (allFontStyles.length > 0) {
          fontHeadHTML += `<style data-vinext-fonts${nonceAttr}>${allFontStyles.join("\n")}</style>\n  `;
        }

        // Convert absolute file paths to Vite-servable URLs under the dev
        // server's configured base. Vite rejects root-relative module requests
        // when basePath config sets server.config.base to a non-root pathname.
        const viteRoot = server.config.root;
        const viteBase = server.config.base;
        const pageModuleUrl = createPagesDevModuleUrl(viteRoot, route.filePath, viteBase);
        const pageModuleSource = createPagesDevModuleUrl(viteRoot, route.filePath, "/");
        const appModuleUrl = appAssetPath
          ? createPagesDevModuleUrl(viteRoot, appAssetPath, viteBase)
          : null;
        const appModuleSource = appAssetPath
          ? createPagesDevModuleUrl(viteRoot, appAssetPath, "/")
          : null;
        const serializedPagesNextData = {
          ...pagesNextData,
          __vinext: {
            ...pagesNextData.__vinext,
            pageModuleUrl,
            appModuleUrl,
            hasMiddleware,
            // Render path only; see the matching note in pages-page-handler.
            routeUrl: requestAsPath.split("?")[0],
            clientMiddlewareMatcher,
          },
        };

        const hydrationScript = createPagesDevHydrationScript({
          appModuleSource,
          pageModuleSource,
          pageLoaders,
          reactStrictMode: reactStrictMode === true,
          replaceFallbackRoute: true,
          scriptNonce,
        });

        const nextDataScript = `<script id="__NEXT_DATA__" type="application/json"${nonceAttr}>${safeJsonStringify(
          {
            props: renderProps,
            page: patternToNextFormat(route.pattern),
            query: isFallbackRender ? {} : params,
            buildId,
            isFallback: isFallbackRender,
            locale: locale ?? currentDefaultLocale,
            locales: i18nConfig?.locales,
            defaultLocale: currentDefaultLocale,
            domainLocales,
            ...serializedPagesNextData,
          },
        )}</script>`;

        // Expose page route patterns on window before hydration so the
        // next/navigation compat hooks can resolve a dynamic pattern from a
        // resolved path, matching the production client entry. Kept in its own
        // script tag (not folded into __NEXT_DATA__) so the serialized
        // __NEXT_DATA__ JSON stays a single self-contained object.
        const pagePatternsScript = createInlineScriptTag(
          `window.__VINEXT_PAGE_PATTERNS__=${safeJsonStringify(pagePatterns)}`,
          scriptNonce,
        );
        const allScripts = `${nextDataScript}\n  ${pagePatternsScript}\n  ${hydrationScript}`;

        // Build response headers: start with gSSP headers, then apply the
        // Pages development cache boundary and font preload headers.
        const extraHeaders: Record<string, string | string[]> = {
          ...gsspExtraHeaders,
          "Cache-Control": DEV_PAGES_CACHE_CONTROL,
        };
        if (typeof pageModule.getStaticProps === "function") {
          // Next's Pages handler never persists route responses in dev. It may
          // still expose the response-cache diagnostic header, but the HTTP
          // response itself must remain uncacheable and the next request must
          // execute getStaticProps again.
          extraHeaders["Cache-Control"] = DEV_PAGES_CACHE_CONTROL;
          extraHeaders[NEXTJS_CACHE_HEADER] = isFallbackRender
            ? "MISS"
            : isOnDemandRevalidate
              ? "REVALIDATED"
              : "HIT";
        }
        applyDevPagesPreviewHeaders(extraHeaders, requestPreview);

        // Set HTTP Link header for font preloading.
        // This lets the browser (and CDN) start fetching font files before parsing HTML.
        if (allFontPreloads.length > 0) {
          extraHeaders["Link"] = allFontPreloads
            .map((p) => `<${p.href}>; rel=preload; as=font; type=${p.type}; crossorigin`)
            .join(", ");
        }

        // Stream the page using progressive SSR.
        // The shell (layouts, non-suspended content) arrives immediately.
        // Suspense content streams in as it resolves.
        await streamPageToResponse(route.pattern, res, withScriptNonce(element, scriptNonce), {
          url,
          server,
          runner,
          styleRegistry: await getStyleRegistry(),
          isEdgeRuntime: isEdgeRuntimeRender,
          fontHeadHTML,
          assetHeadHTML,
          scripts: allScripts,
          DocumentComponent,
          statusCode,
          extraHeaders,
          // Forward the per-request nonce so the shared renderPage helper can
          // apply `withScriptNonce` once (it owns that responsibility).
          scriptNonce,
          // DocumentContext for `getInitialProps`, matching prod parity.
          documentContext: {
            pathname: patternToNextFormat(route.pattern),
            query,
            asPath: requestAsPath,
            ...(pagesNextData.autoExport === true ? {} : { req, res }),
          },
          // Used by `_document.getInitialProps` -> `ctx.renderPage` to wrap
          // App/Component with user enhancers (e.g. styled-components,
          // emotion). The streaming path otherwise renders `element` as-is.
          // Returns the bare enhanced tree — nonce is applied by the helper.
          // `pageProps` is captured from the closure (mirrors the prod entry's
          // `enhancePageElement`) — this closure is only ever invoked for this
          // one request with this one `pageProps`, so there is nothing to thread
          // through; the renderPage contract only varies the enhancers.
          enhancePageElement: (renderPageOpts) => {
            // oxlint-disable-next-line @typescript-eslint/no-explicit-any
            let FinalApp: any = AppComponent;
            // oxlint-disable-next-line @typescript-eslint/no-explicit-any
            let FinalComp: any = PageComponent;
            if (renderPageOpts && typeof renderPageOpts.enhanceApp === "function") {
              // Next.js always hands enhanceApp an App: the built-in
              // `next/app` default when the app has no custom `pages/_app`.
              FinalApp = renderPageOpts.enhanceApp(FinalApp ?? DefaultPagesApp);
            }
            if (renderPageOpts && typeof renderPageOpts.enhanceComponent === "function") {
              FinalComp = renderPageOpts.enhanceComponent(FinalComp);
            }
            let enhancedElement: React.ReactElement;
            if (FinalApp) {
              enhancedElement = createElement(FinalApp, {
                ...renderProps,
                Component: FinalComp,
                router: routerShim.default,
              });
            } else {
              enhancedElement = createElement(FinalComp, pageProps);
            }
            if (wrapWithRouterContext) {
              enhancedElement = wrapWithRouterContext(enhancedElement);
            }
            return enhancedElement;
          },
          // Collect head HTML AFTER the shell renders (inside streamPageToResponse,
          // after renderToReadableStream resolves). Head tags from Suspense
          // children arrive late — this matches Next.js behavior.
          //
          getHeadHTML: () =>
            typeof headShim.getSSRHeadHTML === "function" ? headShim.getSSRHeadHTML() : "",
          // Next.js renders trace metadata after custom Document children and
          // generated assets, immediately before Document styles. Keep it out
          // of the collected Head block that dev hoists to the top.
          getTailHeadHTML: () => getClientTraceMetadataHTML(clientTraceMetadata),
          setDocumentInitialHead:
            typeof headShim.setDocumentInitialHead === "function"
              ? headShim.setDocumentInitialHead
              : undefined,
          crossOrigin,
          bufferBodyBeforeHeaders: true,
        });
        _renderEnd = now();

        if (typeof routerShim.setSSRContext === "function") {
          routerShim.setSSRContext(null);
        }
      } catch (e) {
        // ssrFixStacktrace() is specific to ssrLoadModule and is not applicable
        // when using ModuleRunner — no stack trace fixup is needed here.
        logRequestError(e);
        // Report error via instrumentation hook if registered. A css-global
        // error is a compilation error, which `next dev` reports without the
        // hook (next-dev-server.ts `WrappedBuildError`).
        if (!(e instanceof PagesDevGlobalCssImportError))
          await reportRequestError(
            e,
            {
              path: url,
              method: req.method ?? "GET",
              headers: Object.fromEntries(
                Object.entries(req.headers)
                  // Exclude HTTP/2 pseudo-headers (RFC 7540 §8.1.2.1) — they are
                  // not real request headers. See: cloudflare/vinext#2013
                  .filter(([k]) => !k.startsWith(":")),
              ),
            },
            {
              routerKind: "Pages Router",
              routePath: route.pattern,
              routeType: "render",
              revalidateReason: isOnDemandRevalidateRequest(
                Array.isArray(req.headers[PRERENDER_REVALIDATE_HEADER])
                  ? req.headers[PRERENDER_REVALIDATE_HEADER]?.[0]
                  : req.headers[PRERENDER_REVALIDATE_HEADER],
              )
                ? "on-demand"
                : isStaticPropsRender
                  ? "stale"
                  : undefined,
            },
          );
        // Try to render custom 500 error page
        try {
          await renderErrorPage(
            server,
            runner,
            req,
            res,
            url,
            pagesDir,
            500,
            undefined,
            matcher,
            e instanceof Error ? e : new Error(String(e)),
            reactStrictMode,
            { ...errorPageContext, isEdgeRuntime: isEdgeRuntimeRender },
          );
        } catch (fallbackErr) {
          // If error page itself fails, fall back to plain text.
          // This is a dev-only code path (prod uses prod-server.ts), so
          // include the error message for debugging.
          res.statusCode = 500;
          // Next.js sends its error fallbacks through base-server.ts `pipe()`,
          // whose development branch sends `no-store`.
          if (!res.headersSent) res.setHeader("Cache-Control", DEV_PAGES_CACHE_CONTROL);
          res.end(`Internal Server Error: ${(fallbackErr as Error).message}`);
        }
      } finally {
        // Cleanup is handled by unified ALS scope unwinding.
      }
    });
  };
}

/**
 * The development shape of a render error in `__NEXT_DATA__.err`.
 *
 * Ported from Next.js: `errorToJSON` in `packages/next/src/server/render.tsx`.
 */
function serializeDevPagesError(err: Error): Record<string, unknown> {
  return {
    name: err.name,
    source: "server",
    message: stripVTControlCharacters(err.message),
    stack: err.stack,
    digest: (err as Error & { digest?: unknown }).digest,
  };
}

/**
 * Render a custom error page (404.tsx, 500.tsx, or _error.tsx).
 *
 * Next.js resolution order:
 * - 404: pages/404.tsx -> pages/_error.tsx -> default
 * - 500: pages/500.tsx -> pages/_error.tsx -> default
 * - other: pages/_error.tsx -> default
 */
async function renderErrorPage(
  server: ViteDevServer,
  runner: ModuleImporter,
  req: IncomingMessage,
  res: ServerResponse,
  url: string,
  pagesDir: string,
  statusCode: number,
  wrapWithRouterContext?: ((el: React.ReactElement) => React.ReactElement) | null,
  fileMatcher?: ValidFileMatcher,
  err?: Error,
  reactStrictMode = false,
  context: {
    basePath: string;
    buildId?: string;
    clientTraceMetadata?: readonly string[];
    pageLoaders?: PagesDevHydrationOptions["pageLoaders"];
    hasMiddleware?: boolean;
    clientMiddlewareMatcher?: unknown;
    locale?: string;
    locales?: string[];
    defaultLocale?: string;
    crossOrigin?: string;
    trailingSlash?: boolean;
    /** Pathname of the request before rewrites and locale stripping. */
    requestPathname?: string;
    /** Original Pages route that produced this development-only notFound render. */
    notFoundSrcPage?: string;
    /**
     * Cache-Control written after error-page and custom App initial props run,
     * by default the development document policy.
     */
    cacheControl?: string;
    /**
     * Answer with the plain-text 404 once the 404 page's modules load, as
     * Next.js's `is404Page` check does after `findPageComponents()`, for a
     * subresource request that reached a getStaticProps or
     * getServerSideProps `notFound`.
     */
    subresourceNotFound?: boolean;
    /**
     * Whether the page that threw runs on the edge runtime. Next.js renders
     * its error page from the page's edge entry, so it keeps that runtime.
     */
    isEdgeRuntime?: boolean;
    /** The css-global check, applied to the error page's client graph. */
    checkGlobalCssImport?: PagesDevGlobalCssImportCheck;
  } = { basePath: "" },
): Promise<void> {
  attachPagesRequestCookies(req);
  // Next.js renders error documents through base-server.ts `pipe()`, whose
  // development branch sends `no-store` over renderError()'s own policy, or
  // the private draft-mode policy under a valid preview.
  const cacheControl = context.cacheControl ?? devPagesErrorCacheControl(req);
  const matcher = fileMatcher ?? createValidFileMatcher();
  // Try specific status page first, then _error, then fallback
  const candidates = statusCode === 404 ? ["404", "_error"] : ["_error"];

  for (const candidate of candidates) {
    // oxlint-disable-next-line typescript/no-explicit-any
    let errorRouterShim: any = null;
    let candidateLoaded = false;
    let errorAssetPath: string | null = null;
    try {
      errorAssetPath = findRouteFileWithExts(pagesDir, candidate, matcher);
      if (!errorAssetPath && candidate !== "_error") continue;

      // As for a page, check the error page's client graph before its code
      // runs. Its css-global error surfaces rather than falling back to the
      // next candidate.
      if (context.checkGlobalCssImport) {
        candidateLoaded = true;
        await assertPagesDevGlobalCssImports(
          server,
          [findRouteFileWithExts(pagesDir, "_app", matcher), errorAssetPath],
          context.checkGlobalCssImport,
        );
        candidateLoaded = false;
      }

      const errorPage = candidate === "_error" ? "/_error" : `/${candidate}`;
      const { errorModule, AppComponent, appAssetPath, DocumentComponent } =
        await traceFindPageComponents(errorPage, async () => {
          const errorModule = await importModule(runner, errorAssetPath ?? "next/error");
          const appAssetPath = findRouteFileWithExts(pagesDir, "_app", matcher);
          const appModule = appAssetPath ? await importModule(runner, appAssetPath) : null;
          const docFilePath = findRouteFileWithExts(pagesDir, "_document", matcher);
          const docModule = docFilePath ? await importModule(runner, docFilePath) : null;
          return {
            errorModule,
            // oxlint-disable-next-line typescript/no-explicit-any
            AppComponent: (appModule?.default ?? null) as any,
            appAssetPath,
            // oxlint-disable-next-line typescript/no-explicit-any
            DocumentComponent: (docModule?.default ?? null) as any,
          };
        });
      const errorIsEdgeRuntime = context.isEdgeRuntime ?? isEdgeRuntimePage(errorModule);
      candidateLoaded = true;
      // Next.js counts /_error rendered with a 404 as the 404 page too.
      if (context.subresourceNotFound && statusCode === 404) {
        sendSubresourceNotFound(res);
        return;
      }
      const ErrorComponent = errorModule.default;
      if (!ErrorComponent) continue;

      const { React, renderToReadableStream } = await loadPagesDevReact(runner);
      const createElement = React.createElement;
      res.statusCode = statusCode;
      const renderUrl =
        errorPage !== "/_error" && typeof errorModule.getStaticProps === "function"
          ? resolvePagesStatusPageRenderPath(
              errorPage,
              context.trailingSlash === true,
              context.requestPathname ?? url.split("?")[0],
            )
          : url;
      const errorRouter = {
        pathname: errorPage,
        query: parseQuery(renderUrl),
        asPath: renderUrl,
      };
      try {
        errorRouterShim = await importModule(runner, "next/router");
        if (typeof errorRouterShim.setSSRContext === "function") {
          errorRouterShim.setSSRContext({
            ...errorRouter,
            navigationIsReady: true,
          });
        }
      } catch {
        // router shim not available — continue without it
      }
      const serverRouter = errorRouterShim?.default ?? errorRouter;
      const wrapFn = wrapWithRouterContext ?? errorRouterShim?.wrapWithRouterContext;
      const initialErrorProps = await loadPagesGetInitialProps(ErrorComponent, {
        req,
        res,
        err,
        pathname: errorPage,
        query: errorRouter.query,
        asPath: renderUrl,
      });
      if (res.headersSent || res.writableEnded) return;
      let errorProps: Record<string, unknown> = { ...initialErrorProps, statusCode };
      if (typeof errorModule.getStaticProps === "function") {
        const isOnDemandRevalidate = isOnDemandRevalidateRequest(
          req.headers[PRERENDER_REVALIDATE_HEADER],
        );
        const staticResult = await tracePagesData("getStaticProps", errorPage, () =>
          errorModule.getStaticProps({
            locale: context.locale,
            locales: context.locales,
            defaultLocale: context.defaultLocale,
            revalidateReason: isOnDemandRevalidate ? "on-demand" : "stale",
          }),
        );
        assertPages404DoesNotReturnNotFound(errorPage, staticResult);
        if (staticResult?.redirect) {
          applyDevPagesCacheHeaders(
            res,
            isOnDemandRevalidate ? "REVALIDATED" : "HIT",
            ISR_NEVER_CACHE_CONTROL,
          );
          writeGsspRedirect(
            res,
            staticResult.redirect,
            false,
            { pageProps: errorProps },
            {
              basePath: context.basePath,
              method: "getStaticProps",
              routeUrl: renderUrl,
            },
          );
          return;
        }
        if (staticResult?.props !== undefined) {
          const staticProps = await Promise.resolve(staticResult.props);
          isSerializableProps(errorPage, "getStaticProps", staticProps);
          errorProps = mergePagesDataProps(errorProps, staticProps);
        }
        if (staticResult) resolvePagesRevalidateSeconds(staticResult, errorPage);
        applyDevPagesCacheHeaders(res, isOnDemandRevalidate ? "REVALIDATED" : "HIT");
      }
      let renderProps: Record<string, unknown>;
      // The render's styled-jsx registry; the `AppTree` registers in it too.
      const styleRegistry = createPagesStyleRegistry(await loadPagesDevStyledJsx(runner));
      if (AppComponent && hasPagesGetInitialProps(AppComponent)) {
        const appInitialProps = await loadPagesGetInitialProps(AppComponent, {
          AppTree: (appTreeProps: Record<string, unknown>) => {
            const appTree = createElement(AppComponent, {
              ...appTreeProps,
              Component: ErrorComponent,
              router: serverRouter,
            });
            const tree = wrapFn ? wrapFn(appTree) : appTree;
            return styleRegistry?.wrap(tree) ?? tree;
          },
          Component: ErrorComponent,
          router: serverRouter,
          ctx: {
            req,
            res,
            err,
            pathname: errorPage,
            query: errorRouter.query,
            asPath: renderUrl,
          },
        });
        if (res.headersSent || res.writableEnded) return;
        const appRenderProps = appInitialProps ?? {};
        // Preserve a custom App's exact initial-props envelope. Next does not
        // synthesize `pageProps` when App.getInitialProps omits it; doing so
        // changes the client-side framework-error fallback behavior.
        renderProps = Object.hasOwn(appRenderProps, "pageProps")
          ? {
              ...appRenderProps,
              pageProps: mergePagesDataProps(appRenderProps.pageProps, errorProps),
            }
          : appRenderProps;
      } else {
        renderProps = { pageProps: errorProps };
      }

      const createErrorElement = (
        // oxlint-disable-next-line typescript/no-explicit-any
        FinalApp: any,
        // oxlint-disable-next-line typescript/no-explicit-any
        FinalComponent: any,
      ): React.ReactElement => {
        let errorElement: React.ReactElement = FinalApp
          ? createElement(FinalApp, {
              ...renderProps,
              Component: FinalComponent,
              router: serverRouter,
            })
          : createElement(FinalComponent, errorProps);
        if (wrapFn) errorElement = wrapFn(errorElement);
        return errorElement;
      };

      const element = createErrorElement(AppComponent, ErrorComponent);
      const headShim = await importModule(runner, "next/head");
      if (typeof headShim.resetSSRHead === "function") headShim.resetSSRHead();
      const responseHeaders = typeof res.getHeaders === "function" ? res.getHeaders() : undefined;
      const scriptNonce = getScriptNonceFromNodeHeaderSources(req.headers, responseHeaders);
      const nonceAttr = createNonceAttribute(scriptNonce);
      const assetHeadHTML = await collectPagesDevInitialStylesheetHeadHTML(
        server,
        runner,
        [appAssetPath, errorAssetPath],
        nonceAttr,
        context.checkGlobalCssImport,
      );
      const errorModuleUrl = errorAssetPath
        ? createPagesDevModuleUrl(server.config.root, errorAssetPath, server.config.base)
        : null;
      const errorModuleSource = errorAssetPath
        ? createPagesDevModuleUrl(server.config.root, errorAssetPath, "/")
        : "next/error";
      const appModuleUrl = appAssetPath
        ? createPagesDevModuleUrl(server.config.root, appAssetPath, server.config.base)
        : null;
      const appModuleSource = appAssetPath
        ? createPagesDevModuleUrl(server.config.root, appAssetPath, "/")
        : null;
      const errorNextDataScript = `<script id="__NEXT_DATA__" type="application/json"${nonceAttr}>${safeJsonStringify(
        {
          props: renderProps,
          page: errorPage,
          query: parseQuery(renderUrl),
          buildId: context.buildId ?? process.env.__VINEXT_BUILD_ID ?? "development",
          isFallback: false,
          locale: context.locale,
          locales: context.locales,
          defaultLocale: context.defaultLocale,
          notFoundSrcPage: context.notFoundSrcPage,
          // Next.js serializes the render error into the development error
          // page's data (render.tsx `serializeError` / `errorToJSON`).
          err: err ? serializeDevPagesError(err) : undefined,
          __vinext: {
            pageModuleUrl: errorModuleUrl ?? undefined,
            appModuleUrl: appModuleUrl ?? undefined,
            hasMiddleware: context.hasMiddleware,
            clientMiddlewareMatcher: context.clientMiddlewareMatcher,
          },
        },
      )}</script>`;
      const errorHydrationScript = createPagesDevHydrationScript({
        appModuleSource,
        forceRouterReady: true,
        normalizePageProps: false,
        pageModuleSource: errorModuleSource,
        pageLoaders: context.pageLoaders,
        reactStrictMode: reactStrictMode === true,
        scriptNonce,
        setPagePatternsFromNextData: true,
      });
      const errorScripts = `${errorNextDataScript}\n${errorHydrationScript}`;
      if (statusCode === 404) stripDevPagesNotFoundFramingHeaders(res);
      if (DocumentComponent) {
        await streamPageToResponse(errorPage, res, element, {
          url,
          server,
          runner,
          styleRegistry,
          isEdgeRuntime: errorIsEdgeRuntime,
          scriptNonce,
          fontHeadHTML: "",
          assetHeadHTML,
          scripts: errorScripts,
          DocumentComponent,
          statusCode,
          documentContext: {
            err,
            pathname: errorPage,
            query: parseQuery(renderUrl),
            asPath: renderUrl,
            req,
            res,
          },
          enhancePageElement: (renderPageOpts) => {
            let FinalApp = AppComponent;
            let FinalComponent = ErrorComponent;
            if (renderPageOpts.enhanceApp) {
              FinalApp = renderPageOpts.enhanceApp(FinalApp ?? DefaultPagesApp);
            }
            if (renderPageOpts.enhanceComponent) {
              FinalComponent = renderPageOpts.enhanceComponent(FinalComponent);
            }
            return createErrorElement(FinalApp, FinalComponent);
          },
          getHeadHTML: () =>
            typeof headShim.getSSRHeadHTML === "function" ? headShim.getSSRHeadHTML() : "",
          getTailHeadHTML: () => getClientTraceMetadataHTML(context.clientTraceMetadata),
          setDocumentInitialHead:
            typeof headShim.setDocumentInitialHead === "function"
              ? headShim.setDocumentInitialHead
              : undefined,
          crossOrigin: context.crossOrigin,
          preserveExistingContentType: statusCode === 404,
          extraHeaders: { "Cache-Control": cacheControl },
        });
      } else {
        const bodyHtml = await tracePagesDocument(errorPage, () =>
          renderToStringAsync(renderToReadableStream, styleRegistry?.wrap(element) ?? element),
        );
        const traceMetaHTML = getClientTraceMetadataHTML(context.clientTraceMetadata);
        // The page was rendered whole (`allReady`), so every rule is in. The
        // default document returns them with the nonce, except on the edge
        // runtime, where Next.js doesn't call its `getInitialProps`.
        const stylesHTML =
          styleRegistry?.flushStylesHTML(errorIsEdgeRuntime ? undefined : scriptNonce) ?? "";
        const protectedAssetMarker = `data-vinext-document-asset-props-protected-${randomUUID()}`;
        const protectAssetTags = (assetHtml: string): string =>
          markDocumentAssetPropsProtectedTags(assetHtml, protectedAssetMarker);
        const protectedErrorScripts = protectAssetTags(
          applyDocumentAssetProps(
            errorScripts,
            {},
            {
              configuredCrossOrigin: context.crossOrigin,
            },
          ),
        );
        const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${assetHeadHTML}
  ${traceMetaHTML}
  ${stylesHTML}
</head>
<body>
  <div id="__next">${protectAssetTags(bodyHtml)}</div>
  ${protectedErrorScripts}
</body>
</html>`;
        const transformedHtml = stripDocumentAssetPropsProtectionMarkers(
          applyDocumentAssetProps(
            await server.transformIndexHtml(toHtmlTransformPath(url), html),
            {},
            {
              configuredCrossOrigin: context.crossOrigin,
              protectedAssetMarker,
            },
          ),
          protectedAssetMarker,
        );
        res.setHeader("Cache-Control", cacheControl);
        res.writeHead(
          statusCode,
          statusCode === 404 && res.hasHeader("Content-Type")
            ? undefined
            : { "Content-Type": "text/html; charset=utf-8" },
        );
        res.end(transformedHtml);
      }
      return;
    } catch (error) {
      if (res.headersSent || res.writableEnded) return;
      // Missing framework fallbacks may try the next candidate. Once a user
      // error module exists or loads, its evaluation/data/render failures are
      // real request errors and must surface instead of silently falling back.
      if (errorAssetPath || candidateLoaded) throw error;
      continue;
    } finally {
      if (typeof errorRouterShim?.setSSRContext === "function") {
        errorRouterShim.setSSRContext(null);
      }
    }
  }

  // Defensive fallback for a missing or invalid framework error module. The
  // normal no-user-error-file path resolves `next/error` in the candidate loop.
  if (statusCode === 404) {
    const defaultResponse = buildDefaultPagesNotFoundResponse();
    const headers: Record<string, string> = {};
    defaultResponse.headers.forEach((value, key) => {
      headers[key] = value;
    });
    headers["cache-control"] = cacheControl;
    res.writeHead(defaultResponse.status, headers);
    res.end(await defaultResponse.text());
    return;
  }
  res.writeHead(statusCode, { "Content-Type": "text/plain", "Cache-Control": cacheControl });
  res.end(`${statusCode} - Internal Server Error`);
}

import type { ViteDevServer } from "vite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { Route } from "../routing/pages-router.js";
import { matchRoute, patternToNextFormat } from "../routing/pages-router.js";
import { matchRouteWithTrieRawPathnameExcluding } from "../routing/route-matching.js";
import type { ModuleImporter } from "./instrumentation.js";
import { importModule, reportRequestError } from "./instrumentation.js";
import type { NextI18nConfig } from "../config/next-config.js";
import { NEXTJS_CACHE_HEADER, NEXTJS_DEPLOYMENT_ID_HEADER } from "./headers.js";
import { buildMissIsrCacheControl, ISR_NEVER_CACHE_CONTROL } from "./isr-decision.js";
import { DEV_DOCUMENT_CACHE_CONTROL } from "./cache-control.js";
import { isNonHtmlSubresourceRequest } from "./non-html-sec-fetch-dest.js";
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
import { createLoadableModuleCollector } from "vinext/shims/loadable-context";
import {
  createPagesScriptLoaderCollector,
  type PagesScriptLoaderCollector,
} from "vinext/shims/pages-script-loader";
import type { ScriptProps } from "vinext/shims/script-loader";
import {
  createInlineScriptTag,
  createNonceAttribute,
  createPagesFontPreloadTag,
  safeJsonStringify,
} from "./html.js";
import type { FontPreload } from "vinext/shims/font-utils";
import {
  applyDocumentAssetProps,
  extractDocumentAssetProps,
  markDocumentAssetPropsProtectedTags,
  stripDocumentAssetPropsProtectionMarkers,
  type DocumentAssetProps,
} from "./pages-document-asset-props.js";
import {
  spliceDocumentHeadClose,
  spliceDocumentHeadOpen,
  spliceDocumentScripts,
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
import React from "react";
// Default import on purpose: vite.config.ts imports vinext, which imports this
// module, so it loads while Vite loads the config. React below 19.3 has no
// named `renderToReadableStream` in the Node build of react-dom/server, and a
// named import fails to link there with a bare SyntaxError before the build's
// React version check can name the fix. The CommonJS default always links.
import ReactDOMServer from "react-dom/server";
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
import { buildPagesReadinessNextData } from "./pages-readiness.js";
import { resolvePagesPageMethodResponse } from "./pages-page-method.js";
import {
  assertPages404DoesNotReturnNotFound,
  assertPagesStaticPathsHaveStaticProps,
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
import { collectPagesDevInitialStylesheetHeadHTML } from "./pages-dev-stylesheets.js";
import { createPagesDevModuleUrl } from "./pages-dev-module-url.js";
import { DEFERRED_PAGES_DYNAMIC_IDS, fillPagesDynamicIds } from "./pages-dynamic-ids.js";
import {
  renderLatePagesBeforeInteractiveScripts,
  renderPagesBeforeInteractiveScripts,
} from "./pages-script-loader.js";
import {
  createPagesDevHydrationScript,
  type PagesDevHydrationOptions,
} from "./pages-dev-hydration.js";
import { isSerializableProps } from "./pages-serializable-props.js";
import { isDangerousScheme } from "vinext/shims/url-safety";
import {
  loadUserDocumentInitialProps,
  type RenderPageEnhancers,
  runDocumentRenderPage,
} from "./pages-document-initial-props.js";
import { callDocumentGetInitialProps } from "./document-initial-head.js";
import {
  createPagesStyledJsxRegistry,
  insertHtmlAfterPagesRoot,
  type PagesStyledJsxRuntime,
} from "./pages-styled-jsx.js";
import { STYLED_JSX_RUNTIME_ID } from "../plugins/styled-jsx.js";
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

/**
 * Render a React element to a string using renderToReadableStream.
 *
 * Uses the edge-compatible Web Streams API. Waits for all Suspense
 * boundaries to resolve via stream.allReady before collecting output.
 * Used for _document rendering and error pages (small, non-streaming).
 */
async function renderToStringAsync(element: React.ReactElement): Promise<string> {
  const stream = await ReactDOMServer.renderToReadableStream(element);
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

// Documents and data responses must not be stored in development: a browser
// reuses a stored response for a history navigation without revalidating it,
// so going back would restore a page from before the latest edit. Mirrors
// pages-handler.ts from vercel/next.js#97505.
const DEV_PAGES_CACHE_CONTROL = DEV_DOCUMENT_CACHE_CONTROL;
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
    res.writeHead(200, dataHeaders);
    res.end(
      JSON.stringify({
        ...redirectProps,
      }),
    );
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
    /**
     * The hydration scripts, given the custom Document's
     * `__NEXT_DATA__.scriptLoader` items (known once the Document rendered).
     */
    scripts: (documentScripts: readonly ScriptProps[]) => string;
    /** The render's next/script collector; `element` must be wrapped in it. */
    scriptLoader: PagesScriptLoaderCollector;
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
    /**
     * Fills in values that are only known after rendering (such as
     * `__NEXT_DATA__.dynamicIds`): the document prefix once the shell has
     * rendered, the suffix once the whole body has.
     */
    fillRenderedHtml?: (html: string) => string;
    onDocumentBody?: (stream: ReadableStream<Uint8Array>) => void;
  },
): Promise<void> {
  const {
    url,
    server,
    runner,
    fontHeadHTML,
    assetHeadHTML = "",
    scripts,
    scriptLoader,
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
    fillRenderedHtml = (html: string) => html,
    onDocumentBody,
  } = options;

  // Custom `_document.getInitialProps()` may opt in to wrapping the page tree
  // via `ctx.renderPage({ enhanceApp, enhanceComponent })` (e.g. styled-
  // components / emotion style collection). When that contract is in use the
  // body must be a single complete string before `_document` renders. The
  // streaming path stays as the default for the common case. The contract
  // (including `withScriptNonce` and `styles` rendering) lives in the shared
  // helper so dev and prod stay in lockstep.
  // One styled-jsx registry per render (Next.js render.tsx). The runtime
  // loads through the module runner so it is the instance the compiled
  // `styled-jsx/style` imports of the page use (server/pages-styled-jsx.ts).
  const styledJsx = createPagesStyledJsxRegistry(
    (await runner.import(STYLED_JSX_RUNTIME_ID)) as PagesStyledJsxRuntime | undefined,
  );
  const renderDocument = async () => {
    const documentRenderPage = await runDocumentRenderPage({
      DocumentComponent,
      styledJsx,
      enhancePageElement,
      renderToReadableStream: ReactDOMServer.renderToReadableStream,
      renderStylesToString: renderToStringAsync,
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
      bodyStream = await ReactDOMServer.renderToReadableStream(
        styledJsx.wrap(element) as React.ReactElement,
      );
    }

    if (documentRenderPage.status === "skipped") {
      await callDocumentGetInitialProps(DocumentComponent, setDocumentInitialHead);
    } else {
      setDocumentInitialHead?.(documentRenderPage.head);
    }

    return {
      bodyStream,
      documentRenderPage,
      responseSent: false,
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
  const documentToken = createDocumentPlaceholderToken();
  let tailHeadHTML = getTailHeadHTML?.() ?? "";
  if (documentRenderPage.status === "rendered" && documentRenderPage.stylesHTML) {
    if (tailHeadHTML) tailHeadHTML += "\n  ";
    tailHeadHTML += documentRenderPage.stylesHTML;
  }
  // The shell's `<style jsx>` rules close the head, where Next.js renders the
  // Document's `styles` (same as pages-page-response.ts).
  const shellStyledJsxHTML = styledJsx.takeStylesHTML({ nonce: scriptNonce });
  if (shellStyledJsxHTML) {
    if (tailHeadHTML) tailHeadHTML += "\n  ";
    tailHeadHTML += shellStyledJsxHTML;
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
        withDocumentPlaceholders(scriptLoader.wrapDocument(docElement), documentToken),
      ),
      documentToken,
    );
    documentAssetProps = renderedDocument.props;
    // The Document's `<Script>`s registered while it rendered. Dev has no
    // optimized-loading switch: src scripts go to <head> with `defer`.
    const beforeInteractive = renderPagesBeforeInteractiveScripts(scriptLoader.takeHeadScripts(), {
      scriptNonce,
      crossOrigin,
      disableOptimizedLoading: false,
    });
    let docHtml = protectAssetTags(renderedDocument.html);
    const generatedScripts = applyGeneratedAssetProps(
      scripts(scriptLoader.getDocumentScripts()),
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
      headHTML || fontHeadHTML || beforeInteractive.head || generatedAssetHeadHTML || tailHeadHTML
        ? `${ssrHeadStartMarker}${protectAssetTags(headHTML)}${ssrHeadEndMarker}` +
            `  ${protectAssetTags(fontHeadHTML + beforeInteractive.head)}\n  ${generatedAssetHeadHTML}\n` +
            `  ${protectAssetTags(tailHeadHTML)}\n`
        : "",
    );
    docHtml = spliceDocumentScripts(docHtml, documentToken, generatedScripts);
    const main = splitDocumentAtMain(docHtml, documentToken);
    shellTemplate = main.prefix + streamBodyMarker + main.suffix;
  } else {
    // charset + viewport are emitted via getSSRHeadHTML() (next/head's
    // defaultHead seeds them with data-next-head=""), matching Next.js's
    // canonical ordering. Don't duplicate them here.
    const beforeInteractive = renderPagesBeforeInteractiveScripts(scriptLoader.takeHeadScripts(), {
      scriptNonce,
      crossOrigin,
      disableOptimizedLoading: false,
    });
    const generatedScripts = applyGeneratedAssetProps(scripts([]), {}, "next-script");
    const generatedAssetHeadHTML = applyGeneratedAssetProps(assetHeadHTML, {}, "next-script");
    shellTemplate = `<!DOCTYPE html>
<html>
<head${getDocumentHeadOpenMarker(documentToken)}>
  ${ssrHeadStartMarker}${protectAssetTags(headHTML)}${ssrHeadEndMarker}
  ${protectAssetTags(fontHeadHTML + beforeInteractive.head)}
  ${generatedAssetHeadHTML}
  ${protectAssetTags(tailHeadHTML)}
</head>
<body>
  <div id="__next">${streamBodyMarker}</div>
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
  // Taken once the body has rendered: the `<style jsx>` rules and next/script
  // beforeInteractive scripts of Suspense content that rendered after the
  // head was built (same as pages-page-response.ts).
  const takeLateBodyHTML = () =>
    styledJsx.takeStylesHTML({ nonce: scriptNonce }) +
    renderLatePagesBeforeInteractiveScripts(scriptLoader.takeLateScripts(), {
      scriptNonce,
      crossOrigin,
    });
  const getSuffix = () =>
    fillRenderedHtml(transformedShell.slice(markerIdx + streamBodyMarker.length));
  const bufferedBody = bufferBodyBeforeHeaders ? await new Response(bodyStream).text() : null;
  // Filled after a buffered body has rendered, so a prefix that carries
  // __NEXT_DATA__ (a _document with <NextScript /> before <Main />) is exact.
  const prefix = fillRenderedHtml(transformedShell.slice(0, markerIdx));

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
    res.end(bufferedBody + insertHtmlAfterPagesRoot(getSuffix(), takeLateBodyHTML()));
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

  // Write the document suffix (closing tags, scripts), after the rules that
  // Suspense content registered once the head was already sent.
  res.end(insertHtmlAfterPagesRoot(getSuffix(), takeLateBodyHTML()));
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
    noFallback?: {
      /** Patterns of `fallback: false` routes that rejected this path; matching skips them. */
      excludedPatterns?: readonly string[];
      /**
       * Called when a `fallback: false` page rejects the path, before anything
       * is written. Resolves true once routing went on to answer the request.
       */
      resume?: (pattern: string) => Promise<boolean>;
    },
  ): Promise<void> => {
    const noFallbackRoutes = noFallback?.excludedPatterns?.length
      ? new Set(noFallback.excludedPatterns)
      : null;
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
        res.removeHeader("content-encoding");
        res.removeHeader("content-length");
        res.removeHeader("transfer-encoding");
        res.writeHead(404, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": ISR_NEVER_CACHE_CONTROL,
        });
        res.end(req.method === "HEAD" ? undefined : "Not Found");
        return;
      }
      if (isDataReq) {
        // A JSON 404 makes the client router hard-navigate. As in Next.js
        // router-server.ts, a middleware app's miss also names the requested
        // path. Mirror Next.js pages-handler.ts: set x-nextjs-deployment-id on
        // `_next/data` notFound exits for deployment-skew protection. Fixes #1829.
        const deploymentId = process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
        const notFoundHeaders: Record<string, string> = {
          "Content-Type": "application/json",
          "Cache-Control": ISR_NEVER_CACHE_CONTROL,
        };
        if (hasMiddleware) {
          notFoundHeaders["x-nextjs-matched-path"] =
            `${locale ? `/${locale}` : ""}${localeStrippedUrl}`;
        }
        if (deploymentId) notFoundHeaders[NEXTJS_DEPLOYMENT_ID_HEADER] = deploymentId;
        res.writeHead(404, notFoundHeaders);
        res.end("{}");
        return;
      }
      // No route matched — try to render custom 404 page
      const requestContext = createRequestContext({
        isOnDemandRevalidate: isOnDemandRevalidateRequest(req.headers[PRERENDER_REVALIDATE_HEADER]),
      });
      const closeRequest = () => void closeAfterResponse(requestContext);
      res.on("finish", closeRequest);
      res.on("close", closeRequest);
      await runWithRequestContext(requestContext, async () => {
        await _alsRegistration;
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
          errorPageContext,
        );
      });
      return;
    }

    const { route, params } = match;
    // Like Next.js base-server.ts, a direct /404 or /500 page request answers
    // with that status. Next exempts only /404 data requests. As in the prod
    // handler, a middleware rewrite status wins.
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
    const closeRequest = () => void closeAfterResponse(requestContext);
    res.on("finish", closeRequest);
    res.on("close", closeRequest);
    return runWithRequestContext(requestContext, async () => {
      ensureFetchPatch();
      try {
        await _alsRegistration;

        // Resolve the Pages Router shim now; the SSR navigation context is
        // published below (after the page/_app modules load) in a single call
        // that includes `navigationIsReady` — computed from the loaded modules'
        // data-fetching exports. Publishing a partial context here first would
        // be dead work and could expose `navigationIsReady: undefined` (→ true)
        // to any module-eval that reads it, diverging from the prod handler
        // which always sets readiness before rendering. The internal path:
        // next/router is the public facade, without vinext's SSR hooks.
        const routerShim = await importModule(runner, "vinext/shims/router");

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

        // Match Next.js loadComponents: resolve _document, _app, and the page,
        // in that order so their module side effects do too
        // (test/e2e/app-document-import-order), beneath one findPageComponents
        // span before data methods run.
        const { pageModule, AppComponent, appFilePath, DocumentComponent } =
          await traceFindPageComponents(route.pattern, async () => {
            const appFilePath = findRouteFileWithExts(pagesDir, "_app", matcher);
            const [docModule, appModule] = await importRootModules(
              runner,
              findRouteFileWithExts(pagesDir, "_document", matcher),
              appFilePath,
            );
            const pageModule = await importModule(runner, route.filePath);
            return {
              pageModule,
              // oxlint-disable-next-line typescript/no-explicit-any
              AppComponent: (appModule?.default ?? null) as any,
              appFilePath,
              // oxlint-disable-next-line typescript/no-explicit-any
              DocumentComponent: (docModule?.default ?? null) as any,
            };
          });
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
          res.end("Page has no default export");
          return;
        }

        // Refs #1463: reject non-GET/HEAD methods on static (no
        // getServerSideProps) Pages routes with 405 + Allow: GET, HEAD.
        // Skip for error/status pages (/_error, /404, /500), data requests
        // (those go through the JSON envelope path), and renders that are
        // already a status-override (e.g. middleware-set 404). Mirrors
        // Next.js's base-server.ts L2277 carve-outs.
        {
          const routePattern = patternToNextFormat(route.pattern);
          if (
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
          assertPagesStaticPathsHaveStaticProps(routePattern, pageModule);
        }

        // Load every dynamic() before data fetching, like Next.js's
        // render.tsx, so an AppTree render in getInitialProps sees them loaded.
        const dynamicShim = await importModule(runner, "vinext/shims/dynamic");
        if (typeof dynamicShim.flushPreloads === "function") {
          await dynamicShim.flushPreloads();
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
        if (typeof pageModule.getStaticPaths === "function" && route.isDynamic) {
          const pathsResult = await pageModule.getStaticPaths({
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

          if (fallback === false && !isValidPath && requestPreviewData === false) {
            // Next.js throws `NoFallbackError` here and routes the request on
            // to the next matching route (router-server.ts). This page's 404
            // answers only when the request pipeline finds none.
            if (await noFallback?.resume?.(route.pattern)) return;
            if (isDataReq) {
              // Data requests get Next.js's canonical notFound JSON so the
              // client router can render the 404 route without parsing HTML.
              // Mirror Next.js pages-handler.ts: set x-nextjs-deployment-id on
              // `_next/data` notFound exits for deployment-skew protection. Fixes #1829.
              const deploymentId =
                process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
              const notFoundHeaders: Record<string, string> = {
                "Content-Type": "application/json",
              };
              if (deploymentId) notFoundHeaders[NEXTJS_DEPLOYMENT_ID_HEADER] = deploymentId;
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
              matcher,
              undefined,
              reactStrictMode,
              errorPageContext,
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
            requestPreviewData === false
          ) {
            // Next.js never reads the Pages response cache in development, so
            // an unlisted fallback:true HTML request always renders the
            // fallback shell. The matching data request performs the real GSP
            // render independently.
            isFallbackRender = true;
            // Next.js still marks the fallback shell as a getStaticProps render.
            renderProps.__N_SSG = true;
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

        // Headers set by getServerSideProps for explicit forwarding to
        // streamPageToResponse. Without this, they survive only through
        // Node.js writeHead() implicitly merging setHeader() calls, which
        // would silently break if streamPageToResponse is refactored.
        const gsspExtraHeaders: Record<string, string | string[]> = {};

        const hasAppGetInitialProps = hasPagesGetInitialProps(AppComponent);

        // Thin glue over loadDevAppInitialProps: build the React AppTree closure,
        // delegate the decision to the tested helper, and apply the result.
        // Returns true when the App ended the response (caller must stop).
        async function loadAppInitialProps(): Promise<boolean> {
          if (!hasAppGetInitialProps) {
            return false;
          }
          const appResult = await loadDevAppInitialProps({
            appComponent: AppComponent,
            appTree: (appTreeProps: Record<string, unknown>) => {
              const appTree = React.createElement(AppComponent, {
                ...appTreeProps,
                Component: PageComponent,
                router: routerShim.default,
              });
              return typeof routerShim.wrapWithRouterContext === "function"
                ? routerShim.wrapWithRouterContext(appTree)
                : appTree;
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
                // Next.js dev answers the rendered 404 with its development
                // page Cache-Control, over any value user code set. Preview
                // and preview-cookie cleanup responses stay private, as in
                // production's finalizePagesPreviewResponse.
                cacheControl:
                  requestPreview.data === false && !requestPreview.shouldClear
                    ? DEV_PAGES_CACHE_CONTROL
                    : PAGES_PREVIEW_CACHE_CONTROL,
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
          // Next.js render.tsx marks every getStaticProps render's props.
          renderProps = { ...renderProps, __N_SSG: true };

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
            // Next.js gives the page's getInitialProps ctx an AppTree
            // (render.tsx), built from the default App when there is no _app.
            AppTree: (appTreeProps: Record<string, unknown>) => {
              const appTree = AppComponent
                ? React.createElement(AppComponent, {
                    ...appTreeProps,
                    Component: PageComponent,
                    router: routerShim.default,
                  })
                : React.createElement(
                    PageComponent,
                    (appTreeProps.pageProps as Record<string, unknown> | undefined) ?? {},
                  );
              return typeof routerShim.wrapWithRouterContext === "function"
                ? routerShim.wrapWithRouterContext(appTree)
                : appTree;
            },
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
          if ((statusCode ?? 200) === 200) {
            const matchedPathname = `${locale ? `/${locale}` : ""}${patternToNextFormat(route.pattern)}`;
            dataHeaders["x-nextjs-matched-path"] = matchedPathname;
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
          res.writeHead(statusCode ?? 200, dataHeaders);
          res.end(JSON.stringify(renderProps));
          _renderEnd = now();
          return;
        }

        // React and ReactDOMServer are imported at the top level as native Node
        // modules. They must NOT go through Vite's SSR module runner because
        // React is CJS and the ESModulesEvaluator doesn't define `module`.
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
        // Collects the rendered next/dynamic modules for __NEXT_DATA__.dynamicIds.
        const loadableModules = createLoadableModuleCollector();
        // Collects the next/script scripts the renderer emits (beforeInteractive
        // in <head>, the Document's `__NEXT_DATA__.scriptLoader` items).
        const scriptLoader = createPagesScriptLoaderCollector();
        element = scriptLoader.wrap(loadableModules.wrap(element));

        // Reset SSR head collector before rendering so <Head> tags are captured
        const headShim = await importModule(runner, "vinext/shims/head");
        if (typeof headShim.resetSSRHead === "function") {
          headShim.resetSSRHead();
        }

        // Also load any dynamic() a module imported during data fetching.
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
        );
        const allFontStyles: string[] = [];
        const allFontPreloads: FontPreload[] = [];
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
        // The same markup as production, data-next-font included.
        for (const preload of allFontPreloads) {
          fontHeadHTML += createPagesFontPreloadTag(preload, nonceAttr);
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

        const buildNextDataScript = (documentScripts: readonly ScriptProps[]) =>
          `<script id="__NEXT_DATA__" type="application/json"${nonceAttr}>${safeJsonStringify({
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
            // The custom Document's next/script items, as in production.
            ...(documentScripts.length > 0 ? { scriptLoader: documentScripts } : {}),
            // Last, so the placeholder can be found after the user data.
            dynamicIds: DEFERRED_PAGES_DYNAMIC_IDS,
          })}</script>`;

        // Expose page route patterns on window before hydration so the
        // next/navigation compat hooks can resolve a dynamic pattern from a
        // resolved path, matching the production client entry. Kept in its own
        // script tag (not folded into __NEXT_DATA__) so the serialized
        // __NEXT_DATA__ JSON stays a single self-contained object.
        const pagePatternsScript = createInlineScriptTag(
          `window.__VINEXT_PAGE_PATTERNS__=${safeJsonStringify(pagePatterns)}`,
          scriptNonce,
        );
        const allScripts = (documentScripts: readonly ScriptProps[]) =>
          `${buildNextDataScript(documentScripts)}\n  ${pagePatternsScript}\n  ${hydrationScript}`;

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
          fontHeadHTML,
          assetHeadHTML,
          scripts: allScripts,
          scriptLoader,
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
            if (renderPageOpts && typeof renderPageOpts.enhanceApp === "function" && FinalApp) {
              FinalApp = renderPageOpts.enhanceApp(FinalApp);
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
            return scriptLoader.wrap(loadableModules.wrap(enhancedElement));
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
          fillRenderedHtml: (html) =>
            fillPagesDynamicIds(html, loadableModules.getDynamicIds(), safeJsonStringify),
        });
        _renderEnd = now();

        if (typeof routerShim.setSSRContext === "function") {
          routerShim.setSSRContext(null);
        }
      } catch (e) {
        // ssrFixStacktrace() is specific to ssrLoadModule and is not applicable
        // when using ModuleRunner — no stack trace fixup is needed here.
        logRequestError(e);
        // Report error via instrumentation hook if registered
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
            errorPageContext,
          );
        } catch (fallbackErr) {
          // If error page itself fails, fall back to plain text.
          // This is a dev-only code path (prod uses prod-server.ts), so
          // include the error message for debugging.
          res.statusCode = 500;
          res.end(`Internal Server Error: ${(fallbackErr as Error).message}`);
        }
      } finally {
        // Cleanup is handled by unified ALS scope unwinding.
      }
    });
  };
}

/**
 * Import `_document`, then `_app`. Next.js's loadComponents runs both
 * `requirePage` calls in one Promise.all, and each synchronously requires its
 * module, so `_app` has finished evaluating even when `_document` throws, and
 * the `_document` error is the one reported. The runner's imports are async,
 * so import them one after the other and rethrow the `_document` error once
 * `_app` has settled. The caller loads the page only after both succeed.
 */
async function importRootModules(
  runner: Parameters<typeof importModule>[0],
  docFilePath: string | null,
  appFilePath: string | null,
  // oxlint-disable-next-line typescript/no-explicit-any
): Promise<[Record<string, any> | null, Record<string, any> | null]> {
  let docFailure: { error: unknown } | null = null;
  // oxlint-disable-next-line typescript/no-explicit-any
  let docModule: Record<string, any> | null = null;
  try {
    docModule = docFilePath ? await importModule(runner, docFilePath) : null;
  } catch (error) {
    docFailure = { error };
  }
  // oxlint-disable-next-line typescript/no-explicit-any
  let appModule: Record<string, any> | null;
  try {
    appModule = appFilePath ? await importModule(runner, appFilePath) : null;
  } catch (error) {
    throw docFailure ? docFailure.error : error;
  }
  if (docFailure) throw docFailure.error;
  return [docModule, appModule];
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
    /** Cache-Control written after error-page and custom App initial props run. */
    cacheControl?: string;
  } = { basePath: "" },
): Promise<void> {
  attachPagesRequestCookies(req);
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

      const errorPage = candidate === "_error" ? "/_error" : `/${candidate}`;
      const { errorModule, AppComponent, appAssetPath, DocumentComponent } =
        await traceFindPageComponents(errorPage, async () => {
          // _document, then _app, then the page, as Next.js evaluates them.
          const appAssetPath = findRouteFileWithExts(pagesDir, "_app", matcher);
          const [docModule, appModule] = await importRootModules(
            runner,
            findRouteFileWithExts(pagesDir, "_document", matcher),
            appAssetPath,
          );
          const errorModule = await importModule(runner, errorAssetPath ?? "next/error");
          return {
            errorModule,
            // oxlint-disable-next-line typescript/no-explicit-any
            AppComponent: (appModule?.default ?? null) as any,
            appAssetPath,
            // oxlint-disable-next-line typescript/no-explicit-any
            DocumentComponent: (docModule?.default ?? null) as any,
          };
        });
      candidateLoaded = true;
      const ErrorComponent = errorModule.default;
      if (!ErrorComponent) continue;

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
        errorRouterShim = await importModule(runner, "vinext/shims/router");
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
      // Error pages render `_app` too, so they preload and report next/dynamic
      // modules like any other page, preloading before data fetching.
      const loadableModules = createLoadableModuleCollector();
      // And they emit next/script scripts like any other page.
      const scriptLoader = createPagesScriptLoaderCollector();
      const dynamicShim = await importModule(runner, "vinext/shims/dynamic");
      if (typeof dynamicShim.flushPreloads === "function") {
        await dynamicShim.flushPreloads();
      }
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
      if (AppComponent && hasPagesGetInitialProps(AppComponent)) {
        const appInitialProps = await loadPagesGetInitialProps(AppComponent, {
          AppTree: (appTreeProps: Record<string, unknown>) => {
            const appTree = createElement(AppComponent, {
              ...appTreeProps,
              Component: ErrorComponent,
              router: serverRouter,
            });
            return wrapFn ? wrapFn(appTree) : appTree;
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
            AppTree: (appTreeProps: Record<string, unknown>) => {
              const appTree = createElement(AppComponent, {
                ...appTreeProps,
                Component: ErrorComponent,
                router: serverRouter,
              });
              return wrapFn ? wrapFn(appTree) : appTree;
            },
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
      if (typeof errorModule.getStaticProps === "function") renderProps.__N_SSG = true;

      // Also load any dynamic() a module imported during data fetching.
      if (typeof dynamicShim.flushPreloads === "function") {
        await dynamicShim.flushPreloads();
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
        return scriptLoader.wrap(loadableModules.wrap(errorElement));
      };
      const fillRenderedHtml = (html: string) =>
        fillPagesDynamicIds(html, loadableModules.getDynamicIds(), safeJsonStringify);
      const element = createErrorElement(AppComponent, ErrorComponent);
      const headShim = await importModule(runner, "vinext/shims/head");
      if (typeof headShim.resetSSRHead === "function") headShim.resetSSRHead();
      const responseHeaders = typeof res.getHeaders === "function" ? res.getHeaders() : undefined;
      const scriptNonce = getScriptNonceFromNodeHeaderSources(req.headers, responseHeaders);
      const nonceAttr = createNonceAttribute(scriptNonce);
      const assetHeadHTML = await collectPagesDevInitialStylesheetHeadHTML(
        server,
        runner,
        [appAssetPath, errorAssetPath],
        nonceAttr,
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
      const buildErrorNextDataScript = (documentScripts: readonly ScriptProps[]) =>
        `<script id="__NEXT_DATA__" type="application/json"${nonceAttr}>${safeJsonStringify({
          props: renderProps,
          page: errorPage,
          query: parseQuery(renderUrl),
          buildId: context.buildId ?? process.env.__VINEXT_BUILD_ID ?? "development",
          isFallback: false,
          locale: context.locale,
          locales: context.locales,
          defaultLocale: context.defaultLocale,
          notFoundSrcPage: context.notFoundSrcPage,
          __vinext: {
            pageModuleUrl: errorModuleUrl ?? undefined,
            appModuleUrl: appModuleUrl ?? undefined,
            hasMiddleware: context.hasMiddleware,
            clientMiddlewareMatcher: context.clientMiddlewareMatcher,
          },
          ...(documentScripts.length > 0 ? { scriptLoader: documentScripts } : {}),
          // Last, so the placeholder can be found after the user data.
          dynamicIds: DEFERRED_PAGES_DYNAMIC_IDS,
        })}</script>`;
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
      const errorScripts = (documentScripts: readonly ScriptProps[]) =>
        `${buildErrorNextDataScript(documentScripts)}\n${errorHydrationScript}`;
      if (statusCode === 404) stripDevPagesNotFoundFramingHeaders(res);
      if (DocumentComponent) {
        await streamPageToResponse(errorPage, res, element, {
          url,
          server,
          runner,
          fontHeadHTML: "",
          assetHeadHTML,
          scripts: errorScripts,
          scriptLoader,
          // Like the page render: `ctx.defaultGetInitialProps()` gives the
          // styled-jsx styles the request nonce (Next.js render.tsx).
          scriptNonce,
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
            if (renderPageOpts.enhanceApp && FinalApp) {
              FinalApp = renderPageOpts.enhanceApp(FinalApp);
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
          fillRenderedHtml,
          extraHeaders: context.cacheControl
            ? { "Cache-Control": context.cacheControl }
            : undefined,
        });
      } else {
        // Next.js renders error pages through the same per-render styled-jsx
        // registry as pages (render.tsx), so a custom 404's `<style jsx>`
        // rules reach <head>. Loaded through the module runner, like the
        // compiled `styled-jsx/style` imports of the error page.
        const styledJsx = createPagesStyledJsxRegistry(
          (await runner.import(STYLED_JSX_RUNTIME_ID)) as PagesStyledJsxRuntime | undefined,
        );
        const bodyHtml = await tracePagesDocument(errorPage, () =>
          renderToStringAsync(styledJsx.wrap(element) as React.ReactElement),
        );
        // Same nonce as the page render's Document `styles`.
        const styledJsxHTML = styledJsx.takeStylesHTML({ nonce: scriptNonce });
        // The body rendered whole, so every next/script beforeInteractive
        // script is known before the head is built.
        const beforeInteractive = renderPagesBeforeInteractiveScripts(
          scriptLoader.takeHeadScripts(),
          { scriptNonce, crossOrigin: context.crossOrigin, disableOptimizedLoading: false },
        );
        const traceMetaHTML = getClientTraceMetadataHTML(context.clientTraceMetadata);
        const protectedAssetMarker = `data-vinext-document-asset-props-protected-${randomUUID()}`;
        const protectAssetTags = (assetHtml: string): string =>
          markDocumentAssetPropsProtectedTags(assetHtml, protectedAssetMarker);
        const protectedErrorScripts = protectAssetTags(
          applyDocumentAssetProps(
            errorScripts([]),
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
  ${protectAssetTags(beforeInteractive.head)}
  ${assetHeadHTML}
  ${traceMetaHTML}
  ${styledJsxHTML}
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
        if (context.cacheControl) res.setHeader("Cache-Control", context.cacheControl);
        res.writeHead(
          statusCode,
          statusCode === 404 && res.hasHeader("Content-Type")
            ? undefined
            : { "Content-Type": "text/html; charset=utf-8" },
        );
        res.end(fillRenderedHtml(transformedHtml));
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
    if (context.cacheControl) headers["cache-control"] = context.cacheControl;
    res.writeHead(defaultResponse.status, headers);
    res.end(await defaultResponse.text());
    return;
  }
  res.writeHead(statusCode, { "Content-Type": "text/plain" });
  res.end(`${statusCode} - Internal Server Error`);
}

import type { AppPageFontPreload } from "./app-page-execution.js";
import type { ReactFormState } from "react-dom/client";
import type { NavigationContext } from "vinext/shims/navigation";
import { VINEXT_RSC_VARY_HEADER } from "./app-rsc-cache-busting.js";
import {
  isNavigationSignalError,
  isValidNavigationSignalError,
} from "../utils/navigation-signal.js";
import { applyEdgeRuntimeHeader } from "./app-page-response.js";
import { mergeMiddlewareResponseHeaders } from "./middleware-response-headers.js";
import type { RootParams } from "vinext/shims/root-params";
import { deferUntilStreamConsumed } from "./defer-until-stream-consumed.js";
import type { InitialNavigationCacheMetadata } from "./app-ssr-stream.js";
import { markFrameworkLinkHeaders } from "./app-response-header-provenance.js";
import { getNextErrorDigest, parseNextHttpErrorDigest } from "./next-error-digest.js";
import { isAppRenderAbortError } from "./app-render-abort-error.js";
import { getDigestForWellKnownError } from "./app-rsc-errors.js";
import { isInsideUnifiedScope } from "vinext/shims/unified-request-context";
import { isStaticGenerationAccessError } from "vinext/shims/internal/headers-state";
import { resolveAppSsrWorkUnit } from "./prerender-work-unit-setup.js";
import type { AppSsrWorkUnit } from "./app-ssr-work-unit.js";
import { isBailoutToCSRError } from "vinext/shims/navigation-errors";

export { deferUntilStreamConsumed } from "./defer-until-stream-consumed.js";

export type AppPageFontData = {
  links: string[];
  preloads: readonly AppPageFontPreload[];
  styles: string[];
};

type CreateAppPageFontDataOptions = {
  getLinks: () => string[];
  getPreloads: () => AppPageFontPreload[];
  getStyles: () => string[];
};

export type AppSsrRenderResult = {
  htmlStream: ReadableStream<Uint8Array>;
  metadataReady: Promise<void>;
  renderComplete?: Promise<void>;
  capturedRscData: Promise<ArrayBuffer> | null;
  shellErrorRecovered?: boolean;
  /**
   * The special error that rejected the shell, when parallel slot not-found
   * boundaries caught it in a second render of the same payload. The document
   * is that error's, with its status.
   */
  caughtShellError?: unknown;
  /**
   * Preload `Link` header value emitted by React during SSR (via `onHeaders`),
   * already capped to `reactMaxHeadersLength`. Empty/undefined when React
   * emitted no preload headers (or emission was disabled with `0`).
   */
  linkHeader?: string;
};

export function isAppSsrRenderResult(value: unknown): value is AppSsrRenderResult {
  return (
    typeof value === "object" && value !== null && "htmlStream" in value && "metadataReady" in value
  );
}

const resolvedMetadataReady = Promise.resolve();

function normalizeAppSsrRenderResult(
  raw: ReadableStream<Uint8Array> | AppSsrRenderResult,
  fallbackCapturedRscData: Promise<ArrayBuffer> | null = null,
): AppSsrRenderResult {
  if (isAppSsrRenderResult(raw)) {
    return raw;
  }

  return {
    htmlStream: raw,
    metadataReady: resolvedMetadataReady,
    capturedRscData: fallbackCapturedRscData,
    shellErrorRecovered: false,
  };
}

/**
 * Combine the React-emitted preload `Link` header with vinext's font preload
 * `Link` header, capping the result to `reactMaxHeadersLength`.
 *
 * React already caps its own portion, but vinext emits font preloads through a
 * separate channel. Mirroring Next.js — where every preload flows through a
 * single capped `onHeaders` callback — we cap the *combined* header here,
 * keeping only whole entries that fit and dropping the rest once the limit is
 * exceeded. `0` disables emission entirely (matches React); `undefined` falls
 * back to the React default of 6000.
 *
 * React's hints (scripts/modules/styles) come first so that under a tight cap
 * the render-critical entries survive and trailing font preloads are dropped
 * first.
 */
export function buildAppPageLinkHeader(
  reactLinkHeader: string | undefined,
  fontLinkHeader: string | undefined,
  maxHeadersLength: number | undefined,
): string {
  // Matches Next.js's `defaultConfig.reactMaxHeadersLength` (and the SSR
  // renderer's fallback) so both caps agree when no config value is supplied.
  const DEFAULT_REACT_MAX_HEADERS_LENGTH = 6000;
  const limit =
    typeof maxHeadersLength === "number" ? maxHeadersLength : DEFAULT_REACT_MAX_HEADERS_LENGTH;
  if (limit <= 0) {
    return "";
  }

  const entries: string[] = [];
  for (const source of [reactLinkHeader, fontLinkHeader]) {
    if (!source) continue;
    for (const entry of source.split(", ")) {
      if (entry.length > 0) {
        entries.push(entry);
      }
    }
  }

  let header = "";
  for (const entry of entries) {
    const next = header.length === 0 ? entry : `${header}, ${entry}`;
    if (next.length > limit) {
      // React drops whole entries once the cap is exceeded; do the same.
      break;
    }
    header = next;
  }

  return header;
}

export type AppPageSsrHandler = {
  handleSsr: (
    rscStream: ReadableStream<Uint8Array>,
    navigationContext: NavigationContext | null,
    fontData: AppPageFontData,
    options?: {
      formState?: ReactFormState | null;
      scriptNonce?: string;
      basePath?: string;
      /**
       * Allow-list of OpenTelemetry propagation keys to emit as `<meta>` tags
       * in the SSR head. Sourced from `experimental.clientTraceMetadata`.
       */
      clientTraceMetadata?: readonly string[];
      /** Private marker used to identify only this render's injected trace tags. */
      clientTraceMetadataMarker?: string;
      /**
       * Maximum total length (in characters) of the preload `Link` header
       * emitted during SSR. `0` disables emission. From `reactMaxHeadersLength`
       * in `next.config`.
       */
      reactMaxHeadersLength?: number;
      rootParams?: RootParams;
      sideStream?: ReadableStream<Uint8Array>;
      capturedRscDataRef?: { value: Promise<ArrayBuffer> | null };
      /** Abort signal for a build-time PPR fallback-shell static render. */
      pprFallbackShellSignal?: AbortSignal;
      /** Aborts a streaming render whose document is given up. */
      signal?: AbortSignal;
      /** The work unit the render runs under, matching the server render's. */
      workUnit?: AppSsrWorkUnit;
      /** Route whose client references load before the render; null for none. */
      preloadRoutePattern?: string | null;
      /**
       * A boundary's document, which replaces some of the route's files: link
       * only the stylesheets of the client references it renders.
       */
      isBoundaryRender?: boolean;
      /** When true, wait for the full React tree before emitting bytes. */
      waitForAllReady?: boolean;
      /** Render is producing a static/prerendered HTML artifact. */
      isStaticGeneration?: boolean;
      /** `dynamic = "force-static"` suppresses the useSearchParams bailout. */
      isForceStatic?: boolean;
      /** Production render that may be stored under a query-free key. */
      isCacheCandidate?: boolean;
      /** Dev-only: original server error to surface in the browser overlay. */
      initialDevServerError?: unknown;
      /** Report an SSR/Fizz render failure through instrumentation. */
      onSsrError?: (error: unknown) => unknown;
      /** Mirror inline Flight chunks into Next.js's `self.__next_f` transport, or start
       *  mirroring once a function returns true. */
      mirrorNextFlight?: boolean | (() => boolean);
      /** When true, a shell render error other than a redirect, HTTP access
       *  fallback or bail-out resolves to the default `__next_error__`
       *  error-document shell (with the original flight payload and
       *  bootstrap) instead of rejecting. See handleSsr. */
      fallbackToErrorDocumentOnShellError?: boolean;
      /** Whether a caught document that can't render answers with its error
       *  shell. See handleSsr. */
      fallbackToErrorDocumentOnCaughtShellError?: boolean;
      /** Whether the RSC render threw the given shell error. See handleSsr. */
      isServerComponentError?: (error: unknown) => boolean;
      /** Whether the RSC render threw the given error as a `dynamic = "error"`
       *  request API access. See handleSsr. */
      isStaticGenerationError?: (error: unknown) => boolean;
      /** The slot or route boundaries that catch a shell error. See handleSsr. */
      resolveCaughtNotFoundBoundaries?: (
        error: unknown,
        countPageRejections: (rendered: unknown) => number,
      ) => readonly string[] | null;
      dynamicStaleTimeSeconds?: number;
      getInitialNavigationCacheMetadata?: () => InitialNavigationCacheMetadata;
    },
  ) => Promise<ReadableStream<Uint8Array> | AppSsrRenderResult>;
};

type RenderAppPageHtmlStreamOptions = {
  dynamicStaleTimeSeconds?: number;
  getInitialNavigationCacheMetadata?: () => InitialNavigationCacheMetadata;
  fontData: AppPageFontData;
  formState?: ReactFormState | null;
  navigationContext: NavigationContext | null;
  rscStream: ReadableStream<Uint8Array>;
  scriptNonce?: string;
  basePath?: string;
  /**
   * Allow-list of OpenTelemetry propagation keys (from
   * `experimental.clientTraceMetadata`) to surface as `<meta>` tags in
   * the SSR head. Undefined or empty disables emission.
   */
  clientTraceMetadata?: readonly string[];
  /** Private marker used to identify only this render's injected trace tags. */
  clientTraceMetadataMarker?: string;
  /**
   * Maximum total length (in characters) of the preload `Link` header emitted
   * during SSR. `0` disables emission. From `reactMaxHeadersLength` in
   * `next.config`.
   */
  reactMaxHeadersLength?: number;
  rootParams?: RootParams;
  ssrHandler: AppPageSsrHandler;
  /** Pre-split side stream for fused embed+capture (#981). When set,
   *  handleSsr skips its internal tee and accumulates raw RSC bytes. */
  sideStream?: ReadableStream<Uint8Array>;
  /** Out-parameter filled with accumulated raw RSC bytes after stream consumption. */
  capturedRscDataRef?: { value: Promise<ArrayBuffer> | null };
  /** Abort signal for a build-time PPR fallback-shell static render. */
  pprFallbackShellSignal?: AbortSignal;
  /**
   * Route whose client references load before the render, or null for a
   * render without a route. Undefined loads every client reference.
   */
  preloadRoutePattern?: string | null;
  /**
   * A boundary's document (not-found, forbidden, unauthorized or error), which
   * replaces the page and the layouts below the boundary: link only the
   * stylesheets of the client references it renders, not the route's.
   */
  isBoundaryRender?: boolean;
  /** When true, wait for the full React tree before emitting bytes. */
  waitForAllReady?: boolean;
  /** Render is producing a static/prerendered HTML artifact. */
  isStaticGeneration?: boolean;
  /** `dynamic = "force-static"` suppresses the useSearchParams bailout. */
  isForceStatic?: boolean;
  /** Production render that may be stored under a query-free key. */
  isCacheCandidate?: boolean;
  /** Whether handleSsr answers a shell error with the error document. Off by
   *  default: a boundary render that fails keeps rejecting. */
  fallbackToErrorDocumentOnShellError?: boolean;
  /** Whether the RSC render threw the given shell error. See handleSsr. */
  isServerComponentError?: (error: unknown) => boolean;
  /** Whether the RSC render threw the given error as a `dynamic = "error"`
   *  request API access. See handleSsr. */
  isStaticGenerationError?: (error: unknown) => boolean;
  /** The slot or route boundaries that catch a shell error. See handleSsr. */
  resolveCaughtNotFoundBoundaries?: (
    error: unknown,
    countPageRejections: (rendered: unknown) => number,
  ) => readonly string[] | null;
  /** Dev-only: original server error to surface in the browser overlay. */
  initialDevServerError?: unknown;
  /** Report an SSR/Fizz render failure through instrumentation. */
  onSsrError?: (error: unknown) => unknown;
  /** Mirror inline Flight chunks into Next.js's `self.__next_f` transport, or start
   *  mirroring once a function returns true. */
  mirrorNextFlight?: boolean | (() => boolean);
};

type RenderAppPageHtmlResponseOptions = {
  clearRequestContext: () => void;
  fontLinkHeader?: string;
  isEdgeRuntime?: boolean;
  middlewareHeaders?: Headers | null;
  status: number;
} & RenderAppPageHtmlStreamOptions;

type AppPageHtmlStreamRecoveryResult = {
  htmlStream: ReadableStream<Uint8Array> | null;
  response: Response | null;
  metadataReady: Promise<void>;
  renderComplete: Promise<void>;
  capturedRscData: Promise<ArrayBuffer> | null;
  shellErrorRecovered: boolean;
  /** React-emitted preload `Link` header (already capped). */
  linkHeader?: string;
};

type RenderAppPageHtmlStreamWithRecoveryOptions<TSpecialError> = {
  onShellRendered?: () => void;
  renderErrorBoundaryResponse: (error: unknown) => Promise<Response | null>;
  renderHtmlStream: () => Promise<ReadableStream<Uint8Array> | AppSsrRenderResult>;
  /**
   * The document of a special error that rejected the shell. With
   * `caughtDocument`, boundaries in the route's tree caught it in the page's own
   * document, which that response sends.
   */
  renderSpecialErrorResponse: (
    specialError: TSpecialError,
    caughtDocument?: AppPageCaughtShellErrorDocument,
  ) => Promise<Response>;
  resolveSpecialError: (error: unknown) => TSpecialError | null;
};

/** The page's document, rendered with the boundaries that caught its shell error. */
type AppPageCaughtShellErrorDocument = {
  htmlStream: ReadableStream<Uint8Array>;
  /** React-emitted preload `Link` header (already capped). */
  linkHeader?: string;
};

type AppPageRscErrorTracker = {
  getCapturedError: () => unknown;
  /**
   * The first error that fails the render, which Next.js's static generation
   * turns into a 500 that is never stored: any error the RSC render reports,
   * other than a cancellation or a control-flow signal (a redirect, an HTTP
   * access fallback, a bail-out to client rendering, dynamic server usage).
   * A boundary that catches it in the document doesn't change that.
   * Ported from Next.js: packages/next/src/server/app-render/create-error-handler.tsx
   * (`renderErrorsByDigest`), read by app-render.tsx's prerenderToStream.
   *
   * Without one, the first userland error the document's SSR render reported
   * (a client component that threw, even one React recovered by rendering it
   * on the client): anything but a cancellation, a bail-out to client
   * rendering, a navigation signal or an error the RSC render reported.
   * Ported from Next.js: app-render.tsx (`response.ssrErrors` filtered with
   * create-error-handler.tsx's `isUserLandError`).
   */
  getCapturedRenderError: () => { thrownValue: unknown } | null;
  /**
   * Returns the first NEXT_REDIRECT or NEXT_HTTP_ERROR_FALLBACK error captured
   * during the RSC render, if any. Whether it set the render's status depends
   * on whether it rejected the document's shell.
   */
  getCapturedSpecialError: () => unknown;
  /**
   * The special errors the RSC render threw with the digest of `error`. The
   * SSR shell rejects with its own copy, decoded from the Flight digest, which
   * loses server-side markers such as generateMetadata()'s.
   */
  getCapturedSpecialErrors: (error: unknown) => readonly unknown[];
  /**
   * Every notFound(), forbidden() or unauthorized() the RSC render threw,
   * whatever its status, as the boundaries in a document can catch each.
   */
  getCapturedAccessFallbackErrors: () => readonly unknown[];
  isCapturedError: (error: unknown) => boolean;
  /**
   * Whether the RSC render threw the given error, or the error with its
   * digest, as a `dynamic = "error"` route's request API access, which fails
   * static generation.
   */
  isStaticGenerationError: (error: unknown) => boolean;
  onRenderError: (error: unknown, requestInfo: unknown, errorContext: unknown) => unknown;
  /**
   * Record an error the document's SSR render reported. A userland one fails
   * the render when no RSC error did (see `getCapturedRenderError`).
   */
  onSsrRenderError: (error: unknown) => void;
};

/** What an SSR error handler reads and records on the RSC render's tracker. */
export type AppPageSsrErrorTracker = Pick<
  AppPageRscErrorTracker,
  "isCapturedError" | "onSsrRenderError"
>;

export function createAppPageSsrErrorHandler(
  baseOnError: (error: unknown, requestInfo: unknown, errorContext: unknown) => unknown,
  rscErrorTracker: AppPageSsrErrorTracker,
): (error: unknown) => unknown {
  return (error) => {
    if (isAppRenderAbortError(error)) return undefined;
    if (rscErrorTracker.isCapturedError(error)) return getNextErrorDigest(error) ?? undefined;
    rscErrorTracker.onSsrRenderError(error);
    return baseOnError(error, undefined, undefined);
  };
}

export function createAppPageFontData(options: CreateAppPageFontDataOptions): AppPageFontData {
  return {
    links: options.getLinks(),
    preloads: options.getPreloads(),
    styles: options.getStyles(),
  };
}

export async function renderAppPageHtmlStream(
  options: RenderAppPageHtmlStreamOptions,
): Promise<AppSsrRenderResult> {
  const ssrOptions = {
    formState: options.formState ?? null,
    scriptNonce: options.scriptNonce,
    basePath: options.basePath,
    clientTraceMetadata: options.clientTraceMetadata,
    clientTraceMetadataMarker: options.clientTraceMetadataMarker,
    reactMaxHeadersLength: options.reactMaxHeadersLength,
    rootParams: options.rootParams,
    sideStream: options.sideStream,
    capturedRscDataRef: options.capturedRscDataRef,
    pprFallbackShellSignal: options.pprFallbackShellSignal,
    preloadRoutePattern: options.preloadRoutePattern,
    isBoundaryRender: options.isBoundaryRender,
    waitForAllReady: options.waitForAllReady,
    isStaticGeneration: options.isStaticGeneration,
    isForceStatic: options.isForceStatic,
    isCacheCandidate: options.isCacheCandidate,
    initialDevServerError: options.initialDevServerError,
    onSsrError: options.onSsrError,
    mirrorNextFlight: options.mirrorNextFlight,
    fallbackToErrorDocumentOnShellError: options.fallbackToErrorDocumentOnShellError,
    isServerComponentError: options.isServerComponentError,
    isStaticGenerationError: options.isStaticGenerationError,
    resolveCaughtNotFoundBoundaries: options.resolveCaughtNotFoundBoundaries,
    dynamicStaleTimeSeconds: options.dynamicStaleTimeSeconds,
    getInitialNavigationCacheMetadata: options.getInitialNavigationCacheMetadata,
    workUnit: resolveAppSsrWorkUnit(),
  };

  const rawResult = await options.ssrHandler.handleSsr(
    options.rscStream,
    options.navigationContext,
    options.fontData,
    ssrOptions,
  );

  return normalizeAppSsrRenderResult(rawResult, options.capturedRscDataRef?.value ?? null);
}

export async function renderAppPageHtmlResponse(
  options: RenderAppPageHtmlResponseOptions,
): Promise<Response> {
  const { htmlStream, linkHeader: reactLinkHeader } = await renderAppPageHtmlStream(options);
  return buildAppPageHtmlDocumentResponse(htmlStream, { ...options, reactLinkHeader });
}

/**
 * Runs `clearRequestContext` once the HTTP layer has read the document to the
 * end, or the document errors or is cancelled. `beforeClear` runs first, in
 * each of those cases.
 *
 * A cancelled document keeps its request context when it runs in a unified
 * request scope. The RSC render isn't stopped by the cancel, so Server
 * Components that resume afterwards still call `cookies()` and `headers()`.
 * That scope is a context object of its own for this request, so nothing else
 * reads what is kept. Outside one, the state is module-level and is cleared.
 */
export function deferAppPageRequestContextCleanup(
  htmlStream: ReadableStream<Uint8Array>,
  clearRequestContext: () => void,
  beforeClear?: () => void,
): ReadableStream<Uint8Array> {
  let cancelled = false;
  return deferUntilStreamConsumed(
    htmlStream,
    () => {
      beforeClear?.();
      if (cancelled && isInsideUnifiedScope()) return;
      clearRequestContext();
    },
    undefined,
    () => {
      cancelled = true;
    },
  );
}

export function buildAppPageHtmlDocumentResponse(
  htmlStream: ReadableStream<Uint8Array>,
  options: {
    clearRequestContext: () => void;
    fontLinkHeader?: string;
    isEdgeRuntime?: boolean;
    middlewareHeaders?: Headers | null;
    reactLinkHeader?: string;
    reactMaxHeadersLength?: number;
    status: number;
  },
): Response {
  // Defer clearRequestContext() until the stream is fully consumed by the HTTP
  // layer. Calling it synchronously here would race the lazy RSC/SSR pipeline:
  // components execute while the stream is being pulled, not when the handle
  // is first returned. See: https://github.com/cloudflare/vinext/issues/660
  const safeStream = deferAppPageRequestContextCleanup(htmlStream, () =>
    options.clearRequestContext(),
  );

  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    Vary: VINEXT_RSC_VARY_HEADER,
  });

  applyEdgeRuntimeHeader(headers, options.isEdgeRuntime);

  mergeMiddlewareResponseHeaders(headers, options.middlewareHeaders ?? null);
  const frameworkLinkHeader = buildAppPageLinkHeader(
    options.reactLinkHeader,
    options.fontLinkHeader,
    options.reactMaxHeadersLength,
  );
  if (frameworkLinkHeader) {
    headers.append("Link", frameworkLinkHeader);
  }

  const response = new Response(safeStream, {
    status: options.status,
    headers,
  });
  markFrameworkLinkHeaders(response.headers, frameworkLinkHeader);
  return response;
}

export async function renderAppPageHtmlStreamWithRecovery<TSpecialError>(
  options: RenderAppPageHtmlStreamWithRecoveryOptions<TSpecialError>,
): Promise<AppPageHtmlStreamRecoveryResult> {
  try {
    const rawResult = await options.renderHtmlStream();
    const {
      htmlStream,
      metadataReady,
      renderComplete,
      capturedRscData,
      linkHeader,
      shellErrorRecovered,
      caughtShellError,
    } = normalizeAppSsrRenderResult(rawResult);
    options.onShellRendered?.();
    const caughtSpecialError =
      caughtShellError === undefined ? null : options.resolveSpecialError(caughtShellError);
    if (caughtSpecialError) {
      return {
        htmlStream: null,
        response: await options.renderSpecialErrorResponse(caughtSpecialError, {
          htmlStream,
          linkHeader,
        }),
        metadataReady: resolvedMetadataReady,
        renderComplete: renderComplete ?? resolvedMetadataReady,
        capturedRscData: null,
        shellErrorRecovered: false,
      };
    }
    return {
      htmlStream,
      response: null,
      metadataReady,
      renderComplete: renderComplete ?? resolvedMetadataReady,
      capturedRscData,
      shellErrorRecovered: shellErrorRecovered === true,
      linkHeader,
    };
  } catch (error) {
    const specialError = options.resolveSpecialError(error);
    if (specialError) {
      return {
        htmlStream: null,
        response: await options.renderSpecialErrorResponse(specialError),
        metadataReady: resolvedMetadataReady,
        renderComplete: resolvedMetadataReady,
        capturedRscData: null,
        shellErrorRecovered: false,
      };
    }

    const boundaryResponse = await options.renderErrorBoundaryResponse(error);
    if (boundaryResponse) {
      return {
        htmlStream: null,
        response: boundaryResponse,
        metadataReady: resolvedMetadataReady,
        renderComplete: resolvedMetadataReady,
        capturedRscData: null,
        shellErrorRecovered: false,
      };
    }

    throw error;
  }
}

/**
 * Whether an RSC error fails the render, as Next.js's
 * `createReactServerErrorHandler` decides what goes into `renderErrorsByDigest`.
 * A navigation-like digest counts as control flow only when it is well formed,
 * as Next.js's `isRedirectError` and `isHTTPAccessFallbackError` require.
 * React's large-document diagnostic is a warning, not a failure
 * (packages/next/src/server/app-render/react-large-shell-error.ts).
 */
function isReactLargeShellError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message.startsWith("This rendered a large document (>")
  );
}

function isRenderFailure(error: unknown): boolean {
  if (isAppRenderAbortError(error)) return false;
  if (isReactLargeShellError(error)) return false;
  if (getDigestForWellKnownError(error) === undefined) return true;
  return isNavigationSignalError(error) && !isValidNavigationSignalError(error);
}

const NEXT_ROUTER_HTTP_ACCESS_FALLBACK_STATUSES = new Set([401, 403, 404]);
const NEXT_ROUTER_REDIRECT_STATUSES = new Set([303, 307, 308]);

/**
 * Next.js's strict `isNextRouterError`: a well-formed
 * `NEXT_HTTP_ERROR_FALLBACK;<401|403|404>` or
 * `NEXT_REDIRECT;<push|replace>;<url>;<303|307|308>;` digest. Unlike
 * `isValidNavigationSignalError`, it accepts neither the legacy
 * `NEXT_NOT_FOUND` digest nor a redirect without a type.
 * Ported from Next.js: packages/next/src/client/components/is-next-router-error.ts
 * (`isHTTPAccessFallbackError`, `isRedirectError`).
 */
function isStrictNextRouterError(error: unknown): boolean {
  if (
    typeof error !== "object" ||
    error === null ||
    !("digest" in error) ||
    typeof error.digest !== "string"
  ) {
    return false;
  }
  const parts = error.digest.split(";");
  const [code, second] = parts;
  if (code === "NEXT_HTTP_ERROR_FALLBACK") {
    return NEXT_ROUTER_HTTP_ACCESS_FALLBACK_STATUSES.has(Number(second));
  }
  return (
    code === "NEXT_REDIRECT" &&
    (second === "push" || second === "replace") &&
    NEXT_ROUTER_REDIRECT_STATUSES.has(Number(parts.at(-2)))
  );
}

/**
 * Whether an SSR error is the app's own, as Next.js's `isUserLandError`
 * decides which of the document's errors fails a static generation. React's
 * large-document diagnostic never reaches that list.
 * Ported from Next.js: packages/next/src/server/app-render/create-error-handler.tsx
 */
function isUserLandSsrError(error: unknown): boolean {
  return (
    !isAppRenderAbortError(error) &&
    !isReactLargeShellError(error) &&
    !isBailoutToCSRError(error) &&
    !isStrictNextRouterError(error)
  );
}

export function createAppPageRscErrorTracker(
  baseOnError: (error: unknown, requestInfo: unknown, errorContext: unknown) => unknown,
  /** Told of the render's first failure (see `getCapturedRenderError`). */
  onRenderFailure?: (error: unknown) => void,
): AppPageRscErrorTracker {
  let capturedError: unknown = null;
  let capturedSpecialError: unknown = null;
  let capturedRenderError: { thrownValue: unknown } | null = null;
  let capturedSsrRenderError: { thrownValue: unknown } | null = null;
  const capturedErrors = new Set<unknown>();
  const capturedDigests = new Set<string>();
  const staticGenerationErrors = new Set<unknown>();
  const staticGenerationDigests = new Set<string>();
  const specialErrorsByDigest = new Map<string, unknown[]>();
  const isCapturedError = (error: unknown): boolean => {
    if (capturedErrors.has(error)) return true;
    const digest = getNextErrorDigest(error);
    return digest !== null && capturedDigests.has(digest);
  };

  return {
    getCapturedError() {
      return capturedError;
    },
    getCapturedRenderError() {
      return capturedRenderError ?? capturedSsrRenderError;
    },
    getCapturedSpecialError() {
      return capturedSpecialError;
    },
    getCapturedSpecialErrors(error) {
      const digest = getNextErrorDigest(error);
      return (digest !== null && specialErrorsByDigest.get(digest)) || [];
    },
    getCapturedAccessFallbackErrors() {
      return Array.from(specialErrorsByDigest).flatMap(([digest, errors]) =>
        parseNextHttpErrorDigest(digest) ? errors : [],
      );
    },
    isCapturedError,
    isStaticGenerationError(error) {
      if (staticGenerationErrors.has(error)) return true;
      const digest = getNextErrorDigest(error);
      return digest !== null && staticGenerationDigests.has(digest);
    },
    onRenderError(error, requestInfo, errorContext) {
      const isStaticGenerationError = isStaticGenerationAccessError(error);
      if (isStaticGenerationError) staticGenerationErrors.add(error);
      if (isNavigationSignalError(error)) {
        // Navigation signal throws (NEXT_REDIRECT, NEXT_NOT_FOUND,
        // NEXT_HTTP_ERROR_FALLBACK) are not real failures, so keep the first
        // one apart from them. A bare `digest` field is NOT enough: a genuine
        // error that happens to carry a (e.g. hashed) digest is a real failure
        // and must reach the error boundary, not masquerade as a special one.
        if (capturedSpecialError === null) {
          capturedSpecialError = error;
        }
      } else {
        capturedError = error;
        capturedErrors.add(error);
      }
      if (capturedRenderError === null && isRenderFailure(error)) {
        capturedRenderError = { thrownValue: error };
        if (capturedSsrRenderError === null) onRenderFailure?.(error);
      }
      const result = baseOnError(error, requestInfo, errorContext);
      const digest = typeof result === "string" ? result : getNextErrorDigest(error);
      if (digest !== null && !isNavigationSignalError(error)) {
        capturedDigests.add(digest);
        if (isStaticGenerationError) staticGenerationDigests.add(digest);
      } else if (digest !== null) {
        specialErrorsByDigest.set(digest, [...(specialErrorsByDigest.get(digest) ?? []), error]);
      }
      return result;
    },
    onSsrRenderError(error) {
      if (capturedSsrRenderError !== null || !isUserLandSsrError(error)) return;
      if (isCapturedError(error)) return;
      capturedSsrRenderError = { thrownValue: error };
      if (capturedRenderError === null) onRenderFailure?.(error);
    },
  };
}

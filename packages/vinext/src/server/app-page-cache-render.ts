import type { ReactNode } from "react";
import type { NavigationContext } from "vinext/shims/navigation";
import type { RootParams } from "vinext/shims/root-params";
import { _consumeRequestScopedCacheLife } from "vinext/shims/cache-request-state";
import type { CacheControlMetadata } from "vinext/shims/cache-handler";
import {
  consumeDynamicUsage,
  consumeInvalidDynamicUsageError,
  isRenderDynamicLatched,
} from "vinext/shims/headers";
import { getCollectedFetchTags } from "vinext/shims/fetch-cache";
import {
  consumeAppPageRenderObservationState,
  createAppPageHtmlOutputScope,
  createAppPageRenderObservation,
  createAppPageRscOutputScope,
} from "./app-page-render-observation.js";
import {
  buildAppPageFontLinkHeader,
  resolveAppPageSpecialError,
  resolveAppPageSpecialErrorStoredHeaders,
  teeAppPageRscStreamForCapture,
  type AppPageFontPreload,
} from "./app-page-execution.js";
import {
  buildAppPageLinkHeader,
  createAppPageSsrErrorHandler,
  isAppSsrRenderResult,
  type AppPageSsrHandler,
} from "./app-page-stream.js";
import { createAppPageStaticGenerationStatusCapture } from "./app-page-static-generation-status.js";
import { readStreamAsText } from "../utils/text-stream.js";
import { buildAppPageTags } from "./implicit-tags.js";
import { recordAppPageRenderError, traceAppPageRender } from "./app-page-tracing.js";
import type { FrameworkSpan } from "./framework-tracer.js";
import { isPrerenderBuildFailingError } from "./prerender-render-error.js";

type AppPageRenderableElement = ReactNode | Record<string, ReactNode>;
type AppPageCacheRoute = {
  pattern: string;
  routeSegments: readonly string[];
};

export type RenderAppPageCacheArtifactsOptions = {
  basePath?: string;
  captureRscData: boolean;
  cleanPathname: string;
  clientTraceMetadata?: readonly string[];
  element: AppPageRenderableElement;
  getFontLinks: () => string[];
  getFontPreloads: () => AppPageFontPreload[];
  getFontStyles: () => string[];
  getNavigationContext: () => NavigationContext | null;
  loadSsrHandler: () => Promise<AppPageSsrHandler>;
  mountedSlotsHeader?: string | null;
  /** Start mirroring Flight into Next.js's `self.__next_f` once this returns true. */
  mirrorNextFlight?: () => boolean;
  navigationParams: Record<string, unknown>;
  isCapturedRscError?: (error: unknown) => boolean;
  /** Whether the RSC render threw the error as a `dynamic = "error"` access. */
  isStaticGenerationRscError?: (error: unknown) => boolean;
  onError: (error: unknown, requestInfo: unknown, errorContext: unknown) => unknown;
  onSsrError?: (error: unknown) => unknown;
  reactMaxHeadersLength?: number;
  /**
   * Render the document of a special error that rejected the shell, or return
   * null to fail the render with it.
   */
  renderShellSpecialError?: (
    error: unknown,
    /** The page's own document, in which parallel slot boundaries caught it. */
    caughtDocument?: { html: string; linkHeader?: string },
  ) => Promise<AppPageCacheSpecialErrorDocument | null>;
  /** The slot or route boundaries that catch a shell error. See handleSsr. */
  resolveCaughtNotFoundBoundaries?: (
    error: unknown,
    countPageRejections: (rendered: unknown) => number,
  ) => readonly string[] | null;
  renderToReadableStream: (
    element: AppPageRenderableElement,
    options: { onError: (error: unknown, requestInfo: unknown, errorContext: unknown) => unknown },
  ) => ReadableStream<Uint8Array>;
  rootParams?: RootParams;
  route: AppPageCacheRoute;
  waitForAllReady?: boolean;
  isForceStatic?: boolean;
};

type AppPageCacheSpecialErrorDocument = {
  /** Response headers stored with the entries, such as a redirect's `location`. */
  headers?: Record<string, string>;
  html: string;
  /** The renderer's own `Link` header, without middleware's. */
  linkHeader?: string;
  status: number;
};

export type RenderAppPageCacheArtifactsResult = {
  cacheControl?: CacheControlMetadata;
  headers?: Record<string, string>;
  html: string;
  htmlRenderObservation: ReturnType<typeof createAppPageRenderObservation>;
  linkHeader?: string;
  rscData?: ArrayBuffer;
  rscRenderObservation?: ReturnType<typeof createAppPageRenderObservation>;
  /** The status of a render whose shell ended in a special error. */
  status?: number;
  /** The first error the render reported that Next.js never stores a render with. */
  reportedError?: { error: unknown };
  tags: string[];
  /** The render used a dynamic API, so its output must not be stored. */
  usedDynamicApi: boolean;
};

/**
 * Render an App page element to HTML (and optionally its RSC payload) for cache
 * storage. Combines the RSC stream, SSR handler, observation consumption, and
 * cache-tag construction used by both normal ISR revalidation and PPR fallback
 * shell regeneration.
 */
export async function renderAppPageCacheArtifacts(
  options: RenderAppPageCacheArtifactsOptions,
): Promise<RenderAppPageCacheArtifactsResult> {
  return traceAppPageRender(options.route.pattern, "prerender", (renderSpan) =>
    renderAppPageCacheArtifactsImpl(options, renderSpan),
  );
}

async function renderAppPageCacheArtifactsImpl(
  options: RenderAppPageCacheArtifactsOptions,
  renderSpan: FrameworkSpan,
): Promise<RenderAppPageCacheArtifactsResult> {
  // As in `next build`, Next.js fails an ISR render that reports an error,
  // even one a Suspense boundary caught, so a regeneration stores nothing.
  let reportedError: { error: unknown } | undefined;
  const noteError = (error: unknown): void => {
    if (!reportedError && isPrerenderBuildFailingError(error)) reportedError = { error };
  };
  const rscStream = options.renderToReadableStream(options.element, {
    onError(error, requestInfo, errorContext) {
      recordAppPageRenderError(renderSpan, error);
      noteError(error);
      return options.onError(error, requestInfo, errorContext);
    },
  });
  const rscCapture = teeAppPageRscStreamForCapture(rscStream, options.captureRscData);
  const capturedRscDataRef: { value: Promise<ArrayBuffer> | null } = { value: null };
  const fontPreloads = options.getFontPreloads();
  const ssrHandler = await options.loadSsrHandler();
  let htmlResult: Awaited<ReturnType<AppPageSsrHandler["handleSsr"]>> | null = null;
  let specialErrorDocument: AppPageCacheSpecialErrorDocument | null = null;
  // The special error whose document rejected the shell, if one did.
  let renderedShellError: unknown;
  // A regeneration that stays static sets its status from the HTTP errors its
  // document's Suspense boundaries catch, as Next.js's static generation does.
  const staticGenerationStatus = createAppPageStaticGenerationStatusCapture(options.basePath);
  const reportSsrError = (error: unknown): unknown => {
    staticGenerationStatus.capture(error);
    noteError(error);
    if (!options.onSsrError) return undefined;
    recordAppPageRenderError(renderSpan, error);
    return options.onSsrError(error);
  };
  // A static regeneration sends the shell error's own document with the status
  // and `location` of the HTTP error that wins, which an earlier one can be.
  const withShellStatus = (
    error: unknown,
    document: AppPageCacheSpecialErrorDocument,
  ): AppPageCacheSpecialErrorDocument => {
    const shellError = resolveAppPageSpecialError(error);
    if (!shellError || document.status !== shellError.statusCode) return document;
    const statusError = staticGenerationStatus.resolveShellSpecialError(shellError);
    const headers = resolveAppPageSpecialErrorStoredHeaders(statusError, options.basePath);
    return {
      html: document.html,
      ...(document.linkHeader !== undefined ? { linkHeader: document.linkHeader } : {}),
      ...(headers ? { headers } : {}),
      status: statusError.statusCode,
    };
  };
  try {
    htmlResult = await ssrHandler.handleSsr(
      rscCapture.ssrStream,
      options.getNavigationContext(),
      {
        links: options.getFontLinks(),
        styles: options.getFontStyles(),
        preloads: fontPreloads,
      },
      {
        basePath: options.basePath,
        clientTraceMetadata: options.clientTraceMetadata,
        reactMaxHeadersLength: options.reactMaxHeadersLength,
        rootParams: options.rootParams,
        waitForAllReady: options.waitForAllReady,
        mirrorNextFlight: options.mirrorNextFlight,
        isStaticGeneration: true,
        isForceStatic: options.isForceStatic,
        fallbackToErrorDocumentOnCaughtShellError: true,
        isStaticGenerationError: options.isStaticGenerationRscError,
        preloadRoutePattern: options.route.pattern,
        resolveCaughtNotFoundBoundaries: options.resolveCaughtNotFoundBoundaries,
        onSsrError:
          options.onSsrError && options.isCapturedRscError
            ? createAppPageSsrErrorHandler(reportSsrError, options.isCapturedRscError)
            : reportSsrError,
        ...(rscCapture.sideStream
          ? {
              sideStream: rscCapture.sideStream,
              capturedRscDataRef,
            }
          : {}),
      },
    );
  } catch (error) {
    if (!options.renderShellSpecialError) throw error;
    // The page's Flight render goes on after its shell rejected. Let it finish
    // before the special-error document clears the request context, so that
    // what it does, such as reading cookies(), decides the store.
    await capturedRscDataRef.value?.catch(() => {});
    // As in Next.js, a special error that rejects the shell is the render's
    // outcome, stored with its status beside the page's RSC payload.
    specialErrorDocument = await options.renderShellSpecialError(error);
    if (!specialErrorDocument) throw error;
    renderedShellError = error;
  }
  let html = specialErrorDocument?.html ?? "";
  let linkHeader = specialErrorDocument?.linkHeader;
  if (htmlResult) {
    const htmlStream = isAppSsrRenderResult(htmlResult) ? htmlResult.htmlStream : htmlResult;
    const reactLinkHeader = isAppSsrRenderResult(htmlResult) ? htmlResult.linkHeader : undefined;
    linkHeader = buildAppPageLinkHeader(
      reactLinkHeader,
      buildAppPageFontLinkHeader(fontPreloads),
      options.reactMaxHeadersLength,
    );
    html = await readStreamAsText(htmlStream);
    const caughtShellError = isAppSsrRenderResult(htmlResult)
      ? htmlResult.caughtShellError
      : undefined;
    if (caughtShellError !== undefined) {
      await capturedRscDataRef.value?.catch(() => {});
      specialErrorDocument =
        (await options.renderShellSpecialError?.(caughtShellError, { html, linkHeader })) ?? null;
      if (!specialErrorDocument) throw caughtShellError;
      renderedShellError = caughtShellError;
      html = specialErrorDocument.html;
      linkHeader = specialErrorDocument.linkHeader;
    }
  }

  let rscData: ArrayBuffer | undefined;
  if (options.captureRscData) {
    const capturedPromise = capturedRscDataRef.value;
    if (!capturedPromise) {
      throw new Error(
        "[vinext] Expected captured RSC data while rendering app page cache artifacts",
      );
    }
    rscData = await capturedPromise;
  }

  const cacheLife = _consumeRequestScopedCacheLife();
  const tags = buildAppPageTags(
    options.cleanPathname,
    getCollectedFetchTags(),
    options.route.routeSegments,
  );
  const observationState = consumeAppPageRenderObservationState();
  consumeInvalidDynamicUsageError();
  // SSR runs in a child scope, so a client page's searchParams read there
  // reaches only the render's dynamic latch.
  const usedDynamicApi = consumeDynamicUsage() || isRenderDynamicLatched();
  if (specialErrorDocument && renderedShellError !== undefined && !usedDynamicApi) {
    specialErrorDocument = withShellStatus(renderedShellError, specialErrorDocument);
  }
  // A render that turned dynamic isn't a static one, so it keeps its 200.
  const caughtStatus =
    htmlResult && !specialErrorDocument && !usedDynamicApi ? staticGenerationStatus.get() : null;
  if (caughtStatus) specialErrorDocument = { ...caughtStatus, html, linkHeader };

  const htmlRenderObservation = createAppPageRenderObservation({
    boundaryOutcome: { kind: "success" },
    cacheability: "public",
    cacheTags: tags,
    cleanPathname: options.cleanPathname,
    completeness: "complete",
    output: createAppPageHtmlOutputScope({
      element: options.element,
      renderEpoch: null,
      rootBoundaryId: null,
      routePattern: options.route.pattern,
    }),
    params: options.navigationParams,
    state: observationState,
  });

  const result: RenderAppPageCacheArtifactsResult = {
    html,
    htmlRenderObservation,
    ...(linkHeader ? { linkHeader } : {}),
    ...(specialErrorDocument
      ? { headers: specialErrorDocument.headers, status: specialErrorDocument.status }
      : {}),
    ...(reportedError ? { reportedError } : {}),
    tags,
    usedDynamicApi,
    cacheControl:
      typeof cacheLife?.revalidate === "number"
        ? // `stale` must survive regeneration: this producer feeds
          // resolveRegeneratedAppPageCacheControl, and dropping it here would
          // widen client reuse back to the configured fallback after the first
          // background regen.
          { revalidate: cacheLife.revalidate, expire: cacheLife.expire, stale: cacheLife.stale }
        : undefined,
  };

  if (options.captureRscData) {
    result.rscData = rscData;
    result.rscRenderObservation = createAppPageRenderObservation({
      boundaryOutcome: { kind: "success" },
      cacheability: "public",
      cacheTags: tags,
      cleanPathname: options.cleanPathname,
      completeness: "complete",
      output: createAppPageRscOutputScope({
        element: options.element,
        mountedSlotsHeader: options.mountedSlotsHeader,
        renderEpoch: null,
        rootBoundaryId: null,
        routePattern: options.route.pattern,
      }),
      params: options.navigationParams,
      state: observationState,
    });
  }

  return result;
}

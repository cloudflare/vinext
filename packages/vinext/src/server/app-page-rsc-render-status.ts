import type { CdnAppPageDocument } from "vinext/shims/cdn-cache";
import type { NavigationContext } from "vinext/shims/navigation";
import type { RootParams } from "vinext/shims/root-params";
import { isRenderDynamicLatched } from "vinext/shims/headers";
import {
  buildAppPageFontLinkHeader,
  resolveAppPageShellSpecialError,
  resolveAppPageSpecialErrorStoredHeaders,
} from "./app-page-execution.js";
import {
  buildAppPageLinkHeader,
  isAppSsrRenderResult,
  type AppPageFontData,
  type AppPageSsrHandler,
} from "./app-page-stream.js";
import type { InitialNavigationCacheMetadata } from "./app-ssr-stream.js";
import { createAppPageStaticGenerationStatusCapture } from "./app-page-static-generation-status.js";
import { readStreamAsText } from "../utils/text-stream.js";

/**
 * The status of a finished RSC render, as Next.js's static generation decides
 * it from the document's render: a special error that rejects the shell, or
 * one a Suspense boundary catches, sets it.
 */
export type AppPageRscRenderStatus =
  | {
      kind: "page";
      /** The page's document, when the resolver rendered one to store. */
      document?: CdnAppPageDocument;
    }
  | { kind: "special-error"; status: number; headers?: Record<string, string> }
  /**
   * A render not stored: another error rejected the shell, or
   * generateMetadata()'s special error, whose document an RSC miss can't write.
   */
  | { kind: "unstorable" };

/** What the page's document renders with, as an HTML request renders it. */
type AppPageRscRenderDocumentOptions = {
  clientTraceMetadata?: readonly string[];
  getFontData: () => AppPageFontData;
  getInitialNavigationCacheMetadata: () => InitialNavigationCacheMetadata;
  mirrorNextFlight: () => boolean;
  reactMaxHeadersLength?: number;
};

type CreateAppPageRscRenderStatusResolverOptions = {
  basePath?: string;
  capturedRscData: Promise<ArrayBuffer>;
  /**
   * When the document's render is given up, as completed-response admission
   * gives up a body it hasn't captured by its deadline. A document rendered
   * for its status only proves nothing once given up, so it isn't stored.
   */
  deadlineAt?: number;
  /**
   * Render the page's document from the payload, to be stored beside it.
   * Without it, the document still renders for its status only, and is
   * discarded.
   */
  document?: AppPageRscRenderDocumentOptions;
  getCapturedSpecialError: () => unknown;
  getCapturedSpecialErrors: (error: unknown) => readonly unknown[];
  /**
   * Whether the render may be stored. Only then does a render without a
   * special error render its document, for its SSR errors.
   */
  isCacheCandidate: boolean;
  isForceStatic: boolean;
  loadSsrHandler: () => Promise<AppPageSsrHandler>;
  navigationContext: NavigationContext | null;
  /**
   * Report and record the document's SSR error, as an HTML request's render
   * does, whether the document is stored or rendered for its status only. A
   * userland one (a client component that threw) fails the render.
   */
  onSsrError: (error: unknown) => unknown;
  rootParams?: RootParams;
  routePattern: string;
};

const PAGE_STATUS: AppPageRscRenderStatus = { kind: "page" };

/**
 * Resolve an RSC-only render's status once its Flight payload is complete.
 * A render that may be stored, or that threw a special error, renders the
 * document from the same payload, as Next.js's static generation renders HTML
 * beside RSC: Flight can't tell where a special error sits, and a client
 * component's SSR error fails the render, as it fails every output of a
 * Next.js static generation (app-render.tsx, `response.ssrErrors` +
 * `isUserLandError`). Its server components don't run again.
 *
 * With `document`, the document is kept to store beside the payload, as
 * Next.js keeps a page's document and RSC payload in one entry.
 */
export function createAppPageRscRenderStatusResolver(
  options: CreateAppPageRscRenderStatusResolverOptions,
): () => Promise<AppPageRscRenderStatus> {
  let status: Promise<AppPageRscRenderStatus> | undefined;
  return () => (status ??= resolveAppPageRscRenderStatus(options));
}

async function resolveAppPageRscRenderStatus(
  options: CreateAppPageRscRenderStatusResolverOptions,
): Promise<AppPageRscRenderStatus> {
  const deadlineAt = options.deadlineAt;
  if (deadlineAt === undefined) return renderAppPageRscRenderStatus(options);
  const expired = new AbortController();
  const remaining = deadlineAt - Date.now();
  const timer = remaining > 0 ? setTimeout(() => expired.abort(), remaining) : undefined;
  if (timer === undefined) expired.abort();
  try {
    const status = await unlessExpired(
      renderAppPageRscRenderStatus(options, expired.signal),
      expired.signal,
      () => {},
    );
    return status ?? expiredDocumentStatus(options);
  } finally {
    clearTimeout(timer);
  }
}

/** Settle with `promise`, or with `null` once `signal` aborts. */
function unlessExpired<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  discard: (value: T) => void,
): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.then(discard, () => {});
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => {
      void promise.then(discard, () => {});
      resolve(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) discard(value);
        else resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Read the document, or cancel it and settle with `null` once `signal` aborts. */
async function readDocumentHtml(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  if (!signal) return readStreamAsText(stream);
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for (;;) {
    const result = await unlessExpired(reader.read(), signal, () => {});
    if (result === null) {
      void reader.cancel().catch(() => {});
      return null;
    }
    if (result.done) break;
    chunks.push(decoder.decode(result.value, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

/**
 * A document given up at its deadline isn't stored. A render without a
 * special error is still a 200 beside a document it would have stored, but
 * one with a special error needs its shell, and a document rendered for its
 * status only hasn't shown that no client component threw during SSR.
 */
function expiredDocumentStatus(
  options: CreateAppPageRscRenderStatusResolverOptions,
): AppPageRscRenderStatus {
  return options.document && options.getCapturedSpecialError() === null
    ? PAGE_STATUS
    : { kind: "unstorable" };
}

async function renderAppPageRscRenderStatus(
  options: CreateAppPageRscRenderStatusResolverOptions,
  signal?: AbortSignal,
): Promise<AppPageRscRenderStatus> {
  const rscData = await options.capturedRscData;
  const documentOptions = options.document;
  // A render that's never stored needs its shell only for a special error.
  if (!documentOptions && !options.isCacheCandidate && options.getCapturedSpecialError() === null) {
    return PAGE_STATUS;
  }

  const ssrHandler = await options.loadSsrHandler();
  if (signal?.aborted) return expiredDocumentStatus(options);
  const fontData = documentOptions?.getFontData() ?? { links: [], preloads: [], styles: [] };
  const clientTraceMetadataMarker =
    documentOptions?.clientTraceMetadata && documentOptions.clientTraceMetadata.length > 0
      ? crypto.randomUUID()
      : undefined;
  const staticGenerationStatus = createAppPageStaticGenerationStatusCapture(options.basePath);
  let rendered: Awaited<ReturnType<AppPageSsrHandler["handleSsr"]>> | null;
  try {
    rendered = await unlessExpired(
      ssrHandler.handleSsr(new Response(rscData).body!, options.navigationContext, fontData, {
        basePath: options.basePath,
        isForceStatic: options.isForceStatic,
        preloadRoutePattern: options.routePattern,
        rootParams: options.rootParams,
        ...(documentOptions
          ? {
              // The SSR options of an HTML request whose render may be stored.
              clientTraceMetadata: documentOptions.clientTraceMetadata,
              clientTraceMetadataMarker,
              getInitialNavigationCacheMetadata: documentOptions.getInitialNavigationCacheMetadata,
              isCacheCandidate: true,
              mirrorNextFlight: documentOptions.mirrorNextFlight,
              onSsrError(error) {
                staticGenerationStatus.capture(error);
                return options.onSsrError(error);
              },
              reactMaxHeadersLength: documentOptions.reactMaxHeadersLength,
              signal,
            }
          : {
              isStaticGeneration: true,
              // This document is discarded, but its own errors (a client
              // component that threw during SSR) are reported, and fail the
              // render. The RSC render's errors were reported already.
              onSsrError(error) {
                staticGenerationStatus.capture(error);
                return options.onSsrError(error);
              },
              signal,
            }),
      }),
      signal,
      (late) => {
        void (isAppSsrRenderResult(late) ? late.htmlStream : late).cancel().catch(() => {});
      },
    );
  } catch (error) {
    const specialError = resolveAppPageShellSpecialError(
      error,
      options.getCapturedSpecialErrors(error),
    );
    // generateMetadata()'s special error rejects the shell only for a request
    // that blocks on metadata, as an html-limited bot does. Next.js stores the
    // document beside the payload, but an RSC miss writes no special error's
    // document, and a document request that streams metadata would store a 200
    // beside it.
    if (!specialError || specialError.fromMetadata === true) return { kind: "unstorable" };
    // As in Next.js's static generation, an HTTP error the document reported
    // before the shell's can set the status instead. A document that turned
    // dynamic isn't a static render, so it keeps the shell error's own.
    const statusError = isRenderDynamicLatched()
      ? specialError
      : staticGenerationStatus.resolveShellSpecialError(specialError);
    const headers = resolveAppPageSpecialErrorStoredHeaders(statusError, options.basePath);
    // A special error's own document renders as the request does, so an RSC
    // miss stores its payload alone and leaves the document to an HTML request.
    return {
      kind: "special-error",
      status: statusError.statusCode,
      ...(headers ? { headers } : {}),
    };
  }
  if (rendered === null) return expiredDocumentStatus(options);
  const htmlStream = isAppSsrRenderResult(rendered) ? rendered.htmlStream : rendered;
  let html: string | null;
  try {
    // Without a document to store, the document still renders whole, as a
    // Suspense boundary may have caught a special error, and a client
    // component may throw after the shell.
    html = await readDocumentHtml(htmlStream, signal);
  } catch {
    // A document that fails after its shell isn't stored, as an HTML
    // request's isn't.
    return PAGE_STATUS;
  }
  if (html === null) return expiredDocumentStatus(options);
  // A client page that read its searchParams while the document rendered
  // makes the document dynamic, as it does an HTML request's.
  if (isRenderDynamicLatched()) return PAGE_STATUS;
  // A special error a Suspense boundary caught sets the static render's
  // status. As for one that rejects the shell, the RSC miss stores its payload
  // alone and leaves the document to an HTML request.
  const caughtStatus = staticGenerationStatus.get();
  if (caughtStatus) return { kind: "special-error", ...caughtStatus };
  if (!documentOptions) return PAGE_STATUS;
  const linkHeader = buildAppPageLinkHeader(
    isAppSsrRenderResult(rendered) ? rendered.linkHeader : undefined,
    buildAppPageFontLinkHeader(fontData.preloads),
    documentOptions.reactMaxHeadersLength,
  );
  if (clientTraceMetadataMarker) {
    const { stripClientTraceMetadataBlock } = await import("./client-trace-metadata.js");
    html = stripClientTraceMetadataBlock(html, clientTraceMetadataMarker);
  }
  return { kind: "page", document: { html, ...(linkHeader ? { linkHeader } : {}) } };
}

/**
 * The status Next.js sends an RSC request for a render with this status. Its
 * payload carries a redirect, so a redirect is a 200 with its `location`.
 */
export function resolveAppPageRscResponseStatus(status: number): number {
  return status >= 300 && status < 400 ? 200 : status;
}

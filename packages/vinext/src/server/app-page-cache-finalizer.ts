import { APP_RSC_RENDER_MODE_NAVIGATION, type AppRscRenderMode } from "./app-rsc-render-mode.js";
import {
  applyCdnResponseHeaders,
  captureCdnResponsePolicyHeaders,
  buildRevalidateCacheControl,
  hasExplicitNonCacheableResponsePolicy,
  NO_STORE_CACHE_CONTROL,
  STATIC_CACHE_CONTROL,
} from "./cache-control.js";
import { setCacheStateHeaders } from "./cache-headers.js";
import { NEXTJS_CACHE_HEADER, VINEXT_CACHE_HEADER } from "./headers.js";
import {
  createEmptyAppPageRenderObservationState,
  type AppPageRenderObservationState,
} from "./app-page-render-observation.js";
import {
  buildAppPageCacheValue,
  isrCacheControl,
  resolveRouteExpireSeconds,
  type AppPageCacheSetter,
} from "./isr-cache.js";
import type { AppPageSegmentData, CacheControlMetadata } from "vinext/shims/cache-handler";

import { hasQueryInvariantRenderProof, type RenderObservation } from "./cache-proof.js";
import { resolveClientStaleTimeSeconds } from "../utils/cache-control-metadata.js";
import { readStreamAsText } from "../utils/text-stream.js";
import { markFrameworkLinkHeaders } from "./app-response-header-provenance.js";
import { deferUntilStreamConsumed } from "./defer-until-stream-consumed.js";
import {
  captureRouteCacheabilityResponsePolicy,
  deferRouteCacheability,
  isRouteCacheabilityEvaluation,
  isRouteCacheabilityProbe,
  type RouteCacheabilityOutcome,
} from "vinext/shims/cacheability-classification";
import { getCdnCacheAdapter, type CdnAppPageDocument } from "vinext/shims/cdn-cache";
import {
  resolveAppPageRscResponseStatus,
  type AppPageRscRenderStatus,
} from "./app-page-rsc-render-status.js";
import type { AppPageStaticGenerationStatus } from "./app-page-static-generation-status.js";
import { appPageRenderTurnedDynamic } from "./app-page-static-to-dynamic.js";

/**
 * Splits a page payload the cache stores into its segment responses
 * (server/app-segment-data.ts), which its RSC entry carries. Present for a
 * page without Cache Components, whose static or ISR payload Next.js splits
 * as it prerenders it.
 */
export type CollectAppPageSegmentData = (
  rscData: ArrayBuffer,
) => Promise<AppPageSegmentData | null>;

/** The RSC entry's value with the segments split from its payload, if any. */
export async function withCollectedSegmentData<T extends { rscData?: ArrayBuffer | undefined }>(
  value: T,
  collect: CollectAppPageSegmentData | undefined,
): Promise<T> {
  if (!collect || !value.rscData) return value;
  try {
    const segmentData = await collect(value.rscData);
    return segmentData ? { ...value, segmentData } : value;
  } catch (error) {
    // The entry is stored whole; a segment prefetch splits it when read.
    console.error("[vinext] Segment data collection error:", error);
    return value;
  }
}

type AppPageDebugLogger = (event: string, detail: string) => void;
type AppPageRscCacheKeyBuilder = (
  pathname: string,
  mountedSlotsHeader?: string | null,
  renderMode?: AppRscRenderMode,
  interceptionContext?: string | null,
  interceptionId?: string | null,
) => string;
type AppPageRequestCacheLife = {
  revalidate?: number;
  expire?: number;
  stale?: number;
};
type BuildAppPageCacheRenderObservation = (input: {
  cacheTags: readonly string[];
  state: AppPageRenderObservationState;
}) => RenderObservation;

type FinalizeAppPageCacheabilityEvaluationOptions = {
  capturedDynamicUsageBeforeContextCleanup?: () => boolean;
  consumeDynamicUsage: () => boolean;
  consumeRenderObservationState?: () => AppPageRenderObservationState;
  getPageTags: () => string[];
  getRequestCacheLife?: () => AppPageRequestCacheLife | null;
  expireSeconds?: number;
  /**
   * `false` for routes Next.js classifies as dynamic (ƒ), which are never
   * cacheable even when a cacheLife resolves during the render.
   */
  isStaticEligible: boolean;
  /** Whether the render reported an error, which Next.js never stores. */
  renderReportedError?: () => boolean;
  /** An RSC render's status, from its document's shell. */
  resolveRscRenderStatus?: () => Promise<AppPageRscRenderStatus>;
  /**
   * A document render's stored status, once its body is complete: that of the
   * HTTP errors its Suspense boundaries caught, which a static render takes.
   */
  resolveStoredStatus?: () => AppPageStaticGenerationStatus | null;
  revalidateSeconds: number | null;
  /** Hands the CDN adapter the page's document to store beside the response. */
  captureAdmittedDocument?: (document: CdnAppPageDocument | null) => void;
};

type FinalizeAppPageHtmlCacheResponseOptions = {
  bypassInterceptionContextCache?: boolean;
  collectSegmentData?: CollectAppPageSegmentData;
  capturedDynamicUsageBeforeContextCleanup?: () => boolean;
  capturedRscDataPromise: Promise<ArrayBuffer> | null;
  cleanPathname: string;
  /** Private marker surrounding this render's injected client trace metadata. */
  clientTraceMetadataMarker?: string;
  consumeDynamicUsage: () => boolean;
  consumeRenderObservationState?: () => AppPageRenderObservationState;
  createHtmlRenderObservation: BuildAppPageCacheRenderObservation;
  createRscRenderObservation: BuildAppPageCacheRenderObservation;
  getPageTags: () => string[];
  getRequestCacheLife?: () => AppPageRequestCacheLife | null;
  isrDebug?: AppPageDebugLogger;
  isrHtmlKey: (pathname: string) => string;
  isrRscKey: AppPageRscCacheKeyBuilder;
  isrSet: AppPageCacheSetter;
  interceptionContext?: string | null;
  interceptionId?: string | null;
  omitPendingDynamicCacheState?: boolean;
  preserveClientResponseHeaders?: boolean;
  /** Whether the render reported an error, which Next.js never stores. */
  renderReportedError?: () => boolean;
  expireSeconds?: number;
  isStaticEligible: boolean;
  revalidateSeconds: number | null;
  linkHeader: string | null;
  /**
   * The status and headers stored with both entries, for a render that ended
   * in a special error: 404/403/401, or 307/308 with its `location`.
   */
  status?: number;
  headers?: Record<string, string>;
  /** See FinalizeAppPageCacheabilityEvaluationOptions. Wins over `status`. */
  resolveStoredStatus?: () => AppPageStaticGenerationStatus | null;
  /** Called when the render turns out dynamic, so its document isn't stored. */
  onDynamicRender?: () => void;
  /**
   * The build generated the page statically, so a render that turns dynamic
   * fails (app-page-static-to-dynamic.ts) instead of streaming unstored.
   */
  failsWhenTurnedDynamic?: boolean;
  /**
   * Called once with the document it stores, `"render-error"` for a render that
   * reported an error, `"turned-dynamic"` for one that fails as it turned
   * dynamic, or `null`: before its writes start, once the render is complete,
   * or at once when the response is never stored here.
   */
  onStoreDecision?: (decision: AppPageStoreDecision) => void;
  waitUntil?: (promise: Promise<void>) => void;
};

/**
 * A MISS as it is stored, and the policy a HIT of it sends. Next.js sends a
 * MISS it stores as what it stored, with the entry's policy
 * (build/templates/app-page-runtime.ts gives the response the cache entry's
 * `cacheControl`; server/response-cache/utils.ts sends the stored string, or
 * the stored RSC payload).
 */
export type AppPageStoredDocument = {
  /** The entry's policy, or `null` to keep the response's headers. */
  cacheControl: string | null;
  /** The stored document. An RSC MISS sends the payload it rendered. */
  html?: string;
  tags: readonly string[];
};

/**
 * What became of a MISS the render would store. Next.js's prerender of a page
 * whose render reported an error returns the error instead of an entry
 * (build/templates/app-page-runtime.ts, `'error' in result`).
 */
export type AppPageStoreDecision = AppPageStoredDocument | "render-error" | "turned-dynamic" | null;

type ScheduleAppPageRscCacheWriteOptions = {
  bypassInterceptionContextCache?: boolean;
  collectSegmentData?: CollectAppPageSegmentData;
  /** Hands the CDN adapter the page's document to store beside the response. */
  captureAdmittedDocument?: (document: CdnAppPageDocument | null) => void;
  capturedRscDataPromise: Promise<ArrayBuffer> | null;
  cleanPathname: string;
  consumeDynamicUsage: () => boolean;
  consumeRenderObservationState?: () => AppPageRenderObservationState;
  /** Observes the document the render's status resolution rendered, if any. */
  createHtmlRenderObservation?: BuildAppPageCacheRenderObservation;
  createRscRenderObservation: BuildAppPageCacheRenderObservation;
  dynamicUsedDuringBuild: boolean;
  getPageTags: () => string[];
  getRequestCacheLife?: () => AppPageRequestCacheLife | null;
  isrDebug?: AppPageDebugLogger;
  isrHtmlKey?: (pathname: string) => string;
  isrRscKey: AppPageRscCacheKeyBuilder;
  isrSet: AppPageCacheSetter;
  interceptionContext?: string | null;
  interceptionId?: string | null;
  mountedSlotsHeader?: string | null;
  omitPendingDynamicCacheState?: boolean;
  /** Whether the render reported an error, which Next.js never stores. */
  renderReportedError?: () => boolean;
  renderMode?: AppRscRenderMode;
  /**
   * The render's status, from its document's shell, and the page's document
   * when it rendered one to store. Without it the render is a 200.
   */
  resolveRscRenderStatus?: () => Promise<AppPageRscRenderStatus>;
  preserveClientResponseHeaders?: boolean;
  expireSeconds?: number;
  isStaticEligible: boolean;
  revalidateSeconds: number | null;
  /** See FinalizeAppPageHtmlCacheResponseOptions. */
  failsWhenTurnedDynamic?: boolean;
  /** See FinalizeAppPageHtmlCacheResponseOptions. */
  onStoreDecision?: (decision: AppPageStoreDecision) => void;
  waitUntil?: (promise: Promise<void>) => void;
};

function applyPendingDynamicCdnHeaders(
  headers: Headers,
  tags?: readonly string[],
  options: { omitCacheState?: boolean } = {},
): void {
  const cacheable = headers.get("Cache-Control") ?? "";
  applyCdnResponseHeaders(headers, { cacheControl: cacheable, pendingDynamicCheck: true, tags });
  finalizePendingCacheStateHeaders(headers, options);
}

function applyUncacheableVariantNoStoreHeaders(
  headers: Headers,
  options: { omitCacheState?: boolean } = {},
): void {
  // Request-specific RSC payloads deliberately bypass persistent caches. Make
  // that bypass explicit to every CDN adapter: an edge-managed adapter may
  // intentionally cache pending-dynamic responses, so that generic signal is
  // not strong enough.
  // The active adapter clears any stale provider-specific headers that it owns.
  applyCdnResponseHeaders(headers, { cacheControl: NO_STORE_CACHE_CONTROL });
  // Dynamic and draft responses intentionally have no cache state. Do not
  // manufacture a MISS solely because the request carried an uncacheable
  // selector variant.
  finalizePendingCacheStateHeaders(headers, {
    ...options,
    preserveMissingCacheState: true,
  });
}

function finalizePendingCacheStateHeaders(
  headers: Headers,
  options: { omitCacheState?: boolean; preserveMissingCacheState?: boolean } = {},
): void {
  const hadCacheState = headers.has(VINEXT_CACHE_HEADER) || headers.has(NEXTJS_CACHE_HEADER);
  // Either an explicitly omitted provisional state or an intentionally absent
  // mounted dynamic/draft state must remain headerless.
  if (
    options.omitCacheState === true ||
    (options.preserveMissingCacheState === true && !hadCacheState)
  ) {
    headers.delete(VINEXT_CACHE_HEADER);
    headers.delete(NEXTJS_CACHE_HEADER);
    return;
  }
  setCacheStateHeaders(headers, "MISS");
}

/**
 * The completed render's revalidate, as Next.js collects it into the render's
 * `cacheControl`: the route's, lowered by the cacheLife the render resolved
 * (a `"use cache"` scope's, or a `cacheLife()` call's).
 */
function resolveAppPageRenderRevalidate(options: {
  requestCacheLife?: AppPageRequestCacheLife | null;
  revalidateSeconds: number | null;
}): number | null {
  const { requestCacheLife, revalidateSeconds } = options;
  if (requestCacheLife?.revalidate === undefined) return revalidateSeconds;
  return revalidateSeconds === null
    ? requestCacheLife.revalidate
    : Math.min(revalidateSeconds, requestCacheLife.revalidate);
}

/**
 * Whether a render without dynamic API use still turned dynamic: Next.js's
 * runtime fails a page its build generated statically once the render's
 * `cacheControl.revalidate` is 0 (build/templates/app-page-runtime.ts in
 * 16.4.6, lines 1142-1163), which a zero cacheLife propagated from a
 * `"use cache"` scope gives without any dynamic API. Its build lists such a
 * page as dynamic, as one that used a dynamic API.
 */
function renderRevalidateReachedZero(options: {
  requestCacheLife?: AppPageRequestCacheLife | null;
  revalidateSeconds: number | null;
}): boolean {
  return appPageRenderTurnedDynamic({
    revalidate: resolveAppPageRenderRevalidate(options),
    usedDynamicApi: false,
  });
}

function resolveAppPageCacheControl(options: {
  expireSeconds?: number;
  requestCacheLife?: AppPageRequestCacheLife | null;
  revalidateSeconds: number | null;
}): CacheControlMetadata | null {
  const revalidateSeconds = resolveAppPageRenderRevalidate(options);
  const requestCacheLife = options.requestCacheLife;
  const expireSeconds =
    requestCacheLife?.expire ?? resolveRouteExpireSeconds(revalidateSeconds, options.expireSeconds);

  if (revalidateSeconds === null || Number.isNaN(revalidateSeconds) || revalidateSeconds <= 0) {
    return null;
  }

  // Callers reach this only after the render's stream drained, so the
  // request-scoped accumulation is the completed render's minimum.
  return isrCacheControl(revalidateSeconds, {
    expireSeconds,
    staleSeconds: resolveClientStaleTimeSeconds(requestCacheLife),
  });
}

function appPageCacheControlHeader(cacheControl: CacheControlMetadata): string {
  return cacheControl.revalidate === Infinity
    ? STATIC_CACHE_CONTROL
    : buildRevalidateCacheControl(cacheControl.revalidate, cacheControl.expire);
}

/**
 * The completed response replaces a streamed 200 with the status Next.js sends
 * for the render's special error, and stores that.
 */
function applyRscRenderStatus(
  outcome: RouteCacheabilityOutcome,
  renderStatus: AppPageRscRenderStatus,
): RouteCacheabilityOutcome {
  if (renderStatus.kind === "page") return outcome;
  if (renderStatus.kind === "unstorable") {
    return { cacheable: false, reason: "render ended in a special error Next.js doesn't store" };
  }
  return {
    ...outcome,
    status: resolveAppPageRscResponseStatus(renderStatus.status),
    ...(renderStatus.headers ? { headers: renderStatus.headers } : {}),
  };
}

/** Hand an adapter the document; its failure never holds back admission. */
function settleAdmittedDocument(
  capture: ((document: CdnAppPageDocument | null) => void) | undefined,
  document: CdnAppPageDocument | null,
): void {
  try {
    capture?.(document);
  } catch (error) {
    console.error("[vinext] CDN adapter document capture error:", error);
  }
}

function finalizeEvaluatedAppPageResponse(
  response: Response,
  options: FinalizeAppPageCacheabilityEvaluationOptions,
): Response | null {
  if (!isRouteCacheabilityEvaluation()) return null;
  const complete = deferRouteCacheability();
  if (!complete) {
    settleAdmittedDocument(options.captureAdmittedDocument, null);
    return response;
  }
  captureRouteCacheabilityResponsePolicy(captureCdnResponsePolicyHeaders(response.headers));

  const admit = (renderStatus?: AppPageRscRenderStatus): void => {
    const observationState = options.consumeRenderObservationState?.();
    const requestCacheLife = options.getRequestCacheLife?.();
    const cacheControl = resolveAppPageCacheControl({
      expireSeconds: options.expireSeconds,
      requestCacheLife,
      revalidateSeconds: options.revalidateSeconds,
    });
    const outcome: RouteCacheabilityOutcome = cacheControl
      ? {
          cacheable: true,
          cacheControl: appPageCacheControlHeader(cacheControl),
          ...(observationState && !observationState.requestApis.includes("searchParams")
            ? { searchParamsUnread: true }
            : {}),
          ...(cacheControl.stale !== undefined ? { staleTimeSeconds: cacheControl.stale } : {}),
          tags: options.getPageTags(),
        }
      : renderRevalidateReachedZero({
            requestCacheLife,
            revalidateSeconds: options.revalidateSeconds,
          })
        ? // Turned dynamic as a dynamic API use does: the probe lists the
          // route dynamic, and a static candidate's render fails.
          { cacheable: false, dynamicUsage: true, reason: "render revalidate reached 0" }
        : { cacheable: false, reason: "render did not produce a cache policy" };
    const storedStatus = renderStatus ? null : (options.resolveStoredStatus?.() ?? null);
    const admitted = renderStatus
      ? applyRscRenderStatus(outcome, renderStatus)
      : storedStatus && outcome.cacheable
        ? {
            ...outcome,
            status: storedStatus.status,
            ...(storedStatus.headers ? { headers: storedStatus.headers } : {}),
          }
        : outcome;
    // Every query shares the document's entry too.
    settleAdmittedDocument(
      options.captureAdmittedDocument,
      admitted.cacheable && admitted.searchParamsUnread === true && renderStatus?.kind === "page"
        ? (renderStatus.document ?? null)
        : null,
    );
    complete(admitted);
  };

  let completed = false;
  const finish = (): void => {
    if (completed) return;
    completed = true;

    let ineligible: RouteCacheabilityOutcome | undefined;
    if (
      options.capturedDynamicUsageBeforeContextCleanup?.() === true ||
      options.consumeDynamicUsage()
    ) {
      ineligible = {
        cacheable: false,
        dynamicUsage: true,
        reason: "dynamic API used during render",
      };
    } else if (options.renderReportedError?.() === true && !isRouteCacheabilityProbe()) {
      // Only this render is unstorable. The deploy probe classifies the route.
      ineligible = { cacheable: false, reason: "render reported an error", renderError: true };
    } else if (options.isStaticEligible === false) {
      ineligible = { cacheable: false, reason: "route is not statically generated" };
    } else if (
      response.headers.has("set-cookie") ||
      hasExplicitNonCacheableResponsePolicy(response.headers)
    ) {
      ineligible = { cacheable: false, reason: "response explicitly opts out of shared caching" };
    }
    if (ineligible) {
      options.consumeRenderObservationState?.();
      settleAdmittedDocument(options.captureAdmittedDocument, null);
      complete(ineligible);
      return;
    }
    if (!options.resolveRscRenderStatus) {
      admit();
      return;
    }
    // The document renders before the render's cacheLife and observations are
    // consumed, which its navigation cache metadata reads as an HTML request's
    // does.
    void options.resolveRscRenderStatus().then(
      (renderStatus) => {
        // The document rendered beside the payload can report an error too.
        if (options.renderReportedError?.() === true && !isRouteCacheabilityProbe()) {
          options.consumeRenderObservationState?.();
          settleAdmittedDocument(options.captureAdmittedDocument, null);
          complete({ cacheable: false, reason: "render reported an error", renderError: true });
          return;
        }
        admit(renderStatus);
      },
      () => {
        options.consumeRenderObservationState?.();
        settleAdmittedDocument(options.captureAdmittedDocument, null);
        complete({ cacheable: false, reason: "render status could not be resolved" });
      },
    );
  };

  if (!response.body) {
    finish();
    return response;
  }
  return new Response(deferUntilStreamConsumed(response.body, finish), {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/**
 * Complete probe/admission classification for an App Page response that does
 * not enter the ISR cache-write path. Ordinary requests pass through unchanged.
 */
export function finalizeAppPageCacheabilityEvaluationResponse(
  response: Response,
  options: FinalizeAppPageCacheabilityEvaluationOptions,
): Response {
  return finalizeEvaluatedAppPageResponse(response, options) ?? response;
}

export function finalizeAppPageHtmlCacheResponse(
  response: Response,
  options: FinalizeAppPageHtmlCacheResponseOptions,
): Response {
  const probeResponse = finalizeEvaluatedAppPageResponse(response, options);
  if (probeResponse) {
    // The CDN adapter stores the completed response, not this render.
    options.onStoreDecision?.(null);
    if (options.capturedRscDataPromise) {
      const adapter = getCdnCacheAdapter();
      if (adapter.captureAppPageRscData) {
        adapter.captureAppPageRscData(options.capturedRscDataPromise);
      } else {
        void options.capturedRscDataPromise.catch(() => {});
      }
    }
    return probeResponse;
  }
  if (options.bypassInterceptionContextCache === true) {
    options.onStoreDecision?.(null);
    void options.capturedRscDataPromise?.catch(() => {});
    const headers = new Headers(response.headers);
    applyUncacheableVariantNoStoreHeaders(headers, {
      omitCacheState: options.omitPendingDynamicCacheState === true,
    });
    const clientResponse = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
    markFrameworkLinkHeaders(clientResponse.headers, options.linkHeader);
    return clientResponse;
  }
  // A redirect has no body, so its entry stores an empty document.
  const [streamForClient, streamForCache] = response.body ? response.body.tee() : [null, null];
  const htmlKey = options.isrHtmlKey(options.cleanPathname);
  const rscKey = options.isrRscKey(
    options.cleanPathname,
    null,
    undefined,
    options.interceptionContext,
    options.interceptionId,
  );
  const clientHeaders = new Headers(response.headers);
  if (options.preserveClientResponseHeaders !== true) {
    applyPendingDynamicCdnHeaders(clientHeaders, options.getPageTags(), {
      omitCacheState: options.omitPendingDynamicCacheState === true,
    });
  }

  let decided = false;
  const decideStore = (stored: AppPageStoreDecision): void => {
    if (decided) return;
    decided = true;
    options.onStoreDecision?.(stored);
  };
  const cachePromise = (async () => {
    try {
      let cachedHtml = streamForCache ? await readStreamAsText(streamForCache) : "";
      // The page's Flight render can outlive a document it didn't render, such
      // as a special error's, and the store reads what that render observed.
      const rscData = options.capturedRscDataPromise
        ? await options.capturedRscDataPromise
        : undefined;

      if (
        options.capturedDynamicUsageBeforeContextCleanup?.() === true ||
        options.consumeDynamicUsage()
      ) {
        options.isrDebug?.("HTML cache write skipped (dynamic usage during render)", htmlKey);
        options.onDynamicRender?.();
        if (options.failsWhenTurnedDynamic === true) decideStore("turned-dynamic");
        return;
      }
      if (options.renderReportedError?.()) {
        options.isrDebug?.("HTML cache write skipped (render reported an error)", htmlKey);
        decideStore("render-error");
        return;
      }

      const requestCacheLife = options.getRequestCacheLife?.();
      const cacheControl = resolveAppPageCacheControl({
        expireSeconds: options.expireSeconds,
        requestCacheLife,
        revalidateSeconds: options.revalidateSeconds,
      });
      if (!cacheControl) {
        if (
          renderRevalidateReachedZero({
            requestCacheLife,
            revalidateSeconds: options.revalidateSeconds,
          })
        ) {
          options.isrDebug?.("HTML cache write skipped (render revalidate reached 0)", htmlKey);
          if (options.failsWhenTurnedDynamic === true) decideStore("turned-dynamic");
          return;
        }
        options.isrDebug?.("HTML cache write skipped (no cache policy)", htmlKey);
        return;
      }

      if (options.clientTraceMetadataMarker) {
        const { stripClientTraceMetadataBlock } = await import("./client-trace-metadata.js");
        cachedHtml = stripClientTraceMetadataBlock(cachedHtml, options.clientTraceMetadataMarker);
      }

      const pageTags = options.getPageTags();
      const observationState =
        options.consumeRenderObservationState?.() ?? createEmptyAppPageRenderObservationState();
      const htmlRenderObservation = options.createHtmlRenderObservation({
        cacheTags: pageTags,
        state: observationState,
      });
      const rscRenderObservation = options.createRscRenderObservation({
        cacheTags: pageTags,
        state: observationState,
      });
      const linkHeader = options.linkHeader;
      // The body is complete, so the render has reported every error.
      const storedStatus = options.resolveStoredStatus?.() ?? null;
      const status = storedStatus?.status ?? options.status ?? 200;
      const storedHeaders = storedStatus?.headers
        ? { ...options.headers, ...storedStatus.headers }
        : options.headers;
      // Every query shares these entries, so a render not proven to leave the
      // query unread is never stored.
      if (
        !hasQueryInvariantRenderProof(htmlRenderObservation) ||
        !hasQueryInvariantRenderProof(rscRenderObservation)
      ) {
        options.isrDebug?.("HTML cache write skipped (searchParams not proven unread)", htmlKey);
        return;
      }
      // Next.js sends the document it stores, whose policy is now known: the
      // render completed without dynamic usage, which the pending policy waits
      // for (shims/cdn-cache.ts). It sends it once its entry, the payload
      // included, is set (server/response-cache/index.ts, v16.4.6), so a
      // navigation right after it hits. The segment data follows in a second
      // write, so the response never waits on its collection: an entry
      // without it is split when a segment is read.
      const storeDecision = {
        cacheControl:
          options.preserveClientResponseHeaders === true
            ? null
            : appPageCacheControlHeader(cacheControl),
        html: cachedHtml,
        tags: pageTags,
      };
      const writes = [
        options.isrSet(
          htmlKey,
          buildAppPageCacheValue(
            cachedHtml,
            undefined,
            status,
            htmlRenderObservation,
            linkHeader ? { ...storedHeaders, link: linkHeader } : storedHeaders,
          ),
          { cacheControl, tags: pageTags },
        ),
      ];

      const rscValue = rscData
        ? buildAppPageCacheValue("", rscData, status, rscRenderObservation, storedHeaders)
        : undefined;
      if (rscValue) {
        writes.push(options.isrSet(rscKey, rscValue, { cacheControl, tags: pageTags }));
      }

      await Promise.all(writes);
      options.isrDebug?.("HTML cache written", htmlKey);
      decideStore(storeDecision);

      if (rscValue && status === 200 && options.collectSegmentData) {
        const withSegments = await withCollectedSegmentData(rscValue, options.collectSegmentData);
        if (withSegments !== rscValue) {
          await options.isrSet(rscKey, withSegments, { cacheControl, tags: pageTags });
        }
      }
    } catch (cacheError) {
      console.error("[vinext] ISR cache write error:", cacheError);
    } finally {
      decideStore(null);
    }
  })();

  options.waitUntil?.(cachePromise);

  const clientResponse = new Response(streamForClient, {
    status: response.status,
    statusText: response.statusText,
    headers: clientHeaders,
  });
  markFrameworkLinkHeaders(clientResponse.headers, options.linkHeader);
  return clientResponse;
}

export function finalizeAppPageRscCacheResponse(
  response: Response,
  options: ScheduleAppPageRscCacheWriteOptions,
): Response {
  const probeResponse = finalizeEvaluatedAppPageResponse(response, options);
  if (probeResponse) {
    // The CDN adapter stores the completed response, not this render.
    options.onStoreDecision?.(null);
    void options.capturedRscDataPromise?.catch(() => {});
    return probeResponse;
  }
  settleAdmittedDocument(options.captureAdmittedDocument, null);
  // Persisting to the ISR store and finalizing the client-facing headers are
  // independent decisions. Mounted-slot and unverified-interception variants
  // are deliberately never stored, but a fresh MISS stream can still reach a
  // dynamic API after the cache policy was chosen, so shared caches must not
  // keep it either way. An explicit no-store policy is required because
  // edge-managed adapters may cache pending-dynamic responses.
  scheduleAppPageRscCacheWrite(options);

  const isUncacheableVariant =
    Boolean(options.mountedSlotsHeader) || options.bypassInterceptionContextCache === true;
  if (options.preserveClientResponseHeaders === true && !isUncacheableVariant) {
    return response;
  }

  const clientHeaders = new Headers(response.headers);
  if (isUncacheableVariant) {
    applyUncacheableVariantNoStoreHeaders(clientHeaders, {
      omitCacheState: options.omitPendingDynamicCacheState === true,
    });
  } else {
    applyPendingDynamicCdnHeaders(clientHeaders, options.getPageTags(), {
      omitCacheState: options.omitPendingDynamicCacheState === true,
    });
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: clientHeaders,
  });
}

export function scheduleAppPageRscCacheWrite(
  options: ScheduleAppPageRscCacheWriteOptions,
): boolean {
  const capturedRscDataPromise = options.capturedRscDataPromise;
  if (
    !capturedRscDataPromise ||
    options.dynamicUsedDuringBuild ||
    options.mountedSlotsHeader ||
    options.bypassInterceptionContextCache === true
  ) {
    options.onStoreDecision?.(
      options.failsWhenTurnedDynamic === true &&
        options.dynamicUsedDuringBuild &&
        !options.mountedSlotsHeader &&
        options.bypassInterceptionContextCache !== true
        ? "turned-dynamic"
        : null,
    );
    return false;
  }
  let decided = false;
  const decideStore = (decision: AppPageStoreDecision): void => {
    if (decided) return;
    decided = true;
    options.onStoreDecision?.(decision);
  };

  const rscKey = options.isrRscKey(
    options.cleanPathname,
    null,
    options.renderMode,
    options.interceptionContext,
    options.interceptionId,
  );
  const cachePromise = (async () => {
    try {
      const rscData = await capturedRscDataPromise;

      if (options.consumeDynamicUsage()) {
        options.isrDebug?.("RSC cache write skipped (dynamic usage during render)", rscKey);
        if (options.failsWhenTurnedDynamic === true) decideStore("turned-dynamic");
        return;
      }

      // Like Next.js, store the status and `location` of a special error that
      // rejects the document's shell. Replay sends a redirect as a 200. The
      // document renders before the render's cacheLife and observations are
      // consumed, which its navigation cache metadata reads as an HTML
      // request's does.
      const renderStatus = (await options.resolveRscRenderStatus?.()) ?? { kind: "page" };
      // Read after the document rendered beside the payload, which can report one too.
      if (options.renderReportedError?.()) {
        options.isrDebug?.("RSC cache write skipped (render reported an error)", rscKey);
        decideStore("render-error");
        return;
      }
      const requestCacheLife = options.getRequestCacheLife?.();
      const cacheControl = resolveAppPageCacheControl({
        expireSeconds: options.expireSeconds,
        requestCacheLife,
        revalidateSeconds: options.revalidateSeconds,
      });
      if (!cacheControl) {
        if (
          renderRevalidateReachedZero({
            requestCacheLife,
            revalidateSeconds: options.revalidateSeconds,
          })
        ) {
          options.isrDebug?.("RSC cache write skipped (render revalidate reached 0)", rscKey);
          if (options.failsWhenTurnedDynamic === true) decideStore("turned-dynamic");
          return;
        }
        options.isrDebug?.("RSC cache write skipped (no cache policy)", rscKey);
        return;
      }

      const pageTags = options.getPageTags();
      const observationState =
        options.consumeRenderObservationState?.() ?? createEmptyAppPageRenderObservationState();
      const rscRenderObservation = options.createRscRenderObservation({
        cacheTags: pageTags,
        state: observationState,
      });
      // Every query shares this entry, so a render not proven to leave the
      // query unread is never stored.
      if (!hasQueryInvariantRenderProof(rscRenderObservation)) {
        options.isrDebug?.("RSC cache write skipped (searchParams not proven unread)", rscKey);
        return;
      }
      if (renderStatus.kind === "unstorable") {
        options.isrDebug?.("RSC cache write skipped (unstorable special error)", rscKey);
        return;
      }
      // Next.js sends the payload it stores with the entry's policy, once the
      // entry is set: its response cache awaits `incrementalCache.set` before
      // it returns the entry (server/response-cache/index.ts, v16.4.6), so the
      // next request hits. The segment data follows in a second write, so
      // the response never waits on its collection: an entry without it is
      // split when a segment is read.
      const storeDecision = {
        cacheControl:
          options.preserveClientResponseHeaders === true
            ? null
            : appPageCacheControlHeader(cacheControl),
        tags: pageTags,
      };
      const rscValue =
        renderStatus.kind === "special-error"
          ? buildAppPageCacheValue(
              "",
              rscData,
              renderStatus.status,
              rscRenderObservation,
              renderStatus.headers,
            )
          : buildAppPageCacheValue("", rscData, 200, rscRenderObservation);

      // Next.js keeps a page's document and RSC payload in one entry, so an
      // RSC miss stores the document as well, and both parts become readable
      // at once: incrementalCache.set writes the entry whole
      // (server/response-cache/index.ts and build/templates/app-page.ts,
      // v16.4.6). Two entries here, so the document is written first: once
      // the payload hits, its document does too. Written after the payload's
      // segment collection, an HTML request that followed the first payload
      // HIT missed the document and rendered it again.
      const document = renderStatus.kind === "page" ? renderStatus.document : undefined;
      if (document && options.isrHtmlKey && options.createHtmlRenderObservation) {
        const htmlKey = options.isrHtmlKey(options.cleanPathname);
        const htmlRenderObservation = options.createHtmlRenderObservation({
          cacheTags: pageTags,
          state: observationState,
        });
        if (hasQueryInvariantRenderProof(htmlRenderObservation)) {
          await options.isrSet(
            htmlKey,
            buildAppPageCacheValue(
              document.html,
              undefined,
              200,
              htmlRenderObservation,
              document.linkHeader ? { link: document.linkHeader } : undefined,
            ),
            { cacheControl, tags: pageTags },
          );
          options.isrDebug?.("HTML cache written", htmlKey);
        } else {
          options.isrDebug?.("HTML cache write skipped (searchParams not proven unread)", htmlKey);
        }
      }

      await options.isrSet(rscKey, rscValue, { cacheControl, tags: pageTags });
      options.isrDebug?.("RSC cache written", rscKey);
      decideStore(storeDecision);

      // Only the page's own payload variant carries its segments.
      if (
        renderStatus.kind !== "special-error" &&
        options.collectSegmentData &&
        (options.renderMode === undefined || options.renderMode === APP_RSC_RENDER_MODE_NAVIGATION)
      ) {
        const withSegments = await withCollectedSegmentData(rscValue, options.collectSegmentData);
        if (withSegments !== rscValue) {
          await options.isrSet(rscKey, withSegments, { cacheControl, tags: pageTags });
        }
      }
    } catch (cacheError) {
      console.error("[vinext] ISR RSC cache write error:", cacheError);
    } finally {
      decideStore(null);
    }
  })();

  options.waitUntil?.(cachePromise);
  return true;
}

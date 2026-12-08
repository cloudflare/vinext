/**
 * Serves a page's segment prefetches (`Next-Router-Segment-Prefetch: <key>`),
 * as Next.js serves them from a prerender's segment data
 * (build/templates/app-page-runtime.ts, v16.4.6, 2121-2170): the entry the
 * page's render lives in carries `segmentData` (server/app-segment-data.ts),
 * one read serves the key with `x-nextjs-postponed: 2`, and a key that entry
 * doesn't hold is a 404 with an empty body.
 *
 * Unlike Next.js, a page whose entry doesn't exist yet renders it first, so a
 * key in the route's tree is never a 404: only a key outside the tree is. A
 * page that renders dynamically has no entry, and gets the ordinary prefetch
 * render without the marker, which the client reads as "not served per
 * segment", as it reads Next.js's.
 */
import type { CacheControlMetadata, CachedAppPageValue } from "vinext/shims/cache-handler";
import type { AppPageDispatchRoute, DispatchAppPageOptions } from "./app-page-dispatch.js";
import {
  readAppPageStaticShellForSegments,
  renderAppPageStaticShellEntry,
  shouldAttemptAppPageStaticPrefetch,
  shouldAttemptAppPageStaticShell,
} from "./app-page-static-shell-prefetch.js";
import { bytesToBase64 } from "./app-rsc-embedded-chunks.js";
import {
  VINEXT_RSC_CONTENT_TYPE,
  VINEXT_RSC_VARY_HEADER,
  applyRscCompatibilityIdHeader,
} from "./app-rsc-cache-busting.js";
import {
  describeAppRouteSegmentKeys,
  type AppRouteTreePrefetchRoute,
} from "./app-route-tree-prefetch.js";
import {
  collectAppPageSegmentData,
  createAppPageSegmentDataSink,
  NEXT_DID_POSTPONE_HEADER,
  SEGMENT_DATA_POSTPONED_VALUE,
  type AppPageSegmentDataSink,
  type AppSegmentFlightPrerender,
} from "./app-segment-data.js";
import { FULL_SEGMENT_REQUEST_KEY, parseSegmentPrefetchHeader } from "./app-segment-request-key.js";
import { applyCdnResponseHeaders, NO_STORE_CACHE_CONTROL } from "./cache-control.js";
import { setCacheStateHeaders } from "./cache-headers.js";
import { buildMissIsrCacheControl, decideIsr } from "./isr-decision.js";
import {
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  NEXTJS_CACHE_HEADER,
  NEXTJS_DEPLOYMENT_ID_HEADER,
  RSC_HEADER,
  VINEXT_PARAMS_HEADER,
  VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
} from "./headers.js";
import { getDeploymentId } from "../utils/deployment-id.js";

/**
 * The `Next-Router-Segment-Prefetch` value of a segment prefetch: a request
 * key, `/_index`, `/_head` or `/_full`. Null for every other request, the
 * route tree (`/_tree`) included, which server/app-route-tree-prefetch.ts
 * answers from the route alone.
 */
export function readSegmentPrefetchHeader(request: Request): string | null {
  if (
    request.headers.get(RSC_HEADER) !== "1" ||
    request.headers.get(NEXT_ROUTER_PREFETCH_HEADER) !== "1"
  ) {
    return null;
  }
  const header = request.headers.get(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER);
  if (header === null) return null;
  const target = parseSegmentPrefetchHeader(header);
  return target === null || target.kind === "tree" ? null : header;
}

/**
 * How a segment response may be cached, as Next.js sends it from the entry it
 * read (app-page-runtime.ts, v16.4.6, 2067-2119 and 2121-2175): its revalidate
 * and expire become `s-maxage` and `stale-while-revalidate`, so a shared cache
 * holds each segment as long as the page. A response read from no stored entry
 * is never cached.
 */
type SegmentResponseCache = {
  cacheControl: string;
  cacheState: "HIT" | "MISS" | "STALE" | null;
};

const UNSTORED_SEGMENT_CACHE: SegmentResponseCache = {
  cacheControl: NO_STORE_CACHE_CONTROL,
  cacheState: null,
};

function resolveSegmentResponseCache<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  read: { cacheControl?: CacheControlMetadata; cacheState: "HIT" | "MISS" | "STALE" },
): SegmentResponseCache {
  if (!read.cacheControl) return UNSTORED_SEGMENT_CACHE;
  if (read.cacheState === "MISS") {
    return {
      cacheControl: buildMissIsrCacheControl(
        read.cacheControl.revalidate,
        read.cacheControl.expire,
      ),
      cacheState: "MISS",
    };
  }
  const { cacheControl } = decideIsr({
    cacheControlMeta: read.cacheControl,
    cacheState: read.cacheState,
    expireSeconds: options.expireSeconds,
    kind: "app-page",
    revalidateSeconds: options.revalidateSeconds ?? false,
  });
  return { cacheControl, cacheState: read.cacheState };
}

function createSegmentHeaders(cache: SegmentResponseCache): Headers {
  const headers = new Headers({
    "Content-Type": VINEXT_RSC_CONTENT_TYPE,
    [NEXT_DID_POSTPONE_HEADER]: SEGMENT_DATA_POSTPONED_VALUE,
    Vary: VINEXT_RSC_VARY_HEADER,
  });
  applyCdnResponseHeaders(headers, { cacheControl: cache.cacheControl });
  if (cache.cacheState) setCacheStateHeaders(headers, cache.cacheState);
  applyRscCompatibilityIdHeader(headers);
  const deploymentId = getDeploymentId();
  if (deploymentId) headers.set(NEXTJS_DEPLOYMENT_ID_HEADER, deploymentId);
  return headers;
}

/**
 * Next.js's answer for a key the segment data doesn't hold, cached like the
 * entry it was read from. A key outside the route's tree reads no entry.
 */
export function createSegmentPrefetchMissResponse(
  cache: SegmentResponseCache = UNSTORED_SEGMENT_CACHE,
): Response {
  return new Response(null, { headers: createSegmentHeaders(cache), status: 404 });
}

function createSegmentPrefetchResponse(bytes: ArrayBuffer, cache: SegmentResponseCache): Response {
  return new Response(bytes, { headers: createSegmentHeaders(cache), status: 200 });
}

function serveSegment(
  segmentData: NonNullable<CachedAppPageValue["segmentData"]>,
  header: string,
  cache: SegmentResponseCache,
  full?: { value: CachedAppPageValue; options: FullPayloadRequest },
): Response {
  // An RSC entry stores no `/_full` of its own: its payload is the whole
  // page's, which Next.js's legacy prerender also stores as `/_full`
  // (app-render.tsx:10310, collect-segment-data.tsx:326-327).
  const bytes =
    segmentData[header] ?? (header === FULL_SEGMENT_REQUEST_KEY ? full?.value.rscData : undefined);
  if (!bytes) return createSegmentPrefetchMissResponse(cache);
  const response = createSegmentPrefetchResponse(bytes, cache);
  if (header === FULL_SEGMENT_REQUEST_KEY && full) {
    applyFullPayloadHeaders(response.headers, full.value, full.options);
  }
  return response;
}

type FullPayloadRequest = Pick<
  DispatchAppPageOptions<AppPageDispatchRoute>,
  "params" | "renderedPathAndSearch"
>;

/**
 * `/_full` is the whole static shell, which the client reads as it read the
 * shell's own prefetch (app-page-static-shell-prefetch.ts
 * buildStaticShellResponse): with the headers the shell was stored with
 * (`X-Vinext-Static-Shell`, its stale time), the request's params, and the
 * path it was rendered for.
 */
function applyFullPayloadHeaders(
  headers: Headers,
  value: CachedAppPageValue,
  options: FullPayloadRequest,
): void {
  for (const [name, headerValue] of Object.entries(value.headers ?? {})) {
    // The segment response's own content type, caching and vary stay.
    if (headers.has(name)) continue;
    for (const item of Array.isArray(headerValue) ? headerValue : [headerValue]) {
      headers.append(name, item);
    }
  }
  if (Object.keys(options.params).length > 0) {
    headers.set(VINEXT_PARAMS_HEADER, encodeURIComponent(JSON.stringify(options.params)));
  }
  if (options.renderedPathAndSearch) {
    headers.set(
      VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
      encodeURIComponent(options.renderedPathAndSearch),
    );
  }
}

function routeOf<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): AppRouteTreePrefetchRoute {
  // A dispatch route is the route `/_tree` is built from: the same segments,
  // layout positions and slots.
  return options.route as unknown as AppRouteTreePrefetchRoute;
}

/**
 * Serve `header` from the entry's segment data. An entry without it (a cache
 * handler that drops the field, or an RSC entry written before segment data
 * existed) is split again on every segment request, and never written back:
 * only the page's own render knows the entry's tags, so the split is stored
 * when the page next writes the entry (its regeneration). A static shell's key
 * carries the build id, so a new build never reads an older shell.
 */
async function serveFromEntry<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  value: CachedAppPageValue,
  header: string,
  includeFull: boolean,
  cache: SegmentResponseCache,
  readSegment?: (segmentKey: string) => Promise<ArrayBuffer | null>,
): Promise<Response | null> {
  let segmentData = value.segmentData;
  // A store that keeps each segment apart reads only the one asked for; one
  // it doesn't hold is the miss. A failed read is a miss too, as Next.js
  // treats a segment it fails to load (file-system-cache.ts:309-314, v16.4.6,
  // then the 404 of app-page-runtime.ts:2163-2175): answered without the
  // entry's caching, and never split again from the payload, which would
  // decode the whole page on every prefetch while the store fails.
  if (!segmentData && value.segmentDataStoredApart === true && readSegment) {
    // An RSC entry stores no `/_full` apart: its payload is that.
    if (header === FULL_SEGMENT_REQUEST_KEY && !includeFull) {
      return serveSegment({}, header, cache, { value, options });
    }
    let bytes: ArrayBuffer | null;
    try {
      bytes = await readSegment(header);
    } catch (error) {
      console.error("[vinext] Segment prefetch read error:", error);
      return createSegmentPrefetchMissResponse();
    }
    return serveSegment(bytes ? { [header]: bytes } : {}, header, cache, { value, options });
  }
  if (!segmentData) {
    if (!value.rscData || !options.prerenderToReadableStream) return null;
    try {
      segmentData =
        (await collectAppPageSegmentData(value.rscData, {
          includeFull,
          params: options.params,
          prerender: options.prerenderToReadableStream as unknown as AppSegmentFlightPrerender,
          route: routeOf(options),
        })) ?? undefined;
    } catch (error) {
      console.error("[vinext] Segment prefetch collection error:", error);
      return null;
    }
    if (!segmentData) return null;
  }
  return serveSegment(segmentData, header, cache, { value, options });
}

/** Whether a rendered page response is one its route stores (static or ISR). */
function isStoredRender(response: Response): boolean {
  const cacheControl = response.headers.get("cache-control")?.toLowerCase() ?? "";
  return (
    response.status === 200 &&
    /\bs-maxage=/.test(cacheControl) &&
    !/\b(?:no-store|private)\b/.test(cacheControl)
  );
}

/** The cache state a rendered page response reports; a fresh render is a MISS. */
function renderedCacheState(response: Response): "HIT" | "MISS" | "STALE" {
  const state = response.headers.get(NEXTJS_CACHE_HEADER)?.toUpperCase();
  return state === "HIT" || state === "STALE" ? state : "MISS";
}

export type ServeAppPageSegmentPrefetchOptions = {
  isDraftMode: boolean;
  /**
   * Render the page's navigation payload, which stores the page's RSC entry
   * (with its segment data) when the page is static or ISR, and reads a stored
   * one as the page's own request does, scheduling its regeneration when it's
   * stale. With a sink, the entry's write hands over the segments it split.
   */
  renderPage: (segmentDataSink?: AppPageSegmentDataSink) => Promise<Response>;
};

/**
 * Answer a segment prefetch of a page. Returns null when it can't be served
 * per segment (a draft mode or interception request, development, a page
 * without a static shell): the caller then renders the ordinary prefetch.
 */
export async function serveAppPageSegmentPrefetch<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  header: string,
  serveOptions: ServeAppPageSegmentPrefetchOptions,
): Promise<Response | null> {
  const isFull = header === FULL_SEGMENT_REQUEST_KEY;
  if (!isFull && !describeAppRouteSegmentKeys(routeOf(options)).headers.has(header)) {
    return createSegmentPrefetchMissResponse();
  }

  if (options.pprRuntime) {
    // Cache Components: the static shell's entry carries the segments. A
    // stale shell was scheduled to regenerate as it was read.
    const shell = await readAppPageStaticShellForSegments(options, serveOptions.isDraftMode);
    return shell
      ? serveFromEntry(
          options,
          shell.value,
          header,
          true,
          resolveSegmentResponseCache(options, shell),
          shell.readSegment,
        )
      : null;
  }

  // Without Cache Components, a static or ISR page's RSC entry carries them,
  // as Next.js collects them from its legacy prerender, `/_full` included
  // (app-render.tsx:10310 -> collect-segment-data.tsx:326-327), and serves
  // any key its entry holds (app-page-runtime.ts:2121-2160).
  if (
    !options.isProduction ||
    serveOptions.isDraftMode ||
    options.interceptionContext !== null ||
    options.request.method !== "GET"
  ) {
    return null;
  }
  try {
    const key = options.isrRscKey(options.cleanPathname, null);
    const cached = await options.isrGet(key);
    const { isrGetSegment } = options;
    const cachedValue = cached?.value.value;
    if (cached && cached.isExpired !== true && cachedValue?.kind === "APP_PAGE") {
      const cacheState = cached.isStale ? "STALE" : "HIT";
      if (cached.isStale) {
        // Like Next.js, which revalidates the page a stale segment was read
        // from, the page's own read of its entry schedules the regeneration
        // (app-page-cache.ts); its stale payload is not needed here.
        const pageResponse = await serveOptions.renderPage();
        await pageResponse.body?.cancel();
      }
      const response = await serveFromEntry(
        options,
        cachedValue,
        header,
        false,
        resolveSegmentResponseCache(options, {
          cacheControl: cached.value.cacheControl,
          cacheState,
        }),
        isrGetSegment && ((segmentKey) => isrGetSegment(key, segmentKey)),
      );
      if (response) return response;
    }
  } catch (isrReadError) {
    console.error("[vinext] ISR segment prefetch read error:", isrReadError);
  }

  // No entry yet: render the page as its navigation would, which stores the
  // entry. Only a stored render has segments; a dynamic one is the ordinary
  // prefetch answer itself (the request renders as a navigation), without
  // the per-segment marker. The entry's write splits the payload once, and
  // the response reuses that split.
  const sink = createAppPageSegmentDataSink();
  const response = await serveOptions.renderPage(sink);
  if (!isStoredRender(response)) return response;
  const rscData = await response.arrayBuffer();
  const cache: SegmentResponseCache = {
    cacheControl: response.headers.get("cache-control") ?? NO_STORE_CACHE_CONTROL,
    cacheState: renderedCacheState(response),
  };
  const rendered: CachedAppPageValue = {
    kind: "APP_PAGE",
    headers: undefined,
    html: "",
    postponed: undefined,
    rscData,
    status: undefined,
  };
  const collected = await sink.collected();
  if (collected) return serveSegment(collected, header, cache, { value: rendered, options });
  // The render wrote nothing (or was a stored entry's replay): split it here.
  return serveFromEntry(options, rendered, header, false, cache);
}

function segmentDataToBase64(
  segmentData: NonNullable<CachedAppPageValue["segmentData"]>,
): Record<string, string> {
  const encoded: Record<string, string> = {};
  for (const [key, body] of Object.entries(segmentData)) {
    encoded[key] = bytesToBase64(new Uint8Array(body));
  }
  return encoded;
}

const PRERENDER_JSON_HEADERS = {
  "cache-control": "no-store",
  "content-type": "application/json",
};

/**
 * The build's segment-data request for a Cache Components page
 * (`/__vinext/prerender/segment-data`, forwarded here by the RSC handler): the
 * page's static shell entry with its segments, base64 encoded, and the
 * lifetime and tags it's stored with, as build/prerender.ts writes it beside
 * the page. A 404 when the page has no shell, or a shell that couldn't be
 * split, which the first request then produces.
 *
 * `shouldAttemptStaticShell` and `shouldAttemptStaticPrefetch` are the route's
 * `ShouldAttemptStaticShell` and `ShouldAttemptStaticPrefetch` prefetch hints
 * (server/app-route-tree-prefetch.ts), which the build sets on every node of
 * the route's precomputed tree, as Next.js's collectPrefetchHints does.
 */
export async function servePrerenderStaticShellSegmentData<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): Promise<Response> {
  const entry = options.pprRuntime ? await renderAppPageStaticShellEntry(options) : null;
  const value = entry?.value;
  if (!entry || !value?.rscData || !value.segmentData) {
    return new Response(null, { headers: { "cache-control": "no-store" }, status: 404 });
  }
  return new Response(
    JSON.stringify({
      entry: "static-shell",
      value: {
        kind: value.kind,
        html: "",
        rscData: bytesToBase64(new Uint8Array(value.rscData)),
        headers: value.headers ?? null,
        postponed: null,
        status: null,
        segmentData: segmentDataToBase64(value.segmentData),
      },
      cacheControl: entry.cacheControl,
      tags: entry.tags,
      shouldAttemptStaticShell: await shouldAttemptAppPageStaticShell(options).catch((error) => {
        // The hint is left off: the client then asks for the shell at runtime.
        console.error("[vinext] App Shell attempt render error:", error);
        return false;
      }),
      shouldAttemptStaticPrefetch: await shouldAttemptAppPageStaticPrefetch(options).catch(
        (error) => {
          // The hint is left off: the client then prefetches at runtime.
          console.error("[vinext] static prefetch attempt render error:", error);
          return false;
        },
      ),
    }),
    { headers: PRERENDER_JSON_HEADERS },
  );
}

/**
 * The build's segment-data answer for a page without Cache Components: the
 * segments of the payload the build sent, which its RSC entry stores.
 */
export function createPrerenderRscSegmentDataResponse(
  segmentData: CachedAppPageValue["segmentData"] | null,
): Response {
  if (!segmentData) {
    return new Response(null, { headers: { "cache-control": "no-store" }, status: 404 });
  }
  return new Response(
    JSON.stringify({ entry: "rsc", segmentData: segmentDataToBase64(segmentData) }),
    { headers: PRERENDER_JSON_HEADERS },
  );
}

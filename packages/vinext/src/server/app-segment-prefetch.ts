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
import type { CachedAppPageValue } from "vinext/shims/cache-handler";
import type { AppPageDispatchRoute, DispatchAppPageOptions } from "./app-page-dispatch.js";
import {
  readAppPageStaticShellForSegments,
  renderAppPageStaticShellEntry,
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
  NEXT_DID_POSTPONE_HEADER,
  SEGMENT_DATA_POSTPONED_VALUE,
  type AppSegmentFlightPrerender,
} from "./app-segment-data.js";
import {
  FULL_SEGMENT_REQUEST_KEY,
  parseSegmentPrefetchHeader,
} from "./app-segment-request-key.js";
import { NO_STORE_CACHE_CONTROL } from "./cache-control.js";
import {
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  NEXTJS_DEPLOYMENT_ID_HEADER,
  RSC_HEADER,
} from "./headers.js";
import { getDeploymentId } from "../utils/deployment-id.js";

/**
 * The header value vinext's own client sent before it fetched segments, for a
 * page's whole static-shell payload (shims/link.tsx). It reads like the root
 * page's segment key, so until the client sends Next.js's keys (design S4) it
 * keeps meaning the whole payload, and the root page's own segment is asked
 * for only by its tree.
 */
const LEGACY_STATIC_SHELL_SEGMENT_HEADER = "/__PAGE__";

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
  if (header === null || header === LEGACY_STATIC_SHELL_SEGMENT_HEADER) return null;
  const target = parseSegmentPrefetchHeader(header);
  return target === null || target.kind === "tree" ? null : header;
}

function createSegmentHeaders(): Headers {
  const headers = new Headers({
    // Like the static shell a prefetch gets, each client keeps it for the
    // stale time its body carries; shared caches key segments themselves.
    "Cache-Control": NO_STORE_CACHE_CONTROL,
    "Content-Type": VINEXT_RSC_CONTENT_TYPE,
    [NEXT_DID_POSTPONE_HEADER]: SEGMENT_DATA_POSTPONED_VALUE,
    Vary: VINEXT_RSC_VARY_HEADER,
  });
  applyRscCompatibilityIdHeader(headers);
  const deploymentId = getDeploymentId();
  if (deploymentId) headers.set(NEXTJS_DEPLOYMENT_ID_HEADER, deploymentId);
  return headers;
}

/** Next.js's answer for a key the segment data doesn't hold. */
export function createSegmentPrefetchMissResponse(): Response {
  return new Response(null, { headers: createSegmentHeaders(), status: 404 });
}

function createSegmentPrefetchResponse(bytes: ArrayBuffer): Response {
  return new Response(bytes, { headers: createSegmentHeaders(), status: 200 });
}

function routeOf<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): AppRouteTreePrefetchRoute {
  // A dispatch route is the route `/_tree` is built from: the same segments,
  // layout positions and slots.
  return options.route as unknown as AppRouteTreePrefetchRoute;
}

/**
 * Serve `header` from the entry's segment data. An entry stored before it had
 * segment data (an older build, or a cache handler that dropped the field)
 * is split for this request, not stored: its next write carries it.
 */
async function serveFromEntry<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  value: CachedAppPageValue,
  header: string,
  includeFull: boolean,
): Promise<Response | null> {
  let segmentData = value.segmentData;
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
  const bytes = segmentData[header];
  return bytes ? createSegmentPrefetchResponse(bytes) : createSegmentPrefetchMissResponse();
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

export type ServeAppPageSegmentPrefetchOptions = {
  isDraftMode: boolean;
  /**
   * Render the page's navigation payload, which stores the page's RSC entry
   * (with its segment data) when the page is static or ISR.
   */
  renderPage: () => Promise<Response>;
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
    // Cache Components: the static shell's entry carries the segments.
    const shell = await readAppPageStaticShellForSegments(options, serveOptions.isDraftMode);
    return shell ? serveFromEntry(options, shell, header, true) : null;
  }

  // Without Cache Components, a static or ISR page's RSC entry carries them,
  // as Next.js collects them from its legacy prerender.
  if (isFull) return createSegmentPrefetchMissResponse();
  if (
    !options.isProduction ||
    options.interceptionContext !== null ||
    options.request.method !== "GET"
  ) {
    return null;
  }
  try {
    const cached = await options.isrGet(options.isrRscKey(options.cleanPathname, null));
    const cachedValue = cached?.value.value;
    if (cached && cached.isExpired !== true && cachedValue?.kind === "APP_PAGE") {
      const response = await serveFromEntry(options, cachedValue, header, false);
      if (response) return response;
    }
  } catch (isrReadError) {
    console.error("[vinext] ISR segment prefetch read error:", isrReadError);
  }

  // No entry yet: render the page as its navigation would, which stores the
  // entry. Only a stored render has segments; a dynamic one is the ordinary
  // prefetch answer itself (the request renders as a navigation), without
  // the per-segment marker.
  const response = await serveOptions.renderPage();
  if (!isStoredRender(response)) return response;
  const rscData = await response.arrayBuffer();
  return serveFromEntry(
    options,
    {
      kind: "APP_PAGE",
      headers: undefined,
      html: "",
      postponed: undefined,
      rscData,
      status: undefined,
    },
    header,
    false,
  );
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
 * `shouldAttemptStaticShell` is the route's `ShouldAttemptStaticShell` prefetch
 * hint (server/app-route-tree-prefetch.ts), which the build sets on every node
 * of the route's precomputed tree, as Next.js's collectPrefetchHints does.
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
      shouldAttemptStaticShell: await shouldAttemptAppPageStaticShell(options).catch(() => false),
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

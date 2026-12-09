/**
 * The static stage of a staged navigation response, cached for the next
 * visit (`experimental.cachedNavigations`), as Next.js's navigation does
 * (router-reducer/fetch-server-response.ts:440-575, v16.4.6).
 *
 * The server renders a dynamic navigation in stages and resolves
 * `__staticStageByteLength` to the number of Flight bytes it wrote by the end
 * of the static stage. Those bytes decoded alone are the page with its
 * runtime and dynamic parts still holes, which the segment cache keeps as
 * partial segments: the next navigation to the URL shows them at once while
 * its own request renders (a partial segment is never held, so that request
 * still renders it whole).
 */

import { APP_ROUTE_KEY, type AppElements } from "../../server/app-elements.js";
import {
  APP_RETAINED_ELEMENT_IDS_KEY,
  APP_RUNTIME_PREFETCH_KEY,
  APP_SHELL_BYTE_LENGTH_KEY,
  APP_SKIPPED_LAYOUT_IDS_KEY,
  APP_SHELL_USED_SESSION_DATA_KEY,
  APP_STALE_TIME_KEY,
  APP_STATIC_STAGE_BYTE_LENGTH_KEY,
  APP_VARY_PARAMS_KEY,
} from "../../server/app-elements-wire.js";
import { HEAD_SEGMENT_REQUEST_KEY } from "../../server/app-segment-request-key.js";
import {
  describeRouteTreeSegments,
  getSegmentCache,
  placeAppElement,
  readAppElementsRouteTree,
  readRouteEntry,
  writeElementsIntoSegmentCache,
  type RouteEntry,
  type SegmentCache,
} from "./app-segment-cache.js";
import { writeRouteEntryFromTree } from "./app-segment-fetch.js";
import type { PrefetchedRouteTree } from "./app-prefetched-route-tree.js";

/**
 * The first `byteLength` bytes of `body`, as one chunk, ported from Next.js's
 * `bufferPrefetchResponseBody` (segment-cache/cache.ts:3732-3770): one chunk
 * so Flight processes every row in a single call, and the rest of the stream
 * is cancelled once the limit is reached.
 */
export async function readStageBytes(
  body: ReadableStream<Uint8Array>,
  byteLength: number,
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < byteLength) {
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = byteLength - size;
    chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
    size += Math.min(value.byteLength, remaining);
  }
  void reader.cancel().catch(() => {});
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Whether the render left layouts out (`__skippedLayoutIds`) because the
 * requester held them: its segments describe that screen, not the URL, so
 * it's never cached, as Next.js caches only a navigation response rendered
 * whole (router-reducer/fetch-server-response.ts:403-412).
 */
export function skippedLayouts(payload: Readonly<Record<string, unknown>>): boolean {
  const skipped = payload[APP_SKIPPED_LAYOUT_IDS_KEY];
  return Array.isArray(skipped) && skipped.length > 0;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * The decoded stage, or null when its root doesn't resolve before the next
 * task: the prefix may lack a row the root needs, and this optional
 * extraction must not wait on the rest of the response (Next's
 * `decodeStageUntilBoundary`, fetch-server-response.ts:540-575).
 */
function settleBeforeNextTask<T>(decoded: Promise<T>): Promise<T | null> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(null), 0);
    decoded.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      () => {
        clearTimeout(timeout);
        resolve(null);
      },
    );
  });
}

/**
 * Write the static stage of a navigation response into the segment cache.
 * `body` is a branch of the response with vinext's completion framing
 * already stripped: the byte length counts Flight bytes before that framing
 * escapes them. `decodeStage` decodes a closed byte prefix whose missing
 * rows halt instead of erroring (Flight's `unstable_allowPartialStream`).
 *
 * Nothing is written when the payload isn't staged, when nothing was static
 * (a length of 0, as a failed count resolves), for an intercepted render
 * (the source page's tree, not the URL's), or when a refresh, a
 * revalidation or an action cleared the cache meanwhile.
 */
export async function writeStaticStageIntoSegmentCache(options: {
  elements: Promise<AppElements> | AppElements;
  body: ReadableStream<Uint8Array>;
  decodeStage: (bytes: Uint8Array) => Promise<AppElements>;
  href: string;
  params: Readonly<Record<string, string | string[]>>;
  interceptionContext: string | null;
  /** Lifetime when the stage carries no `__dynamicStaleTime`: `staleTimes.static`. */
  fallbackTtlMs: number;
  cache?: SegmentCache;
}): Promise<boolean> {
  const cache = options.cache ?? getSegmentCache();
  const generation = cache.generation;
  const cancel = () => void options.body.cancel().catch(() => {});
  try {
    if (options.interceptionContext !== null) {
      cancel();
      return false;
    }
    const elements = await options.elements;
    const length = (elements as Record<string, unknown>)[APP_STATIC_STAGE_BYTE_LENGTH_KEY];
    if (!isThenable(length) || skippedLayouts(elements)) {
      cancel();
      return false;
    }
    const byteLength = await length;
    if (typeof byteLength !== "number" || !(byteLength > 0)) {
      cancel();
      return false;
    }
    const bytes = await readStageBytes(options.body, byteLength);
    // A stream that ended before the stage did holds no whole stage.
    if (bytes.byteLength < byteLength) return false;
    const stage = await settleBeforeNextTask(options.decodeStage(bytes));
    if (stage === null || cache.generation !== generation) return false;
    const route = readOrWriteStageRouteEntry(stage, options.href, options.fallbackTtlMs, cache);
    const written = writeElementsIntoSegmentCache(stage, {
      cache,
      fallbackTtlMs: options.fallbackTtlMs,
      // The dynamic parts are holes: the stage is partial whatever it holds.
      isPartial: true,
      params: options.params,
      rootParamNames: route?.rootParamNames ?? [],
      // Static content, as Next.js writes the stage (FetchStrategy.PPR,
      // segment-cache/cache.ts:3972-3974): a runtime prefetch of the same
      // segment then wins over it.
      strategy: "static",
      tree: route?.tree ?? null,
      url: options.href,
    });
    return written.length > 0;
  } catch {
    cancel();
    return false;
  }
}

const RESPONSE_ONLY_KEYS = new Set([
  // What this response left out or kept for the screen it was sent to.
  APP_RETAINED_ELEMENT_IDS_KEY,
  APP_SKIPPED_LAYOUT_IDS_KEY,
  APP_RUNTIME_PREFETCH_KEY,
  APP_SHELL_BYTE_LENGTH_KEY,
  APP_SHELL_USED_SESSION_DATA_KEY,
  APP_STALE_TIME_KEY,
  APP_STATIC_STAGE_BYTE_LENGTH_KEY,
  APP_VARY_PARAMS_KEY,
]);

/** Next.js's floor on a cached entry's stale time (getStaleTimeMs, segment-cache/cache.ts:115-117). */
const MIN_STALE_TIME_SECONDS = 30;
/** Byte 0 of an embedded runtime prefetch: `~` partial, `#` complete (cache.ts:4097-4140). */
const PARTIAL_MARKER = 0x7e;
const COMPLETE_MARKER = 0x23;

/**
 * Write a Partial Prefetching navigation's embedded runtime prefetch
 * (`__runtimePrefetch`, Next.js's `p`) into the segment cache, ported from
 * `writeRuntimePrefetchStreamIntoCache` (segment-cache/cache.ts:4001-4075),
 * which the navigation (render-tree.ts:1798-1809) and the hydration
 * (create-initial-router-state.ts:205-220) call: the next navigation to the
 * URL, or a `<Link prefetch={true}>` to it, is served the runtime content
 * from cache without a request of its own.
 *
 * The stream is read whole before it's decoded, so its in-band metadata
 * (`__staleTime`, `__varyParams`) is settled. The segments are written as a
 * runtime render, which beats a static entry of the same completeness,
 * partial when the marker says the render left holes. Next.js also writes
 * the payload's shell prefix (`__shellByteLength`) at its RuntimeShell tier;
 * vinext's segment cache has one tier per strategy, and the whole payload
 * already holds the shell, so the shell adds no entry here. Its
 * `__shellUsedSessionData` has no client consumer in Next.js either
 * (shared/lib/app-router-types.ts:581-587).
 *
 * Nothing is written when the key is absent, when the stream closes empty
 * (the server's runtime render failed, app-render.tsx:1182-1190), for an
 * intercepted render, or when the cache was cleared meanwhile.
 */
export async function writeRuntimePrefetchStreamIntoSegmentCache(options: {
  elements: Promise<AppElements> | AppElements;
  decodeStage: (bytes: Uint8Array) => Promise<AppElements>;
  href: string;
  params: Readonly<Record<string, string | string[]>>;
  interceptionContext: string | null;
  /** Lifetime when the payload carries no `__staleTime`: `staleTimes.static`. */
  fallbackTtlMs: number;
  cache?: SegmentCache;
}): Promise<boolean> {
  const cache = options.cache ?? getSegmentCache();
  const generation = cache.generation;
  try {
    const elements = await options.elements;
    const stream = (elements as Record<string, unknown>)[APP_RUNTIME_PREFETCH_KEY];
    if (!(stream instanceof ReadableStream)) return false;
    if (options.interceptionContext !== null) {
      void stream.cancel().catch(() => {});
      return false;
    }
    const bytes = await readStageBytes(stream as ReadableStream<Uint8Array>, Infinity);
    if (bytes.byteLength === 0) return false;
    const marker = bytes[0];
    const hasMarker = marker === PARTIAL_MARKER || marker === COMPLETE_MARKER;
    // An unmarked payload may have holes: with cached navigations on, Next.js
    // reads it as partial (cache.ts:4100-4104).
    const isPartial = hasMarker ? marker === PARTIAL_MARKER : true;
    const payload = await settleBeforeNextTask(
      options.decodeStage(hasMarker ? bytes.subarray(1) : bytes),
    );
    if (payload === null || skippedLayouts(payload) || cache.generation !== generation) {
      return false;
    }
    const record = payload as Record<string, unknown>;
    const staleTime = await readSettled(record[APP_STALE_TIME_KEY]);
    const varyParams = await readSettled(record[APP_VARY_PARAMS_KEY]);
    if (cache.generation !== generation) return false;
    const route = readOrWriteStageRouteEntry(payload, options.href, options.fallbackTtlMs, cache);
    const tree = readAppElementsRouteTree(payload) ?? route?.tree ?? null;
    const written = writeElementsIntoSegmentCache(payload, {
      cache,
      fallbackTtlMs: options.fallbackTtlMs,
      isPartial,
      params: options.params,
      rootParamNames: route?.rootParamNames ?? [],
      ...(typeof staleTime === "number" && Number.isFinite(staleTime) && staleTime >= 0
        ? { staleTimeSeconds: Math.max(staleTime, MIN_STALE_TIME_SECONDS) }
        : {}),
      strategy: "runtime",
      tree,
      url: options.href,
      ...(tree !== null && isStringArray(varyParams)
        ? { varyParamsByKey: varyParamsForEveryKey(tree, new Set(varyParams)) }
        : {}),
    });
    return written.length > 0;
  } catch {
    return false;
  }
}

/** A Flight promise's value once it settles before the next task, else null. */
async function readSettled(value: unknown): Promise<unknown> {
  return isThenable(value) ? settleBeforeNextTask(Promise.resolve(value)) : (value ?? null);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((name) => typeof name === "string");
}

/**
 * The payload's vary params on every segment: the server tracks them for the
 * render as a whole, as Next.js's runtime prefetch reports one set per
 * response (its `v`).
 */
function varyParamsForEveryKey(
  tree: PrefetchedRouteTree,
  varyParams: ReadonlySet<string>,
): Map<string, ReadonlySet<string>> {
  const byKey = new Map<string, ReadonlySet<string>>();
  for (const segment of describeRouteTreeSegments(tree).segments)
    byKey.set(segment.key, varyParams);
  byKey.set(HEAD_SEGMENT_REQUEST_KEY, varyParams);
  return byKey;
}

/**
 * The URL's route entry, written from the stage when the cache has none (no
 * prefetch of the URL brought its `/_tree`): the next navigation assembles
 * from it, as Next.js's navigation response fills its route cache entry
 * along with the segments. The skeleton is the stage's route-level entries,
 * those no segment of its tree holds.
 */
function readOrWriteStageRouteEntry(
  stage: AppElements,
  href: string,
  fallbackTtlMs: number,
  cache: SegmentCache,
): RouteEntry | null {
  const url = new URL(href, "http://n");
  const key = { nextUrl: null, pathname: url.pathname, search: url.search };
  const existing = readRouteEntry(key, cache);
  if (existing !== null) return existing;
  const tree = readAppElementsRouteTree(stage);
  const routeId = stage[APP_ROUTE_KEY];
  if (tree === null || typeof routeId !== "string") return null;
  const described = describeRouteTreeSegments(tree);
  const skeleton: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(stage)) {
    // The byte lengths and the runtime prefetch's metadata belong to this
    // response only.
    if (RESPONSE_ONLY_KEYS.has(id)) continue;
    if (placeAppElement(id, routeId, described) === null) skeleton[id] = value;
  }
  return writeRouteEntryFromTree(
    { buildId: null, skeleton: skeleton as AppElements, staleTime: -1, tree },
    { cache, couldBeIntercepted: false, fallbackTtlMs, key },
  );
}

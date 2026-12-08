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
  APP_SHELL_BYTE_LENGTH_KEY,
  APP_STATIC_STAGE_BYTE_LENGTH_KEY,
} from "../../server/app-elements-wire.js";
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
    if (!isThenable(length)) {
      cancel();
      return false;
    }
    const byteLength = await length;
    if (typeof byteLength !== "number" || !(byteLength > 0)) {
      cancel();
      return false;
    }
    const bytes = await readStageBytes(options.body, byteLength);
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
    // The byte lengths belong to this response only.
    if (id === APP_STATIC_STAGE_BYTE_LENGTH_KEY || id === APP_SHELL_BYTE_LENGTH_KEY) continue;
    if (placeAppElement(id, routeId, described) === null) skeleton[id] = value;
  }
  return writeRouteEntryFromTree(
    { buildId: null, skeleton: skeleton as AppElements, staleTime: -1, tree },
    { cache, couldBeIntercepted: false, fallbackTtlMs, key },
  );
}

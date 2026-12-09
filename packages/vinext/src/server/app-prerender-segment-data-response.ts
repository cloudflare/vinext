/**
 * The build's segment-data answers, as JSON with the segments base64 encoded.
 *
 * Kept apart from app-segment-prefetch.ts on purpose: the RSC handler's
 * prerender endpoint answers with them, and that handler is part of an
 * independent request stage too. Importing app-segment-prefetch.ts there
 * would put the segment codec, and through it React's Flight server, in the
 * request stage's closure, which must stay free of the renderer.
 */
import type { CachedAppPageValue } from "vinext/shims/cache-handler";
import { bytesToBase64 } from "./app-rsc-embedded-chunks.js";

export const PRERENDER_JSON_HEADERS = {
  "cache-control": "no-store",
  "content-type": "application/json",
};

export function segmentDataToBase64(
  segmentData: NonNullable<CachedAppPageValue["segmentData"]>,
): Record<string, string> {
  const encoded: Record<string, string> = {};
  for (const [key, body] of Object.entries(segmentData)) {
    encoded[key] = bytesToBase64(new Uint8Array(body));
  }
  return encoded;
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

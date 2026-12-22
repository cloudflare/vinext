import { resolveClientStaleTimeSeconds } from "../utils/cache-control-metadata.js";
import {
  NEXT_CACHE_TAGS_HEADER,
  VINEXT_PRERENDER_CACHE_LIFE_HEADER,
  VINEXT_PRERENDER_ROUTE_HANDLER_HEADER,
} from "./headers.js";

type PrerenderCacheLife = {
  expire?: number;
  revalidate?: number;
  /** Client-router dimension — see `resolveClientStaleTimeSeconds`. */
  stale?: number;
};

export function applyPrerenderCacheLifeHeader(
  headers: Headers,
  requestCacheLife: PrerenderCacheLife | null | undefined,
): void {
  if (!requestCacheLife) return;
  // Build-internal channel: build/prerender.ts turns this into ISR seed
  // metadata; these responses never reach a browser.
  const payload: PrerenderCacheLife = {};
  if (
    typeof requestCacheLife.revalidate === "number" &&
    Number.isFinite(requestCacheLife.revalidate)
  ) {
    payload.revalidate = requestCacheLife.revalidate;
  }
  if (typeof requestCacheLife.expire === "number" && Number.isFinite(requestCacheLife.expire)) {
    payload.expire = requestCacheLife.expire;
  }
  const stale = resolveClientStaleTimeSeconds(requestCacheLife);
  if (stale !== undefined) {
    payload.stale = stale;
  }
  if (
    payload.revalidate === undefined &&
    payload.expire === undefined &&
    payload.stale === undefined
  ) {
    return;
  }
  headers.set(VINEXT_PRERENDER_CACHE_LIFE_HEADER, JSON.stringify(payload));
}

export function applyPrerenderCacheTagsHeader(
  headers: Headers,
  cacheTags: readonly string[],
): void {
  if (cacheTags.length > 0) {
    headers.set(NEXT_CACHE_TAGS_HEADER, cacheTags.join(","));
  }
}

/** What the prerender server would store for a Route Handler response, less its body. */
export type PrerenderedAppRouteHandlerEntry = {
  headers: Record<string, string | string[]>;
  status: number;
};

/**
 * Marks a Cache Components Route Handler response the prerender server would
 * store, with the headers, status, lifetime and tags it would store it under.
 */
export function markPrerenderedAppRouteHandlerResponse(
  response: Response,
  options: PrerenderedAppRouteHandlerEntry & {
    collectedTags: readonly string[];
    expireSeconds: number | undefined;
    revalidateSeconds: number;
  },
): void {
  const entry: PrerenderedAppRouteHandlerEntry = {
    headers: options.headers,
    status: options.status,
  };
  response.headers.set(VINEXT_PRERENDER_ROUTE_HANDLER_HEADER, JSON.stringify(entry));
  applyPrerenderCacheLifeHeader(response.headers, {
    revalidate: options.revalidateSeconds,
    expire: options.expireSeconds,
  });
  applyPrerenderCacheTagsHeader(response.headers, options.collectedTags);
}

/** Reads the marker `markPrerenderedAppRouteHandlerResponse` set, or null. */
export function readPrerenderedAppRouteHandlerEntry(
  headers: Headers,
): PrerenderedAppRouteHandlerEntry | null {
  const value = headers.get(VINEXT_PRERENDER_ROUTE_HANDLER_HEADER);
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { headers: storedHeaders, status } = parsed as Record<string, unknown>;
    if (typeof status !== "number" || typeof storedHeaders !== "object" || storedHeaders === null) {
      return null;
    }
    const entryHeaders: Record<string, string | string[]> = {};
    for (const [key, header] of Object.entries(storedHeaders)) {
      if (typeof header === "string") entryHeaders[key] = header;
      else if (Array.isArray(header) && header.every((item) => typeof item === "string")) {
        entryHeaders[key] = header;
      }
    }
    return { headers: entryHeaders, status };
  } catch {
    return null;
  }
}

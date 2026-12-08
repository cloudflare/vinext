export type CachePolicy = {
  createdAt: number;
  initialAge: number;
  freshUntil: number;
  swrUntil: number;
};

function parseSeconds(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  const match = /^(?:"(\d+)"|(\d+))$/.exec(value);
  if (!match) {
    return undefined;
  }

  const parsed = Number(match[1] ?? match[2]);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * Splits a Cache-Control value on the commas between its directives. A directive's value may be
 * a quoted string (RFC 9111 5.2, RFC 9110 5.6.4), whose commas, and backslash-escaped quotes,
 * belong to that value: `ext="x,max-age=20"` is one extension directive, not a `max-age`.
 */
function splitDirectives(cacheControl: string): string[] {
  const directives: string[] = [];
  let start = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < cacheControl.length; index++) {
    const character = cacheControl[index];
    if (escaped) {
      escaped = false;
    } else if (quoted && character === "\\") {
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (character === "," && !quoted) {
      directives.push(cacheControl.slice(start, index));
      start = index + 1;
    }
  }
  directives.push(cacheControl.slice(start));
  return directives;
}

type CacheLifetime = {
  /** Seconds the response is fresh for, counted from its generation. */
  maxAge: number;
  /** `private`, `no-store` or `no-cache`: the response must not be reused unvalidated. */
  reuseForbidden: boolean;
  /** `s-maxage`, `must-revalidate` or `proxy-revalidate`: no stale serving. */
  staleServingForbidden: boolean;
  staleWhileRevalidate: number;
};

function parseCacheLifetime(headers: Headers): CacheLifetime {
  const cacheControl =
    headers.get("Cloudflare-CDN-Cache-Control") ??
    headers.get("CDN-Cache-Control") ??
    headers.get("Cache-Control");

  const directives = new Map<string, string | undefined>();
  for (const part of cacheControl ? splitDirectives(cacheControl) : []) {
    const [rawName, ...rawValue] = part.trim().split("=");
    if (!rawName) {
      continue;
    }

    directives.set(rawName.toLowerCase(), rawValue.length ? rawValue.join("=").trim() : undefined);
  }

  const cacheStorageForbidden = directives.has("no-store") || directives.has("private");
  const staleServingForbidden =
    directives.has("s-maxage") ||
    directives.has("must-revalidate") ||
    directives.has("proxy-revalidate");

  const reuseForbidden = cacheStorageForbidden || directives.has("no-cache");
  const maxAge = reuseForbidden
    ? 0
    : (parseSeconds(directives.get("s-maxage")) ?? parseSeconds(directives.get("max-age")) ?? 0);
  const staleWhileRevalidate =
    cacheStorageForbidden || staleServingForbidden
      ? 0
      : (parseSeconds(directives.get("stale-while-revalidate")) ?? 0);

  return { maxAge, reuseForbidden, staleServingForbidden, staleWhileRevalidate };
}

/**
 * `generatedAt` dates the response from when its generation started: it is at least that old,
 * and its stale-while-revalidate window still ends that long after its max-age.
 */
export function deriveCachePolicy(
  headers: Headers,
  now = Date.now(),
  generatedAt?: number,
): CachePolicy {
  const { maxAge, staleWhileRevalidate } = parseCacheLifetime(headers);
  // Windows count from the exact generation start; the stored `Age` is whole seconds.
  const ageMs = Math.max(
    (parseSeconds(headers.get("Age") ?? undefined) ?? 0) * 1000,
    generatedAt !== undefined && generatedAt <= now ? now - generatedAt : 0,
  );
  const initialAge = Math.floor(ageMs / 1000);
  const freshUntil = now + Math.max(0, maxAge * 1000 - ageMs);

  const staleMsUsed = generatedAt === undefined ? 0 : Math.max(0, ageMs - maxAge * 1000);

  return {
    createdAt: now,
    initialAge,
    freshUntil,
    swrUntil: freshUntil + Math.max(0, staleWhileRevalidate * 1000 - staleMsUsed),
  };
}

/** Seconds from a re-store until it is stale (`freshSeconds`) and until it expires. */
export type RetainedWindow = { freshSeconds: number; expireSeconds: number };

// The shortest lifetime that encodes `revalidate = false`. Stored headers carry a lifetime, not
// Next.js's `revalidate`, and its writers encode `false` as one of at least a year: Next.js's
// `getCacheControlHeader` (packages/next/src/server/lib/cache-control.ts) and vinext's pages send
// `s-maxage=31536000`, and vinext's data cache sends ten years. A numeric `revalidate` of a year
// gets the same header as `false` there, so the two can't be told apart here; a year or more
// reads as `false`.
const STATIC_REVALIDATE_SECONDS = 31_536_000;
const MIN_RETRY_SECONDS = 3;
const MAX_RETRY_SECONDS = 30;

/**
 * The window a failed regeneration re-stores the entry it was replacing for, as Next.js's
 * `ResponseCache.retainPreviousCacheEntry` does (packages/next/src/server/response-cache/index.ts):
 * fresh again for its `revalidate` clamped to 3-30 s (`revalidate || 3`, so `revalidate = false`
 * retries after 3 s), and servable for at least 3 s beyond that or its original lifetime,
 * whichever is longer. `headers` are the entry's stored response headers, read with the parser
 * its policy came from. Next.js keeps an undefined `expire` undefined; a header has no undefined
 * lifetime, and vinext's writers send one as a stale window of a year or more, which this keeps.
 *
 * A policy that forbids stale serving (`s-maxage`, `must-revalidate`, `proxy-revalidate`) gets
 * the retry window but no stale window, so the entry still hard-expires. Returns null for one
 * that must not be reused at all (`private`, `no-store`, `no-cache`, or a zero lifetime with no
 * stale window): a retry window would make it fresh at the edge, and Next.js never caches those.
 */
export function failedRegenerationWindow(headers: Headers): RetainedWindow | null {
  const { maxAge, reuseForbidden, staleServingForbidden, staleWhileRevalidate } =
    parseCacheLifetime(headers);
  if (reuseForbidden || (maxAge === 0 && staleWhileRevalidate === 0)) return null;
  const revalidate = maxAge >= STATIC_REVALIDATE_SECONDS ? MIN_RETRY_SECONDS : maxAge;
  const freshSeconds = Math.min(Math.max(revalidate, MIN_RETRY_SECONDS), MAX_RETRY_SECONDS);
  return {
    freshSeconds,
    expireSeconds: staleServingForbidden
      ? freshSeconds
      : Math.max(freshSeconds + MIN_RETRY_SECONDS, maxAge + staleWhileRevalidate),
  };
}

export function representationAge(createdAt: number, initialAge: number, now = Date.now()): number {
  return initialAge + Math.max(0, Math.floor((now - createdAt) / 1000));
}

export function edgeCacheControl(
  freshUntil: number,
  swrUntil: number,
  now = Date.now(),
  hasRevalidator = true,
): string {
  if (!hasRevalidator) {
    // Its writer replaces it once it goes stale, so its edge copy ends there, never later
    // (not even on an error), and the replacement needs no edge purge. The Store serves it
    // stale meanwhile.
    const remainingFreshSeconds = Math.max(0, Math.floor((freshUntil - now) / 1000));
    return `max-age=${remainingFreshSeconds}, stale-while-revalidate=0, stale-if-error=0`;
  }

  if (now < freshUntil) {
    // Rounded down, so the edge copy goes stale no later than the entry. Workers Cache then
    // revalidates it with the binding, so a put replacing the entry from then on needs no
    // edge purge either.
    const remainingFreshSeconds = Math.max(0, Math.floor((freshUntil - now) / 1000));
    const staleWhileRevalidateSeconds = Math.max(0, Math.ceil((swrUntil - freshUntil) / 1000));
    return `max-age=${remainingFreshSeconds}, stale-while-revalidate=${staleWhileRevalidateSeconds}`;
  }

  const remainingStaleSeconds = Math.max(0, Math.ceil((swrUntil - now) / 1000));
  return `max-age=0, stale-while-revalidate=${remainingStaleSeconds}`;
}

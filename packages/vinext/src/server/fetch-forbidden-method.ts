/**
 * HTTP methods the Fetch standard forbids: `new Request(url, { method })`
 * throws for them, so a Fetch-based server can't represent such a request.
 * Next.js answers them with 405 before it constructs a NextRequest.
 *
 * @see https://fetch.spec.whatwg.org/#forbidden-method
 * @see https://github.com/vercel/next.js/pull/102709
 */
const FETCH_FORBIDDEN_METHODS = new Set(["TRACE", "TRACK", "CONNECT"]);

// Node can't build a Request with a forbidden method, so its boundaries carry
// the request under this stand-in instead: routing and middleware treat it as
// any extension method, and route handler dispatch answers it with 405.
const FETCH_FORBIDDEN_STAND_IN_PREFIX = "VINEXT-FORBIDDEN-";

export function isFetchForbiddenMethod(method: string | undefined): boolean {
  const normalized = method?.toUpperCase();
  if (normalized === undefined) return false;
  return (
    FETCH_FORBIDDEN_METHODS.has(normalized) ||
    normalized.startsWith(FETCH_FORBIDDEN_STAND_IN_PREFIX)
  );
}

/** The method to build a Fetch Request with for an incoming Node request. */
export function toFetchRequestMethod(method: string | undefined): string | undefined {
  const normalized = method?.toUpperCase();
  if (normalized === undefined || !FETCH_FORBIDDEN_METHODS.has(normalized)) return method;
  return FETCH_FORBIDDEN_STAND_IN_PREFIX + normalized;
}

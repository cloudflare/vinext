/**
 * HTTP methods the Fetch standard forbids: `new Request(url, { method })`
 * throws for them, so a Fetch-based server can't represent such a request.
 * Next.js answers them with 405 before it constructs a NextRequest.
 *
 * @see https://fetch.spec.whatwg.org/#forbidden-method
 * @see https://github.com/vercel/next.js/pull/102709
 */
export function isFetchForbiddenMethod(method: string | undefined): boolean {
  const normalized = method?.toUpperCase();
  return normalized === "TRACE" || normalized === "TRACK" || normalized === "CONNECT";
}

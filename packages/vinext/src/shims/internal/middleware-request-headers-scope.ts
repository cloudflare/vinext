/**
 * The request headers of the middleware (Proxy) that is running.
 *
 * Next.js runs middleware with a request store built from the `NextRequest`
 * it hands to middleware, so `headers()` there reads through to
 * `request.headers`, including writes middleware makes to it.
 * Source: https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/adapter.ts
 *
 * vinext keeps the request's own headers context while middleware runs, for
 * `cookies()` and `draftMode()`. This scope only tells `headers()` which
 * `Headers` to read through to instead.
 */
import { getOrCreateAls } from "./als-registry.js";

const _middlewareRequestHeadersAls = getOrCreateAls<Headers>("vinext.middlewareRequestHeaders.als");

export function runWithMiddlewareRequestHeaders<T>(requestHeaders: Headers, fn: () => T): T {
  return _middlewareRequestHeadersAls.run(requestHeaders, fn);
}

export function getMiddlewareRequestHeaders(): Headers | undefined {
  return _middlewareRequestHeadersAls.getStore();
}

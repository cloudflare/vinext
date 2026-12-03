const FETCH_FORBIDDEN_HTTP_METHODS = new Set(["TRACE", "TRACK", "CONNECT"]);

export type FetchForbiddenMethodRequest = {
  headers: Headers;
  method: string | undefined;
  url: string;
};

export type FetchForbiddenRouteHandlerResolver = (
  request: FetchForbiddenMethodRequest,
) => Promise<Response | null>;

/**
 * Return whether an HTTP method is forbidden by the WHATWG Fetch standard
 * (`TRACE`, `TRACK`, `CONNECT`, matched case-insensitively).
 *
 * Constructing a Fetch `Request` with one of these methods throws a `TypeError`,
 * so App Router Route Handler requests using them must be handled before any
 * `Request` or `NextRequest` construction.
 */
export function isFetchForbiddenMethod(method: string | undefined): boolean {
  return typeof method === "string" && FETCH_FORBIDDEN_HTTP_METHODS.has(method.toUpperCase());
}

/**
 * Build a request URL from Node's raw path and Host header without throwing on
 * a malformed Host header. Falls back to `localhost`, or returns `null` if the
 * path itself cannot be parsed as a URL.
 */
export function buildFetchForbiddenRequestUrl(
  rawUrl: string,
  proto: string,
  host: string,
): string | null {
  try {
    return new URL(rawUrl, `${proto}://${host}`).toString();
  } catch {
    try {
      return new URL(rawUrl, `${proto}://localhost`).toString();
    } catch {
      return null;
    }
  }
}

/**
 * Shared entrypoint helper that filters internal headers and delegates
 * Fetch-forbidden requests to an App Router resolver before any `Request`
 * cloning occurs.
 */
export function resolveFetchForbiddenRouteRequest(
  request: FetchForbiddenMethodRequest,
  resolver: FetchForbiddenRouteHandlerResolver | undefined,
  options: {
    filterHeaders: (headers: Headers) => Headers;
    isInternalPagesRevalidation?: boolean;
    stripHeaders?: readonly string[];
  },
): Promise<Response | null> | null {
  if (!resolver || !isFetchForbiddenMethod(request.method)) return null;
  const headers = options.isInternalPagesRevalidation
    ? new Headers(request.headers)
    : options.filterHeaders(request.headers);
  if (options.stripHeaders) {
    for (const name of options.stripHeaders) headers.delete(name);
  }
  return resolver({
    headers,
    method: request.method,
    url: request.url,
  });
}

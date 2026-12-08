/**
 * Fetch a remote `/_next/image` source on a Worker host, as Next.js'
 * fetchExternalImage (packages/next/src/server/image-optimizer.ts) does on
 * Node.js, within what a Worker can check.
 *
 * A Worker cannot resolve a hostname and pin its `fetch()` to the addresses it
 * checked, so the Node.js server's DNS-rebinding guard (node-remote-image.ts)
 * has no Worker equivalent. What is checked here, for the source and for every
 * redirect hop (followed by hand, so each hop is checked before it is
 * fetched): the protocol is http(s), and, unless
 * `images.dangerouslyAllowLocalIP` is set, the host is neither a private IP
 * literal nor a `localhost` name. A hostname that resolves to a private
 * address is left to the platform: Cloudflare's network does not route a
 * Worker's subrequests to private address space. A Worker run locally
 * (`wrangler dev`, `vite dev` with workerd) has no such egress protection and
 * reaches whatever the machine reaches.
 *
 * Like Next.js, redirect targets are not matched against
 * `images.remotePatterns` again; the body is read whole, capped at
 * `images.maximumResponseBody` (413), an empty body answers 400, an upstream
 * error keeps its status, a read failure answers 500, and the request times
 * out after 7 seconds (504).
 */

import { isPrivateIp } from "vinext/shims/image-config";
import { imageSourceErrorResponse } from "./image-optimization.js";

const INVALID_UPSTREAM = '"url" parameter is valid but upstream response is invalid';
/** Next.js' upstream timeout (`agentOptions.timeout`). */
const REQUEST_TIMEOUT = 7_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const FETCH_HEADERS = {
  accept: "*/*",
  "accept-language": "*",
  "sec-fetch-mode": "cors",
};

export type FetchWorkerRemoteImageOptions = {
  dangerouslyAllowLocalIP: boolean;
  maximumResponseBody: number;
  /** `images.maximumRedirects`. */
  maximumRedirects: number;
  /** The subrequest fetch, replaceable in tests. */
  fetch?: typeof fetch;
};

/**
 * Whether a Worker may fetch `url`: an http(s) URL whose host is no private
 * IP literal or `localhost` name (RFC 6761 reserves it for loopback), unless
 * private addresses are allowed.
 */
function isFetchableRemoteUrl(url: URL, dangerouslyAllowLocalIP: boolean): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (dangerouslyAllowLocalIP) return true;
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return false;
  return !isPrivateIp(hostname);
}

/**
 * Fetch a remote image source `href` that already matched
 * `images.remotePatterns`. Returns the upstream image (its bytes, Content-Type
 * and Cache-Control), or the image endpoint's error for it.
 */
export async function fetchWorkerRemoteImage(
  href: string,
  options: FetchWorkerRemoteImageOptions,
): Promise<Response> {
  const fetchImpl = options.fetch ?? fetch;
  let url = new URL(href);
  for (let remaining = options.maximumRedirects; ; remaining--) {
    if (!isFetchableRemoteUrl(url, options.dangerouslyAllowLocalIP)) {
      console.error(
        `[vinext] upstream image ${url.href} is not allowed: Workers fetch only http(s) URLs, ` +
          "and no private IP or localhost host unless images.dangerouslyAllowLocalIP = true.",
      );
      return imageSourceErrorResponse(400, '"url" parameter is not allowed');
    }

    const signal = AbortSignal.timeout(REQUEST_TIMEOUT);
    const timedOut = () =>
      imageSourceErrorResponse(504, '"url" parameter is valid but upstream response timed out');
    let response: Response;
    try {
      response = await fetchImpl(url.href, {
        headers: FETCH_HEADERS,
        redirect: "manual",
        signal,
      });
    } catch (error) {
      if (signal.aborted) return timedOut();
      console.error("[vinext] Failed to fetch remote image", url.href, error);
      return imageSourceErrorResponse(500, INVALID_UPSTREAM);
    }

    const location = response.headers.get("Location");
    if (REDIRECT_STATUSES.has(response.status) && location && URL.canParse(location, url.href)) {
      // A redirect body is never used; reading it would download bytes
      // `maximumResponseBody` does not cap.
      response.body?.cancel().catch(() => {});
      if (remaining === 0) return imageSourceErrorResponse(508, INVALID_UPSTREAM);
      url = new URL(location, url.href);
      continue;
    }

    if (response.status < 200 || response.status > 299) {
      response.body?.cancel().catch(() => {});
      return imageSourceErrorResponse(response.status || 500, INVALID_UPSTREAM);
    }

    if (
      Number(response.headers.get("Content-Length") ?? Number.NaN) > options.maximumResponseBody
    ) {
      response.body?.cancel().catch(() => {});
      return imageSourceErrorResponse(413, INVALID_UPSTREAM);
    }
    const chunks: Uint8Array[] = [];
    let length = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > options.maximumResponseBody) {
            reader.cancel().catch(() => {});
            return imageSourceErrorResponse(413, INVALID_UPSTREAM);
          }
          chunks.push(value);
        }
      } catch (error) {
        if (signal.aborted) return timedOut();
        console.error("[vinext] Failed to read remote image", url.href, error);
        return imageSourceErrorResponse(500, INVALID_UPSTREAM);
      }
    }
    if (length === 0) return imageSourceErrorResponse(400, INVALID_UPSTREAM);

    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const headers = new Headers();
    for (const name of ["Content-Type", "Cache-Control"]) {
      const value = response.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return new Response(bytes, { headers });
  }
}

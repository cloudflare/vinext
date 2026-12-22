import type { PrerenderRouteHandlerMarker } from "vinext/shims/request-context";
import {
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_PRERENDER_ROUTE_HANDLER_HEADER,
} from "./headers.js";

/**
 * Sets the prerender Route Handler marker only from the entry the server
 * recorded when it stored the response (app-route-handler-execution.ts), which
 * handlers, middleware and proxied upstream responses can't reach, and drops
 * one they set. Mirrors the prerender special-error marker in prod-server.ts.
 */
export function markPrerenderRouteHandler(
  response: Response,
  marker: PrerenderRouteHandlerMarker | undefined,
  options: { threw?: boolean } = {},
): Response {
  const trusted = marker !== undefined && marker.status === response.status;
  // A handler that threw within the task answers with the framework's 500;
  // the build fails on it, as it does on a page's thrown render error.
  const threw = options.threw === true && response.status === 500;
  if (!trusted && !threw && !response.headers.has(VINEXT_PRERENDER_ROUTE_HANDLER_HEADER)) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.delete(VINEXT_PRERENDER_ROUTE_HANDLER_HEADER);
  if (trusted) headers.set(VINEXT_PRERENDER_ROUTE_HANDLER_HEADER, JSON.stringify(marker));
  if (threw) headers.set(VINEXT_PRERENDER_RENDER_ERROR_HEADER, "1");
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A stored Route Handler entry the build reads back, less its body. */
export type PrerenderedRouteHandlerEntry = Omit<PrerenderRouteHandlerMarker, "headerNames"> & {
  headers: Record<string, string | string[]>;
};

/**
 * Reads the marker `markPrerenderRouteHandler` set, or null. The stored
 * headers' values come from the response, by the names the marker lists.
 */
export function readPrerenderRouteHandlerMarker(
  headers: Headers,
): PrerenderedRouteHandlerEntry | null {
  const value = headers.get(VINEXT_PRERENDER_ROUTE_HANDLER_HEADER);
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { headerNames, status, revalidate, expire, tags } = parsed as Record<string, unknown>;
    if (!isFiniteNumber(status) || !Array.isArray(headerNames)) return null;
    const entryHeaders: Record<string, string | string[]> = {};
    for (const name of headerNames) {
      if (typeof name !== "string") continue;
      if (name === "set-cookie") {
        const cookies = headers.getSetCookie();
        if (cookies.length > 0) entryHeaders[name] = cookies;
        continue;
      }
      const header = headers.get(name);
      if (header !== null) entryHeaders[name] = header;
    }
    return {
      headers: entryHeaders,
      status,
      ...(isFiniteNumber(revalidate) ? { revalidate } : {}),
      ...(isFiniteNumber(expire) ? { expire } : {}),
      tags: Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string") : [],
    };
  } catch {
    return null;
  }
}

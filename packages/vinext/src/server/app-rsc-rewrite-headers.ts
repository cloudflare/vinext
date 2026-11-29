/**
 * Next.js's rewrite headers on App Router RSC responses.
 *
 * When routing renders a different URL than the one an RSC request named, a
 * middleware or config rewrite, Next.js says which on the response:
 * `x-nextjs-rewritten-path` carries the rewritten pathname and
 * `x-nextjs-rewritten-query` the rewritten query, without its `?`. An
 * intercepted render is one more rewrite there: Next.js turns every
 * interception route into a rewrite to the intercepting route's app path
 * (`/[locale]/(.)[username]/p/[id]`, with the params filled in), applied after
 * middleware, so that final destination is the one the header names.
 *
 * Refs:
 * - packages/next/src/server/lib/router-utils/resolve-routes.ts (rewrites,
 *   which also keep the final path authoritative over an earlier middleware
 *   rewrite: vercel/next.js#97953)
 * - packages/next/src/server/web/adapter.ts (middleware rewrites)
 * - packages/next/src/lib/generate-interception-routes-rewrites.ts
 */

import type { AppPageParams } from "./app-page-boundary.js";

export const NEXT_REWRITTEN_PATH_HEADER = "x-nextjs-rewritten-path";
export const NEXT_REWRITTEN_QUERY_HEADER = "x-nextjs-rewritten-query";

/** Encode a param value the way it reads in a URL path segment. */
function encodePathParam(value: string): string {
  // A literal `%` or `/` in a decoded value stays a character of the segment.
  const escaped = value.replace(/%/g, "%25").replace(/\//g, "%2F");
  return new URL(`/${escaped}`, "http://n").pathname.slice(1);
}

/**
 * Fill one app-path segment's dynamic part: `[id]`, `[...slug]`,
 * `[[...slug]]`, behind an optional interception marker. Returns null for an
 * optional catch-all with no value, which drops the segment.
 */
function fillAppPathSegment(segment: string, params: AppPageParams): string | null {
  const dynamic = /^(\(\.{1,3}\)(?:\(\.\.\))?)?\[(\[)?(\.\.\.)?([^\]]+)\]\]?$/.exec(segment);
  if (dynamic === null) return segment;
  const [, marker = "", optional, catchAll, name] = dynamic;
  const value = params[name];
  if (value === undefined || (Array.isArray(value) && value.length === 0)) {
    return optional ? (marker === "" ? null : marker) : null;
  }
  const filled = Array.isArray(value)
    ? value.map(encodePathParam).join("/")
    : catchAll
      ? value.split("/").map(encodePathParam).join("/")
      : encodePathParam(value);
  return marker + filled;
}

/**
 * The pathname, without basePath, an intercepted render is rewritten to:
 * the intercepting page's app path, its route groups and `@slot` folders
 * dropped as Next.js's normalizeAppPath does, with the request's params.
 * Returns null when a required param is missing.
 */
export function resolveInterceptingAppPathname(
  sourcePageSegments: readonly string[],
  params: AppPageParams,
): string | null {
  const segments: string[] = [];
  for (const segment of sourcePageSegments) {
    if (segment === "" || segment.startsWith("@")) continue;
    // A route group, but not an interception marker, which ends in its target.
    if (segment.startsWith("(") && segment.endsWith(")") && !/^\(\.{1,3}\)/.test(segment)) {
      continue;
    }
    const filled = fillAppPathSegment(segment, params);
    if (filled === null) {
      if (/\[\[\.\.\./.test(segment)) continue;
      return null;
    }
    segments.push(filled);
  }
  return `/${segments.join("/")}`;
}

function splitPathAndSearch(pathAndSearch: string): { pathname: string; search: string } {
  const withoutHash = pathAndSearch.split("#", 1)[0];
  const queryIndex = withoutHash.indexOf("?");
  return queryIndex === -1
    ? { pathname: withoutHash, search: "" }
    : {
        pathname: withoutHash.slice(0, queryIndex),
        search: withoutHash.slice(queryIndex),
      };
}

/**
 * The rewrite headers an RSC response carries when the rendered URL differs
 * from the requested one, as `[name, value]` pairs. Both URLs are serialized
 * paths without basePath, as the request handler compares them; the path
 * header adds basePath back, as a rewrite destination carries it in Next.js.
 */
export function resolveRscRewriteHeaders(options: {
  basePath: string;
  /** The intercepting route's rewritten pathname, when the render intercepts. */
  interceptedPathname: string | null;
  renderedPathAndSearch: string;
  requestedPathAndSearch: string;
}): [name: string, value: string][] {
  const requested = splitPathAndSearch(options.requestedPathAndSearch);
  const rendered = splitPathAndSearch(options.renderedPathAndSearch);
  const renderedPathname = options.interceptedPathname ?? rendered.pathname;
  const headers: [string, string][] = [];
  if (renderedPathname !== requested.pathname) {
    headers.push([
      NEXT_REWRITTEN_PATH_HEADER,
      options.basePath !== "" && renderedPathname === "/"
        ? options.basePath
        : options.basePath + renderedPathname,
    ]);
  }
  if (rendered.search !== requested.search) {
    headers.push([NEXT_REWRITTEN_QUERY_HEADER, rendered.search.slice(1)]);
  }
  return headers;
}

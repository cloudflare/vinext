/**
 * Shared basePath helpers.
 *
 * Next.js only treats a pathname as being under basePath when it is an exact
 * match ("/app") or starts with the basePath followed by a path separator
 * ("/app/..."). Prefix-only matches like "/application" must be left intact.
 */

/**
 * Check whether a pathname is inside the configured basePath.
 */
export function hasBasePath(pathname: string, basePath: string): boolean {
  if (!basePath) return false;
  return pathname === basePath || pathname.startsWith(basePath + "/");
}

/**
 * Strip the basePath prefix from a pathname when it matches on a segment
 * boundary. Returns the original pathname when it is outside the basePath.
 */
export function stripBasePath(pathname: string, basePath: string): string {
  if (!hasBasePath(pathname, basePath)) return pathname;
  return pathname.slice(basePath.length) || "/";
}

/**
 * Where a local config rewrite destination leaves routing, which works on
 * basePath-stripped pathnames. A rule without `basePath: false` gets the
 * basePath added to its destination, so it stays inside it. A
 * `basePath: false` rule's destination is used as written, and Next.js decides
 * by its prefix whether it reaches a filesystem route: resolve-routes.ts:303-308
 * and router-utils/filesystem.ts:705-716 (v16.4.6) match only a pathname under
 * the basePath, with the basePath removed. So `/docs/final` (basePath `/docs`)
 * routes as `/final`, and `/final` reaches no route. Middleware rewrites decide
 * the same way (middleware-runtime.ts).
 *
 * `destination` is a local path with an optional query or hash.
 */
export function resolveConfigRewriteBasePath(
  destination: string,
  rewrite: { basePath?: false },
  basePath: string,
): { destination: string; hasBasePath: boolean } {
  if (!basePath || rewrite.basePath !== false) return { destination, hasBasePath: true };
  const suffixStart = destination.search(/[?#]/);
  const pathname = suffixStart === -1 ? destination : destination.slice(0, suffixStart);
  if (!hasBasePath(pathname, basePath)) return { destination, hasBasePath: false };
  const suffix = suffixStart === -1 ? "" : destination.slice(suffixStart);
  return { destination: stripBasePath(pathname, basePath) + suffix, hasBasePath: true };
}

/**
 * Add the configured basePath to a pathname unless it is already inside that
 * basePath. Query strings and hashes must be handled by callers before calling
 * this pathname-only helper.
 */
export function addBasePathToPathname(pathname: string, basePath: string | undefined): string {
  if (!basePath || hasBasePath(pathname, basePath)) return pathname;
  return pathname === "/" ? basePath : `${basePath}${pathname}`;
}

/**
 * Re-add a basePath that `stripBasePath` removed. Unlike
 * `addBasePathToPathname`, this always prepends it: a stripped route whose
 * first segment equals the basePath (basePath "/docs", route "/docs/a") still
 * starts with the basePath and must not be mistaken for the original URL.
 */
export function restoreBasePath(pathname: string, basePath: string | undefined): string {
  if (!basePath) return pathname;
  return pathname === "/" ? basePath : `${basePath}${pathname}`;
}

/**
 * Remove trailing slashes from a pathname while preserving the root "/".
 * Collapses any number of trailing slashes ("/a//" → "/a"). Used by the
 * trailing-slash redirect path and route pattern normalization.
 */
export function removeTrailingSlash(pathname: string): string {
  if (pathname === "/") return "/";
  let end = pathname.length;
  while (end > 0 && pathname.charCodeAt(end - 1) === 47 /* "/" */) end--;
  return end === 0 ? "/" : pathname.slice(0, end);
}

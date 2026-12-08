/**
 * Shared URL utilities for same-origin detection.
 *
 * Used by link.tsx, app-router-navigation.ts, and router.ts to normalize
 * same-origin absolute URLs to local paths for client-side navigation.
 */
import { decodePercentEncodedUnreserved } from "../routing/utils.js";
import { hasBasePath, stripBasePath } from "../utils/base-path.js";

// Mirrors Next.js's absolute URL classification:
// packages/next/src/shared/lib/utils.ts
const ABSOLUTE_URL_REGEX = /^[a-zA-Z][a-zA-Z\d+\-.]*?:/;

export function isAbsoluteUrl(url: string): boolean {
  const firstChar = url.charCodeAt(0);
  const startsWithLetter =
    (firstChar >= 65 && firstChar <= 90) || (firstChar >= 97 && firstChar <= 122);

  return startsWithLetter && ABSOLUTE_URL_REGEX.test(url);
}

export function isAbsoluteOrProtocolRelativeUrl(url: string): boolean {
  return isAbsoluteUrl(url) || url.startsWith("//");
}

export function getWindowOrigin(): string | null {
  if (typeof window === "undefined") return null;
  const { origin, href } = window.location;
  if (origin) return origin;
  try {
    return new URL(href).origin;
  } catch {
    return null;
  }
}

/**
 * A same-origin pathname can start with "//" (e.g. `https://app.com//evil.com`),
 * and as a local path that is a protocol-relative reference to another host.
 * Collapse the leading slashes: Next.js does the same for these URLs, on the
 * client (`resolveHref`) or with its server's repeated-slash 308.
 */
export function collapseLeadingSlashes(pathname: string): string {
  return pathname.replace(/^\/{2,}/, "/");
}

/**
 * If `url` is an absolute same-origin URL, return the local path
 * (pathname + search + hash), with the pathname's unreserved escapes decoded
 * as a request to it would be. Returns null for truly external URLs or on the
 * server (where origin is unknown).
 */
export function toSameOriginPath(url: string): string | null {
  const origin = getWindowOrigin();
  if (!origin) return null;
  try {
    const parsed = url.startsWith("//") ? new URL(url, origin) : new URL(url);
    if (parsed.origin === origin) {
      return (
        collapseLeadingSlashes(decodePercentEncodedUnreserved(parsed.pathname)) +
        parsed.search +
        parsed.hash
      );
    }
  } catch {
    // not a valid absolute URL — ignore
  }
  return null;
}

/**
 * If `url` is an absolute same-origin URL, return the app-relative path
 * (basePath stripped from the pathname, if configured). Returns null for
 * truly external URLs or on the server.
 */
export function toSameOriginAppPath(url: string, basePath: string): string | null {
  const localPath = toSameOriginPath(url);
  if (localPath == null || !basePath) return localPath;

  try {
    const parsed = new URL(localPath, "http://vinext.local");
    if (!hasBasePath(parsed.pathname, basePath)) {
      return null;
    }
    const pathname = collapseLeadingSlashes(stripBasePath(parsed.pathname, basePath));
    return pathname + parsed.search + parsed.hash;
  } catch {
    return localPath;
  }
}

/**
 * Split a path string into pathname, query, and hash without depending on
 * the URL constructor (which would resolve relative paths against an origin).
 *
 * Ported from Next.js: packages/next/src/shared/lib/router/utils/parse-path.ts
 */
function parsePath(path: string): { pathname: string; query: string; hash: string } {
  const hashIndex = path.indexOf("#");
  const queryIndex = path.indexOf("?");
  const hasQuery = queryIndex > -1 && (hashIndex < 0 || queryIndex < hashIndex);

  if (hasQuery || hashIndex > -1) {
    return {
      pathname: path.substring(0, hasQuery ? queryIndex : hashIndex),
      query: hasQuery ? path.substring(queryIndex, hashIndex > -1 ? hashIndex : undefined) : "",
      hash: hashIndex > -1 ? path.slice(hashIndex) : "",
    };
  }

  return { pathname: path, query: "", hash: "" };
}

/**
 * Drop trailing slashes from a route while preserving the bare root.
 *
 * Ported from Next.js: packages/next/src/shared/lib/router/utils/remove-trailing-slash.ts
 */
function removeRouteTrailingSlash(route: string): string {
  return route.replace(/\/$/, "") || "/";
}

/**
 * Normalise the trailing slash of a local URL according to the
 * `trailingSlash` config option in `next.config.js`. Used by the `<Link>`
 * shim so that rendered `href` attributes match the canonical URL form
 * (which is what the server-side redirect would otherwise enforce).
 *
 * Behaviour matches Next.js's client-side `normalizePathTrailingSlash`:
 * packages/next/src/client/normalize-trailing-slash.ts
 *
 * - Absolute URLs (`http://`, `https://`, `//`) and non-local strings are
 *   returned unchanged.
 * - Paths whose final segment looks like a filename (`...\.ext`) have any
 *   trailing slash stripped even when `trailingSlash: true`, mirroring the
 *   `.well-known`-aware redirect rule shipped in `routes-manifest.json`.
 * - Query strings and hash fragments are preserved verbatim.
 * - Idempotent: already-canonical paths round-trip unchanged.
 * - With `skipTrailingSlashRedirect`, every path is returned as written, like
 *   Next.js's `__NEXT_MANUAL_TRAILING_SLASH` short-circuit.
 */
export function normalizePathTrailingSlash(path: string, trailingSlash: boolean): string {
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    process.env.__VINEXT_MANUAL_TRAILING_SLASH === "true"
  ) {
    return path;
  }

  const { pathname, query, hash } = parsePath(path);

  if (trailingSlash) {
    if (hasFileLikeLastSegment(pathname)) {
      // Looks like a filename — strip trailing slash even with trailingSlash: true.
      return `${removeRouteTrailingSlash(pathname)}${query}${hash}`;
    }
    if (pathname.endsWith("/")) {
      return `${pathname}${query}${hash}`;
    }
    return `${pathname}/${query}${hash}`;
  }

  return `${removeRouteTrailingSlash(pathname)}${query}${hash}`;
}

// The last segment, ignoring one terminal slash, has a dot followed by more
// characters. Scanned without a regex, which backtracks on runs of dots.
function hasFileLikeLastSegment(pathname: string): boolean {
  const end = pathname.endsWith("/") ? pathname.length - 1 : pathname.length;
  const dot = pathname.indexOf(".", pathname.lastIndexOf("/", end - 1) + 1);
  return dot !== -1 && dot < end - 1;
}

/**
 * Prepend basePath to a local path for browser URLs / fetches.
 */
export function withBasePath(path: string, basePath: string): string {
  if (!basePath || !path.startsWith("/") || isAbsoluteOrProtocolRelativeUrl(path)) {
    return path;
  }

  return basePath + path;
}

/**
 * Finish a prefixed interpolated `//...` app path written as a dot-segment
 * path (`<prefix>/.//...`, so URL helpers keep it a path): normalize its
 * trailing slash while it is still a local path, then drop the `/.`. A domain
 * locale URL keeps its origin, as Next.js normalizes the path before joining
 * the domain.
 */
export function finishInterpolatedDoubleSlashPath(url: string, trailingSlash: boolean): string {
  const origin = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i.exec(url)?.[0] ?? "";
  const path = normalizePathTrailingSlash(url.slice(origin.length), trailingSlash);
  return origin + path.replace(/\/\.(?=[/?#]|$)/, "");
}

/**
 * Resolve a potentially relative href against the current URL.
 * Handles: "#hash", "?query", "?query#hash", and relative paths.
 */
export function resolveRelativeHref(href: string, currentUrl?: string, basePath = ""): string {
  const base = currentUrl ?? (typeof window !== "undefined" ? window.location.href : undefined);

  if (!base) return href;

  if (href.startsWith("/") || isAbsoluteOrProtocolRelativeUrl(href)) {
    return href;
  }

  try {
    const resolved = new URL(href, base);
    const pathname =
      basePath && resolved.pathname === basePath
        ? ""
        : basePath
          ? stripBasePath(resolved.pathname, basePath)
          : resolved.pathname;
    return pathname + resolved.search + resolved.hash;
  } catch {
    return href;
  }
}

const URL_AUTHORITY_RE = /^(?:[a-z][a-z\d+\-.]*:)?\/\/[^/?#]*/i;

/**
 * Decode percent-encoded unreserved characters in the pathname of a local or
 * same-origin href, as the server does for every request, so
 * `router.push("/%61bout")` routes and commits `/about` like a document
 * request to it would. Other hrefs are returned unchanged.
 */
export function canonicalizeHrefPathname(href: string): string {
  if (!href.includes("%")) return href;
  let start = 0;
  if (isAbsoluteOrProtocolRelativeUrl(href)) {
    const authority = URL_AUTHORITY_RE.exec(href);
    if (!authority || toSameOriginPath(href) === null) return href;
    start = authority[0].length;
  }
  const queryOrHash = href.slice(start).search(/[?#]/);
  const end = queryOrHash === -1 ? href.length : start + queryOrHash;
  const pathname = href.slice(start, end);
  const canonical = decodePercentEncodedUnreserved(pathname);
  return canonical === pathname ? href : href.slice(0, start) + canonical + href.slice(end);
}

/**
 * Convert a local navigation target into the browser URL that should be used
 * for history entries, fetches, and onNavigate callbacks.
 */
export function toBrowserNavigationHref(href: string, currentUrl?: string, basePath = ""): string {
  const resolved = canonicalizeHrefPathname(resolveRelativeHref(href, currentUrl, basePath));

  if (!basePath) {
    return withBasePath(resolved, basePath);
  }

  if (resolved === "") {
    return basePath;
  }

  // A relative href resolved on a `<basePath>//...` page keeps that page's
  // app path, which is not a protocol-relative URL.
  if (
    resolved.startsWith("?") ||
    resolved.startsWith("#") ||
    (resolved.startsWith("//") && href !== resolved)
  ) {
    return basePath + resolved;
  }

  return withBasePath(resolved, basePath);
}

/**
 * Resolve an App Router target into the canonical browser pathname used by
 * both document URLs and RSC fetches. The trailing-slash pass must happen
 * after adding basePath so the base-path root (`/` -> `/docs/`) is normalized
 * consistently with deploy-time CDN warmup.
 */
export function toCanonicalBrowserNavigationHref(
  href: string,
  currentUrl: string | undefined,
  basePath: string,
  trailingSlash: boolean,
): string {
  return normalizePathTrailingSlash(
    toBrowserNavigationHref(href, currentUrl, basePath),
    trailingSlash,
  );
}

export function isHashOnlyBrowserUrlChange(
  href: string,
  currentHref: string,
  basePath = "",
): boolean {
  try {
    const current = new URL(currentHref);
    const next = new URL(href, currentHref);
    const currentPathname = stripBasePath(current.pathname, basePath);
    const nextPathname = stripBasePath(next.pathname, basePath);
    // Pages Router hash-change events use the browser-visible search string.
    // Keep this raw comparison distinct from the App Router planner's parsed
    // search-param comparison until their separate navigation lifecycles are
    // deliberately unified.
    //
    // Adding, changing or removing the hash (/page#a -> /page) is hash-only:
    // Next.js `onlyAHashChange` compares `oldHash !== newHash`
    // (shared/lib/router/router.ts), and leaving a hash scrolls to the top
    // instead of fetching the page again. The same URL with no hash on either
    // side is not hash-only. Adapted from cloudflare/vinext#2083.
    return (
      currentPathname === nextPathname &&
      current.search === next.search &&
      (next.hash !== "" || current.hash !== "")
    );
  } catch {
    return false;
  }
}

/**
 * Client-side resolver that decides whether a URL should be soft-navigated
 * (App Router / RSC) or hard-navigated (Pages Router / document). Delegates
 * the owner decision to `compareHybridRoutePatterns` in `routing/utils.ts`
 * so the server and the client reach the same answer for the same
 * (pages pattern, app pattern) pair.
 *
 * Lives in `shims/internal/` because both `link.tsx` and the App Router
 * browser entry import it without pulling in the server route graph.
 *
 * The App + Pages route manifests are emitted once per page load by the
 * Vite plugin onto the matching `__VINEXT_*_PREFETCH_ROUTES__` window
 * globals (see `entries/app-browser-entry.ts` and
 * `entries/pages-client-entry.ts`). Hybrid builds expose both globals; a
 * single-router build only sets its own.
 */
import { parseCookies, type RequestContext } from "../../config/config-matchers.js";
import { matchClientRewrite } from "../../client/client-rewrite-matcher.js";
import type { ClientRewrite } from "../../client/client-rewrites.js";
import { mergeRewriteQuery } from "../../utils/query.js";
import { canonicalizeHrefPathname } from "../url-utils.js";
import { addClientConfigDefaultLocale } from "../client-locale.js";
import {
  matchDirectHybridClientRoutes,
  resolveSameOriginAppPathname,
  resolveMatchedHybridClientRouteOwner,
  type HybridClientOwner,
} from "./hybrid-client-route-owner-direct.js";

export type { HybridClientOwner } from "./hybrid-client-route-owner-direct.js";

const TRAILING_SLASH = process.env.__VINEXT_TRAILING_SLASH === "true";
const SKIP_PROXY_URL_NORMALIZE = process.env.__VINEXT_SKIP_PROXY_URL_NORMALIZE === "true";

/**
 * `isNavigationHref` marks the URL being navigated to, as opposed to a
 * rewrite destination. Like the server, rules match the navigation URL's
 * default-locale-prefixed pathname, and only it keeps the locale root's
 * trailing slash (`shouldRestoreLocaleRootTrailingSlash`). A destination is
 * matched as-is: Next.js's resolve-routes.ts matches later rules against
 * `parsedDestination.pathname` without inserting the default locale again.
 */
function resolveClientRewrite(
  href: string,
  basePath: string,
  rewrites: readonly ClientRewrite[],
  continueAfterMatch = false,
  isNavigationHref = false,
): { kind: "document" } | { href: string; kind: "rewrite" } | null {
  const initialUrl = new URL(href, window.location.href);
  const basePathState = {
    basePath,
    hadBasePath: basePath
      ? initialUrl.pathname === basePath || initialUrl.pathname.startsWith(`${basePath}/`)
      : true,
  };
  let currentHref = href;
  let matched = false;

  for (const rewrite of rewrites) {
    const appPathname = resolveSameOriginAppPathname(currentHref, basePath);
    if (appPathname === null) return null;
    const url = new URL(currentHref, window.location.href);
    const pathname =
      isNavigationHref && !matched
        ? addClientConfigDefaultLocale(
            appPathname,
            url.hostname,
            TRAILING_SLASH && !SKIP_PROXY_URL_NORMALIZE && url.pathname.endsWith("/"),
          )
        : appPathname;
    const headers = new Headers({ "user-agent": globalThis.navigator?.userAgent ?? "" });
    const context: RequestContext = {
      cookies: parseCookies(globalThis.document?.cookie ?? ""),
      headers,
      host: url.hostname,
      query: url.searchParams,
    };
    const result = matchClientRewrite(pathname, rewrite, context, basePathState);
    if (result === null) continue;
    if (result.kind === "server") return { kind: "document" };
    currentHref = mergeRewriteQuery(currentHref, result.destination);
    matched = true;
    if (!continueAfterMatch) break;
  }

  return matched ? { href: currentHref, kind: "rewrite" } : null;
}

export function resolveHybridClientRewriteHref(href: string, basePath: string): string | null {
  return resolveHybridClientRewrite(href, basePath)?.href ?? null;
}

/**
 * Apply the config rewrites to `href` as the client does. `kind: "document"`
 * means a matched rewrite is left to the server: its destination is external,
 * or it has conditions only the server can evaluate. `href` is then the URL
 * the earlier rewrites produced, or `null` when none applied.
 */
export function resolveHybridClientRewrite(
  href: string,
  basePath: string,
): { href: string | null; kind: "document" } | { href: string; kind: "rewrite" } | null {
  href = canonicalizeHrefPathname(href);
  if (typeof window === "undefined") return null;

  const rewrites = window.__VINEXT_CLIENT_REWRITES__;
  if (!rewrites) return null;

  let currentHref = href;
  let didRewrite = false;

  const beforeFilesRewrite = resolveClientRewrite(
    currentHref,
    basePath,
    rewrites.beforeFiles,
    true,
    true,
  );
  if (beforeFilesRewrite?.kind === "document") return { href: null, kind: "document" };
  if (beforeFilesRewrite?.kind === "rewrite") {
    currentHref = beforeFilesRewrite.href;
    didRewrite = true;
  }

  let matches = matchDirectHybridClientRoutes(currentHref, basePath);

  // A Pages API route may own an /api URL, so its afterFiles and fallback
  // rewrites are left to the document request.
  if (
    !matches.pagesApiRequest &&
    (matches.appMatch === null || matches.appMatch.isDynamic) &&
    (matches.pagesMatch === null || matches.pagesMatch.isDynamic)
  ) {
    for (const rewrite of rewrites.afterFiles) {
      const afterFilesRewrite = resolveClientRewrite(
        currentHref,
        basePath,
        [rewrite],
        false,
        !didRewrite,
      );
      if (afterFilesRewrite?.kind === "document") {
        return { href: didRewrite ? currentHref : null, kind: "document" };
      }
      if (afterFilesRewrite?.kind !== "rewrite") continue;
      currentHref = afterFilesRewrite.href;
      didRewrite = true;
      matches = matchDirectHybridClientRoutes(currentHref, basePath);
      if (matches.pagesApiRequest || matches.appMatch || matches.pagesMatch) break;
    }
  }

  if (!matches.pagesApiRequest && matches.appMatch === null && matches.pagesMatch === null) {
    for (const rewrite of rewrites.fallback) {
      const fallbackRewrite = resolveClientRewrite(
        currentHref,
        basePath,
        [rewrite],
        false,
        !didRewrite,
      );
      if (fallbackRewrite?.kind === "document") {
        return { href: didRewrite ? currentHref : null, kind: "document" };
      }
      if (fallbackRewrite?.kind !== "rewrite") continue;
      currentHref = fallbackRewrite.href;
      didRewrite = true;
      matches = matchDirectHybridClientRoutes(currentHref, basePath);
      if (matches.pagesApiRequest || matches.appMatch || matches.pagesMatch) break;
    }
  }

  return didRewrite ? { href: currentHref, kind: "rewrite" } : null;
}

/**
 * Decide which router should own a soft-navigated URL. Returns:
 *   - "app"    → the App Router runtime handles the navigation (RSC fetch).
 *   - "pages"  → Pages owns the URL; the caller must hard-navigate instead.
 *   - null     → no router matched (preserves the existing 404 path).
 *
 * `basePath` must match what the page uses (typically `process.env.__NEXT_ROUTER_BASEPATH`).
 *
 * The lookup uses the App and Pages manifests on `window` so the same
 * matcher trie produces the same result the server will see when the
 * request lands.
 */
export function resolveHybridClientRouteOwner(
  href: string,
  basePath: string,
): HybridClientOwner | null {
  if (typeof window === "undefined") return null;
  // Rewrites and routes match the canonical pathname, as on the server.
  href = canonicalizeHrefPathname(href);

  const rewrites = window.__VINEXT_CLIENT_REWRITES__;
  let didRewrite = false;

  if (rewrites) {
    const beforeFilesRewrite = resolveClientRewrite(
      href,
      basePath,
      rewrites.beforeFiles,
      true,
      true,
    );
    if (beforeFilesRewrite?.kind === "document") return "document";
    if (beforeFilesRewrite?.kind === "rewrite") {
      href = beforeFilesRewrite.href;
      didRewrite = true;
    }
  }

  let matches = matchDirectHybridClientRoutes(href, basePath);

  if (
    rewrites &&
    !matches.pagesApiRequest &&
    (matches.appMatch === null || matches.appMatch.isDynamic) &&
    (matches.pagesMatch === null || matches.pagesMatch.isDynamic)
  ) {
    for (const rewrite of rewrites.afterFiles) {
      const afterFilesRewrite = resolveClientRewrite(href, basePath, [rewrite], false, !didRewrite);
      if (afterFilesRewrite?.kind === "document") return "document";
      if (afterFilesRewrite?.kind !== "rewrite") continue;
      href = afterFilesRewrite.href;
      didRewrite = true;
      matches = matchDirectHybridClientRoutes(href, basePath);
      if (matches.pagesApiRequest || matches.appMatch || matches.pagesMatch) break;
    }
  }

  if (
    rewrites &&
    !matches.pagesApiRequest &&
    matches.appMatch === null &&
    matches.pagesMatch === null
  ) {
    for (const rewrite of rewrites.fallback) {
      const fallbackRewrite = resolveClientRewrite(href, basePath, [rewrite], false, !didRewrite);
      if (fallbackRewrite?.kind === "document") return "document";
      if (fallbackRewrite?.kind !== "rewrite") continue;
      href = fallbackRewrite.href;
      didRewrite = true;
      matches = matchDirectHybridClientRoutes(href, basePath);
      if (matches.pagesApiRequest || matches.appMatch || matches.pagesMatch) break;
    }
  }

  return resolveMatchedHybridClientRouteOwner(matches);
}

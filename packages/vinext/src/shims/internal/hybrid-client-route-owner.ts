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
import {
  matchDirectHybridClientRoutes,
  resolveSameOriginAppPathname,
  resolveMatchedHybridClientRouteOwner,
  type HybridClientOwner,
} from "./hybrid-client-route-owner-direct.js";

export type { HybridClientOwner } from "./hybrid-client-route-owner-direct.js";

/** An href to match rewrites against, or null when it leaves the origin. */
type ClientRewriteTarget = {
  context: RequestContext;
  /** Whether the href carried the basePath, as in `BasePathMatchState`. */
  hadBasePath: boolean;
  /** The App pathname rules match against. */
  pathname: string;
} | null;

/**
 * The per-href inputs of client rewrite matching, built once per resolution
 * instead of once per rule. Cookies and headers are the same for every href
 * and are only read when a matched rule has `has` / `missing` conditions;
 * the URL-derived parts are rebuilt only when a rewrite changes the href.
 */
function createClientRewriteScope(basePath: string): (href: string) => ClientRewriteTarget {
  let cookies: Record<string, string> | undefined;
  let headers: Headers | undefined;
  let cachedHref: string | undefined;
  let cachedTarget: ClientRewriteTarget | undefined;

  return (href) => {
    if (cachedTarget !== undefined && cachedHref === href) return cachedTarget;
    cachedHref = href;
    const pathname = resolveSameOriginAppPathname(href, basePath);
    if (pathname === null) return (cachedTarget = null);
    const url = new URL(href, window.location.href);
    cachedTarget = {
      hadBasePath: basePath
        ? url.pathname === basePath || url.pathname.startsWith(`${basePath}/`)
        : true,
      pathname,
      context: {
        get cookies() {
          return (cookies ??= parseCookies(globalThis.document?.cookie ?? ""));
        },
        get headers() {
          return (headers ??= new Headers({
            "user-agent": globalThis.navigator?.userAgent ?? "",
          }));
        },
        host: url.hostname,
        query: url.searchParams,
      },
    };
    return cachedTarget;
  };
}

function resolveClientRewrite(
  href: string,
  basePath: string,
  rewrites: readonly ClientRewrite[],
  scope: (href: string) => ClientRewriteTarget,
  continueAfterMatch = false,
): { kind: "document" } | { href: string; kind: "rewrite" } | null {
  if (rewrites.length === 0) return null;
  const initialTarget = scope(href);
  if (initialTarget === null) return null;
  const basePathState = { basePath, hadBasePath: initialTarget.hadBasePath };
  let currentHref = href;
  let matched = false;

  for (const rewrite of rewrites) {
    const target = scope(currentHref);
    if (target === null) return null;
    const result = matchClientRewrite(target.pathname, rewrite, target.context, basePathState);
    if (result === null) continue;
    if (result.kind === "server") return { kind: "document" };
    currentHref = mergeRewriteQuery(currentHref, result.destination);
    matched = true;
    if (!continueAfterMatch) break;
  }

  return matched ? { href: currentHref, kind: "rewrite" } : null;
}

export function resolveHybridClientRewriteHref(href: string, basePath: string): string | null {
  href = canonicalizeHrefPathname(href);
  if (typeof window === "undefined") return null;

  const rewrites = window.__VINEXT_CLIENT_REWRITES__;
  if (!rewrites) return null;

  const scope = createClientRewriteScope(basePath);
  let currentHref = href;
  let didRewrite = false;

  const beforeFilesRewrite = resolveClientRewrite(
    currentHref,
    basePath,
    rewrites.beforeFiles,
    scope,
    true,
  );
  if (beforeFilesRewrite?.kind === "document") return null;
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
      const afterFilesRewrite = resolveClientRewrite(currentHref, basePath, [rewrite], scope);
      if (afterFilesRewrite?.kind === "document") return didRewrite ? currentHref : null;
      if (afterFilesRewrite?.kind !== "rewrite") continue;
      currentHref = afterFilesRewrite.href;
      didRewrite = true;
      matches = matchDirectHybridClientRoutes(currentHref, basePath);
      if (matches.pagesApiRequest || matches.appMatch || matches.pagesMatch) break;
    }
  }

  if (!matches.pagesApiRequest && matches.appMatch === null && matches.pagesMatch === null) {
    for (const rewrite of rewrites.fallback) {
      const fallbackRewrite = resolveClientRewrite(currentHref, basePath, [rewrite], scope);
      if (fallbackRewrite?.kind === "document") return didRewrite ? currentHref : null;
      if (fallbackRewrite?.kind !== "rewrite") continue;
      currentHref = fallbackRewrite.href;
      didRewrite = true;
      matches = matchDirectHybridClientRoutes(currentHref, basePath);
      if (matches.pagesApiRequest || matches.appMatch || matches.pagesMatch) break;
    }
  }

  return didRewrite ? currentHref : null;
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
  const scope = createClientRewriteScope(basePath);

  if (rewrites) {
    const beforeFilesRewrite = resolveClientRewrite(
      href,
      basePath,
      rewrites.beforeFiles,
      scope,
      true,
    );
    if (beforeFilesRewrite?.kind === "document") return "document";
    if (beforeFilesRewrite?.kind === "rewrite") href = beforeFilesRewrite.href;
  }

  let matches = matchDirectHybridClientRoutes(href, basePath);

  if (
    rewrites &&
    !matches.pagesApiRequest &&
    (matches.appMatch === null || matches.appMatch.isDynamic) &&
    (matches.pagesMatch === null || matches.pagesMatch.isDynamic)
  ) {
    for (const rewrite of rewrites.afterFiles) {
      const afterFilesRewrite = resolveClientRewrite(href, basePath, [rewrite], scope);
      if (afterFilesRewrite?.kind === "document") return "document";
      if (afterFilesRewrite?.kind !== "rewrite") continue;
      href = afterFilesRewrite.href;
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
      const fallbackRewrite = resolveClientRewrite(href, basePath, [rewrite], scope);
      if (fallbackRewrite?.kind === "document") return "document";
      if (fallbackRewrite?.kind !== "rewrite") continue;
      href = fallbackRewrite.href;
      matches = matchDirectHybridClientRoutes(href, basePath);
      if (matches.pagesApiRequest || matches.appMatch || matches.pagesMatch) break;
    }
  }

  return resolveMatchedHybridClientRouteOwner(matches);
}

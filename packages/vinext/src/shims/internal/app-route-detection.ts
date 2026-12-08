/**
 * Shared helper for marking an App Router route as "detected" on the Pages
 * Router singleton when a `<Link>` or `Router.prefetch` targets it.
 *
 * Ported from Next.js 16.4 `prefetch()`
 * (`packages/next/src/shared/lib/router/router.ts`):
 *
 *     if (await this._bfl(asPath, resolvedAs, options.locale, true)) {
 *       const appRouterMarkerKey = getAppRouterMarkerKey(this, asPath, options.locale)
 *       if (appRouterMarkerKey !== null && this.components[appRouterMarkerKey] === undefined) {
 *         this.components[appRouterMarkerKey] = { __appRouter: true } as any
 *       }
 *     }
 *
 * Next.js uses a bloom filter (`_bfl`) of App Router routes that the Pages
 * Router cannot handle. When the prefetched `as` path matches the filter,
 * whether or not `href` is a Pages route, the Pages Router records it on
 * `this.components` with `{ __appRouter: true }`. The Next.js deploy tests
 *   test/e2e/app-dir/app/index.test.ts → "should successfully detect app
 *   route during prefetch"
 *   test/e2e/app-dir/pages-prefetch-as-app-route*
 * read this through `window.next.router.components[<key>]`.
 *
 * Vinext does not need a bloom filter — the App Router prefetch route
 * manifest (`__VINEXT_LINK_PREFETCH_ROUTES__`) already lives on the client
 * for Link's App Router auto-prefetch decisions. This helper reuses that
 * manifest and the shared trie matcher to decide whether a prefetch target
 * is an App Router route.
 *
 * Lives in `shims/internal/` so both the Pages Router (`router.ts`) and the
 * Link shim's Pages-mode branch (`link.tsx`) can call it without pulling in
 * the other shim at module init.
 *
 * The components map is stored behind a `Symbol.for` global so the Pages
 * Router (`router.ts`) and the Link shim (`link.tsx`) both write through the
 * same instance even when Vite loads the router shim through a different
 * resolved module ID than the link shim (mirrors the same module-split
 * mitigation used by `navigation.ts`'s GLOBAL_ACCESSORS_KEY).
 *
 * Issue: https://github.com/cloudflare/vinext/issues/1526
 */
import type { VinextLinkPrefetchRoute } from "../../client/vinext-next-data.js";
import {
  hasBasePath,
  removeTrailingSlash,
  restoreBasePath,
  stripBasePath,
} from "../../utils/base-path.js";
import { getLocalePathPrefix } from "../../utils/domain-locale.js";
import { getPagesRouterComponentsMap, hasRenderedPagesRoute } from "./pages-router-components.js";

declare global {
  // oxlint-disable-next-line typescript-eslint/consistent-type-definitions
  interface Window {
    __VINEXT_LINK_PREFETCH_ROUTES__?: VinextLinkPrefetchRoute[];
  }
}

export { getPagesRouterComponentsMap } from "./pages-router-components.js";

/**
 * Resolve a prefetch href to its same-origin pathname with the basePath
 * stripped once. Returns null for external or malformed URLs and outside the
 * browser.
 */
function resolveSameOriginPathname(href: string, basePath: string): string | null {
  if (typeof window === "undefined") return null;
  let url: URL;
  try {
    url = new URL(href, window.location.href);
  } catch {
    return null;
  }
  if (url.origin !== window.location.origin) return null;
  return stripBasePath(url.pathname, basePath);
}

/**
 * Port of Next.js's `addLocale` (`shared/lib/router/utils/add-locale.ts`),
 * called without a default locale as `getAppRouterMarkerKey` calls it.
 */
function addMarkerLocale(path: string, locale: string | undefined): string {
  if (!locale) return path;
  const lower = path.toLowerCase();
  const hasPrefix = (prefix: string) => lower === prefix || lower.startsWith(`${prefix}/`);
  if (hasPrefix("/api") || hasPrefix(`/${locale.toLowerCase()}`)) return path;
  return `/${locale}${path}`;
}

/**
 * Port of Next.js's `removeLocale` (`client/remove-locale.ts`): strips the
 * `locale` prefix from `path` when it has one.
 */
function removeMarkerLocale(path: string, locale: string | undefined): string {
  if (!locale) return path;
  const lower = path.toLowerCase();
  const prefix = `/${locale.toLowerCase()}`;
  if (lower === prefix) return "/";
  return lower.startsWith(`${prefix}/`) ? path.slice(prefix.length) : path;
}

/**
 * Key under which a prefetch stores the `{ __appRouter: true }` marker, and
 * under which a navigation looks it up again.
 *
 * Ported from Next.js `getAppRouterMarkerKey`
 * (`packages/next/src/shared/lib/router/router.ts`, v16.4, vercel/next.js#98182):
 * the marker is keyed by the `as` path the filter matched, not by the `href`
 * route, so a "route as modal" link (`href` on the current page, `as` an App
 * route) does not mark the Pages route behind `href`. With i18n the key
 * carries the effective locale: a locale prefix in the path wins, then the
 * requested locale, then the current one. `locale: false` falls back to the
 * default locale, as `prefetch()` does before computing the key.
 *
 * `pathname` is the basePath-free pathname: stripping the basePath again
 * would turn an App route that starts with it (`/docs` under basePath
 * `/docs`) into `/`.
 */
export function getAppRouterMarkerKey(
  pathname: string,
  locale: string | false | undefined,
): string {
  const { path, locale: effectiveLocale } = normalizeMarkerPath(pathname, locale);
  return removeTrailingSlash(addMarkerLocale(removeTrailingSlash(path), effectiveLocale));
}

/** Whether `components[key]` holds the `{ __appRouter: true }` marker. */
export function hasAppRouterMarker(key: string): boolean {
  const entry = getPagesRouterComponentsMap()[key];
  return entry !== undefined && "__appRouter" in entry && entry.__appRouter === true;
}

/**
 * Split a basePath-free pathname into its path without a locale prefix and
 * the effective locale (`undefined` without i18n), as Next.js reads them for
 * the marker key and the client router filter.
 */
function normalizeMarkerPath(
  pathname: string,
  locale: string | false | undefined,
): { locale: string | undefined; path: string } {
  const locales = typeof window === "undefined" ? undefined : window.__VINEXT_LOCALES__;
  if (!locales?.length) return { locale: undefined, path: pathname };
  const detectedLocale = getLocalePathPrefix(pathname, locales);
  return {
    locale:
      detectedLocale ??
      (locale === false
        ? window.__VINEXT_DEFAULT_LOCALE__
        : locale || window.__VINEXT_LOCALE__ || undefined),
    path: detectedLocale ? pathname.slice(detectedLocale.length + 1) || "/" : pathname,
  };
}

/** Whether a prefetch has stored any `{ __appRouter: true }` marker. */
export function hasAppRouterMarkers(): boolean {
  const components = getPagesRouterComponentsMap();
  for (const key in components) {
    if (hasAppRouterMarker(key)) return true;
  }
  return false;
}

/**
 * Port of `Router._bfl(as, resolvedAs, locale, true)` as `prefetch()` calls
 * it: each basePath-free path is checked as it is, and as
 * `addBasePath(addLocale(path, locale || this.locale))`, unless it is the
 * current `asPath` (which has no locale).
 */
async function matchesClientRouterFilter(
  pathnames: readonly (string | null)[],
  locale: string | false | undefined,
  basePath: string,
): Promise<boolean> {
  const { matchesClientRouterFilterPath } = await import("./client-router-filter.js");
  const current = normalizeMarkerPath(
    stripBasePath(window.location.pathname, basePath),
    undefined,
  ).path;
  const currentAsPath = removeTrailingSlash(current);
  const filterLocale = window.__VINEXT_LOCALES__?.length
    ? locale || window.__VINEXT_LOCALE__ || undefined
    : undefined;
  for (const pathname of pathnames) {
    if (pathname === null) continue;
    const asNoSlash = removeTrailingSlash(pathname);
    if (asNoSlash === currentAsPath) continue;
    const asNoSlashLocale = removeTrailingSlash(
      restoreBasePath(addMarkerLocale(asNoSlash, filterLocale), basePath),
    );
    if (
      matchesClientRouterFilterPath(asNoSlash) ||
      matchesClientRouterFilterPath(asNoSlashLocale)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Record `components[key] = { __appRouter: true }` on the shared Pages Router
 * map when the prefetched `as` URL is an App Router route, or matches Next.js's
 * client router filter (see `client-router-filter.ts`), directly or after a
 * config rewrite. `href` is the `as` URL with the basePath and, as Next.js's
 * Link passes it to `prefetch()`, without the locale the Link renders: that
 * goes in `locale`. No-op when the filter is empty (no App routes and no
 * filter redirects) or the URL is external.
 *
 * As in Next.js, an existing entry under the key is never replaced. Next.js
 * keeps the route info of every rendered Pages route under its route, so the
 * current page's route counts as one: a filter match on it (the page was
 * reached through a rewrite and prefetches its canonical URL) must not break
 * its hash-only and shallow navigations.
 */
export async function markAppRouteDetectedOnPrefetch(
  href: string,
  basePath: string,
  locale?: string | false,
): Promise<void> {
  if (typeof window === "undefined") return;
  // Next.js's `_bfl` is a no-op unless `__NEXT_CLIENT_ROUTER_FILTER_ENABLED`
  // (shared/lib/router/router.ts:1126), so `experimental.clientRouterFilter:
  // false` leaves every prefetch unmarked.
  if (window.__VINEXT_CLIENT_ROUTER_FILTER_DISABLED__ === true) return;
  // Route handlers are App routes too: Next.js builds the filter from every
  // App path, `route.ts` and interception routes included.
  if (
    !window.__VINEXT_LINK_PREFETCH_ROUTES__?.length &&
    !window.__VINEXT_APP_ROUTE_HANDLERS__?.length &&
    !window.__VINEXT_CLIENT_ROUTER_FILTER_INTERCEPTS__?.length &&
    !window.__VINEXT_CLIENT_ROUTER_FILTER_REDIRECTS__?.length
  ) {
    return;
  }
  let pathname = resolveSameOriginPathname(href, basePath);
  if (pathname === null) return;
  // Like Next.js's `isLocalURL`, a URL outside the basePath isn't local.
  if (basePath && !hasBasePath(new URL(href, window.location.href).pathname, basePath)) return;
  // Next.js's `prefetch()` turns `locale: false` into the locale `as` carries
  // (removed from `as`), or the default one, before `_bfl`. `<Link
  // locale={false}>` passes `false` straight here.
  const locales = window.__VINEXT_LOCALES__;
  if (locale === false && locales?.length) {
    const detectedLocale = getLocalePathPrefix(pathname, locales);
    if (detectedLocale) pathname = pathname.slice(detectedLocale.length + 1) || "/";
    locale = detectedLocale ?? window.__VINEXT_DEFAULT_LOCALE__;
  }

  const { resolveHybridClientRewrite, resolveHybridClientRouteOwner } =
    await import("./hybrid-client-route-owner.js");
  if (resolveHybridClientRouteOwner(href, basePath) !== "app") {
    // Like Next.js's `prefetch()`, rewrites see `as` with the current locale,
    // which is removed from the result again.
    const currentLocale = locales?.length ? window.__VINEXT_LOCALE__ : undefined;
    const rewriteUrl = new URL(href, window.location.href);
    rewriteUrl.pathname = restoreBasePath(addMarkerLocale(pathname, currentLocale), basePath);
    const rewrite = resolveHybridClientRewrite(rewriteUrl.pathname + rewriteUrl.search, basePath);
    // Next.js's `prefetch()` returns before `_bfl` when a rewrite sends `as`
    // to an external URL. The client can't tell those apart from rewrites
    // with server-only conditions, so it skips both.
    if (rewrite?.kind === "document") return;
    const rewrittenPathname =
      rewrite === null ? null : resolveSameOriginPathname(rewrite.href, basePath);
    const resolvedPathname =
      rewrittenPathname === null ? null : removeMarkerLocale(rewrittenPathname, currentLocale);
    if (!(await matchesClientRouterFilter([pathname, resolvedPathname], locale, basePath))) {
      return;
    }
  }

  // Next.js only writes the marker where `components[key]` is empty, and
  // `components` holds the route info of every Pages route it has rendered:
  // the current one, and each one navigated away from.
  const key = getAppRouterMarkerKey(pathname, locale);
  const components = getPagesRouterComponentsMap();
  const currentRoute = window.__NEXT_DATA__?.page;
  if (components[key] !== undefined) return;
  if (currentRoute !== undefined && removeTrailingSlash(currentRoute) === key) return;
  if (hasRenderedPagesRoute(key)) return;
  components[key] = { __appRouter: true };
}

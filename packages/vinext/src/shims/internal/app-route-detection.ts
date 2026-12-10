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
import { stripBasePath, removeTrailingSlash } from "../../utils/base-path.js";
import { getLocalePathPrefix } from "../../utils/domain-locale.js";
import { getPagesRouterComponentsMap } from "./pages-router-components.js";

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
  const locales = typeof window === "undefined" ? undefined : window.__VINEXT_LOCALES__;
  let path = pathname;
  let effectiveLocale: string | undefined;
  if (locales?.length) {
    const detectedLocale = getLocalePathPrefix(path, locales);
    if (detectedLocale) {
      path = path.slice(detectedLocale.length + 1) || "/";
    }
    effectiveLocale =
      detectedLocale ??
      (locale === false
        ? window.__VINEXT_DEFAULT_LOCALE__
        : locale || window.__VINEXT_LOCALE__ || undefined);
  }
  return removeTrailingSlash(addMarkerLocale(removeTrailingSlash(path), effectiveLocale));
}

/** Whether `components[key]` holds the `{ __appRouter: true }` marker. */
export function hasAppRouterMarker(key: string): boolean {
  const entry = getPagesRouterComponentsMap()[key];
  return entry !== undefined && "__appRouter" in entry && entry.__appRouter === true;
}

/**
 * Record `components[key] = { __appRouter: true }` on the shared Pages Router
 * map when the prefetched `as` URL matches an App Router route. `href` is the
 * browser URL, with the basePath. No-op when the manifest is absent, the URL
 * is external, or no App route matches.
 *
 * As in Next.js, an existing entry under the key is never replaced.
 */
export async function markAppRouteDetectedOnPrefetch(
  href: string,
  basePath: string,
  locale?: string | false,
): Promise<void> {
  if (typeof window === "undefined") return;
  if (!window.__VINEXT_LINK_PREFETCH_ROUTES__?.length) return;
  const { resolveHybridClientRouteOwner } = await import("./hybrid-client-route-owner.js");
  if (resolveHybridClientRouteOwner(href, basePath) !== "app") return;

  const pathname = resolveSameOriginPathname(href, basePath);
  if (pathname === null) return;

  const key = getAppRouterMarkerKey(pathname, locale);
  const components = getPagesRouterComponentsMap();
  if (components[key] === undefined) components[key] = { __appRouter: true };
}

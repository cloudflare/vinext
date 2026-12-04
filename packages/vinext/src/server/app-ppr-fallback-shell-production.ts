import type { CachedAppPageValue } from "vinext/shims/cache-handler";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import { resolveClientStaleTimeSeconds } from "../utils/cache-control-metadata.js";
import { buildAppPageCacheTags } from "./app-page-cache.js";
import {
  renderAppPageFallbackShell,
  type AppPageDispatchRoute,
  type DispatchAppPageOptions,
} from "./app-page-dispatch.js";
import {
  hasAppPprFallbackShellPrelude,
  markAppPprDynamicFallbackShellHtml,
  splitAppPprFallbackShellResumeDataCache,
  type AppPagePprFallbackCacheShell,
} from "./app-ppr-fallback-shell.js";
import { isrCacheControl, type ISRCacheEntry } from "./isr-cache.js";
import { normalizePregeneratedPathname } from "./pregenerated-concrete-paths.js";
import {
  readPrerenderCacheLifeHeader,
  readPrerenderCacheTagsHeader,
  resolveRenderedCacheControl,
} from "./prerender-cache-life-header.js";

/** Next.js's default `expireTime`. */
const DEFAULT_EXPIRE_SECONDS = 31_536_000;
const SPECIAL_ERROR_STATUSES = new Set([307, 308, 401, 403, 404]);

/**
 * Render a fallback shell a request needs, and store the entry the build would
 * have seeded for it. Returns the entry for the request to use, or null when
 * the shell can't be prerendered, as the build would skip it.
 */
export async function produceAppPprFallbackShell<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  fallbackShell: AppPagePprFallbackCacheShell,
  key: string,
  routeRevalidateSeconds: number | null,
): Promise<ISRCacheEntry | null> {
  const fallbackPathname = normalizePregeneratedPathname(fallbackShell.pathname);
  const response = await renderAppPageFallbackShell(options, fallbackShell);
  const cacheControlHeader = response.headers.get("cache-control") ?? "";
  // The page's own redirect(), notFound(), forbidden() or unauthorized() that
  // escapes the shell is stored with its status and location, as the build
  // writes it, so requests render blocking instead of producing it again. A
  // fallback shell renders without middleware, so only the page sets these.
  const isSpecialError = SPECIAL_ERROR_STATUSES.has(response.status);
  if ((!response.ok && !isSpecialError) || cacheControlHeader.includes("no-store")) {
    await response.body?.cancel();
    options.isrDebug?.("SKIP (dynamic fallback shell render)", fallbackPathname);
    return null;
  }

  const shell = splitAppPprFallbackShellResumeDataCache(await response.text());
  const linkHeader = response.headers.get("link");
  const location = isSpecialError ? response.headers.get("location") : null;
  const value: CachedAppPageValue = {
    kind: "APP_PAGE",
    html: markAppPprDynamicFallbackShellHtml(shell.html),
    rscData: undefined,
    headers:
      linkHeader || location
        ? { ...(linkHeader ? { link: linkHeader } : {}), ...(location ? { location } : {}) }
        : undefined,
    // An empty shell renders blocking, so it keeps no resume data cache.
    postponed:
      shell.resumeDataCache && hasAppPprFallbackShellPrelude(shell.html)
        ? shell.resumeDataCache
        : undefined,
    status: isSpecialError ? response.status : undefined,
  };

  // The lifetime and tags build/prerender.ts records for a shell.
  const requestCacheLife = readPrerenderCacheLifeHeader(response.headers);
  const renderedCacheControl = resolveRenderedCacheControl(
    requestCacheLife ?? {},
    cacheControlHeader,
    options.expireSeconds ?? DEFAULT_EXPIRE_SECONDS,
  );
  const routeRevalidate =
    routeRevalidateSeconds === null || routeRevalidateSeconds === Infinity
      ? false
      : routeRevalidateSeconds;
  const revalidate =
    typeof routeRevalidate === "number"
      ? Math.min(routeRevalidate, renderedCacheControl.revalidate ?? routeRevalidate)
      : (renderedCacheControl.revalidate ?? false);
  const cacheControl = isrCacheControl(revalidate, {
    // An indefinite lifetime keeps an explicit cacheLife expire, as a page's
    // own entry does.
    expireSeconds:
      requestCacheLife?.expire ??
      (typeof revalidate === "number" ? renderedCacheControl.expire : undefined),
    staleSeconds: resolveClientStaleTimeSeconds(requestCacheLife),
  });
  const tags = buildAppPageCacheTags(
    fallbackPathname,
    readPrerenderCacheTagsHeader(response.headers),
  );

  if (options.isrSetFallbackShell) {
    const write = options.isrSetFallbackShell(key, value, { cacheControl, tags }).catch((error) => {
      console.error("[vinext] ISR fallback shell cache write error:", error);
    });
    getRequestExecutionContext()?.waitUntil(write);
    // Requests sharing this production find the shell stored once it settles.
    await write;
  }
  options.isrDebug?.("STORE (fallback shell)", fallbackPathname);

  return {
    value: { lastModified: Date.now(), value, cacheControl },
    isStale: false,
  };
}

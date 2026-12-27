/**
 * Prerendered Pages Router output as cache entries.
 *
 * `next start` serves a prerendered page from `.next/server/pages/<route>.html`
 * from the first request: its FileSystemCache reads the file on a memory cache
 * miss and dates the entry with the file's mtime, so `revalidate` counts from
 * the build (server/lib/incremental-cache/file-system-cache.ts). The Node
 * production server does the same with `dist/server/prerendered-routes`, and
 * the Cloudflare Static Assets adapter packages the same entries at build time.
 */

import fs from "node:fs";
import path from "pathslash";
import {
  setPrerenderedPagesReader,
  type CacheControlMetadata,
  type CachedPagesValue,
  type CachedRedirectValue,
  type PrerenderedCacheEntry,
} from "vinext/shims/cache-handler";
import { getOutputPath } from "../utils/prerender-output-paths.js";
import { isUnknownRecord } from "../utils/record.js";
import { pagesI18nCacheVariant, pagesIsrCacheKey } from "./isr-cache.js";
import { readPrerenderManifest, type PrerenderManifestRoute } from "./prerender-manifest.js";

/**
 * The Pages ISR key a prerendered URL is served under, as the request handler
 * builds it: for a request on `domain` (an `i18n.domains` host) when given.
 */
export function prerenderedPagesCacheKey(
  pathname: string,
  locale: string | undefined,
  buildId: string,
  domain?: string,
): string {
  // Strip the explicit prerender locale, just as the request handler does.
  let pagesPathname = new URL(`https://vinext.invalid${pathname}`).pathname;
  if (locale) {
    const prefix = `/${locale}`;
    if (pagesPathname === prefix) pagesPathname = "/";
    else if (pagesPathname.startsWith(`${prefix}/`))
      pagesPathname = pagesPathname.slice(prefix.length);
  }
  return pagesIsrCacheKey(
    pagesPathname,
    buildId,
    locale ? pagesI18nCacheVariant(locale, domain) : undefined,
  );
}

// How the Pages renderer writes the data script (pages-page-response.ts), with
// a nonce attribute after it when the render had one.
const NEXT_DATA_SCRIPT_OPEN = '<script id="__NEXT_DATA__" type="application/json"';

/**
 * The `__NEXT_DATA__` JSON of a page vinext prerendered. Only the form vinext
 * writes is read, with `indexOf`, so the scan stays linear on any input.
 */
function readPrerenderedNextDataJson(html: string): string | null {
  const open = html.indexOf(NEXT_DATA_SCRIPT_OPEN);
  if (open === -1) return null;
  const tagEnd = html.indexOf(">", open + NEXT_DATA_SCRIPT_OPEN.length);
  if (tagEnd === -1) return null;
  const close = html.indexOf("</script>", tagEnd);
  return close === -1 ? null : html.slice(tagEnd + 1, close);
}

/** The cache policy a prerendered route was rendered with, when it reported one. */
export function prerenderedCacheControl(
  route: PrerenderManifestRoute,
): CacheControlMetadata | undefined {
  if (route.revalidate === undefined) return undefined;
  return {
    revalidate: route.revalidate,
    ...(route.expire === undefined ? {} : { expire: route.expire }),
    ...(route.stale === undefined ? {} : { stale: route.stale }),
  };
}

export type PrerenderedPagesValue = {
  /** The locale the page was rendered for, which its cache key is built from. */
  locale: string | undefined;
  /** `null` is a getStaticProps `notFound` snapshot. */
  value: CachedPagesValue | CachedRedirectValue | null;
  /** An automatically static page (no data function), not getStaticProps output. */
  autoExport: boolean;
};

/**
 * The cache value a rendered Pages manifest route stores, read from its
 * prerendered HTML. Returns `undefined` when the page must keep rendering at
 * request time.
 */
export function readPrerenderedPagesValue(
  route: PrerenderManifestRoute,
  html: string,
): PrerenderedPagesValue | undefined {
  if (route.notFound) return { locale: route.locale, value: null, autoExport: false };
  if (route.redirectProps) {
    return {
      locale: route.locale,
      value: { kind: "REDIRECT", props: route.redirectProps },
      autoExport: false,
    };
  }
  const json = readPrerenderedNextDataJson(html);
  // Only GSP terminal results receive manifest metadata above. Redirects
  // produced before page rendering must keep running at request time.
  if (json === null) return undefined;
  const nextData: unknown = JSON.parse(json);
  if (!isUnknownRecord(nextData)) return undefined;
  // Do not freeze getInitialProps/SSR pages that a source-only prerender
  // classification may have admitted (for example, custom _app props).
  if (nextData.gsp !== true && nextData.autoExport !== true) return undefined;
  if (!nextData.props || typeof nextData.props !== "object") {
    throw new Error(`[vinext] Missing prerendered Pages props for ${route.path ?? route.route}`);
  }
  return {
    locale: typeof nextData.locale === "string" ? nextData.locale : route.locale,
    value: {
      kind: "PAGES",
      html,
      pageData: nextData.props,
      headers: route.headers,
      status:
        route.route === "/404" ? 404 : route.route === "/500" ? 500 : (route.responseStatus ?? 200),
    },
    autoExport: nextData.autoExport === true,
  };
}

async function readPrerenderedPagesEntry(
  file: string,
  route: PrerenderManifestRoute,
): Promise<PrerenderedCacheEntry | null> {
  try {
    const [html, stat] = await Promise.all([
      fs.promises.readFile(file, "utf-8"),
      fs.promises.stat(file),
    ]);
    const prerendered = readPrerenderedPagesValue(route, html);
    // A page rendered for another locale than its manifest entry names
    // belongs under another key.
    if (!prerendered || prerendered.locale !== route.locale) return null;
    return {
      value: prerendered.value,
      cacheControl: prerenderedCacheControl(route),
      lastModified: stat.mtimeMs,
      autoExport: prerendered.autoExport,
    };
  } catch (error) {
    console.warn(`[vinext] Failed to read prerendered page ${file}:`, error);
    return null;
  }
}

/**
 * Let the memory cache read prerendered Pages routes from `prerendered-routes`
 * on a miss. Only the manifest is read here; each page is read on its first
 * lookup, so a large build costs nothing at startup and an evicted entry is
 * simply read again, until a regeneration or revalidation writes a newer one.
 *
 * A localized page is also read under the key of each `i18n.domains` host the
 * build's config listed (the manifest's `i18nDomains`): like `next start`,
 * which reads `<locale>/<path>.html` whatever the domain.
 *
 * `null` removes the reader, for a server that must render every page.
 *
 * @returns The number of cache keys a prerendered Pages entry can be read under.
 */
export function installPrerenderedPagesReader(serverDir: string | null): number {
  // Every key of an entry shares one object, so superseding one key retires
  // them all: Next.js rewrites the one page file every domain reads.
  const files = new Map<string, { file: string; route: PrerenderManifestRoute; keys: string[] }>();
  const manifest = serverDir
    ? readPrerenderManifest(path.join(serverDir, "vinext-prerender.json"))
    : null;
  if (serverDir && manifest?.buildId && Array.isArray(manifest.routes)) {
    const prerenderDir = path.join(serverDir, "prerendered-routes");
    for (const route of manifest.routes) {
      if (route.status !== "rendered" || route.router !== "pages") continue;
      if (typeof route.revalidate === "number" && route.revalidate <= 0) continue;
      const pathname = route.path ?? route.route;
      const keys = [prerenderedPagesCacheKey(pathname, route.locale, manifest.buildId)];
      if (route.locale) {
        for (const domain of manifest.i18nDomains ?? []) {
          keys.push(prerenderedPagesCacheKey(pathname, route.locale, manifest.buildId, domain));
        }
      }
      const entry = {
        file: path.join(prerenderDir, getOutputPath(pathname, manifest.trailingSlash ?? false)),
        route,
        keys,
      };
      for (const key of keys) files.set(key, entry);
    }
  }

  setPrerenderedPagesReader(
    files.size === 0
      ? undefined
      : {
          read(key) {
            const entry = files.get(key);
            if (!entry) return null;
            return readPrerenderedPagesEntry(entry.file, entry.route);
          },
          has: (key) => files.has(key),
          supersede(key) {
            const keys = files.get(key)?.keys ?? [];
            for (const alias of keys) files.delete(alias);
            return keys;
          },
        },
  );
  return files.size;
}

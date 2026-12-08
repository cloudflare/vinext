/**
 * The Pages Router ISR entries a build's prerender output stands for, with the
 * key and value the Pages request handler reads, so a cache populated from
 * them answers the first request the way a rendered entry would. Shared by the
 * Node production server's seeding (seed-cache.ts) and the Cloudflare adapters
 * that package prerender output (`@vinext/cloudflare`'s static assets and KV
 * data caches).
 */

import fs from "node:fs";
import path from "pathslash";
import { extractVinextNextDataJson } from "../client/vinext-next-data.js";
import { pagesIsrCacheKey } from "./isr-cache.js";
import type { PrerenderManifest, PrerenderManifestRoute } from "./prerender-manifest.js";
import { getOutputPath } from "../utils/prerender-output-paths.js";

/**
 * One prerendered Pages route, as the Pages handler stores it after a render:
 * a getStaticProps (or auto-exported) page with its document and props, a
 * getStaticProps redirect with its props, or a getStaticProps `notFound`.
 */
export type PrerenderedPagesEntry = {
  /** The Pages ISR key for the route's pathname and locale. */
  key: string;
  route: PrerenderManifestRoute;
  /** The prerendered document, which proves the snapshot exists. */
  sourcePath: string;
} & (
  | { kind: "pages"; html: string; pageData: object; status: number }
  | { kind: "redirect"; props: object }
  | { kind: "not-found" }
);

function readTextFile(filePath: string): string | null {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null;
}

/** The Pages ISR key of a prerendered pathname, without its explicit locale. */
function pagesCacheKey(pathname: string, locale: string | undefined, buildId: string): string {
  // Strip the explicit prerender locale, just as the request handler does.
  let pagesPathname = new URL(`https://vinext.invalid${pathname}`).pathname;
  if (locale) {
    const prefix = `/${locale}`;
    if (pagesPathname === prefix) pagesPathname = "/";
    else if (pagesPathname.startsWith(`${prefix}/`))
      pagesPathname = pagesPathname.slice(prefix.length);
  }
  return pagesIsrCacheKey(pagesPathname, buildId, locale ? `locale:${locale}` : undefined);
}

/**
 * The Pages Router entries of a prerender manifest. A route that rendered with
 * `revalidate: 0` is left out, as the handler never stores one. So is a page
 * whose document has no `__NEXT_DATA__`, or that getServerSideProps or
 * getInitialProps render: a source-only classification may have admitted it,
 * but its props belong to each request.
 */
export function collectPrerenderedPagesEntries(
  manifest: PrerenderManifest,
  prerenderDir: string,
  /**
   * Reads a prerendered document, null when it is missing. Seeding from a
   * Nitro Worker preset reads the documents from memory (seed-cache.ts).
   */
  readText: (filePath: string) => string | null = readTextFile,
): PrerenderedPagesEntry[] {
  const buildId = manifest.buildId;
  if (!buildId || !Array.isArray(manifest.routes)) return [];
  const entries: PrerenderedPagesEntry[] = [];
  for (const route of manifest.routes) {
    if (route.status !== "rendered" || route.router !== "pages") continue;
    if (typeof route.revalidate === "number" && route.revalidate <= 0) continue;

    const pathname = route.path ?? route.route;
    const sourcePath = path.join(
      prerenderDir,
      getOutputPath(pathname, manifest.trailingSlash ?? false),
    );
    const html = readText(sourcePath);
    if (html === null) continue;
    const routeKey = pagesCacheKey(pathname, route.locale, buildId);
    if (route.notFound) {
      entries.push({ kind: "not-found", key: routeKey, route, sourcePath });
      continue;
    }
    if (route.redirectProps) {
      entries.push({
        kind: "redirect",
        key: routeKey,
        props: route.redirectProps,
        route,
        sourcePath,
      });
      continue;
    }
    const json = extractVinextNextDataJson(html);
    // Only getStaticProps terminal results receive manifest metadata above.
    // Redirects produced before page rendering must keep running at request
    // time.
    if (json === null) continue;
    const nextData = JSON.parse(json) as {
      props?: object;
      gsp?: boolean;
      autoExport?: boolean;
      locale?: string;
    };
    if (nextData.gsp !== true && nextData.autoExport !== true) continue;
    if (!nextData.props || typeof nextData.props !== "object") {
      throw new Error(`[vinext] Missing prerendered Pages props for ${pathname}`);
    }
    entries.push({
      kind: "pages",
      key: pagesCacheKey(pathname, nextData.locale ?? route.locale, buildId),
      html,
      pageData: nextData.props,
      route,
      sourcePath,
      status:
        route.route === "/404" ? 404 : route.route === "/500" ? 500 : (route.responseStatus ?? 200),
    });
  }
  return entries;
}

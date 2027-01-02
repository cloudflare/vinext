import { createStaticGenerationHeadersContext } from "./app-static-generation.js";
import {
  isValidMetadataImageId,
  manifestToJson,
  matchMetadataRoutePattern,
  robotsToText,
  sitemapToXml,
  type ManifestConfig,
  metadataRouteLinkSearch,
  type MetadataFileRoute,
  type RobotsConfig,
  type SitemapEntry,
} from "./metadata-routes.js";
import { notFoundResponse } from "./http-error-responses.js";
import { isEdgeRuntime } from "./app-segment-config.js";
import {
  closeAfterResponse,
  createRequestContext,
  markFullyBufferedBody,
  runWithRequestContext,
} from "vinext/shims/unified-request-context";
import { runInWorkStoreScope } from "vinext/shims/internal/work-store-scope";
import { runStaticParamsGeneration } from "./static-params-generation.js";
import {
  coalesceOnDemandResponse,
  isrCacheControl,
  type ISRCacheEntry,
  type IsrWritePolicy,
} from "./isr-cache.js";
import {
  buildAppRouteCacheValue,
  buildRouteHandlerCachedResponse,
  stripRouteHandlerFramingHeaders,
} from "./app-route-handler-response.js";
import {
  _consumeRequestScopedCacheLife,
  _isOnDemandRevalidate,
  type CacheLifeConfig,
} from "vinext/shims/cache-request-state";
import {
  applyPrerenderCacheLifeHeader,
  applyPrerenderCacheTagsHeader,
} from "./prerender-cache-life-header.js";
import {
  discardCollectedFetchTags,
  discardFetchDedupeEntries,
  ensureFetchPatch,
  getCurrentFetchRevalidate,
  getCollectedFetchTags,
  setCurrentFetchRevalidate,
  setCurrentFetchSoftTags,
} from "vinext/shims/fetch-cache";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import {
  beginRouteCacheability,
  markRouteCacheabilityExplicitResponsePolicy,
  markRouteCacheabilityResponseBodyComplete,
  recordRouteCacheability,
} from "vinext/shims/cacheability-classification";
import {
  applyCdnResponseBuildIdentityHeaders,
  applyCdnResponseHeaders,
  hasCdnResponsePolicy,
  NEVER_CACHE_CONTROL,
} from "./cache-control.js";
import type { CachedRouteValue } from "vinext/shims/cache-handler";
import { buildPageCacheTags } from "./implicit-tags.js";
import { interceptionMarkerPatternParam, patternToNextRoute } from "../routing/route-pattern.js";
import { logPrerenderPageError, PrerenderPageDataError } from "./prerender-error-log.js";
import { isStaticGenerationAccessError } from "vinext/shims/internal/headers-state";
import { resolveClientStaleTimeSeconds } from "../utils/cache-control-metadata.js";
import { VINEXT_METADATA_ROUTE_CACHE_HEADER } from "./headers.js";
import {
  captureRenderAttemptState,
  isRenderDynamicLatched,
  getActiveDraftModeState,
  hasDraftModeCookieHeader,
  getHeadersContext,
  replaceHeadersContext,
  setRequestRoutePattern,
} from "vinext/shims/headers";
import { completeAppRouteHandlerResponse } from "./app-route-handler-execution.js";
import { buildAppRouteMissIsrCacheControl } from "./isr-decision.js";
import { canonicalizeAppPageParams } from "./app-page-segment-state.js";
import { staticParamsToJson } from "./prerender-static-params-json.js";
import { decodeMatchedParams, normalizePathnameForRouteMatch } from "../routing/utils.js";

type AppPageParams = Record<string, string | string[]>;
type MetadataRouteFunction = (props?: Record<string, unknown>) => unknown;
type MetadataRouteMakeThenableParams = (params: AppPageParams) => unknown;
type MetadataRouteCacheGetter = (key: string) => Promise<ISRCacheEntry | null>;
type MetadataRouteCacheSetter = (
  key: string,
  data: CachedRouteValue,
  policy: IsrWritePolicy,
) => Promise<void>;
type MetadataRouteBackgroundRegenerator = (
  key: string,
  renderFn: () => Promise<void>,
  errorContext?: {
    routerKind: "App Router";
    routePath: string;
    routeType: "route";
  },
) => void;

export type MetadataRuntimeRoute = MetadataFileRoute & {
  fileDataBase64?: string;
};

type MetadataRouteRequestOptions = {
  /**
   * Whether the app enables Cache Components, under which Next.js prerenders
   * a metadata route, as any App Route, after a prospective pass whose errors
   * it ignores.
   */
  cacheComponents?: boolean;
  metadataRoutes: readonly MetadataRuntimeRoute[];
  cleanPathname: string;
  isrGet?: MetadataRouteCacheGetter;
  isrRouteKey?: (pathname: string) => string;
  isrSet?: MetadataRouteCacheSetter;
  makeThenableParams: MetadataRouteMakeThenableParams;
  /**
   * The pathname params are read from. A direct request passes its raw path
   * here and its decoded path as `cleanPathname`; a rewrite passes its
   * destination, still percent-encoded, as both.
   */
  routePathname?: string;
  scheduleBackgroundRegeneration?: MetadataRouteBackgroundRegenerator;
};

type MatchedMetadataRoute = {
  params: AppPageParams | null;
  imageId: string | null;
};

type MetadataRouteFunctions = {
  defaultExport: MetadataRouteFunction | null;
  dynamicParams: boolean | undefined;
  generateImageMetadata: MetadataRouteFunction | null;
  generateStaticParams: MetadataRouteFunction | null;
  generateSitemaps: MetadataRouteFunction | null;
  hasGeneratedImageMetadata: boolean;
};

/**
 * A code-generated metadata route for build prerendering: a concrete path, or,
 * under a dynamic segment, the raw `generateStaticParams` results to fill into
 * `routePattern`.
 */
export type PrerenderableMetadataRoute = { routePattern: string; routeSegments: string[] } & (
  | { path: string }
  | GeneratedMetadataStaticParams
);

/**
 * A route's own `generateStaticParams` results. validateOnly: the build checks
 * the params as Next.js does, but stores none of their paths (a route with
 * dynamic config).
 */
type GeneratedMetadataStaticParams = { staticParams: unknown; validateOnly?: true };

/** The paths a Next.js build prerenders for one code-generated metadata route. */
type GeneratedMetadataRoutePaths = { paths: string[] } | GeneratedMetadataStaticParams;

/**
 * A metadata route for CDN warming: its concrete paths, the raw
 * `generateStaticParams` results to fill into `routePattern`, or, when dynamic
 * paths aren't enumerated, the shape of the paths it serves (`params` fills
 * `routePattern`, `image` adds an image id, `sitemap` replaces `.xml` with
 * `/<id>.xml`). `search` is the query a page links it with.
 */
export type WarmableMetadataRoute = {
  routePattern: string;
  search?: string;
} & GeneratedMetadataRoutePaths;

type RenderedMetadataRoute = {
  browserCacheControl?: string;
  cacheLife: CacheLifeConfig | null;
  cacheable: boolean;
  collectedTags: string[];
  response: Response;
};

function isOuterMetadataCacheEnabled(): boolean {
  return process.env.NODE_ENV !== "development";
}

const routeFunctionCache = new WeakMap<MetadataRuntimeRoute, MetadataRouteFunctions>();
const userMetadataResponses = new WeakSet<Response>();
const CACHE_HEADERS = {
  noCache: "no-cache, no-store",
  revalidate: "public, max-age=0, must-revalidate",
} as const;

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function readFunction(
  module: Record<string, unknown> | undefined,
  key: string,
): MetadataRouteFunction | null {
  if (!module) {
    return null;
  }
  const value = Reflect.get(module, key);
  if (typeof value !== "function") {
    return null;
  }
  // Forward the arguments as given: Next.js calls generateSitemaps() with none.
  return (...args) => Reflect.apply(value, module, args);
}

function isSitemapEntries(value: unknown): value is SitemapEntry[] {
  return Array.isArray(value);
}

function isRobotsConfig(value: unknown): value is RobotsConfig {
  return isObject(value) && !Array.isArray(value);
}

function isManifestConfig(value: unknown): value is ManifestConfig {
  return isObject(value) && !Array.isArray(value);
}

function isImageMetadataRoute(route: MetadataRuntimeRoute): boolean {
  return (
    route.type === "icon" ||
    route.type === "apple-icon" ||
    route.type === "opengraph-image" ||
    route.type === "twitter-image"
  );
}

function metadataRouteCacheHeader(route: MetadataRuntimeRoute): string {
  if (route.isDynamic && isImageMetadataRoute(route) && process.env.NODE_ENV === "development") {
    return CACHE_HEADERS.noCache;
  }
  return CACHE_HEADERS.revalidate;
}

// Next.js compiles metadata files into GET Route Handlers, so they share the
// Route Handler cacheability identity.
function beginMetadataRouteCacheability(route: MetadataRuntimeRoute): void {
  const dynamic = route.module?.dynamic;
  if (dynamic === "force-static" || dynamic === "error") {
    const current = getHeadersContext();
    const staticContext = createStaticGenerationHeadersContext({
      dynamicConfig: dynamic,
      routeKind: "route",
      routePattern: route.servedUrl,
      draftModeEnabled: getActiveDraftModeState() ?? undefined,
      draftModeSecret: current?.draftModeSecret,
    });
    replaceHeadersContext(staticContext);
  }
  beginRouteCacheability("app-route", metadataRouteCacheabilityPattern(route));
  // The route cache-scope errors name, as Next.js names the route's work store.
  const functions = getMetadataRouteFunctions(route);
  const generatesIds =
    route.type === "sitemap"
      ? functions.generateSitemaps !== null
      : functions.generateImageMetadata !== null;
  setRequestRoutePattern(metadataRouteGeneratorPattern(route, generatesIds));
}

function metadataRouteCacheabilityPattern(route: MetadataRuntimeRoute): string {
  return route.patternParts ? `/${route.patternParts.join("/")}` : route.servedUrl;
}

function getMetadataRouteFunctions(route: MetadataRuntimeRoute): MetadataRouteFunctions {
  const cached = routeFunctionCache.get(route);
  if (cached) {
    return cached;
  }

  const generateImageMetadata =
    route.isDynamic && isImageMetadataRoute(route)
      ? readFunction(route.module, "generateImageMetadata")
      : null;
  const functions = {
    defaultExport: route.isDynamic ? readFunction(route.module, "default") : null,
    dynamicParams:
      route.isDynamic && typeof route.module?.dynamicParams === "boolean"
        ? route.module.dynamicParams
        : undefined,
    generateImageMetadata,
    generateStaticParams: route.isDynamic
      ? readFunction(route.module, "generateStaticParams")
      : null,
    generateSitemaps:
      route.type === "sitemap" && route.isDynamic
        ? readFunction(route.module, "generateSitemaps")
        : null,
    hasGeneratedImageMetadata:
      route.isDynamic && isImageMetadataRoute(route) && Boolean(generateImageMetadata),
  };
  routeFunctionCache.set(route, functions);
  return functions;
}

/**
 * Next.js compiles a metadata route into a Route Handler, and under a dynamic
 * segment its build stores it only when the route's own module generates its
 * params or is `force-static`/`error` (collectAppRouteSegments reads no parent
 * layout). Its metadata loader adds generateStaticParams for
 * generateImageMetadata. Probed on next@16.2.7: a parent layout's
 * generateStaticParams, `revalidate` or `dynamicParams` leave the route
 * dynamic. Generated sitemaps are only served below a static prefix.
 */
function isMetadataRouteStaticGenEnabled(route: MetadataRuntimeRoute): boolean {
  if (!route.isDynamic || !route.patternParts) return true;
  const functions = getMetadataRouteFunctions(route);
  return (
    route.module?.dynamic === "force-static" ||
    route.module?.dynamic === "error" ||
    functions.generateStaticParams !== null ||
    functions.generateImageMetadata !== null
  );
}

/**
 * Next.js never prerenders an app route on the edge runtime: its build sets
 * `isStatic = false; isSSG = false` for it ("Using edge runtime on a page
 * currently disables static generation for that page", build/index.ts in
 * next@16.2.7), so it stores no body for an edge metadata route.
 */
function isEdgeMetadataRoute(route: MetadataRuntimeRoute): boolean {
  const runtime = route.module?.runtime;
  return isEdgeRuntime(typeof runtime === "string" ? runtime : undefined);
}

/**
 * Whether discovery skips an edge metadata route. Next.js fails the build for
 * an edge route whose module has a generateStaticParams, its own (re-exported
 * by the metadata loader, at a static prefix too) or the one the loader adds
 * for generateSitemaps / generateImageMetadata, before running it:
 * collectAppRouteSegments' attach (build/segment-config/app/app-segments.ts).
 * This reads config only. Without a generator, the build succeeds but
 * prerenders nothing.
 */
function skipsEdgeMetadataRoute(
  route: MetadataRuntimeRoute,
  functions: MetadataRouteFunctions,
): boolean {
  if (!isEdgeMetadataRoute(route)) return false;
  if (
    (route.type === "sitemap" && functions.generateSitemaps) ||
    functions.generateImageMetadata ||
    functions.generateStaticParams
  ) {
    throw new Error("Edge runtime is not supported with `generateStaticParams`.");
  }
  return true;
}

/**
 * List the code-generated metadata routes a Next.js build prerenders, for
 * build prerendering. Next.js statically optimizes them by default, with no
 * `"use cache"`: the rule is getGeneratedMetadataRoutePaths', and a render
 * that turns out dynamic is skipped by the prerender's cacheability check.
 * Ported from Next.js: test/e2e/app-dir/metadata-dynamic-routes/index.test.ts
 * ("should contain generated routes in prerender manifest").
 */
export async function getPrerenderableMetadataRoutePaths(
  metadataRoutes: readonly MetadataRuntimeRoute[],
): Promise<PrerenderableMetadataRoute[]> {
  const routes: PrerenderableMetadataRoute[] = [];

  for (const route of metadataRoutes) {
    if (!route.isDynamic) continue;
    let generated: GeneratedMetadataRoutePaths | null;
    try {
      generated = await getGeneratedMetadataRoutePaths(route, { enumerateDynamicPaths: true });
    } catch (error) {
      // Name the page whose data failed, as `next build` reports it
      // (build/utils.ts isPageStatic).
      const functions = getMetadataRouteFunctions(route);
      const generatesIds = Boolean(
        (route.type === "sitemap" && functions.generateSitemaps) || functions.generateImageMetadata,
      );
      throw new PrerenderPageDataError(
        patternToNextRoute(metadataRouteGeneratorPattern(route, generatesIds)),
        error,
      );
    }
    if (!generated) continue;
    const base = {
      routePattern: metadataRouteCacheabilityPattern(route),
      routeSegments: route.routeSegments ?? [],
    };
    if ("staticParams" in generated) {
      routes.push({ ...base, ...generated });
      continue;
    }
    for (const path of generated.paths) routes.push({ ...base, path });
  }

  return routes;
}

/**
 * Runs one of a metadata route's generators for discovery the way Next.js'
 * build does, through the generateStaticParams its metadata loader gives the
 * route: request APIs throw, and the discovery request's state stays its own.
 */
function runMetadataRouteGenerator<T>(
  route: MetadataRuntimeRoute,
  fn: () => Promise<T>,
  generatesIds = false,
): Promise<T> {
  return runStaticParamsGeneration(
    route.module ?? {},
    metadataRouteCacheabilityPattern(route),
    route.routeSegments ?? [],
    fn,
    metadataRouteGeneratorPattern(route, generatesIds),
  );
}

/**
 * The route a metadata route's generators and requests run as, which Next.js
 * names its work store, and so its errors. Next.js serves a route whose
 * generateSitemaps or generateImageMetadata makes ids as a route handler below
 * the metadata route's page, which its errors name: /sitemap.xml as
 * /sitemap/[__metadata_id__]
 * (lib/metadata/get-metadata-route.ts normalizeMetadataPageToRoute).
 */
function metadataRouteGeneratorPattern(route: MetadataRuntimeRoute, generatesIds: boolean): string {
  const pattern = metadataRouteCacheabilityPattern(route);
  return generatesIds
    ? `${route.type === "sitemap" ? pattern.replace(/\.xml$/, "") : pattern}/[__metadata_id__]`
    : pattern;
}

/**
 * The items a generator returned. Next.js' generated generateStaticParams
 * iterates them with `for...of`, so a result that isn't iterable fails the
 * build.
 */
function generatorItems(result: unknown, generator: string): Iterable<unknown> {
  if (result == null || typeof Reflect.get(Object(result), Symbol.iterator) !== "function") {
    throw new TypeError(`${generator}() must return an array`);
  }
  return result as Iterable<unknown>;
}

/**
 * The ids a generator returned, checked as Next.js' generated
 * generateStaticParams checks them. Below a dynamic segment, that is all
 * Next.js does with them: buildAppStaticPaths builds no path, as the segment's
 * param is missing.
 */
function generatedIds(
  result: unknown,
  generator: "generateSitemaps" | "generateImageMetadata",
): string[] {
  const ids: string[] = [];
  for (const item of generatorItems(result, generator)) {
    if (!isObject(item) || Reflect.get(item, "id") == null) {
      throw new Error(`id property is required for every item returned from ${generator}`);
    }
    ids.push(String(Reflect.get(item, "id")));
  }
  return ids;
}

/**
 * The ids below a static prefix. buildAppStaticPaths encodes each one's path
 * (encodeURIComponent), whichever are served and whatever the route's config,
 * so an id no URL can encode fails the build.
 */
function prefixedGeneratedIds(
  result: unknown,
  generator: "generateSitemaps" | "generateImageMetadata",
): string[] {
  const ids = generatedIds(result, generator);
  for (const id of ids) encodeURIComponent(id);
  return ids;
}

function generatedSitemapPaths(route: MetadataRuntimeRoute, entries: unknown): string[] {
  const sitemapPrefix = route.servedUrl.slice(0, -4);
  return prefixedGeneratedIds(entries, "generateSitemaps")
    .filter((id) => id && !id.includes("/"))
    .map((id) => `${sitemapPrefix}/${encodeURIComponent(id)}.xml`);
}

function generatedImagePaths(route: MetadataRuntimeRoute, imageMetadata: unknown): string[] {
  // The request handler serves only valid ids (findGeneratedImageId).
  return prefixedGeneratedIds(imageMetadata, "generateImageMetadata")
    .filter(isValidMetadataImageId)
    .map((id) => `${route.servedUrl}/${id}`);
}

/**
 * The paths a Next.js build prerenders for one code-generated metadata route,
 * or null for none. Next.js compiles each into a GET Route Handler that is
 * static unless it uses a request-time API or dynamic config (`dynamic =
 * "force-dynamic"`, `revalidate = 0`); a render that turns out dynamic is left
 * to the caller's cacheability check. Like any Route Handler, one under a
 * dynamic segment is prerendered only for its own `generateStaticParams`
 * (collectAppRouteSegments reads no page or layout).
 * `generateSitemaps` and `generateImageMetadata` give the ids below a static
 * prefix; under a dynamic segment their ids lack the segment's params, so none
 * is prerendered, but the generator still runs and its errors fail discovery.
 * Probed on next@16.2.7 with webpack and Turbopack.
 *
 * Without `enumerateDynamicPaths` (traffic-aware warming), a route whose paths
 * need generating is skipped.
 */
async function getGeneratedMetadataRoutePaths(
  route: MetadataRuntimeRoute,
  options: { enumerateDynamicPaths: boolean },
): Promise<GeneratedMetadataRoutePaths | null> {
  const functions = getMetadataRouteFunctions(route);
  if (!functions.defaultExport) return null;
  // Dynamic config keeps a route from being prerendered, but Next.js still
  // runs its generators below (isPageStatic calls buildAppStaticPaths for
  // every dynamic route whatever its config).
  const forceDynamic = route.module?.dynamic === "force-dynamic" || route.module?.revalidate === 0;

  // This reads config only, so it holds without enumeration too.
  if (skipsEdgeMetadataRoute(route, functions)) return null;

  const generatesPaths =
    (route.type === "sitemap" && functions.generateSitemaps) ||
    functions.generateImageMetadata ||
    route.patternParts;
  // Without enumeration (traffic-aware warming), only one-URL routes are
  // listed; generating the others' paths is left to request time.
  if (generatesPaths && !options.enumerateDynamicPaths) return null;

  // Below a dynamic segment, Next.js still runs the generator through the
  // generateStaticParams its metadata loader adds, with `{}` as no parent
  // provides params (build/static-paths/app.ts buildAppStaticPaths), so its
  // errors fail the build; its ids lack the segment's params, so no path is
  // listed.
  if (route.type === "sitemap" && functions.generateSitemaps) {
    const generateSitemaps = functions.generateSitemaps;
    const sitemaps = await runMetadataRouteGenerator(route, async () => generateSitemaps(), true);
    if (route.patternParts) {
      generatedIds(sitemaps, "generateSitemaps");
      return null;
    }
    const paths = generatedSitemapPaths(route, sitemaps);
    return forceDynamic ? null : { paths };
  }
  if (functions.generateImageMetadata) {
    // Next.js's generated generateStaticParams passes its plain params.
    const generateImageMetadata = functions.generateImageMetadata;
    const imageMetadata = await runMetadataRouteGenerator(
      route,
      async () => generateImageMetadata({ params: {} }),
      true,
    );
    if (route.patternParts) {
      generatedIds(imageMetadata, "generateImageMetadata");
      return null;
    }
    const paths = generatedImagePaths(route, imageMetadata);
    return forceDynamic ? null : { paths };
  }
  if (route.patternParts) {
    const generateStaticParams = functions.generateStaticParams;
    if (!generateStaticParams) return null;
    const staticParams = await runMetadataRouteGenerator(route, async () =>
      generateStaticParams({ params: {} }),
    );
    // JSON drops an undefined value, so send null to keep the route named in
    // the discovery error, and mark a present undefined param.
    return {
      staticParams: staticParamsToJson(staticParams) ?? null,
      ...(forceDynamic ? { validateOnly: true as const } : {}),
    };
  }
  return forceDynamic ? null : { paths: [route.servedUrl] };
}

/**
 * List the metadata routes a Next.js build prerenders, for CDN warming: the
 * code-generated ones as getGeneratedMetadataRoutePaths lists them, and static
 * metadata files, which are always static, at the hash this build links them
 * with.
 */
export async function getWarmableMetadataRoutes(
  metadataRoutes: readonly MetadataRuntimeRoute[],
  options: { enumerateDynamicPaths: boolean },
): Promise<WarmableMetadataRoute[]> {
  const routes: WarmableMetadataRoute[] = [];

  for (const route of metadataRoutes) {
    const search = metadataRouteLinkSearch(route);
    const base = {
      routePattern: metadataRouteCacheabilityPattern(route),
      ...(search ? { search } : {}),
    };
    if (!route.isDynamic) {
      routes.push({ ...base, paths: [route.servedUrl] });
      continue;
    }
    const generated = await getGeneratedMetadataRoutePaths(route, options);
    if (generated) routes.push({ ...base, ...generated });
  }

  return routes;
}

function getCachedMetadataRouteValue(entry: ISRCacheEntry | null): CachedRouteValue | null {
  const value = entry?.value.value;
  if (!value || value.kind !== "APP_ROUTE") return null;
  return value.headers[VINEXT_METADATA_ROUTE_CACHE_HEADER] === "1" ? value : null;
}

function buildCachedMetadataRouteResponse(
  value: CachedRouteValue,
  options: {
    cacheControl: ISRCacheEntry["value"]["cacheControl"];
    cacheState: "HIT" | "STALE";
    revalidateSeconds: number;
  },
): Response {
  return buildRouteHandlerCachedResponse(value, {
    ...options,
    isHead: false,
  });
}

function markMetadataRouteCacheValue(value: CachedRouteValue): CachedRouteValue {
  value.headers[VINEXT_METADATA_ROUTE_CACHE_HEADER] = "1";
  return value;
}

function buildMetadataRouteTags(
  route: MetadataRuntimeRoute,
  cleanPathname: string,
  collectedTags: string[],
): string[] {
  return buildPageCacheTags(cleanPathname, collectedTags, route.routeSegments ?? [], "route");
}

async function captureRenderedMetadataRoute(
  response: Response,
  route: MetadataRuntimeRoute,
  cleanPathname: string,
): Promise<RenderedMetadataRoute> {
  const isUserResponse = userMetadataResponses.has(response);
  let completed = false;
  if (isOuterMetadataCacheEnabled()) {
    const result = await completeAppRouteHandlerResponse(response);
    response = result.response;
    completed = result.completed;
    if (completed) markRouteCacheabilityResponseBodyComplete();
  }
  // User streams may change their headers during consumption. Framework
  // serializers keep their existing policy and fully-buffered body marker.
  const browserCacheControl = response.headers.get("Cache-Control") ?? undefined;
  const hasUserPolicy = isUserResponse && hasCdnResponsePolicy(response.headers);
  if (hasUserPolicy) markRouteCacheabilityExplicitResponsePolicy();
  const observedCacheLife = _consumeRequestScopedCacheLife();
  const collectedTags = getCollectedFetchTags();
  const revalidate =
    typeof route.module?.revalidate === "number" ? route.module.revalidate : Infinity;
  const frameworkRevalidate = Math.min(observedCacheLife?.revalidate ?? Infinity, revalidate);
  const cacheLife = { ...observedCacheLife, revalidate: frameworkRevalidate };
  const cacheable =
    // Like Next.js's ResponseCache, an on-demand revalidation stores whatever
    // status the route answers with, as route handlers do.
    (_isOnDemandRevalidate() || response.status < 400 || response.status === 404) &&
    completed &&
    !isRenderDynamicLatched() &&
    !getActiveDraftModeState() &&
    !hasDraftModeCookieHeader() &&
    route.module?.dynamic !== "force-dynamic" &&
    isMetadataRouteStaticGenEnabled(route) &&
    frameworkRevalidate > 0 &&
    !response.headers.has("set-cookie");
  const cacheControl = cacheable
    ? buildAppRouteMissIsrCacheControl(frameworkRevalidate, cacheLife?.expire)
    : NEVER_CACHE_CONTROL;
  if (isUserResponse && !hasUserPolicy) {
    // Development skips completion; fetched/redirect Responses can be immutable.
    response = new Response(response.body, {
      headers: new Headers(response.headers),
      status: response.status,
      statusText: response.statusText,
    });
    applyCdnResponseHeaders(response.headers, {
      cacheControl: isOuterMetadataCacheEnabled() ? cacheControl : metadataRouteCacheHeader(route),
    });
  }
  recordRouteCacheability(
    cacheable
      ? {
          cacheable: true,
          cacheControl,
          tags: buildMetadataRouteTags(route, cleanPathname, collectedTags),
        }
      : { cacheable: false, dynamicUsage: true },
  );
  if (process.env.VINEXT_PRERENDER === "1") {
    applyPrerenderCacheLifeHeader(response.headers, {
      ...cacheLife,
      revalidate: cacheable ? frameworkRevalidate : 0,
    });
    applyPrerenderCacheTagsHeader(response.headers, collectedTags);
  }
  return { browserCacheControl, cacheLife, cacheable, collectedTags, response };
}

async function writeRenderedMetadataRoute(
  options: MetadataRouteRequestOptions,
  route: MetadataRuntimeRoute,
  routeKey: string,
  rendered: RenderedMetadataRoute,
  previousEntry: ISRCacheEntry | null,
): Promise<void> {
  if (!options.isrSet || !rendered.cacheable) {
    return;
  }
  const previousCacheControl = previousEntry?.value.cacheControl;
  const revalidate =
    rendered.cacheLife?.revalidate ??
    previousCacheControl?.revalidate ??
    (typeof route.module?.revalidate === "number" ? route.module.revalidate : false);
  const expire = rendered.cacheLife?.expire ?? previousCacheControl?.expire;
  const stale = resolveClientStaleTimeSeconds(rendered.cacheLife) ?? previousCacheControl?.stale;
  const value = markMetadataRouteCacheValue(
    await buildAppRouteCacheValue(rendered.response, rendered.browserCacheControl),
  );
  await options.isrSet(routeKey, value, {
    cacheControl: isrCacheControl(revalidate === Infinity ? false : revalidate, {
      ...(typeof expire === "number" ? { expireSeconds: expire } : {}),
      ...(typeof stale === "number" ? { staleSeconds: stale } : {}),
    }),
    tags: buildMetadataRouteTags(route, options.cleanPathname, rendered.collectedTags),
  });
}

/**
 * Renders a matched metadata route. A regeneration of a stored entry, in the
 * background or after it expired, passes `regeneration`.
 */
type MetadataRouteRender = (options?: {
  regeneration?: boolean;
}) => Promise<RenderedMetadataRoute | null>;

/**
 * Under Cache Components, Next.js prerenders a metadata route, as any App
 * Route, after a prospective pass whose errors it ignores, so a handler that
 * throws only on its first call neither fails nor logs. That prerender runs
 * at build and when the route regenerates (`prerenderToResponse` in
 * route-modules/app-route/module.ts). Here the route renders once more only
 * when its first call fails, so a route that doesn't throw still runs once.
 * A request that renders the route without storing it as a prerender, such
 * as a plain cache miss, renders it once, as before.
 */
function withMetadataRoutePrerenderRetry<T>(
  options: MetadataRouteRequestOptions,
  route: MetadataRuntimeRoute,
  render: () => Promise<T>,
): (renderOptions?: { regeneration?: boolean }) => Promise<T> {
  if (options.cacheComponents !== true) return render;
  return async (renderOptions) => {
    if (
      renderOptions?.regeneration !== true &&
      process.env.VINEXT_PRERENDER !== "1" &&
      !_isOnDemandRevalidate()
    ) {
      return render();
    }
    const { renderWithPrerenderRetry } = await import("./app-page-prerender-retry.js");
    const restoreRenderState = captureRenderAttemptState();
    const fetchRevalidate = getCurrentFetchRevalidate();
    return renderWithPrerenderRetry({
      render,
      // A call that read the request or made an uncached fetch is kept, even
      // when it throws, as for any App Route.
      keepOnDynamicUsage: true,
      resetRenderState() {
        restoreRenderState();
        // The route's tags, cache life and fetch revalidate are the kept
        // call's alone, and it fetches anew rather than reusing the discarded
        // call's fetches.
        _consumeRequestScopedCacheLife();
        discardCollectedFetchTags();
        discardFetchDedupeEntries();
        setCurrentFetchRevalidate(fetchRevalidate);
      },
      routePattern: route.servedUrl,
    });
  };
}

async function runMetadataRouteRegeneration(
  options: MetadataRouteRequestOptions,
  route: MetadataRuntimeRoute,
  render: MetadataRouteRender,
  routeKey: string,
  previousEntry: ISRCacheEntry,
  executionContext: ReturnType<typeof getRequestExecutionContext>,
): Promise<void> {
  // Like an App route handler's regeneration, the render is stored, so a stale
  // fetch entry is refetched before it is read.
  const requestContext = createRequestContext({
    executionContext,
    cacheRevalidationMode: "foreground",
  });
  try {
    await runWithRequestContext(requestContext, () =>
      runInWorkStoreScope(async () => {
        ensureFetchPatch();
        beginMetadataRouteCacheability(route);
        setCurrentFetchSoftTags(buildMetadataRouteTags(route, options.cleanPathname, []));
        const rendered = await render({ regeneration: true });
        if (rendered) {
          try {
            await writeRenderedMetadataRoute(options, route, routeKey, rendered, previousEntry);
          } finally {
            void rendered.response.body?.cancel().catch(() => {});
          }
        }
      }),
    );
  } finally {
    await closeAfterResponse(requestContext);
  }
}

/** The outer ISR key for a matched metadata route, or null if it's never cached. */
function getOuterMetadataCacheKey(
  options: MetadataRouteRequestOptions,
  route: MetadataRuntimeRoute,
): string | null {
  if (
    !isOuterMetadataCacheEnabled() ||
    !options.isrRouteKey ||
    getActiveDraftModeState() ||
    hasDraftModeCookieHeader() ||
    route.module?.dynamic === "force-dynamic" ||
    route.module?.revalidate === 0 ||
    !isMetadataRouteStaticGenEnabled(route)
  ) {
    return null;
  }
  return options.isrRouteKey(options.cleanPathname);
}

/**
 * Renders a matched metadata route that wasn't served from the cache, and
 * stores it. Concurrent on-demand revalidations of one entry share a single
 * render, as Next.js batches ResponseCache work by its key and
 * isOnDemandRevalidate.
 */
async function renderMetadataRouteMiss(
  options: MetadataRouteRequestOptions,
  route: MetadataRuntimeRoute,
  render: MetadataRouteRender,
  cachedEntry: ISRCacheEntry | null,
): Promise<Response | null> {
  const renderAndStore = async () => {
    // An expired entry is regenerated here, in the foreground.
    const rendered = await render(cachedEntry ? { regeneration: true } : undefined);
    if (!rendered) return null;
    await writeMetadataRouteMiss(options, route, rendered, cachedEntry);
    return stripRouteHandlerFramingHeaders(rendered.response);
  };
  const routeKey = _isOnDemandRevalidate() ? getOuterMetadataCacheKey(options, route) : null;
  if (routeKey === null || !options.isrSet) return renderAndStore();
  // A metadata route answers every method with the same response.
  return coalesceOnDemandResponse(routeKey, "GET", renderAndStore);
}

async function readMatchedPrerenderedMetadataRouteResponse(
  options: MetadataRouteRequestOptions,
  route: MetadataRuntimeRoute,
  render: MetadataRouteRender,
): Promise<{ cachedEntry: ISRCacheEntry | null; response: Response | null }> {
  const routeKey = getOuterMetadataCacheKey(options, route);
  if (
    routeKey === null ||
    !options.isrGet ||
    // Like Next.js's ResponseCache, an authorized on-demand revalidation never
    // serves the stored entry: it renders in the foreground and stores that.
    _isOnDemandRevalidate()
  ) {
    return { cachedEntry: null, response: null };
  }

  let cached: ISRCacheEntry | null;
  try {
    cached = await options.isrGet(routeKey);
  } catch (error) {
    console.error("[vinext] Metadata route ISR cache read error:", error);
    return { cachedEntry: null, response: null };
  }
  const value = getCachedMetadataRouteValue(cached);
  if (!cached || !value) {
    return { cachedEntry: null, response: null };
  }
  if (cached.isExpired) {
    return { cachedEntry: cached, response: null };
  }

  const revalidate = cached.value.cacheControl?.revalidate;
  const revalidateSeconds = typeof revalidate === "number" ? revalidate : Infinity;
  if (!cached.isStale) {
    return {
      cachedEntry: cached,
      response: buildCachedMetadataRouteResponse(value, {
        cacheControl: cached.value.cacheControl,
        cacheState: "HIT",
        revalidateSeconds,
      }),
    };
  }

  if (options.isrSet && options.scheduleBackgroundRegeneration) {
    const executionContext = getRequestExecutionContext();
    options.scheduleBackgroundRegeneration(
      routeKey,
      () =>
        runMetadataRouteRegeneration(options, route, render, routeKey, cached, executionContext),
      {
        routerKind: "App Router",
        routePath: route.servedUrl,
        routeType: "route",
      },
    );
  }

  return {
    cachedEntry: cached,
    response: buildCachedMetadataRouteResponse(value, {
      cacheControl: cached.value.cacheControl,
      cacheState: "STALE",
      revalidateSeconds,
    }),
  };
}

function isGeneratedSitemapPath(route: MetadataRuntimeRoute, cleanPathname: string): boolean {
  const prefix = route.servedUrl.slice(0, -4);
  if (!cleanPathname.startsWith(`${prefix}/`) || !cleanPathname.endsWith(".xml")) return false;
  const id = cleanPathname.slice(prefix.length + 1, -4);
  return id.length > 0 && !id.includes("/");
}

function matchMetadataRoute(
  route: MetadataRuntimeRoute,
  cleanPathname: string,
  functions: MetadataRouteFunctions,
  getUrlParts: () => string[],
): MatchedMetadataRoute | null {
  if (route.patternParts) {
    const urlParts = getUrlParts();
    if (functions.hasGeneratedImageMetadata && urlParts.length > 0) {
      const params = matchMetadataRoutePattern(urlParts.slice(0, -1), route.patternParts);
      if (params) {
        return {
          params,
          imageId: urlParts[urlParts.length - 1],
        };
      }
    }

    const params = matchMetadataRoutePattern(urlParts, route.patternParts);
    return params ? { params, imageId: null } : null;
  }

  if (functions.hasGeneratedImageMetadata && cleanPathname.startsWith(`${route.servedUrl}/`)) {
    const imageSuffix = cleanPathname.slice(route.servedUrl.length + 1);
    if (!imageSuffix || imageSuffix.includes("/")) {
      return null;
    }
    return { params: Object.create(null), imageId: imageSuffix };
  }

  return cleanPathname === route.servedUrl ? { params: null, imageId: null } : null;
}

function metadataRouteRawParams(
  route: MetadataRuntimeRoute,
  match: MatchedMetadataRoute,
  routePathname: string,
): AppPageParams {
  const urlParts = routePathname.split("/").filter(Boolean);
  if (match.imageId !== null) urlParts.pop();

  const params: AppPageParams = Object.create(null);
  let urlIndex = 0;
  for (const part of route.patternParts ?? []) {
    const markerParam = interceptionMarkerPatternParam(part);
    if (markerParam) {
      const value = urlParts[urlIndex++];
      if (value !== undefined) params[markerParam.name] = value.slice(markerParam.marker.length);
      continue;
    }
    if (!part.startsWith(":")) {
      urlIndex++;
      continue;
    }

    const isCatchAll = part.endsWith("+") || part.endsWith("*");
    const name = part.slice(1, isCatchAll ? -1 : undefined);
    if (!isCatchAll) {
      const value = urlParts[urlIndex++];
      if (value !== undefined) params[name] = value;
      continue;
    }

    const matchedValue = match.params?.[name];
    const valueCount = Array.isArray(matchedValue) ? matchedValue.length : matchedValue ? 1 : 0;
    if (valueCount > 0) params[name] = urlParts.slice(urlIndex, urlIndex + valueCount);
    urlIndex += valueCount;
  }

  return params;
}

/** Like Next.js' generated sitemap GET, which reads every item with `for...of`. */
function findGeneratedSitemapId(entries: unknown, rawId: string): string | null {
  let found: string | null = null;
  for (const entry of generatorItems(entries, "generateSitemaps")) {
    if (!isObject(entry) || Reflect.get(entry, "id") == null) {
      throw new Error("id property is required for every item returned from generateSitemaps");
    }
    if (String(Reflect.get(entry, "id")) === rawId) found = rawId;
  }
  return found;
}

function makeThenableMetadataRouteId(id: string) {
  return Object.assign(Promise.resolve(id), {
    toString() {
      return id;
    },
    valueOf() {
      return id;
    },
    [Symbol.toPrimitive]() {
      return id;
    },
  });
}

async function handleGeneratedSitemap(
  route: MetadataRuntimeRoute,
  cleanPathname: string,
  functions: MetadataRouteFunctions,
): Promise<Response | null> {
  if (!functions.generateSitemaps || !functions.defaultExport) {
    return null;
  }

  const sitemapPrefix = route.servedUrl.slice(0, -4);
  if (!cleanPathname.startsWith(`${sitemapPrefix}/`) || !cleanPathname.endsWith(".xml")) {
    return null;
  }

  const rawId = cleanPathname.slice(sitemapPrefix.length + 1, -4);
  if (rawId.includes("/")) {
    return null;
  }

  const matchedId = findGeneratedSitemapId(await functions.generateSitemaps(), rawId);
  if (!matchedId) {
    return notFoundResponse();
  }

  const result = await functions.defaultExport({
    id: makeThenableMetadataRouteId(matchedId),
  });
  if (result instanceof Response) {
    userMetadataResponses.add(result);
    return result;
  }
  if (!isSitemapEntries(result)) {
    throw new TypeError("Metadata sitemap routes must return an array.");
  }
  // Body serialized to a string here — fully materialized, no producer left.
  return markFullyBufferedBody(
    new Response(sitemapToXml(result), {
      headers: {
        "Content-Type": route.contentType,
        "Cache-Control": metadataRouteCacheHeader(route),
      },
    }),
  );
}

function findGeneratedImageId(
  imageMetadata: unknown,
  imageId: string,
  servedUrl: string,
): string | null {
  if (!Array.isArray(imageMetadata)) {
    return null;
  }

  for (const item of imageMetadata) {
    if (!isObject(item) || Reflect.get(item, "id") == null) {
      throw new Error("id property is required for every item returned from generateImageMetadata");
    }

    const itemId = String(Reflect.get(item, "id"));
    if (!isValidMetadataImageId(itemId)) {
      console.warn(
        `[vinext] Skipping metadata route ${servedUrl} image id "${itemId}" because metadata image ids must match /^[a-zA-Z0-9-_.]+$/.`,
      );
      continue;
    }
    if (itemId === imageId) {
      return itemId;
    }
  }

  return null;
}

async function callDynamicMetadataRoute(
  route: MetadataRuntimeRoute,
  match: MatchedMetadataRoute,
  makeThenableParams: MetadataRouteMakeThenableParams,
  functions: MetadataRouteFunctions,
): Promise<Response> {
  if (!functions.defaultExport) {
    console.warn(`[vinext] Dynamic metadata route ${route.servedUrl} has no default export.`);
    return notFoundResponse();
  }

  const paramsThenable = makeThenableParams(match.params ?? {});
  let result: unknown;
  if (functions.hasGeneratedImageMetadata) {
    if (match.imageId === null || !isValidMetadataImageId(match.imageId)) {
      return notFoundResponse();
    }

    if (!functions.generateImageMetadata) {
      return notFoundResponse();
    }

    const matchedImageId = findGeneratedImageId(
      await functions.generateImageMetadata({ params: paramsThenable }),
      match.imageId,
      route.servedUrl,
    );
    if (!matchedImageId) {
      return notFoundResponse();
    }

    result = await functions.defaultExport({
      params: paramsThenable,
      id: makeThenableMetadataRouteId(matchedImageId),
    });
  } else {
    result = await functions.defaultExport({ params: paramsThenable });
  }

  if (result instanceof Response) {
    userMetadataResponses.add(result);
    return result;
  }

  let body: string;
  if (route.type === "sitemap") {
    if (!isSitemapEntries(result)) {
      throw new TypeError("Metadata sitemap routes must return an array.");
    }
    body = sitemapToXml(result);
  } else if (route.type === "robots") {
    if (!isRobotsConfig(result)) {
      throw new TypeError("Metadata robots routes must return an object.");
    }
    body = robotsToText(result);
  } else if (route.type === "manifest") {
    if (!isManifestConfig(result)) {
      throw new TypeError("Metadata manifest routes must return an object.");
    }
    body = manifestToJson(result);
  } else if (isImageMetadataRoute(route)) {
    throw new TypeError(
      `Dynamic metadata ${route.type} route ${route.servedUrl} must return a Response.`,
    );
  } else {
    body = JSON.stringify(result);
  }

  // Every branch above serialized `result` to a string — fully materialized.
  return markFullyBufferedBody(
    new Response(body, {
      headers: {
        "Content-Type": route.contentType,
        "Cache-Control": metadataRouteCacheHeader(route),
      },
    }),
  );
}

function serveStaticMetadataRoute(route: MetadataRuntimeRoute): Response {
  if (typeof route.fileDataBase64 !== "string") {
    throw new Error(
      `[vinext] Static metadata route ${route.servedUrl} is missing embedded file data.`,
    );
  }

  try {
    const binary = atob(route.fileDataBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = binary.charCodeAt(index);
    }
    // Static file bytes, fully in memory — no producer left.
    return markFullyBufferedBody(
      new Response(bytes, {
        headers: {
          "Content-Type": route.contentType,
          "Cache-Control": metadataRouteCacheHeader(route),
        },
      }),
    );
  } catch (error) {
    const reason = error instanceof Error && error.message ? `: ${error.message}` : "";
    throw new Error(
      `[vinext] Failed to decode embedded metadata route file data for ${route.servedUrl}${reason}`,
      { cause: error },
    );
  }
}

export function isMetadataRouteRequestPath(
  metadataRoutes: readonly MetadataRuntimeRoute[],
  cleanPathname: string,
): boolean {
  let urlParts: string[] | undefined;
  const getUrlParts = () => (urlParts ??= cleanPathname.split("/").filter(Boolean));
  for (const route of metadataRoutes) {
    const functions = getMetadataRouteFunctions(route);
    if (
      route.type === "sitemap" &&
      route.isDynamic &&
      functions.generateSitemaps &&
      isGeneratedSitemapPath(route, cleanPathname)
    ) {
      return true;
    }
    if (matchMetadataRoute(route, cleanPathname, functions, getUrlParts)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a metadata route answers a rewrite destination, as
 * `renderMetadataRouteRequest` selects one, without running the route. The
 * base of a sitemap with generateSitemaps, a child of a sitemap without it,
 * and an image child without generateImageMetadata get no response there and
 * fall through to later routing.
 */
export function metadataRouteAnswersRewrittenPath(
  metadataRoutes: readonly MetadataRuntimeRoute[],
  routePathname: string,
): boolean {
  const cleanPathname = normalizePathnameForRouteMatch(routePathname);
  let urlParts: string[] | undefined;
  const getUrlParts = () => (urlParts ??= cleanPathname.split("/").filter(Boolean));
  let routeUrlParts: string[] | undefined;
  const getRouteUrlParts = () => (routeUrlParts ??= routePathname.split("/").filter(Boolean));
  for (const route of metadataRoutes) {
    const functions = getMetadataRouteFunctions(route);
    if (route.type === "sitemap" && route.isDynamic && functions.generateSitemaps) {
      if (
        functions.defaultExport &&
        isGeneratedSitemapPath(route, cleanPathname) &&
        isGeneratedSitemapPath(route, routePathname)
      ) {
        return true;
      }
      continue;
    }
    if (
      matchMetadataRoute(route, cleanPathname, functions, getUrlParts) &&
      matchMetadataRoute(route, routePathname, functions, getRouteUrlParts)
    ) {
      return true;
    }
  }
  return false;
}

async function writeMetadataRouteMiss(
  options: MetadataRouteRequestOptions,
  route: MetadataRuntimeRoute,
  rendered: RenderedMetadataRoute,
  cachedEntry: ISRCacheEntry | null,
): Promise<void> {
  if (
    process.env.VINEXT_PRERENDER === "1" ||
    !isOuterMetadataCacheEnabled() ||
    !rendered.cacheable ||
    !options.isrRouteKey ||
    !options.isrSet
  ) {
    return;
  }
  try {
    await writeRenderedMetadataRoute(
      options,
      route,
      options.isrRouteKey(options.cleanPathname),
      { ...rendered, response: rendered.response.clone() },
      cachedEntry,
    );
  } catch (error) {
    console.error("[vinext] Metadata route ISR cache write error:", error);
  }
}

export async function handleMetadataRouteRequest(
  requestOptions: MetadataRouteRequestOptions,
): Promise<Response | null> {
  // Like a Route Handler response, a metadata route response carries the
  // adapter's build identity, which deploy warm-up checks against the staged
  // version.
  let response: Response | null;
  try {
    response = await renderMetadataRouteRequest(requestOptions);
  } catch (error) {
    // A metadata route that throws while it prerenders fails the build. Next.js
    // exports it as an App Route (export/routes/app-route.ts), and exportPage
    // logs the failure with its prerender-error line, then the error.
    if (process.env.VINEXT_PRERENDER === "1") {
      logPrerenderPageError(requestOptions.cleanPathname, error, {
        staticGenBailout: isStaticGenerationAccessError(error),
      });
    }
    throw error;
  }
  return response ? applyCdnResponseBuildIdentityHeaders(response) : null;
}

async function renderMetadataRouteRequest(
  requestOptions: MetadataRouteRequestOptions,
): Promise<Response | null> {
  // Serve a rewrite like a direct request to its destination: match, key and
  // tag the decoded pathname, and read params from the encoded one, so an
  // entry only holds the params its key spells. Next.js keys the resolved
  // pathname: a rewrite shares the destination's entry, and a double-encoded
  // spelling of it keeps its own.
  const options =
    requestOptions.routePathname === requestOptions.cleanPathname
      ? {
          ...requestOptions,
          cleanPathname: normalizePathnameForRouteMatch(requestOptions.cleanPathname),
        }
      : requestOptions;
  // `cleanPathname` is invariant across the loop, so its split is computed
  // lazily and memoized: only dynamic (`patternParts`) routes need it, and the
  // common case of zero dynamic metadata routes never splits at all.
  let urlParts: string[] | undefined;
  const getUrlParts = () => (urlParts ??= options.cleanPathname.split("/").filter(Boolean));
  // Next.js selects a metadata route by the pathname as sent, like any App
  // route, so `/%70ortal/sitemap.xml` is not `/portal/sitemap.xml`. The
  // decoded `cleanPathname` still supplies the match, cache key and tags.
  const routePathname = options.routePathname ?? options.cleanPathname;
  let routeUrlParts: string[] | undefined;
  const getRouteUrlParts = () => (routeUrlParts ??= routePathname.split("/").filter(Boolean));
  // The shared cache entry under `cleanPathname` belongs to the first route
  // the decoded pathname names. Once the raw pathname skips that route, a later
  // one renders without reading or writing the entry.
  let cacheOptions = options;
  const skipDecodedOwner = () => {
    cacheOptions = { ...options, isrGet: undefined, isrRouteKey: undefined, isrSet: undefined };
  };

  for (const route of options.metadataRoutes) {
    const functions = getMetadataRouteFunctions(route);
    if (route.type === "sitemap" && route.isDynamic) {
      if (functions.generateSitemaps) {
        if (!isGeneratedSitemapPath(route, options.cleanPathname)) continue;
        if (!isGeneratedSitemapPath(route, routePathname)) {
          skipDecodedOwner();
        } else {
          beginMetadataRouteCacheability(route);
          const render = withMetadataRoutePrerenderRetry(
            options,
            route,
            async (): Promise<RenderedMetadataRoute | null> => {
              setCurrentFetchSoftTags(buildMetadataRouteTags(route, options.cleanPathname, []));
              const response = await handleGeneratedSitemap(
                route,
                options.cleanPathname,
                functions,
              );
              return response
                ? captureRenderedMetadataRoute(response, route, options.cleanPathname)
                : null;
            },
          );
          const cached = await readMatchedPrerenderedMetadataRouteResponse(
            cacheOptions,
            route,
            render,
          );
          if (cached.response) return cached.response;
          const response = await renderMetadataRouteMiss(
            cacheOptions,
            route,
            render,
            cached.cachedEntry,
          );
          if (response) return response;
        }

        // Next.js serves only generated sitemap children when generateSitemaps()
        // exists, so the base /sitemap.xml route should not fall through.
        continue;
      }
    }

    const match = matchMetadataRoute(route, options.cleanPathname, functions, getUrlParts);
    if (!match) continue;
    if (!matchMetadataRoute(route, routePathname, functions, getRouteUrlParts)) {
      skipDecodedOwner();
      continue;
    }
    beginMetadataRouteCacheability(route);

    const rawParams = route.patternParts
      ? metadataRouteRawParams(route, match, routePathname)
      : Object.create(null);
    if (route.patternParts) {
      const runtimeParams = { ...rawParams };
      decodeMatchedParams(runtimeParams);
      match.params = runtimeParams;
    }

    const render = withMetadataRoutePrerenderRetry(
      options,
      route,
      async (): Promise<RenderedMetadataRoute> => {
        setCurrentFetchSoftTags(buildMetadataRouteTags(route, options.cleanPathname, []));
        const response = route.isDynamic
          ? await callDynamicMetadataRoute(route, match, options.makeThenableParams, functions)
          : serveStaticMetadataRoute(route);
        return captureRenderedMetadataRoute(response, route, options.cleanPathname);
      },
    );
    const cached = await readMatchedPrerenderedMetadataRouteResponse(cacheOptions, route, render);
    if (cached.response) return cached.response;

    // A deployment stores only the params it allows, so a cached response
    // needs no generateStaticParams call, as for App Router pages. Next
    // decides this from its build manifest.
    if (route.isDynamic && isImageMetadataRoute(route) && functions.dynamicParams === false) {
      const validationParams = { ...rawParams };
      canonicalizeAppPageParams(validationParams);
      const {
        routePatternOptionalCatchAllParamNames,
        routePatternParamNames,
        validateAppPageDynamicParams,
      } = await import("./app-page-request.js");
      const dynamicParamsResponse = await validateAppPageDynamicParams({
        enforceStaticParamsOnly: true,
        generateStaticParams: functions.generateStaticParams,
        isDynamicRoute: Boolean(route.patternParts),
        optionalCatchAllParamNames: routePatternOptionalCatchAllParamNames(
          route.patternParts ?? [],
        ),
        params: validationParams,
        requiredParamNames: routePatternParamNames(route.patternParts ?? []),
        routePattern: metadataRouteCacheabilityPattern(route),
      });
      if (dynamicParamsResponse) return dynamicParamsResponse;
    }

    return renderMetadataRouteMiss(cacheOptions, route, render, cached.cachedEntry);
  }

  return null;
}

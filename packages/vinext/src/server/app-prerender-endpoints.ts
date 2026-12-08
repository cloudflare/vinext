import { callAppPrerenderStaticParams } from "./app-prerender-static-params.js";
import { runWithStaticParamsAfterTasks } from "./static-params-generation.js";
import {
  VINEXT_PRERENDER_METADATA_ROUTES_PATH,
  VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH,
  VINEXT_PRERENDER_PAGES_STATIC_PATHS_PATH,
  VINEXT_PRERENDER_PARAM_MATCHING_PATH,
  VINEXT_PRERENDER_PREFETCH_HINTS_PATH,
  VINEXT_PRERENDER_SEGMENT_DATA_PATH,
  VINEXT_PRERENDER_STATIC_PARAMS_PATH,
} from "./headers.js";
import { notFoundResponse } from "./http-error-responses.js";
import {
  paramsFromJson,
  staticParamsToJson,
  staticPathsToJson,
} from "./prerender-static-params-json.js";
import type { RootParams } from "vinext/shims/root-params";
import type { TreePrefetch } from "./app-route-tree-prefetch.js";
import {
  runInWorkStoreScope,
  runOutsideWorkStoreScope,
} from "vinext/shims/internal/work-store-scope";

type GenerateStaticParams = (args: {
  params: RootParams;
  rejectEmptyResults?: boolean;
  route?: string;
  throwOnEmptyResults?: boolean;
}) => unknown;

export type AppPrerenderStaticParamsMap = Record<string, GenerateStaticParams | null | undefined>;
export type AppPrerenderRootParamNamesMap = Record<string, readonly string[] | undefined>;

type AppPrerenderPageRoute = {
  pattern: string;
  module?: {
    getStaticPaths?: (opts: { locales: string[]; defaultLocale: string }) => unknown;
  };
};

/** `warm` asks for CDN warm-up's metadata routes instead of prerender's. */
export type AppPrerenderMetadataRoutePathsRequest = {
  enumerateDynamicPaths: boolean;
  warm: boolean;
};

type HandleAppPrerenderEndpointOptions = {
  /**
   * Measures a route's segment prefetch hints from its prerendered Flight
   * payload, like Next.js's collectPrefetchHints (export/index.ts) does at
   * build time.
   */
  collectPrefetchHints?: (options: {
    pathname: string;
    pattern: string;
    rscData: Uint8Array;
  }) => Promise<TreePrefetch | null>;
  /**
   * Answers the build's segment-data request for a page, as Next.js's build
   * collects a page's segment prefetch responses (export/routes/app-page.ts):
   * `rscData` is the payload of a page without Cache Components, null for one
   * with them, whose static shell is rendered instead.
   */
  collectSegmentData?: (options: {
    pathname: string;
    pattern: string;
    rscData: Uint8Array | null;
  }) => Promise<Response>;
  isPrerenderEnabled?: () => boolean;
  getMetadataRoutePaths?: (request: AppPrerenderMetadataRoutePathsRequest) => Promise<unknown>;
  loadPagesRoutes?: () => Promise<unknown>;
  /** The Pages server's `__pagesBuildInfo()` (server/pages-build-info.ts). */
  loadPagesBuildInfo?: () => Promise<unknown>;
  pathname: string;
  /** Every page route's parameter matching policy, keyed by pattern. */
  resolveParamMatchingPolicies?: () => Promise<unknown>;
  rootParamNamesByPattern?: AppPrerenderRootParamNamesMap;
  staticParamsMap: AppPrerenderStaticParamsMap;
};

const JSON_HEADERS = {
  "cache-control": "no-store",
  "content-type": "application/json",
};
const NO_STORE_HEADERS = { "cache-control": "no-store" };

export async function handleAppPrerenderEndpoint(
  request: Request,
  options: HandleAppPrerenderEndpointOptions,
): Promise<Response | null> {
  if (options.pathname === VINEXT_PRERENDER_STATIC_PARAMS_PATH) {
    return handleStaticParamsEndpoint(request, options);
  }

  if (options.pathname === VINEXT_PRERENDER_PARAM_MATCHING_PATH) {
    if (!options.resolveParamMatchingPolicies) return null;
    return handleParamMatchingEndpoint(options);
  }

  if (options.pathname === VINEXT_PRERENDER_PAGES_STATIC_PATHS_PATH) {
    if (!options.loadPagesRoutes) return null;
    return handlePagesStaticPathsEndpoint(request, options);
  }

  if (options.pathname === VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH) {
    if (!options.loadPagesBuildInfo) return null;
    if (!isEnabled(options)) return notFoundResponse({ headers: NO_STORE_HEADERS });
    try {
      return jsonResponse(await options.loadPagesBuildInfo());
    } catch (error) {
      return jsonResponse({ error: String(error) }, 500);
    }
  }

  if (options.pathname === VINEXT_PRERENDER_PREFETCH_HINTS_PATH) {
    if (!options.collectPrefetchHints) return null;
    return handlePrefetchHintsEndpoint(request, options);
  }

  if (options.pathname === VINEXT_PRERENDER_SEGMENT_DATA_PATH) {
    if (!options.collectSegmentData) return null;
    return handleSegmentDataEndpoint(request, options);
  }

  if (options.pathname === VINEXT_PRERENDER_METADATA_ROUTES_PATH) {
    return handleMetadataRoutesEndpoint(request, options);
  }

  return null;
}

async function handleSegmentDataEndpoint(
  request: Request,
  options: HandleAppPrerenderEndpointOptions,
): Promise<Response> {
  if (!isEnabled(options)) {
    return notFoundResponse({ headers: NO_STORE_HEADERS });
  }

  const url = new URL(request.url);
  const pathname = url.searchParams.get("pathname");
  const pattern = url.searchParams.get("pattern");
  if (!pathname || !pattern) {
    return new Response("missing pathname or pattern", { headers: NO_STORE_HEADERS, status: 400 });
  }

  try {
    const body = new Uint8Array(await request.arrayBuffer());
    return await options.collectSegmentData!({
      pathname,
      pattern,
      // An empty body asks for a Cache Components page's static shell.
      rscData: body.byteLength > 0 ? body : null,
    });
  } catch (error) {
    return jsonResponse({ error: String(error) }, 500);
  }
}

async function handlePrefetchHintsEndpoint(
  request: Request,
  options: HandleAppPrerenderEndpointOptions,
): Promise<Response> {
  if (!isEnabled(options)) {
    return notFoundResponse({ headers: NO_STORE_HEADERS });
  }

  const url = new URL(request.url);
  const pathname = url.searchParams.get("pathname");
  const pattern = url.searchParams.get("pattern");
  if (!pathname || !pattern) {
    return new Response("missing pathname or pattern", { headers: NO_STORE_HEADERS, status: 400 });
  }

  try {
    const rscData = new Uint8Array(await request.arrayBuffer());
    const tree = await options.collectPrefetchHints!({
      pathname,
      pattern,
      rscData,
    });
    return tree ? jsonResponse(tree) : notFoundResponse({ headers: NO_STORE_HEADERS });
  } catch (error) {
    return jsonResponse({ error: String(error) }, 500);
  }
}

async function handleMetadataRoutesEndpoint(
  request: Request,
  options: HandleAppPrerenderEndpointOptions,
): Promise<Response> {
  if (!isEnabled(options)) {
    return notFoundResponse({ headers: NO_STORE_HEADERS });
  }

  const url = new URL(request.url);
  const pathsRequest = {
    enumerateDynamicPaths: url.searchParams.get("dynamicPaths") !== "0",
    warm: url.searchParams.get("warm") === "1",
  };
  try {
    // Listing runs the routes' generators, which Next.js calls with a work
    // store.
    // A build without metadata routes lists none, rather than leaving the
    // request to page routing.
    const getMetadataRoutePaths = options.getMetadataRoutePaths;
    const paths = getMetadataRoutePaths
      ? await runInWorkStoreScope(() => getMetadataRoutePaths(pathsRequest))
      : [];
    return jsonResponse(paths);
  } catch (error) {
    return jsonResponse({ error: String(error) }, 500);
  }
}

async function handleParamMatchingEndpoint(
  options: HandleAppPrerenderEndpointOptions,
): Promise<Response> {
  if (!isEnabled(options)) {
    return notFoundResponse({ headers: NO_STORE_HEADERS });
  }

  try {
    // unstable_generateParamMatching runs where generateStaticParams does.
    return jsonResponse(await runInWorkStoreScope(() => options.resolveParamMatchingPolicies!()));
  } catch (error) {
    return jsonResponse({ error: String(error) }, 500);
  }
}

async function handleStaticParamsEndpoint(
  request: Request,
  options: HandleAppPrerenderEndpointOptions,
): Promise<Response> {
  if (!isEnabled(options)) {
    return notFoundResponse({ headers: NO_STORE_HEADERS });
  }

  const url = new URL(request.url);
  const pattern = url.searchParams.get("pattern");
  if (!pattern) return new Response("missing pattern", { headers: NO_STORE_HEADERS, status: 400 });

  const generateStaticParams = options.staticParamsMap[pattern];
  if (typeof generateStaticParams !== "function") {
    return jsonNullResponse();
  }

  try {
    const params = parseParentParams(url.searchParams.get("parentParams"));
    // Next.js calls generateStaticParams with a work store, getStaticPaths
    // without, and awaits its after() work, whose failure fails the build.
    const result = await runInWorkStoreScope(() =>
      runWithStaticParamsAfterTasks(() =>
        callAppPrerenderStaticParams({
          fn: generateStaticParams,
          params,
          pattern,
          rejectEmptyResults: url.searchParams.get("rejectEmptyResults") === "1",
          route: url.searchParams.get("route") ?? undefined,
          rootParamNamesByPattern: options.rootParamNamesByPattern ?? {},
          throwOnEmptyResults: url.searchParams.get("throwOnEmptyResults") === "1",
        }),
      ),
    );
    if (result === null) return jsonNullResponse();
    return jsonResponse(staticParamsToJson(result));
  } catch (error) {
    // The stack comes along so the build can print the user's frame and its
    // code frame, as Next.js prints a generateStaticParams error.
    return jsonResponse(
      error instanceof Error && typeof error.stack === "string"
        ? { error: String(error), stack: error.stack }
        : { error: String(error) },
      500,
    );
  }
}

async function handlePagesStaticPathsEndpoint(
  request: Request,
  options: HandleAppPrerenderEndpointOptions,
): Promise<Response> {
  if (!isEnabled(options)) {
    return notFoundResponse({ headers: NO_STORE_HEADERS });
  }

  const url = new URL(request.url);
  const pattern = url.searchParams.get("pattern");
  if (!pattern) return new Response("missing pattern", { headers: NO_STORE_HEADERS, status: 400 });

  try {
    const pageRoutes = await options.loadPagesRoutes?.();
    const route = findPageRoute(pageRoutes, pattern);
    const getStaticPaths = route?.module?.getStaticPaths;
    if (typeof getStaticPaths !== "function") {
      return jsonNullResponse();
    }

    const locales = parseLocales(url.searchParams.get("locales"));
    const defaultLocale = url.searchParams.get("defaultLocale") ?? "";
    const result = await runOutsideWorkStoreScope(() => getStaticPaths({ locales, defaultLocale }));
    return jsonResponse(staticPathsToJson(result));
  } catch (error) {
    return jsonResponse({ error: String(error) }, 500);
  }
}

function isEnabled(options: HandleAppPrerenderEndpointOptions): boolean {
  return options.isPrerenderEnabled?.() ?? false;
}

function jsonResponse(
  body: unknown,
  status = 200,
  replacer?: (key: string, value: unknown) => unknown,
): Response {
  return new Response(JSON.stringify(body, replacer), {
    headers: JSON_HEADERS,
    status,
  });
}

function jsonNullResponse(): Response {
  return new Response(null, { headers: NO_STORE_HEADERS, status: 204 });
}

function parseParentParams(raw: string | null): RootParams {
  if (!raw) return {};

  const value = paramsFromJson(JSON.parse(raw));
  if (!isPlainObject(value)) return {};

  // Next.js passes a layout's params to the child generateStaticParams as
  // they are, valid or not (build/static-paths/app.ts
  // generateRouteStaticParams), and validates only the composed set, so an
  // invalid value reaches the child as one of the same type.
  return { ...value } as RootParams;
}

function parseLocales(raw: string | null): string[] {
  if (!raw) return [];

  const value = JSON.parse(raw);
  if (!Array.isArray(value)) return [];

  return value.filter((locale) => typeof locale === "string");
}

function findPageRoute(value: unknown, pattern: string): AppPrerenderPageRoute | undefined {
  if (!Array.isArray(value)) return undefined;

  for (const route of value) {
    if (isPageRoute(route) && route.pattern === pattern) {
      return route;
    }
  }

  return undefined;
}

function isPageRoute(value: unknown): value is AppPrerenderPageRoute {
  if (!isPlainObject(value) || typeof value.pattern !== "string") return false;
  if (value.module === undefined) return true;
  if (!isPlainObject(value.module)) return false;

  return (
    value.module.getStaticPaths === undefined || typeof value.module.getStaticPaths === "function"
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

import { callAppPrerenderStaticParams } from "./app-prerender-static-params.js";
import {
  VINEXT_PRERENDER_METADATA_ROUTES_PATH,
  VINEXT_PRERENDER_PAGES_STATIC_PATHS_PATH,
  VINEXT_PRERENDER_STATIC_PARAMS_PATH,
} from "./headers.js";
import { notFoundResponse } from "./http-error-responses.js";
import {
  assertPagesStaticPathsBuildUsage,
  callPagesStaticPaths,
  shouldCallPagesStaticPathsForBuild,
} from "./pages-static-paths-usage.js";
import { patternToNextFormat } from "../routing/route-validation.js";
import { PrerenderPageDataError, prerenderEndpointErrorBody } from "./prerender-error-log.js";
import {
  paramsFromJson,
  staticParamsToJson,
  staticPathsToJson,
} from "./prerender-static-params-json.js";
import type { RootParams } from "vinext/shims/root-params";
import {
  runInWorkStoreScope,
  runOutsideWorkStoreScope,
} from "vinext/shims/internal/work-store-scope";

type GenerateStaticParams = (args: {
  params: RootParams;
  rejectEmptyResults?: boolean;
  route?: string;
}) => unknown;

export type AppPrerenderStaticParamsMap = Record<string, GenerateStaticParams | null | undefined>;
export type AppPrerenderRootParamNamesMap = Record<string, readonly string[] | undefined>;

type AppPrerenderPageRoute = {
  pattern: string;
  isDynamic?: boolean;
  module?: {
    default?: { getInitialProps?: unknown };
    getServerSideProps?: unknown;
    getStaticPaths?: unknown;
    getStaticProps?: unknown;
  };
};

/** `warm` asks for CDN warm-up's metadata routes instead of prerender's. */
export type AppPrerenderMetadataRoutePathsRequest = {
  enumerateDynamicPaths: boolean;
  warm: boolean;
};

type HandleAppPrerenderEndpointOptions = {
  isPrerenderEnabled?: () => boolean;
  getMetadataRoutePaths?: (request: AppPrerenderMetadataRoutePathsRequest) => Promise<unknown>;
  loadPagesRoutes?: () => Promise<unknown>;
  /** The Pages Router's custom `_app` component, or null without one. */
  loadPagesAppComponent?: () => Promise<unknown>;
  /** The Pages Router's `_error` route, which isn't among the page routes. */
  loadPagesErrorPageRoute?: () => Promise<unknown>;
  pathname: string;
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

  if (options.pathname === VINEXT_PRERENDER_PAGES_STATIC_PATHS_PATH) {
    if (!options.loadPagesRoutes) return null;
    return handlePagesStaticPathsEndpoint(request, options);
  }

  if (options.pathname === VINEXT_PRERENDER_METADATA_ROUTES_PATH) {
    return handleMetadataRoutesEndpoint(request, options);
  }

  return null;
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
    // A route's generator failed: name its page, which the build reports as
    // `next build` does (`Failed to collect page data for <page>`).
    if (error instanceof PrerenderPageDataError) {
      return jsonResponse(prerenderEndpointErrorBody(error.error, error.page), 500);
    }
    return jsonResponse(prerenderEndpointErrorBody(error), 500);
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
    // Next.js calls generateStaticParams with a work store, getStaticPaths without.
    const result = await runInWorkStoreScope(() =>
      callAppPrerenderStaticParams({
        fn: generateStaticParams,
        params,
        pattern,
        rejectEmptyResults: url.searchParams.get("rejectEmptyResults") === "1",
        route: url.searchParams.get("route") ?? undefined,
        rootParamNamesByPattern: options.rootParamNamesByPattern ?? {},
      }),
    );
    if (result === null) return jsonNullResponse();
    return jsonResponse(staticParamsToJson(result));
  } catch (error) {
    return jsonResponse(prerenderEndpointErrorBody(error), 500);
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
    const route =
      pattern === "/_error"
        ? findPageRoute([await options.loadPagesErrorPageRoute?.()], pattern)
        : findPageRoute(await options.loadPagesRoutes?.(), pattern);
    // `checks=build`: only the checks `next build` runs while it collects page
    // data (build/utils.ts `isPageStatic`), for a page it never renders, such
    // as a custom `_error` beside a `pages/500`.
    if (url.searchParams.get("checks") === "build") {
      if (route?.module) {
        assertPagesStaticPathsBuildUsage(
          route.module,
          patternToNextFormat(route.pattern),
          route.isDynamic !== false,
        );
      }
      return jsonNullResponse();
    }
    // Next.js never calls getStaticPaths for a page it refuses to render. When
    // `next build` fails for the page, fail the route's prerender with its
    // error; otherwise the page has no static paths.
    if (
      route?.module &&
      !shouldCallPagesStaticPathsForBuild(
        route.module,
        await options.loadPagesAppComponent?.(),
        patternToNextFormat(route.pattern),
        route.isDynamic !== false,
      )
    ) {
      return jsonNullResponse();
    }
    // Without the export the page has no static paths. Any other value is
    // called, as `next build` does, so one that isn't a function fails.
    const getStaticPaths = route?.module?.getStaticPaths;
    if (!getStaticPaths) {
      return jsonNullResponse();
    }

    const locales = parseLocales(url.searchParams.get("locales"));
    const defaultLocale = url.searchParams.get("defaultLocale") ?? "";
    const result = await runOutsideWorkStoreScope(() =>
      callPagesStaticPaths(getStaticPaths, { locales, defaultLocale }),
    );
    return jsonResponse(staticPathsToJson(result));
  } catch (error) {
    return jsonResponse(prerenderEndpointErrorBody(error), 500);
  }
}

function isEnabled(options: HandleAppPrerenderEndpointOptions): boolean {
  return options.isPrerenderEnabled?.() ?? false;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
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
  // Keep the module whatever its exports are: the endpoint validates them as
  // `next build` does, and fails the route for an invalid `getStaticPaths`.
  return value.module === undefined || isPlainObject(value.module);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

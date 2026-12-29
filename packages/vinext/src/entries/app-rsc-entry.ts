/**
 * App Router RSC entry generator.
 *
 * Generates the virtual RSC entry module for the App Router.
 * The RSC entry does route matching and renders the component tree,
 * then delegates to the SSR entry for HTML generation.
 *
 * Previously housed in server/app-dev-server.ts.
 */
import fs from "node:fs";
import { buildAppRscManifestCode, type AppRootSegmentPaths } from "./app-rsc-manifest.js";
import { resolveEntryPath } from "./runtime-entry-module.js";
import { VIRTUAL_USE_CACHE_MEMORY_SIZE } from "./use-cache-memory-size-module.js";
import { toSlash } from "pathslash";
import { classifyAppPageRouteStaticEligibility } from "../build/app-page-static-eligibility.js";
import {
  DRAFT_MODE_SECRET_REFERENCE,
  PRERENDER_SECRET_REFERENCE,
} from "../build/build-values-module.js";
import { extractExportConstString, getAppRouteRenderEntryPath } from "../build/report.js";
import type {
  NextHeader,
  NextI18nConfig,
  NextRedirect,
  NextRewrite,
  PrefetchInliningConfig,
} from "../config/next-config.js";
import type { ImageConfig } from "../server/image-optimization.js";
import { appRouteHasMainTreeLoadingBoundary, type AppRoute } from "../routing/app-router.js";
import { collectNestedParallelSlotFiles } from "../routing/app-route-graph.js";
import { routePatternParts } from "../routing/route-pattern.js";
import { generateDevOriginCheckCode } from "../server/dev-origin-check.js";
import { safeJsonStringify } from "../server/html.js";
import type { MetadataFileRoute } from "../server/metadata-routes.js";
import { isProxyFile } from "../server/middleware.js";
import { DEFAULT_DEVICE_SIZES, DEFAULT_IMAGE_SIZES } from "../server/image-optimization.js";
import { ACTION_OWNER_MANIFEST_ID } from "../plugins/action-owner-manifest.js";
import { DEV_FONT_OWNERS_ID, FONT_OWNER_MANIFEST_ID } from "../plugins/font-owner-manifest.js";

const DEFAULT_EXPIRE_TIME = 31_536_000;
const DEFAULT_REACT_MAX_HEADERS_LENGTH = 6000;

// Pre-computed absolute paths for generated-code imports. The virtual RSC
// entry can't use relative imports (it has no real file location), so we
// resolve these at code-generation time and embed them as absolute paths.
const middlewareRequestHeadersPath = resolveEntryPath(
  "../utils/middleware-request-headers.js",
  import.meta.url,
);
const appRouteHandlerDispatchPath = resolveEntryPath(
  "../server/app-route-handler-dispatch.js",
  import.meta.url,
);
const appRouteRequestBuiltInsPath = resolveEntryPath(
  "../server/app-route-request-built-ins.js",
  import.meta.url,
);
const appRouteHandlerResponsePath = resolveEntryPath(
  "../server/app-route-handler-response.js",
  import.meta.url,
);
const appRouteHandlerMiddlewareContextPath = resolveEntryPath(
  "../server/app-route-handler-middleware-context.js",
  import.meta.url,
);
const appServerActionExecutionPath = resolveEntryPath(
  "../server/app-server-action-execution.js",
  import.meta.url,
);
const serverReferenceLoaderPath = resolveEntryPath(
  "../server/server-reference-loader.js",
  import.meta.url,
);
const appActionForwardingPath = resolveEntryPath(
  "../server/app-action-forwarding.js",
  import.meta.url,
);
const appMiddlewarePath = resolveEntryPath("../server/app-middleware.js", import.meta.url);
const metadataRouteResponsePath = resolveEntryPath(
  "../server/metadata-route-response.js",
  import.meta.url,
);
const appRscErrorsPath = resolveEntryPath("../server/app-rsc-errors.js", import.meta.url);
const appPageExecutionPath = resolveEntryPath("../server/app-page-execution.js", import.meta.url);
const appFallbackRendererPath = resolveEntryPath(
  "../server/app-fallback-renderer.js",
  import.meta.url,
);
const appElementsPath = resolveEntryPath("../server/app-elements.js", import.meta.url);
const appPageRouteWiringPath = resolveEntryPath(
  "../server/app-page-route-wiring.js",
  import.meta.url,
);
const appPageDispatchPath = resolveEntryPath("../server/app-page-dispatch.js", import.meta.url);
const appPagePprRuntimePath = resolveEntryPath(
  "../server/app-page-ppr-runtime.js",
  import.meta.url,
);
const fileBasedMetadataPath = resolveEntryPath("../server/file-based-metadata.js", import.meta.url);
const appPageRequestPath = resolveEntryPath("../server/app-page-request.js", import.meta.url);
const appSegmentConfigPath = resolveEntryPath("../server/app-segment-config.js", import.meta.url);
const appRscRouteMatchingPath = resolveEntryPath(
  "../server/app-rsc-route-matching.js",
  import.meta.url,
);
const appRscResponseStagePath = resolveEntryPath(
  "../server/app-rsc-response-stage.js",
  import.meta.url,
);
const rscRenderStreamPath = resolveEntryPath("../server/rsc-render-stream.js", import.meta.url);
const appClientReferenceManifestPath = resolveEntryPath(
  "../server/app-client-reference-manifest.js",
  import.meta.url,
);
const isrCachePath = resolveEntryPath("../server/isr-cache.js", import.meta.url);
const thenableParamsShimPath = resolveEntryPath("../shims/thenable-params.js", import.meta.url);
const appPageElementBuilderPath = resolveEntryPath(
  "../server/app-page-element-builder.js",
  import.meta.url,
);
const instrumentationRuntimePath = resolveEntryPath(
  "../server/instrumentation-runtime.js",
  import.meta.url,
);
const isolateSharedPromisePath = resolveEntryPath(
  "../server/isolate-shared-promise.js",
  import.meta.url,
);
const appRscErrorHandlerPath = resolveEntryPath(
  "../server/app-rsc-error-handler.js",
  import.meta.url,
);
const appRequestContextPath = resolveEntryPath("../server/app-request-context.js", import.meta.url);
const appRequestStageContextPath = resolveEntryPath(
  "../server/app-request-stage-context.js",
  import.meta.url,
);
const appRequestStageDispatchPath = resolveEntryPath(
  "../server/app-request-stage-dispatch.js",
  import.meta.url,
);
const appRouteModuleLoaderPath = resolveEntryPath(
  "../server/app-route-module-loader.js",
  import.meta.url,
);
const appPrerenderStaticParamsPath = resolveEntryPath(
  "../server/app-prerender-static-params.js",
  import.meta.url,
);
const seedCachePath = resolveEntryPath("../server/seed-cache.js", import.meta.url);
const pregeneratedConcretePathsPath = resolveEntryPath(
  "../server/pregenerated-concrete-paths.js",
  import.meta.url,
);
const appHookWarningSuppressionPath = resolveEntryPath(
  "../server/app-hook-warning-suppression.js",
  import.meta.url,
);
const serverGlobalsPath = resolveEntryPath("../server/server-globals.js", import.meta.url);
const appPagesBridgePath = resolveEntryPath("../server/app-pages-bridge.js", import.meta.url);
const routePatternPath = resolveEntryPath("../routing/route-pattern.js", import.meta.url);

/**
 * Resolved config options relevant to App Router request handling.
 * Passed from the Vite plugin where the full next.config.js is loaded.
 */
type AppRouterConfig = {
  /** The project root, which build issues name app files relative to. */
  projectRoot?: string;
  /** Register the application's direct OpenTelemetry ESM loader in Node builds. */
  nodeOpenTelemetryLoader?: boolean;
  actionOwners?: Record<string, string[]> | null;
  /**
   * Read each render's font owners from the dev module graph rather than the
   * build's route font manifest.
   */
  devFontOwners?: boolean;
  redirects?: NextRedirect[];
  rewrites?: {
    beforeFiles: NextRewrite[];
    afterFiles: NextRewrite[];
    fallback: NextRewrite[];
  };
  headers?: NextHeader[];
  /** Extra origins allowed for server action CSRF checks (from experimental.serverActions.allowedOrigins). */
  allowedOrigins?: string[];
  /** Extra origins allowed for dev server access (from allowedDevOrigins). */
  allowedDevOrigins?: string[];
  /** Body size limit for server actions in bytes (from experimental.serverActions.bodySizeLimit). */
  bodySizeLimit?: number;
  /** Verbatim body size limit config value (e.g. "2mb") for the "Body exceeded {limit} limit" error. */
  bodySizeLimitLabel?: string;
  /** Serialized next.config htmlLimitedBots regexp source. */
  htmlLimitedBots?: string;
  /**
   * Allow-list of keys (from `experimental.clientTraceMetadata`) to surface
   * from the active OpenTelemetry context as `<meta>` tags in the SSR head.
   * Undefined or empty disables emission entirely.
   */
  clientTraceMetadata?: string[] | undefined;
  /**
   * Resolved `assetPrefix` from next.config. Empty string when unset.
   * Embedded in the generated entry so the App Router prod-server reads
   * it from the imported module instead of a sidecar JSON file —
   * matches how the Pages Router entry exposes `vinextConfig.assetPrefix`.
   *
   * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/assetPrefix
   */
  assetPrefix?: string;
  /** CORS mode for framework-managed assets from next.config. */
  crossOrigin?: "anonymous" | "use-credentials";
  /** Route-level expire fallback in seconds for ISR entries with numeric revalidate. */
  expireTime?: number;
  /**
   * Maximum total length (in characters) of the preload `Link` header emitted
   * during App Router SSR. `0` disables emission. Defaults to 6000.
   */
  reactMaxHeadersLength?: number;
  /** Maximum in-memory cache size in bytes. 0 disables the default memory cache. */
  cacheMaxMemorySize?: number;
  /** Inline app CSS into production HTML (from experimental.inlineCss). */
  inlineCss?: boolean;
  /** Enable standalone route-miss 404 handling (from experimental.globalNotFound). */
  globalNotFound?: boolean;
  /** Load forbidden and unauthorized files (from experimental.authInterrupts). */
  authInterrupts?: boolean;
  /** Enables Next.js Cache Components semantics for App Router document HTML. */
  cacheComponents?: boolean;
  /** Reads an MDX source's ESM exports, as the prerender listing does. */
  readMdxEsm?: ((source: string) => string) | null;
  /** Resolved `experimental.prefetchInlining` thresholds. */
  prefetchInlining?: PrefetchInliningConfig;
  /** Whether the RSC build discovered any server references. Defaults to true. */
  hasServerActions?: boolean;
  /** Internationalization routing config for middleware matcher locale handling. */
  i18n?: NextI18nConfig | null;
  imageConfig?: ImageConfig;
  /**
   * Absolute path to `app/global-not-found.{tsx,ts,js,jsx}` when present.
   * When provided, route-miss 404s render this module standalone (it owns its
   * own `<html>` and `<body>`) instead of wrapping the regular `not-found.tsx`
   * boundary inside the root layout. Mirrors Next.js 16's
   * `experimental.globalNotFound` behavior.
   * @see https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/global-not-found
   */
  globalNotFoundPath?: string | null;
  /** Absolute path to `app/not-found.{tsx,ts,js,jsx}` when present. */
  appNotFoundPath?: string | null;
  /** The app directory's own error, loading, forbidden and unauthorized files. */
  appRootSegmentPaths?: AppRootSegmentPaths | null;
  /**
   * When true, the project has a `pages/` directory alongside the App Router.
   * The generated RSC entry exposes `/__vinext/prerender/pages-static-paths`
   * so `prerenderPages` can call `getStaticPaths` via `wrangler unstable_startWorker`
   * in CF Workers builds. `pageRoutes` is loaded from the SSR environment via
   * `import("./ssr/index.js")`, which re-exports it from
   * `virtual:vinext-server-entry` when this flag is set.
   */
  hasPagesDir?: boolean;
  /** Exact public/ file routes, using normalized leading-slash pathnames. */
  publicFiles?: string[];
  /** next.config `skipProxyUrlNormalize`. */
  skipProxyUrlNormalize?: boolean;
  /** next.config `skipTrailingSlashRedirect`. */
  skipTrailingSlashRedirect?: boolean;
  /** Dev-only key authenticating the hybrid Pages handler's forwarded middleware context. */
  devForwardedMiddlewareContextKey?: string;
};

function createSegmentSourceReader(): (filePath: string | null | undefined) => string | null {
  const sourceCache = new Map<string, string | null>();
  return (filePath) => {
    if (!filePath) return null;
    let source = sourceCache.get(filePath);
    if (source === undefined) {
      try {
        source = fs.readFileSync(filePath, "utf8");
      } catch {
        source = null;
      }
      sourceCache.set(filePath, source);
    }
    return source;
  };
}

/** Segment config files of the tree a direct request to a page route renders. */
function appPageSegmentConfigPaths(route: AppRoute): (string | null | undefined)[] {
  return [
    ...route.layouts,
    route.pagePath,
    ...route.parallelSlots.flatMap((slot) => [
      slot.layoutPath,
      ...(slot.configLayoutPaths ?? []),
      slot.pagePath ?? slot.defaultPath,
      ...collectNestedParallelSlotFiles(slot.nestedSlots),
    ]),
  ];
}

/**
 * Patterns of the static App pages that may answer a request whose raw
 * pathname reaches a dynamic sibling but whose segment-decoded pathname names
 * them, so `/%61` and `/caf%C3%A9` can render `/a` and `/café` rather than
 * `/[slug]`.
 *
 * Next.js serves those requests from the response cached under the decoded
 * pathname, which exists only for a page it prerendered. The prerender listing
 * classifies those: a page whose effective segment config renders it
 * dynamically (`dynamic = "force-dynamic"`, `revalidate = 0` or the edge
 * runtime on any segment) and a Route Handler have no such entry, so the
 * dynamic sibling renders. So does a page whose sources can't be read here;
 * its sibling's render stays out of the shared caches. A cacheComponents
 * build lists every page route, as the prerender listing does. Segment config
 * can't tell a page that reads request data, so the matcher renders the page
 * for another spelling (`/%61dmin`) only once the build recorded the decoded
 * pathname's prerender; the browser's own spelling needs none.
 */
function buildAppDecodedPathnamePatterns(
  routes: AppRoute[],
  config: AppRouterConfig | undefined,
): string[] {
  const isPrerenderedPage = (route: AppRoute): boolean => {
    if (config?.cacheComponents) return true;
    try {
      return (
        classifyAppPageRouteStaticEligibility(route, config?.readMdxEsm ?? null) === "eligible"
      );
    } catch {
      return false;
    }
  };
  return routes
    .filter(
      (route) =>
        !route.isDynamic &&
        !route.routePath &&
        getAppRouteRenderEntryPath(route) !== null &&
        isPrerenderedPage(route),
    )
    .map((route) => route.pattern);
}

type ForcesDynamic = (filePath: string | null | undefined) => boolean;

function createForcesDynamicReader(readSource = createSegmentSourceReader()): ForcesDynamic {
  return (filePath) => {
    const source = readSource(filePath);
    return source !== null && extractExportConstString(source, "dynamic") === "force-dynamic";
  };
}

/** Whether a direct request to the route renders a `dynamic = "force-dynamic"` tree. */
function directRequestForcesDynamic(route: AppRoute, forcesDynamic: ForcesDynamic): boolean {
  return route.routePath
    ? forcesDynamic(route.routePath)
    : appPageSegmentConfigPaths(route).some(forcesDynamic);
}

type AppRouteSlot = AppRoute["parallelSlots"][number];
type AppRouteIntercept = AppRoute["siblingIntercepts"][number];

/**
 * Whether the render of an intercept takes a `dynamic = "force-dynamic"` file.
 * Next.js renders it as the intercepting route's own app path, so these are
 * the files `resolveAppPageInterceptSegmentConfig` reads for it: the owner's
 * layouts, the intercepted slot's layout, the intercept's layouts and page,
 * the slots of the intercept's own layouts, and the other slots of the
 * owner's layouts. The source route's page is not
 * among them. The owner's `default` and the other slots' defaults only take
 * part when the request renders the intercepting route whole; they are read
 * either way. The other slots' nested slots render only when it isn't
 * rendered whole (see resolveAppPageInterceptSegmentConfig), so
 * `withNestedSlots: false` gives the flag for a whole render.
 */
function interceptForcesDynamic(
  route: AppRoute,
  intercept: AppRouteIntercept,
  slot: AppRouteSlot | null,
  forcesDynamic: ForcesDynamic,
  withNestedSlots = true,
): boolean {
  const ownerPosition = slot
    ? (slot.ownerTreePosition ??
      route.layoutTreePositions[slot.layoutIndex] ??
      route.routeSegments.length)
    : intercept.sourcePageSegments
      ? intercept.sourcePageSegments.length - (intercept.branchSegments ?? []).length
      : route.routeSegments.length;
  const ownerLayouts = route.layouts.filter(
    (_, index) => (route.layoutTreePositions[index] ?? 0) <= ownerPosition,
  );
  const otherSlots = route.parallelSlots.filter(
    (other) =>
      other !== slot &&
      (other.ownerTreePosition ?? route.layoutTreePositions[other.layoutIndex] ?? 0) <=
        ownerPosition,
  );
  return [
    ...ownerLayouts,
    slot?.layoutPath,
    ...intercept.layoutPaths,
    intercept.pagePath,
    // The intercepting route's own layouts render their slots.
    ...collectNestedParallelSlotFiles(intercept.branchSlots?.nestedSlots),
    ...(slot ? [intercept.ownerDefaultPath] : []),
    ...otherSlots.flatMap((other) => {
      const nestedSlots = withNestedSlots ? other.nestedSlots : undefined;
      return [
        ...(other.pagePath
          ? [other.layoutPath, ...(other.configLayoutPaths ?? []), other.pagePath]
          : nestedSlots?.length
            ? [other.layoutPath]
            : []),
        other.defaultPath,
        ...collectNestedParallelSlotFiles(nestedSlots),
      ];
    }),
  ].some(forcesDynamic);
}

/**
 * Whether the route's layouts, or its parallel slots, take a
 * `dynamic = "force-dynamic"` file. A sibling intercept whose owner only
 * stands in for its marker directory renders in this route's place, with all
 * of them around it.
 */
function layoutTreeForcesDynamic(route: AppRoute, forcesDynamic: ForcesDynamic): boolean {
  return [
    ...route.layouts,
    ...route.parallelSlots.flatMap((slot) => [
      ...(slot.pagePath
        ? [slot.layoutPath, ...(slot.configLayoutPaths ?? []), slot.pagePath]
        : slot.nestedSlots?.length
          ? [slot.layoutPath]
          : []),
      slot.defaultPath,
      ...collectNestedParallelSlotFiles(slot.nestedSlots),
    ]),
  ].some(forcesDynamic);
}

function buildAppRequestRouteMetadata(routes: AppRoute[]): unknown[] {
  const readSource = createSegmentSourceReader();
  const forcesDynamic = createForcesDynamicReader(readSource);
  // The request stage never loads a Route Handler module. Next.js reads its
  // runtime statically too, and config headers meet an edge handler's headers
  // differently.
  const routeHandlerMetadata = (filePath: string) => {
    const source = readSource(filePath);
    const runtime = source === null ? null : extractExportConstString(source, "runtime");
    return runtime ? { runtime } : true;
  };

  return routes.map((route) => ({
    canUseCanonicalLoadingShell: appRouteHasMainTreeLoadingBoundary(route),
    // Next.js rewrites an intercepted request to the intercepting route's own
    // app path, which collects segment config from its own tree. So an
    // interceptor's config applies only to the render it intercepts (its
    // `forceDynamic` below), never to a direct request to this route.
    forceDynamic: directRequestForcesDynamic(route, forcesDynamic),
    // A sibling intercept whose owner only stands in for its marker directory
    // renders from the concrete source route, under that route's layouts and
    // slots.
    layoutTreeForceDynamic: layoutTreeForcesDynamic(route, forcesDynamic),
    ids: route.ids ?? null,
    pattern: route.pattern,
    patternParts: route.patternParts,
    isDynamic: route.isDynamic,
    params: route.params,
    rootParamNames: route.rootParamNames ?? [],
    page: route.pagePath ? true : null,
    routeHandler: route.routePath ? routeHandlerMetadata(route.routePath) : null,
    routeSegments: route.routeSegments,
    layouts: [],
    layoutTreePositions: [],
    slots: Object.fromEntries(
      route.parallelSlots.map((slot) => [
        slot.key,
        {
          id: slot.id ?? null,
          name: slot.name,
          // useParams() merges an active slot's pattern params, so the request
          // stage composes them too. It never loads slot modules: a marker
          // stands in for each lazy loader.
          __loadPage: slot.pagePath ? true : null,
          __loadDefault: slot.defaultPath ? true : null,
          slotPatternParts: slot.slotPatternParts ?? null,
          slotParamNames: slot.slotParamNames ?? null,
          intercepts: slot.interceptingRoutes.map((intercept) => ({
            forceDynamic: interceptForcesDynamic(route, intercept, slot, forcesDynamic),
            wholeRouteForceDynamic: interceptForcesDynamic(
              route,
              intercept,
              slot,
              forcesDynamic,
              false,
            ),
            id: intercept.id ?? null,
            targetPattern: intercept.targetPattern,
            sourceMatchPattern: intercept.sourceMatchPattern,
            sourcePageSegments: intercept.sourcePageSegments,
            interceptLayouts: [],
            interceptLayoutSegments: intercept.layoutSegments ?? [],
            interceptBranchSegments: intercept.branchSegments ?? [],
            interceptLoadings: [],
            interceptLoadingTreePositions: intercept.loadingTreePositions ?? [],
            interceptNotFounds: [],
            interceptNotFoundTreePositions: intercept.notFoundTreePositions ?? [],
            interceptNotFoundBranchSegments:
              intercept.notFoundBranchSegments ?? intercept.branchSegments ?? [],
            page: null,
            notFound: null,
            notFoundTreePosition: intercept.notFoundTreePosition ?? null,
            interceptForbiddens: [],
            interceptForbiddenTreePositions: intercept.forbiddenTreePositions ?? [],
            interceptUnauthorizeds: [],
            interceptUnauthorizedTreePositions: intercept.unauthorizedTreePositions ?? [],
            interceptErrors: [],
            interceptErrorTreePositions: intercept.errorTreePositions ?? [],
            params: intercept.params,
          })),
        },
      ]),
    ),
    siblingIntercepts: route.siblingIntercepts.map((intercept) => ({
      forceDynamic: interceptForcesDynamic(route, intercept, null, forcesDynamic),
      // The intercepting route's own layouts render their slots.
      branchForceDynamic: [
        ...intercept.layoutPaths,
        intercept.pagePath,
        ...collectNestedParallelSlotFiles(intercept.branchSlots?.nestedSlots),
      ].some(forcesDynamic),
      id: intercept.id ?? null,
      targetPattern: intercept.targetPattern,
      sourceMatchPattern: intercept.sourceMatchPattern,
      sourcePageSegments: intercept.sourcePageSegments,
      slotId: intercept.slotId ?? null,
      interceptLayouts: [],
      interceptLayoutSegments: intercept.layoutSegments ?? [],
      interceptBranchSegments: intercept.branchSegments ?? [],
      interceptLoadings: [],
      interceptLoadingTreePositions: intercept.loadingTreePositions ?? [],
      interceptNotFounds: [],
      interceptNotFoundTreePositions: intercept.notFoundTreePositions ?? [],
      interceptNotFoundBranchSegments:
        intercept.notFoundBranchSegments ?? intercept.branchSegments ?? [],
      page: null,
      notFound: null,
      notFoundTreePosition: intercept.notFoundTreePosition ?? null,
      interceptForbiddens: [],
      interceptForbiddenTreePositions: intercept.forbiddenTreePositions ?? [],
      interceptUnauthorizeds: [],
      interceptUnauthorizedTreePositions: intercept.unauthorizedTreePositions ?? [],
      interceptErrors: [],
      interceptErrorTreePositions: intercept.errorTreePositions ?? [],
      params: intercept.params,
    })),
  }));
}

/**
 * Register the build-time route facts `revalidatePath()` uses to skip CDN
 * purges for force-dynamic routes. A Pages Router can serve the same paths
 * without those facts, so mixed apps always purge.
 */
function generateCdnPurgeRoutesRegistration(
  routes: AppRoute[],
  metadataRoutes: MetadataFileRoute[] | undefined,
  config: AppRouterConfig | undefined,
): string {
  if (config?.hasPagesDir) return "";
  const forcesDynamic = createForcesDynamicReader();
  const purgeRoutes = {
    metadataRoutes: (metadataRoutes ?? []).map((route) => ({
      patternParts: route.patternParts ?? null,
      routeSegments: route.routeSegments ?? [],
      servedUrl: route.servedUrl,
    })),
    routes: routes.map((route) => ({
      forceDynamic: directRequestForcesDynamic(route, forcesDynamic),
      patternParts: route.patternParts,
      routeSegments: route.routeSegments,
    })),
  };
  return `import { registerCdnPurgeRoutes as __registerCdnPurgeRoutes } from "vinext/shims/cdn-purge-routes";
__registerCdnPurgeRoutes(${JSON.stringify(purgeRoutes)});`;
}

/** Generate the module-free App request stage used by multi-stage Worker outputs. */
export function generateAppRequestRscEntry(
  _appDir: string,
  routes: AppRoute[],
  middlewarePath?: string | null,
  metadataRoutes?: MetadataFileRoute[],
  _globalErrorPath?: string | null,
  basePath?: string,
  trailingSlash?: boolean,
  config?: AppRouterConfig,
  instrumentationPath?: string | null,
): string {
  const bp = basePath ?? "";
  const ts = trailingSlash ?? false;
  const hasPagesDir = config?.hasPagesDir ?? false;
  const requestRoutes = buildAppRequestRouteMetadata(routes);
  const metadataRouteMatchers = (metadataRoutes ?? []).map((route) => ({
    isDynamic: route.isDynamic,
    patternParts:
      route.patternParts ??
      (route.servedUrl.includes("[") ? routePatternParts(route.servedUrl) : null),
    servedUrl: route.servedUrl,
    type: route.type,
  }));

  return `
import ${JSON.stringify(serverGlobalsPath)};
// Sizes plain "use cache" memory before middleware or instrumentation evaluates.
import ${JSON.stringify(VIRTUAL_USE_CACHE_MEMORY_SIZE)};
import { createAppRscRequestHandler } from "vinext/server/app-rsc-handler";
import __cacheabilityRequestProjection from "virtual:vinext-cacheability-request-projection";
import { createAppRscRouteMatcher as __createAppRscRouteMatcher } from ${JSON.stringify(appRscRouteMatchingPath)};
import { dispatchAppRequestStage as __dispatchAppRequestStage } from ${JSON.stringify(appRequestStageDispatchPath)};
import { registerConfiguredCacheAdapters as __registerConfiguredCacheAdapters } from "virtual:vinext-cdn-cache-adapter";
import { clearAppRequestStageContext as __clearRequestContext, setAppRequestStageNavigationContext as setNavigationContext } from ${JSON.stringify(appRequestStageContextPath)};
import { matchRoutePattern as __matchRoutePattern } from ${JSON.stringify(routePatternPath)};
import { initPregeneratedPathsFromGlobals as __initPregeneratedPathsFromGlobals } from ${JSON.stringify(pregeneratedConcretePathsPath)};
import "virtual:vinext-pregenerated-concrete-paths";
import __pagesClientAssets from "virtual:vinext-pages-client-assets";
${middlewarePath ? `import { applyAppMiddleware as __applyAppMiddleware } from ${JSON.stringify(appMiddlewarePath)};` : ""}
${
  instrumentationPath
    ? `import * as _instrumentation from ${JSON.stringify(toSlash(instrumentationPath))};
import { ensureInstrumentationRegistered as __ensureInstrumentationRegistered } from ${JSON.stringify(instrumentationRuntimePath)};
import { shareIsolatePromise as __shareIsolatePromise } from ${JSON.stringify(isolateSharedPromisePath)};
let __applicationInitialization;
async function __initializeApplication() {
  await __ensureInstrumentationRegistered(_instrumentation, ${JSON.stringify(toSlash(instrumentationPath))});
  ${middlewarePath ? `middlewareModule = await import(${JSON.stringify(toSlash(middlewarePath))});` : ""}
}
export function __ensureInstrumentation(ctx) {
  return __applicationInitialization ??= __shareIsolatePromise(__initializeApplication(), ctx);
}`
    : "export function __ensureInstrumentation() {}"
}
${
  middlewarePath
    ? instrumentationPath
      ? "let middlewareModule;"
      : `import * as middlewareModule from ${JSON.stringify(toSlash(middlewarePath))};`
    : ""
}
${
  hasPagesDir
    ? `import { getDraftModeCookieHeader } from "next/headers";
import * as __pagesRequestEntry from "virtual:vinext-pages-request-entry";
import { matchPagesFallbackRoute as __matchPagesFallbackRoute, renderPagesFallback as __renderPagesFallback } from ${JSON.stringify(appPagesBridgePath)};
import { buildRequestHeadersFromMiddlewareResponse as __buildRequestHeadersFromMiddlewareResponse } from ${JSON.stringify(middlewareRequestHeadersPath)};
import { applyRouteHandlerMiddlewareContext as __applyRouteHandlerMiddlewareContext } from ${JSON.stringify(appRouteHandlerMiddlewareContextPath)};`
    : ""
}

${
  hasPagesDir
    ? `export function __ensureHybridPagesApplication(ctx) {
  return __pagesRequestEntry.__ensureInstrumentation?.(ctx);
}`
    : "export function __ensureHybridPagesApplication() {}"
}

const __basePath = ${JSON.stringify(bp)};
const __trailingSlash = ${JSON.stringify(ts)};
const __draftModeSecret = ${DRAFT_MODE_SECRET_REFERENCE} ?? "";
export const __prerenderSecret = ${PRERENDER_SECRET_REFERENCE} ?? "";
export const __assetPrefix = ${JSON.stringify(config?.assetPrefix ?? "")};
export const __crossOrigin = ${JSON.stringify(config?.crossOrigin ?? "")};
export { __basePath };
export const __imageAllowedWidths = ${JSON.stringify([
    ...(config?.imageConfig?.deviceSizes ?? DEFAULT_DEVICE_SIZES),
    ...(config?.imageConfig?.imageSizes ?? DEFAULT_IMAGE_SIZES),
  ])};
export const __imageConfig = ${JSON.stringify({
    qualities: config?.imageConfig?.qualities,
    localPatterns: config?.imageConfig?.localPatterns,
    dangerouslyAllowSVG: config?.imageConfig?.dangerouslyAllowSVG,
    dangerouslyAllowLocalIP: config?.imageConfig?.dangerouslyAllowLocalIP,
    contentDispositionType: config?.imageConfig?.contentDispositionType,
    contentSecurityPolicy: config?.imageConfig?.contentSecurityPolicy,
    minimumCacheTTL: config?.imageConfig?.minimumCacheTTL,
    maximumResponseBody: config?.imageConfig?.maximumResponseBody,
    maximumRedirects: config?.imageConfig?.maximumRedirects,
  })};
export const __clientBuildFiles = __pagesClientAssets.clientBuildFiles ?? [];
// The matcher reads recorded prerenders, and this stage can run without the
// response entry that also loads them.
__initPregeneratedPathsFromGlobals();
const __routes = ${JSON.stringify(requestRoutes)};
const __routeMatcher = __createAppRscRouteMatcher(__routes, ${JSON.stringify(buildAppDecodedPathnamePatterns(routes, config))});
const __metadataRouteMatchers = ${JSON.stringify(metadataRouteMatchers)};
${generateCdnPurgeRoutesRegistration(routes, metadataRoutes, config)}

function matchRoute(pathname, excludedPatterns) { return __routeMatcher.matchRoute(pathname, excludedPatterns); }
function matchRequestRoute(pathname, excludedPatterns) { return __routeMatcher.matchRequestRoute(pathname, excludedPatterns); }
function matchRawRequestRoute(pathname, excludedPatterns) { return __routeMatcher.matchRawRequestRoute(pathname, excludedPatterns); }
function hasInterceptionId(interceptionId) { return __routeMatcher.hasInterceptionId(interceptionId); }
function __isMetadataPath(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  return __metadataRouteMatchers.some((route) => {
    const matchesBase = route.patternParts
      ? __matchRoutePattern(parts, route.patternParts) !== null
      : pathname === route.servedUrl;
    if (matchesBase) return true;
    if (!route.isDynamic) return false;
    if (route.type === "sitemap") {
      const prefix = route.servedUrl.slice(0, -4);
      const id = pathname.startsWith(prefix + "/") && pathname.endsWith(".xml")
        ? pathname.slice(prefix.length + 1, -4)
        : "";
      return id !== "" && !id.includes("/");
    }
    if (
      route.type === "icon" ||
      route.type === "apple-icon" ||
      route.type === "opengraph-image" ||
      route.type === "twitter-image"
    ) {
      return route.patternParts
        ? parts.length > 0 && __matchRoutePattern(parts.slice(0, -1), route.patternParts) !== null
        : pathname.startsWith(route.servedUrl + "/") &&
            !pathname.slice(route.servedUrl.length + 1).includes("/");
    }
    return false;
  });
}
${generateDevOriginCheckCode(config?.allowedDevOrigins)}

const __requestHandler = createAppRscRequestHandler({
  assetPrefix: __assetPrefix,
  basePath: __basePath,
  buildId: process.env.__VINEXT_BUILD_ID ?? null,
  cacheabilityRequestProjection: __cacheabilityRequestProjection,
  clearRequestContext: __clearRequestContext,
  configHeaders: ${JSON.stringify(config?.headers ?? [])},
  configRedirects: ${JSON.stringify(config?.redirects ?? [])},
  configRewrites: ${JSON.stringify(config?.rewrites ?? { beforeFiles: [], afterFiles: [], fallback: [] })},
  draftModeSecret: __draftModeSecret,
  devForwardedMiddlewareContextKey: ${JSON.stringify(config?.devForwardedMiddlewareContextKey ?? null)},
  dispatchMatchedPage() { throw new Error("App request stage attempted to render a page inline"); },
  dispatchMatchedRouteHandler() { throw new Error("App request stage attempted to render a route handler inline"); },
  ${instrumentationPath ? "ensureInstrumentation(ctx) { return __ensureInstrumentation(ctx); }," : ""}
  i18nConfig: ${JSON.stringify(config?.i18n ?? null)},
  imageConfig: ${JSON.stringify(config?.imageConfig)},
  isMetadataRoute: __isMetadataPath,
  metadataRouteAnswersPath: __isMetadataPath,
  isDev: process.env.NODE_ENV !== "production",
  hasInterceptionId,
  matchRoute,
  matchRequestRoute,
  matchRawRequestRoute,
  matchInterceptRoute(pathname, sourcePathname, interceptionId, acceptsSourceWithoutSlot) {
    const intercept = __routeMatcher.findIntercept(pathname, sourcePathname, interceptionId, acceptsSourceWithoutSlot);
    if (!intercept) return null;
    const route = __routes[intercept.sourceRouteIndex];
    const authorizationRoute = __routes[intercept.authorizationSourceRouteIndex];
    if (!route || !authorizationRoute) return null;
    const pickParams = (targetRoute, source) => {
      const params = Object.create(null);
      for (const name of targetRoute.params) {
        if (Object.prototype.hasOwnProperty.call(source, name)) params[name] = source[name];
      }
      return params;
    };
    return {
      authorizationParams: pickParams(authorizationRoute, intercept.authorizationSourceParams),
      authorizationRoute,
      interceptionSourceIsConcrete: intercept.sourceRouteIsConcrete,
      interceptionRendersRootOwnerFromRouteMiss: intercept.rendersRootOwnerFromRouteMiss,
      interceptionSourceLacksSlot: intercept.sourceRouteLacksSlot,
      interceptionRendersWholeInterceptingRoute: intercept.rendersWholeInterceptingRoute,
      interceptionRendersTargetLayouts: intercept.rendersTargetLayouts,
      interceptionRawRendersTargetLayouts: intercept.rawRendersTargetLayouts,
      interceptionForceDynamic: intercept.forceDynamic === true,
      route,
      params: pickParams(route, intercept.sourceMatchedParams),
    };
  },
  ${
    middlewarePath
      ? `runMiddleware({ cleanPathname, context, externalRewriteRequest, hadBasePath, isDataRequest, middlewareRequest, proxyExternalRewrite, request, restoreLocaleRootTrailingSlash, validateExternalRewriteRequest }) {
    return __applyAppMiddleware({
      basePath: __basePath,
      cleanPathname,
      context,
      externalRewriteRequest,
      hadBasePath,
      filePath: ${JSON.stringify(toSlash(middlewarePath))},
      i18nConfig: ${JSON.stringify(config?.i18n ?? null)},
      isDataRequest,
      isProxy: ${JSON.stringify(isProxyFile(middlewarePath))},
      middlewareRequest,
      module: middlewareModule,
      proxyExternalRewrite,
      request,
      restoreLocaleRootTrailingSlash,
      skipTrailingSlashRedirect: ${JSON.stringify(config?.skipTrailingSlashRedirect ?? false)},
      trailingSlash: __trailingSlash,
      validateExternalRewriteRequest,
    });
  },`
      : ""
  }
  publicFiles: new Set(${JSON.stringify(config?.publicFiles ?? [])}),
  registerCacheAdapters: __registerConfiguredCacheAdapters,
  renderNotFound: async () => null,
  ${
    hasPagesDir
      ? `matchPagesRoute(pathname, request, noFallbackRoutes) {
    return __matchPagesFallbackRoute(__pagesRequestEntry, pathname, request, noFallbackRoutes);
  },
  async renderPagesFallback({ allowRscDocumentFallback, appRouteMatch, discardsDynamicPageRender, dispatchPagesResponseStage, initialResponseHeaders, isDataRequest, isRscRequest, matchKind, middlewareContext, noFallbackRoutes, pathname, pagesDataRequest, request, requestBasePath, returnNoFallbackRejection, sharedAcrossHosts, url }) {
    return __renderPagesFallback(
      { allowRscDocumentFallback, appRouteMatch, discardsDynamicPageRender, initialResponseHeaders, isDataRequest, isRscRequest, matchKind, middlewareContext, noFallbackRoutes, pathname, pagesDataRequest, request, requestBasePath, returnNoFallbackRejection, sharedAcrossHosts, url },
      {
        async loadPagesEntry() {
          if (!dispatchPagesResponseStage) {
            throw new Error("App request stage requires a Pages response-stage dispatcher");
          }
          return {
            ...__pagesRequestEntry,
            handleApiRoute(stageRequest) { return dispatchPagesResponseStage(stageRequest, "api"); },
            renderPage(stageRequest, pagesUrl, _query, _ctx, _middlewareHeaders, renderOptions) {
              const excluded = renderOptions?.noFallbackRoutes?.length ? new Set(renderOptions.noFallbackRoutes) : undefined;
              const route = __pagesRequestEntry.matchPageRoute?.(pagesUrl, stageRequest, excluded)?.route;
              return dispatchPagesResponseStage(stageRequest, "page", route?.dataKind, __pagesRequestEntry.hasRequestAwareDocument, route?.runsInitialProps === true, renderOptions?.reportNoFallback ? { routes: renderOptions.noFallbackRoutes ?? [] } : undefined);
            },
          };
        },
        buildRequestHeaders: __buildRequestHeadersFromMiddlewareResponse,
        applyRouteHandlerMiddlewareContext: __applyRouteHandlerMiddlewareContext,
        getDraftModeCookieHeader,
      }
    );
  },`
      : ""
  }
  rootParamNamesByPattern: {},
  setNavigationContext,
  skipProxyUrlNormalize: ${JSON.stringify(config?.skipProxyUrlNormalize ?? false)},
  skipTrailingSlashRedirect: ${JSON.stringify(config?.skipTrailingSlashRedirect ?? false)},
  staticParamsMap: {},
  trailingSlash: __trailingSlash,
  validateDevRequestOrigin: __validateDevRequestOrigin,
});

export default async function handleAppRequestStage(
  request,
  ctx,
  dispatchResponseStage,
  probeMode = null,
  prerenderDiscovery = false,
  trustedPrerenderState = null,
) {
  return __dispatchAppRequestStage(request, ctx, dispatchResponseStage, {
    basePath: __basePath,
    buildId: process.env.__VINEXT_BUILD_ID ?? null,
    draftModeSecret: __draftModeSecret,
    handleRequest: __requestHandler,
    prerenderDiscovery,
    probeMode,
    trustedPrerenderState,
  });
}
`;
}

/**
 * Generate the virtual RSC entry module.
 *
 * This runs in the `rsc` Vite environment (react-server condition).
 * It matches the incoming request URL to an app route, builds the
 * nested layout + page tree, and renders it to an RSC stream.
 */
export function generateRscEntry(
  appDir: string,
  routes: AppRoute[],
  middlewarePath?: string | null,
  metadataRoutes?: MetadataFileRoute[],
  globalErrorPath?: string | null,
  basePath?: string,
  trailingSlash?: boolean,
  config?: AppRouterConfig,
  instrumentationPath?: string | null,
  responseStageOnly = false,
): string {
  const bp = basePath ?? "";
  const ts = trailingSlash ?? false;
  const redirects = config?.redirects ?? [];
  const rewrites = config?.rewrites ?? { beforeFiles: [], afterFiles: [], fallback: [] };
  const headers = config?.headers ?? [];
  const allowedOrigins = config?.allowedOrigins ?? [];
  const bodySizeLimit = config?.bodySizeLimit ?? 1 * 1024 * 1024;
  const bodySizeLimitLabel = config?.bodySizeLimitLabel ?? "1 MB";
  const htmlLimitedBots = config?.htmlLimitedBots;
  const clientTraceMetadata = config?.clientTraceMetadata;
  const assetPrefix = config?.assetPrefix ?? "";
  const crossOrigin = config?.crossOrigin ?? "";
  const expireTime = config?.expireTime ?? DEFAULT_EXPIRE_TIME;
  const reactMaxHeadersLength = config?.reactMaxHeadersLength ?? DEFAULT_REACT_MAX_HEADERS_LENGTH;
  const cacheMaxMemorySize = config?.cacheMaxMemorySize;
  const inlineCss = config?.inlineCss === true;
  const cacheComponents = config?.cacheComponents === true;
  const prefetchInlining = config?.prefetchInlining ?? false;
  const hasServerActions = config?.hasServerActions !== false;
  const actionOwners = config?.actionOwners;
  const devFontOwners = config?.devFontOwners === true;
  const hasAppRouteHandlers = routes.some((route) => route.routePath !== null);
  const i18nConfig = config?.i18n ?? null;
  const hasPagesDir = config?.hasPagesDir ?? false;
  const publicFiles = config?.publicFiles ?? [];
  const imageAllowedWidths = [
    ...(config?.imageConfig?.deviceSizes ?? DEFAULT_DEVICE_SIZES),
    ...(config?.imageConfig?.imageSizes ?? DEFAULT_IMAGE_SIZES),
  ];
  const imageConfig = {
    qualities: config?.imageConfig?.qualities,
    localPatterns: config?.imageConfig?.localPatterns,
    dangerouslyAllowSVG: config?.imageConfig?.dangerouslyAllowSVG,
    dangerouslyAllowLocalIP: config?.imageConfig?.dangerouslyAllowLocalIP,
    contentDispositionType: config?.imageConfig?.contentDispositionType,
    contentSecurityPolicy: config?.imageConfig?.contentSecurityPolicy,
    minimumCacheTTL: config?.imageConfig?.minimumCacheTTL,
    maximumResponseBody: config?.imageConfig?.maximumResponseBody,
    maximumRedirects: config?.imageConfig?.maximumRedirects,
  };
  const manifestCode = buildAppRscManifestCode({
    deferEagerImports: Boolean(instrumentationPath),
    routes,
    metadataRoutes,
    globalErrorPath,
    globalNotFoundPath:
      config?.globalNotFound === true ? (config.globalNotFoundPath ?? null) : null,
    appNotFoundPath: config?.appNotFoundPath ?? null,
    appRootSegmentPaths: config?.appRootSegmentPaths ?? null,
    projectRoot: config?.projectRoot,
  });
  const {
    imports,
    importInitializers,
    routeEntries,
    metaRouteEntries,
    generateStaticParamsEntries,
    rootParamNameEntries,
    rootNotFoundVar,
    rootForbiddenVar,
    rootUnauthorizedVar,
    rootLayoutVars,
    hasAppRootLayout,
    appNotFoundVar,
    appRootSegmentLoaderVars,
    globalErrorVar,
    globalNotFoundImportSpecifier,
  } = manifestCode;
  const loadPrerenderPagesRoutesCode = hasPagesDir
    ? `
let __hybridPagesApplication;
export function __ensureHybridPagesApplication(ctx) {
  return __hybridPagesApplication ??= __shareIsolatePromise((async () => {
    const __pagesEntry = await import.meta.viteRsc.loadModule("ssr", "index");
    await __pagesEntry.__ensureInstrumentation?.(ctx);
    return __pagesEntry;
  })(), ctx);
}
async function __loadPrerenderPagesRoutes() {
  const __gspSsrEntry = await __ensureHybridPagesApplication();
  return __gspSsrEntry.pageRoutes;
}
async function __loadPrerenderPagesAppComponent() {
  const __gspSsrEntry = await __ensureHybridPagesApplication();
  return __gspSsrEntry.getPagesAppComponent?.() ?? null;
}
async function __loadPrerenderPagesErrorPageRoute() {
  const __gspSsrEntry = await __ensureHybridPagesApplication();
  return __gspSsrEntry.getPagesErrorPageRoute?.() ?? null;
}
`
    : "export function __ensureHybridPagesApplication() {}";
  const applicationInitializationCode = instrumentationPath
    ? `let __applicationInitialization;
async function __initializeApplication() {
  await __ensureInstrumentationRegistered(_instrumentation, ${JSON.stringify(toSlash(instrumentationPath))});
  ${middlewarePath ? `middlewareModule = await import(${JSON.stringify(toSlash(middlewarePath))});` : ""}
  ${importInitializers.join("\n  ")}
  metadataRoutes = [
${metaRouteEntries.join(",\n")}
  ];
  rootNotFoundModule = ${rootNotFoundVar ?? "null"};
  rootForbiddenModule = ${rootForbiddenVar ?? "null"};
  rootUnauthorizedModule = ${rootUnauthorizedVar ?? "null"};
  rootLayouts = [${rootLayoutVars.join(", ")}];
  __fallbackRenderer = __createFallbackRenderer();
}
export function __ensureInstrumentation(ctx) {
  return __applicationInitialization ??= __shareIsolatePromise(__initializeApplication(), ctx);
}`
    : "export function __ensureInstrumentation() {}";

  return `
${
  hasAppRouteHandlers
    ? `// Capture the canonical Request surface before any user module can extend it.
// The global-backed snapshot remains available to the lazy dispatch chunk.
import ${JSON.stringify(appRouteRequestBuiltInsPath)};`
    : ""
}
import ${JSON.stringify(serverGlobalsPath)};
// Sizes plain "use cache" memory before any user module evaluates.
import ${JSON.stringify(VIRTUAL_USE_CACHE_MEMORY_SIZE)};
import __cacheabilityManifest from "virtual:vinext-cacheability-manifest";
export { __cacheabilityManifest };
${
  hasServerActions
    ? `import { loadServerAction, createTemporaryReferenceSet } from "@vitejs/plugin-rsc/rsc";\n`
    : ""
}import {
  createClientManifest as _createClientManifest,${
    hasServerActions
      ? `
  createServerManifest as _createServerManifest,`
      : ""
  }
} from "@vitejs/plugin-rsc/core/rsc";
import { renderToReadableStream as _renderToReadableStream } from "@vitejs/plugin-rsc/vendor/react-server-dom/server.edge";
import { prerender as _prerender } from "@vitejs/plugin-rsc/vendor/react-server-dom/static.edge";
import { createClientReferenceChunksManifest } from ${JSON.stringify(appClientReferenceManifestPath)};
${
  hasServerActions
    ? `// plugin-rsc's decoders fix an unscoped server manifest; React's own take the
// manifest, so actions can scope the server references they decode per route.
import {
  decodeAction as _decodeAction,
  decodeFormState as _decodeFormState,
  decodeReply as _decodeReply,
} from "@vitejs/plugin-rsc/vendor/react-server-dom/server.edge";
`
    : ""
}import { createRscRenderer } from ${JSON.stringify(rscRenderStreamPath)};

// Each render takes a fresh client manifest: in development, its references
// carry a new cache tag.
const __withClientReferenceChunks = createClientReferenceChunksManifest(
  __pagesClientAssets.appClientReferenceChunks,
);
const renderToReadableStream = createRscRenderer((model, options) =>
  _renderToReadableStream(model, __withClientReferenceChunks(_createClientManifest()), options),
);
const prerenderToReadableStream = (model, options) =>
  _prerender(model, __withClientReferenceChunks(_createClientManifest()), options);
import { createElement } from "react";
import { getNavigationContext as _getNavigationContext } from "next/navigation";
import { configureMemoryCacheHandler as __configureMemoryCacheHandler } from "vinext/shims/cache-handler";
import { getRequestExecutionContext as __getRequestExecutionContext } from "vinext/shims/request-context";
import { shareIsolatePromise as __shareIsolatePromise } from ${JSON.stringify(isolateSharedPromisePath)};
import { headersContextFromRequest, getDraftModeCookieHeader, getAndClearPendingCookies, consumeDynamicUsage, consumeInvalidDynamicUsageError, setHeadersAccessPhase } from "next/headers";
import { mergeMetadata, resolveModuleMetadata, mergeViewport, resolveModuleViewport } from "vinext/metadata";
${
  config?.nodeOpenTelemetryLoader
    ? `import { register as __registerOpenTelemetryLoader } from "node:module";
const __openTelemetryLoaderKey = Symbol.for("vinext.openTelemetryLoader");
if (process.env.VINEXT_PRERENDER !== "1" && !globalThis[__openTelemetryLoaderKey]) {
  globalThis[__openTelemetryLoaderKey] = true;
  __registerOpenTelemetryLoader("@opentelemetry/instrumentation/hook.mjs", import.meta.url);
}`
    : ""
}
${middlewarePath ? `import { applyAppMiddleware as __applyAppMiddleware } from ${JSON.stringify(appMiddlewarePath)};` : ""}
${
  instrumentationPath
    ? `import * as _instrumentation from ${JSON.stringify(toSlash(instrumentationPath))};
import { ensureInstrumentationRegistered as __ensureInstrumentationRegistered } from ${JSON.stringify(instrumentationRuntimePath)};`
    : ""
}
${applicationInitializationCode}
${
  middlewarePath
    ? instrumentationPath
      ? "let middlewareModule;"
      : `import * as middlewareModule from ${JSON.stringify(toSlash(middlewarePath))};`
    : ""
}
${
  responseStageOnly
    ? `import { renderAppWorkerResponseStage as __renderAppWorkerResponseStage } from ${JSON.stringify(appRscResponseStagePath)};`
    : `import { createAppRscHandler } from "vinext/server/app-rsc-combined-handler";`
}
import { registerConfiguredCacheAdapters as __registerConfiguredCacheAdapters } from "virtual:vinext-cache-adapters";
import __pagesClientAssets from "virtual:vinext-pages-client-assets";
${
  actionOwners === undefined
    ? `import __vinextActionOwners from ${JSON.stringify(ACTION_OWNER_MANIFEST_ID)};`
    : ""
}
import { setPagesClientAssets as __setPagesClientAssets } from "vinext/server/pages-client-assets";
import { buildRequestHeadersFromMiddlewareResponse as __buildRequestHeadersFromMiddlewareResponse } from ${JSON.stringify(middlewareRequestHeadersPath)};
${
  hasPagesDir
    ? `import {
  applyRouteHandlerMiddlewareContext as __applyRouteHandlerMiddlewareContext,
} from ${JSON.stringify(appRouteHandlerResponsePath)};`
    : ""
}
const __loadAppRouteHandlerDispatch = () => import(${JSON.stringify(appRouteHandlerDispatchPath)});
${
  hasServerActions
    ? `const __loadAppServerActionExecution = () => import(${JSON.stringify(appServerActionExecutionPath)});
const __loadAppActionForwarding = () => import(${JSON.stringify(appActionForwardingPath)});
import { isolateServerReferenceLoads as __isolateServerReferenceLoads } from ${JSON.stringify(serverReferenceLoaderPath)};
__isolateServerReferenceLoads();`
    : ""
}
${
  (metadataRoutes?.length ?? 0) > 0
    ? `const __loadMetadataRouteResponse = () => import(${JSON.stringify(metadataRouteResponsePath)});`
    : ""
}
${
  (metadataRoutes?.length ?? 0) > 0
    ? `const __loadFileBasedMetadata = () => import(${JSON.stringify(fileBasedMetadataPath)});
async function __applyFileBasedMetadata(...args) {
  const { applyFileBasedMetadata } = await __loadFileBasedMetadata();
  return applyFileBasedMetadata(...args);
}`
    : ""
}
import {
  sanitizeErrorForClient as __sanitizeErrorForClient,
} from ${JSON.stringify(appRscErrorsPath)};
import { createAppRscOnErrorHandler } from ${JSON.stringify(appRscErrorHandlerPath)};
import {
  buildAppPageFontLinkHeader as __buildAppPageFontLinkHeader,
  resolveAppPageSpecialError as __resolveAppPageSpecialError,
} from ${JSON.stringify(appPageExecutionPath)};
import {
  createAppFallbackRenderer as __createAppFallbackRenderer,
} from ${JSON.stringify(appFallbackRendererPath)};
import {
  AppElementsWire as __AppElementsWire,
} from ${JSON.stringify(appElementsPath)};
import {
  probeAppPageLayout as __probeAppPageLayout,
  resolveAppPageChildSegments as __resolveAppPageChildSegments,
} from ${JSON.stringify(appPageRouteWiringPath)};
import { buildPageElements as __buildPageElements } from ${JSON.stringify(appPageElementBuilderPath)};
import {
  dispatchAppPage as __dispatchAppPage,
} from ${JSON.stringify(appPageDispatchPath)};
${
  cacheComponents
    ? `import {
  appPagePprRuntime as __appPagePprRuntime,
  createAppPprFallbackShells as __createAppPprFallbackShells,
} from ${JSON.stringify(appPagePprRuntimePath)};`
    : ""
}
import {
  isAppPageStaticParamsOnly as __isAppPageStaticParamsOnly,
  resolveAppPageGenerateStaticParamsSources as __resolveAppPageGenerateStaticParamsSources,
  validateAppPageRouteDynamicParams as __validateAppPageRouteDynamicParams,
} from ${JSON.stringify(appPageRequestPath)};
import {
  collectAppPageStaticGenerationRuntimes as __collectAppPageStaticGenerationRuntimes,
  collectNestedSlotLeafModules as __collectNestedSlotLeafModules,
  collectAppPageStaticParamsWalkSegments as __collectAppPageStaticParamsWalkSegments,
  isAppPageStaticEligible as __isAppPageStaticEligible,
  isEdgeRuntime as __isEdgeRuntime,
  lastDynamicSegmentHasGenerateStaticParams as __lastDynamicSegmentHasGenerateStaticParams,
  resolveAppPageFetchCacheMode as __resolveAppPageFetchCacheMode,
  resolveAppPageSegmentConfig as __resolveAppPageSegmentConfig,
  resolveAppPageStaticGenerationRuntime as __resolveAppPageStaticGenerationRuntime,
} from ${JSON.stringify(appSegmentConfigPath)};
import { makeThenableParams } from ${JSON.stringify(thenableParamsShimPath)};
import {
  createAppRscRouteMatcher as __createAppRscRouteMatcher,
  SIBLING_PAGE_INTERCEPT_SLOT_KEY as __SIBLING_PAGE_INTERCEPT_SLOT_KEY,
} from ${JSON.stringify(appRscRouteMatchingPath)};
import {
  appIsrFallbackShellHtmlKey as __isrFallbackShellHtmlKey,
  appIsrFallbackShellKey as __isrFallbackShellKey,
  appIsrHtmlKey as __isrHtmlKey,
  appIsrRscKey as __isrRscKey,
  appIsrRouteKey as __isrRouteKey,
  isrGet as __isrGet,
  isrSet as __isrSet,
  isrSetPrerenderedAppPage as __isrSetPrerenderedAppPage,
  isOnDemandRevalidateRequest as __isOnDemandRevalidateRequest,
  triggerBackgroundRegeneration as __triggerBackgroundRegeneration,
} from ${JSON.stringify(isrCachePath)};
// Import server-only state module to register ALS-backed accessors.
import "vinext/navigation-state";
import { reportRequestError as _reportRequestError } from "vinext/instrumentation";
import { getSSRFontLinks as _getSSRFontLinks, getSSRFontStyles as _getSSRFontStylesGoogle, getSSRFontPreloads as _getSSRFontPreloadsGoogle } from "next/font/google";
import { getSSRFontStyles as _getSSRFontStylesLocal, getSSRFontPreloads as _getSSRFontPreloadsLocal } from "next/font/local";
${devFontOwners ? "" : `import __vinextFontOwners from ${JSON.stringify(FONT_OWNER_MANIFEST_ID)};`}
function _getSSRFontStyles(owners) { return [..._getSSRFontStylesGoogle(owners), ..._getSSRFontStylesLocal(owners)]; }
function _getSSRFontPreloads(owners) { return [..._getSSRFontPreloadsGoogle(owners), ..._getSSRFontPreloadsLocal(owners)]; }
// The modules whose fonts the document of \`route\` (or of no matched route,
// or the standalone global-not-found render) carries, and those whose rules
// its RSC payload carries for a client navigation (with those of the
// intercepting route it renders, by interception ID). null carries every font.
${
  devFontOwners
    ? `function __loadDevFontOwners(route, render) {
  const query = render === "global-not-found"
    ? "global-not-found"
    : route?.pattern != null ? "route=" + encodeURIComponent(route.pattern) : "routeless";
  // The resolved virtual id's URL form: import analysis rewrites only literals.
  return import(/* @vite-ignore */ ${JSON.stringify(`/@id/__x00__${DEV_FONT_OWNERS_ID}?`)} + query).then((m) => m.default);
}
function __getFontOwners(route, render) {
  return __loadDevFontOwners(route, render).then((owners) => owners ? owners.document : null);
}
function __getNavigationFontOwners(route, interceptionId) {
  return __loadDevFontOwners(route).then((owners) => {
    if (!owners) return null;
    const intercept = interceptionId != null ? owners.intercepts[interceptionId] : undefined;
    return intercept ? [...owners.route, ...intercept] : owners.route;
  });
}
// The hrefs of the owners' font stylesheets (see plugins/font-css.ts); null,
// every font's, those of every owner known so far.
async function __getFontStylesheets(owners) {
  if (owners == null) {
    return import(/* @vite-ignore */ ${JSON.stringify(`/@id/__x00__${DEV_FONT_OWNERS_ID}?stylesheets`)}).then((m) => m.default);
  }
  const hrefs = await Promise.all(owners.map((owner) =>
    import(/* @vite-ignore */ ${JSON.stringify(`/@id/__x00__${DEV_FONT_OWNERS_ID}?stylesheet=`)} + encodeURIComponent(owner)).then((m) => m.default),
  ));
  return [...new Set(hrefs.flat())];
}`
    : `function __getFontOwners(route, render) {
  if (!__vinextFontOwners) return null;
  if (render === "global-not-found") return __vinextFontOwners.globalNotFound;
  return route?.pattern != null ? (__vinextFontOwners.routes[route.pattern] ?? []) : __vinextFontOwners.routeless;
}
function __getNavigationFontOwners(route, interceptionId) {
  if (!__vinextFontOwners) return null;
  const owners = __vinextFontOwners.navigation[route.pattern];
  if (!owners) return [];
  const intercept = interceptionId != null ? owners.intercepts?.[interceptionId] : undefined;
  return intercept ? [...(owners.route ?? []), ...intercept] : (owners.route ?? []);
}
// The hrefs of the owners' font stylesheets (see plugins/font-css.ts), from
// the build's manifest, whatever modules this server has run.
async function __getFontStylesheets(owners) {
  const stylesheets = __vinextFontOwners?.stylesheets;
  if (!stylesheets) return [];
  return [...new Set((owners ?? Object.keys(stylesheets)).flatMap((owner) => stylesheets[owner] ?? []))];
}`
}
// next.config's crossOrigin for the font stylesheets.
const __fontCrossOrigin = ${JSON.stringify(crossOrigin ? { crossOrigin } : {})};
async function __getRouteFonts(owners) {
  const styles = _getSSRFontStyles(owners);
  const preloads = _getSSRFontPreloads(owners);
  const links = _getSSRFontLinks(owners);
  const stylesheets = await __getFontStylesheets(owners);
  return styles.length > 0 || preloads.length > 0 || links.length > 0 || stylesheets.length > 0
    ? { styles, preloads, links, stylesheets, ...__fontCrossOrigin }
    : null;
}
${
  hasPagesDir
    ? `// Pages Router routes are loaded lazily from the SSR environment for internal prerender requests.
import { matchPagesFallbackRoute as __matchPagesFallbackRoute, renderPagesFallback as __renderPagesFallback } from ${JSON.stringify(appPagesBridgePath)};`
    : ""
}

// Suppress expected "Invalid hook call" dev warning when layout/page
// components are probed outside React's render cycle. The import patches
// console.error once at module load (side-effect) and exposes the ALS
// so per-route dispatch can opt into suppression via .run(true, ...).
import { suppressHookWarningAls } from ${JSON.stringify(appHookWarningSuppressionPath)};
import { clearAppRequestContext as __clearRequestContext, setAppNavigationContext as setNavigationContext } from ${JSON.stringify(appRequestContextPath)};
__configureMemoryCacheHandler({ cacheMaxMemorySize: ${JSON.stringify(cacheMaxMemorySize)} });
import { createAppPrerenderStaticParamsResolver as __createAppPrerenderStaticParamsResolver } from ${JSON.stringify(appPrerenderStaticParamsPath)};
import { ensureAppRouteModulesLoaded as __ensureRouteLoaded } from ${JSON.stringify(appRouteModuleLoaderPath)};
import {
  getRenderedConcreteUrlPathsForRoute as __getRenderedConcreteUrlPathsForRoute,
  initPregeneratedPathsFromGlobals as __initPregeneratedPathsFromGlobals,
} from ${JSON.stringify(pregeneratedConcretePathsPath)};
import "virtual:vinext-pregenerated-concrete-paths";

const __draftModeSecret = ${DRAFT_MODE_SECRET_REFERENCE} ?? "";

__initPregeneratedPathsFromGlobals();

// Note: cache entries are written with \`headers: undefined\`. Next.js stores
// response headers (e.g. set-cookie from cookies().set() during render) in the
// cache entry so they can be replayed on HIT. We don't do this because:
//   1. Pages that call cookies().set() during render trigger dynamicUsedDuringRender,
//      which opts them out of ISR caching before we reach the write path.
//   2. Custom response headers set via next/headers are not yet captured separately
//      from the live Response object in vinext's server pipeline.
// In practice this means ISR-cached responses won't replay render-time set-cookie
// headers — but that case is already prevented by the dynamic-usage opt-out.
// TODO: capture render-time response headers for full Next.js parity.
// Verbose cache logging — opt in with NEXT_PRIVATE_DEBUG_CACHE=1.
// Matches the env var Next.js uses for its own cache debug output so operators
// have a single knob for all cache tracing.
const __isrDebug = process.env.NEXT_PRIVATE_DEBUG_CACHE
  ? console.debug.bind(console, "[vinext] ISR:")
  : undefined;

function __resolveRouteFetchCacheMode(route) {
  return __resolveAppPageFetchCacheMode({
    layouts: route.layouts,
    page: route.page,
    parallelBranches: __resolveRouteSegmentConfigBranches(route),
  });
}

function __resolveRouteDynamicConfig(route) {
  return __resolveAppPageSegmentConfig({
    layouts: route.layouts,
    page: route.page,
    parallelBranches: __resolveRouteSegmentConfigBranches(route),
  }).dynamicConfig ?? null;
}

function __resolveRouteRevalidateSeconds(route) {
  return __resolveAppPageSegmentConfig({
    layouts: route.layouts,
    page: route.page,
    parallelBranches: __resolveRouteSegmentConfigBranches(route),
  }).revalidateSeconds;
}

function __resolveRouteRuntime(route) {
  return __resolveAppPageSegmentConfig({
    layouts: route.layouts,
    page: route.page,
    parallelBranches: __resolveRouteSegmentConfigBranches(route),
  }).runtime ?? null;
}

// Each slot's modules, with those its nested slots render, as segment config
// branches (see getParallelSegments in app-segment-config.ts), with the tree
// positions a slot with nested slots orders its subtree by. Every resolver of
// the route's config reads the same branches.
function __resolveRouteSegmentConfigBranches(route) {
  return Object.values(route.slots ?? {}).map((slot) => ({
    layout: slot.layout,
    configLayouts: slot.configLayouts,
    configLayoutTreePositions: slot.configLayoutTreePositions,
    isDefault: !slot.page,
    name: slot.name,
    nestedSlots: slot.nestedSlots,
    ownerTreePosition: slot.ownerTreePosition,
    page: slot.page ?? slot.default,
    pageTreePosition: slot.page ? slot.pageTreePosition : null,
    routeSegments: slot.routeSegments,
  }));
}

function __resolveRouteSegmentConfig(route, segmentConfigBranches) {
  return __resolveAppPageSegmentConfig({
    layouts: route.layouts,
    layoutTreePositions: route.layoutTreePositions,
    page: route.page,
    parallelBranches: segmentConfigBranches,
    parallelPages: Object.values(route.slots ?? {}).flatMap((slot) => [
      slot.page ?? slot.default,
      ...__collectNestedSlotLeafModules(slot.nestedSlots),
    ]),
    routeSegments: route.routeSegments,
  });
}

function __resolveRouteGenerateStaticParams(route) {
  return __resolveAppPageGenerateStaticParamsSources({
    layouts: route.layouts,
    layoutTreePositions: route.layoutTreePositions,
    page: route.page,
    parallelBranches: Object.values(route.slots ?? {}).map((slot) => ({
      layout: slot.layout,
      configLayouts: slot.configLayouts,
      configLayoutTreePositions: slot.configLayoutTreePositions,
      page: slot.page ?? slot.default,
      paramNames: slot.slotParamNames,
      patternParts: slot.slotPatternParts,
      routeSegments: slot.routeSegments,
    })),
    routePatternParts: route.patternParts,
    routeSegments: route.routeSegments,
  });
}

// The parts of a route's static generation classification that come from its
// module tree rather than its effective segment config.
function __resolveRouteStaticGeneration(route, segmentConfigBranches) {
  const walkSegments = __collectAppPageStaticParamsWalkSegments({
    childrenSlot: route.childrenSlot,
    layouts: route.layouts,
    layoutTreePositions: route.layoutTreePositions,
    page: route.page,
    parallelBranches: segmentConfigBranches,
    routeSegments: route.routeSegments,
  });
  return {
    hasGenerateStaticParams: __lastDynamicSegmentHasGenerateStaticParams(walkSegments),
    isStaticGenerationEdgeRuntime: __isEdgeRuntime(
      __resolveAppPageStaticGenerationRuntime(
        __collectAppPageStaticGenerationRuntimes({
          childrenSlot: route.childrenSlot,
          layouts: route.layouts,
          layoutTreePositions: route.layoutTreePositions,
          page: route.page,
          parallelBranches: segmentConfigBranches,
          routeSegments: route.routeSegments,
        }),
      ),
    ),
  };
}

// Whether Next.js classifies a route as static or SSG, from the same inputs
// dispatch reads for the matched route.
function __resolveRouteStaticEligible(route) {
  const segmentConfigBranches = __resolveRouteSegmentConfigBranches(route);
  const segmentConfig = __resolveRouteSegmentConfig(route, segmentConfigBranches);
  return __isAppPageStaticEligible({
    ...__resolveRouteStaticGeneration(route, segmentConfigBranches),
    dynamicConfig: segmentConfig.dynamicConfig,
    isDynamicRoute: route.isDynamic,
    revalidateSeconds: segmentConfig.revalidateSeconds,
  });
}

${imports.join("\n")}

${
  instrumentationPath
    ? `// Lazy instrumentation initialisation is handled by ensureInstrumentationRegistered
// (imported from vinext/instrumentation-runtime). The generated entry only passes
// the user module in; all bookkeeping (initialized flag, shared promise, prerender
// skip) lives in the typed helper so it can be unit-tested independently.`
    : ""
}

const routes = [
${routeEntries.join(",\n")}
];
const __routeMatcher = __createAppRscRouteMatcher(routes, ${JSON.stringify(buildAppDecodedPathnamePatterns(routes, config))});

${
  instrumentationPath
    ? "let metadataRoutes;"
    : `const metadataRoutes = [
${metaRouteEntries.join(",\n")}
];`
}

// Hoisted ahead of __fallbackRenderer / buildPageElements so both can thread
// the configured basePath through file-based metadata href emission.
// Re-exported so the Cloudflare worker entry can strip basePath before
// recognising /_next/static/* paths (parity with __assetPrefix below).
export const __basePath = ${JSON.stringify(bp)};
// Per-build capability used by Worker entries to authorize remote path
// discovery. It is never included in responses or exposed to user modules.
export const __prerenderSecret = ${PRERENDER_SECRET_REFERENCE} ?? "";

// Hoisted alongside __basePath so __fallbackRenderer / buildPageElements can
// thread the configured trailingSlash flag through canonical URL rendering.
const __trailingSlash = ${JSON.stringify(ts)};

// Hoisted above __createAppFallbackRenderer (which runs at module init) so the
// fallback renderer can decide streaming-vs-blocking metadata redirects per
// request user-agent. The later per-request references still read this const.
const __htmlLimitedBots = ${JSON.stringify(htmlLimitedBots)};

${
  instrumentationPath
    ? `let rootNotFoundModule;
let rootForbiddenModule;
let rootUnauthorizedModule;
let rootLayouts;`
    : `const rootNotFoundModule = ${rootNotFoundVar ? rootNotFoundVar : "null"};
const rootForbiddenModule = ${rootForbiddenVar ? rootForbiddenVar : "null"};
const rootUnauthorizedModule = ${rootUnauthorizedVar ? rootUnauthorizedVar : "null"};
const rootLayouts = [${rootLayoutVars.join(", ")}];`
}
// Root-level app/global-not-found loader. When present, route-miss 404s render
// this module standalone (it provides its own html/body) instead of wrapping
// the not-found.tsx boundary inside the root layout. Page-triggered notFound()
// calls still use the regular not-found.tsx boundary inside the layouts.
//
// The module is loaded via dynamic \`import()\` (not a static \`import * as\`)
// so the bundler emits it in its own JS+CSS chunk. Without that isolation,
// global-not-found's CSS gets concatenated with the root layout's CSS into a
// single file, where the CSS minifier (lightningcss) drops overlapping
// declarations as dead code — breaking the cascade for route-miss 404s.
// See https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx#L495-L520
// See Next.js test: test/e2e/app-dir/initial-css-order/initial-css-order.test.ts
const __loadGlobalNotFoundModule = ${
    globalNotFoundImportSpecifier ? `() => import(${globalNotFoundImportSpecifier})` : "null"
  };

const createRscOnErrorHandler = (request, pathname, routePath, overrides) =>
  createAppRscOnErrorHandler(_reportRequestError, request, pathname, routePath, overrides);

function __createFallbackRenderer() {
  return __createAppFallbackRenderer({
  ${(metadataRoutes?.length ?? 0) > 0 ? "applyFileBasedMetadata: __applyFileBasedMetadata," : ""}
  basePath: __basePath,
  trailingSlash: __trailingSlash,
  htmlLimitedBots: __htmlLimitedBots,
  rootBoundaries: {
    rootForbiddenModule,
    rootLayouts,
    rootNotFoundModule,
    rootUnauthorizedModule,
  },
  globalErrorModule: ${globalErrorVar ? globalErrorVar : "null"},
  loadGlobalNotFoundModule: __loadGlobalNotFoundModule,
  globalNotFoundEnabled: ${config?.globalNotFound === true},
  authInterrupts: ${config?.authInterrupts === true},
  hasAppRootLayout: ${hasAppRootLayout},
  appNotFoundModule: ${appNotFoundVar ?? "null"},
  appRootSegmentLoaders: {
    layout: ${appRootSegmentLoaderVars.layout ?? "null"},
    template: ${appRootSegmentLoaderVars.template ?? "null"},
    error: ${appRootSegmentLoaderVars.error ?? "null"},
    loading: ${appRootSegmentLoaderVars.loading ?? "null"},
    forbidden: ${appRootSegmentLoaderVars.forbidden ?? "null"},
    unauthorized: ${appRootSegmentLoaderVars.unauthorized ?? "null"},
  },
  metadataRoutes,
  ssrLoader() {
    return import.meta.viteRsc.loadModule("ssr", "index");
  },
  fontProviders: {
    buildFontLinkHeader: __buildAppPageFontLinkHeader,
    getFontOwners: __getFontOwners,
    getFontLinks: _getSSRFontLinks,
    getFontPreloads: _getSSRFontPreloads,
    getFontStyles: _getSSRFontStyles,
    getFontStylesheets: __getFontStylesheets,
    fontCrossOrigin: __fontCrossOrigin.crossOrigin,
  },
  makeThenableParams,
  sanitizer: __sanitizeErrorForClient,
  rscRenderer: renderToReadableStream,
  getAndClearPendingCookies,
  getNavigationContext: _getNavigationContext,
  resolveChildSegments: __resolveAppPageChildSegments,
  clearRequestContext() {
    __clearRequestContext();
  },
  createRscOnErrorHandler(request, pathname, routePath, overrides) {
    return createRscOnErrorHandler(request, pathname, routePath, overrides);
  },
  });
}
${
  instrumentationPath
    ? "let __fallbackRenderer;"
    : "const __fallbackRenderer = __createFallbackRenderer();"
}

${generateCdnPurgeRoutesRegistration(routes, metadataRoutes, config)}

function matchRoute(url, excludedPatterns) {
  return __routeMatcher.matchRoute(url, excludedPatterns);
}

function matchRequestRoute(url, excludedPatterns) {
  return __routeMatcher.matchRequestRoute(url, excludedPatterns);
}

function matchRawRequestRoute(url, excludedPatterns) {
  return __routeMatcher.matchRawRequestRoute(url, excludedPatterns);
}

/**
 * Check if a pathname matches any intercepting route.
 * Returns the match info or null.
 */
function findIntercept(pathname, sourcePathname = null, interceptionId = null, acceptsSourceWithoutSlot = false) {
  return __routeMatcher.findIntercept(pathname, sourcePathname, interceptionId, acceptsSourceWithoutSlot);
}

function hasInterceptionId(interceptionId) {
  return __routeMatcher.hasInterceptionId(interceptionId);
}

async function buildPageElements(route, params, routePath, pageRequest, displayPathname = routePath, scriptNonce) {
  // Hydrate lazy page/route-handler modules before any synchronous read.
  await __ensureRouteLoaded(route, pageRequest.opts);
  const routeFonts = await __getRouteFonts(
    await __getNavigationFontOwners(
      route,
      pageRequest?.opts?.interceptPage != null ? (pageRequest.opts.interceptionId ?? null) : null,
    ),
  );
  return __buildPageElements({
    ${(metadataRoutes?.length ?? 0) > 0 ? "applyFileBasedMetadata: __applyFileBasedMetadata," : ""}
    route,
    params,
    routePath,
    displayPathname,
    pageRequest,
    globalErrorModule: ${globalErrorVar ? globalErrorVar : "null"},
    rootNotFoundModule: ${rootNotFoundVar ? rootNotFoundVar : "null"},
    rootForbiddenModule: ${rootForbiddenVar ? rootForbiddenVar : "null"},
    rootUnauthorizedModule: ${rootUnauthorizedVar ? rootUnauthorizedVar : "null"},
    authInterrupts: ${config?.authInterrupts === true},
    metadataRoutes,
    basePath: __basePath,
    trailingSlash: __trailingSlash,
    htmlLimitedBots: __htmlLimitedBots,
    routeFonts,
    scriptNonce,
  });
}

const __i18nConfig = ${JSON.stringify(i18nConfig)};
export { __i18nConfig };
export const authorizeOnDemandRevalidate = __isOnDemandRevalidateRequest;
const __configRedirects = ${JSON.stringify(redirects)};
const __configRewrites = ${JSON.stringify(rewrites)};
const __configHeaders = ${JSON.stringify(headers)};
const __runtimeImageConfig = ${JSON.stringify(config?.imageConfig)};
const __publicFiles = new Set(${JSON.stringify(publicFiles)});
const __allowedOrigins = ${JSON.stringify(allowedOrigins)};
const __expireTime = ${JSON.stringify(expireTime)};
const __clientTraceMetadata = ${JSON.stringify(clientTraceMetadata)};
const __reactMaxHeadersLength = ${JSON.stringify(reactMaxHeadersLength)};
// Re-exported for the App Router prod-server to consume at startup —
// mirrors the embedded \`__basePath\` pattern (and Pages Router's
// \`vinextConfig\` export). Empty string when unset.
export const __assetPrefix = ${JSON.stringify(assetPrefix)};
export const __crossOrigin = ${JSON.stringify(crossOrigin)};
export const __imageAllowedWidths = ${JSON.stringify(imageAllowedWidths)};
export const __imageConfig = ${JSON.stringify(imageConfig)};
export const __inlineCss = ${JSON.stringify(inlineCss)};
export const __hasPagesDir = ${JSON.stringify(hasPagesDir)};
export const getRenderedConcreteUrlPathsForRoute = __getRenderedConcreteUrlPathsForRoute;

export async function seedMemoryCacheFromPrerender(serverDir) {
  const { seedMemoryCacheFromPrerender: __seedMemoryCacheFromPrerender } =
    await import(${JSON.stringify(seedCachePath)});
  return __seedMemoryCacheFromPrerender(serverDir, {
    buildAppPageHtmlKey(pathname) {
      return __isrHtmlKey(pathname);
    },
    buildAppPageFallbackShellKey(pathname, suffix) {
      return __isrFallbackShellKey(pathname, suffix);
    },
    buildAppPageRscKey(pathname) {
      return __isrRscKey(pathname);
    },
    buildAppRouteKey(pathname) {
      return __isrRouteKey(pathname);
    },
    writeAppPageEntry(key, data, metadata) {
      return __isrSetPrerenderedAppPage(key, data, metadata);
    },
    writeAppRouteEntry(key, data, policy) {
      return __isrSet(key, data, policy);
    },
  });
}

${generateDevOriginCheckCode(config?.allowedDevOrigins)}

/**
 * Maximum server-action request body size.
 * Configurable via experimental.serverActions.bodySizeLimit in next.config.
 * Defaults to 1MB, matching the Next.js default.
 * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/serverActions#bodysizelimit
 * Prevents unbounded request body buffering.
 */
var __MAX_ACTION_BODY_SIZE = ${JSON.stringify(bodySizeLimit)};

/**
 * Verbatim serverActions.bodySizeLimit config value (e.g. "2mb"), used in the
 * "Body exceeded {limit} limit" error so the message matches Next.js byte-for-byte.
 * Defaults to "1 MB" (Next.js' defaultBodySizeLimit literal).
 */
var __MAX_ACTION_BODY_SIZE_LABEL = ${JSON.stringify(bodySizeLimitLabel)};

// Map from route pattern to generateStaticParams function.
// Used by the prerender phase to enumerate dynamic route URLs without
// loading route modules via the dev server.
export const generateStaticParamsMap = {
${generateStaticParamsEntries.join("\n")}
};${loadPrerenderPagesRoutesCode}
const rootParamNamesMap = {
${rootParamNameEntries.join("\n")}
};

__setPagesClientAssets(__pagesClientAssets);
export const __clientBuildFiles = __pagesClientAssets.clientBuildFiles ?? [];
function __VINEXT_ACTION_OWNERS() { return ${actionOwners === undefined ? "__vinextActionOwners" : safeJsonStringify(actionOwners)}; }
${responseStageOnly ? "const __responseStageOptions = {" : "const __appRscHandler = createAppRscHandler({"}
  assetPrefix: __assetPrefix,
  basePath: __basePath,
  buildId: process.env.__VINEXT_BUILD_ID ?? null,
  ensureRouteLoaded: __ensureRouteLoaded,
  async isDynamicParamsMiss(route, params, pathname) {
    if (!route.isDynamic) return false;
    const __segmentConfigBranches = __resolveRouteSegmentConfigBranches(route);
    const __segmentConfig = __resolveRouteSegmentConfig(route, __segmentConfigBranches);
    if (!__isAppPageStaticParamsOnly(__segmentConfig.dynamicParamsConfig, process.env.NODE_ENV === "production")) {
      return false;
    }
    return (await __validateAppPageRouteDynamicParams({
      ...__resolveRouteStaticGeneration(route, __segmentConfigBranches),
      dynamicConfig: __segmentConfig.dynamicConfig,
      dynamicParamsConfig: __segmentConfig.dynamicParamsConfig,
      fetchCache: __segmentConfig.fetchCache ?? null,
      generateStaticParams: __resolveRouteGenerateStaticParams(route),
      isDynamicRoute: route.isDynamic,
      isProduction: process.env.NODE_ENV === "production",
      isRoutePPREnabled: ${cacheComponents},
      params,
      pathname,
      revalidateSeconds: __segmentConfig.revalidateSeconds,
      rootParamNames: route.rootParamNames ?? [],
      routePattern: route.pattern,
      routeSegments: route.routeSegments,
    })) !== null;
  },
  prefetchInlining: ${JSON.stringify(prefetchInlining)},
  clearRequestContext() {
    __clearRequestContext();
  },
  registerCacheAdapters: __registerConfiguredCacheAdapters,
  configHeaders: __configHeaders,
  ${
    cacheComponents
      ? `createPprFallbackShells(route, params) {
    return __createAppPprFallbackShells(route, params);
  },`
      : ""
  }
  configRedirects: __configRedirects,
  configRewrites: __configRewrites,
  imageConfig: __runtimeImageConfig,
  isDev: process.env.NODE_ENV !== "production",
  draftModeSecret: __draftModeSecret,
  devForwardedMiddlewareContextKey: ${JSON.stringify(config?.devForwardedMiddlewareContextKey ?? null)},
  async dispatchMatchedPage({
    bypassInterceptionContextCache,
    cachePathname,
    cleanPathname,
    displayPathname,
    formState,
    actionError,
    actionFailed,
    handlerStart,
    interceptionContext,
    interceptionId,
    interceptionPathname,
    isProgressiveActionRender,
    isRscRequest,
    middlewareContext,
    mountedSlotsHeader,
    params,
    pprFallbackCacheShells,
    pprFallbackShell,
    renderedConcreteUrlPaths,
    resumeRoutingAfterMiss,
    skipStaticParamsValidation,
    staticParamsValidationParams,
    rootParams,
    request,
    renderedPathAndSearch,
    route,
    scriptNonce,
    searchParams,
    renderMode,
    renderWholeDocument,
  }) {
    const PageComponent = route.page?.default;
    const __segmentConfigBranches = __resolveRouteSegmentConfigBranches(route);
    const __segmentConfig = __resolveRouteSegmentConfig(route, __segmentConfigBranches);
    const __staticGeneration = __resolveRouteStaticGeneration(route, __segmentConfigBranches);
    const __generateStaticParams = __resolveRouteGenerateStaticParams(route);
    const __fontOwners = await __getFontOwners(route);
    return __dispatchAppPage({
      basePath: __basePath,
      bypassInterceptionContextCache,
      ensureRouteLoaded: __ensureRouteLoaded,
      clientTraceMetadata: __clientTraceMetadata,
      reactMaxHeadersLength: __reactMaxHeadersLength,
      buildPageElement(targetRoute, targetParams, targetOpts, targetSearchParams, buildOptions) {
        return buildPageElements(targetRoute, targetParams, cleanPathname, {
          opts: targetOpts,
          searchParams: targetSearchParams,
          isRscRequest,
          request,
          mountedSlotsHeader,
          renderMode,
          observeMetadataSearchParamsAccess: buildOptions?.observeMetadataSearchParamsAccess === true,
          observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess === true,
          isForceStatic: buildOptions?.isForceStatic === true,
          isUncacheableRender: buildOptions?.isUncacheableRender === true,
          isStorableRender: buildOptions?.isStorableRender,
          routeTreeOnlyPrefetchShell: buildOptions?.routeTreeOnlyPrefetchShell === true,
          mountedLayouts: buildOptions?.mountedLayouts ?? null,
          serveStreamingMetadata: buildOptions?.serveStreamingMetadata,
          placeStreamedMetadataInHead: buildOptions?.placeStreamedMetadataInHead === true,
          isProduction: process.env.NODE_ENV === "production",
          onHeadPrepared: buildOptions?.onHeadPrepared,
        }, displayPathname, scriptNonce);
      },
      cleanPathname,
      displayPathname,
      clearRequestContext() {
        __clearRequestContext();
      },
      createRscOnErrorHandler(pathname, routePath, overrides) {
        return createRscOnErrorHandler(request, pathname, routePath, overrides);
      },
      draftModeSecret: __draftModeSecret,
      dynamicConfig: __segmentConfig.dynamicConfig,
      dynamicStaleTimeSeconds: __segmentConfig.dynamicStaleTimeSeconds,
      dynamicParamsConfig: __segmentConfig.dynamicParamsConfig,
      fetchCache: __segmentConfig.fetchCache ?? null,
      isEdgeRuntime: __isEdgeRuntime(__segmentConfig.runtime),
      isStaticGenerationEdgeRuntime: __staticGeneration.isStaticGenerationEdgeRuntime,
      findIntercept(pathname) {
        return findIntercept(
          pathname === cleanPathname ? interceptionPathname : pathname,
          interceptionContext,
          interceptionId,
        );
      },
      generateStaticParams: __generateStaticParams,
      getFontLinks: () => _getSSRFontLinks(__fontOwners),
      getFontPreloads: () => _getSSRFontPreloads(__fontOwners),
      getFontStyles: () => _getSSRFontStyles(__fontOwners),
      getNavigationContext: _getNavigationContext,
      getSourceRoute(sourceRouteIndex) {
        return routes[sourceRouteIndex];
      },
      hasAnyGenerateStaticParams: __generateStaticParams.length > 0,
      hasGenerateStaticParams: __staticGeneration.hasGenerateStaticParams,
      hasPageDefaultExport: !!PageComponent,
      hasPageModule: !!route.page,
      handlerStart,
      htmlLimitedBots: __htmlLimitedBots,
      interceptionContext,
      expireSeconds: __expireTime,
      formState,
      actionError,
      actionFailed,
      isProgressiveActionRender,
      isProduction: process.env.NODE_ENV === "production",
      isRscRequest,
      isrDebug: __isrDebug,
      isrGet: __isrGet,
      isrFallbackShellHtmlKey: __isrFallbackShellHtmlKey,
      isrHtmlKey(pathname) {
        return __isrHtmlKey(pathname === cleanPathname ? cachePathname : pathname);
      },
      isrRscKey(pathname, mountedSlots, requestedRenderMode, requestedInterceptionContext, requestedInterceptionId) {
        return __isrRscKey(
          pathname === cleanPathname ? cachePathname : pathname,
          mountedSlots,
          requestedRenderMode,
          requestedInterceptionContext,
          requestedInterceptionId,
        );
      },
      isrSet: __isrSet,
      loadSsrHandler() {
        return import.meta.viteRsc.loadModule("ssr", "index");
      },
      middlewareContext,
      mountedSlotsHeader,
      params,
      pprFallbackCacheShells,
      pprFallbackShell,
      pprRuntime: ${cacheComponents ? "__appPagePprRuntime" : "undefined"},
      renderedConcreteUrlPaths,
      resumeRoutingAfterMiss,
      skipStaticParamsValidation,
      staticParamsValidationParams,
      rootParams,
      probeLayoutAt(li) {
        return __probeAppPageLayout({
          layoutIndex: li,
          makeThenableParams,
          matchedParams: params,
          route,
        });
      },
      renderErrorBoundaryPage(renderErr, errorOrigin, renderParams = params, renderRoute = route, renderIsEdgeRuntime) {
        const __activeIntercept = findIntercept(
          interceptionPathname,
          interceptionContext,
          interceptionId,
        );
        return __fallbackRenderer.renderErrorBoundary(renderRoute, renderErr, isRscRequest, request, renderParams, scriptNonce, middlewareContext, {
          // The runtime dispatch resolved for the render: an interception's own.
          isEdgeRuntime: renderIsEdgeRuntime ?? __isEdgeRuntime(__segmentConfig.runtime),
          routePathname: cleanPathname,
          sourcePageSegments: __activeIntercept?.slotKey === __SIBLING_PAGE_INTERCEPT_SLOT_KEY
            ? __activeIntercept.sourcePageSegments
            : null,
        }, errorOrigin);
      },
      renderHttpAccessFallbackPage(statusCode, opts, currentMiddlewareContext) {
        const __activeIntercept = findIntercept(
          interceptionPathname,
          interceptionContext,
          interceptionId,
        );
        return __fallbackRenderer.renderHttpAccessFallback(opts.routeMiss ? null : (opts.route ?? route), statusCode, isRscRequest, request, opts, scriptNonce, currentMiddlewareContext, {
          isEdgeRuntime: !opts.routeMiss && (opts.isEdgeRuntime ?? __isEdgeRuntime(__segmentConfig.runtime)),
          routePathname: cleanPathname,
          sourcePageSegments: !opts.routeMiss && __activeIntercept?.slotKey === __SIBLING_PAGE_INTERCEPT_SLOT_KEY
            ? __activeIntercept.sourcePageSegments
            : null,
        });
      },
      renderToReadableStream,
      prerenderToReadableStream,
      request,
      revalidateSeconds: __segmentConfig.revalidateSeconds,
      renderedPathAndSearch,
      resolveRouteFetchCacheMode(targetRoute) {
        return __resolveRouteFetchCacheMode(targetRoute);
      },
      resolveRouteRevalidateSeconds(targetRoute) {
        return __resolveRouteRevalidateSeconds(targetRoute);
      },
      resolveRouteDynamicConfig(targetRoute) {
        return __resolveRouteDynamicConfig(targetRoute);
      },
      resolveRouteStaticEligible(targetRoute) {
        return __resolveRouteStaticEligible(targetRoute);
      },
      rootForbiddenModule,
      rootNotFoundModule,
      rootUnauthorizedModule,
      route,
      runWithSuppressedHookWarning(probe) {
        return suppressHookWarningAls.run(true, probe);
      },
      scheduleBackgroundRegeneration(key, renderFn, errorContext) {
        __triggerBackgroundRegeneration(key, renderFn, errorContext);
      },
      scriptNonce,
      searchParams,
      setNavigationContext,
      renderMode,
      renderWholeDocument,
    });
  },
  async dispatchMatchedRouteHandler({
    bypassInterceptionContextCache,
    cachePathname,
    cleanPathname,
    middlewareContext,
    params,
    renderNotFound,
    request,
    resumeRoutingAfterMiss,
    route,
    searchParams,
  }) {
    const { dispatchAppRouteHandler: __dispatchAppRouteHandler } =
      await __loadAppRouteHandlerDispatch();
    return __dispatchAppRouteHandler({
      basePath: __basePath,
      bypassSharedCache: bypassInterceptionContextCache,
      cleanPathname,
      clearRequestContext() {
        __clearRequestContext();
      },
      draftModeSecret: __draftModeSecret,
      i18n: __i18nConfig,
      trailingSlash: __trailingSlash,
      skipTrailingSlashRedirect: ${JSON.stringify(config?.skipTrailingSlashRedirect ?? false)},
      isrDebug: __isrDebug,
      isrGet: __isrGet,
      isrRouteKey(pathname) {
        return __isrRouteKey(pathname === cleanPathname ? cachePathname : pathname);
      },
      isrSet: __isrSet,
      middlewareContext,
      middlewareRequestHeaders: middlewareContext.requestHeaders,
      params,
      renderNotFound,
      request,
      route: {
        pattern: route.pattern,
        routeHandler: route.routeHandler,
        routeSegments: route.routeSegments,
      },
      resumeRoutingAfterMiss,
      scheduleBackgroundRegeneration: __triggerBackgroundRegeneration,
      searchParams,
    });
  },
  ${
    instrumentationPath
      ? `ensureInstrumentation(ctx) {
    return __ensureInstrumentation(ctx);
  },`
      : ""
  }
  ${
    hasServerActions
      ? `
  async handleProgressiveActionRequest({
    actionId,
    cleanPathname,
    contentType,
    middlewareContext,
    request,
    routeMatch,
  }) {
    const {
      handleProgressiveServerActionRequest: __handleProgressiveServerActionRequest,
      isProgressiveServerActionRequest: __isProgressiveServerActionRequest,
      readActionFormDataWithLimit: __readFormDataWithLimit,
    } = await __loadAppServerActionExecution();
    const {
      areServerActionsOwnedByRoute: __areServerActionsOwnedByRoute,
      createForwardedActionContext: __createForwardedActionContext,
      forwardServerActionIfNeeded: __forwardServerActionIfNeeded,
    } = await __loadAppActionForwarding();
    // A multipart form POST to a page is always a server-action attempt, so a
    // body that decodes to no action must surface as 404 action-not-found
    // (#1340). Route handlers and Pages routes never reach this dispatch
    // (#3886) and unmatched routes fall through, so only flag page routes.
    // The __loadPage marker is static and available before lazy module
    // hydration.
    //
    // Only the progressive (multipart, no actionId) POST path consults
    // hasPageRoute, so skip the route match entirely for every other request
    // rather than re-matching on each App Router request.
    const __isProgressiveAction = __isProgressiveServerActionRequest(
      request,
      contentType,
      actionId,
    );
    const __hasPageRoute = Boolean(__isProgressiveAction && routeMatch?.route.__loadPage);
    return __handleProgressiveServerActionRequest({
      actionId,
      allowedOrigins: __allowedOrigins,
      basePath: __basePath,
      cleanPathname,
      clearRequestContext() {
        __clearRequestContext();
      },
      contentType,
      createServerManifest: _createServerManifest,
      decodeAction: _decodeAction,
      decodeFormState: _decodeFormState,
      getAndClearPendingCookies,
      getDraftModeCookieHeader,
      // Without an action-owner manifest (dev), the action the form runs is
      // checked by loading it before the form is decoded.
      loadServerAction: __VINEXT_ACTION_OWNERS() ? undefined : loadServerAction,
      forwardAction(__progressiveActionId) {
        return __forwardServerActionIfNeeded({
          actionId: __progressiveActionId,
          actionOwners: __VINEXT_ACTION_OWNERS(),
          allowedOrigins: __allowedOrigins,
          basePath: __basePath,
          clearRequestContext: __clearRequestContext,
          currentRoutePattern: routeMatch?.route.pattern ?? null,
          dispatch(__forwardRequest) {
            return __appRscHandler(
              __forwardRequest,
              __createForwardedActionContext(__getRequestExecutionContext()),
            );
          },
          middlewareContext,
          request,
        });
      },
      validateActionReferences(__progressiveActionIds) {
        return __areServerActionsOwnedByRoute(
          __VINEXT_ACTION_OWNERS(),
          __progressiveActionIds,
          routeMatch?.route.pattern ?? null,
        );
      },
      hasPageRoute: __hasPageRoute,
      currentRoute: routeMatch?.route ?? null,
      maxActionBodySize: __MAX_ACTION_BODY_SIZE,
      middlewareHeaders: middlewareContext.headers,
      readFormDataWithLimit: __readFormDataWithLimit,
      reportRequestError: _reportRequestError,
      request,
      routePattern: routeMatch?.route.pattern ?? cleanPathname,
      setHeadersAccessPhase,
    });
  },
  async handleServerActionRequest({
    actionId,
    cleanPathname,
    contentType,
    interceptionContext,
    isRscRequest,
    middlewareContext,
    mountedSlotsHeader,
    request,
    scriptNonce,
    routeMatch,
    routePathname,
    dispatchRedirectTargetRequest,
    sourceConfigHeaders,
    searchParams,
  }) {
    const {
      areServerActionsOwnedByRoute: __areServerActionsOwnedByRoute,
      createForwardedActionContext: __createForwardedActionContext,
      forwardServerActionIfNeeded: __forwardServerActionIfNeeded,
    } = await __loadAppActionForwarding();
    const __currentActionMatch = routeMatch;
    const __forwardResponse = await __forwardServerActionIfNeeded({
      actionId,
      actionOwners: __VINEXT_ACTION_OWNERS(),
      allowedOrigins: __allowedOrigins,
      basePath: __basePath,
      clearRequestContext: __clearRequestContext,
      currentRoutePattern: __currentActionMatch?.route.pattern ?? null,
      dispatch(__forwardRequest) {
        return __appRscHandler(
          __forwardRequest,
          __createForwardedActionContext(__getRequestExecutionContext()),
        );
      },
      middlewareContext,
      request,
    });
    if (__forwardResponse) return __forwardResponse;
    const {
      handleServerActionRscRequest: __handleServerActionRscRequest,
      readActionBodyWithLimit: __readBodyWithLimit,
      readActionFormDataWithLimit: __readFormDataWithLimit,
    } = await __loadAppServerActionExecution();
    const __actionMatch = routeMatch;
    if (__actionMatch) await __ensureRouteLoaded(__actionMatch.route);
    const __actionIsEdgeRuntime = __actionMatch
      ? __isEdgeRuntime(__resolveRouteRuntime(__actionMatch.route))
      : false;
    return __handleServerActionRscRequest({
      actionId,
      ensureRouteLoaded: __ensureRouteLoaded,
      allowedOrigins: __allowedOrigins,
      basePath: __basePath,
      isEdgeRuntime: __actionIsEdgeRuntime,
      buildPageElement({
        route: actionRoute,
        params: actionParams,
        cleanPathname: actionCleanPathname,
        interceptOpts,
        searchParams: actionSearchParams,
        isRscRequest: actionIsRscRequest,
        request: actionRequest,
        mountedSlotsHeader: actionMountedSlotsHeader,
        renderMode: actionRenderMode,
        observeMetadataSearchParamsAccess,
        observePageSearchParamsAccess,
        isForceStatic,
        scriptNonce: targetScriptNonce,
      }) {
        return buildPageElements(actionRoute, actionParams, actionCleanPathname, {
          opts: interceptOpts,
          searchParams: actionSearchParams,
          isRscRequest: actionIsRscRequest,
          request: actionRequest,
          mountedSlotsHeader: actionMountedSlotsHeader,
          renderMode: actionRenderMode,
          observeMetadataSearchParamsAccess: observeMetadataSearchParamsAccess === true,
          observePageSearchParamsAccess: observePageSearchParamsAccess === true,
          isForceStatic: isForceStatic === true,
        }, actionCleanPathname, targetScriptNonce ?? scriptNonce);
      },
      cleanPathname,
      clearRequestContext() {
        __clearRequestContext();
      },
      contentType,
      currentRouteMatch: __actionMatch,
      currentRoutePathname: routePathname,
      createNotFoundElement(actionRouteId) {
        return {
          ...__AppElementsWire.createMetadataEntries({
            interceptionContext: null,
            rootLayoutTreePath: null,
            routeId: actionRouteId,
          }),
          [actionRouteId]: createElement("div", null, "Page not found"),
        };
      },
      createPayloadRouteId(pathnameToRender, currentInterceptionContext) {
        return __AppElementsWire.encodeRouteId(pathnameToRender, currentInterceptionContext);
      },
      createRscOnErrorHandler(actionRequest, actionPathname, routePattern, overrides) {
        return createRscOnErrorHandler(actionRequest, actionPathname, routePattern, overrides);
      },
      createServerManifest: _createServerManifest,
      createTemporaryReferenceSet,
      decodeReply: _decodeReply,
      dispatchRedirectRequest(redirectRequest) {
        return __appRscHandler(redirectRequest, undefined);
      },
      draftModeSecret: __draftModeSecret,
      findIntercept(pathnameToMatch) {
        return findIntercept(pathnameToMatch, interceptionContext);
      },
      getAndClearPendingCookies,
      getDraftModeCookieHeader,
      getRouteParamNames(sourceRoute) {
        return sourceRoute.params;
      },
      getSourceRoute(sourceRouteIndex) {
        return routes[sourceRouteIndex];
      },
      isRscRequest,
      loadServerAction,
      validateActionReferences(__argumentActionIds) {
        return __areServerActionsOwnedByRoute(
          __VINEXT_ACTION_OWNERS(),
          __argumentActionIds,
          __actionMatch?.route.pattern ?? null,
        );
      },
      maxActionBodySize: __MAX_ACTION_BODY_SIZE,
      maxActionBodySizeLabel: __MAX_ACTION_BODY_SIZE_LABEL,
      middlewareHeaders: middlewareContext.headers,
      middlewareRequestHeaders: middlewareContext.requestHeaders,
      middlewareStatus: middlewareContext.status,
      mountedSlotsHeader,
      readBodyWithLimit: __readBodyWithLimit,
      readFormDataWithLimit: __readFormDataWithLimit,
      renderToReadableStream,
      reportRequestError: _reportRequestError,
      resolveRouteFetchCacheMode(targetRoute) {
        return __resolveRouteFetchCacheMode(targetRoute);
      },
      resolveRouteRevalidateSeconds(targetRoute) {
        return __resolveRouteRevalidateSeconds(targetRoute);
      },
      resolveRouteDynamicConfig(targetRoute) {
        return __resolveRouteDynamicConfig(targetRoute);
      },
      request,
      dispatchRedirectTargetRequest,
      sourceConfigHeaders,
      sanitizeErrorForClient(error) {
        return __sanitizeErrorForClient(error);
      },
      searchParams,
      setHeadersAccessPhase,
      setNavigationContext,
      toInterceptOpts(intercept) {
        return {
          interceptionId: intercept.interceptionId,
          interceptGraphId: intercept.interceptionGraphId,
          interceptionContext,
          interceptLayouts: intercept.interceptLayouts,
          interceptLayoutSegments: intercept.interceptLayoutSegments,
          interceptBranchSegments: intercept.interceptBranchSegments,
          interceptBranchSlots: intercept.interceptBranchSlots ?? null,
          interceptNotFoundBranchSegments: intercept.interceptNotFoundBranchSegments,
          interceptNotFound: intercept.notFound,
          interceptNotFoundTreePosition: intercept.notFoundTreePosition,
          interceptForbiddens: intercept.interceptForbiddens,
          interceptForbiddenTreePositions: intercept.interceptForbiddenTreePositions,
          interceptUnauthorizeds: intercept.interceptUnauthorizeds,
          interceptUnauthorizedTreePositions: intercept.interceptUnauthorizedTreePositions,
          interceptErrors: intercept.interceptErrors,
          interceptErrorTreePositions: intercept.interceptErrorTreePositions,
          interceptNotFounds: intercept.interceptNotFounds,
          interceptNotFoundTreePositions: intercept.interceptNotFoundTreePositions,
          interceptSlotId: intercept.slotId,
          interceptSlotKey: intercept.slotKey,
          interceptSourceMatchedUrl: interceptionContext,
          interceptSourcePageSegments: intercept.sourcePageSegments,
          interceptTargetPatternParts: intercept.targetPatternParts,
          interceptTargetRouteGraphId: intercept.targetRouteGraphId,
          interceptPage: intercept.page,
          interceptParams: intercept.matchedParams,
        };
      },
    });
  },
  `
      : ""
  }
  i18nConfig: __i18nConfig,
  ${
    hasPagesDir
      ? `loadPrerenderPagesRoutes: __loadPrerenderPagesRoutes,
  loadPrerenderPagesAppComponent: __loadPrerenderPagesAppComponent,
  loadPrerenderPagesErrorPageRoute: __loadPrerenderPagesErrorPageRoute,`
      : ""
  }
  ${
    (metadataRoutes?.length ?? 0) > 0
      ? `async getPrerenderMetadataRoutePaths(request) {
    const {
      getPrerenderableMetadataRoutePaths: __getPrerenderableMetadataRoutePaths,
      getWarmableMetadataRoutes: __getWarmableMetadataRoutes,
    } = await __loadMetadataRouteResponse();
    return request.warm
      ? __getWarmableMetadataRoutes(metadataRoutes, request)
      : __getPrerenderableMetadataRoutePaths(metadataRoutes);
  },`
      : ""
  }
  ${
    (metadataRoutes?.length ?? 0) > 0
      ? `async isMetadataRoutePath(cleanPathname) {
    const { isMetadataRouteRequestPath: __isMetadataRouteRequestPath } =
      await __loadMetadataRouteResponse();
    return __isMetadataRouteRequestPath(metadataRoutes, cleanPathname);
  },
  async metadataRouteAnswersPath(pathname) {
    const { metadataRouteAnswersRewrittenPath: __metadataRouteAnswersRewrittenPath } =
      await __loadMetadataRouteResponse();
    return __metadataRouteAnswersRewrittenPath(metadataRoutes, pathname);
  },`
      : ""
  }
  ${
    (metadataRoutes?.length ?? 0) > 0
      ? `async handleMetadataRouteRequest(cleanPathname, routePathname) {
    const { handleMetadataRouteRequest: __handleMetadataRouteRequest } =
      await __loadMetadataRouteResponse();
    return __handleMetadataRouteRequest({
      metadataRoutes,
      cleanPathname,
      isrGet: __isrGet,
      isrRouteKey: __isrRouteKey,
      isrSet: __isrSet,
      makeThenableParams,
      routePathname,
      scheduleBackgroundRegeneration: __triggerBackgroundRegeneration,
    });
  },`
      : ""
  }
  matchRoute,
  matchRequestRoute,
  matchRawRequestRoute,
  hasInterceptionId,
  matchInterceptRoute(pathname, sourcePathname, interceptionId, acceptsSourceWithoutSlot) {
    const intercept = findIntercept(pathname, sourcePathname, interceptionId, acceptsSourceWithoutSlot);
    if (!intercept) return null;
    const route = routes[intercept.sourceRouteIndex];
    const authorizationRoute = routes[intercept.authorizationSourceRouteIndex];
    if (!route || !authorizationRoute) return null;
    const pickParams = (targetRoute, source) => {
      const params = Object.create(null);
      for (const name of targetRoute.params) {
        if (Object.prototype.hasOwnProperty.call(source, name)) params[name] = source[name];
      }
      return params;
    };
    return {
      authorizationParams: pickParams(authorizationRoute, intercept.authorizationSourceParams),
      authorizationRoute,
      interceptionSourceIsConcrete: intercept.sourceRouteIsConcrete,
      interceptionRendersRootOwnerFromRouteMiss: intercept.rendersRootOwnerFromRouteMiss,
      interceptionSourceLacksSlot: intercept.sourceRouteLacksSlot,
      interceptionRendersWholeInterceptingRoute: intercept.rendersWholeInterceptingRoute,
      interceptionRendersTargetLayouts: intercept.rendersTargetLayouts,
      interceptionRawRendersTargetLayouts: intercept.rawRendersTargetLayouts,
      route,
      params: pickParams(route, intercept.sourceMatchedParams),
    };
  },
  ${
    middlewarePath
      ? `runMiddleware({ cleanPathname, context, externalRewriteRequest, hadBasePath, isDataRequest, middlewareRequest, proxyExternalRewrite, request, restoreLocaleRootTrailingSlash, validateExternalRewriteRequest }) {
    return __applyAppMiddleware({
      basePath: __basePath,
      cleanPathname,
      context,
      externalRewriteRequest,
      hadBasePath,
      filePath: ${JSON.stringify(middlewarePath ? toSlash(middlewarePath) : "")},
      i18nConfig: __i18nConfig,
      isDataRequest,
      isProxy: ${JSON.stringify(isProxyFile(middlewarePath))},
      middlewareRequest,
      module: middlewareModule,
      proxyExternalRewrite,
      request,
      restoreLocaleRootTrailingSlash,
      skipTrailingSlashRedirect: ${JSON.stringify(config?.skipTrailingSlashRedirect ?? false)},
      trailingSlash: __trailingSlash,
      validateExternalRewriteRequest,
    });
  },`
      : ""
  }
  publicFiles: __publicFiles,
  renderNotFound({ isRscRequest, matchedParams, middlewareContext, request, route, scriptNonce }) {
    const __isEdge = route ? __isEdgeRuntime(__resolveRouteRuntime(route)) : false;
    return __fallbackRenderer.renderNotFound(route, isRscRequest, request, matchedParams, scriptNonce, middlewareContext, { isEdgeRuntime: __isEdge });
  },
  ${
    hasPagesDir
      ? `async matchPagesRoute(pathname, request, noFallbackRoutes) {
    return __matchPagesFallbackRoute(await __ensureHybridPagesApplication(), pathname, request, noFallbackRoutes);
  },
  async renderPagesFallback({ allowRscDocumentFallback, appRouteMatch, discardsDynamicPageRender, dispatchPagesResponseStage, initialResponseHeaders, isDataRequest, isRscRequest, matchKind, middlewareContext, noFallbackRoutes, pathname, pagesDataRequest, request, requestBasePath, returnNoFallbackRejection, sharedAcrossHosts, url }) {
    return __renderPagesFallback(
      { allowRscDocumentFallback, appRouteMatch, discardsDynamicPageRender, initialResponseHeaders, isDataRequest, isRscRequest, matchKind, middlewareContext, noFallbackRoutes, pathname, pagesDataRequest, request, requestBasePath, returnNoFallbackRejection, sharedAcrossHosts, url },
      {
        async loadPagesEntry() {
          const __pagesEntry = await __ensureHybridPagesApplication();
          if (!dispatchPagesResponseStage) {
            return __pagesEntry;
          }
          return {
            ...__pagesEntry,
            ...(typeof __pagesEntry.handleApiRoute === "function"
              ? {
                  handleApiRoute(stageRequest) {
                    return dispatchPagesResponseStage(stageRequest, "api");
                  },
                }
              : {}),
            ...(typeof __pagesEntry.renderPage === "function"
              ? {
                  renderPage(stageRequest, pagesUrl, _query, _ctx, _middlewareHeaders, renderOptions) {
                    const excluded = renderOptions?.noFallbackRoutes?.length ? new Set(renderOptions.noFallbackRoutes) : undefined;
                    const route = __pagesEntry.matchPageRoute?.(pagesUrl, stageRequest, excluded)?.route;
                    return dispatchPagesResponseStage(stageRequest, "page", route?.dataKind, __pagesEntry.hasRequestAwareDocument, route?.runsInitialProps === true, renderOptions?.reportNoFallback ? { routes: renderOptions.noFallbackRoutes ?? [] } : undefined);
                  },
                }
              : {}),
          };
        },
        buildRequestHeaders: __buildRequestHeadersFromMiddlewareResponse,
        applyRouteHandlerMiddlewareContext: __applyRouteHandlerMiddlewareContext,
        getDraftModeCookieHeader,
      }
    );
  },`
      : ""
  }
  rootParamNamesByPattern: rootParamNamesMap,
  setNavigationContext,
  skipProxyUrlNormalize: ${JSON.stringify(config?.skipProxyUrlNormalize ?? false)},
  skipTrailingSlashRedirect: ${JSON.stringify(config?.skipTrailingSlashRedirect ?? false)},
  staticParamsMap: generateStaticParamsMap,
  trailingSlash: __trailingSlash,
  validateDevRequestOrigin: __validateDevRequestOrigin,
${
  responseStageOnly
    ? `};
export default {
  handleResponseStage(request, ctx, props, options) {
    return __renderAppWorkerResponseStage(__responseStageOptions, request, ctx, props, options);
  },
};`
    : `});
export default __appRscHandler;`
}

import { trackDevHmrGeneration as __trackDevHmrGeneration } from "vinext/shims/internal/dev-hmr-generation";

if (import.meta.hot) {
  // Dev "use cache: private" keys carry this count, like Next.js's HMR refresh
  // hash, so no persisted entry outlives a server edit. It advances when this
  // entry is evaluated, and before and after every update the RSC runner
  // applies, wherever its HMR boundary is.
  __trackDevHmrGeneration(import.meta.hot);
  import.meta.hot.accept();
}
`;
}

/** Generate the response-only App RSC graph used by the named cache stage. */
export function generateAppResponseRscEntry(
  appDir: string,
  routes: AppRoute[],
  _middlewarePath?: string | null,
  metadataRoutes?: MetadataFileRoute[],
  globalErrorPath?: string | null,
  basePath?: string,
  trailingSlash?: boolean,
  config?: AppRouterConfig,
  instrumentationPath?: string | null,
): string {
  return generateRscEntry(
    appDir,
    routes,
    null,
    metadataRoutes,
    globalErrorPath,
    basePath,
    trailingSlash,
    config,
    instrumentationPath,
    true,
  );
}

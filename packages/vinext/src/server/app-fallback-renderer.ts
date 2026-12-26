import type { ReactNode } from "react";
import type { NavigationContext } from "vinext/shims/navigation";
import type { AppPageParams } from "./app-page-boundary.js";
import {
  renderAppPageErrorBoundary,
  renderAppPageHttpAccessFallback,
  type AppPageBoundaryRoute,
} from "./app-page-boundary-render.js";
import { DEFAULT_GLOBAL_ERROR_MODULE } from "./default-global-error-module.js";
import { NO_STORE_CACHE_CONTROL } from "./cache-control.js";
import {
  VINEXT_PRERENDER_NOT_FOUND_DYNAMIC,
  VINEXT_PRERENDER_NOT_FOUND_FORCE_DYNAMIC,
  VINEXT_PRERENDER_NOT_FOUND_RENDER_ERROR,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_PRERENDER_STATIC_EXPORT_HEADER,
} from "./headers.js";
import {
  DEFAULT_GLOBAL_NOT_FOUND_MODULE,
  withDefaultLayout,
} from "./default-global-not-found-module.js";
import { DEFAULT_NOT_FOUND_MODULE } from "./default-http-access-fallback-modules.js";
import { shareIsolatePromise } from "./isolate-shared-promise.js";
import type { AppPageFontPreload } from "./app-page-execution.js";
import type { AppPageMiddlewareContext } from "./app-page-response.js";
import type { AppPageSsrHandler } from "./app-page-stream.js";
import type { MetadataFileRoute } from "./metadata-routes.js";
import type { AppElements } from "./app-elements.js";
import type { AppPageFallbackRouteHead, ApplyAppPageFileBasedMetadata } from "./app-page-head.js";
import type { AppPageInterceptOptions } from "./app-page-element-builder.js";
import { shouldServeStreamingMetadata } from "./streaming-metadata.js";
import { runOutsideRequestScopes } from "vinext/shims/internal/als-registry";
import { setCurrentFetchRoute } from "vinext/shims/fetch-cache-state";
import {
  setCurrentFetchCacheMode,
  setCurrentForceDynamicFetchDefault,
} from "vinext/shims/fetch-cache";
import { resolveAppPageSegmentConfig } from "./app-segment-config.js";
import {
  NOT_FOUND_PAGE_ROUTE,
  runInPageRenderScope,
} from "vinext/shims/internal/request-api-phase";
import type { AppRenderErrorContextOverrides } from "./app-rsc-error-handler.js";
import type { DynamicSegmentBailout } from "./app-segment-default-export.js";
import type { FontOwners } from "vinext/shims/font-utils";

// oxlint-disable-next-line @typescript-eslint/no-explicit-any
type AppPageComponent = import("react").ComponentType<any>;
type AppPageModule = Record<string, unknown> & {
  default?: AppPageComponent | null | undefined;
};
type AppPageBoundaryOnError = (
  error: unknown,
  requestInfo: unknown,
  errorContext: unknown,
) => unknown;

/**
 * Next.js renders a route miss's 404 as its own /_not-found page, whose loader
 * tree is the root layout (global-not-found when enabled) over the not-found
 * page. createComponentTree copies those modules' `fetchCache` into the work
 * store, and sets `forceDynamic` for `dynamic = "force-dynamic"`, before they
 * render (server/app-render/create-component-tree.tsx), so the page's fetches
 * read them, not those of a route the miss came from.
 * https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/webpack/loaders/next-app-loader/index.ts
 */
function applyNotFoundPageFetchConfig(
  layouts: readonly (AppPageModule | null | undefined)[],
  page: AppPageModule | null | undefined,
): void {
  const segment = (module: AppPageModule | null | undefined) =>
    module ? { dynamic: module.dynamic, fetchCache: module.fetchCache } : null;
  const config = resolveAppPageSegmentConfig({
    layouts: layouts.map(segment),
    page: segment(page),
  });
  setCurrentFetchCacheMode(config.fetchCache ?? null);
  setCurrentForceDynamicFetchDefault(config.dynamicConfig === "force-dynamic");
}

type AppFallbackRendererRootBoundaries<TModule extends AppPageModule = AppPageModule> = {
  rootForbiddenModule?: TModule | null;
  rootLayouts: readonly (TModule | null | undefined)[];
  rootNotFoundModule?: TModule | null;
  rootUnauthorizedModule?: TModule | null;
};

type AppFallbackRendererFontProviders = {
  buildFontLinkHeader: (preloads: readonly AppPageFontPreload[] | null | undefined) => string;
  /**
   * The font owners of the render of `route`, of a render without one, or of
   * the standalone global-not-found render.
   */
  getFontOwners: (
    route: { pattern?: string } | null,
    render?: "global-not-found",
  ) => FontOwners | Promise<FontOwners>;
  getFontLinks: (owners?: FontOwners) => string[];
  getFontPreloads: (owners?: FontOwners) => AppPageFontPreload[];
  getFontStyles: (owners?: FontOwners) => string[];
  /** The stylesheets of the owners' server font CSS modules. */
  getFontStylesheets?: (owners: FontOwners) => Promise<string[]>;
  /** next.config's `crossOrigin` for those stylesheets. */
  fontCrossOrigin?: "anonymous" | "use-credentials";
};

type AppRootSegmentLoader<TModule> = (() => Promise<TModule>) | null;

type AppRootSegmentLoaders<TModule> = {
  layout?: AppRootSegmentLoader<TModule>;
  /**
   * Next.js loads the root template before the layout's segment config can
   * bail out of the render, so its module runs (and can fail the 404) even
   * when the page is left to runtime from there.
   */
  template?: AppRootSegmentLoader<TModule>;
  error: AppRootSegmentLoader<TModule>;
  loading: AppRootSegmentLoader<TModule>;
  forbidden: AppRootSegmentLoader<TModule>;
  unauthorized: AppRootSegmentLoader<TModule>;
};

type AppFallbackRendererOptions<TModule extends AppPageModule = AppPageModule> = {
  applyFileBasedMetadata?: ApplyAppPageFileBasedMetadata;
  clearRequestContext: () => void;
  createRscOnErrorHandler: (
    request: Request,
    pathname: string,
    routePath: string,
    overrides?: AppRenderErrorContextOverrides,
  ) => AppPageBoundaryOnError;
  fontProviders: AppFallbackRendererFontProviders;
  getAndClearPendingCookies?: () => string[];
  getNavigationContext: () => NavigationContext | null;
  globalErrorModule?: TModule | null;
  /** Whether experimental.globalNotFound is enabled for route-miss 404s. */
  globalNotFoundEnabled?: boolean;
  /**
   * next.config `experimental.authInterrupts`. Next.js loads the root
   * forbidden and unauthorized files, and so checks their default exports,
   * only when on.
   */
  authInterrupts?: boolean;
  /** Whether the app has a root `app/layout`, rather than only route-group root layouts. */
  hasAppRootLayout?: boolean;
  /**
   * Lazy loaders of the app directory's own layout, template, error, loading,
   * forbidden and unauthorized files. Next.js's /_not-found root segment holds them, so
   * dev and the build's prerender check them on a route miss. The layout is
   * scanned on its own, so an app without a page that lists it checks it too.
   */
  appRootSegmentLoaders?: AppRootSegmentLoaders<TModule>;
  /** `app/not-found` in an app without `app/layout`, which renders in a default layout. */
  appNotFoundModule?: TModule | null;
  /**
   * Loader for the user's `app/global-not-found.tsx` module. When provided,
   * route-miss 404s render this module as a standalone document (skipping the
   * root layout) because it ships its own `<html>` and `<body>`. Page-triggered
   * `notFound()` calls continue to use the regular `not-found.tsx` boundary
   * inside layouts.
   *
   * Passed as a deferred loader (rather than the resolved module) so the
   * generated RSC entry can use `() => import(...)` for chunk isolation.
   * Without that isolation, the bundler co-locates global-not-found's CSS
   * with the root layout's CSS in a single chunk and the CSS minifier
   * (lightningcss) drops overlapping declarations as dead code — breaking
   * the cascade for route-miss 404s where only global-not-found is rendered.
   *
   * @see https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx
   * @see Next.js test: test/e2e/app-dir/initial-css-order/initial-css-order.test.ts
   */
  loadGlobalNotFoundModule?: (() => Promise<TModule | null | undefined>) | null;
  makeThenableParams: (params: AppPageParams) => unknown;
  metadataRoutes: MetadataFileRoute[];
  /** Configured next.config `basePath`, threaded into file-based metadata href emission. */
  basePath?: string;
  /** Configured next.config `trailingSlash`, threaded into canonical URL rendering. */
  trailingSlash?: boolean;
  /**
   * Serialized next.config `htmlLimitedBots` regexp source. Used to decide, per
   * request user-agent, whether a `generateMetadata()` redirect thrown from a
   * fallback boundary should stream (200) or block (307) — matching the
   * matched-page dispatch path via `shouldServeStreamingMetadata`.
   */
  htmlLimitedBots?: string;
  resolveChildSegments: (
    routeSegments: readonly string[],
    treePosition: number,
    params: AppPageParams,
  ) => string[];
  rootBoundaries: AppFallbackRendererRootBoundaries<TModule>;
  rscRenderer: (
    element: ReactNode | AppElements,
    options: { onError: AppPageBoundaryOnError },
  ) => ReadableStream<Uint8Array>;
  sanitizer: (error: Error) => Error;
  ssrLoader: () => Promise<AppPageSsrHandler>;
};

type AppFallbackRendererCallContext = {
  /**
   * Whether the matched (or invoking) route opts into Next.js' edge runtime via
   * `export const runtime = "edge"`. Propagated so boundary/error/not-found
   * responses carry `x-edge-runtime: 1` for edge routes, matching the page
   * render path. Defaults to `false` when no route is matched.
   */
  isEdgeRuntime?: boolean;
  routePathname?: string;
  sourcePageSegments?: readonly string[] | null;
};

type AppFallbackRenderer<TModule extends AppPageModule = AppPageModule> = {
  renderErrorBoundary: (
    route: AppPageBoundaryRoute<TModule> | null,
    error: unknown,
    isRscRequest: boolean,
    request: Request,
    matchedParams: AppPageParams | undefined,
    scriptNonce: string | undefined,
    middlewareContext: AppPageMiddlewareContext,
    callContext?: AppFallbackRendererCallContext,
    errorOrigin?: "rsc" | "ssr",
  ) => Promise<Response | null>;
  renderHttpAccessFallback: (
    route: AppPageBoundaryRoute<TModule> | null,
    statusCode: number,
    isRscRequest: boolean,
    request: Request,
    opts: {
      boundaryComponent?: AppPageComponent | null;
      boundaryModule?: TModule | null;
      /** Boundary whose metadata the head uses, when not `boundaryModule`. */
      headBoundaryModule?: TModule | null;
      /** Layouts whose metadata the head uses, when more than `layouts`. */
      headLayouts?: readonly (TModule | null | undefined)[] | null;
      intercept?: AppPageInterceptOptions<TModule> | null;
      /** The document may be stored, so it must not carry the request's query. */
      isCacheCandidate?: boolean;
      layouts?: readonly (TModule | null | undefined)[] | null;
      matchedParams?: AppPageParams;
      /** The route's render threw the signal, so the document keeps the route's head. */
      routeHead?: AppPageFallbackRouteHead | null;
      /** Told when the document's own RSC render fails. */
      onRenderFailure?: (error: unknown) => void;
    },
    scriptNonce: string | undefined,
    middlewareContext: AppPageMiddlewareContext,
    callContext?: AppFallbackRendererCallContext,
  ) => Promise<Response | null>;
  renderNotFound: (
    route: AppPageBoundaryRoute<TModule> | null,
    isRscRequest: boolean,
    request: Request,
    matchedParams: AppPageParams | undefined,
    scriptNonce: string | undefined,
    middlewareContext: AppPageMiddlewareContext,
    callContext?: AppFallbackRendererCallContext,
  ) => Promise<Response | null>;
};

const EMPTY_MW_CTX: AppPageMiddlewareContext = { headers: null, status: null };

export function createAppFallbackRenderer<TModule extends AppPageModule>(
  options: AppFallbackRendererOptions<TModule>,
): AppFallbackRenderer<TModule> {
  const {
    applyFileBasedMetadata,
    basePath = "",
    htmlLimitedBots,
    clearRequestContext,
    createRscOnErrorHandler: buildRscOnErrorHandler,
    fontProviders,
    getAndClearPendingCookies,
    getNavigationContext,
    globalErrorModule,
    globalNotFoundEnabled = false,
    authInterrupts = false,
    appRootSegmentLoaders,
    appNotFoundModule = null,
    hasAppRootLayout = true,
    loadGlobalNotFoundModule,
    makeThenableParams,
    metadataRoutes,
    resolveChildSegments,
    rootBoundaries,
    rscRenderer,
    sanitizer,
    ssrLoader,
    trailingSlash,
  } = options;

  const { rootForbiddenModule, rootLayouts, rootNotFoundModule, rootUnauthorizedModule } =
    rootBoundaries;
  const standaloneAppNotFoundModule = appNotFoundModule && withDefaultLayout(appNotFoundModule);

  // When the app does not define `app/global-error.tsx`, fall back to vinext's
  // built-in default global error component so that uncaught render errors
  // produce the same UI Next.js ships out of the box (matching markup, inline
  // styles, theme CSS, and the "ERROR <digest>" footer for server errors).
  // See packages/vinext/src/shims/default-global-error.tsx and
  // packages/vinext/src/server/default-global-error-module.ts.
  const effectiveGlobalErrorModule: TModule | null =
    globalErrorModule ?? (DEFAULT_GLOBAL_ERROR_MODULE as unknown as TModule);

  // When the app does not define `app/not-found.tsx` (and has not opted into
  // `app/global-not-found.tsx`), fall back to vinext's built-in default
  // not-found component so route-miss 404s render the canonical Next.js
  // markup (status + "This page could not be found." message). Matches the
  // default not-found UI shipped with Next.js's app loader.
  // See packages/vinext/src/shims/default-not-found.tsx and
  // packages/vinext/src/server/default-http-access-fallback-modules.ts.
  const effectiveRootNotFoundModule: TModule | null =
    rootNotFoundModule ?? (DEFAULT_NOT_FOUND_MODULE as unknown as TModule);

  // Cache the result of `loadGlobalNotFoundModule()` so subsequent route-miss
  // 404s in the same worker hit a warm import instead of re-resolving the
  // dynamic chunk. The loader itself is invoked at most once per worker;
  // failures are surfaced on every call so they don't get swallowed.
  //
  // That once-per-worker import happens while the 404-triggering request's
  // scopes are active, and `import()` propagates AsyncLocalStorage into module
  // evaluation — so `runOutsideRequestScopes` keeps global-not-found.tsx's
  // module scope from binding to that first request and serving it to everyone
  // after. Same contract as the route-module loader; see
  // `app-route-module-loader.ts`.
  let globalNotFoundModulePromise: Promise<TModule | null | undefined> | null = null;
  function resolveGlobalNotFoundModule(): Promise<TModule | null | undefined> | null {
    if (!loadGlobalNotFoundModule) return null;
    if (globalNotFoundModulePromise === null) {
      globalNotFoundModulePromise = shareIsolatePromise(
        runOutsideRequestScopes(() => Promise.resolve().then(loadGlobalNotFoundModule)),
      );
    }
    return globalNotFoundModulePromise;
  }

  // The fonts of the render of `route`: its own files' fonts, those of a
  // render without a matched route, or those of global-not-found alone.
  async function routeFontProviders(
    route: { pattern?: string } | null,
    render?: "global-not-found",
  ) {
    const owners = await fontProviders.getFontOwners(route, render);
    return {
      getFontLinks: () => fontProviders.getFontLinks(owners),
      getFontPreloads: () => fontProviders.getFontPreloads(owners),
      getFontStyles: () => fontProviders.getFontStyles(owners),
      getFontStylesheets: () => fontProviders.getFontStylesheets?.(owners) ?? Promise.resolve([]),
      fontCrossOrigin: fontProviders.fontCrossOrigin,
    };
  }

  return {
    async renderHttpAccessFallback(
      route,
      statusCode,
      isRscRequest,
      request,
      opts,
      scriptNonce,
      middlewareContext,
      callContext,
    ) {
      // Decide streaming-vs-blocking metadata redirect behavior per request,
      // matching the matched-page dispatch path. Only affects generateMetadata()
      // redirects thrown while rendering this fallback boundary.
      const serveStreamingMetadata = shouldServeStreamingMetadata(
        request.headers.get("user-agent") ?? "",
        htmlLimitedBots,
      );
      // Next.js renders a route miss's 404 as its own /_not-found/page entry,
      // whose work store route is /_not-found.
      const isNotFoundPage = !route && statusCode === 404;
      if (isNotFoundPage) setCurrentFetchRoute(NOT_FOUND_PAGE_ROUTE);

      // global-not-found.tsx replaces the root layout for route-miss 404s.
      // Only applies when:
      //   - The user defined app/global-not-found.tsx
      //   - The 404 originates from a route miss (no matched route)
      //   - The caller did not already pick a specific boundary component
      // Page-triggered notFound() calls (route is non-null) keep using the
      // regular not-found.tsx boundary inside the route's layouts.
      // See https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx#L495-L520
      const useGlobalNotFound =
        statusCode === 404 && globalNotFoundEnabled && !route && !opts?.boundaryComponent;
      // Without app/layout, Next.js' /_not-found page renders app/not-found,
      // or the built-in not-found, in its default layout rather than a route
      // group's root layout. Every 404 without a matched
      // route renders that page, so a route-group root layout and its
      // not-found never wrap it.
      // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/webpack/loaders/next-app-loader/index.ts
      const useStandaloneNotFound =
        useGlobalNotFound ||
        (statusCode === 404 && !route && !hasAppRootLayout && !opts?.boundaryComponent);

      // A route miss renders Next.js's /_not-found page. Like a route's tree
      // (see buildPageElements), dev and the build's prerender check that its
      // root segment's files default-export a React component: the root
      // layout, or global-not-found in its place, and the root boundaries.
      const renderInvalidNotFoundPage = async (
        loadLayouts: () =>
          | readonly (TModule | null | undefined)[]
          | Promise<readonly (TModule | null | undefined)[]>,
      ): Promise<Response | null> => {
        if (
          statusCode !== 404 ||
          route ||
          opts?.boundaryComponent ||
          (process.env.NODE_ENV !== "development" && process.env.VINEXT_PRERENDER !== "1")
        ) {
          return null;
        }
        const segmentFiles = await import("./app-segment-default-export.js");
        try {
          // Loaded inside the check, so a global-not-found whose module throws
          // fails the 404 as any other root segment file does.
          const layouts = await loadLayouts();
          // The root segment is the app directory's: the root layout (or
          // global-not-found) and the app directory's own boundary files. The
          // not-found page renders below it.
          // Outside the request's scopes, like the route-module loader, so the
          // module's scope never binds to this request
          // (app-route-module-loader.ts).
          const load = (loader: AppRootSegmentLoader<TModule> | undefined) =>
            loader ? runOutsideRequestScopes(() => Promise.resolve().then(loader)) : null;
          // Without a page route that lists app/layout, rootLayouts is empty,
          // but Next.js's /_not-found root segment still holds it, unless
          // global-not-found replaces it.
          const appLayout =
            !hasAppRootLayout && !useGlobalNotFound
              ? await load(appRootSegmentLoaders?.layout)
              : null;
          const notFoundModule = hasAppRootLayout ? rootNotFoundModule : appNotFoundModule;
          const isPrerender = process.env.VINEXT_PRERENDER === "1";
          const isStaticExport =
            isPrerender && request.headers.get(VINEXT_PRERENDER_STATIC_EXPORT_HEADER) === "1";
          // Marks the 404 left to runtime, on a header config and middleware
          // headers can't set; a static export's render that bails out at a
          // force-dynamic segment fails the export, so it's marked apart.
          const leaveToRuntime = (bailout: DynamicSegmentBailout | null) => {
            clearRequestContext();
            const headers = new Headers({
              "Cache-Control": NO_STORE_CACHE_CONTROL,
              [VINEXT_PRERENDER_RENDER_ERROR_HEADER]:
                isStaticExport && bailout === "force-dynamic"
                  ? VINEXT_PRERENDER_NOT_FOUND_FORCE_DYNAMIC
                  : VINEXT_PRERENDER_NOT_FOUND_DYNAMIC,
            });
            return new Response(null, { status: 404, headers });
          };
          // Next.js's build leaves a dynamic /_not-found page to runtime. It
          // reduces the page's segment config from its layouts and its page
          // (the root layout and the not-found file, or global-not-found
          // alone), the last `dynamic` and `revalidate` each segment defines
          // winning, and never prerenders it when that config is
          // `force-dynamic` (revalidate 0 outside Cache Components) or
          // `revalidate = 0` (reduceAppConfig, build/index.ts). It decides
          // from the layout and page modules alone, before the boundary
          // files load. A static export instead renders every page it doesn't
          // prerender (export/index.ts), so there the render below decides.
          if (isPrerender && !isStaticExport) {
            let dynamic: unknown;
            let revalidate: unknown;
            for (const module of [
              ...layouts,
              appLayout,
              useGlobalNotFound ? null : notFoundModule,
            ]) {
              if (module?.dynamic !== undefined) dynamic = module.dynamic;
              if (module?.revalidate !== undefined) revalidate = module.revalidate;
            }
            if (dynamic === "force-dynamic" || revalidate === 0) return leaveToRuntime(null);
          }
          // Next.js loads the root segment's files one at a time, in this
          // order (createComponentTreeInternal), so the first module that
          // throws fails the render before the later ones start.
          await load(appRootSegmentLoaders?.template);
          const rootError = await load(appRootSegmentLoaders?.error);
          const rootLoading = await load(appRootSegmentLoaders?.loading);
          const appForbidden = authInterrupts ? await load(appRootSegmentLoaders?.forbidden) : null;
          const appUnauthorized = authInterrupts
            ? await load(appRootSegmentLoaders?.unauthorized)
            : null;
          const rootSegment = (
            modules: readonly (TModule | null | undefined)[],
            convention: "layout" | "error" | "loading" | "not-found" | "forbidden" | "unauthorized",
          ) => modules.map((module) => ({ module, convention, depth: 0 }));
          // Otherwise the build prerenders it, and the render bails out at a
          // root layout whose own config is dynamic (createComponentTreeInternal),
          // once the root segment's boundary files have loaded. A static
          // export's render goes on to the not-found file, its page segment,
          // and bails out there too.
          const bailout = segmentFiles.assertAppPageSegmentDefaultExports(
            segmentFiles.APP_NOT_FOUND_PAGE_PATH,
            [
              ...rootSegment([...layouts, appLayout], "layout"),
              ...rootSegment([rootError], "error"),
              ...rootSegment([rootLoading], "loading"),
              ...rootSegment([notFoundModule], "not-found"),
              ...(authInterrupts
                ? [
                    ...rootSegment(
                      [hasAppRootLayout ? rootForbiddenModule : appForbidden],
                      "forbidden",
                    ),
                    ...rootSegment(
                      [hasAppRootLayout ? rootUnauthorizedModule : appUnauthorized],
                      "unauthorized",
                    ),
                  ]
                : []),
              ...(isStaticExport && !useGlobalNotFound
                ? [{ module: notFoundModule, convention: "page" as const, depth: 1 }]
                : []),
            ],
          );
          return bailout && isPrerender ? leaveToRuntime(bailout) : null;
        } catch (error) {
          if (process.env.VINEXT_PRERENDER === "1") {
            // Like next build's /_not-found prerender, this fails the 404's:
            // a root file without a component, or one whose module throws.
            clearRequestContext();
            return segmentFiles.createPrerenderRenderErrorResponse(
              error,
              VINEXT_PRERENDER_NOT_FOUND_RENDER_ERROR,
            );
          }
          return this.renderErrorBoundary(
            null,
            error,
            isRscRequest,
            request,
            opts?.matchedParams,
            scriptNonce,
            middlewareContext,
            callContext,
          );
        }
      };

      if (useGlobalNotFound && loadGlobalNotFoundModule) {
        const invalidNotFoundPage = await renderInvalidNotFoundPage(async () => [
          await resolveGlobalNotFoundModule(),
        ]);
        if (invalidNotFoundPage) return invalidNotFoundPage;
        const globalNotFoundModule = await resolveGlobalNotFoundModule();
        const globalNotFoundComponent = globalNotFoundModule?.default ?? null;
        if (globalNotFoundComponent) {
          applyNotFoundPageFetchConfig([globalNotFoundModule], null);
          return renderAppPageHttpAccessFallback({
            applyFileBasedMetadata,
            basePath,
            trailingSlash,
            boundaryComponent: globalNotFoundComponent,
            boundaryModule: globalNotFoundModule ?? null,
            buildFontLinkHeader: fontProviders.buildFontLinkHeader,
            clearRequestContext,
            createRscOnErrorHandler(pathname, routePath, overrides) {
              return buildRscOnErrorHandler(request, pathname, routePath, overrides);
            },
            // It renders without the root layouts, so not with their fonts.
            ...(await routeFontProviders(null, "global-not-found")),
            getAndClearPendingCookies,
            getNavigationContext,
            globalErrorModule: effectiveGlobalErrorModule,
            isEdgeRuntime: callContext?.isEdgeRuntime,
            isRscRequest,
            layoutModules: [],
            loadSsrHandler: ssrLoader,
            makeThenableParams,
            matchedParams: opts?.matchedParams ?? {},
            middlewareContext: middlewareContext ?? EMPTY_MW_CTX,
            metadataRoutes,
            request,
            requestUrl: request.url,
            resolveChildSegments,
            rootForbiddenModule: null,
            rootLayouts: [],
            rootNotFoundModule: null,
            rootUnauthorizedModule: null,
            route: null,
            renderToReadableStream: rscRenderer,
            scriptNonce,
            serveStreamingMetadata,
            onRenderFailure: opts?.onRenderFailure,
            skipLayoutWrapping: true,
            statusCode,
          });
        }
      }

      const invalidNotFoundPage = await renderInvalidNotFoundPage(() =>
        useStandaloneNotFound ? [] : rootLayouts,
      );
      if (invalidNotFoundPage) return invalidNotFoundPage;

      const routeMissRootNotFoundModule = useStandaloneNotFound
        ? ((useGlobalNotFound ? null : standaloneAppNotFoundModule) ??
          (DEFAULT_GLOBAL_NOT_FOUND_MODULE as unknown as TModule))
        : effectiveRootNotFoundModule;
      if (isNotFoundPage && !opts?.boundaryComponent) {
        applyNotFoundPageFetchConfig(
          useStandaloneNotFound ? [] : rootLayouts,
          routeMissRootNotFoundModule,
        );
      }

      return renderAppPageHttpAccessFallback({
        applyFileBasedMetadata,
        basePath,
        trailingSlash,
        boundaryComponent: opts?.boundaryComponent ?? null,
        boundaryModule: opts?.boundaryModule ?? null,
        buildFontLinkHeader: fontProviders.buildFontLinkHeader,
        clearRequestContext,
        createRscOnErrorHandler(pathname, routePath, overrides) {
          return buildRscOnErrorHandler(request, pathname, routePath, overrides);
        },
        // The default global-not-found (no app/global-not-found file) also
        // renders without the root layouts, so not with their fonts.
        ...(await routeFontProviders(
          useStandaloneNotFound ? null : route,
          useGlobalNotFound ? "global-not-found" : undefined,
        )),
        getAndClearPendingCookies,
        getNavigationContext,
        globalErrorModule: effectiveGlobalErrorModule,
        headBoundaryModule: opts?.headBoundaryModule ?? null,
        headLayoutModules: useStandaloneNotFound ? [] : (opts?.headLayouts ?? null),
        intercept: opts?.intercept ?? null,
        isCacheCandidate: opts?.isCacheCandidate,
        isEdgeRuntime: callContext?.isEdgeRuntime,
        isRscRequest,
        layoutModules: useStandaloneNotFound ? [] : (opts?.layouts ?? null),
        loadSsrHandler: ssrLoader,
        makeThenableParams,
        matchedParams: opts?.matchedParams ?? route?.params ?? {},
        middlewareContext: middlewareContext ?? EMPTY_MW_CTX,
        metadataRoutes,
        request,
        requestUrl: request.url,
        resolveChildSegments,
        rootForbiddenModule,
        rootLayouts: useStandaloneNotFound ? [] : rootLayouts,
        // Next.js' default layout is /_not-found's root layout, at the app
        // root, so navigating to a route group's root layout loads a new
        // document.
        rootLayoutTreePath: useStandaloneNotFound && !hasAppRootLayout ? "/" : null,
        rootNotFoundModule: routeMissRootNotFoundModule,
        rootUnauthorizedModule,
        route: useStandaloneNotFound ? null : route,
        routeHead: opts?.routeHead ?? null,
        routePathname: callContext?.routePathname,
        renderToReadableStream: rscRenderer,
        scriptNonce,
        serveStreamingMetadata,
        skipLayoutWrapping: useGlobalNotFound,
        onRenderFailure: opts?.onRenderFailure,
        sourcePageSegments: callContext?.sourcePageSegments,
        statusCode,
      });
    },

    renderNotFound(
      route,
      isRscRequest,
      request,
      matchedParams,
      scriptNonce,
      middlewareContext,
      callContext,
    ) {
      // A standalone not-found response renders Next.js's /_not-found page:
      // its after() work can't call request APIs either.
      return runInPageRenderScope(NOT_FOUND_PAGE_ROUTE, () =>
        this.renderHttpAccessFallback(
          route,
          404,
          isRscRequest,
          request,
          { matchedParams },
          scriptNonce,
          middlewareContext,
          callContext,
        ),
      );
    },

    async renderErrorBoundary(
      route,
      error,
      isRscRequest,
      request,
      matchedParams,
      scriptNonce,
      middlewareContext,
      callContext,
      errorOrigin = "rsc",
    ) {
      return renderAppPageErrorBoundary({
        applyFileBasedMetadata,
        basePath,
        trailingSlash,
        buildFontLinkHeader: fontProviders.buildFontLinkHeader,
        clearRequestContext,
        createRscOnErrorHandler(pathname, routePath, overrides) {
          return buildRscOnErrorHandler(request, pathname, routePath, overrides);
        },
        error,
        errorOrigin,
        ...(await routeFontProviders(route)),
        getAndClearPendingCookies,
        getNavigationContext,
        globalErrorModule: effectiveGlobalErrorModule,
        isEdgeRuntime: callContext?.isEdgeRuntime,
        isRscRequest,
        loadSsrHandler: ssrLoader,
        makeThenableParams,
        matchedParams: matchedParams ?? route?.params ?? {},
        middlewareContext: middlewareContext ?? EMPTY_MW_CTX,
        metadataRoutes,
        request,
        requestUrl: request.url,
        resolveChildSegments,
        rootLayouts,
        route,
        routePathname: callContext?.routePathname,
        renderToReadableStream: rscRenderer,
        sanitizeErrorForClient: sanitizer,
        scriptNonce,
        sourcePageSegments: callContext?.sourcePageSegments,
      });
    },
  };
}

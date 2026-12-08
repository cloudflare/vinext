/**
 * Request-stage entry point for vinext Pages Router.
 *
 * The public pages-router-entry delegates here. Multi-stage hosts import the
 * named request handler directly and provide their response-stage dispatcher.
 */

import {
  fetchWorkerFilesystemRoute,
  pagesImageSourceStatus,
  runPagesRequest,
  wrapMiddlewareWithBasePath,
} from "./pages-request-pipeline.js";
import type { PagesPipelineDeps } from "./pages-request-pipeline.js";
import {
  DEFAULT_DEVICE_SIZES,
  DEFAULT_IMAGE_SIZES,
  imageSourceStatusResponse,
  isImageOptimizationPath,
  isImageSourceBodyStatus,
  markInternalImageUpstream,
} from "./image-optimization.js";
import type { ImageConfig } from "./image-optimization.js";
import {
  attachRequestCfMetadata,
  basePathRootRedirect,
  cloneRequestWithUrl,
  filterInternalHeaders,
  guardProtocolRelativeUrl,
  haveSameHeaders,
  canonicalizeRequestPathname,
  canonicalizeRequestUrl,
  stripRequestUrlFragment,
  withRequestHeaders,
} from "./request-pipeline.js";
import { notFoundStaticAssetResponse } from "./http-error-responses.js";
import { withRequestStageBypassCacheState } from "./cache-headers.js";
import { isExternalUrl } from "../utils/external-url.js";
import { applyMiddlewareResponseHeadersToRequest } from "../utils/middleware-request-headers.js";
import { assetPrefixPathname, isNextStaticPath } from "../utils/asset-prefix.js";
import { resolveClientBuildFile } from "./client-build-files.js";
import { createStaticAssetRequest } from "./worker-utils.js";
import { hasBasePath, stripBasePath } from "../utils/base-path.js";
import { isNextDataPathname } from "./pages-data-route.js";
import { createWorkerRevalidationContext } from "./worker-revalidation-context.js";
import { withCloudflarePlatform } from "./worker-cloudflare-platform.js";
import { maybeGetSkewProtectionResponse } from "./skew-protection.js";
import {
  VINEXT_CACHEABILITY_PROBE_HEADER,
  VINEXT_CACHEABILITY_PROBE_QUERY_PARAM,
  VINEXT_EXPECTED_WORKER_VERSION_HEADER,
  VINEXT_PAGES_NO_FALLBACK_HEADER,
  VINEXT_PRERENDER_SECRET_HEADER,
  VINEXT_REVALIDATE_HOST_HEADER,
} from "./headers.js";
import { runWithExecutionContext, type ExecutionContextLike } from "vinext/shims/request-context";
import { normalizePathnameForRouteMatchStrict } from "../routing/utils.js";
import {
  normalizeDefaultLocalePathname,
  shouldRestoreLocaleRootTrailingSlash,
} from "./pages-i18n.js";
import { requestContextFromRequest } from "../config/request-context.js";
import { resolveResponseStageCachePolicy } from "./config-headers.js";
import {
  applyCdnResponseIdentityHeaders,
  captureCdnResponsePolicyOverrides,
  reconcileCdnResponseHeadersAfterOuterPolicy,
  validateCdnRequest,
} from "./cache-control.js";
import {
  createSharedPagesPageCacheIdentity,
  PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
  type DispatchWorkerResponseStage,
  type PagesPageResponseStageProps,
  type WorkerResponseStageProps,
} from "./worker-stages.js";
import {
  adapterUsesSharedCacheIdentity,
  pagesCacheIdentityOrigin,
  pagesPageSharesAcrossHosts,
} from "./shared-cache-identity.js";
import {
  getPagesResponseStageCacheDisposition,
  revalidatesSharedPagesPage,
} from "./pages-response-stage.js";
import type {
  VinextAssetFetcher,
  VinextCacheabilityProbeMode,
  VinextRequestStageContext,
  VinextResponseStageDispatchOptions,
} from "./multi-stage.js";
import {
  createWorkerPrerenderDiscoveryContext,
  createWorkerPrerenderReadinessResponse,
  isWorkerPrerenderDiscoveryPath,
  isWorkerPrerenderNotFoundRequest,
} from "./worker-prerender-discovery.js";
import {
  consumePagesResponseStagePolicyOwner,
  prependResponseStageAdditiveHeaders,
  withoutResponseStageVary,
  withResponseStageVary,
} from "./response-stage-policy.js";
import type { WorkerCacheabilityProbeRoute } from "./cacheability-request.js";
import { getRequestReceivedTime, traceFrameworkRequest } from "./request-tracing.js";
import { CACHEABILITY_REQUEST_STATE } from "vinext/shims/cacheability-classification";
import { getExplicitCdnCacheAdapter } from "vinext/shims/cdn-cache-state";

// @ts-expect-error -- virtual module resolved by vinext at build time
import * as configuredCdnCacheAdapters from "virtual:vinext-cdn-cache-adapter";
import { registerLazyDataCacheHandler } from "vinext/shims/cache-handler";
// @ts-expect-error -- virtual module resolved by vinext at build time
import { registerConfiguredImageOptimizer } from "virtual:vinext-image-adapters";
// Request-only generated entry: route metadata, config, and middleware. It
// deliberately excludes page/API modules and rendering dependencies.
// @ts-expect-error -- virtual module resolved by vinext at build time
import * as pagesEntry from "virtual:vinext-pages-request-entry";

type AssetFetcher = {
  fetch(request: Request): Promise<Response> | Response;
};

export type PagesWorkerEnv = {
  ASSETS?: AssetFetcher;
} & Record<string, unknown>;

export type PagesWorkerExecutionContext = {
  waitUntil?(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
  cache?: unknown;
} & VinextRequestStageContext;

/** The page handler's `fallback: false` rejection, which routing resumes past. */
function isPagesNoFallbackRejection(props: WorkerResponseStageProps, response: Response): boolean {
  return (
    props.kind === "pages-page" &&
    props.renderOptions?.reportNoFallback === true &&
    response.status === 404 &&
    response.headers.has(VINEXT_PAGES_NO_FALLBACK_HEADER)
  );
}

type PagesStageRuntimeDispatch = (
  request: Request,
  props: WorkerResponseStageProps,
  options: VinextResponseStageDispatchOptions,
  env: PagesWorkerEnv | undefined,
  ctx: ExecutionContextLike,
) => Promise<Response>;

/**
 * Whether middleware's request-header overrides changed the request. Next.js
 * also copies ordinary middleware response headers onto the request; like a
 * client's own headers, those do not opt the render out of the shared stage.
 */
function hasRequestHeaderOverrides(
  originalHeaders: Headers,
  requestHeaders: Headers,
  middlewareResponseHeaders: Headers | undefined,
): boolean {
  const expectedHeaders = middlewareResponseHeaders
    ? applyMiddlewareResponseHeadersToRequest(originalHeaders, middlewareResponseHeaders)
    : originalHeaders;
  return !haveSameHeaders(expectedHeaders, requestHeaders);
}

function captureOuterResponsePolicyHeaders(
  stagedHeaders: Headers,
  transportedPolicyHeaders: Array<[string, string]> | null,
): Headers {
  return captureCdnResponsePolicyOverrides(
    stagedHeaders,
    new Headers(transportedPolicyHeaders ?? []),
  );
}

export type PagesLocalResponseStage = (
  request: Request,
  env: PagesWorkerEnv | undefined,
  ctx: ExecutionContextLike,
  props: WorkerResponseStageProps,
) => Promise<Response>;

const {
  authorizeOnDemandRevalidate,
  hasMiddleware,
  hasRequestAwareDocument,
  matchApiRoute,
  matchPageRoute,
  normalizeDataRequest,
  publicFiles,
  clientBuildFiles,
  runMiddleware,
  vinextConfig,
} = pagesEntry;

export const pagesRequestStageBuildId: string | null = pagesEntry.buildId ?? null;
export const pagesRequestStagePrerenderSecret: string | null = pagesEntry.prerenderSecret ?? null;
/** The same secret under the name every request stage exports it by. */
export const requestStagePrerenderSecret: string | null = pagesRequestStagePrerenderSecret || null;

const basePath: string = vinextConfig?.basePath ?? "";
const assetPathPrefix: string = assetPrefixPathname(vinextConfig?.assetPrefix ?? "");
const trailingSlash: boolean = vinextConfig?.trailingSlash ?? false;
const localeRootTrailingSlashConfig = {
  trailingSlash,
  skipProxyUrlNormalize: vinextConfig?.skipProxyUrlNormalize,
};
const skipTrailingSlashRedirect: boolean = vinextConfig?.skipTrailingSlashRedirect ?? false;
const i18nConfig = vinextConfig?.i18n ?? null;
const configRedirects = vinextConfig?.redirects ?? [];
const configRewrites = vinextConfig?.rewrites ?? {
  beforeFiles: [],
  afterFiles: [],
  fallback: [],
};
const configHeaders = vinextConfig?.headers ?? [];
const imageConfig: ImageConfig | undefined = vinextConfig?.images
  ? {
      qualities: vinextConfig.images.qualities,
      formats: vinextConfig.images.formats,
      remotePatterns: vinextConfig.images.remotePatterns,
      domains: vinextConfig.images.domains,
      maximumRedirects: vinextConfig.images.maximumRedirects,
      maximumDiskCacheSize: vinextConfig.images.maximumDiskCacheSize,
      localPatterns: vinextConfig.images.localPatterns,
      dangerouslyAllowSVG: vinextConfig.images.dangerouslyAllowSVG,
      dangerouslyAllowLocalIP: vinextConfig.images.dangerouslyAllowLocalIP,
      contentDispositionType: vinextConfig.images.contentDispositionType,
      contentSecurityPolicy: vinextConfig.images.contentSecurityPolicy,
      minimumCacheTTL: vinextConfig.images.minimumCacheTTL,
      maximumResponseBody: vinextConfig.images.maximumResponseBody,
    }
  : undefined;

/**
 * Whether the request stage serves this request as a client build file
 * outside `_next/static`. Such responses resolve no route, so the Worker
 * keeps their ASSETS cache policy out of route cacheability admission.
 */
export function isPagesClientBuildFileRequest(
  request: Request,
  env: PagesWorkerEnv | undefined,
  ctx: PagesWorkerExecutionContext | undefined,
): boolean {
  return (
    (request.method === "GET" || request.method === "HEAD") &&
    resolveAssetFetcher(ctx?.assets, env, "worker") !== undefined &&
    resolveClientBuildFile(new URL(request.url).pathname, basePath, clientBuildFiles) !== null
  );
}

function resolveAssetFetcher(
  assets: VinextAssetFetcher | undefined,
  env: PagesWorkerEnv | undefined,
  defaultHostRuntime: "node" | "worker",
): VinextAssetFetcher | undefined {
  return (
    assets ??
    getExplicitCdnCacheAdapter()?.assets ??
    (defaultHostRuntime === "worker" ? env?.ASSETS : undefined)
  );
}

/** Run the request-time stage with a host-owned response dispatcher. */
export function handleRequestStage(
  request: Request,
  env: PagesWorkerEnv | undefined,
  ctx: PagesWorkerExecutionContext | undefined,
  dispatchResponseStage: DispatchWorkerResponseStage,
): Promise<Response> {
  const skewed = maybeGetSkewProtectionResponse(request, env, ctx, "node");
  if (skewed) return skewed;
  const originalRequest = request;
  // Middleware reads getCloudflareContext() here, as in a single-stage Worker.
  return withCloudflarePlatform(
    request,
    env,
    ctx,
    () =>
      handleRequest(
        request,
        env,
        ctx,
        (stageRequest, props, options) => dispatchResponseStage(stageRequest, props, options),
        false,
        "node",
        ctx?.assets,
      ).then((response) => applyCdnResponseIdentityHeaders(response, originalRequest)),
    "node",
  );
}

/** Preserve the direct single-entry Worker path without retaining it in request-only builds. */
export function handleRequestStageLocally(
  request: Request,
  env: PagesWorkerEnv | undefined,
  ctx: PagesWorkerExecutionContext | undefined,
  dispatchResponseStage: PagesLocalResponseStage,
): Promise<Response> {
  const originalRequest = request;
  return handleRequest(
    request,
    env,
    ctx,
    (stageRequest, props, _options, stageEnv, stageCtx) =>
      dispatchResponseStage(stageRequest, stageEnv, stageCtx, props),
    true,
    "worker",
    ctx?.assets,
  ).then((response) => applyCdnResponseIdentityHeaders(response, originalRequest));
}

function handleRequest(
  request: Request,
  env: PagesWorkerEnv | undefined,
  platformCtx: PagesWorkerExecutionContext | ExecutionContextLike | undefined,
  dispatchResponseStage: PagesStageRuntimeDispatch,
  forceCacheBypass: boolean,
  defaultHostRuntime: "node" | "worker",
  assets: VinextAssetFetcher | undefined,
): Promise<Response> {
  // Multi-stage Node adapters can keep a `#fragment` sent on the request line.
  request = stripRequestUrlFragment(request);
  const url = new URL(request.url);
  const trace = async () => {
    const receivedAt = getRequestReceivedTime();
    await pagesEntry.__ensureInstrumentation?.(platformCtx);
    return traceFrameworkRequest({
      receivedAt,
      callback: () =>
        handleRequestImpl(
          request,
          env,
          platformCtx,
          dispatchResponseStage,
          forceCacheBypass,
          defaultHostRuntime,
          assets,
        ),
      getStatus: (response) => response?.status,
      headers: request.headers,
      method: request.method,
      target: canonicalizeRequestPathname(url.pathname) + url.search,
    });
  };
  return platformCtx &&
    typeof platformCtx.waitUntil === "function" &&
    (!forceCacheBypass || !Reflect.has(platformCtx, CACHEABILITY_REQUEST_STATE))
    ? runWithExecutionContext(platformCtx as ExecutionContextLike, trace)
    : trace();
}

async function handleRequestImpl(
  request: Request,
  env: PagesWorkerEnv | undefined,
  platformCtx: PagesWorkerExecutionContext | ExecutionContextLike | undefined,
  dispatchResponseStage: PagesStageRuntimeDispatch,
  forceCacheBypass: boolean,
  defaultHostRuntime: "node" | "worker",
  assets: VinextAssetFetcher | undefined,
): Promise<Response> {
  let sharedResponseHeaders: Headers | null = null;
  let sharedOuterPolicyHeaders: Headers | null = null;
  let ctx = createWorkerRevalidationContext(
    platformCtx,
    (internalRequest, internalCtx) =>
      handleRequest(
        internalRequest,
        env,
        internalCtx,
        dispatchResponseStage,
        forceCacheBypass,
        defaultHostRuntime,
        assets,
      ),
    defaultHostRuntime,
  );

  // Pass the Worker env so binding-backed adapters (for example KV and Images)
  // can resolve their configured bindings before request handling begins.
  configuredCdnCacheAdapters.registerConfiguredCacheAdapters(env);
  assets = resolveAssetFetcher(assets, env, defaultHostRuntime);
  if (configuredCdnCacheAdapters.hasConfiguredDataCache) {
    registerLazyDataCacheHandler(async () => {
      // @ts-expect-error -- virtual module resolved by vinext at build time
      const adapters = await import("virtual:vinext-cache-adapters");
      adapters.registerConfiguredCacheAdapters(env);
    });
  }
  registerConfiguredImageOptimizer(env);

  try {
    ctx = createWorkerPrerenderDiscoveryContext(ctx, request, pagesEntry.prerenderSecret);
    const readinessResponse = createWorkerPrerenderReadinessResponse(ctx, request);
    // Read before the secret is stripped from the request below.
    const isPrerenderNotFound = isWorkerPrerenderNotFoundRequest(
      request,
      pagesEntry.prerenderSecret,
    );
    let didValidateCdnRequest = false;
    if (readinessResponse) {
      const validationResponse = await validateCdnRequest(request);
      if (validationResponse) return validationResponse;
      didValidateCdnRequest = true;
      // Keep authenticated readiness on the response-stage transport so a
      // multi-stage host proves both halves of the deployment are available.
      if (readinessResponse.status !== 204) return readinessResponse;
    }

    let probeMode: VinextCacheabilityProbeMode | null = null;
    let probeRoute: WorkerCacheabilityProbeRoute | null = null;
    if (request.headers.has(VINEXT_CACHEABILITY_PROBE_HEADER)) {
      const { readWorkerCacheabilityProbeMode, readWorkerCacheabilityProbeRoute } =
        await import("./cacheability-request.js");
      probeMode = readWorkerCacheabilityProbeMode(request, pagesEntry.prerenderSecret);
      if (probeMode) {
        probeRoute = readWorkerCacheabilityProbeRoute(request);
        const probeUrl = new URL(request.url);
        probeUrl.searchParams.delete(VINEXT_CACHEABILITY_PROBE_QUERY_PARAM);
        request = cloneRequestWithUrl(request, probeUrl.href);
      }
    }

    let responseStageDispatched = false;
    const trackedDispatchResponseStage: PagesStageRuntimeDispatch = (
      stageRequest,
      props,
      options,
      stageEnv,
      stageCtx,
    ) => {
      const dispatched = dispatchResponseStage(stageRequest, props, options, stageEnv, stageCtx);
      // A `fallback: false` rejection is internal transport: routing resumes
      // and something else answers, which may never reach the response stage.
      if (props.kind !== "pages-page" || !props.renderOptions?.reportNoFallback) {
        responseStageDispatched = true;
        return dispatched;
      }
      return dispatched.then((response) => {
        if (!isPagesNoFallbackRejection(props, response)) responseStageDispatched = true;
        return response;
      });
    };

    if (!didValidateCdnRequest) {
      const cdnValidationResponse = await validateCdnRequest(request);
      if (cdnValidationResponse) return cdnValidationResponse;
    }
    // CDN validation receives the request as sent, while middleware, config
    // rules, and routing see `/%61dmin` as `/admin`.
    request = canonicalizeRequestUrl(request);

    // Strip internal headers from inbound requests so callers cannot forge
    // framework state. Request.headers is immutable in Workers.
    const filteredHeaders = ctx.isInternalPagesRevalidation
      ? new Headers(request.headers)
      : filterInternalHeaders(request.headers);
    filteredHeaders.delete(VINEXT_PRERENDER_SECRET_HEADER);
    filteredHeaders.delete(VINEXT_REVALIDATE_HOST_HEADER);
    if (readinessResponse?.status === 204) {
      const expectedWorkerVersion = request.headers.get(VINEXT_EXPECTED_WORKER_VERSION_HEADER);
      if (expectedWorkerVersion) {
        // The request stage already authenticated the build capability. Preserve
        // only the version assertion needed by the independently hosted response
        // stage; the prerender secret remains confined to this gateway.
        filteredHeaders.set(VINEXT_EXPECTED_WORKER_VERSION_HEADER, expectedWorkerVersion);
      }
    }
    request = withRequestHeaders(request, filteredHeaders);

    const url = new URL(request.url);
    let pathname = url.pathname;

    if (ctx.isPrerenderPathDiscovery && isWorkerPrerenderDiscoveryPath(pathname)) {
      return trackedDispatchResponseStage(
        request,
        {
          buildId: pagesEntry.buildId,
          cacheability: {
            policyHeaders: null,
            probeMode: null,
            resolvedRoutePathname: pathname,
          },
          kind: "pages-prerender-discovery",
          protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
          requestHost: url.host,
          stagedHeaders: null,
        },
        { cache: "bypass" },
        env,
        ctx,
      );
    }

    if (isPrerenderNotFound) {
      // Like `next build` prerendering `/404` from `pages/404` or `_error`,
      // render the 404 page on its own, never through redirects, middleware,
      // rewrites or a route that would answer a nonexistent path.
      const { renderPagesPrerenderNotFound } = await import("./pages-prerender-not-found.js");
      return renderPagesPrerenderNotFound(
        request,
        i18nConfig,
        async (renderRequest, renderPath) =>
          consumePagesResponseStagePolicyOwner(
            await trackedDispatchResponseStage(
              renderRequest,
              {
                buildId: pagesEntry.buildId,
                cacheability: {
                  policyHeaders: null,
                  probeMode: null,
                  resolvedRoutePathname: renderPath,
                },
                kind: "pages-page",
                protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
                requestHost: url.host,
                renderOptions: { notFoundPage: true, originalUrl: renderPath },
                resolvedUrl: renderPath,
                sharedAcrossHosts: false,
                stagedHeaders: null,
              },
              { cache: "bypass" },
              env,
              ctx,
            ),
          ).response,
      );
    }

    // Redirect repeated slashes / backslashes like Next.js (//evil.com →
    // /evil.com) and block encoded protocol-relative shapes (/%5Cevil.com,
    // /%2F/evil.com) before any downstream redirect can echo them.
    const protocolRelativeGuard = guardProtocolRelativeUrl(pathname, url.search);
    if (protocolRelativeGuard) return protocolRelativeGuard;
    try {
      normalizePathnameForRouteMatchStrict(pathname);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    // Client build files outside `_next/static` are build output like the
    // hashed assets, so serve them before middleware when the Worker runs first.
    if (assets && (request.method === "GET" || request.method === "HEAD")) {
      const clientBuildFile = resolveClientBuildFile(pathname, basePath, clientBuildFiles);
      if (clientBuildFile) {
        return await assets.fetch(createStaticAssetRequest(clientBuildFile, request));
      }
    }

    // Valid assets are served by Cloudflare's ASSETS binding before the worker
    // is invoked. Missing asset-shaped requests still need to reach middleware
    // so it can rewrite/respond before the pipeline classifies the miss.
    const missingBuildAsset = isNextStaticPath(pathname, basePath, assetPathPrefix);

    const basePathRootResponse = basePathRootRedirect(
      pathname,
      basePath,
      trailingSlash,
      url.search,
      {
        i18n: i18nConfig,
        hostname: url.hostname,
        skipProxyUrlNormalize: localeRootTrailingSlashConfig.skipProxyUrlNormalize,
      },
    );
    if (basePathRootResponse) return basePathRootResponse;

    // Track basePath presence on the original request so matcher gating can
    // distinguish requests inside basePath from requests outside it.
    const hadBasePath = !basePath || hasBasePath(pathname, basePath);
    const restoreLocaleRootTrailingSlash = shouldRestoreLocaleRootTrailingSlash(
      pathname,
      localeRootTrailingSlashConfig,
    );
    {
      const stripped = stripBasePath(pathname, basePath);
      if (stripped !== pathname) {
        const strippedUrl = new URL(request.url);
        strippedUrl.pathname = stripped;
        request = cloneRequestWithUrl(request, strippedUrl.toString());
        pathname = stripped;
      }
    }

    const middlewareRequest = request;
    // The page sees the request URL before `_next/data` normalization as
    // `req.url`, matching prod-server's `originalRenderUrl` and Next.js.
    const originalRenderUrl = pathname + new URL(request.url).search;
    const dataNorm = normalizeDataRequest(request);
    const isDataReq = dataNorm.isDataReq;
    if (isDataReq && dataNorm.normalizedPathname) {
      request = dataNorm.request;
      pathname = dataNorm.normalizedPathname;
    }
    const responseStagePolicyPathname = i18nConfig
      ? normalizeDefaultLocalePathname(pathname, i18nConfig, {
          hostname: url.hostname,
          restoreRootTrailingSlash: restoreLocaleRootTrailingSlash,
        })
      : pathname;
    const responseStagePolicyHeaders = resolveResponseStageCachePolicy({
      basePathState: { basePath, hadBasePath },
      configHeaders,
      pathname: responseStagePolicyPathname,
      requestContext: requestContextFromRequest(request),
    });
    // A known route miss is rendered speculatively before fallback rewrites or
    // the error page are selected. A remote transport may consume the request
    // body while serializing that first render, so retain the post-middleware
    // request as a replay source for every render in that retry sequence.
    // Ordinary matched page renders keep the original streaming request.
    let speculativeRenderRequest: Request | null = null;
    // The middleware response alone, before next.config headers are staged.
    let middlewareResponseHeaders: Headers | undefined;
    // Whether middleware answered the request itself, by a redirect, its own
    // response or an external rewrite.
    let middlewareAnswered = false;

    const deps: PagesPipelineDeps = {
      assetPrefix: vinextConfig?.assetPrefix,
      basePath,
      trailingSlash,
      skipTrailingSlashRedirect,
      i18nConfig,
      configRedirects,
      configRewrites,
      configHeaders,
      hadBasePath,
      isDataReq,
      isDataRequest: isDataReq,
      hasMiddleware,
      ctx,
      recordCacheability: forceCacheBypass,
      restoreLocaleRootTrailingSlash,
      middlewareRequest:
        isDataReq && vinextConfig?.skipProxyUrlNormalize ? middlewareRequest : undefined,
      // Next.js runs middleware for a stale data URL before its JSON 404.
      dataNotFoundResponse: dataNorm.notFoundResponse,
      authorizeOnDemandRevalidate:
        typeof authorizeOnDemandRevalidate === "function" ? authorizeOnDemandRevalidate : undefined,
      matchApiRoute: typeof matchApiRoute === "function" ? matchApiRoute : null,
      matchPageRoute: typeof matchPageRoute === "function" ? matchPageRoute : null,
      runMiddleware:
        typeof runMiddleware === "function"
          ? async (middlewareInput, middlewareCtx, middlewareOptions) => {
              const result = await wrapMiddlewareWithBasePath(runMiddleware, basePath, hadBasePath)(
                middlewareInput,
                middlewareCtx,
                middlewareOptions,
              );
              middlewareResponseHeaders = undefined;
              middlewareAnswered =
                !result.continue ||
                (result.rewriteUrl !== undefined && isExternalUrl(result.rewriteUrl));
              if (result.responseHeaders) {
                middlewareResponseHeaders = new Headers();
                for (const [key, value] of result.responseHeaders) {
                  middlewareResponseHeaders.append(key, value);
                }
              }
              return result;
            }
          : null,
      renderPage: (req, resolvedUrl, options, stagedHeaders, middlewareSetCookies = []) => {
        // A page that may reject the path is speculative too: the route that
        // answers once routing resumes still needs the request body.
        if (
          (options?.renderErrorPageOnMiss === false || options?.reportNoFallback === true) &&
          req.body !== null &&
          !req.bodyUsed
        ) {
          speculativeRenderRequest = req;
        }
        const stageRequest =
          speculativeRenderRequest === req && req.body !== null && !req.bodyUsed
            ? attachRequestCfMetadata(req.clone(), req)
            : req;
        // A render past a rejecting `fallback: false` page is classified by the
        // route it renders.
        const matchedPage =
          typeof matchPageRoute === "function"
            ? matchPageRoute(
                resolvedUrl,
                req,
                options?.noFallbackRoutes?.length ? new Set(options.noFallbackRoutes) : undefined,
              )
            : null;
        const dispositionOptions = {
          authorizeOnDemandRevalidate:
            typeof authorizeOnDemandRevalidate === "function"
              ? authorizeOnDemandRevalidate
              : undefined,
          hasRequestAwareDocument: hasRequestAwareDocument === true,
          request: req,
          requestHeadersChanged: hasRequestHeaderOverrides(
            filteredHeaders,
            req.headers,
            middlewareResponseHeaders,
          ),
          routeDataKind: matchedPage?.route.dataKind,
          stagedHeaders,
        };
        const cache =
          forceCacheBypass || probeMode
            ? "bypass"
            : getPagesResponseStageCacheDisposition(dispositionOptions);
        // `res.revalidate()` of a page whose cookie-less GET is shared renders
        // as that GET does (still bypassed), so the transport can store it
        // where that GET reads it.
        const revalidatesSharedPage =
          cache === "bypass" &&
          !forceCacheBypass &&
          !probeMode &&
          !isDataReq &&
          revalidatesSharedPagesPage(dispositionOptions);
        const isSharedStaticPage =
          (cache === "shared" || revalidatesSharedPage) &&
          matchedPage?.route.dataKind === "static";
        // Next.js keys a static page's response cache entry by its path, so
        // one entry answers every host that is not a configured i18n domain.
        // A probe classifies the shared dispatch, so it renders as one.
        const sharedAcrossHosts =
          (cache === "shared" || probeMode !== null || revalidatesSharedPage) &&
          pagesPageSharesAcrossHosts(matchedPage?.route) &&
          adapterUsesSharedCacheIdentity();
        const transportedPolicyHeaders = isSharedStaticPage
          ? withoutResponseStageVary(responseStagePolicyHeaders)
          : withResponseStageVary(responseStagePolicyHeaders, stagedHeaders?.get("Vary"));
        const responseStageProps = (): PagesPageResponseStageProps => ({
          buildId: pagesEntry.buildId,
          cacheability: {
            policyHeaders: transportedPolicyHeaders,
            probeMode,
            ...(isDataReq ? { representation: "pages-data" as const } : {}),
            resolvedRoutePathname: new URL(resolvedUrl, req.url).pathname,
          },
          kind: "pages-page" as const,
          protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
          requestHost: new URL(req.url).host,
          renderOptions: isDataReq
            ? { ...options, originalUrl: originalRenderUrl }
            : (options ?? null),
          resolvedUrl,
          sharedAcrossHosts,
          // Static/ISR pages cannot observe Node's response object. Keep their
          // request-specific middleware headers outside the shared artifact so
          // one safe render can still serve every outer composition. Pages
          // request-time handlers may read res.getHeader(), so their complete
          // pre-handler snapshot is part of the shared-stage identity.
          stagedHeaders: isSharedStaticPage ? null : [...(stagedHeaders ?? new Headers())],
          ...(isSharedStaticPage || middlewareSetCookies.length === 0
            ? {}
            : { middlewareSetCookies: [...middlewareSetCookies] }),
        });
        const isHeadRequest = req.method.toUpperCase() === "HEAD";
        const props = responseStageProps();
        const dispatched = trackedDispatchResponseStage(
          stageRequest,
          props,
          cache === "shared" && sharedAcrossHosts
            ? {
                cache,
                cacheIdentity: createSharedPagesPageCacheIdentity(
                  stageRequest,
                  props,
                  pagesCacheIdentityOrigin(stageRequest.url, i18nConfig),
                ),
              }
            : revalidatesSharedPage
              ? {
                  cache,
                  // The identity of the page's cookie-less GET: host-free
                  // when the page shares one entry across hosts, as that
                  // GET's `cacheIdentity`, and otherwise the GET itself on
                  // this host, which that GET dispatches with the same props.
                  revalidatedCacheIdentity: sharedAcrossHosts
                    ? createSharedPagesPageCacheIdentity(
                        new Request(stageRequest.url, { method: "GET" }),
                        props,
                        pagesCacheIdentityOrigin(stageRequest.url, i18nConfig),
                      )
                    : { props, request: new Request(stageRequest.url, { method: "GET" }) },
                }
              : { cache },
          env,
          ctx,
        );
        const responsePromise = dispatched.then((response) => {
          // A dispatcher that answered without reading the copied body (a
          // cache hit, say) would leave it holding the whole upload. Best
          // effort: a tee branch's cancel settles only with the other one.
          if (stageRequest !== req && !stageRequest.bodyUsed) {
            void stageRequest.body?.cancel().catch(() => {});
          }
          // The rejection carries the rejecting page's policy, which must not
          // shape whatever answers once routing resumes.
          if (isPagesNoFallbackRejection(props, response)) {
            // Resumed routing answers with something else, which a policy an
            // earlier speculative render captured must not shape either.
            sharedResponseHeaders = null;
            sharedOuterPolicyHeaders = null;
            return response;
          }
          // The page answered on its copy, so nothing reads the replay source
          // unless a route-miss render may still be followed by another one.
          if (
            stageRequest !== req &&
            options?.reportNoFallback === true &&
            options.renderErrorPageOnMiss !== false &&
            !req.bodyUsed
          ) {
            void req.body?.cancel().catch(() => {});
          }
          const consumed = consumePagesResponseStagePolicyOwner(response);
          if (cache === "shared") {
            if (isSharedStaticPage && stagedHeaders) {
              prependResponseStageAdditiveHeaders(consumed.response.headers, stagedHeaders);
            }
            sharedResponseHeaders = new Headers(consumed.response.headers);
            const requestTimePolicyOwner =
              consumed.owner === "request-time" ||
              (consumed.owner === null && matchedPage?.route.dataKind === "server");
            sharedOuterPolicyHeaders = !requestTimePolicyOwner
              ? captureOuterResponsePolicyHeaders(
                  stagedHeaders ?? new Headers(),
                  transportedPolicyHeaders,
                )
              : null;
          }
          return consumed.response;
        });
        if (!isHeadRequest) return responsePromise;
        return responsePromise.then(async (response) => {
          await response.body?.cancel();
          return new Response(null, {
            headers: response.headers,
            status: response.status,
            statusText: response.statusText,
          });
        });
      },
      handleApi: (req, apiUrl, _ctx, stagedHeaders, middlewareSetCookies) => {
        const transportedPolicyHeaders = withResponseStageVary(
          responseStagePolicyHeaders,
          stagedHeaders.get("Vary"),
        );
        const responseStageProps = (): WorkerResponseStageProps => ({
          apiUrl,
          buildId: pagesEntry.buildId,
          cacheability: {
            policyHeaders: transportedPolicyHeaders,
            probeMode,
            resolvedRoutePathname: new URL(apiUrl, req.url).pathname,
          },
          kind: "pages-api" as const,
          protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
          requestHost: new URL(req.url).host,
          stagedHeaders: [...stagedHeaders],
          ...(middlewareSetCookies.length === 0
            ? {}
            : { middlewareSetCookies: [...middlewareSetCookies] }),
        });
        const cache =
          forceCacheBypass || probeMode
            ? "bypass"
            : getPagesResponseStageCacheDisposition({
                authorizeOnDemandRevalidate:
                  typeof authorizeOnDemandRevalidate === "function"
                    ? authorizeOnDemandRevalidate
                    : undefined,
                request: req,
                requestHeadersChanged: hasRequestHeaderOverrides(
                  filteredHeaders,
                  req.headers,
                  middlewareResponseHeaders,
                ),
                stagedHeaders,
              });
        const dispatched = trackedDispatchResponseStage(
          req,
          responseStageProps(),
          { cache },
          env,
          ctx,
        );
        return cache === "shared"
          ? dispatched.then((response) => {
              sharedResponseHeaders = new Headers(response.headers);
              // API response headers are authored entirely by user code. The
              // ordinary merge already lets that response override config.
              sharedOuterPolicyHeaders = null;
              return response;
            })
          : dispatched;
      },
      serveFilesystemRoute: async (
        requestPathname,
        _stagedHeaders,
        phase,
        resolvedUrl,
        filesystemRequest,
        resolvedPathnameHasBasePath,
      ) => {
        if (!assets) return false;
        // Like Next.js, serve the image endpoint only under the basePath,
        // including when a rewrite targets it there.
        if (resolvedPathnameHasBasePath && isImageOptimizationPath(requestPathname)) {
          const imageUrl = new URL(resolvedUrl, request.url);
          const imageRequest = cloneRequestWithUrl(request, imageUrl.href);
          const allowedWidths = [
            ...(vinextConfig?.images?.deviceSizes ?? DEFAULT_DEVICE_SIZES),
            ...(vinextConfig?.images?.imageSizes ?? DEFAULT_IMAGE_SIZES),
          ];
          const { fetchWorkerImageSource, handleWorkerImageOptimization } =
            await import("./worker-image-optimization.js");
          // A remote source images.remotePatterns allows is fetched too.
          return handleWorkerImageOptimization(
            imageRequest,
            (sourceUrl, sourceImageRequest) =>
              fetchWorkerImageSource(sourceUrl, sourceImageRequest, {
                assets,
                basePath,
                assetPathPrefix,
                clientBuildFiles,
                fetchPublicFile: (sourceRequest) => resolvePublicImageSource(sourceRequest, assets),
              }),
            allowedWidths,
            imageConfig,
          );
        }
        return fetchWorkerFilesystemRoute(
          filesystemRequest,
          requestPathname,
          phase,
          (assetRequest) => Promise.resolve(assets.fetch(assetRequest)),
          publicFiles,
          basePath,
          assetPathPrefix,
          resolvedPathnameHasBasePath,
        );
      },
    };

    // Run an image source through the pipeline as a direct request without the
    // caller's headers, like Next.js' fetchInternalImage, so middleware admits
    // it. A public file the pipeline selects with a 2xx outcome is served, and
    // so is any other 2xx body it answers. API routes run in the response
    // stage, which this request stage does not dispatch for a source.
    const resolvePublicImageSource = async (
      sourceRequest: Request,
      sourceAssets: AssetFetcher,
    ): Promise<Response | null> => {
      const sourceUrl = new URL(sourceRequest.url);
      if (guardProtocolRelativeUrl(sourceUrl.pathname, sourceUrl.search)) return null;
      // Canonicalized like a direct request, so the pipeline's middleware and
      // config rules see `/%61dmin.png` as the `/admin.png` it resolves.
      sourceUrl.pathname = canonicalizeRequestPathname(sourceUrl.pathname);
      const sourceHadBasePath = !basePath || hasBasePath(sourceUrl.pathname, basePath);
      const sourcePathname = stripBasePath(sourceUrl.pathname, basePath);
      if (isNextDataPathname(sourcePathname)) return null;
      let sourceAsset = null as Response | null;
      const sourceResult = await runPagesRequest(
        attachRequestCfMetadata(
          new Request(new URL(sourcePathname + sourceUrl.search, sourceUrl), {
            signal: sourceRequest.signal,
          }),
          sourceRequest,
        ),
        {
          ...deps,
          hadBasePath: sourceHadBasePath,
          restoreLocaleRootTrailingSlash: shouldRestoreLocaleRootTrailingSlash(
            sourceUrl.pathname,
            localeRootTrailingSlashConfig,
          ),
          isDataReq: false,
          isDataRequest: false,
          middlewareRequest: undefined,
          dataNotFoundResponse: null,
          recordCacheability: false,
          runMiddleware:
            typeof runMiddleware === "function"
              ? wrapMiddlewareWithBasePath(runMiddleware, basePath, sourceHadBasePath)
              : null,
          renderPage: null,
          handleApi: null,
          serveFilesystemRoute: async (
            candidate,
            _stagedHeaders,
            phase,
            _resolvedUrl,
            filesystemRequest,
            candidateHasBasePath,
          ) => {
            if (isImageOptimizationPath(candidate)) return false;
            const asset = await fetchWorkerFilesystemRoute(
              filesystemRequest,
              candidate,
              phase,
              (assetRequest) => Promise.resolve(sourceAssets.fetch(assetRequest)),
              publicFiles,
              basePath,
              assetPathPrefix,
              candidateHasBasePath,
            );
            if (asset === false) return false;
            sourceAsset = asset;
            // An empty response lets the pipeline apply middleware's status.
            return new Response(null);
          },
        },
      );
      if (sourceResult.type === "response") {
        // Any other 2xx body the pipeline answers (an external rewrite, or
        // middleware's response) is the source itself, as Next.js'
        // fetchInternalImage optimizes whatever 2xx body the router answers.
        if (
          sourceAsset === null &&
          isImageSourceBodyStatus(sourceResult.response.status) &&
          sourceResult.response.body !== null
        ) {
          return markInternalImageUpstream(sourceResult.response);
        }
        await sourceResult.response.body?.cancel().catch(() => {});
        if (isImageSourceBodyStatus(sourceResult.response.status) && sourceAsset !== null) {
          // The pipeline staged middleware and `headers()` values on its response.
          const { withStagedCacheControl } = await import("./worker-image-optimization.js");
          return withStagedCacheControl(
            sourceAsset,
            sourceResult.response.headers.get("Cache-Control"),
          );
        }
      }
      await sourceAsset?.body?.cancel().catch(() => {});
      // Like Next.js' fetchInternalImage, answer with the status a direct
      // request receives, such as middleware's denial or a missing page's 404.
      const status = pagesImageSourceStatus(
        sourceResult,
        (pathname) =>
          typeof matchPageRoute === "function" && matchPageRoute(pathname, sourceRequest) !== null,
      );
      return status === null ? null : imageSourceStatusResponse(status);
    };

    const result = await runPagesRequest(request, deps);
    if (result.type === "response") {
      let response = result.response;
      if (sharedResponseHeaders && sharedOuterPolicyHeaders && !result.finalCachePolicy) {
        reconcileCdnResponseHeadersAfterOuterPolicy(response.headers, sharedOuterPolicyHeaders);
      }
      // Middleware or a next.config redirect or external rewrite answered in
      // this uncached request stage, so a staged response stage and its
      // shared cache never see this request. A fallback external rewrite
      // answers after the response stage rendered a miss, and replaces it.
      if (
        !forceCacheBypass &&
        ((middlewareAnswered && !responseStageDispatched) || result.configAnswered)
      ) {
        response = withRequestStageBypassCacheState(response);
      }
      if (probeMode && probeRoute && !responseStageDispatched) {
        const { finalizeRequestStageCacheabilityProbe } = await import("./cacheability-request.js");
        response = finalizeRequestStageCacheabilityProbe(response, {
          mode: probeMode,
          responseStageDispatched,
          route: probeRoute,
        });
      }
      return response;
    }

    // Should not reach here for a production Worker because all callbacks are
    // supplied by virtual:vinext-pages-request-entry.
    return missingBuildAsset
      ? notFoundStaticAssetResponse()
      : new Response("This page could not be found", { status: 404 });
  } catch (error) {
    console.error("[vinext] Worker error:", error);
    return new Response("Internal Server Error", { status: 500 });
  }
}

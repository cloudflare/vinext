/** Router-specific single-entry Worker facade for vinext Pages Router. */

import {
  handleRequestStageLocally,
  isPagesClientBuildFileRequest,
  pagesRequestStageBuildId,
  pagesRequestStagePrerenderSecret,
  type PagesWorkerEnv,
  type PagesWorkerExecutionContext,
} from "./pages-request-stage-entry.js";
import { renderPagesResponse } from "./pages-response-stage-entry.js";
import { getCdnCacheAdapter } from "vinext/shims/cdn-cache";
import { createWorkerRevalidationContext } from "./worker-revalidation-context.js";
import {
  createWorkerPrerenderDiscoveryContext,
  createWorkerPrerenderReadinessResponse,
} from "./worker-prerender-discovery.js";
import {
  VINEXT_CACHEABILITY_PROBE_HEADER,
  VINEXT_CACHEABILITY_PROBE_QUERY_PARAM,
} from "./headers.js";
import {
  cloneRequestWithHeaders,
  cloneRequestWithUrl,
  canonicalRequestUrlView,
  stripRequestUrlFragment,
} from "./request-pipeline.js";
import { validateCdnRequest } from "./cache-control.js";
import { notFoundResponse } from "./http-error-responses.js";
import { isSrvxAbsoluteFormTarget } from "./srvx-request-target.js";
import { runWithExecutionContext, type ExecutionContextLike } from "vinext/shims/request-context";
import { withCloudflarePlatform } from "./worker-cloudflare-platform.js";
import { maybeGetSkewProtectionResponse } from "./skew-protection.js";

// @ts-expect-error -- virtual modules resolved by vinext at build time
import { __ensureInstrumentation as ensureRequestStageInstrumentation } from "virtual:vinext-pages-request-entry";
// @ts-expect-error -- virtual modules resolved by vinext at build time
import { __ensureInstrumentation as ensureResponseStageInstrumentation } from "virtual:vinext-pages-response-entry";

// @ts-expect-error -- virtual module resolved by vinext at build time
import { registerConfiguredCacheAdapters } from "virtual:vinext-cache-adapters";
// @ts-expect-error -- virtual module resolved by vinext at build time
import __cacheabilityManifest from "virtual:vinext-cacheability-manifest";

async function handleSingleStageRequest(
  request: Request,
  env: PagesWorkerEnv | undefined,
  platformCtx: PagesWorkerExecutionContext | undefined,
): Promise<Response> {
  const ctxWithRevalidation = createWorkerRevalidationContext(
    platformCtx,
    (internalRequest, internalCtx) =>
      handleSingleStageRequest(internalRequest, env, internalCtx as PagesWorkerExecutionContext),
    "worker",
  );
  registerConfiguredCacheAdapters(env);
  const adapter = getCdnCacheAdapter();
  let ctx = createWorkerPrerenderDiscoveryContext(
    ctxWithRevalidation,
    request,
    pagesRequestStagePrerenderSecret,
  );
  const readinessResponse = createWorkerPrerenderReadinessResponse(ctx, request);
  if (readinessResponse) {
    if (readinessResponse.status === 204) {
      await Promise.all([
        ensureRequestStageInstrumentation(ctx),
        ensureResponseStageInstrumentation(ctx),
      ]);
    }
    return (await validateCdnRequest(request)) ?? readinessResponse;
  }

  // Client build files resolve no route, so they keep the ASSETS cache policy
  // instead of passing through route cacheability admission.
  const isClientBuildFile = isPagesClientBuildFileRequest(
    request,
    env,
    ctx as PagesWorkerExecutionContext,
  );
  let finalize: ((response: Response, context: typeof ctx) => Promise<Response>) | undefined;
  if (!isClientBuildFile && request.headers.has(VINEXT_CACHEABILITY_PROBE_HEADER)) {
    const cacheability = await import("./cacheability-request.js");
    const probeContext = cacheability.createWorkerCacheabilityContext(
      ctx,
      request,
      pagesRequestStagePrerenderSecret,
      adapter.responseVary,
    );
    if (probeContext !== ctx) {
      ctx = probeContext;
      finalize = cacheability.finalizeWorkerCacheabilityResponse;

      const probeUrl = new URL(request.url);
      probeUrl.searchParams.delete(VINEXT_CACHEABILITY_PROBE_QUERY_PARAM);
      request = cloneRequestWithUrl(request, probeUrl.toString());
      const headers = new Headers(request.headers);
      headers.delete(VINEXT_CACHEABILITY_PROBE_HEADER);
      request = cloneRequestWithHeaders(request, headers);
    }
  }

  const requiresCompletedResponseAdmission = adapter.requiresCompletedResponseAdmission === true;
  if (
    !finalize &&
    !isClientBuildFile &&
    (__cacheabilityManifest || requiresCompletedResponseAdmission)
  ) {
    const cacheability = await import("./cacheability-request.js");
    const admissionContext = cacheability.createWorkerCacheabilityAdmissionContext(
      ctx,
      // Admit the pathname the request stage routes, so `/%61bout` is `/about`.
      canonicalRequestUrlView(request),
      __cacheabilityManifest,
      pagesRequestStageBuildId,
      requiresCompletedResponseAdmission,
      adapter.responseVary,
    );
    if (admissionContext !== ctx) {
      ctx = admissionContext;
      finalize = cacheability.finalizeWorkerCacheabilityResponse;
    }
  }

  const response = await handleRequestStageLocally(
    request,
    env,
    ctx as PagesWorkerExecutionContext,
    (stageRequest, stageEnv, stageCtx, props) =>
      renderPagesResponse(stageRequest, stageEnv, stageCtx, props),
  );
  return finalize ? finalize(response, ctx) : response;
}

export default {
  fetch(
    request: Request,
    env?: PagesWorkerEnv,
    ctx?: PagesWorkerExecutionContext,
  ): Promise<Response> {
    // Nitro's Node server takes request.url's origin from an absolute-form
    // request target, which `vinext start` 404s before routing.
    if (isSrvxAbsoluteFormTarget(request)) return Promise.resolve(notFoundResponse());
    const skewed = maybeGetSkewProtectionResponse(request, env, ctx);
    if (skewed) return skewed;
    // Node hosts such as srvx keep a fragment sent on the request line. The
    // request stage canonicalizes the pathname after CDN validation, which
    // receives the request as sent.
    const strippedRequest = stripRequestUrlFragment(request);
    const handle = () => handleSingleStageRequest(strippedRequest, env, ctx);
    const run = () =>
      ctx && typeof ctx.waitUntil === "function"
        ? runWithExecutionContext(ctx as ExecutionContextLike, handle)
        : handle();
    return withCloudflarePlatform(request, env, ctx, run);
  },
};

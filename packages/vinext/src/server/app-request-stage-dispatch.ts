import { isDraftModeRequest } from "vinext/shims/headers";
import { isRouteTreePrefetchRequest } from "./app-route-tree-prefetch.js";
import type { AppRscRequestHandler } from "./app-rsc-handler.js";
import {
  APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
  type DispatchAppWorkerResponseStage,
} from "./app-worker-stages.js";
import { getScriptNonceFromHeaderSources } from "./csp.js";
import { VINEXT_PRERENDER_ROUTE_PARAMS_HEADER } from "./headers.js";
import type { VinextCacheabilityProbeMode } from "./multi-stage.js";
import type { TrustedPrerenderState } from "./prerender-route-params.js";
import { attachRequestCfMetadata } from "./request-pipeline.js";
import { decodePercentEncodedUnreserved } from "../routing/utils.js";
import { restoreImageOptimizationSignalFromTransport } from "./image-optimization.js";
import { restoreStaticFileSignalFromTransport } from "./static-file-signal.js";

export type AppRequestStageDispatchOptions = {
  basePath: string;
  buildId: string | null;
  draftModeSecret: string;
  handleRequest: AppRscRequestHandler;
  prerenderDiscovery: boolean;
  probeMode: VinextCacheabilityProbeMode | null;
  trustedPrerenderState?: TrustedPrerenderState | null;
};

/**
 * Whether this request needs the complete App response graph before ordinary
 * request-stage routing can safely classify it.
 */
export function appRequestUsesFullResponseGraph(
  request: Request,
  options: Pick<
    AppRequestStageDispatchOptions,
    "basePath" | "draftModeSecret" | "prerenderDiscovery" | "probeMode" | "trustedPrerenderState"
  >,
): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return true;
  // Authenticated discovery, readiness included, is answered by the response
  // stage, whatever spelling of its reserved path the request used.
  if (options.prerenderDiscovery) return true;
  if (
    request.headers
      .get("upgrade")
      ?.split(",")
      .some((value) => value.trim().toLowerCase() === "websocket")
  ) {
    return true;
  }
  if (process.env.VINEXT_PRERENDER === "1") return true;
  if (options.trustedPrerenderState) return true;
  if (isDraftModeRequest(request, options.draftModeSecret)) return true;
  if (request.headers.has(VINEXT_PRERENDER_ROUTE_PARAMS_HEADER)) return true;

  if (
    getScriptNonceFromHeaderSources(request.headers) !== undefined ||
    isRouteTreePrefetchRequest(request)
  ) {
    return true;
  }

  // The pathname routing sees, so `/__v%69next/` is the reserved namespace too.
  const canonicalPathname = decodePercentEncodedUnreserved(new URL(request.url).pathname);
  const pathname =
    options.basePath && canonicalPathname.startsWith(options.basePath + "/")
      ? canonicalPathname.slice(options.basePath.length)
      : canonicalPathname;
  return pathname.startsWith("/__vinext/");
}

/**
 * Select the request-only or complete App graph and perform the transport
 * bookkeeping needed by a full-stage dispatch.
 */
export async function dispatchAppRequestStage(
  request: Request,
  ctx: unknown,
  dispatchResponseStage: DispatchAppWorkerResponseStage | null | undefined,
  options: AppRequestStageDispatchOptions,
): Promise<Response> {
  if (!dispatchResponseStage) {
    throw new Error("App request stage requires a response-stage dispatcher");
  }
  if (appRequestUsesFullResponseGraph(request, options)) {
    const staticFileSignalToken = crypto.randomUUID();
    // A static-file signal carries its request headers in the body, which a
    // HEAD transport may drop. The response stage restores the HEAD method.
    const headRequest = request.method === "HEAD";
    const response = await dispatchResponseStage(
      headRequest
        ? attachRequestCfMetadata(new Request(request, { method: "GET" }), request)
        : request,
      {
        kind: "app-full-request",
        buildId: options.buildId,
        cacheability: {
          policyHeaders: null,
          probeMode: options.probeMode,
          resolvedRoutePathname: new URL(request.url).pathname,
        },
        draftModeCookie: null,
        headRequest,
        middlewareCookieOverlay: null,
        prerenderDiscovery: options.prerenderDiscovery,
        protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestOrigin: new URL(request.url).origin,
        scriptNonce: null,
        staticFileSignalToken,
        trustedPrerenderState: options.trustedPrerenderState ?? null,
      },
      { cache: "bypass" },
    );
    return await restoreImageOptimizationSignalFromTransport(
      await restoreStaticFileSignalFromTransport(response, staticFileSignalToken),
      staticFileSignalToken,
    );
  }
  return options.handleRequest(request, ctx, false, dispatchResponseStage, options.probeMode);
}

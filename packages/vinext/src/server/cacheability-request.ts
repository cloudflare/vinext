import type { ExecutionContextLike } from "vinext/shims/request-context";
import {
  CACHEABILITY_REQUEST_STATE,
  recordConfigCdnCachePolicyHeader,
  type RouteCacheabilityOutcome,
  type RouteCacheabilityState,
} from "vinext/shims/cacheability-classification";
import { getCdnCacheAdapter, hasSharedCacheCredentials } from "vinext/shims/cdn-cache";
import {
  applyCdnResponseBuildIdentityHeaders,
  applyCdnResponseHeaders,
  isCdnResponsePolicyHeader,
  hasExplicitNonCacheableResponsePolicy,
  readCdnResponseCacheControl,
  isNonCacheableCacheControl,
  NO_STORE_CACHE_CONTROL,
  readCdnResponsePolicyHeaderName,
} from "./cache-control.js";
import {
  NEXT_ROUTER_STALE_TIME_HEADER,
  VINEXT_CACHEABILITY_PROBE_HEADER,
  VINEXT_CACHEABILITY_PROBE_ROUTE_HEADER,
  VINEXT_PRERENDER_SECRET_HEADER,
  VINEXT_SPECIAL_ERROR_STATUS_HEADER,
  VINEXT_STALE_TIME_PENDING_HEADER,
} from "./headers.js";
import { isVinextRscVaryField } from "./app-rsc-vary.js";
import { workerCapabilityMatches } from "./worker-prerender-discovery.js";
import {
  CACHEABILITY_ADMISSION_ISOLATE_BODY_LIMIT,
  CACHEABILITY_ADMISSION_RESPONSE_BODY_LIMIT,
  CACHEABILITY_PROBE_TIMEOUT_MS,
} from "./cacheability-limits.js";
import {
  cacheabilityManifestPageState,
  cacheabilityManifestRouteState,
  cacheabilityRepresentationMatchesPageRoute,
  cacheabilityRequestIdentity,
  cacheabilityRoutePathname,
  findCacheabilityManifestRoute,
  parseCacheabilityManifest,
  resolveCacheabilityRepresentation,
  type CacheabilityManifest,
  type CacheabilityManifestRoute,
  type CacheabilityRouteKind,
  type CacheabilityRepresentation,
} from "./cacheability-manifest.js";
import { applyResponseStagePolicyHeaders } from "./response-stage-policy.js";
import { isWebSocketUpgradeResponse } from "./websocket-upgrade-response.js";
import { generatesETags } from "./http-conditional.js";
import { resolveAppPageStaticGeneration } from "./app-page-static-generation.js";
import { isPrerenderedAppRoutePattern } from "./pregenerated-concrete-paths.js";
import { createAppPageStaticToDynamicError } from "./app-page-static-to-dynamic.js";
import {
  failedPrerenderResponse,
  readAppPageConditionalRequest,
  sendAppPageDocument,
} from "./app-page-etag.js";

type CacheabilityProbeRouteState =
  | "dynamic"
  | "probe-failed"
  | "runtime-check"
  | "static-candidate";

type CacheabilityProbeResult = {
  cacheControl?: string;
  /** The render used a dynamic API, a private cache or a route-wide dynamic config. */
  dynamicUsage?: true;
  /** A matching next.config header policy applied to the response. */
  explicitConfigCachePolicy?: true;
  kind?: "app-page" | "app-route" | "pages-api" | "pages-page";
  pattern?: string;
  reason?: string;
  /** The renderer itself completed with a reusable static policy. */
  rendererStatic?: boolean;
  /** The render could not be classified because of a transient execution failure. */
  retryable?: true;
  /** Concrete pathname resolved by request-stage routing before rendering. */
  routePathname?: string;
  scope?: "identity" | "pattern";
  state: CacheabilityProbeRouteState;
  status: number;
  /** Routing completed without invoking the reusable response stage. */
  terminal?: true;
  version: 1;
};

function cacheabilityVaryRejectionReason(
  headers: Headers,
  state: RouteCacheabilityState,
): string | null {
  const fields = (headers.get("Vary") ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  if (fields.includes("*")) return "response uses Vary: *";
  if (state.responseVary === "verbatim") return null;
  return fields.some((name) => !isVinextRscVaryField(name))
    ? "response cache does not support custom Vary fields"
    : null;
}

export type WorkerCacheabilityProbeMode = "identity" | "probe";

export type WorkerCacheabilityProbeRoute = {
  kind: CacheabilityRouteKind;
  pattern: string;
};

/** Encode the trusted route identity carried by a staged probe request. */
export function serializeWorkerCacheabilityProbeRoute(route: WorkerCacheabilityProbeRoute): string {
  return encodeURIComponent(JSON.stringify([route.kind, route.pattern]));
}

/** Read route identity only after the surrounding probe request is authenticated. */
export function readWorkerCacheabilityProbeRoute(
  request: Request,
): WorkerCacheabilityProbeRoute | null {
  const raw = request.headers.get(VINEXT_CACHEABILITY_PROBE_ROUTE_HEADER);
  if (!raw) return null;
  try {
    const value = JSON.parse(decodeURIComponent(raw)) as unknown;
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [kind, pattern] = value;
    if (
      (kind !== "app-page" && kind !== "app-route" && kind !== "pages-page") ||
      typeof pattern !== "string" ||
      !pattern.startsWith("/")
    ) {
      return null;
    }
    return { kind, pattern };
  } catch {
    return null;
  }
}

/** Authenticate and read the cacheability probe mode before internal headers are filtered. */
export function readWorkerCacheabilityProbeMode(
  request: Request,
  expectedSecret: string | null | undefined,
): WorkerCacheabilityProbeMode | null {
  const requestedMode = request.headers.get(VINEXT_CACHEABILITY_PROBE_HEADER);
  if (requestedMode !== "1" && requestedMode !== "identity") return null;
  if (
    !expectedSecret ||
    !workerCapabilityMatches(
      request.headers.get(VINEXT_PRERENDER_SECRET_HEADER) ?? "",
      expectedSecret,
    )
  ) {
    return null;
  }

  return requestedMode === "identity" ? "identity" : "probe";
}

/** Create probe state from a mode that was authenticated at the request boundary. */
export function createWorkerCacheabilityProbeContext(
  base: ExecutionContextLike,
  mode: WorkerCacheabilityProbeMode,
  responseVary?: "verbatim",
  resolvedRoutePathname?: string,
): ExecutionContextLike {
  const state: RouteCacheabilityState = {
    captureDeadlineAt: Date.now() + CACHEABILITY_PROBE_TIMEOUT_MS,
    mode,
    responseVary,
    resolvedRoutePathname,
  };
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    [CACHEABILITY_REQUEST_STATE]: state,
  });
}

export function createWorkerCacheabilityContext(
  base: ExecutionContextLike,
  request: Request,
  expectedSecret: string | null | undefined,
  responseVary?: "verbatim",
): ExecutionContextLike {
  const mode = readWorkerCacheabilityProbeMode(request, expectedSecret);
  return mode ? createWorkerCacheabilityProbeContext(base, mode, responseVary) : base;
}

let cachedManifest:
  | { buildId: string; manifest: CacheabilityManifest | null; raw: string }
  | undefined;

function readBoundManifest(raw: string, buildId: string): CacheabilityManifest | null {
  if (cachedManifest?.raw === raw && cachedManifest.buildId === buildId) {
    return cachedManifest.manifest;
  }
  const manifest = parseCacheabilityManifest(raw, buildId);
  cachedManifest = { buildId, manifest, raw };
  return manifest;
}

export function createWorkerCacheabilityAdmissionContext(
  base: ExecutionContextLike,
  request: Request,
  rawManifest: string | null | undefined,
  buildId: string | null | undefined,
  requiresCompletedResponseAdmission = rawManifest != null,
  responseVary?: "verbatim",
  resolvedRoutePathname?: string,
  trustedRepresentation?: CacheabilityRepresentation,
  options?: { applyCompletedResponsePolicy?: boolean },
): ExecutionContextLike {
  const identity = cacheabilityRequestIdentity(request, trustedRepresentation);
  const credentialedRequest = hasSharedCacheCredentials(request.headers);
  const routePathname = identity
    ? cacheabilityRoutePathname(
        resolvedRoutePathname ?? new URL(request.url).pathname,
        identity.representation,
      )
    : undefined;
  if (!rawManifest) {
    if (!requiresCompletedResponseAdmission) return base;
    const state: RouteCacheabilityState = {
      admission: identity
        ? {
            policy: "runtime",
            ...identity,
            routePathname,
          }
        : { policy: "deny" },
      captureDeadlineAt: Date.now() + CACHEABILITY_PROBE_TIMEOUT_MS,
      conditionalRequest: readAppPageConditionalRequest(request),
      credentialedRequest,
      mode: "admit",
      applyCompletedResponsePolicy: options?.applyCompletedResponsePolicy,
      responseVary,
    };
    return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      [CACHEABILITY_REQUEST_STATE]: state,
    });
  }

  const manifest = buildId ? readBoundManifest(rawManifest, buildId) : null;

  const state: RouteCacheabilityState = {
    admission:
      manifest && identity
        ? {
            manifest,
            policy: "manifest",
            ...identity,
            routePathname,
          }
        : { policy: "deny" },
    captureDeadlineAt: Date.now() + CACHEABILITY_PROBE_TIMEOUT_MS,
    conditionalRequest: readAppPageConditionalRequest(request),
    credentialedRequest,
    mode: "admit",
    applyCompletedResponsePolicy: options?.applyCompletedResponsePolicy,
    responseVary,
  };
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    [CACHEABILITY_REQUEST_STATE]: state,
  });
}

function readState(ctx: ExecutionContextLike): RouteCacheabilityState | null {
  return (
    (Reflect.get(ctx, CACHEABILITY_REQUEST_STATE) as RouteCacheabilityState | undefined) ?? null
  );
}

/** Apply request-stage-vetted positive config policy inside the admission boundary. */
export function applyResponseStageCachePolicy(
  response: Response,
  ctx: ExecutionContextLike,
  policyHeaders: ReadonlyArray<readonly [string, string]> | null | undefined,
): Response {
  if (!policyHeaders?.length) return response;
  recordConfigCachePolicy(readState(ctx), policyHeaders);

  try {
    applyResponseStagePolicyHeaders(response.headers, policyHeaders);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    applyResponseStagePolicyHeaders(headers, policyHeaders);
    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }
}

/** Record policy that a renderer applied before producing its response. */
export function recordResponseStageCachePolicy(
  ctx: ExecutionContextLike,
  policyHeaders: ReadonlyArray<readonly [string, string]> | null | undefined,
): void {
  if (!policyHeaders?.length) return;
  recordConfigCachePolicy(readState(ctx), policyHeaders);
}

function recordConfigCachePolicy(
  state: RouteCacheabilityState | null,
  policyHeaders: ReadonlyArray<readonly [string, string]>,
): void {
  if (!state) return;
  state.explicitConfigCachePolicy = true;
  // A Vary-only policy leaves the renderer's cache policy in place.
  for (const [name, value] of policyHeaders) {
    if (isCdnResponsePolicyHeader(name)) recordConfigCdnCachePolicyHeader(state, name, value);
  }
}

function probeResponse(
  state: RouteCacheabilityState,
  routeState: CacheabilityProbeRouteState,
  outcome: RouteCacheabilityOutcome,
  status: number,
  renderer?: { dynamicUsage: boolean; static: boolean },
): Response {
  // Next.js's build treats a private cache and a route-wide dynamic config as
  // dynamic usage too.
  const dynamicUsage =
    renderer?.dynamicUsage === true ||
    outcome.dynamicUsage === true ||
    state.patternDynamicReason !== undefined;
  const body: CacheabilityProbeResult = {
    cacheControl: outcome.cacheControl,
    ...(dynamicUsage ? { dynamicUsage: true as const } : {}),
    ...(state.explicitConfigCachePolicy ? { explicitConfigCachePolicy: true as const } : {}),
    kind: state.route?.kind,
    pattern: state.route?.pattern,
    reason: outcome.reason,
    ...(renderer ? { rendererStatic: renderer.static } : {}),
    ...(outcome.retryable ? { retryable: true as const } : {}),
    ...(state.resolvedRoutePathname ? { routePathname: state.resolvedRoutePathname } : {}),
    ...(routeState === "dynamic"
      ? { scope: state.patternDynamicReason ? ("pattern" as const) : ("identity" as const) }
      : {}),
    state: routeState,
    status,
    version: 1,
  };
  return applyCdnResponseBuildIdentityHeaders(
    Response.json(body, {
      headers: { "Cache-Control": NO_STORE_CACHE_CONTROL },
    }),
  );
}

/**
 * Convert an authenticated probe that terminated in request routing into a
 * valid identity-scoped dynamic result. Middleware redirects, custom responses,
 * and external rewrites never reach the reusable response stage.
 */
export function finalizeRequestStageCacheabilityProbe(
  response: Response,
  options: {
    mode: WorkerCacheabilityProbeMode | null;
    responseStageDispatched: boolean;
    route: WorkerCacheabilityProbeRoute | null;
  },
): Response {
  if (!options.mode || options.responseStageDispatched || !options.route) return response;
  void response.body?.cancel().catch(() => {});
  const body: CacheabilityProbeResult = {
    kind: options.route.kind,
    pattern: options.route.pattern,
    reason: "request routing completed without response-stage rendering",
    scope: "identity",
    state: "dynamic",
    status: response.status,
    terminal: true,
    version: 1,
  };
  return applyCdnResponseBuildIdentityHeaders(
    Response.json(body, {
      headers: { "Cache-Control": NO_STORE_CACHE_CONTROL },
    }),
  );
}

async function drainProbeBody(response: Response, deadlineAt: number): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    while (true) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) return "response body did not complete before the probe deadline";
      const result = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("response body did not complete before the probe deadline")),
            remaining,
          );
        }),
      ]);
      if (timeout !== undefined) {
        clearTimeout(timeout);
        timeout = undefined;
      }
      if (result.done) return null;
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    // Cancellation is cleanup, not part of classification. A user stream may
    // return a never-settling cancel promise; do not let it defeat the probe
    // deadline after the body read has already timed out.
    void reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
  }
}

type CapturedAdmissionBody =
  | { body: ReadableStream<Uint8Array> | null; kind: "captured" }
  | { body: ReadableStream<Uint8Array>; kind: "fallback" };

export type CacheabilityAdmissionCaptureBudget = {
  maxBytes: number;
  reservedBytes: number;
};

const isolateCaptureBudget: CacheabilityAdmissionCaptureBudget = {
  maxBytes: CACHEABILITY_ADMISSION_ISOLATE_BODY_LIMIT,
  reservedBytes: 0,
};

export function createCacheabilityAdmissionCaptureBudget(
  maxBytes: number,
): CacheabilityAdmissionCaptureBudget {
  return { maxBytes, reservedBytes: 0 };
}

type CapturedChunk = { reserved: boolean; value: Uint8Array };

function reserveChunk(budget: CacheabilityAdmissionCaptureBudget, byteLength: number): boolean {
  if (byteLength > budget.maxBytes - budget.reservedBytes) return false;
  budget.reservedBytes += byteLength;
  return true;
}

function releaseChunk(budget: CacheabilityAdmissionCaptureBudget, chunk: CapturedChunk): void {
  if (!chunk.reserved) return;
  chunk.reserved = false;
  budget.reservedBytes -= chunk.value.byteLength;
}

function releaseChunks(
  budget: CacheabilityAdmissionCaptureBudget,
  chunks: CapturedChunk[],
  start = 0,
): void {
  for (let index = start; index < chunks.length; index++) {
    releaseChunk(budget, chunks[index]);
  }
}

async function readBeforeDeadline<T>(
  promise: Promise<T>,
  deadlineAt: number,
): Promise<{ kind: "timeout" } | { kind: "value"; value: T }> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) return { kind: "timeout" };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ kind: "value" as const, value })),
      new Promise<{ kind: "timeout" }>((resolve) => {
        timeout = setTimeout(() => resolve({ kind: "timeout" }), remaining);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function continueCapturedBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  captured: CapturedChunk[],
  budget: CacheabilityAdmissionCaptureBudget,
  pendingRead?: Promise<ReadableStreamReadResult<Uint8Array>>,
): ReadableStream<Uint8Array> {
  let index = 0;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      reader.releaseLock();
    } catch {}
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (index < captured.length) {
          const chunk = captured[index++];
          controller.enqueue(chunk.value);
          releaseChunk(budget, chunk);
          return;
        }
        try {
          const result = await (pendingRead ?? reader.read());
          pendingRead = undefined;
          if (result.done) {
            release();
            controller.close();
          } else {
            controller.enqueue(result.value);
          }
        } catch (error) {
          release();
          controller.error(error);
        }
      },
      cancel(reason) {
        releaseChunks(budget, captured, index);
        try {
          // A user stream may return a never-settling cancellation promise.
          // Cleanup of the outer request must not wait for it.
          void reader
            .cancel(reason)
            .catch(() => {})
            .finally(release);
        } catch {
          release();
        }
      },
    },
    { highWaterMark: 0 },
  );
}

function replayCapturedBody(
  captured: CapturedChunk[],
  budget: CacheabilityAdmissionCaptureBudget,
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (index >= captured.length) {
          controller.close();
          return;
        }
        const chunk = captured[index++];
        controller.enqueue(chunk.value);
        releaseChunk(budget, chunk);
      },
      cancel() {
        releaseChunks(budget, captured, index);
      },
    },
    { highWaterMark: 0 },
  );
}

export async function captureCacheabilityAdmissionBody(
  body: ReadableStream<Uint8Array> | null,
  deadlineAt: number,
  limit = CACHEABILITY_ADMISSION_RESPONSE_BODY_LIMIT,
  budget = isolateCaptureBudget,
): Promise<CapturedAdmissionBody> {
  if (!body) return { body: null, kind: "captured" };
  const reader = body.getReader();
  const chunks: CapturedChunk[] = [];
  let total = 0;
  try {
    while (true) {
      const pendingRead = reader.read();
      const deadlineResult = await readBeforeDeadline(pendingRead, deadlineAt);
      if (deadlineResult.kind === "timeout") {
        return {
          body: continueCapturedBody(reader, chunks, budget, pendingRead),
          kind: "fallback",
        };
      }
      const result = deadlineResult.value;
      if (result.done) {
        reader.releaseLock();
        return { body: replayCapturedBody(chunks, budget), kind: "captured" };
      }
      const nextTotal = total + result.value.byteLength;
      const withinResponseLimit = nextTotal <= limit;
      const reserved = withinResponseLimit && reserveChunk(budget, result.value.byteLength);
      chunks.push({ reserved, value: result.value });
      total = nextTotal;
      if (!reserved) {
        return { body: continueCapturedBody(reader, chunks, budget), kind: "fallback" };
      }
    }
  } catch (error) {
    releaseChunks(budget, chunks);
    const release = () => {
      try {
        reader.releaseLock();
      } catch {}
    };
    try {
      const cancellation = reader.cancel(error);
      release();
      void cancellation.catch(() => {}).finally(release);
    } catch {
      release();
    }
    throw error;
  }
}

function responseWithCachePolicy(
  response: Response,
  body: BodyInit | null,
  outcome: RouteCacheabilityOutcome | null,
  browserCacheControl?: string,
  completedRender?: Pick<RouteCacheabilityOutcome, "headers" | "staleTimeSeconds" | "status">,
): Response {
  const headers = new Headers(response.headers);
  if (typeof body === "string") headers.delete("Content-Length");
  // The response already carries middleware's headers, which win over the
  // render's, as on a fresh render or an ISR replay.
  for (const [name, value] of Object.entries(completedRender?.headers ?? {})) {
    if (!headers.has(name)) headers.set(name, value);
  }
  const cacheControl = outcome?.cacheable === true ? outcome.cacheControl : undefined;
  applyCdnResponseHeaders(
    headers,
    cacheControl
      ? { cacheControl, tags: outcome?.tags, browserCacheControl }
      : { cacheControl: NO_STORE_CACHE_CONTROL, browserCacheControl },
  );
  if (cacheControl && completedRender) {
    // The stored response carries its completed render's client stale time,
    // as an ISR replay does, in place of the live stream's pending marker.
    // Middleware's value wins, as on a replay.
    headers.delete(VINEXT_STALE_TIME_PENDING_HEADER);
    if (
      completedRender.staleTimeSeconds !== undefined &&
      !headers.has(NEXT_ROUTER_STALE_TIME_HEADER)
    ) {
      headers.set(
        NEXT_ROUTER_STALE_TIME_HEADER,
        String(Math.floor(completedRender.staleTimeSeconds)),
      );
    }
  }
  const status = completedRender?.status ?? response.status;
  // A completed status replaces a streamed 200 only for a page's special
  // error, and the request stage sends its 401, 403 or 404 to a Link's
  // segment prefetch as a 200.
  const completed = completedRender?.status;
  if (completed === 401 || completed === 403 || completed === 404) {
    headers.set(VINEXT_SPECIAL_ERROR_STATUS_HEADER, String(completed));
  }
  return new Response(body, {
    headers,
    status,
    statusText: status === response.status ? response.statusText : "",
  });
}

async function stripSharedHtmlClientTraceMetadata(
  body: ReadableStream<Uint8Array> | null,
  marker: string,
): Promise<string | null> {
  if (!body) return null;
  const html = await new Response(body).text();
  const { stripClientTraceMetadataBlock } = await import("./client-trace-metadata.js");
  return stripClientTraceMetadataBlock(html, marker);
}

/** Only an explicitly authored provider policy may override framework storage. */
function explicitProviderOutcome(
  response: Response,
  state: RouteCacheabilityState,
): RouteCacheabilityOutcome | null {
  const name = readCdnResponsePolicyHeaderName(response.headers);
  if (!name || name === "cache-control") return null;
  const value = response.headers.get(name);
  const isExplicit =
    state.explicitResponseCachePolicy ||
    state.configCdnCachePolicy?.get(name) === value ||
    (state.frameworkResponseCachePolicy && state.frameworkResponseCachePolicy.get(name) !== value);
  if (!isExplicit || !value) return null;
  const cacheControl = readCdnResponseCacheControl(response.headers);
  if (!cacheControl) return null;
  return isNonCacheableCacheControl(cacheControl)
    ? { cacheable: false }
    : {
        cacheable: true,
        cacheControl,
        ...(state.cdnCacheTags ? { tags: state.cdnCacheTags } : {}),
      };
}

function completedRouteOutcome(
  response: Response,
  state: RouteCacheabilityState,
  rendererOutcome: RouteCacheabilityOutcome | null = state.outcome ?? null,
): RouteCacheabilityOutcome | null {
  if (state.forcedDynamicReason) {
    return { cacheable: false, reason: state.forcedDynamicReason };
  }
  const varyRejectionReason = cacheabilityVaryRejectionReason(response.headers, state);
  if (varyRejectionReason) return { cacheable: false, reason: varyRejectionReason };
  if (response.headers.has("set-cookie")) {
    return { cacheable: false, reason: "response sets a cookie" };
  }
  if (rendererOutcome?.dynamicUsage) return rendererOutcome;
  // Cache-Control is a wire header, not origin ISR metadata. This also keeps
  // GSSP/Pages APIs dynamic when their browser response is explicitly public.
  const outcome = explicitProviderOutcome(response, state) ?? rendererOutcome;
  const tags = outcome?.tags ?? rendererOutcome?.tags ?? state.cdnCacheTags;
  return outcome && tags && outcome.tags !== tags ? { ...outcome, tags } : outcome;
}

function staticToDynamicResponse(route: CacheabilityManifestRoute, pathname?: string): Response {
  const headers = new Headers({ "Content-Type": "text/plain; charset=utf-8" });
  applyCdnResponseHeaders(headers, { cacheControl: NO_STORE_CACHE_CONTROL });
  // Next.js's error, which the Node server's renders throw too. The completed
  // response has no error boundary output to send, since the renderer
  // rendered the page before the manifest's classification failed it.
  const error = createAppPageStaticToDynamicError(pathname ?? route.pattern);
  console.error(error);
  return new Response(error.message, { headers, status: 500 });
}

function cacheabilityEvaluationFailureResponse(pattern: string): Response {
  const headers = new Headers({ "Content-Type": "text/plain; charset=utf-8" });
  applyCdnResponseHeaders(headers, { cacheControl: NO_STORE_CACHE_CONTROL });
  return new Response(`[vinext] Route ${pattern} failed during cacheability evaluation.`, {
    headers,
    status: 500,
  });
}

function hasStrictFinalResponseVeto(response: Response, state: RouteCacheabilityState): boolean {
  const providerHeaders = new Headers(response.headers);
  providerHeaders.delete("Cache-Control");
  return Boolean(
    state.finalResponseVetoReason ||
    response.headers.has("set-cookie") ||
    hasExplicitNonCacheableResponsePolicy(providerHeaders, state.frameworkResponseCachePolicy),
  );
}

async function finalizeWorkerCacheabilityAdmission(
  response: Response,
  state: RouteCacheabilityState,
): Promise<Response> {
  // This layer classifies App Pages only. Hybrid routing can hand the request
  // to Pages Router after admission begins; retain the Pages response and its
  // independently computed cache policy until Pages probing is introduced by
  // its own stack layer.
  if (state.preserveResponseCachePolicy) return response;

  const browserCacheControl =
    state.explicitResponseCachePolicy ||
    state.configCdnCachePolicy?.has("cache-control") ||
    state.route?.kind === "pages-api" ||
    (state.route?.kind === "pages-page" && state.outcome?.cacheable !== true)
      ? (response.headers.get("Cache-Control") ?? undefined)
      : undefined;

  const admission = state.admission;

  // App Route Handlers normally prove body completion inside their execution
  // boundary, while Pages APIs arrive here with their stream still live.
  // Config or application headers can explicitly publish either response.
  // Require a clean completed body before an unlisted endpoint can enter the
  // shared cache.
  if (state.route?.kind === "app-route" || state.route?.kind === "pages-api") {
    let manifestRoute: CacheabilityManifestRoute | null = null;
    const responseOutcome = completedRouteOutcome(response, state);
    const representation = admission?.representation
      ? resolveCacheabilityRepresentation(
          admission.representation as CacheabilityRepresentation,
          state.route.kind,
        )
      : null;
    const hasExplicitRuntimePolicy = responseOutcome?.cacheable === true;
    if (!admission || admission.policy === "deny" || !representation || !admission.requestKey) {
      return responseWithCachePolicy(response, response.body, null, browserCacheControl);
    }
    if (admission.policy === "manifest" && state.route.kind === "app-route") {
      const manifest = admission.manifest as CacheabilityManifest;
      manifestRoute = findCacheabilityManifestRoute(
        manifest,
        state.route.kind,
        state.route.pattern,
      );
    }
    const isManifestAuthorized =
      manifestRoute !== null &&
      admission.routePathname !== undefined &&
      cacheabilityManifestRouteState(manifestRoute, admission.routePathname, representation) !==
        null;
    const canUseBoundedRuntimeAdmission =
      hasExplicitRuntimePolicy &&
      (admission.policy === "runtime" ||
        (admission.policy === "manifest" && !isManifestAuthorized));
    if (
      (!isManifestAuthorized && !canUseBoundedRuntimeAdmission) ||
      response.status >= 500 ||
      state.credentialedRequest ||
      state.forcedDynamicReason ||
      hasStrictFinalResponseVeto(response, state) ||
      cacheabilityVaryRejectionReason(response.headers, state) !== null
    ) {
      return responseWithCachePolicy(response, response.body, null, browserCacheControl);
    }

    const outcome = responseOutcome;
    // A manifest-backed candidate still owns an EOF boundary even when its
    // runtime outcome denies storage. Preserve late-error handling without
    // admitting the response or buffering ordinary dynamic APIs.
    if (state.completedResponseBody) {
      if (!outcome?.cacheable || !outcome.cacheControl) {
        return responseWithCachePolicy(response, response.body, null, browserCacheControl);
      }
      if (!state.applyCompletedResponsePolicy) return response;
      return responseWithCachePolicy(response, response.body, outcome, browserCacheControl);
    }

    let captured: CapturedAdmissionBody;
    try {
      captured = await captureCacheabilityAdmissionBody(
        response.body,
        state.captureDeadlineAt,
        CACHEABILITY_ADMISSION_RESPONSE_BODY_LIMIT,
        state.captureBudget ?? isolateCaptureBudget,
      );
    } catch {
      return cacheabilityEvaluationFailureResponse(state.route.pattern);
    }
    if (captured.kind === "fallback") {
      return responseWithCachePolicy(response, captured.body, null, browserCacheControl);
    }
    // The body can record a final-response veto while it streams.
    if (state.finalResponseVetoReason) {
      return responseWithCachePolicy(response, captured.body, null, browserCacheControl);
    }
    return responseWithCachePolicy(response, captured.body, outcome, browserCacheControl);
  }

  if (
    !admission ||
    admission.policy === "deny" ||
    !admission.representation ||
    !admission.requestKey ||
    !state.route ||
    response.status >= 500
  ) {
    return responseWithCachePolicy(response, response.body, null, browserCacheControl);
  }
  const pageRoute = { kind: state.route.kind, pattern: state.route.pattern };
  const requestRepresentation = admission.representation as CacheabilityRepresentation;
  const representation = resolveCacheabilityRepresentation(requestRepresentation, pageRoute.kind);
  if (!cacheabilityRepresentationMatchesPageRoute(pageRoute.kind, representation)) {
    return responseWithCachePolicy(response, response.body, null, browserCacheControl);
  }

  let manifestRoute: CacheabilityManifestRoute | null = null;
  let manifestRouteState: ReturnType<typeof cacheabilityManifestRouteState> = null;
  if (admission.policy === "manifest") {
    const manifest = admission.manifest as CacheabilityManifest;
    manifestRoute = findCacheabilityManifestRoute(manifest, pageRoute.kind, pageRoute.pattern);
    manifestRouteState = admission.routePathname
      ? cacheabilityManifestPageState(
          manifest,
          pageRoute,
          requestRepresentation,
          admission.routePathname,
        )
      : null;
    if (!manifestRoute || !manifestRouteState) {
      return responseWithCachePolicy(response, response.body, null, browserCacheControl);
    }
  }
  // Next.js buffers and stores a page only when its prerender manifest lists
  // the route (`isSSG`, build/templates/app-page-runtime.ts), and streams any
  // other. When the build's prerender list was loaded, it decides here as it
  // does for the render: a route it leaves out streams unadmitted, whatever
  // state the cacheability manifest gives its path. Without that list, the
  // cacheability manifest checked above is the fallback; its `runtime-check`
  // state still admits, since it is what lets an on-demand ISR path in.
  if (
    state.route.kind === "app-page" &&
    isPrerenderedAppRoutePattern(pageRoute.pattern) !== undefined &&
    resolveAppPageStaticGeneration(pageRoute.pattern) === "dynamic"
  ) {
    return responseWithCachePolicy(response, response.body, null, browserCacheControl);
  }

  if (state.forcedDynamicReason) {
    return responseWithCachePolicy(response, response.body, null, browserCacheControl);
  }
  if (hasStrictFinalResponseVeto(response, state)) {
    return responseWithCachePolicy(response, response.body, null, browserCacheControl);
  }
  if (cacheabilityVaryRejectionReason(response.headers, state) !== null) {
    return responseWithCachePolicy(response, response.body, null, browserCacheControl);
  }
  // GSSP/GIP already completed their data phase. Without a provider opt-in,
  // their browser policy can leave immediately and their body stays streaming.
  if (
    state.route.kind === "pages-page" &&
    !state.completion &&
    completedRouteOutcome(response, state)?.cacheable !== true
  ) {
    return responseWithCachePolicy(response, response.body, null, browserCacheControl);
  }
  let captured: CapturedAdmissionBody;
  try {
    captured = await captureCacheabilityAdmissionBody(
      response.body,
      state.captureDeadlineAt,
      CACHEABILITY_ADMISSION_RESPONSE_BODY_LIMIT,
      state.captureBudget ?? isolateCaptureBudget,
    );
  } catch {
    return cacheabilityEvaluationFailureResponse(state.route.pattern);
  }
  if (captured.kind === "fallback") {
    return responseWithCachePolicy(response, captured.body, null, browserCacheControl);
  }

  const rendererOutcome = state.completion ? await state.completion : (state.outcome ?? null);
  // A late boundary can record a final-response veto while the body streams.
  // It keeps the completed response private, never a static-to-dynamic 500.
  if (state.finalResponseVetoReason) {
    return responseWithCachePolicy(response, captured.body, null, browserCacheControl);
  }
  const outcome = completedRouteOutcome(response, state, rendererOutcome);
  // Next.js answers a prerender whose render reported an error with a 500 it
  // never stores: a document keeps the error boundary output it rendered, a
  // Flight response is empty. The adapter that sends a MISS after admission
  // is told, so it sends this 500 too.
  // Ported from Next.js 16.4.6: packages/next/src/build/templates/app-page-runtime.ts
  // (handleResponse's `'error' in cacheEntry` branch)
  if (state.route.kind === "app-page" && outcome?.renderError === true) {
    if (representation !== "html") await captured.body?.cancel().catch(() => {});
    getCdnCacheAdapter().captureFailedRender?.();
    return failedPrerenderResponse(response, representation === "html" ? captured.body : null);
  }
  if (outcome?.cacheable !== true || !outcome.cacheControl) {
    // Next.js throws a static-to-dynamic error only when the runtime render
    // actually observed dynamic usage. An absent outcome can also mean the
    // renderer deliberately bypassed its cache-write path (notably draft mode
    // and nonce-bearing HTML), in which case the completed response must stay
    // private without being replaced by a 500.
    if (
      manifestRoute &&
      manifestRouteState === "static-candidate" &&
      outcome?.dynamicUsage === true
    ) {
      // The replacement 500 does not consume the captured replay stream. Its
      // cancellation releases the isolate-wide byte reservation immediately.
      await captured.body?.cancel().catch(() => {});
      return staticToDynamicResponse(manifestRoute, admission.routePathname);
    }
    return responseWithCachePolicy(response, captured.body, null, browserCacheControl);
  }
  // Every query can share a rendered App page's response, so the renderer's
  // policy is admitted only with proof the render left searchParams unread. A
  // later next.config policy replaces the renderer's and is cached per URL, as
  // in Next.js, even when it matches the renderer's value. Config replaces it
  // only through the header that wins the adapter's precedence; a Vary-only
  // rule or a lower-priority header leaves the renderer's policy in place.
  // A changed effective value alone is not provenance: an adapter that cannot
  // name its winning header may map a renderer-owned header to a new value,
  // so an unattributed policy keeps the proof requirement.
  const effectivePolicyHeader = readCdnResponsePolicyHeaderName(response.headers);
  const replacesRendererPolicy =
    outcome !== rendererOutcome &&
    effectivePolicyHeader !== null &&
    state.configCdnCachePolicy?.get(effectivePolicyHeader) ===
      response.headers.get(effectivePolicyHeader);
  if (
    state.route.kind === "app-page" &&
    !replacesRendererPolicy &&
    rendererOutcome?.searchParamsUnread !== true
  ) {
    return responseWithCachePolicy(response, captured.body, null, browserCacheControl);
  }
  const admittedBody =
    representation === "html" && state.clientTraceMetadataMarker
      ? await stripSharedHtmlClientTraceMetadata(captured.body, state.clientTraceMetadataMarker)
      : captured.body;
  // Next.js sends an App page's document it stores as the string it stored,
  // with that string's ETag, and answers a request it matches with a 304
  // (server/response-cache/utils.ts, server/send-payload.ts). The stored
  // string is the one without this request's client trace metadata.
  const etagHtml =
    state.route.kind === "app-page" && representation === "html" && generatesETags()
      ? await new Response(admittedBody).text()
      : null;
  const admitted = responseWithCachePolicy(
    response,
    etagHtml ?? admittedBody,
    outcome,
    browserCacheControl,
    // The body is complete, so the response can take the status and stale
    // time its render resolved, as Next.js sends a buffered cache entry.
    rendererOutcome ?? undefined,
  );
  return etagHtml === null
    ? admitted
    : sendAppPageDocument(admitted, etagHtml, state.conditionalRequest);
}

export async function finalizeWorkerCacheabilityResponse(
  response: Response,
  ctx: ExecutionContextLike,
): Promise<Response> {
  const state = readState(ctx);
  if (!state) return response;

  if (state.mode === "admit") {
    // An upgrade is never cached, and rebuilding it drops its webSocket. A
    // probe still answers with its envelope.
    if (isWebSocketUpgradeResponse(response)) return response;
    return finalizeWorkerCacheabilityAdmission(response, state);
  }

  if (state.mode === "identity") {
    await response.body?.cancel().catch(() => {});
    return probeResponse(
      state,
      state.route ? "runtime-check" : "probe-failed",
      state.route
        ? { cacheable: false }
        : { cacheable: false, reason: "request did not resolve to a probeable page route" },
      response.status,
    );
  }

  if (!state.route) {
    await response.body?.cancel().catch(() => {});
    return probeResponse(
      state,
      "probe-failed",
      { cacheable: false, reason: "request did not resolve to a probeable page route" },
      response.status,
    );
  }

  // A private-cache boundary suspends before request-private user code runs.
  // Only that dedicated framework bailout may outrank an internal render
  // status; ordinary dynamic usage must never hide a genuine route 5xx.
  if (state.probeBailout?.kind === "private-cache") {
    await response.body?.cancel().catch(() => {});
    return probeResponse(state, "dynamic", state.probeBailout.outcome, response.status);
  }

  if (response.status >= 500) {
    await response.body?.cancel().catch(() => {});
    return probeResponse(
      state,
      "probe-failed",
      { cacheable: false, reason: `route returned HTTP ${response.status}` },
      response.status,
    );
  }

  if (state.patternDynamicReason && !state.explicitConfigCachePolicy) {
    // Route configuration is pattern-wide. An explicit provider policy may
    // still require completed-response classification; ordinary Cache-Control
    // cannot override framework storage. A real route 5xx above must never be
    // hidden by pruning.
    await response.body?.cancel().catch(() => {});
    return probeResponse(
      state,
      "dynamic",
      { cacheable: false, reason: state.patternDynamicReason },
      response.status,
    );
  }

  const drainFailure = await drainProbeBody(response, state.captureDeadlineAt);
  if (drainFailure) {
    return probeResponse(
      state,
      "probe-failed",
      { cacheable: false, classificationFailure: true, reason: drainFailure, retryable: true },
      response.status,
    );
  }

  const rendererOutcome = state.completion ? await state.completion : (state.outcome ?? null);
  const outcome = completedRouteOutcome(response, state, rendererOutcome);
  if (!outcome) {
    return probeResponse(
      state,
      "dynamic",
      { cacheable: false, reason: "completed render did not produce a reusable cache policy" },
      response.status,
    );
  }
  return probeResponse(
    state,
    outcome.cacheable
      ? "static-candidate"
      : outcome.classificationFailure
        ? "probe-failed"
        : "dynamic",
    outcome,
    response.status,
    {
      dynamicUsage: rendererOutcome?.dynamicUsage === true,
      static: rendererOutcome?.cacheable === true && rendererOutcome.dynamicUsage !== true,
    },
  );
}

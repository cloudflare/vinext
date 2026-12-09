import type { ReactNode } from "react";
import type { ReactFormState } from "react-dom/client";
import type { NavigationContext } from "vinext/shims/navigation";
import type { AppPageCacheSetter } from "./isr-cache.js";
import type { AppPageSegmentData } from "vinext/shims/cache-handler";
import type { RootParams } from "vinext/shims/root-params";
import { runWithFetchDedupe } from "vinext/shims/fetch-cache";
import {
  countShellAndStaticStageBytes,
  RenderStage,
  StagedRenderingController,
  SyncIOMode,
} from "vinext/shims/internal/staged-rendering";
import {
  createStagedPrerenderCacheTasks,
  waitForStagedCacheReady,
  waitForStagedPrerenderCacheTasks,
} from "vinext/shims/internal/staged-prerender-cache-tasks";
import { installSyncIOTracking, isPrerenderInterruptedError } from "vinext/shims/internal/sync-io";
import { markDynamicUsage } from "vinext/shims/internal/headers-state";
import { runStagedPrerender, trackStreamCompletion } from "./app-page-staged-prerender.js";
import { anyAbortSignal } from "../utils/any-abort-signal.js";
import {
  workUnitAsyncStorage,
  type RequestStore,
} from "vinext/shims/internal/work-unit-async-storage";
import {
  getPprFallbackShellState,
  markPprFallbackShellUnexpectedAbort,
  waitForPprFallbackShellCacheTasks,
  type PprFallbackShellState,
} from "vinext/shims/ppr-fallback-shell";
import { _getResumeDataCacheCollector } from "vinext/shims/cache-request-state";
import { stringifyResumeDataCache } from "vinext/shims/resume-data-cache";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import { getCdnCacheAdapter } from "vinext/shims/cdn-cache";
import { resolveClientStaleTimeSeconds } from "../utils/cache-control-metadata.js";
import { AppElementsWire, isAppElementsRecord, type AppOutgoingElements } from "./app-elements.js";
import {
  APP_RUNTIME_PREFETCH_KEY,
  APP_SHELL_BYTE_LENGTH_KEY,
  APP_SHELL_USED_SESSION_DATA_KEY,
  APP_STALE_TIME_KEY,
  APP_STATIC_STAGE_BYTE_LENGTH_KEY,
  APP_VARY_PARAMS_KEY,
} from "./app-elements-wire.js";
import { resolveStaticStaleTimeSeconds } from "./app-page-cache.js";
import {
  createRuntimePrerenderStages,
  getRuntimePrerenderMode,
  runStagesSettlingOutput,
} from "./app-runtime-prerender-stages.js";
import {
  createDevStagedDocumentRender,
  type AppPageDevShellReplay,
} from "./app-page-dev-staged-render.js";
import { getAppPageLayoutGate } from "./app-page-layout-gate.js";
import { hasDigest } from "./app-rsc-errors.js";
import { internalServerErrorResponse } from "./http-error-responses.js";
import { mergeMiddlewareResponseHeaders } from "./middleware-response-headers.js";
import { isBailoutToCSRError } from "vinext/shims/navigation-errors";
import {
  finalizeAppPageCacheabilityEvaluationResponse,
  finalizeAppPageHtmlCacheResponse,
  finalizeAppPageRscCacheResponse,
  type AppPageStoreDecision,
} from "./app-page-cache-finalizer.js";
import {
  buildAppPageFontLinkHeader,
  readAppPageBinaryStream,
  resolveAppPageCaughtAccessBoundaries,
  resolveAppPageShellSpecialError,
  resolveAppPageSpecialError,
  resolveAppPageSpecialErrorStoredHeaders,
  teeAppPageRscStreamForCapture,
  type AppPageFontPreload,
  type AppPageSpecialError,
} from "./app-page-execution.js";
import { readFlightAhead } from "./flight-read-ahead.js";
import { createAppPageRscRenderStatusResolver } from "./app-page-rsc-render-status.js";
import {
  applyAppPageShellSpecialErrorStatus,
  createAppPageStaticGenerationStatusCapture,
  type AppPageStaticGenerationStatus,
} from "./app-page-static-generation-status.js";
import {
  applyAppPageRequestCacheLife,
  applyClientStaleTimeHeader,
  applyEdgeRuntimeHeader,
  buildAppPageHtmlResponse,
  buildAppPageRscResponse,
  resolveAppPageHtmlResponsePolicy,
  resolveAppPageRscResponsePolicy,
  resolveUncacheableCacheControl,
  type AppPageMiddlewareContext,
  type AppPageResponseTiming,
} from "./app-page-response.js";
import {
  buildAppPageHtmlDocumentResponse,
  buildAppPageLinkHeader,
  createAppPageFontData,
  createAppPageRscErrorTracker,
  createAppPageSsrErrorHandler,
  deferAppPageRequestContextCleanup,
  renderAppPageHtmlStream,
  renderAppPageHtmlStreamWithRecovery,
  type AppPagePprShellResume,
  type AppPageSsrHandler,
} from "./app-page-stream.js";
import {
  APP_RSC_RENDER_MODE_NAVIGATION,
  VINEXT_STATIC_SHELL_HEADER,
  type AppRscRenderMode,
} from "./app-rsc-render-mode.js";
import type { InitialNavigationCacheMetadata } from "./app-ssr-stream.js";
import {
  createArtifactCompatibilityEnvelope,
  createArtifactCompatibilityGraphVersion,
  type ArtifactCompatibilityEnvelope,
} from "./artifact-compatibility.js";
import {
  applyCdnResponseHeaders,
  isCdnResponsePolicyHeader,
  NEVER_CACHE_CONTROL,
  NO_STORE_CACHE_CONTROL,
} from "./cache-control.js";
import {
  createAppPageHtmlOutputScope,
  createAppPageRenderObservation,
  createAppPageRscOutputScope,
  type AppPageRenderObservationState,
} from "./app-page-render-observation.js";
import { isRenderDynamicLatched, peekDynamicUsage } from "vinext/shims/headers";
import {
  bindRequestContext,
  preserveFullyBufferedBodyMetadata,
} from "vinext/shims/unified-request-context";
import { setCacheStateHeaders } from "./cache-headers.js";
import {
  VINEXT_DYNAMIC_STALE_TIME_HEADER,
  VINEXT_RSC_COMPLETION_METADATA_HEADER,
  VINEXT_RSC_REDIRECT_HEADER,
} from "./headers.js";
import {
  applyPrerenderCacheLifeHeader,
  applyPrerenderCacheTagsHeader,
  applyPrerenderLinkHeader,
} from "./prerender-cache-life-header.js";
import { getNextErrorDigest } from "./next-error-digest.js";
import {
  bufferPrerenderResponse,
  consumeUnreadSlotFallbackError,
  createPrerenderRenderErrorTracker,
  markPrerenderRenderError,
} from "./prerender-render-error.js";
import {
  appendRscCompletionMetadata,
  extractRscCompletionMetadata,
} from "./rsc-completion-metadata.js";
import type { AppRenderErrorContextOverrides } from "./app-rsc-error-handler.js";
import { recordAppPageRenderError, traceAppPageRender } from "./app-page-tracing.js";
import type { FrameworkSpan } from "./framework-tracer.js";
import { traceResponseStartWithCompletion } from "./response-start-tracing.js";
import {
  failedPrerenderResponse,
  sendStoredAppPageDocument,
  type AppPageConditionalRequest,
} from "./app-page-etag.js";
import {
  createAppPageStaticToDynamicError,
  failsAppPageWhenTurnedDynamic,
} from "./app-page-static-to-dynamic.js";
import {
  copyLinkHeaderProvenance,
  getFrameworkLinkHeader,
} from "./app-response-header-provenance.js";
import {
  getRouteCacheabilityCaptureOptions,
  isRouteCacheabilityEvaluation,
  recordRouteCacheabilityClientTraceMetadataMarker,
} from "vinext/shims/cacheability-classification";
import type { AppPageStaticGeneration } from "./app-page-static-generation.js";

type AppPageBoundaryOnError = (
  error: unknown,
  requestInfo: unknown,
  errorContext: unknown,
) => unknown;
type AppPageDebugLogger = (event: string, detail: string) => void;

type AppPageRequestCacheLife = {
  revalidate?: number;
  expire?: number;
  stale?: number;
};

type AppPageRenderableElement = ReactNode | Readonly<Record<string, ReactNode>>;

type AppPageSpecialErrorRenderOptions = {
  /**
   * The document may be stored in place of the page's, so like a cache
   * candidate's render it must not carry the request's query.
   */
  isCacheCandidate?: boolean;
  /**
   * The page's own document, in which parallel slot boundaries caught the
   * error, to send in place of a fallback page.
   */
  caughtDocument?: Response;
};

type PreparedAppPageElement =
  | { element: AppPageRenderableElement; response?: never }
  | { element?: never; response: Response };

type RenderAppPageLifecycleOptionsBase = {
  basePath?: string;
  bypassInterceptionContextCache?: boolean;
  /**
   * Splits the payload the page's RSC entry stores into its segment responses
   * (server/app-segment-data.ts). Set for a page without Cache Components.
   */
  collectSegmentData?: (rscData: ArrayBuffer) => Promise<AppPageSegmentData | null>;
  /**
   * Allow-list of OpenTelemetry propagation keys to emit as `<meta>` tags in
   * the SSR head. From `experimental.clientTraceMetadata` in `next.config`.
   * Undefined or empty disables emission.
   */
  clientTraceMetadata?: readonly string[];
  /**
   * Maximum total length (in characters) of the preload `Link` header emitted
   * during SSR. `0` disables emission. From `reactMaxHeadersLength` in
   * `next.config`.
   */
  reactMaxHeadersLength?: number;
  cleanPathname: string;
  clearRequestContext: () => void;
  consumeDynamicUsage: () => boolean;
  peekDynamicUsage?: () => boolean;
  consumeRenderObservationState?: () => AppPageRenderObservationState;
  /** Read and clear any invalid dynamic usage error recorded during render (dev-only). */
  consumeInvalidDynamicUsageError?: () => unknown;
  /** The request's conditional headers, which a stored document answers. */
  conditionalRequest?: AppPageConditionalRequest;
  /**
   * Whether the build generated the route statically, read from its prerender
   * manifest (or, on a deployment with none, its cacheability manifest), as
   * Next.js reads its prerender manifest for `isSSG`. `undefined` when no
   * manifest was loaded: dev, or a server built without a prerender step.
   */
  staticGeneration?: AppPageStaticGeneration;
  createRscOnErrorHandler: (
    pathname: string,
    routePath: string,
    overrides?: AppRenderErrorContextOverrides,
  ) => AppPageBoundaryOnError;
  /**
   * Whether the route's own boundaries catch its page's HTTP access fallback
   * in the document, as for a route with parallel slots, which keep rendering
   * beside them (see `resolveAppPageCaughtAccessBoundaries`).
   */
  catchesRouteSignals?: boolean;
  getFontLinks: () => string[];
  getFontPreloads: () => AppPageFontPreload[];
  getFontStyles: () => string[];
  getNavigationContext: () => NavigationContext | null;
  getPageTags: () => string[];
  getRequestCacheLife: () => AppPageRequestCacheLife | null;
  peekRequestCacheLife?: () => AppPageRequestCacheLife | null;
  getDraftModeCookieHeader: () => string | null | undefined;
  handlerStart: number;
  dynamicStaleTimeSeconds?: number;
  isDynamicError: boolean;
  isDraftMode: boolean;
  isEdgeRuntime?: boolean;
  isForceDynamic: boolean;
  isForceStatic: boolean;
  /**
   * Whether Next.js would classify the route as static or SSG from its config
   * (`isAppPageStaticEligible`). Other routes are never full-page cached.
   */
  isStaticEligible: boolean;
  /**
   * Production render that may be stored under a query-free key: SSR
   * `useSearchParams()` waits until the render is known to be dynamic, and
   * bails out to client rendering otherwise.
   */
  isCacheCandidate?: boolean;
  isProgressiveActionRender?: boolean;
  isPrerender?: boolean;
  /**
   * A production request's RSC render that Next.js renders dynamically under
   * PPR (`isDynamicRSCRequest`): it's never stored, and it's sent uncacheable.
   */
  isDynamicRscRequest?: boolean;
  /**
   * Render this dynamic navigation, or a dynamic document's initial payload,
   * in stages, as Next.js does under `cachedNavigations`
   * (generateStagedDynamicFlightRenderResultNode, app-render.tsx:953-1131,
   * and the document's at 3892-4060, v16.4.6), telling the client how many
   * bytes the static stage took so it can cache that stage alone.
   */
  stagesNavigation?: boolean;
  /**
   * `next dev`'s static shell validation of this document: it renders in
   * stages, and `onReplay` gets what replays its Flight output into a stage's
   * shell (server/app-page-dev-staged-render.ts), once the response started.
   */
  devShellValidation?: {
    partialPrefetching: boolean;
    onReplay: (replay: AppPageDevShellReplay) => void;
  };
  /**
   * The params of a staged navigation that resolve after its static stage:
   * those the build left to the route's fallback shell for this path.
   */
  stagedFallbackParamNames?: readonly string[];
  /**
   * The route uses Partial Prefetching (Next.js's PrefetchingMode.Partial):
   * sync IO is allowed in the Dynamic stage alone (getSyncIOMode,
   * app-render.tsx:5472-5479, v16.4.6).
   */
  partialPrefetching?: boolean;
  /**
   * The page's runtime prefetch, rendered through NavigationRuntime, that a
   * staged render embeds as Next.js's `p`. Null when it can't be rendered.
   */
  renderEmbeddedRuntimePrefetch?: () => Promise<Response | null>;
  /** PPR routes send every RSC response as a 200. */
  isRoutePPREnabled?: boolean;
  isSpeculativePrerender?: boolean;
  /** Wait for the whole document before its first byte, as a prerender does. */
  renderWholeDocument?: boolean;
  /**
   * A Cache Components page whose `revalidate = false` lifetime only defaults
   * from its static generation (a generated path, or a param a "blocking"
   * `unstable_paramMatching` admits): Next.js renders it whole before it
   * answers, and sends the Cache-Control the render's collected cacheLife
   * gives (build/templates/app-page-runtime.ts:1278-1291 and the
   * `getCacheControlHeader(cacheEntry.cacheControl)` it sends,
   * server/lib/cache-control.ts, v16.4.6). So the response waits for its
   * Flight render, which resolves every `"use cache"` scope's cacheLife,
   * before its policy is built, unless the render turns dynamic.
   */
  resolvesCacheLifeBeforeHeaders?: boolean;
  isProduction: boolean;
  omitPendingDynamicCacheState?: boolean;
  isRscRequest: boolean;
  traceOperation?: "prerender" | "render";
  onRenderComplete?: (completion: Promise<void>) => void;
  isrDebug?: AppPageDebugLogger;
  isrHtmlKey: (pathname: string) => string;
  isrRscKey: (
    pathname: string,
    mountedSlotsHeader?: string | null,
    renderMode?: AppRscRenderMode,
    interceptionContext?: string | null,
    interceptionId?: string | null,
  ) => string;
  isrSet: AppPageCacheSetter;
  interceptionContext?: string | null;
  interceptionId?: string | null;
  loadSsrHandler: () => Promise<AppPageSsrHandler>;
  middlewareContext: AppPageMiddlewareContext;
  navigationParams: Record<string, unknown>;
  params: Record<string, unknown>;
  pprFallbackShellSignal?: AbortSignal;
  pprFallbackShellReactSignal?: AbortSignal;
  abortPprFallbackShell?: () => void;
  /**
   * The fallback shell's task boundary: called with whether its render
   * finished, it leaves what is still pending out (ppr-fallback-shell.ts).
   */
  cutOffPprFallbackShell?: (isComplete: () => boolean) => void;
  /** Whether the fallback shell's payload left holes. */
  isPprFallbackShellPartial?: () => boolean;
  /** A stored shell this render resumes. */
  pprShellResume?: AppPagePprShellResume;
  rootParams?: RootParams;
  peekRenderObservationState?: () => AppPageRenderObservationState;
  expireSeconds?: number;
  formState?: ReactFormState | null;
  revalidateSeconds: number | null;
  renderErrorBoundaryResponse: (
    error: unknown,
    errorOrigin: "rsc" | "ssr",
    /** The index of the route layout whose own component threw `error`, if one did. */
    throwingLayoutIndex?: number,
  ) => Promise<Response | null>;
  renderPageSpecialError: (
    specialError: AppPageSpecialError,
    renderOptions?: AppPageSpecialErrorRenderOptions,
  ) => Promise<Response>;
  renderToReadableStream: (
    element: ReactNode | AppOutgoingElements,
    options: { onError: AppPageBoundaryOnError; signal?: AbortSignal },
  ) => ReadableStream<Uint8Array>;
  prerenderToReadableStream?: (
    element: ReactNode | AppOutgoingElements,
    options: { onError: AppPageBoundaryOnError; signal?: AbortSignal },
  ) => Promise<{ prelude: ReadableStream<Uint8Array> }>;
  /**
   * Filled with whether the render reported an error that keeps it from being
   * stored, read once its writes have settled.
   */
  renderFailedRef?: { value: (() => boolean) | null };
  routePattern: string;
  scriptNonce?: string;
  mountedSlotsHeader?: string | null;
  renderedPathAndSearch?: string | null;
  renderMode?: AppRscRenderMode;
  /**
   * Called when the page's render is dynamic: from its start, or, for a
   * document that might have been stored, once it has rendered whole.
   */
  onDynamicRender?: () => void;
  waitUntil?: (promise: Promise<void>) => void;
};

type RenderAppPageLifecycleOptions = RenderAppPageLifecycleOptionsBase &
  (
    | { element: AppPageRenderableElement; prepareElement?: never }
    | { element?: never; prepareElement: () => Promise<PreparedAppPageElement> }
  );

type ResolvedRenderAppPageLifecycleOptions = RenderAppPageLifecycleOptionsBase & {
  element: AppPageRenderableElement;
};

function buildResponseTiming(
  options: Pick<RenderAppPageLifecycleOptions, "handlerStart" | "isProduction"> & {
    compileEnd?: number;
    renderEnd?: number;
    responseKind: AppPageResponseTiming["responseKind"];
  },
): AppPageResponseTiming | undefined {
  if (options.isProduction) {
    return undefined;
  }

  return {
    compileEnd: options.compileEnd,
    handlerStart: options.handlerStart,
    renderEnd: options.renderEnd,
    responseKind: options.responseKind,
  };
}

function readRequestCacheLifeForPrerender(
  options: Pick<
    RenderAppPageLifecycleOptions,
    "getRequestCacheLife" | "isEdgeRuntime" | "peekRequestCacheLife" | "revalidateSeconds"
  >,
): AppPageRequestCacheLife | null {
  if (options.isEdgeRuntime && options.revalidateSeconds === null) {
    const requestCacheLife = options.peekRequestCacheLife?.() ?? options.getRequestCacheLife();
    return requestCacheLife?.revalidate !== undefined ? { revalidate: 0 } : null;
  }
  // Prefer the non-destructive reader so prerender.ts can consume metadata
  // after the handler returns. The consume fallback supports older entry glue
  // and is only safe because this path reads at most once per prerender.
  return options.peekRequestCacheLife?.() ?? options.getRequestCacheLife();
}

function resolveConfiguredDynamicStaleTimeSeconds(): number {
  const seconds = Number(process.env.__NEXT_CLIENT_ROUTER_DYNAMIC_STALETIME);
  return Number.isInteger(seconds) && seconds >= 0 ? seconds : 0;
}

function readRequestCacheLifeForCachePolicy(
  options: Pick<
    RenderAppPageLifecycleOptions,
    "getRequestCacheLife" | "isEdgeRuntime" | "revalidateSeconds"
  >,
): AppPageRequestCacheLife | null {
  const requestCacheLife = options.getRequestCacheLife();
  if (options.isEdgeRuntime && options.revalidateSeconds === null) {
    return null;
  }
  return requestCacheLife;
}

/**
 * A render that is known dynamic is never cacheable: a route Next.js can't make
 * static, draft mode, `force-dynamic`, `revalidate = 0`, or a dynamic API read
 * before the response left the render. Responses that leave the render before
 * its response policy, such as error boundaries and special errors, get the
 * same header as the normal render. One not yet known dynamic is never stored
 * either, and its body can still reach a dynamic API after its headers leave,
 * so it is sent like a dynamic render (see resolveUnstoredEarlyResponseCacheControl
 * for the responses that aren't).
 */
export function applyIneligibleRouteCachePolicy(
  response: Response,
  options: Pick<
    RenderAppPageLifecycleOptions,
    | "dynamicStaleTimeSeconds"
    | "isDraftMode"
    | "isDynamicError"
    | "isForceDynamic"
    | "isForceStatic"
    | "isPrerender"
    | "isProduction"
    | "isProgressiveActionRender"
    | "isRscRequest"
    | "isStaticEligible"
    | "middlewareContext"
    | "peekDynamicUsage"
    | "revalidateSeconds"
    | "scriptNonce"
  >,
  requestCacheLife: AppPageRequestCacheLife | null = null,
): Response {
  const isRscRedirect = options.isRscRequest && response.headers.has(VINEXT_RSC_REDIRECT_HEADER);
  const cacheControl =
    resolveEarlyResponseCacheControl(options) ??
    (isRscRedirect ? null : resolveUnstoredEarlyResponseCacheControl(response, options));
  if (!cacheControl) {
    // A layout's redirect answers once the layouts above it rendered, so a
    // static RSC redirect carries their cacheLife stale bound like a
    // prerender. As in Next.js, a known-dynamic redirect carries only
    // `staleTimes.dynamic`.
    const staleTimeSeconds = isRscRedirect
      ? resolveClientStaleTimeSeconds(requestCacheLife)
      : undefined;
    if (staleTimeSeconds === undefined) return response;
    const stamped = cloneForStamping(response);
    applyClientStaleTimeHeader(stamped.headers, staleTimeSeconds);
    return stamped;
  }
  // A streamed RSC redirect from a known-dynamic render carries the
  // `staleTimes.dynamic` bound, so a prefetched redirect is not replayed past it.
  const dynamicStaleTimeSeconds = isRscRedirect
    ? (options.dynamicStaleTimeSeconds ?? resolveConfiguredDynamicStaleTimeSeconds())
    : undefined;
  // Middleware's own cache policy wins, as in the normal response builders.
  // Only keep what this response already carries from it.
  const middlewarePolicy = [...(options.middlewareContext.headers ?? [])].filter(
    ([name, value]) => isCdnResponsePolicyHeader(name) && response.headers.get(name) === value,
  );
  const keepsMiddlewareCacheControl = middlewarePolicy.some(([name]) => name === "cache-control");
  if (keepsMiddlewareCacheControl && dynamicStaleTimeSeconds === undefined) return response;
  const stamped = cloneForStamping(response);
  if (!keepsMiddlewareCacheControl) {
    applyCdnResponseHeaders(stamped.headers, { cacheControl });
    for (const [name, value] of middlewarePolicy) stamped.headers.set(name, value);
  }
  if (dynamicStaleTimeSeconds !== undefined) {
    stamped.headers.set(VINEXT_DYNAMIC_STALE_TIME_HEADER, String(dynamicStaleTimeSeconds));
  }
  return stamped;
}

/** Some early responses have immutable headers, so stamp a copy. */
function cloneForStamping(response: Response): Response {
  const stamped = preserveFullyBufferedBodyMetadata(
    response,
    new Response(response.body, response as ResponseInit),
  );
  copyLinkHeaderProvenance(response.headers, stamped.headers);
  return stamped;
}

/** The known-dynamic branches of the RSC and HTML response policies, in their order. */
function resolveEarlyResponseCacheControl(
  options: Parameters<typeof applyIneligibleRouteCachePolicy>[1],
): string | null {
  const uncacheable = resolveUncacheableCacheControl(options.isProduction);
  if (!options.isStaticEligible || options.isDraftMode || options.isForceDynamic) {
    return uncacheable;
  }
  // The HTML policy checks nonce-bearing and progressive action renders next,
  // and keeps them no-store whatever else they do.
  if (!options.isRscRequest && (options.scriptNonce || options.isProgressiveActionRender)) {
    return NO_STORE_CACHE_CONTROL;
  }
  // As in the HTML response policy, only force-static and dynamic = "error"
  // without a revalidate period stay static after a dynamic API read.
  const ignoresDynamicUsage =
    (options.isForceStatic || options.isDynamicError) &&
    (options.revalidateSeconds === null || options.revalidateSeconds === Infinity);
  const isKnownDynamic =
    options.revalidateSeconds === 0 ||
    (!ignoresDynamicUsage && (options.peekDynamicUsage?.() ?? peekDynamicUsage()));
  return isKnownDynamic ? uncacheable : null;
}

/**
 * The normal render can still become a cache entry, so it sends its pending
 * policy until the stream proves it static. An early response never does, and
 * nothing checks it again, so one with a body takes the never-cache header
 * unless it already carries a policy, such as middleware's. A force-static or
 * dynamic = "error" render can't read the request, and dev and the build's
 * prerender, which reads `no-store` as a dynamic render, keep no policy.
 */
function resolveUnstoredEarlyResponseCacheControl(
  response: Response,
  options: Parameters<typeof applyIneligibleRouteCachePolicy>[1],
): string | null {
  return options.isProduction &&
    options.isPrerender !== true &&
    !options.isForceStatic &&
    !options.isDynamicError &&
    response.body !== null &&
    !response.headers.has("cache-control")
    ? NEVER_CACHE_CONTROL
    : null;
}

function resolveAppPageCacheWriteRevalidateSeconds(options: {
  isDynamicError: boolean;
  isForceStatic: boolean;
  isStaticEligible: boolean;
  revalidateSeconds: number | null;
}): number | null {
  if (!options.isStaticEligible) {
    return null;
  }

  if (options.revalidateSeconds === null && (options.isForceStatic || options.isDynamicError)) {
    return Infinity;
  }

  return options.revalidateSeconds;
}

function readRootBoundaryId(element: Readonly<Record<string, unknown>>): string | null {
  const rootLayoutTreePath = element[AppElementsWire.keys.rootLayout];
  return typeof rootLayoutTreePath === "string" ? rootLayoutTreePath : null;
}

function createAppPageArtifactCompatibility(
  element: ReactNode | Readonly<Record<string, ReactNode>>,
  routePattern: string,
): ArtifactCompatibilityEnvelope | undefined {
  if (!isAppElementsRecord(element)) {
    return undefined;
  }

  const rootBoundaryId = readRootBoundaryId(element);
  return createArtifactCompatibilityEnvelope({
    graphVersion: createArtifactCompatibilityGraphVersion({
      routePattern,
      rootBoundaryId,
    }),
    deploymentVersion: process.env.__VINEXT_BUILD_ID ?? null,
    rootBoundaryId,
  });
}

/**
 * Wraps an RSC response body to report invalid dynamic usage errors after the
 * stream is fully consumed. In dev mode, errors from cookies()/headers() inside
 * "use cache" may be caught by user try/catch and silently swallowed — this
 * wrapper waits for the stream to drain and surfaces any recorded error to the
 * terminal (and, via HMR, the browser dev overlay).
 *
 * Dedups against React's Flight error chunk: if the recorded error already
 * carries a `digest`, React's serverComponentsErrorHandler has already stamped
 * it and emitted it into the RSC stream. Skipping `console.error` prevents
 * double-logging. Caught cases (no digest) still surface here.
 *
 * Ported from Next.js:
 *   https://github.com/vercel/next.js/commit/f5e54c06726b571a042fce67417e40a29f6b8689
 *   https://github.com/vercel/next.js/pull/93706
 */
function wrapRscResponseForDevErrorReporting(
  response: Response,
  consumeInvalidDynamicUsageError: () => unknown,
): Response {
  const originalBody = response.body;
  if (!originalBody) return response;

  let consumed = false;
  const onConsumed = () => {
    if (consumed) return;
    consumed = true;
    const error = consumeInvalidDynamicUsageError();
    if (!error) return;
    // Dedup: React already emitted this error as a Flight error chunk.
    if (!hasDigest(error)) {
      console.error("[vinext] Invalid dynamic usage:", error);
    }
  };

  const cleanup = new TransformStream<Uint8Array, Uint8Array>({
    flush() {
      onConsumed();
    },
  });

  const piped = originalBody.pipeThrough(cleanup);
  const reader = piped.getReader();
  const wrappedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      return reader.read().then(
        ({ done, value }) => {
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        },
        (streamError) => {
          onConsumed();
          controller.error(streamError);
        },
      );
    },
    cancel(reason) {
      onConsumed();
      return reader.cancel(reason);
    },
  });

  return new Response(wrappedStream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Write a runtime prefetch into a navigation's `p` stream, as Next.js's
 * spawnRuntimePrefetchWithFilledCaches (app-render.tsx:1139-1191, v16.4.6):
 * a first byte marking the payload partial (`~`) or complete (`#`), as the
 * client's stripIsPartialByte reads it, then its Flight bytes, without
 * vinext's completion framing. A render that fails, or can't run, closes the
 * stream empty, which the client takes as nothing to cache.
 */
async function writeEmbeddedRuntimePrefetch(
  writable: WritableStream<Uint8Array>,
  renderRuntimePrefetch: () => Promise<Response | null>,
): Promise<void> {
  const writer = writable.getWriter();
  try {
    const response = await renderRuntimePrefetch();
    let payload = response?.status === 200 ? await response.arrayBuffer() : null;
    if (payload && response?.headers.get(VINEXT_RSC_COMPLETION_METADATA_HEADER) === "1") {
      payload = extractRscCompletionMetadata(payload).buffer;
    }
    if (payload && payload.byteLength > 0) {
      const isComplete = response?.headers.get(VINEXT_STATIC_SHELL_HEADER) === "complete";
      const marked = new Uint8Array(payload.byteLength + 1);
      marked[0] = isComplete ? 0x23 : 0x7e;
      marked.set(new Uint8Array(payload), 1);
      await writer.write(marked);
    }
  } catch (error) {
    console.error("[vinext] Embedded runtime prefetch render error:", error);
  } finally {
    await writer.close().catch(() => {});
  }
}

/**
 * A runtime prefetch payload's stale time and vary params, as promises Flight
 * sends once `finish` runs, in the task after the render's last stage
 * (Next.js's `staleTimeIterable.close()` and `finishAccumulatingVaryParams`,
 * app-render.tsx:1997-2003, v16.4.6). The vary params are those the render
 * read, sorted, `?` for search params, as the runtime prefetch's
 * `X-Vinext-Vary-Params` header lists them. The stale time is the render's
 * cacheLife stale time, else `staleTimes.static`, as its stale time header.
 * They settle when the shell aborts too, so Flight never waits on them.
 */
export function createRuntimePayloadMetadata(
  state: Pick<PprFallbackShellState, "abortController" | "varyParams">,
  peekRequestCacheLife: () => Parameters<typeof resolveClientStaleTimeSeconds>[0],
): {
  finish: () => void;
  staleTime: Promise<number>;
  varyParams: Promise<string[]>;
} {
  let resolveStaleTime!: (value: number) => void;
  let resolveVaryParams!: (value: string[]) => void;
  const staleTime = new Promise<number>((resolve) => {
    resolveStaleTime = resolve;
  });
  const varyParams = new Promise<string[]>((resolve) => {
    resolveVaryParams = resolve;
  });
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    resolveVaryParams([...(state.varyParams ?? [])].sort());
    resolveStaleTime(
      Math.floor(
        resolveClientStaleTimeSeconds(peekRequestCacheLife()) ??
          resolveStaticStaleTimeSeconds() ??
          0,
      ),
    );
  };
  state.abortController.signal.addEventListener("abort", finish, { once: true });
  return { finish, staleTime, varyParams };
}

/**
 * A dynamic navigation rendered in stages, as Next.js renders it under
 * `cachedNavigations` (generateStagedDynamicFlightRenderResultNode,
 * app-render.tsx:953-1131, v16.4.6). The render runs in a request work unit
 * holding the stage controller, so request data resolves in its stage
 * (cookies() and headers() at ShellRuntime, searchParams and fallback params
 * at PrefetchRuntime, other params at PrefetchStatic, connection() at
 * Dynamic: createAsyncApiPromises, app-render.tsx:6493-6533), and sync IO in a static stage ends it early
 * (shims/internal/sync-io.ts). What the render wrote before it left the
 * Static stage is what the client may cache, so the payload carries its byte
 * count, counted on the Flight bytes before any response framing.
 */
export function createStagedNavigationRender(
  fallbackParamNames: readonly string[],
  partialPrefetching: boolean,
  renderEmbeddedRuntimePrefetch: (() => Promise<Response | null>) | null,
): {
  render: (renderFlight: () => ReadableStream<Uint8Array>) => Promise<ReadableStream<Uint8Array>>;
  runtimePrefetchStream: ReadableStream<Uint8Array> | null;
  shellByteLength: Promise<number | null>;
  staticStageByteLength: Promise<number>;
} {
  const controller = new StagedRenderingController({
    abortSignal: null,
    abandonController: null,
    // Next.js's getSyncIOMode (app-render.tsx:5472-5479): outside Partial
    // Prefetching, sync IO ends a static stage and is allowed after it; with
    // it, only the Dynamic stage allows it.
    syncIO: partialPrefetching ? SyncIOMode.AllowedInDynamic : SyncIOMode.AllowedInRuntimeOrDynamic,
    finalStage: null,
  });
  // Next.js's `p`: Flight sends the stream lazily, so the response stays open
  // until the runtime prefetch is written into it.
  const runtimePrefetch = renderEmbeddedRuntimePrefetch
    ? new TransformStream<Uint8Array, Uint8Array>()
    : null;
  // The render's cache fills. Next.js's request render reads its caches from
  // the resume data cache within a stage's task; vinext's can take tasks, so a
  // stage waits for them, as the runtime prefetch does (runStagesSettlingOutput),
  // and a fill counts in the stage that started it. The embedded runtime
  // prefetch also starts once they settled, as Next.js's cacheSignal
  // (app-render.tsx:1028-1055).
  const cacheTasks = createStagedPrerenderCacheTasks();
  let resolveStaticStage!: (byteLength: number) => void;
  let resolveShell!: (byteLength: number | null) => void;
  const staticStageByteLength = new Promise<number>((resolve) => {
    resolveStaticStage = resolve;
  });
  const shellByteLength = new Promise<number | null>((resolve) => {
    resolveShell = resolve;
  });
  return {
    runtimePrefetchStream: runtimePrefetch?.readable ?? null,
    shellByteLength,
    staticStageByteLength,
    render(renderFlight) {
      const store: RequestStore = {
        type: "request",
        stagedRendering: controller,
        stagedFallbackParams: fallbackParamNames.length > 0 ? new Set(fallbackParamNames) : null,
        cacheTasks,
      };
      // Sync IO in a static stage ends it (shims/internal/sync-io.ts); Next.js
      // extends the platform when its Node.js server starts.
      installSyncIOTracking();
      let resolveResponseStream!: (stream: ReadableStream<Uint8Array>) => void;
      const responseStream = new Promise<ReadableStream<Uint8Array>>((resolve) => {
        resolveResponseStream = resolve;
      });
      // Flight's bytes as they come out, so a stage ends once Flight went
      // quiet: vinext's Flight (its edge build) pings and flushes on
      // setTimeout(0), after the stage's task, where Next.js's Node Flight
      // flushes on setImmediate drained inside it (app-render.tsx:1997-2000).
      let bytesWritten = 0;
      const neverAborted = new AbortController().signal;
      const stages = workUnitAsyncStorage.run(store, () =>
        runStagesSettlingOutput(
          [
            {
              run: () => {
                controller.advanceStage(RenderStage.ShellStatic);
                const counted = renderFlight().pipeThrough(
                  new TransformStream<Uint8Array, Uint8Array>({
                    transform(chunk, streamController) {
                      bytesWritten += chunk.byteLength;
                      streamController.enqueue(chunk);
                    },
                  }),
                );
                const [forResponse, countedStream] = counted.tee();
                resolveResponseStream(forResponse);
                void countShellAndStaticStageBytes(countedStream, controller).then(
                  (byteLengths) => {
                    resolveStaticStage(byteLengths[RenderStage.Static]);
                    resolveShell(byteLengths[RenderStage.ShellStatic]);
                  },
                  () => {
                    // Nothing is known to be static, so nothing is cached.
                    resolveStaticStage(0);
                    resolveShell(null);
                  },
                );
              },
            },
            { run: () => controller.advanceStage(RenderStage.PrefetchStatic) },
            { run: () => controller.advanceStage(RenderStage.NavigationStatic) },
            { run: () => controller.advanceStage(RenderStage.Static) },
            // A task that advances nothing, as Next.js's flush before Dynamic
            // (app-render.tsx:1115-1123), so what the static stage scheduled
            // runs before the dynamic stage starts.
            { run: () => {} },
            { run: () => controller.advanceStage(RenderStage.Dynamic) },
          ],
          {
            cacheTasks: {
              hasPending: () => cacheTasks.pending > 0,
              waitForSettled: () => waitForStagedPrerenderCacheTasks(cacheTasks),
            },
            signal: neverAborted,
            waitSignal: neverAborted,
            bytesWritten: () => bytesWritten,
          },
        ),
      );
      if (runtimePrefetch && renderEmbeddedRuntimePrefetch) {
        // As Next.js's startRuntimePrefetchRender (app-render.tsx:1045-1054,
        // 1127): once the stages ran, at cacheReady. Its own render runs in its
        // own work unit, not this staged one.
        void stages.then(
          () =>
            workUnitAsyncStorage.exit(async () => {
              await waitForStagedCacheReady(cacheTasks);
              await writeEmbeddedRuntimePrefetch(
                runtimePrefetch.writable,
                renderEmbeddedRuntimePrefetch,
              );
            }),
          // The render failed: the stream closes empty, nothing to cache.
          () => runtimePrefetch.writable.close().catch(() => {}),
        );
      }
      // The response streams from the first stage on: a stage waiting for a
      // slow fill holds only what is staged after it, not what is written.
      // A step that throws fails the render.
      return Promise.race([responseStream, stages.then(() => responseStream)]);
    },
  };
}

export async function renderAppPageLifecycle(
  options: RenderAppPageLifecycleOptions,
): Promise<Response> {
  if (options.isRscRequest) {
    const prepared = await prepareAppPageElement(options);
    return prepared instanceof Response
      ? applyIneligibleRouteCachePolicy(prepared, options)
      : renderAppPageLifecycleImpl(prepared);
  }

  const operation = options.traceOperation ?? (options.isPrerender ? "prerender" : "render");
  let resolveResponse!: (response: Response) => void;
  let rejectResponse!: (error: unknown) => void;
  let renderCompletion = Promise.resolve();
  const responsePromise = new Promise<Response>((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });
  const tracedRender = traceAppPageRender(options.routePattern, operation, async (renderSpan) => {
    try {
      const prepared = await prepareAppPageElement(options);
      if (prepared instanceof Response) {
        const traced = traceResponseStartWithCompletion(
          applyIneligibleRouteCachePolicy(prepared, options),
        );
        resolveResponse(traced.response);
        await traced.started;
        return;
      }
      const traced = traceResponseStartWithCompletion(
        await renderAppPageLifecycleImpl(
          {
            ...prepared,
            onRenderComplete(completion) {
              renderCompletion = completion;
              void completion.catch(() => {});
              options.onRenderComplete?.(completion);
            },
          },
          renderSpan,
        ),
      );
      resolveResponse(traced.response);
      await Promise.all([renderCompletion, traced.started]);
    } catch (error) {
      rejectResponse(error);
      throw error;
    }
  });
  void tracedRender.catch(() => {});
  return responsePromise;
}

async function prepareAppPageElement(
  options: RenderAppPageLifecycleOptions,
): Promise<Response | ResolvedRenderAppPageLifecycleOptions> {
  if (!options.prepareElement) return options;
  const prepared = await options.prepareElement();
  return prepared.response ?? { ...options, element: prepared.element };
}

async function renderAppPageLifecycleImpl(
  options: ResolvedRenderAppPageLifecycleOptions,
  renderSpan?: FrameworkSpan,
): Promise<Response> {
  // Request dynamic state is consumptive, but both cache finalization and the
  // streamed client completion marker need the final answer. Keep the first
  // positive observation for this render so whichever branch drains first
  // cannot hide it from the other. A negative answer is never kept: the
  // client's branch can end before the render does, as when the client
  // disconnects, and the capture's render may still turn dynamic after that.
  let dynamicUsageObserved = false;
  const isCacheCandidateHtmlRender =
    options.isCacheCandidate === true && options.isPrerender !== true && !options.isRscRequest;
  // HTML renders that decide whether the page is static also read the
  // request's dynamic latch: a candidate's store decision, the Worker's probe
  // and admission, and the build prerender. The latch sees usage in child
  // scopes that never reach this render's flag, such as SSR, where a client
  // page reads its searchParams. A candidate's SSR useSearchParams()
  // gate also opens with the real query once the render latches dynamic.
  // PPR fallback shells discard their warmup render's usage and keep their
  // client page query untracked, so they don't read it.
  const readsRenderDynamicLatch =
    isCacheCandidateHtmlRender ||
    (!options.isRscRequest &&
      options.pprFallbackShellSignal === undefined &&
      (options.isPrerender === true || isRouteCacheabilityEvaluation()));
  // Some readers, such as the streamed completion marker, run in the response
  // stream's pull context rather than this render's request scope.
  const readDynamicUsage = bindRequestContext(
    (): boolean =>
      options.consumeDynamicUsage() || (readsRenderDynamicLatch && isRenderDynamicLatched()),
  );
  // Deferred finalization can also consume the render's observations from
  // outside its request scope, such as a disconnecting client's cancel.
  const consumeRenderObservationState =
    options.consumeRenderObservationState &&
    bindRequestContext(options.consumeRenderObservationState);
  const peekRenderDynamicUsage = (): boolean =>
    (options.peekDynamicUsage?.() ?? peekDynamicUsage()) ||
    (readsRenderDynamicLatch && isRenderDynamicLatched());
  const consumeRenderDynamicUsage = (): boolean => {
    if (!dynamicUsageObserved) dynamicUsageObserved = readDynamicUsage();
    return dynamicUsageObserved;
  };
  const artifactCompatibility = createAppPageArtifactCompatibility(
    options.element,
    options.routePattern,
  );
  const rootBoundaryId = artifactCompatibility?.rootBoundaryId ?? null;
  const renderEpoch = artifactCompatibility?.renderEpoch ?? null;
  const rscOutputScope = createAppPageRscOutputScope({
    element: options.element,
    mountedSlotsHeader: options.mountedSlotsHeader,
    renderEpoch,
    rootBoundaryId,
    routePattern: options.routePattern,
  });
  const htmlOutputScope = createAppPageHtmlOutputScope({
    element: options.element,
    renderEpoch,
    rootBoundaryId,
    routePattern: options.routePattern,
  });
  // A payload that leaves out the layouts its client holds is that client's
  // alone, so it's never stored or sent with shared cache headers.
  const isPartialPayload =
    options.isRscRequest &&
    isAppElementsRecord(options.element) &&
    Object.hasOwn(options.element, AppElementsWire.keys.skippedLayoutIds);
  const shouldBypassRscCache = options.bypassInterceptionContextCache === true || isPartialPayload;
  const dynamicStaleTimeSeconds =
    options.dynamicStaleTimeSeconds ?? resolveConfiguredDynamicStaleTimeSeconds();
  const encodedOutgoingElement = AppElementsWire.encodeOutgoingPayload({
    element: options.element,
    ...(dynamicStaleTimeSeconds !== undefined &&
    options.isPrerender !== true &&
    !options.isForceStatic
      ? { dynamicStaleTimeSeconds }
      : {}),
    ...(artifactCompatibility ? { artifactCompatibility } : {}),
  });
  // The payload as a record of elements, which the staged renders extend.
  const encodedOutgoingRecord = isAppElementsRecord(encodedOutgoingElement)
    ? encodedOutgoingElement
    : null;
  const stagedNavigation =
    options.stagesNavigation === true && encodedOutgoingRecord
      ? createStagedNavigationRender(
          options.stagedFallbackParamNames ?? [],
          options.partialPrefetching === true,
          options.renderEmbeddedRuntimePrefetch ?? null,
        )
      : null;
  // A dev document whose shell is validated renders in stages too, keeping
  // each stage's Flight output for the validation to replay.
  const devStagedRender =
    options.devShellValidation &&
    !stagedNavigation &&
    !options.pprFallbackShellSignal &&
    !options.isRscRequest
      ? createDevStagedDocumentRender(options.devShellValidation.partialPrefetching)
      : null;
  // A runtime prefetch renders in stages, as Next.js's
  // finalRuntimeServerPrerender (app-render.tsx:1913-2043, v16.4.6), for its
  // `w` and `a`. The shell's abort waits for the final stage.
  const runtimeShellState = options.pprFallbackShellSignal ? getPprFallbackShellState() : null;
  // Its stale time and vary params travel in the payload too, as Next.js's
  // `s` and vary params, so a navigation that embeds it (Next.js's `p`) needs
  // no headers to cache it. They resolve once the stages are done.
  const runtimePayloadMetadata =
    runtimeShellState?.isRuntimePrefetch === true
      ? createRuntimePayloadMetadata(runtimeShellState, () => options.peekRequestCacheLife?.())
      : null;
  const runtimePrerender =
    runtimeShellState?.isRuntimePrefetch === true && encodedOutgoingRecord
      ? createRuntimePrerenderStages(
          getRuntimePrerenderMode(runtimeShellState.prefetchStage),
          options.pprFallbackShellReactSignal ?? options.pprFallbackShellSignal ?? null,
          {
            hasPending: () => runtimeShellState.pendingCacheTasks > 0,
            waitForSettled: () => waitForPprFallbackShellCacheTasks(runtimeShellState),
          },
          runtimePayloadMetadata?.finish ?? null,
          // Next.js's `onUnexpectedAbort` marks the result partial
          // (app-render.tsx:1888-1903): the shell aborts its holes now.
          () => markPprFallbackShellUnexpectedAbort(runtimeShellState),
        )
      : null;
  if (runtimeShellState && runtimePrerender) {
    runtimeShellState.stagedRenderingDone = runtimePrerender.done;
  }
  // Next.js's `l` and `a` (app-render.tsx:751-755), and a runtime prefetch's
  // `w` and `a` (app-render.tsx:1966-1987): Flight sends them once the render
  // has left the stages they measure.
  const outgoingElement: ReactNode | AppOutgoingElements =
    stagedNavigation && encodedOutgoingRecord
      ? {
          ...encodedOutgoingRecord,
          [APP_STATIC_STAGE_BYTE_LENGTH_KEY]: stagedNavigation.staticStageByteLength,
          [APP_SHELL_BYTE_LENGTH_KEY]: stagedNavigation.shellByteLength,
          ...(stagedNavigation.runtimePrefetchStream
            ? { [APP_RUNTIME_PREFETCH_KEY]: stagedNavigation.runtimePrefetchStream }
            : {}),
        }
      : runtimePrerender && encodedOutgoingRecord
        ? {
            ...encodedOutgoingRecord,
            [APP_SHELL_USED_SESSION_DATA_KEY]: runtimePrerender.shellUsedSessionData,
            ...(runtimePrerender.shellByteLength
              ? { [APP_SHELL_BYTE_LENGTH_KEY]: runtimePrerender.shellByteLength }
              : {}),
            ...(runtimePayloadMetadata
              ? {
                  [APP_STALE_TIME_KEY]: runtimePayloadMetadata.staleTime,
                  [APP_VARY_PARAMS_KEY]: runtimePayloadMetadata.varyParams,
                }
              : {}),
          }
        : encodedOutgoingElement;

  const compileEnd = options.isProduction ? undefined : performance.now();
  const errorContextOverrides: AppRenderErrorContextOverrides = {
    ...(options.isProgressiveActionRender
      ? { renderSource: "react-server-components-payload", routeType: "action" }
      : {}),
    ...(options.isPrerender ? { revalidateReason: "stale" } : {}),
  };
  const baseOnError = options.createRscOnErrorHandler(
    options.cleanPathname,
    options.routePattern,
    errorContextOverrides,
  );
  // Like Next.js, a production render of a page the build generated
  // statically fails once it turns dynamic, as an on-demand render of a path
  // the build didn't prerender can (app-page-static-to-dynamic.ts). Next.js
  // reports the error and answers 500 with the route's error boundary.
  const failsWhenTurnedDynamic = failsAppPageWhenTurnedDynamic({
    isDraftMode: options.isDraftMode,
    isPrerender: options.isPrerender,
    isProgressiveActionRender: options.isProgressiveActionRender,
    isProduction: options.isProduction,
    isRoutePPREnabled: options.isRoutePPREnabled,
    staticGeneration: options.staticGeneration,
  });
  const renderTurnedDynamicDocument = (): Promise<Response | null> => {
    const error = createAppPageStaticToDynamicError(options.cleanPathname);
    baseOnError(error, undefined, undefined);
    return options.renderErrorBoundaryResponse(error, "rsc");
  };
  // A client navigation's response waits for the layouts above the first
  // loading boundary, as their redirect() answers it through a header.
  const layoutGate =
    options.isRscRequest &&
    options.isPrerender !== true &&
    options.pprFallbackShellSignal === undefined
      ? getAppPageLayoutGate(options.element)
      : null;
  // As in `next build`, a prerender of a route Next.js prerenders fails the
  // build when its render reports an error, unless the render turned dynamic.
  // Next.js renders an ISR page at runtime the same way, so such a render is
  // never stored. A fallback shell's own abort ends its render on purpose.
  // Ported from Next.js 16.4.6: packages/next/src/server/app-render/app-render.tsx
  // (renderToHTMLOrFlightImpl's digestErrorsMap and ssrErrors checks)
  const prerenderRenderErrors = createPrerenderRenderErrorTracker(
    () =>
      (options.isPrerender === true || options.isProduction) &&
      options.isStaticEligible &&
      options.pprFallbackShellSignal?.aborted !== true,
  );
  // A candidate's useSearchParams() outside Suspense fails its render too.
  let bailedOutToClientRendering = false;
  if (options.renderFailedRef) {
    // Without PPR, Next.js fails a revalidation whose render turned dynamic
    // anyway (app-page.ts's static-to-dynamic error), so one that reported an
    // error fails whether or not it did. With PPR, Next.js postpones the
    // dynamic holes vinext renders, so an error in one is excused, as the
    // runtime ISR write is.
    options.renderFailedRef.value = () =>
      bailedOutToClientRendering ||
      (options.isRoutePPREnabled === true
        ? prerenderRenderErrors.failsBuild(consumeRenderDynamicUsage)
        : prerenderRenderErrors.reported());
  }
  // The first sync IO of this render's staged prerender (app-page-staged-prerender.ts).
  let syncIOError: Error | null = null;
  const recordSyncIO = (error: Error): void => {
    syncIOError ??= error;
  };
  const finalizePrerenderRenderError = (
    response: Response,
    // Peeks, so the read leaves the render's later dynamic-usage checks as they were.
    isDynamic: () => boolean = () => dynamicUsageObserved || peekRenderDynamicUsage(),
  ): Response => {
    if (options.isPrerender !== true) return response;
    // Like Next.js, an invalid dynamic usage the render recorded (a timed-out
    // "use cache" fill, a request API inside a cache) fails the prerender
    // even when user code caught its error, dynamic render or not, and is
    // logged for the build output. Ported from Next.js 16.4.6:
    // packages/next/src/server/app-render/app-render.tsx
    // (`workStore.invalidDynamicUsageError`, logDisallowedDynamicError).
    const invalidDynamicUsageError = options.consumeInvalidDynamicUsageError?.();
    if (invalidDynamicUsageError) {
      console.error(invalidDynamicUsageError);
      return markPrerenderRenderError(response);
    }
    // Like Next.js's throwIfSyncIOUsed, sync IO in the final prerender fails
    // the build, logged with the error naming the call.
    if (syncIOError) {
      console.error(syncIOError);
      return markPrerenderRenderError(response);
    }
    return prerenderRenderErrors.finalize(response, isDynamic);
  };
  // What a slot's not-found, forbidden or unauthorized file threw while this
  // render built it ahead of time. Next.js never renders these files for a
  // slot, so such a throw counts as a render error only once the document
  // reads it, as Next.js's HTML render counts the errors it reads
  // (app-render.tsx's ssrErrors).
  const unreadSlotFallbackErrors: { error: unknown; digest: string | null }[] = [];
  const rscErrorTracker = createAppPageRscErrorTracker((error, requestInfo, errorContext) => {
    if (renderSpan) recordAppPageRenderError(renderSpan, error);
    const unreadSlotFallbackError = consumeUnreadSlotFallbackError(error);
    if (!unreadSlotFallbackError) prerenderRenderErrors.note(error);
    const result = baseOnError(error, requestInfo, errorContext);
    if (unreadSlotFallbackError) {
      unreadSlotFallbackErrors.push({
        error,
        digest: typeof result === "string" ? result : getNextErrorDigest(error),
      });
    }
    return result;
  });
  // The document reads a Flight error as a new error with its digest.
  const withReadSlotFallbackErrors =
    (onSsrError: (error: unknown) => unknown) =>
    (error: unknown): unknown => {
      if (unreadSlotFallbackErrors.length > 0) {
        const digest = getNextErrorDigest(error);
        const read = unreadSlotFallbackErrors.find(
          (entry) => entry.error === error || (digest !== null && entry.digest === digest),
        );
        if (read) prerenderRenderErrors.note(read.error);
      }
      return onSsrError(error);
    };
  // Defensive wrap for standalone callers. In the normal dispatch path this is
  // a no-op since dispatchAppPage already activated dedupe. Note that
  // renderToReadableStream returns synchronously — the actual fetch calls
  // happen later during async stream consumption — so the dedupe map a
  // standalone call would establish here is only effective if the caller has
  // an outer runWithRequestContext / runWithFetchDedupe scope keeping the ALS
  // store alive across that consumption.
  // The abort sync IO causes is the render's own; its error is reported once,
  // as the build failure.
  const onStagedRenderError: AppPageBoundaryOnError = (error, requestInfo, errorContext) =>
    isPrerenderInterruptedError(error)
      ? undefined
      : rscErrorTracker.onRenderError(error, requestInfo, errorContext);
  let rscStream = await runWithFetchDedupe(async () => {
    if (options.pprFallbackShellSignal && options.prerenderToReadableStream) {
      const prerenderToReadableStream = options.prerenderToReadableStream;
      const reactSignal = options.pprFallbackShellReactSignal ?? options.pprFallbackShellSignal;
      if (runtimePrerender) {
        // The runtime prefetch's stages run on their own tasks; the shell
        // aborts its holes once the last one ran (ppr-fallback-shell.ts).
        // Its signal is the shell's, plus sync IO's and a failed stage's,
        // whose abort is the render's own and reported once.
        const stream = runtimePrerender.render((signal) =>
          options.renderToReadableStream(outgoingElement, {
            onError: onStagedRenderError,
            signal,
          }),
        );
        if (options.abortPprFallbackShell) {
          setTimeout(options.abortPprFallbackShell, 0);
        }
        return stream;
      }
      // Like Next.js's final prerender, the shell's render is staged: it is
      // cut off at the task boundary after its stages, and sync IO aborts it.
      const syncIOController = new AbortController();
      let isPreludeReady = false;
      const stagedResult = options.cutOffPprFallbackShell
        ? runStagedPrerender({
            render: (syncIOSignal) => {
              const pending = prerenderToReadableStream(outgoingElement, {
                onError: onStagedRenderError,
                signal: anyAbortSignal(reactSignal, syncIOSignal),
              });
              void pending.then(
                () => {
                  isPreludeReady = true;
                },
                () => {
                  isPreludeReady = true;
                },
              );
              return pending;
            },
            isComplete: () => isPreludeReady,
            onTaskBoundary: () => options.cutOffPprFallbackShell?.(() => isPreludeReady),
            afterFirstTask: options.abortPprFallbackShell,
            controller: syncIOController,
            onSyncIO: recordSyncIO,
            // The shell counts its cache reads and waits for them itself.
            waitsForCacheTasks: false,
          })
        : null;
      if (stagedResult) return (await stagedResult).prelude;
      const pendingResult = prerenderToReadableStream(outgoingElement, {
        onError: rscErrorTracker.onRenderError,
        signal: reactSignal,
      });
      if (options.abortPprFallbackShell) {
        setTimeout(options.abortPprFallbackShell, 0);
      }
      return (await pendingResult).prelude;
    }

    if (stagedNavigation) {
      return stagedNavigation.render(() =>
        options.renderToReadableStream(outgoingElement, {
          onError: rscErrorTracker.onRenderError,
        }),
      );
    }

    if (devStagedRender) {
      return devStagedRender.render(() =>
        options.renderToReadableStream(outgoingElement, {
          onError: rscErrorTracker.onRenderError,
        }),
      );
    }

    // Like Next.js's final prerender, the build's Cache Components render is
    // staged: what it still waits on at the task boundary after its stages
    // (a `setTimeout`, uncached I/O) is a hole, so the page gets a shell
    // that leaves it out. Sync IO before the render turned dynamic fails the
    // build.
    if (
      options.isPrerender === true &&
      options.isRoutePPREnabled === true &&
      !options.isRscRequest &&
      process.env.VINEXT_PRERENDER === "1"
    ) {
      let tracked: ReturnType<typeof trackStreamCompletion> | null = null;
      const stagedStream = runStagedPrerender({
        render: (syncIOSignal) => {
          tracked = trackStreamCompletion(
            options.renderToReadableStream(outgoingElement, {
              onError: onStagedRenderError,
              signal: syncIOSignal,
            }),
          );
          return tracked.stream;
        },
        isComplete: () => tracked?.isComplete() === true,
        // vinext renders the holes in this render, so the page turns dynamic
        // instead, and its shell is rendered next.
        onTaskBoundary: markDynamicUsage,
        controller: new AbortController(),
        onSyncIO: recordSyncIO,
        isSyncIOTracked: () => !peekRenderDynamicUsage(),
        waitsForCacheTasks: true,
      });
      if (stagedStream) return stagedStream;
    }

    return options.renderToReadableStream(outgoingElement, {
      onError: rscErrorTracker.onRenderError,
    });
  });

  let pprFallbackShellRsc: Uint8Array | null = null;
  if (options.pprFallbackShellSignal) {
    pprFallbackShellRsc = new Uint8Array(await readAppPageBinaryStream(rscStream));
  }

  if (layoutGate) {
    // A branch read only while waiting tells the gate when the render ends,
    // completed or failed, before every held layout renders.
    const [heldStream, watchedStream] = rscStream.tee();
    rscStream = heldStream;
    const watchedReader = watchedStream.getReader();
    const renderEnded = (async () => {
      while (!(await watchedReader.read()).done);
    })();
    const layoutFailure = await layoutGate.wait(
      (layoutId) =>
        isAppElementsRecord(outgoingElement) && Object.hasOwn(outgoingElement, layoutId),
      renderEnded,
    );
    void watchedReader.cancel().catch(() => {});
    const layoutSpecialError = layoutFailure
      ? resolveAppPageSpecialError(layoutFailure.error)
      : null;
    if (layoutFailure && layoutSpecialError) {
      // This response replaces the render, which classifies it.
      void rscStream.cancel().catch(() => {});
      const response = await options.renderPageSpecialError(
        layoutSpecialError.kind === "http-access-fallback"
          ? { ...layoutSpecialError, layoutIndex: layoutFailure.layoutIndex }
          : layoutSpecialError,
      );
      return applyIneligibleRouteCachePolicy(
        response,
        options,
        options.peekRequestCacheLife?.() ?? options.getRequestCacheLife(),
      );
    }
  }

  let revalidateSeconds = options.revalidateSeconds;
  let expireSeconds = options.expireSeconds;
  const shouldWaitForAllReady =
    (options.isPrerender === true && options.isSpeculativePrerender !== true) ||
    options.renderWholeDocument === true;
  const shouldReadRequestCacheLifeForPrerender = options.isPrerender === true;
  // A cache candidate's cacheLife can still lower its lifetime after headers,
  // including under the default `revalidate = false`.
  const mayResolveCacheLifeAfterHeaders =
    options.isProgressiveActionRender !== true &&
    (revalidateSeconds === null || revalidateSeconds > 0) &&
    !options.isDraftMode &&
    !options.isForceDynamic &&
    !shouldBypassRscCache;
  // Only cache candidates capture the RSC payload. A dynamic route's payload is
  // never stored, even when a cacheLife resolves during its render. Neither is
  // a dynamic RSC request's: Next.js gives it no response cache key
  // (`ssgCacheKey` stays null while `isDynamicRSCRequest`), so ResponseCache.get
  // just runs the render, with no entry, stale or missing, written from it. A
  // stale entry is regenerated in the background instead (app-page-cache.ts).
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/templates/app-page-runtime.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/response-cache/index.ts
  const shouldCaptureRscForCacheMetadata =
    (options.isProduction || options.isPrerender === true) &&
    mayResolveCacheLifeAfterHeaders &&
    options.isStaticEligible &&
    options.isDynamicRscRequest !== true;
  // A runtime render that resolves its cacheLife before its headers (see
  // `resolvesCacheLifeBeforeHeaders`; a prerender reads it below). Peeked,
  // not consumed: the cache write reads the same cacheLife for the entry it
  // stores, so its lifetime and the header agree. Callers await it only when
  // set: an await yields to the render, and a render that reaches a dynamic
  // API meanwhile is known dynamic before its headers, which changes them.
  const peekRequestCacheLifeBeforeHeaders =
    options.resolvesCacheLifeBeforeHeaders === true &&
    options.isPrerender !== true &&
    options.isProduction &&
    shouldCaptureRscForCacheMetadata
      ? options.peekRequestCacheLife
      : undefined;
  const resolveRequestCacheLifeBeforeHeaders = async (
    capturedRscData: Promise<ArrayBuffer> | null,
  ): Promise<void> => {
    if (!peekRequestCacheLifeBeforeHeaders || !capturedRscData) return;
    // The Flight render resolves every "use cache" scope, so its cacheLife is
    // complete once its payload is. A render that turns dynamic stops the
    // wait: it is never stored, and its policy is the uncacheable one.
    await settleCapturedRscRenderForCacheMetadata(capturedRscData, peekRenderDynamicUsage);
    if (peekRenderDynamicUsage()) return;
    ({ expireSeconds, revalidateSeconds } = applyAppPageRequestCacheLife({
      expireSeconds,
      requestCacheLife: peekRequestCacheLifeBeforeHeaders(),
      revalidateSeconds,
    }));
  };
  const createBufferedRscStream = (close: boolean): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (pprFallbackShellRsc) {
          controller.enqueue(pprFallbackShellRsc);
        }
        if (close) {
          controller.close();
        }
      },
    });
  const rscCapture = pprFallbackShellRsc
    ? {
        // A static shell's RSC response ends with its prelude. Its unfinished
        // parts stay pending for the client, as in a Next.js prefetch.
        ssrStream: createBufferedRscStream(options.isRscRequest),
        ...(shouldCaptureRscForCacheMetadata ? { sideStream: createBufferedRscStream(true) } : {}),
      }
    : teeAppPageRscStreamForCapture(rscStream, shouldCaptureRscForCacheMetadata);
  // A document reads the Flight stream from here on, not once the SSR handler
  // has loaded. The Flight server writes rows only while its stream is read,
  // and writes a flush's import rows ahead of its model rows. The first
  // request after a start waits for the SSR bundle to import, and with no
  // reader meanwhile its render got every row in one flush, the page's client
  // reference rows ahead of the root row, so the document embedded them in
  // another order than a warm render's.
  const rscForResponse = options.isRscRequest
    ? rscCapture.ssrStream
    : readFlightAhead(rscCapture.ssrStream);

  // When the fused tee (#981) is active, the sideStream carries both the embed
  // transform AND the raw RSC byte accumulation. For RSC requests, we consume
  // the sideStream directly. For HTML requests, handleSsr creates an embed
  // transform from it and fills capturedRscDataRef. The ref object is threaded
  // through so .value is read lazily after handleSsr completes.
  const capturedRscDataRef: { value: Promise<ArrayBuffer> | null } = { value: null };
  if (rscCapture.sideStream && options.isRscRequest) {
    capturedRscDataRef.value = readAppPageBinaryStream(rscCapture.sideStream);
  }

  // The navigation cache metadata of a document's done script. It runs after
  // the RSC embed drains, so its peeks observe the completed render's minimum.
  // Peek, not consume — the cache-write closure owns the consuming read.
  const resolveInitialNavigationCacheMetadata = (
    dynamicUsed: boolean,
    requestCacheLife: AppPageRequestCacheLife | null | undefined,
  ): InitialNavigationCacheMetadata => {
    let kind: "dynamic" | "static";
    if (options.isForceStatic) {
      kind = "static";
    } else if (options.isForceDynamic || dynamicUsed) {
      kind = "dynamic";
    } else {
      const observation = options.peekRenderObservationState?.();
      kind =
        observation && (observation.dynamicFetches.length > 0 || observation.requestApis.length > 0)
          ? "dynamic"
          : "static";
    }
    const staleTimeSeconds = resolveClientStaleTimeSeconds(requestCacheLife);
    return {
      kind,
      // Unlike the RSC header, the done script never emits the pending
      // marker, so there is no 30s floor to fall back on: a render that
      // turned dynamic must carry the config bound even when the
      // speculative capture was still armed, or the cacheLife claim
      // becomes the only bound on reusing dynamic output.
      ...(kind === "dynamic" &&
      dynamicStaleTimeSeconds !== undefined &&
      options.isPrerender !== true
        ? { dynamicStaleTimeSeconds }
        : {}),
      ...(staleTimeSeconds === undefined ? {} : { staleTimeSeconds: Math.floor(staleTimeSeconds) }),
    };
  };

  if (options.isRscRequest) {
    // A stored RSC render takes the status of its document's shell, as in
    // Next.js, which renders HTML beside RSC for a cache entry.
    const capturedRscData = capturedRscDataRef.value;
    const resolvesRscRenderStatus =
      options.isProduction &&
      shouldCaptureRscForCacheMetadata &&
      capturedRscData !== null &&
      options.isPrerender !== true &&
      options.isRoutePPREnabled !== true;
    // Next.js keeps a page's document and RSC payload in one entry, so an RSC
    // miss for a page's own payload renders the page's document from it, as an
    // HTML request whose render may be stored renders it. A variant's payload
    // (a prefetch shell, an interception) isn't the one an HTML request
    // stores, and a document with a nonce is never stored.
    const isPageDocumentRender =
      options.isCacheCandidate === true &&
      !options.scriptNonce &&
      !options.mountedSlotsHeader &&
      !options.interceptionContext &&
      !options.interceptionId &&
      (options.renderMode === undefined || options.renderMode === APP_RSC_RENDER_MODE_NAVIGATION);
    // An edge adapter keeps no origin page entries, so only one that stores
    // the document beside the completed response gets it.
    const cdnCacheAdapter = getCdnCacheAdapter();
    const captureAdmittedDocument =
      resolvesRscRenderStatus && isPageDocumentRender && !cdnCacheAdapter.ownsBackgroundRevalidation
        ? cdnCacheAdapter.captureAppPageDocument?.()
        : undefined;
    const rendersDocument =
      isPageDocumentRender &&
      (cdnCacheAdapter.ownsBackgroundRevalidation || captureAdmittedDocument !== undefined);
    const resolveRscRenderStatus = resolvesRscRenderStatus
      ? createAppPageRscRenderStatusResolver({
          basePath: options.basePath,
          capturedRscData,
          ...(rendersDocument
            ? {
                document: {
                  clientTraceMetadata: options.clientTraceMetadata,
                  // Admission waits for the document, so it gives it up at its
                  // own deadline.
                  ...(captureAdmittedDocument
                    ? { deadlineAt: getRouteCacheabilityCaptureOptions()?.captureDeadlineAt }
                    : {}),
                  getFontData: () =>
                    createAppPageFontData({
                      getLinks: options.getFontLinks,
                      getPreloads: options.getFontPreloads,
                      getStyles: options.getFontStyles,
                    }),
                  getInitialNavigationCacheMetadata: () =>
                    resolveInitialNavigationCacheMetadata(
                      peekDynamicUsage(),
                      options.peekRequestCacheLife?.(),
                    ),
                  mirrorNextFlight: () => rscErrorTracker.getCapturedSpecialError() !== null,
                  onSsrError: withReadSlotFallbackErrors(
                    createAppPageSsrErrorHandler((error, requestInfo, errorContext) => {
                      // The document is stored beside the payload, so its errors count.
                      prerenderRenderErrors.note(error);
                      return options.createRscOnErrorHandler(
                        options.cleanPathname,
                        options.routePattern,
                        { ...errorContextOverrides, renderSource: "server-rendering" },
                      )(error, requestInfo, errorContext);
                    }, rscErrorTracker.isCapturedError),
                  ),
                  reactMaxHeadersLength: options.reactMaxHeadersLength,
                },
              }
            : {}),
          getCapturedSpecialError: rscErrorTracker.getCapturedSpecialError,
          getCapturedSpecialErrors: rscErrorTracker.getCapturedSpecialErrors,
          isForceStatic: options.isForceStatic,
          loadSsrHandler: options.loadSsrHandler,
          navigationContext: options.getNavigationContext(),
          rootParams: options.rootParams,
          routePattern: options.routePattern,
        })
      : undefined;
    let requestCacheLifeForPrerender: AppPageRequestCacheLife | null = null;
    if (shouldWaitForAllReady) {
      await settleCapturedRscRenderForCacheMetadata(capturedRscDataRef.value);
    }
    if (shouldReadRequestCacheLifeForPrerender) {
      requestCacheLifeForPrerender = readRequestCacheLifeForPrerender(options);
      ({ expireSeconds, revalidateSeconds } = applyAppPageRequestCacheLife({
        expireSeconds,
        requestCacheLife: requestCacheLifeForPrerender,
        revalidateSeconds,
      }));
    }
    if (peekRequestCacheLifeBeforeHeaders) {
      await resolveRequestCacheLifeBeforeHeaders(capturedRscDataRef.value);
    }

    const dynamicUsedDuringBuild = consumeRenderDynamicUsage();
    // An unverified interception context or a partial payload omits
    // cacheState, as the response is not a shared-cache MISS/HIT artifact. The
    // absence also keeps finalizeAppPageRscCacheResponse from overwriting
    // no-store. A partial payload only comes from a render that's never
    // stored, so it keeps that render's uncacheable header.
    const pageRscResponsePolicy = isPartialPayload
      ? { cacheControl: resolveUncacheableCacheControl(options.isProduction) }
      : shouldBypassRscCache
        ? { cacheControl: NO_STORE_CACHE_CONTROL }
        : resolveAppPageRscResponsePolicy({
            dynamicUsedDuringBuild,
            isDraftMode: options.isDraftMode,
            isDynamicError: options.isDynamicError,
            isForceDynamic: options.isForceDynamic,
            isForceStatic: options.isForceStatic,
            isPrerender: options.isPrerender === true,
            isProduction: options.isProduction,
            isStaticEligible: options.isStaticEligible,
            expireSeconds,
            revalidateSeconds,
          });
    // The page's own policy, as middleware may replace the response's header.
    if (pageRscResponsePolicy.cacheControl === NEVER_CACHE_CONTROL) options.onDynamicRender?.();
    // Next.js sends a dynamic RSC request's response with `revalidate: 0` and
    // no `x-nextjs-cache`, whatever the page's own policy: it's this request's
    // render, which no shared cache may keep since none is stored.
    // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/templates/app-page-runtime.ts
    const rscResponsePolicy =
      options.isDynamicRscRequest === true
        ? { cacheControl: resolveUncacheableCacheControl(options.isProduction) }
        : pageRscResponsePolicy;
    if (shouldBypassRscCache) {
      options.isrDebug?.(
        isPartialPayload
          ? "RSC cache write skipped (partial payload)"
          : "RSC cache write skipped (unverified interception context)",
        options.cleanPathname,
      );
    }
    const shouldEmitDynamicStaleTime =
      dynamicStaleTimeSeconds !== undefined &&
      options.isPrerender !== true &&
      !options.isForceStatic &&
      (dynamicUsedDuringBuild || options.isForceDynamic);
    // The response streams before the captured render resolves its cacheLife
    // (#961) — mark the claim pending so the client bounds reuse. This is also
    // the conservative dev transport: dev does not persist ISR artifacts, but
    // nested `use cache` scopes still resolve only while the stream is read.
    // Known-dynamic renders carry the config bound instead, keeping the two
    // wire states mutually exclusive.
    const staleTimePending =
      options.isPrerender !== true && mayResolveCacheLifeAfterHeaders && !dynamicUsedDuringBuild;
    const rscResponse = buildAppPageRscResponse(rscForResponse, {
      cacheTags: options.isPrerender === true ? options.getPageTags() : undefined,
      staleTimePending,
      // Only on renders already known to be dynamic. A render that becomes
      // dynamic while streaming keeps the pending marker; its completed body
      // metadata carries this config bound so cache publication can tighten
      // the conservative pending expiry after decoding.
      dynamicStaleTimeSeconds: shouldEmitDynamicStaleTime ? dynamicStaleTimeSeconds : undefined,
      isEdgeRuntime: options.isEdgeRuntime,
      middlewareContext: options.middlewareContext,
      mountedSlotsHeader: options.mountedSlotsHeader,
      params: options.navigationParams,
      policy: rscResponsePolicy,
      renderedPathAndSearch: options.renderedPathAndSearch,
      requestCacheLife: requestCacheLifeForPrerender,
      timing: buildResponseTiming({
        compileEnd,
        handlerStart: options.handlerStart,
        isProduction: options.isProduction,
        responseKind: "rsc",
      }),
    });

    // In dev mode, wrap the RSC response body to forward invalid dynamic usage
    // errors after the stream is consumed. This mirrors Next.js behavior where
    // workStore.invalidDynamicUsageError is checked after the accumulated chunks
    // promise resolves (app-render.tsx generateDynamicFlightRenderResultWithStagesInDev).
    // Ported from Next.js: https://github.com/vercel/next.js/commit/f5e54c06726b571a042fce67417e40a29f6b8689
    //
    // Note: This only covers RSC responses (client-side navigations). The HTML path
    // (initial page loads) intentionally defers this coverage — the error is still
    // thrown through the RSC pipeline and captured by rscErrorTracker.onRenderError
    // if uncaught by user code. Full parity with Next.js would require checking
    // invalidDynamicUsageError after SSR rendering, which is deferred as out of scope
    // for this PR focused on client-side navigations.
    const completionHeaders = new Headers(rscResponse.headers);
    completionHeaders.set(VINEXT_RSC_COMPLETION_METADATA_HEADER, "1");
    const completionResponse =
      dynamicStaleTimeSeconds !== undefined &&
      options.isPrerender !== true &&
      !options.isForceStatic &&
      rscResponse.body
        ? new Response(
            appendRscCompletionMetadata(rscResponse.body, () => {
              if (!consumeRenderDynamicUsage()) return undefined;
              const completedServerStaleTimeSeconds = resolveClientStaleTimeSeconds(
                options.peekRequestCacheLife?.(),
              );
              // A known-dynamic response already carries its BFCache bound in
              // the header. Add a footer only when it has a distinct completed
              // cacheLife claim for runtime-prefetch expiry.
              if (shouldEmitDynamicStaleTime && completedServerStaleTimeSeconds === undefined) {
                return undefined;
              }
              return {
                dynamicStaleTimeSeconds,
                serverStaleTimeSeconds:
                  completedServerStaleTimeSeconds === undefined
                    ? null
                    : Math.floor(completedServerStaleTimeSeconds),
              };
            }),
            {
              status: rscResponse.status,
              statusText: rscResponse.statusText,
              headers: completionHeaders,
            },
          )
        : rscResponse;

    const devRscResponse =
      !options.isProduction && completionResponse.body && options.consumeInvalidDynamicUsageError
        ? wrapRscResponseForDevErrorReporting(
            completionResponse,
            options.consumeInvalidDynamicUsageError,
          )
        : completionResponse;
    // A prerender's payload is read whole first, so its render has reported
    // every error by the time it is marked.
    const rscResponseToFinalize =
      options.isPrerender === true && devRscResponse.body
        ? finalizePrerenderRenderError(await bufferPrerenderResponse(devRscResponse))
        : devRscResponse;

    // Next.js stores an RSC MISS of a page it generates statically before it
    // sends it, as the payload it stored, a Buffer without an ETag, or an empty
    // 500 when the render reported an error. So such a payload waits for its
    // store decision. As for a document, the build's classification decides
    // which page that is, and the route policy only without a manifest. Under
    // PPR, an RSC request for a path the build didn't prerender whole (no
    // `prefetchDataRoute`) is `isDynamicRSCRequest`: Next.js gives it no cache
    // key and streams it, whatever its route's classification.
    // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/templates/app-page-runtime.ts
    let resolveRscStored: ((decision: AppPageStoreDecision) => void) | undefined;
    const rscDecided: { stored?: AppPageStoreDecision } = {};
    const rscStored =
      options.isProduction &&
      options.isDynamicRscRequest !== true &&
      (options.staticGeneration === undefined
        ? rscResponsePolicy.cacheState === "MISS"
        : options.staticGeneration === "static")
        ? new Promise<AppPageStoreDecision>((resolve) => {
            resolveRscStored = resolve;
          })
        : null;
    const streamedRsc = finalizeAppPageRscCacheResponse(rscResponseToFinalize, {
      collectSegmentData: options.collectSegmentData,
      onStoreDecision: rscStored
        ? (decision) => {
            rscDecided.stored = decision;
            resolveRscStored?.(decision);
          }
        : undefined,
      capturedRscDataPromise:
        options.isProduction && shouldCaptureRscForCacheMetadata ? capturedRscDataRef.value : null,
      bypassInterceptionContextCache: options.bypassInterceptionContextCache,
      captureAdmittedDocument,
      cleanPathname: options.cleanPathname,
      consumeDynamicUsage: consumeRenderDynamicUsage,
      consumeRenderObservationState,
      createHtmlRenderObservation(input) {
        return createAppPageRenderObservation({
          boundaryOutcome: { kind: "success" },
          cacheability: "public",
          cacheTags: input.cacheTags,
          cleanPathname: options.cleanPathname,
          completeness: "complete",
          output: htmlOutputScope,
          params: options.navigationParams,
          state: input.state,
        });
      },
      createRscRenderObservation(input) {
        return createAppPageRenderObservation({
          boundaryOutcome: { kind: "success" },
          cacheability: "public",
          cacheTags: input.cacheTags,
          cleanPathname: options.cleanPathname,
          completeness: "complete",
          output: rscOutputScope,
          params: options.navigationParams,
          state: input.state,
        });
      },
      dynamicUsedDuringBuild,
      failsWhenTurnedDynamic,
      getPageTags() {
        return options.getPageTags();
      },
      getRequestCacheLife() {
        return readRequestCacheLifeForCachePolicy(options);
      },
      isrDebug: options.isrDebug,
      isrHtmlKey: options.isrHtmlKey,
      isrRscKey: options.isrRscKey,
      isrSet: options.isrSet,
      interceptionContext: options.interceptionContext,
      interceptionId: options.interceptionId,
      mountedSlotsHeader: options.mountedSlotsHeader,
      omitPendingDynamicCacheState: options.omitPendingDynamicCacheState,
      renderReportedError: prerenderRenderErrors.reported,
      renderMode: options.renderMode,
      resolveRscRenderStatus,
      preserveClientResponseHeaders: rscResponsePolicy.cacheState !== "MISS",
      expireSeconds,
      isStaticEligible: options.isStaticEligible,
      revalidateSeconds: resolveAppPageCacheWriteRevalidateSeconds({
        isDynamicError: options.isDynamicError,
        isForceStatic: options.isForceStatic,
        isStaticEligible: options.isStaticEligible,
        revalidateSeconds,
      }),
      waitUntil(promise) {
        options.waitUntil?.(promise);
      },
    });
    // A response the adapter stores, or one never stored, keeps streaming.
    if (!rscStored || rscDecided.stored === null) return streamedRsc;
    return sendStoredAppPageDocument(streamedRsc, rscStored, undefined, { isRscRequest: true });
  }

  const fontData = createAppPageFontData({
    getLinks: options.getFontLinks,
    getPreloads: options.getFontPreloads,
    getStyles: options.getFontStyles,
  });
  const fontLinkHeader = buildAppPageFontLinkHeader(fontData.preloads);
  const clientTraceMetadataMarker =
    options.isProduction &&
    options.isPrerender !== true &&
    options.clientTraceMetadata &&
    options.clientTraceMetadata.length > 0
      ? crypto.randomUUID()
      : undefined;
  if (clientTraceMetadataMarker) {
    recordRouteCacheabilityClientTraceMetadataMarker(clientTraceMetadataMarker);
  }
  let requestCacheLifeForPrerender: AppPageRequestCacheLife | null = null;
  let dynamicUsedDuringHtmlRender = false;
  let renderEnd: number | undefined;
  // Both are assigned in renderSpecialErrorResponse(), so they're declared
  // wide rather than narrowed to null. The second is the special error whose
  // status a static render whose shell rejected takes.
  let shellSpecialError = null as AppPageSpecialError | null;
  let shellStatusSpecialError = null as AppPageSpecialError | null;
  // The HTTP errors the document's render reports, which set the status of a
  // static render, as Next.js's static generation does. A PPR fallback shell's
  // aborted render is not one.
  const staticGenerationStatus = createAppPageStaticGenerationStatusCapture(options.basePath);
  const resolveStaticGenerationStatus = () =>
    options.pprFallbackShellSignal === undefined ? staticGenerationStatus.get() : null;

  const resolveHtmlCacheWrite = (dynamicUsedDuringRender: boolean) => {
    const htmlResponsePolicy = resolveAppPageHtmlResponsePolicy({
      dynamicUsedDuringRender,
      isProgressiveActionRender: options.isProgressiveActionRender === true,
      hasScriptNonce: Boolean(options.scriptNonce),
      isDraftMode: options.isDraftMode,
      isDynamicError: options.isDynamicError,
      isForceDynamic: options.isForceDynamic,
      isForceStatic: options.isForceStatic,
      isPrerender: options.isPrerender === true,
      isProduction: options.isProduction,
      isStaticEligible: options.isStaticEligible,
      expireSeconds,
      revalidateSeconds,
    });
    const shouldSpeculativelyWriteCache =
      options.isProduction &&
      shouldCaptureRscForCacheMetadata &&
      !options.isEdgeRuntime &&
      revalidateSeconds === null &&
      !options.isDynamicError &&
      !options.isForceStatic &&
      !options.scriptNonce &&
      options.isProgressiveActionRender !== true &&
      !dynamicUsedDuringRender;
    return {
      htmlResponsePolicy,
      shouldWriteHtmlCache: htmlResponsePolicy.shouldWriteToCache || shouldSpeculativelyWriteCache,
    };
  };

  const finalizeHtmlCacheWrite = (
    response: Response,
    write: {
      capturedDynamicUsageBeforeContextCleanup: () => boolean;
      headers?: Record<string, string>;
      htmlResponsePolicy: ReturnType<typeof resolveAppPageHtmlResponsePolicy>;
      linkHeader: string | null;
      resolveStoredStatus?: () => AppPageStaticGenerationStatus | null;
      status?: number;
    },
  ): Response | Promise<Response> => {
    // Next.js stores a page it generates statically before it sends it (one
    // with an ISR cache key, build/templates/app-page-runtime.ts), and sends
    // the string it stored with its ETag, answering a request it matches with
    // a 304, or a 500 when the render reported an error. So a document of such
    // a page waits for its store decision, which needs the whole render: the
    // dynamic usage it checks is known only once the body completes.
    //
    // Next.js knows the page from its prerender manifest (`isSSG`, from
    // `routes` and `dynamicRoutes`): a route it lists waits, and any other
    // streams, an explicit `revalidate` included, since its page turned
    // dynamic at build, inside a Suspense boundary for one. With a manifest
    // loaded, vinext reads the same classification. Without one (dev, or a
    // server built without a prerender step) nothing tells which route the
    // build would have generated statically, while a Next.js production
    // server always has its manifest; there, the route policy stands in: a
    // document it stores waits, and a speculative write streams. A request
    // resuming a stored shell streams its holes, as Next.js resumes a
    // partially static route's `postponed` state.
    let resolveStored: ((decision: AppPageStoreDecision) => void) | undefined;
    const decided: { stored?: AppPageStoreDecision } = {};
    const stored = (
      options.staticGeneration === undefined
        ? write.htmlResponsePolicy.shouldWriteToCache
        : options.isProduction &&
          options.staticGeneration === "static" &&
          options.pprShellResume === undefined
    )
      ? new Promise<AppPageStoreDecision>((resolve) => {
          resolveStored = resolve;
        })
      : null;
    const streamed = finalizeAppPageHtmlCacheResponse(response, {
      bypassInterceptionContextCache: options.bypassInterceptionContextCache,
      collectSegmentData: options.collectSegmentData,
      capturedDynamicUsageBeforeContextCleanup: write.capturedDynamicUsageBeforeContextCleanup,
      capturedRscDataPromise: capturedRscDataRef.value,
      cleanPathname: options.cleanPathname,
      clientTraceMetadataMarker,
      consumeDynamicUsage: consumeRenderDynamicUsage,
      consumeRenderObservationState,
      createHtmlRenderObservation(input) {
        return createAppPageRenderObservation({
          boundaryOutcome: { kind: "success" },
          cacheability: "public",
          cacheTags: input.cacheTags,
          cleanPathname: options.cleanPathname,
          completeness: "complete",
          output: htmlOutputScope,
          params: options.navigationParams,
          state: input.state,
        });
      },
      createRscRenderObservation(input) {
        return createAppPageRenderObservation({
          boundaryOutcome: { kind: "success" },
          cacheability: "public",
          cacheTags: input.cacheTags,
          cleanPathname: options.cleanPathname,
          completeness: "complete",
          output: rscOutputScope,
          params: options.navigationParams,
          state: input.state,
        });
      },
      getPageTags() {
        return options.getPageTags();
      },
      getRequestCacheLife() {
        return readRequestCacheLifeForCachePolicy(options);
      },
      headers: write.headers,
      isrDebug: options.isrDebug,
      isrHtmlKey: options.isrHtmlKey,
      isrRscKey: options.isrRscKey,
      isrSet: options.isrSet,
      interceptionContext: options.interceptionContext,
      interceptionId: options.interceptionId,
      omitPendingDynamicCacheState: options.omitPendingDynamicCacheState,
      preserveClientResponseHeaders: !write.htmlResponsePolicy.shouldWriteToCache,
      expireSeconds,
      isStaticEligible: options.isStaticEligible,
      revalidateSeconds: resolveAppPageCacheWriteRevalidateSeconds({
        isDynamicError: options.isDynamicError,
        isForceStatic: options.isForceStatic,
        isStaticEligible: options.isStaticEligible,
        revalidateSeconds,
      }),
      linkHeader: write.linkHeader,
      renderReportedError: prerenderRenderErrors.reported,
      // A special error's document isn't the page's.
      onDynamicRender: write.status === undefined ? options.onDynamicRender : undefined,
      failsWhenTurnedDynamic: failsWhenTurnedDynamic && write.status === undefined,
      resolveStoredStatus: write.resolveStoredStatus,
      status: write.status,
      onStoreDecision: stored
        ? (decision) => {
            decided.stored = decision;
            resolveStored?.(decision);
          }
        : undefined,
      waitUntil(cachePromise) {
        options.waitUntil?.(cachePromise);
      },
    });
    // A response the adapter stores, or one never stored, keeps streaming.
    if (!stored || decided.stored === null) return streamed;
    return sendStoredAppPageDocument(streamed, stored, options.conditionalRequest, {
      renderTurnedDynamicDocument,
    });
  };

  // Whether a special error that escaped the shell may be stored, before its
  // response renders.
  const mayStoreShellSpecialError = (): boolean =>
    options.isProduction &&
    shouldCaptureRscForCacheMetadata &&
    options.isPrerender !== true &&
    capturedRscDataRef.value !== null &&
    resolveEarlyResponseCacheControl(options) === null;

  // Whether a prerender writes a special error that escaped the shell, as
  // Next.js's build does, for a route with or without segment config (a
  // speculative prerender), so a redirect is written as its 307. A
  // fallback-shell prerender doesn't.
  const mayPrerenderShellSpecialError = (): boolean =>
    options.isPrerender === true &&
    options.pprFallbackShellSignal === undefined &&
    shouldCaptureRscForCacheMetadata &&
    capturedRscDataRef.value !== null &&
    resolveEarlyResponseCacheControl(options) === null;
  type PrerenderCacheMetadata = {
    cacheTags: string[];
    requestCacheLife: AppPageRequestCacheLife | null;
  };
  const readPrerenderCacheMetadata = (): PrerenderCacheMetadata => ({
    cacheTags: options.getPageTags(),
    requestCacheLife: readRequestCacheLifeForPrerender(options),
  });
  // A redirect's metadata is read while the request context is alive, since
  // its response clears it. A boundary's is read once it has rendered.
  let prerenderedSpecialError: {
    dynamicUsed: boolean;
    redirectMetadata: PrerenderCacheMetadata | null;
  } | null = null;

  // The special-error response replaces the page's document. prerender.ts
  // writes it with its status and `location` when the header marks it, and
  // the page's RSC payload from an RSC request.
  const finalizePrerenderedShellSpecialErrorResponse = async (
    response: Response,
    specialError: AppPageSpecialError,
    prerendered: NonNullable<typeof prerenderedSpecialError>,
  ): Promise<Response> => {
    if (response.status !== specialError.statusCode) {
      return applyIneligibleRouteCachePolicy(response, options);
    }
    // The boundary renders as its document streams, so its tagged fetches,
    // cacheLife() and dynamic API use are known once the document is read.
    const body = await response.arrayBuffer();
    const { cacheTags, requestCacheLife } =
      prerendered.redirectMetadata ?? readPrerenderCacheMetadata();
    ({ expireSeconds, revalidateSeconds } = applyAppPageRequestCacheLife({
      expireSeconds,
      requestCacheLife,
      revalidateSeconds,
    }));
    const { htmlResponsePolicy } = resolveHtmlCacheWrite(
      prerendered.dynamicUsed || consumeRenderDynamicUsage(),
    );
    const headers = new Headers(response.headers);
    // Middleware's merged policy wins, as on a normal response.
    if (htmlResponsePolicy.cacheControl && !headers.has("cache-control")) {
      headers.set("Cache-Control", htmlResponsePolicy.cacheControl);
    }
    applyPrerenderCacheLifeHeader(headers, requestCacheLife);
    applyPrerenderCacheTagsHeader(headers, cacheTags);
    applyPrerenderLinkHeader(headers, getFrameworkLinkHeader(response.headers));
    // Recorded outside the response, which middleware can also produce, with
    // the redirect's own location. The prerender server marks the response.
    getRequestExecutionContext()?.recordPrerenderSpecialError?.({
      headers: resolveAppPageSpecialErrorStoredHeaders(specialError, options.basePath) ?? {},
      status: response.status,
    });
    const prerenderResponse = new Response(body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
    copyLinkHeaderProvenance(response.headers, prerenderResponse.headers);
    return prerenderResponse;
  };

  // A page that reads cookies() before its redirect() or notFound(), such as an
  // auth guard, is dynamic in Next.js: the dynamic API read interrupts static
  // generation before the special error is thrown. Marked as the page's own,
  // its no-store response is skipped by the build as dynamic, not failed.
  // Ported from Next.js: packages/next/src/server/app-render/dynamic-rendering.ts
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/dynamic-rendering.ts
  const markPrerenderedDynamicShellSpecialError = (
    response: Response,
    specialError: AppPageSpecialError,
  ): void => {
    if (
      options.isPrerender === true &&
      response.status === specialError.statusCode &&
      resolveEarlyResponseCacheControl(options) !== null &&
      response.headers.get("cache-control")?.includes("no-store")
    ) {
      getRequestExecutionContext()?.recordPrerenderSpecialError?.({
        headers: resolveAppPageSpecialErrorStoredHeaders(specialError, options.basePath) ?? {},
        status: response.status,
      });
    }
  };

  // The special-error response replaces the page's document, and is stored as
  // a normal render would be, with its status and redirect `location`. The
  // RSC entry is the page's own payload, captured from the same render.
  const finalizeShellSpecialErrorResponse = (
    response: Response,
    specialError: AppPageSpecialError,
  ): Response | Promise<Response> => {
    // A response the boundary replaced, such as a 500 from a failing
    // not-found boundary, is not the special error's document. As in Next.js,
    // generateMetadata()'s special error, which rejects the shell only for a
    // request that blocks on metadata, is stored like the page's.
    if (response.status !== specialError.statusCode) {
      return applyIneligibleRouteCachePolicy(response, options);
    }
    const dynamicUsedDuringRender = consumeRenderDynamicUsage();
    const { htmlResponsePolicy, shouldWriteHtmlCache } =
      resolveHtmlCacheWrite(dynamicUsedDuringRender);

    const headers = new Headers(response.headers);
    // Middleware's merged policy wins, as on a normal response.
    if (htmlResponsePolicy.cacheControl && !headers.has("cache-control")) {
      headers.set("Cache-Control", htmlResponsePolicy.cacheControl);
    }
    if (htmlResponsePolicy.cacheState) {
      setCacheStateHeaders(headers, htmlResponsePolicy.cacheState);
    }
    const policyResponse = new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
    copyLinkHeaderProvenance(response.headers, policyResponse.headers);
    if (!shouldWriteHtmlCache) return policyResponse;

    const finalized = finalizeHtmlCacheWrite(policyResponse, {
      capturedDynamicUsageBeforeContextCleanup: () => dynamicUsedDuringRender,
      // The response's headers carry this request's middleware headers, which
      // replay merges again, so only the page's own are stored.
      headers: resolveAppPageSpecialErrorStoredHeaders(specialError, options.basePath),
      htmlResponsePolicy,
      linkHeader: getFrameworkLinkHeader(response.headers),
      status: response.status,
    });
    const withProvenance = (clientResponse: Response): Response => {
      copyLinkHeaderProvenance(response.headers, clientResponse.headers);
      return clientResponse;
    };
    return finalized instanceof Response
      ? withProvenance(finalized)
      : finalized.then(withProvenance);
  };

  const htmlRender = await renderAppPageHtmlStreamWithRecovery({
    onShellRendered() {
      if (!options.isProduction) {
        renderEnd = performance.now();
      }
    },
    renderErrorBoundaryResponse(error) {
      if (
        (isCacheCandidateHtmlRender || options.isPrerender === true) &&
        isBailoutToCSRError(error)
      ) {
        // A gated useSearchParams() outside Suspense, or one a static render
        // reached. Next.js rethrows the bail-out instead of rendering an error
        // boundary, so the request fails with a 500, nothing is stored, and a
        // build prerender fails `next build`, speculative or not
        // (server/app-render/app-render.tsx:10371-10378 in 16.4.6). The stack
        // after the message points at the component that called the hook.
        const stack = error.stack?.slice(error.stack.indexOf("\n") + 1) ?? "";
        console.error(
          `${error.reason} should be wrapped in a suspense boundary at page "${options.routePattern}". Read more: https://nextjs.org/docs/messages/missing-suspense-with-csr-bailout\n${stack}`,
        );
        bailedOutToClientRendering = true;
        options.clearRequestContext();
        const headers = new Headers();
        mergeMiddlewareResponseHeaders(headers, options.middlewareContext.headers);
        headers.set("Cache-Control", NEVER_CACHE_CONTROL);
        applyEdgeRuntimeHeader(headers, options.isEdgeRuntime);
        const response = internalServerErrorResponse(undefined, { headers });
        applyCdnResponseHeaders(response.headers, { cacheControl: NEVER_CACHE_CONTROL });
        // The build's prerender skips a speculative route that answers 500
        // unless the response carries the render-error marker.
        if (options.isPrerender === true) markPrerenderRenderError(response);
        return Promise.resolve(response);
      }
      // A route layout that threw is caught by the error boundary of a segment
      // above it, as Next.js nests a segment's error boundary inside its
      // layout (create-component-tree.tsx), so the boundary renders without
      // that layout. The outermost layout that threw is the one shown.
      const layoutFailure = getAppPageLayoutGate(options.element)?.failure() ?? null;
      if (layoutFailure && !resolveAppPageSpecialError(layoutFailure.error)) {
        return options.renderErrorBoundaryResponse(
          layoutFailure.error,
          "rsc",
          layoutFailure.layoutIndex,
        );
      }
      const capturedRscError = rscErrorTracker.getCapturedError();
      return options.renderErrorBoundaryResponse(
        capturedRscError ?? error,
        capturedRscError === null ? "ssr" : "rsc",
      );
    },
    async renderHtmlStream() {
      const ssrHandler = await options.loadSsrHandler();
      const baseOnSsrError = options.createRscOnErrorHandler(
        options.cleanPathname,
        options.routePattern,
        {
          ...errorContextOverrides,
          renderSource: "server-rendering",
        },
      );
      const onSsrError: AppPageBoundaryOnError = (error, requestInfo, errorContext) => {
        if (renderSpan) recordAppPageRenderError(renderSpan, error);
        prerenderRenderErrors.note(error);
        staticGenerationStatus.capture(error);
        return baseOnSsrError(error, requestInfo, errorContext);
      };
      if (devStagedRender && options.devShellValidation) {
        // The validation's shells render this document again from its own
        // Flight bytes, with what this render rendered it with. Their errors
        // are the validation's to read, not the request's.
        const navigationContext = options.getNavigationContext();
        options.devShellValidation.onReplay({
          chunks: devStagedRender.chunks,
          renderHtml: (rscStream, isServerPartial) =>
            renderAppPageHtmlStream({
              fontData,
              navigationContext,
              basePath: options.basePath,
              rootParams: options.rootParams,
              preloadRoutePattern: options.routePattern,
              scriptNonce: options.scriptNonce,
              reactMaxHeadersLength: 0,
              rscStream,
              ssrHandler,
              pprFallbackShellSignal: new AbortController().signal,
              isPprFallbackShellPartial: () => isServerPartial,
              fallbackToErrorDocumentOnShellError: false,
              onSsrError: () => undefined,
            }),
        });
      }
      return renderAppPageHtmlStream({
        capturedRscDataRef,
        getInitialNavigationCacheMetadata: () =>
          resolveInitialNavigationCacheMetadata(
            dynamicUsedDuringHtmlRender || peekDynamicUsage(),
            // During prerendering the done-script callback can run immediately
            // after the RSC capture drains, before the outer lifecycle performs
            // its consuming cacheLife read. Use the live non-destructive peek in
            // that window, then reuse the captured value after the outer read;
            // peeking only after consumption would omit the client stale claim
            // even though the seeded cache entry retains it.
            // Runtime renders have not consumed the state yet and still use the
            // non-destructive peek so the cache-write closure remains its owner.
            options.isPrerender === true
              ? (requestCacheLifeForPrerender ?? options.peekRequestCacheLife?.())
              : options.peekRequestCacheLife?.(),
          ),
        fontData,
        navigationContext: options.getNavigationContext(),
        basePath: options.basePath,
        clientTraceMetadata: options.clientTraceMetadata,
        clientTraceMetadataMarker,
        reactMaxHeadersLength: options.reactMaxHeadersLength,
        rootParams: options.rootParams,
        pprFallbackShellSignal: options.pprFallbackShellSignal,
        isPprFallbackShellPartial: options.isPprFallbackShellPartial,
        pprShellResume: options.pprShellResume,
        preloadRoutePattern: options.routePattern,
        formState: options.formState ?? null,
        rscStream: rscForResponse,
        scriptNonce: options.scriptNonce,
        sideStream: rscCapture.sideStream,
        ssrHandler,
        fallbackToErrorDocumentOnShellError: !(
          options.isPrerender === true && options.isSpeculativePrerender === true
        ),
        isServerComponentError: rscErrorTracker.isCapturedError,
        isStaticGenerationError: rscErrorTracker.isStaticGenerationError,
        waitForAllReady: shouldWaitForAllReady,
        isStaticGeneration: options.isPrerender === true,
        isForceStatic: options.isForceStatic,
        isCacheCandidate: isCacheCandidateHtmlRender,
        onSsrError: withReadSlotFallbackErrors(
          createAppPageSsrErrorHandler(onSsrError, rscErrorTracker.isCapturedError),
        ),
        // A document that streams a special error a boundary caught carries
        // Next.js's `self.__next_f` Flight transport, as the boundary's own
        // document does.
        mirrorNextFlight: () => rscErrorTracker.getCapturedSpecialError() !== null,
        resolveCaughtNotFoundBoundaries: (error, countPageRejections) =>
          resolveAppPageCaughtAccessBoundaries(
            error,
            rscErrorTracker.getCapturedAccessFallbackErrors(),
            { catchesRouteSignals: options.catchesRouteSignals, countPageRejections },
          ),
      });
    },
    async renderSpecialErrorResponse(specialError, caughtDocument) {
      shellSpecialError = specialError;
      const mayPrerender = mayPrerenderShellSpecialError();
      if (mayStoreShellSpecialError() || mayPrerender) {
        // The page's Flight render goes on after its shell rejected, such as
        // a layout's Suspense boundary reading cookies(). Let it finish while
        // the request context is alive, before the special-error response
        // clears it, so that its dynamic API use, fetch tags and cacheLife all
        // decide the store. A render that turns dynamic isn't stored, and
        // stops the wait.
        await settleCapturedRscRenderForCacheMetadata(
          capturedRscDataRef.value,
          peekRenderDynamicUsage,
        );
        // As in Next.js's static generation, an HTTP error the document
        // reported before the shell's can set the status instead. A render
        // that turned dynamic isn't a static one.
        if (options.pprFallbackShellSignal === undefined && !peekRenderDynamicUsage()) {
          shellStatusSpecialError = staticGenerationStatus.resolveShellSpecialError(specialError);
        }
      }
      if (mayPrerender) {
        prerenderedSpecialError = {
          dynamicUsed: consumeRenderDynamicUsage(),
          redirectMetadata: specialError.kind === "redirect" ? readPrerenderCacheMetadata() : null,
        };
      }
      return options.renderPageSpecialError(specialError, {
        isCacheCandidate: isCacheCandidateHtmlRender,
        ...(caughtDocument
          ? {
              caughtDocument: buildAppPageHtmlDocumentResponse(caughtDocument.htmlStream, {
                clearRequestContext: options.clearRequestContext,
                fontLinkHeader,
                isEdgeRuntime: options.isEdgeRuntime,
                // buildAppPageSpecialErrorResponse() merges the middleware
                // headers into the fallback page it returns.
                middlewareHeaders: null,
                reactLinkHeader: caughtDocument.linkHeader,
                reactMaxHeadersLength: options.reactMaxHeadersLength,
                status: specialError.statusCode,
              }),
            }
          : {}),
      });
    },
    resolveSpecialError(error: unknown) {
      return resolveAppPageShellSpecialError(
        error,
        rscErrorTracker.getCapturedSpecialErrors(error),
      );
    },
  });
  options.onRenderComplete?.(htmlRender.renderComplete);
  // A render no client waits on, such as a warm-up or a regeneration, is
  // whole before it answers. As in Next.js, one that reported an error is a
  // 500 that nothing stores.
  const wholeRenderReportedError = (isDynamic: () => boolean): boolean =>
    options.renderWholeDocument === true &&
    options.isPrerender !== true &&
    prerenderRenderErrors.failsBuild(isDynamic);
  if (htmlRender.response) {
    let shellResponse = htmlRender.response;
    // So is one whose special error escaped the shell while another error was
    // reported. A render that may be stored has settled its Flight render, and
    // the boundary renders as its document streams, so its dynamic API use is
    // known once its document is read.
    if (
      shellSpecialError &&
      options.renderWholeDocument === true &&
      options.isPrerender !== true &&
      prerenderRenderErrors.reported()
    ) {
      shellResponse = await bufferPrerenderResponse(shellResponse);
      if (wholeRenderReportedError(consumeRenderDynamicUsage)) {
        const headers = new Headers(shellResponse.headers);
        headers.delete("location");
        headers.set("Cache-Control", NEVER_CACHE_CONTROL);
        applyCdnResponseHeaders(headers, { cacheControl: NEVER_CACHE_CONTROL });
        const response = new Response(shellResponse.body, { headers, status: 500 });
        copyLinkHeaderProvenance(shellResponse.headers, response.headers);
        return response;
      }
    }
    // The shell error's own document takes the winning error's status, and
    // is stored with it.
    if (
      shellSpecialError &&
      shellStatusSpecialError &&
      shellResponse.status === shellSpecialError.statusCode
    ) {
      shellResponse = applyAppPageShellSpecialErrorStatus(
        shellResponse,
        shellSpecialError,
        shellStatusSpecialError,
        options.basePath,
        options.middlewareContext.headers,
      );
      shellSpecialError = shellStatusSpecialError;
    }
    // A special error that escaped the shell sets the status of the render,
    // which Next.js stores like any other: 404/403/401, or 307/308 with its
    // `location`, beside the page's RSC payload carrying the digest.
    if (
      shellSpecialError &&
      options.isProduction &&
      options.isPrerender !== true &&
      resolveEarlyResponseCacheControl(options) === null
    ) {
      return finalizeShellSpecialErrorResponse(shellResponse, shellSpecialError);
    }
    if (shellSpecialError && prerenderedSpecialError) {
      return finalizePrerenderedShellSpecialErrorResponse(
        shellResponse,
        shellSpecialError,
        prerenderedSpecialError,
      ).then((response) => finalizePrerenderRenderError(response));
    }
    const response = applyIneligibleRouteCachePolicy(shellResponse, options);
    if (shellSpecialError) markPrerenderedDynamicShellSpecialError(response, shellSpecialError);
    return finalizePrerenderRenderError(response);
  }
  let htmlStream = htmlRender.htmlStream;
  if (!htmlStream) {
    throw new Error("[vinext] Expected an HTML stream when no fallback response was returned");
  }
  if (options.isPrerender === true && options.pprFallbackShellSignal) {
    // The shell's cache entries are all settled once its body ends.
    const resumeDataCache = _getResumeDataCacheCollector();
    const { appendAppPprFallbackShellState } = await import("./app-ppr-fallback-shell.js");
    const prelude = htmlRender.pprShellPrelude;
    const shellState = getPprFallbackShellState();
    htmlStream = appendAppPprFallbackShellState(htmlStream, () => ({
      // A document holding a cache run with placeholder params is rendered
      // again around its holes instead (see hasPlaceholderParamCache).
      prelude: prelude !== undefined && shellState?.hasPlaceholderParamCache !== true,
      postponed: prelude?.postponed ?? null,
      resumeDataCache: resumeDataCache ? stringifyResumeDataCache(resumeDataCache) : null,
      // The build and shell production record the generated params themselves.
      generated: null,
      ...(prelude?.suspenseAboveBody === true ? { suspenseAboveBody: true } : {}),
    }));
  }

  // Combine React's preload `Link` header (captured via onHeaders during SSR)
  // with the font preload `Link` header, capped to `reactMaxHeadersLength`. A
  // resumed shell sends the header its render sent.
  const linkHeader =
    options.pprShellResume?.linkHeader ??
    buildAppPageLinkHeader(htmlRender.linkHeader, fontLinkHeader, options.reactMaxHeadersLength);

  if (options.isPrerender === true) {
    await htmlRender.metadataReady;
  }

  // A special error that a Suspense boundary, such as a loading.tsx, caught
  // didn't reject the shell. The document streams with the digest, which the
  // client's boundary renders. A dev or dynamic render stays a 200, but a
  // static one takes the error's status, as in Next.js (see below).
  // Eagerly read values that must be captured before the stream is consumed.
  let dynamicUsedDuringRender = consumeRenderDynamicUsage();
  dynamicUsedDuringHtmlRender = dynamicUsedDuringRender;
  const stopSpeculativeMetadataWaitOnDynamicUsage =
    options.isSpeculativePrerender === true && shouldReadRequestCacheLifeForPrerender
      ? () => {
          if (dynamicUsedDuringRender || peekRenderDynamicUsage()) {
            dynamicUsedDuringRender = true;
            dynamicUsedDuringHtmlRender = true;
            return true;
          }
          return false;
        }
      : undefined;
  if (shouldWaitForAllReady || shouldReadRequestCacheLifeForPrerender) {
    await settleCapturedRscRenderForCacheMetadata(
      htmlRender.capturedRscData,
      stopSpeculativeMetadataWaitOnDynamicUsage,
    );
  }
  if (stopSpeculativeMetadataWaitOnDynamicUsage) {
    // A speculative prerender returns SSR's stream at the shell, but client
    // code rendered after it, such as a client page reading its searchParams
    // inside Suspense, can still make the page dynamic, and the headers must
    // say so. Wait for SSR to finish unless the render is already dynamic.
    // This adds no time to a static render, whose body only closes once SSR
    // finishes anyway. A render that turns dynamic stops the wait, and
    // prerender skips it without reading the rest of its body.
    await waitUnlessDynamic(htmlRender.renderComplete, stopSpeculativeMetadataWaitOnDynamicUsage);
  }
  if (shouldReadRequestCacheLifeForPrerender) {
    requestCacheLifeForPrerender = readRequestCacheLifeForPrerender(options);
    ({ expireSeconds, revalidateSeconds } = applyAppPageRequestCacheLife({
      expireSeconds,
      requestCacheLife: requestCacheLifeForPrerender,
      revalidateSeconds,
    }));
  }
  if (peekRequestCacheLifeBeforeHeaders) {
    await resolveRequestCacheLifeBeforeHeaders(htmlRender.capturedRscData);
  }
  dynamicUsedDuringRender = dynamicUsedDuringRender || consumeRenderDynamicUsage();
  dynamicUsedDuringHtmlRender = dynamicUsedDuringRender;

  // A static render that rendered its document whole before answering, a
  // prerender or an adapter's regeneration or warm-up, answers with the status
  // of the HTTP errors its Suspense boundaries caught, beside the layout and
  // fallback it rendered, as Next.js's static generation does. A request that
  // streams its document has sent its 200, but stores the status (see
  // `finalizeHtmlCacheWrite`).
  const completedStaticStatus =
    (shouldWaitForAllReady || stopSpeculativeMetadataWaitOnDynamicUsage !== undefined) &&
    !dynamicUsedDuringRender &&
    !htmlRender.shellErrorRecovered &&
    resolveEarlyResponseCacheControl(options) === null
      ? resolveStaticGenerationStatus()
      : null;
  // A resumed error shell is sent with the status it was stored with, as
  // Next.js sends a cached entry's (`cachedData.status` for a document in
  // build/templates/app-page-runtime.ts), not one its holes find again.
  const resumedShellStatus = options.pprShellResume?.status;
  const htmlMiddlewareContext: AppPageMiddlewareContext = completedStaticStatus
    ? { headers: options.middlewareContext.headers, status: completedStaticStatus.status }
    : resumedShellStatus !== undefined
      ? { headers: options.middlewareContext.headers, status: resumedShellStatus }
      : options.middlewareContext;
  // As on a redirect that rejects the shell, the error owns the status, but
  // middleware's own `Location` stays on the response. The entries store the
  // redirect's.
  const applyCompletedStaticStatusHeaders = (response: Response): Response => {
    for (const [name, value] of Object.entries(completedStaticStatus?.headers ?? {})) {
      if (options.middlewareContext.headers?.has(name)) continue;
      response.headers.set(name, value);
    }
    return response;
  };
  if (completedStaticStatus && options.isPrerender === true) {
    // prerender.ts writes the page with its status and `location`.
    getRequestExecutionContext()?.recordPrerenderSpecialError?.({
      headers: completedStaticStatus.headers ?? {},
      status: completedStaticStatus.status,
    });
  }

  const draftCookie = options.getDraftModeCookieHeader();
  let dynamicUsedBeforeContextCleanup = dynamicUsedDuringRender;

  // Defer clearRequestContext() until the HTML stream is fully consumed by the
  // HTTP layer. The RSC/SSR pipeline is lazy — Server Components execute while
  // the response body is being pulled, not when the stream handle is returned.
  // Clearing the context synchronously here would race those executions, causing
  // headers()/cookies() to see a null context on warm (module-cached) requests.
  // See: https://github.com/cloudflare/vinext/issues/660
  const safeHtmlStream = deferAppPageRequestContextCleanup(
    htmlStream,
    () => options.clearRequestContext(),
    () => {
      dynamicUsedBeforeContextCleanup =
        dynamicUsedBeforeContextCleanup || consumeRenderDynamicUsage();
      dynamicUsedDuringHtmlRender = dynamicUsedBeforeContextCleanup;
    },
  );

  const { htmlResponsePolicy, shouldWriteHtmlCache } =
    resolveHtmlCacheWrite(dynamicUsedDuringRender);
  const htmlResponseTiming = buildResponseTiming({
    compileEnd,
    handlerStart: options.handlerStart,
    isProduction: options.isProduction,
    renderEnd,
    responseKind: "html",
  });

  if (htmlRender.shellErrorRecovered || wholeRenderReportedError(() => dynamicUsedDuringRender)) {
    const response = buildAppPageHtmlResponse(safeHtmlStream, {
      cacheTags: options.isPrerender === true ? options.getPageTags() : undefined,
      draftCookie,
      linkHeader,
      isEdgeRuntime: options.isEdgeRuntime,
      middlewareContext: {
        headers: options.middlewareContext.headers,
        status: 500,
      },
      policy: { cacheControl: NEVER_CACHE_CONTROL },
      requestCacheLife: requestCacheLifeForPrerender,
      timing: htmlResponseTiming,
    });
    applyCdnResponseHeaders(response.headers, { cacheControl: NEVER_CACHE_CONTROL });
    return finalizePrerenderRenderError(response, () => dynamicUsedDuringRender);
  }

  if (failsWhenTurnedDynamic && dynamicUsedDuringRender) {
    // The render turned dynamic before its shell, so it never reaches the
    // store decision, which fails one that turns dynamic later.
    options.onDynamicRender?.();
    const document = await renderTurnedDynamicDocument();
    await safeHtmlStream.cancel().catch(() => {});
    return failedPrerenderResponse(
      document ??
        buildAppPageHtmlResponse(new ReadableStream<Uint8Array>(), {
          draftCookie,
          linkHeader,
          isEdgeRuntime: options.isEdgeRuntime,
          middlewareContext: htmlMiddlewareContext,
          policy: { cacheControl: NEVER_CACHE_CONTROL },
          timing: htmlResponseTiming,
        }),
      document ? await document.arrayBuffer() : null,
    );
  }
  if (htmlResponsePolicy.cacheControl === NEVER_CACHE_CONTROL) options.onDynamicRender?.();
  if (shouldWriteHtmlCache) {
    const isrResponse = applyCompletedStaticStatusHeaders(
      buildAppPageHtmlResponse(safeHtmlStream, {
        cacheTags: options.isPrerender === true ? options.getPageTags() : undefined,
        draftCookie,
        linkHeader,
        isEdgeRuntime: options.isEdgeRuntime,
        middlewareContext: htmlMiddlewareContext,
        policy: htmlResponsePolicy,
        requestCacheLife: requestCacheLifeForPrerender,
        timing: htmlResponseTiming,
      }),
    );

    if (options.isPrerender === true) {
      // The build stores only the renderer's Link; config and middleware
      // values are applied again when the stored page is served.
      applyPrerenderLinkHeader(isrResponse.headers, linkHeader);
      return finalizePrerenderRenderError(isrResponse, () => dynamicUsedDuringRender);
    }

    return finalizeHtmlCacheWrite(isrResponse, {
      capturedDynamicUsageBeforeContextCleanup: () => dynamicUsedBeforeContextCleanup,
      htmlResponsePolicy,
      linkHeader: linkHeader ?? null,
      resolveStoredStatus: resolveStaticGenerationStatus,
    });
  }

  const response = applyCompletedStaticStatusHeaders(
    buildAppPageHtmlResponse(safeHtmlStream, {
      cacheTags: options.isPrerender === true ? options.getPageTags() : undefined,
      draftCookie,
      linkHeader,
      isEdgeRuntime: options.isEdgeRuntime,
      middlewareContext: htmlMiddlewareContext,
      policy: htmlResponsePolicy,
      requestCacheLife: requestCacheLifeForPrerender,
      timing: htmlResponseTiming,
    }),
  );
  if (options.isPrerender === true) applyPrerenderLinkHeader(response.headers, linkHeader);
  // Marks the response in place.
  finalizePrerenderRenderError(response, () => dynamicUsedDuringRender);
  return finalizeAppPageCacheabilityEvaluationResponse(response, {
    capturedDynamicUsageBeforeContextCleanup() {
      return dynamicUsedBeforeContextCleanup;
    },
    consumeDynamicUsage: consumeRenderDynamicUsage,
    renderReportedError: prerenderRenderErrors.reported,
    consumeRenderObservationState,
    getPageTags() {
      return options.getPageTags();
    },
    getRequestCacheLife() {
      return readRequestCacheLifeForCachePolicy(options);
    },
    expireSeconds,
    isStaticEligible: options.isStaticEligible,
    resolveStoredStatus: resolveStaticGenerationStatus,
    revalidateSeconds: resolveAppPageCacheWriteRevalidateSeconds({
      isDynamicError: options.isDynamicError,
      isForceStatic: options.isForceStatic,
      isStaticEligible: options.isStaticEligible,
      revalidateSeconds,
    }),
  });
}

async function settleCapturedRscRenderForCacheMetadata(
  capturedRscDataPromise: Promise<ArrayBuffer> | null,
  shouldStopWaiting?: () => boolean,
): Promise<void> {
  if (!capturedRscDataPromise) {
    return;
  }

  if (!shouldStopWaiting) {
    try {
      await capturedRscDataPromise;
    } catch {
      // The response stream and cache-write path own render error propagation.
      // This pre-read only makes "use cache" metadata available before headers
      // and ISR seed metadata are finalized.
    }
    return;
  }

  await waitUnlessDynamic(capturedRscDataPromise, shouldStopWaiting);
}

/**
 * Wait for `promise` to settle, or until `shouldStopWaiting` reports that the
 * render turned dynamic. Rejections are ignored: the response stream and the
 * cache-write path own render error propagation.
 */
async function waitUnlessDynamic(
  promise: Promise<unknown>,
  shouldStopWaiting: () => boolean,
): Promise<void> {
  let settled = false;
  const settledPromise = promise
    .catch(() => {})
    .then(() => {
      settled = true;
    });

  try {
    while (!settled && !shouldStopWaiting()) {
      await Promise.race([settledPromise, new Promise<void>((resolve) => setTimeout(resolve, 0))]);
    }
  } finally {
    void settledPromise;
  }
}

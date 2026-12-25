import { getRequestExecutionContext } from "./request-context.js";

export const CACHEABILITY_REQUEST_STATE = Symbol.for("vinext.cacheabilityRequestState");

export type RouteCacheabilityOutcome = {
  cacheControl?: string;
  cacheable: boolean;
  classificationFailure?: boolean;
  dynamicUsage?: boolean;
  reason?: string;
  /** App pages: the render proved it left searchParams unread, so its response holds for every query. */
  searchParamsUnread?: true;
  /** A transient classification failure that may succeed on another bounded attempt. */
  retryable?: true;
  /**
   * App pages: the status and headers that replace the streamed 200 of a
   * render that ended in a special error, once the response is complete. An
   * RSC render's rejected its document's shell. A document's was caught by a
   * Suspense boundary, which sets a static render's status.
   */
  status?: number;
  headers?: Readonly<Record<string, string>>;
  /** App pages: the client-router stale time from the completed render's cacheLife. */
  staleTimeSeconds?: number;
  tags?: readonly string[];
};

export type RouteCacheabilityState = {
  admission?: {
    manifest?: unknown;
    policy: "deny" | "manifest" | "runtime";
    representation?: string;
    requestKey?: string;
    routePathname?: string;
  };
  /** Optional admission budget override used by focused runtime tests. */
  captureBudget?: { maxBytes: number; reservedBytes: number };
  captureDeadlineAt: number;
  complete?: (outcome: RouteCacheabilityOutcome) => void;
  completion?: Promise<RouteCacheabilityOutcome>;
  /** Canonical framework tags most recently handed to the active CDN adapter. */
  cdnCacheTags?: readonly string[];
  /** Private marker surrounding this render's injected client trace metadata. */
  clientTraceMetadataMarker?: string;
  completedResponseBody?: boolean;
  /**
   * The handler's own body ended while the route still streams it, waiting
   * on deferred cleanup such as its revalidations, so a probe deadline then
   * isn't an unfinished body.
   */
  responseBodyEnded?: boolean;
  /** Whether admission must translate a completed response through the active adapter. */
  applyCompletedResponsePolicy?: boolean;
  /** Core- or adapter-owned cache policy headers set by next.config, by lowercased name. */
  configCdnCachePolicy?: Map<string, string>;
  explicitConfigCachePolicy?: boolean;
  explicitResponseCachePolicy?: boolean;
  finalResponseVetoReason?: string;
  forcedDynamicReason?: string;
  /** A route-config decision that applies to every concrete identity for this pattern. */
  patternDynamicReason?: string;
  frameworkResponseCachePolicy?: Headers;
  mode: "admit" | "identity" | "probe";
  outcome?: RouteCacheabilityOutcome;
  preserveResponseCachePolicy?: boolean;
  /** Whether an API request carried credentials that must not enter shared caching. */
  credentialedRequest?: boolean;
  /** Cache-key behavior declared by the active CDN adapter. */
  responseVary?: "verbatim";
  /** Concrete pathname resolved by the trusted request stage before rendering. */
  resolvedRoutePathname?: string;
  probeBailout?: {
    /**
     * `late-request-api`: a request API read once the render had answered.
     * It makes the route dynamic only if the body then doesn't finish.
     */
    kind: "private-cache" | "request-api" | "late-request-api";
    outcome: RouteCacheabilityOutcome;
  };
  route?: {
    kind: "app-page" | "app-route" | "pages-api" | "pages-page";
    pattern: string;
  };
};

/** Retain canonical tags across completed-response admission and adapter header shaping. */
export function recordRouteCacheabilityCdnTags(tags: readonly string[] | undefined): void {
  if (tags === undefined) return;
  const state = readRouteCacheabilityState();
  if (state?.mode !== "admit") return;
  state.cdnCacheTags = [...tags];
}

/** Retain the exact trace metadata marker for completed shared-response admission. */
export function recordRouteCacheabilityClientTraceMetadataMarker(marker: string): void {
  const state = readRouteCacheabilityState();
  if (state?.mode !== "admit") return;
  state.clientTraceMetadataMarker = marker;
}

/** Preserve the existing policy when hybrid routing hands the request to Pages Router. */
export function preserveRouteCacheabilityResponsePolicy(): void {
  const state = readRouteCacheabilityState();
  if (!state || state.mode !== "admit") return;
  if (state.route?.kind === "pages-page") return;
  state.preserveResponseCachePolicy = true;
}

export function readRouteCacheabilityState(): RouteCacheabilityState | null {
  const context = getRequestExecutionContext();
  if (!context) return null;
  return (
    (Reflect.get(context, CACHEABILITY_REQUEST_STATE) as RouteCacheabilityState | undefined) ?? null
  );
}

export function beginRouteCacheability(
  kind: "app-page" | "app-route" | "pages-api" | "pages-page",
  pattern: string,
): boolean {
  const state = readRouteCacheabilityState();
  if (!state) return false;
  state.route = { kind, pattern };
  if (kind === "pages-page") {
    // App routing preserves an independently handled Pages response while the
    // request is in transit. Once Pages classification begins, this layer owns
    // admission and must fail unlisted or request-specific identities closed.
    state.preserveResponseCachePolicy = false;
  }
  return true;
}

/** Forget the route a dispatch began classifying when routing resumes after rejecting it. */
export function resetRouteCacheability(): void {
  const state = readRouteCacheabilityState();
  if (!state) return;
  state.route = undefined;
  state.patternDynamicReason = undefined;
}

/** Prevent shared caching when request processing before route dispatch was request-specific. */
export function markRouteCacheabilityDynamic(reason: string): void {
  const state = readRouteCacheabilityState();
  if (!state) return;
  state.forcedDynamicReason = reason;
}

/** Mark an effective route configuration that makes the whole pattern dynamic. */
export function markRouteCacheabilityPatternDynamic(reason: string): void {
  const state = readRouteCacheabilityState();
  if (!state) return;
  state.patternDynamicReason = reason;
}

/** Read a request-specific routing veto without making the route globally dynamic. */
export function getRouteCacheabilityDynamicReason(): string | null {
  return readRouteCacheabilityState()?.forcedDynamicReason ?? null;
}

/** Reuse the active request's bounded response-capture envelope when available. */
export function getRouteCacheabilityCaptureOptions(): Pick<
  RouteCacheabilityState,
  "captureBudget" | "captureDeadlineAt"
> | null {
  const state = readRouteCacheabilityState();
  return state
    ? { captureBudget: state.captureBudget, captureDeadlineAt: state.captureDeadlineAt }
    : null;
}

/** Keep a completed response private without treating it as static-to-dynamic. */
export function markRouteCacheabilityFinalResponseUncacheable(reason: string): void {
  const state = readRouteCacheabilityState();
  if (!state || state.mode !== "admit") return;
  state.finalResponseVetoReason ??= reason;
}

/** Record that next.config explicitly owns the final response cache policy. */
export function markRouteCacheabilityExplicitConfigPolicy(): void {
  const state = readRouteCacheabilityState();
  if (!state) return;
  state.explicitConfigCachePolicy = true;
}

/** Record a cache policy header, not just Vary, that a next.config rule set. */
export function markRouteCacheabilityConfigCdnCachePolicy(name: string, value: string): void {
  const state = readRouteCacheabilityState();
  if (!state) return;
  recordConfigCdnCachePolicyHeader(state, name, value);
}

/** Record a next.config cache policy header with the value a response carries. */
export function recordConfigCdnCachePolicyHeader(
  state: RouteCacheabilityState,
  name: string,
  value: string,
): void {
  state.explicitConfigCachePolicy = true;
  // Headers.set trims HTTP whitespace, so compare against what it applies.
  const applied = new Headers([[name, value]]).get(name) ?? value;
  (state.configCdnCachePolicy ??= new Map()).set(name.toLowerCase(), applied);
}

/** Record an explicit cache policy supplied by the Route Handler itself. */
export function markRouteCacheabilityExplicitResponsePolicy(): void {
  const state = readRouteCacheabilityState();
  if (!state) return;
  state.explicitResponseCachePolicy = true;
}

/** Record that the response body reached clean EOF and is now a replay stream. */
export function markRouteCacheabilityResponseBodyComplete(): void {
  const state = readRouteCacheabilityState();
  if (!state) return;
  state.completedResponseBody = true;
}

/**
 * Returns a recorder for the end of the handler's own body, which can come
 * after the request's async context is gone.
 */
export function routeCacheabilityResponseBodyEndRecorder(): () => void {
  const state = readRouteCacheabilityState();
  return () => {
    if (state?.mode === "probe") state.responseBodyEnded = true;
  };
}

/** Record framework-owned policy so admission can identify policy added later. */
export function captureRouteCacheabilityResponsePolicy(headers: Headers): void {
  const state = readRouteCacheabilityState();
  if (!state || state.mode !== "admit") return;
  // Framework response shaping has more than one trusted phase. In
  // particular, the App Page renderer can leave Cache-Control absent before
  // the outer response finalizer applies the adapter's provisional no-store
  // default. Keep the latest trusted snapshot; configurable response headers
  // run after the final capture and remain visible to the strict admission
  // comparison below.
  state.frameworkResponseCachePolicy = new Headers(headers);
}

/** True only for an authenticated probe that must render the matched App Page. */
export function isRouteCacheabilityProbe(): boolean {
  return readRouteCacheabilityState()?.mode === "probe";
}

/** True when the outer Worker must decide cache admission after clean EOF. */
export function isRouteCacheabilityEvaluation(): boolean {
  const mode = readRouteCacheabilityState()?.mode;
  return mode === "probe" || mode === "admit";
}

/** True for the authenticated routing pass that must not evaluate user components. */
export function isRouteCacheabilityIdentityProbe(): boolean {
  return readRouteCacheabilityState()?.mode === "identity";
}

/** True for every side-effect-free staged Worker observation request. */
export function isStagedCacheabilityProbeActive(): boolean {
  const mode = readRouteCacheabilityState()?.mode;
  return mode === "probe" || mode === "identity";
}

export function deferRouteCacheability(): ((outcome: RouteCacheabilityOutcome) => void) | null {
  const state = readRouteCacheabilityState();
  if (!state?.route || state.completion) return null;

  state.completion = new Promise<RouteCacheabilityOutcome>((resolve) => {
    state.complete = (outcome) => {
      const resolvedOutcome = state.forcedDynamicReason
        ? {
            cacheable: false,
            dynamicUsage: true,
            reason: state.forcedDynamicReason,
          }
        : outcome;
      state.outcome = resolvedOutcome;
      resolve(resolvedOutcome);
    };
  });
  return (outcome) => state.complete?.(outcome);
}

export function recordRouteCacheability(outcome: RouteCacheabilityOutcome): void {
  const state = readRouteCacheabilityState();
  if (!state?.route) return;
  const resolvedOutcome = state.forcedDynamicReason
    ? {
        cacheable: false,
        dynamicUsage: true,
        reason: state.forcedDynamicReason,
      }
    : outcome;
  state.outcome = resolvedOutcome;
  state.complete?.(resolvedOutcome);
}

/** A probe's reason for a response body still unfinished at its deadline. */
export const PROBE_BODY_DEADLINE_FAILURE =
  "response body did not complete before the probe deadline";

export function recordRouteCacheabilityProbeBailout(
  kind: "private-cache" | "request-api" | "late-request-api",
  outcome: RouteCacheabilityOutcome,
): void {
  const state = readRouteCacheabilityState();
  if (state?.mode !== "probe" || !state.route) return;
  if (kind === "late-request-api") {
    // The response still decides, so leave the outcome to it. The latest
    // read is the one an unfinished body waits on.
    if (!state.probeBailout || state.probeBailout.kind === kind) {
      state.probeBailout = { kind, outcome };
    }
    return;
  }
  state.probeBailout = { kind, outcome };
  state.outcome = outcome;
  state.complete?.(outcome);
}

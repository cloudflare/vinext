import { getOrCreateAls } from "vinext/shims/internal/als-registry";

/**
 * A Cache Components page prerender's first attempt. Its render errors are
 * held back until it is known whether the attempt is kept or rendered again.
 */
export type PrerenderAttemptErrors = {
  /** Whether the attempt's RSC or SSR render reported an error. */
  hasRenderError: boolean;
  /**
   * Set once the attempt is kept. What its render reports afterwards, such as
   * a slow sibling's error once a request API read ended the attempt, is
   * logged and reported at once, as a single render's would be.
   */
  kept?: boolean;
  /**
   * Set once the attempt is discarded while its render still runs, as one a
   * request API read holds does. What it reports afterwards is dropped like
   * the rest of its errors: passed here, for build debugging, and neither
   * logged, reported nor given a digest.
   */
  discarded?: (error: unknown) => void;
  deferredLogs: Array<{
    error: unknown;
    log: () => void;
    /** Forgets that the error was logged, so the next attempt logs it again. */
    release?: () => void;
    /** For an error only held back for debug builds: the render that reported it. */
    debugSource?: "rsc" | "ssr";
    /** Whether an RSC entry's SSR copy has already been matched to it. */
    matchedSsrCopy?: boolean;
  }>;
  /**
   * What the attempt does only once it is kept: its request error reports,
   * and the digests it attaches to thrown errors.
   */
  keptEffects: Array<() => void>;
};

const prerenderAttemptErrorsAls = getOrCreateAls<PrerenderAttemptErrors>(
  "vinext.prerenderAttemptErrors.als",
);

export function runWithPrerenderAttemptErrors<T>(state: PrerenderAttemptErrors, fn: () => T): T {
  return prerenderAttemptErrorsAls.run(state, fn);
}

/** Records that the current prerender attempt's RSC or SSR render reported an error. */
export function notePrerenderAttemptRenderError(): void {
  const state = prerenderAttemptErrorsAls.getStore();
  if (state) state.hasRenderError = true;
}

/**
 * Holds back an error the current prerender attempt never logs, so that a
 * discarded attempt can still print it when build debugging is on. An error
 * that reaches both the RSC and the SSR render is held back once: SSR gets its
 * own copy, decoded from the Flight digest, which takes the place of one RSC
 * entry with that digest. Distinct RSC errors are each held back.
 */
export function deferPrerenderAttemptDebugError(error: unknown, source: "rsc" | "ssr"): void {
  const state = prerenderAttemptErrorsAls.getStore();
  if (!state || state.kept) return;
  if (state.discarded) {
    state.discarded(error);
    return;
  }
  if (state.deferredLogs.some((entry) => entry.error === error)) return;
  if (source === "ssr") {
    const digest = getStringDigest(error);
    const original =
      digest === undefined
        ? undefined
        : state.deferredLogs.find(
            (entry) =>
              entry.debugSource === "rsc" &&
              !entry.matchedSsrCopy &&
              getStringDigest(entry.error) === digest,
          );
    if (original) {
      original.matchedSsrCopy = true;
      return;
    }
  }
  state.deferredLogs.push({ error, log() {}, debugSource: source });
}

function getStringDigest(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("digest" in error)) return undefined;
  return typeof error.digest === "string" ? error.digest : undefined;
}

/**
 * Logs a render error, or holds it back while a prerender attempt that may be
 * discarded is running.
 */
export function logOrDeferRenderError(error: unknown, log: () => void, release?: () => void): void {
  const state = prerenderAttemptErrorsAls.getStore();
  if (state?.discarded) {
    release?.();
    state.discarded(error);
    return;
  }
  if (state && !state.kept) {
    state.deferredLogs.push({ error, log, release });
    return;
  }
  log();
}

/**
 * Runs `effect` now, or once the current prerender attempt is known to be
 * kept. Next.js's prospective render reports no request errors and attaches
 * no digest to a thrown error.
 */
export function runWhenPrerenderAttemptKept(effect: () => void): void {
  const state = prerenderAttemptErrorsAls.getStore();
  if (state?.discarded) return;
  if (state && !state.kept) {
    state.keptEffects.push(effect);
    return;
  }
  effect();
}

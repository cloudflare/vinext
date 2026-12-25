import { getOrCreateAls } from "vinext/shims/internal/als-registry";

/**
 * A Cache Components page prerender's first attempt. Its render errors are
 * held back until it is known whether the attempt is kept or rendered again.
 */
export type PrerenderAttemptErrors = {
  /** Whether the attempt's RSC or SSR render reported an error. */
  hasRenderError: boolean;
  deferredLogs: Array<{
    error: unknown;
    log: () => void;
    /** Forgets that the error was logged, so the next attempt logs it again. */
    release?: () => void;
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
 * own copy, decoded from the Flight digest, so a digest matches it too.
 */
export function deferPrerenderAttemptDebugError(error: unknown): void {
  const state = prerenderAttemptErrorsAls.getStore();
  if (!state) return;
  const digest = getStringDigest(error);
  const seen = state.deferredLogs.some(
    (entry) =>
      entry.error === error || (digest !== undefined && getStringDigest(entry.error) === digest),
  );
  if (!seen) state.deferredLogs.push({ error, log() {} });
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
  if (state) {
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
  if (state) {
    state.keptEffects.push(effect);
    return;
  }
  effect();
}

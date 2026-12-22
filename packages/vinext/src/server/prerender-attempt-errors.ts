import { getOrCreateAls } from "vinext/shims/internal/als-registry";

/**
 * A Cache Components page prerender's first attempt. Its render errors are
 * held back until it is known whether the attempt is kept or rendered again.
 */
export type PrerenderAttemptErrors = {
  /** Whether the attempt's RSC render reported an error. */
  hasRenderError: boolean;
  deferredLogs: Array<{
    error: unknown;
    log: () => void;
    /** Forgets that the error was logged, so the next attempt logs it again. */
    release?: () => void;
  }>;
  /** Request error reports held back until the attempt is kept. */
  keptEffects: Array<() => void>;
  /** Undoes what the attempt did to thrown values, such as a digest. */
  discardEffects: Array<() => void>;
};

const prerenderAttemptErrorsAls = getOrCreateAls<PrerenderAttemptErrors>(
  "vinext.prerenderAttemptErrors.als",
);

export function runWithPrerenderAttemptErrors<T>(state: PrerenderAttemptErrors, fn: () => T): T {
  return prerenderAttemptErrorsAls.run(state, fn);
}

/** Records that the current prerender attempt's RSC render reported an error. */
export function notePrerenderAttemptRenderError(): void {
  const state = prerenderAttemptErrorsAls.getStore();
  if (state) state.hasRenderError = true;
}

/**
 * Holds back an error the current prerender attempt never logs, so that a
 * discarded attempt can still print it when build debugging is on.
 */
export function deferPrerenderAttemptDebugError(error: unknown): void {
  prerenderAttemptErrorsAls.getStore()?.deferredLogs.push({ error, log() {} });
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
 * kept. Next.js's prospective render reports no request errors.
 */
export function runWhenPrerenderAttemptKept(effect: () => void): void {
  const state = prerenderAttemptErrorsAls.getStore();
  if (state) {
    state.keptEffects.push(effect);
    return;
  }
  effect();
}

/**
 * Undoes `undo`'s change if the current prerender attempt is discarded, so
 * the next render throws the values the attempt saw. Next.js's prospective
 * render attaches no digest to a thrown error.
 */
export function undoIfPrerenderAttemptDiscarded(undo: () => void): void {
  prerenderAttemptErrorsAls.getStore()?.discardEffects.push(undo);
}

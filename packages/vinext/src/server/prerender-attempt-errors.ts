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

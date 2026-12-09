/**
 * Errors a `"use cache"` function threw that the cache runtime already logged.
 *
 * Like Next.js (use-cache-wrapper.ts), a production build logs every error a
 * cached function throws where it is thrown, because the caller may catch it
 * and nothing else would ever report it. When the caller doesn't catch it, the
 * same error reaches the render's error handler, which skips the log it would
 * otherwise write, as Next.js silences a digest it recovers from the cache
 * environment.
 *
 * Kept on globalThis: the cache runtime and the render's error handler can be
 * loaded as separate module instances.
 */
const LOGGED_ERRORS_KEY = Symbol.for("vinext.useCache.loggedErrors");
const globalState = globalThis as unknown as Record<PropertyKey, unknown>;

function getLoggedErrors(): WeakSet<object> {
  return (globalState[LOGGED_ERRORS_KEY] ??= new WeakSet<object>()) as WeakSet<object>;
}

export function markUseCacheErrorLogged(error: unknown): void {
  if ((typeof error === "object" || typeof error === "function") && error !== null) {
    getLoggedErrors().add(error);
  }
}

export function wasUseCacheErrorLogged(error: unknown): boolean {
  return (
    (typeof error === "object" || typeof error === "function") &&
    error !== null &&
    getLoggedErrors().has(error)
  );
}

/**
 * makeHangingPromise — returns a promise that never resolves during prerendering.
 *
 * When prerendering, `io()` must return a hanging promise to prevent
 * React from executing past the IO boundary. The promise never resolves—it only
 * rejects if the render signal is aborted (e.g., due to a dynamic error or
 * cache-fill completion).
 *
 * Ported from Next.js: packages/next/src/server/dynamic-rendering-utils.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/dynamic-rendering-utils.ts
 */

class HangingPromiseRejectionError extends Error {
  constructor(route: string, expression: string) {
    super(
      `During prerendering, ${expression} rejects when the prerender is complete. Typically these errors are handled by React but if you move ${expression} to a different context by using \`setTimeout\`, \`after\`, or similar functions you may observe this error and you should handle it in that context. This occurred at route "${route}".`,
    );
    this.name = "HangingPromiseRejectionError";
  }
}

const abortListenersBySignal = new WeakMap<AbortSignal, (() => void)[]>();
const suppressedAbortRejections = new WeakSet<AbortSignal>();

function suppressUnhandledRejection(): void {
  // intentionally empty — suppresses "unhandled rejection" warnings
}

export function makeHangingPromise<T>(
  signal: AbortSignal,
  route: string,
  expression: string,
): Promise<T> {
  if (signal.aborted) {
    if (suppressedAbortRejections.has(signal)) return new Promise<T>(() => {});
    const rejected = Promise.reject(new HangingPromiseRejectionError(route, expression));
    rejected.catch(suppressUnhandledRejection);
    return rejected;
  }
  const hangingPromise = new Promise<T>((_, reject) => {
    const boundRejection = reject.bind(null, new HangingPromiseRejectionError(route, expression));
    const currentListeners = abortListenersBySignal.get(signal);
    if (currentListeners) {
      currentListeners.push(boundRejection);
    } else {
      const listeners = [boundRejection];
      abortListenersBySignal.set(signal, listeners);
      signal.addEventListener(
        "abort",
        () => {
          if (!suppressedAbortRejections.has(signal)) {
            for (let i = 0; i < listeners.length; i++) {
              listeners[i]();
            }
          }
          listeners.length = 0;
          abortListenersBySignal.delete(signal);
        },
        { once: true },
      );
    }
  });
  // Suppress unhandled rejection — the promise is expected to be used with
  // React's use() which handles rejections. If never awaited, the abort
  // rejection is a no-op cleanup.
  hangingPromise.catch(suppressUnhandledRejection);
  return hangingPromise;
}

/**
 * Keep user-visible suspension promises pending while their owning renderer is
 * aborted after an uncatchable framework bailout. The abort event still reaches
 * renderer-owned listeners; only these promise rejections are suppressed.
 */
export function suppressHangingPromiseAbortRejections(signal: AbortSignal): void {
  suppressedAbortRejections.add(signal);
}

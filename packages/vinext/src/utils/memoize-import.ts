/**
 * Wrap a dynamic `import()` so it runs once and every later call reuses its
 * promise.
 *
 * Node caches the module itself, but each `import()` still resolves its
 * specifier again. With ESM loader hooks registered (Sentry, OpenTelemetry
 * through `module.register()`), every resolution is a synchronous round trip
 * to the hooks thread, so request paths load framework modules through this
 * instead of calling `import()` each time.
 *
 * Only for framework modules: a module scope cache survives HMR of the module
 * it loads. A rejected import is forgotten, so the next call tries again, as
 * a bare `import()` would.
 */
export function memoizeImport<T>(load: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | undefined;
  return () => {
    if (!promise) {
      const pending = load();
      promise = pending;
      pending.catch(() => {
        // The caller awaiting this promise handles the error; forgetting it
        // lets the next call retry the import.
        if (promise === pending) promise = undefined;
      });
    }
    return promise;
  };
}

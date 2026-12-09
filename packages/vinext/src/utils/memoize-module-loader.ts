type ShareLoad = <T>(promise: Promise<T>) => Promise<T>;

// Installed by server/isolate-shared-promise.ts; keep the key in sync.
const SHARE_ISOLATE_PROMISE_KEY = Symbol.for("vinext.shareIsolatePromise");

/**
 * The memoized load lives as long as the importing module, so on Workers it is
 * shared by every request in the isolate. workerd binds a dynamic `import()`'s
 * continuations to the request that started it: if that request is canceled
 * before the import settles, the promise never settles and every later request
 * awaiting it hangs. The server installs `shareIsolatePromise` on a global
 * symbol, which keeps the starting request alive until the load settles and
 * tags the promise so each waiter resumes in its own request. Reading it from
 * the global keeps this helper free of request state, as `next/dynamic` does.
 */
function shareLoad<T>(promise: Promise<T>): Promise<T> {
  const share = (globalThis as { [SHARE_ISOLATE_PROMISE_KEY]?: ShareLoad })[
    SHARE_ISOLATE_PROMISE_KEY
  ];
  return share ? share(promise) : promise;
}

/**
 * Memoize a lazy module loader without permanently caching a failed load.
 *
 * Concurrent callers share the same in-flight promise. Once it resolves, the
 * module remains cached for the lifetime of this importer. A rejection clears
 * the cache so a later request retains the retry behavior of a direct import.
 */
export function memoizeModuleLoader<T>(load: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | undefined;

  return () => {
    if (!promise) {
      const loading = shareLoad(load());
      promise = loading;
      void loading.catch(() => {
        if (promise === loading) promise = undefined;
      });
    }
    return promise;
  };
}

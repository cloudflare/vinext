/**
 * The dev server's "use cache" refresh hash.
 *
 * Like Next.js's dev server, which adds the HMR refresh hash to a "use cache"
 * key's implementation part (`getHmrRefreshHash` in use-cache-wrapper.ts), the
 * dev RSC entry bumps this on every server module update, full reload and entry
 * evaluation. Entries stored before an edit are then never read again, because
 * a cache key names the function, not its code.
 *
 * Kept on `globalThis`, as the memory store is, so a re-evaluated module
 * instance doesn't revive older keys. Never bumped outside dev.
 */

const USE_CACHE_DEV_REFRESH_KEY = Symbol.for("vinext.useCacheDevRefreshHash");

type RefreshHashHolder = { [USE_CACHE_DEV_REFRESH_KEY]?: number };

/** Abandon every dev "use cache" entry keyed before this call. */
export function refreshUseCacheDevKeys(): void {
  const holder = globalThis as RefreshHashHolder;
  holder[USE_CACHE_DEV_REFRESH_KEY] = (holder[USE_CACHE_DEV_REFRESH_KEY] ?? 0) + 1;
}

/** The current refresh hash, or `undefined` outside the dev server. */
export function getUseCacheDevRefreshHash(): number | undefined {
  return (globalThis as RefreshHashHolder)[USE_CACHE_DEV_REFRESH_KEY];
}

/**
 * Whether this is the dev server, where (like Next.js's `__NEXT_DEV_SERVER`
 * branches) the built-in memory store keeps serving a "use cache" entry stale
 * until it expires. A prerender keeps production behaviour, as Next.js's
 * `next build --debug-prerender` does.
 */
export function isUseCacheDevServer(): boolean {
  return (
    typeof process !== "undefined" &&
    process.env.NODE_ENV === "development" &&
    process.env.VINEXT_PRERENDER !== "1"
  );
}

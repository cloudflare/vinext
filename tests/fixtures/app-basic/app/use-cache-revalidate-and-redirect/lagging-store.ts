/**
 * Keeps this page's "use cache: remote" entries where a Server Action's
 * revalidation doesn't reach them, like a remote cache handler the
 * revalidation hasn't propagated to yet. Only the tags the action forwards to
 * its redirect target can then discard them, as Next.js forwards
 * `pendingRevalidatedTags` (action-handler.ts) and treats them as revalidated
 * when the target's request started (`isRevalidatedAfter` in
 * use-cache-wrapper.ts).
 */
import {
  getCacheHandler,
  setCacheHandler,
  type CacheHandler,
  type CacheHandlerValue,
} from "vinext/shims/cache-handler";

export const TAG = "use-cache-revalidate-and-redirect";

const entries = new Map<string, CacheHandlerValue>();

class LaggingStore implements CacheHandler {
  constructor(private readonly delegate: CacheHandler) {}

  async get(key: string, ctx?: Record<string, unknown>): Promise<CacheHandlerValue | null> {
    return entries.get(key) ?? this.delegate.get(key, ctx);
  }

  async set(
    key: string,
    value: CacheHandlerValue["value"],
    ctx?: Record<string, unknown>,
  ): Promise<void> {
    if (value?.kind !== "FETCH" || !value.tags?.includes(TAG)) {
      return this.delegate.set(key, value, ctx);
    }
    entries.set(key, {
      lastModified: typeof ctx?.timestamp === "number" ? ctx.timestamp : Date.now(),
      value,
      cacheControl: ctx?.cacheControl as CacheHandlerValue["cacheControl"],
    });
  }

  // Never reaches this page's entries.
  revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void> {
    return this.delegate.revalidateTag(tags, durations);
  }

  resetRequestCache(): void {
    this.delegate.resetRequestCache?.();
  }
}

/** Runs `read` with this page's entries in the lagging store. */
export async function withLaggingStore<T>(read: () => Promise<T>): Promise<T> {
  const previous = getCacheHandler();
  setCacheHandler(new LaggingStore(previous));
  try {
    return await read();
  } finally {
    setCacheHandler(previous);
  }
}

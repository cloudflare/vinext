/**
 * Set `key` in `cache`, evicting the oldest entry first when a new key would
 * take the cache past `limit`. Keeps long-lived dev and watch processes from
 * growing a per-module cache without bound.
 */
export function setBoundedCacheEntry<K, V>(
  cache: Map<K, V>,
  key: K,
  value: V,
  limit: number,
): void {
  if (!cache.has(key) && cache.size >= limit) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

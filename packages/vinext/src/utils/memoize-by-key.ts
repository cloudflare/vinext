/**
 * `fn` answering each key once for the life of the returned function. For a
 * pure lookup a build pass repeats for the same keys, such as canonicalizing
 * module ids (a realpath call) once per route over shared layouts. Make one per
 * pass: the cache never forgets.
 */
export function memoizeByKey<K, V>(fn: (key: K) => V): (key: K) => V {
  // Boxed, so a cached `undefined` reads back as a hit.
  const cache = new Map<K, { value: V }>();
  return (key) => {
    let entry = cache.get(key);
    if (!entry) {
      entry = { value: fn(key) };
      cache.set(key, entry);
    }
    return entry.value;
  };
}

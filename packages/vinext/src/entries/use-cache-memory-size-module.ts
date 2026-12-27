/**
 * Virtual module that sizes plain `"use cache"`'s memory store from
 * `cacheMaxMemorySize` at import time.
 *
 * The generated server entries import user modules (instrumentation,
 * middleware, pages, layouts) statically, and ESM evaluates those before the
 * entry's own body. A configuration call in the body would run after a
 * top-level `"use cache"` call in one of them, so each entry imports this
 * module ahead of every user module instead.
 */
export const VIRTUAL_USE_CACHE_MEMORY_SIZE = "virtual:vinext-use-cache-memory-size";

export function generateUseCacheMemorySizeModule(cacheMaxMemorySize: number | undefined): string {
  return `import { configureUseCacheMemorySize } from "vinext/shims/cache-handler";
configureUseCacheMemorySize({ cacheMaxMemorySize: ${JSON.stringify(cacheMaxMemorySize)} });
`;
}

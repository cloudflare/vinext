/**
 * A FETCH entry in KV whose value has no `data.headers` (left by another
 * writer, or corrupted) must be a "use cache" miss that reruns the function,
 * not a TypeError on every request for that key. The KV data adapter rejects
 * it like any other malformed entry.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { KVCacheHandler } from "../packages/cloudflare/src/cache/kv-data-adapter.runtime.js";
import {
  MemoryCacheHandler,
  setDataCacheHandler,
} from "../packages/vinext/src/shims/cache-handler.js";
import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";

// Every entry key holds a FETCH entry with a valid envelope and kind but no
// `data` object, so no `data.headers`.
function createKVWithMalformedFetchEntries() {
  const malformed = JSON.stringify({
    value: { kind: "FETCH", revalidate: 60 },
    tags: [],
    lastModified: Date.now(),
    revalidateAt: null,
  });
  const read = (key: string) => (key.startsWith("cache:") ? malformed : null);
  return {
    get: vi.fn(async (key: string | string[]) =>
      Array.isArray(key) ? new Map(key.map((k) => [k, read(k)])) : read(key),
    ),
    put: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    list: vi.fn(async () => ({ keys: [], list_complete: true })),
  };
}

describe('"use cache" with a malformed KV FETCH entry', () => {
  afterEach(() => {
    setDataCacheHandler(new MemoryCacheHandler());
  });

  it("misses, deletes the entry and reruns the function", async () => {
    const kv = createKVWithMalformedFetchEntries();
    setDataCacheHandler(new KVCacheHandler(kv as any));
    let runs = 0;
    const cached = registerCachedFunction(
      async () => `value-${++runs}`,
      "test:kv-malformed-fetch-entry",
      "remote",
    );

    const result = await runWithRequestContext(createRequestContext(), () => cached());

    expect(result).toBe("value-1");
    expect(runs).toBe(1);
    expect(kv.delete).toHaveBeenCalledWith(expect.stringMatching(/^cache:/));
  });
});

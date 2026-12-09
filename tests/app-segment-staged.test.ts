import { describe, expect, it, vi } from "vite-plus/test";
import {
  clearSegmentCache,
  createSegmentCache,
  readRouteEntry,
} from "../packages/vinext/src/shims/internal/app-segment-cache.js";
import {
  readStageBytes,
  skippedLayouts,
  writeRuntimePrefetchStreamIntoSegmentCache,
  writeStaticStageIntoSegmentCache,
} from "../packages/vinext/src/shims/internal/app-segment-staged.js";
import type { AppElements } from "../packages/vinext/src/server/app-elements.js";
import type { PrefetchedRouteTree } from "../packages/vinext/src/shims/internal/app-prefetched-route-tree.js";

function node(
  name: string,
  slots: Record<string, PrefetchedRouteTree> | null = null,
  param: PrefetchedRouteTree["param"] = null,
): PrefetchedRouteTree {
  return { name, param, prefetchHints: 0, slots };
}

const tree = node("", {
  children: node("blog", { children: node("slug", { children: node("__PAGE__") }, { type: "d" }) }),
});

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function stagePayload(): AppElements {
  return {
    __route: "route:/blog/a",
    __rootLayout: "/",
    __layoutIds: ["layout:/"],
    __routeTree: tree,
    "layout:/": "root layout",
    "page:/blog/a": "static part of the page",
  } as unknown as AppElements;
}

describe("readStageBytes", () => {
  // Ported from Next.js's bufferPrefetchResponseBody (segment-cache/cache.ts:3732).
  it("returns the first bytes as one chunk, cut inside a chunk", async () => {
    const bytes = await readStageBytes(streamOf('0:{"a"', ":1}\n1:dynamic"), 9);
    expect(new TextDecoder().decode(bytes)).toBe('0:{"a":1}');
  });

  it("returns what there is when the stream ends first", async () => {
    const bytes = await readStageBytes(streamOf("0:x"), 100);
    expect(new TextDecoder().decode(bytes)).toBe("0:x");
  });
});

// Next.js's cachedNavigations (fetch-server-response.ts:440-575): the static
// stage of a staged navigation response is cached as partial segments, so the
// next navigation to the URL shows it at once.
describe("writeStaticStageIntoSegmentCache", () => {
  const base = (overrides: Partial<Parameters<typeof writeStaticStageIntoSegmentCache>[0]>) => ({
    body: streamOf("0:static", "1:dynamic"),
    decodeStage: vi.fn(async () => stagePayload()),
    elements: { __staticStageByteLength: Promise.resolve(8) } as unknown as AppElements,
    fallbackTtlMs: 300_000,
    href: "/blog/a",
    interceptionContext: null,
    params: { slug: "a" },
    ...overrides,
  });

  it("decodes the static stage's bytes and stores them as partial segments", async () => {
    const cache = createSegmentCache();
    const decodeStage = vi.fn(async (_bytes: Uint8Array) => stagePayload());
    const options = base({ cache, decodeStage });
    expect(await writeStaticStageIntoSegmentCache(options)).toBe(true);
    const [bytes] = decodeStage.mock.calls[0];
    expect(new TextDecoder().decode(bytes)).toBe("0:static");
    const entries = cache.segments.valuesByRecency();
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((entry) => entry.status === "partial")).toBe(true);
    // No prefetch brought the URL's tree: the stage's route entry stands in,
    // without this response's byte lengths.
    const route = readRouteEntry({ nextUrl: null, pathname: "/blog/a", search: "" }, cache);
    expect(route?.tree).toEqual(tree);
    expect(route?.skeleton?.__route).toBe("route:/blog/a");
    expect(Object.hasOwn(route!.skeleton!, "__staticStageByteLength")).toBe(false);
  });

  it("stores nothing for an unstaged payload, an empty stage or an intercepted render", async () => {
    const cache = createSegmentCache();
    expect(
      await writeStaticStageIntoSegmentCache(base({ cache, elements: {} as AppElements })),
    ).toBe(false);
    expect(
      await writeStaticStageIntoSegmentCache(
        base({
          cache,
          elements: { __staticStageByteLength: Promise.resolve(0) } as unknown as AppElements,
        }),
      ),
    ).toBe(false);
    expect(
      await writeStaticStageIntoSegmentCache(base({ cache, interceptionContext: "/feed" })),
    ).toBe(false);
    expect(cache.segments.valuesByRecency()).toEqual([]);
  });

  // Next.js caches only a navigation response rendered whole
  // (fetch-server-response.ts:403-412): one that left held layouts out
  // describes the screen it was sent to.
  it("stores nothing for a render that left layouts out, or a stream cut short", async () => {
    const cache = createSegmentCache();
    expect(
      await writeStaticStageIntoSegmentCache(
        base({
          cache,
          elements: {
            __skippedLayoutIds: ["layout:/"],
            __staticStageByteLength: Promise.resolve(8),
          } as unknown as AppElements,
        }),
      ),
    ).toBe(false);
    expect(await writeStaticStageIntoSegmentCache(base({ body: streamOf("0:sta"), cache }))).toBe(
      false,
    );
    expect(cache.segments.valuesByRecency()).toEqual([]);
  });

  it("keeps what the response left out or retained out of the route entry", async () => {
    const cache = createSegmentCache();
    const decodeStage = vi.fn(
      async () =>
        ({
          ...stagePayload(),
          __retainedElementIds: ["layout:/"],
          __skippedLayoutIds: [],
        }) as unknown as AppElements,
    );
    expect(await writeStaticStageIntoSegmentCache(base({ cache, decodeStage }))).toBe(true);
    const route = readRouteEntry({ nextUrl: null, pathname: "/blog/a", search: "" }, cache);
    expect(Object.hasOwn(route!.skeleton!, "__retainedElementIds")).toBe(false);
    expect(Object.hasOwn(route!.skeleton!, "__skippedLayoutIds")).toBe(false);
  });

  it("stores nothing when the cache was cleared while the stage arrived", async () => {
    const cache = createSegmentCache();
    const decodeStage = vi.fn(async () => {
      clearSegmentCache(cache);
      return stagePayload();
    });
    expect(await writeStaticStageIntoSegmentCache(base({ cache, decodeStage }))).toBe(false);
    expect(cache.segments.valuesByRecency()).toEqual([]);
  });

  it("gives up on a stage whose root doesn't resolve before the next task", async () => {
    const cache = createSegmentCache();
    const decodeStage = vi.fn(() => new Promise<AppElements>(() => {}));
    expect(await writeStaticStageIntoSegmentCache(base({ cache, decodeStage }))).toBe(false);
  });
});

// Ported from Next.js's writeRuntimePrefetchStreamIntoCache
// (segment-cache/cache.ts:4001-4075) and stripIsPartialByte (4097-4140): a
// Partial Prefetching navigation embeds its runtime prefetch (`p`), whose
// first byte marks it partial (`~`) or complete (`#`), and the client caches
// it as runtime segments for the next visit.
describe("writeRuntimePrefetchStreamIntoSegmentCache", () => {
  function runtimePayload(extra: Record<string, unknown> = {}): AppElements {
    return {
      ...stagePayload(),
      "page:/blog/a": "runtime part of the page",
      __staleTime: Promise.resolve(120),
      __varyParams: Promise.resolve(["slug"]),
      __shellUsedSessionData: Promise.resolve(false),
      __shellByteLength: Promise.resolve(null),
      ...extra,
    } as unknown as AppElements;
  }

  const base = (
    stream: ReadableStream<Uint8Array> | undefined,
    overrides: Partial<Parameters<typeof writeRuntimePrefetchStreamIntoSegmentCache>[0]> = {},
  ) => ({
    decodeStage: vi.fn(async () => runtimePayload()),
    elements: (stream === undefined ? {} : { __runtimePrefetch: stream }) as unknown as AppElements,
    fallbackTtlMs: 300_000,
    href: "/blog/a",
    interceptionContext: null,
    params: { slug: "a" },
    ...overrides,
  });

  it("strips the complete marker and stores the payload as fulfilled runtime segments", async () => {
    const cache = createSegmentCache();
    const now = Date.now();
    const decodeStage = vi.fn(async (_bytes: Uint8Array) => runtimePayload());
    const options = base(streamOf("#", "0:runtime"), { cache, decodeStage });
    expect(await writeRuntimePrefetchStreamIntoSegmentCache(options)).toBe(true);
    const [bytes] = decodeStage.mock.calls[0];
    expect(new TextDecoder().decode(bytes)).toBe("0:runtime");
    const entries = cache.segments.valuesByRecency();
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((entry) => entry.status === "fulfilled")).toBe(true);
    expect(entries.every((entry) => entry.fetchStrategy === "runtime")).toBe(true);
    // `__staleTime` is the lifetime, in seconds.
    expect(entries[0]!.staleAt).toBeGreaterThanOrEqual(now + 120_000);
    expect(entries[0]!.staleAt).toBeLessThan(now + 300_000);
    expect(entries.every((entry) => entry.varyParams?.has("slug"))).toBe(true);
    // The response's metadata never lands in the route entry.
    const route = readRouteEntry({ nextUrl: null, pathname: "/blog/a", search: "" }, cache);
    expect(Object.hasOwn(route!.skeleton!, "__staleTime")).toBe(false);
    expect(Object.hasOwn(route!.skeleton!, "__varyParams")).toBe(false);
  });

  it("stores a payload marked partial as partial segments, with Next's 30 s floor", async () => {
    const cache = createSegmentCache();
    const now = Date.now();
    const options = base(streamOf("~0:runtime"), {
      cache,
      decodeStage: vi.fn(async () => runtimePayload({ __staleTime: Promise.resolve(0) })),
    });
    expect(await writeRuntimePrefetchStreamIntoSegmentCache(options)).toBe(true);
    const entries = cache.segments.valuesByRecency();
    expect(entries.every((entry) => entry.status === "partial")).toBe(true);
    expect(entries[0]!.staleAt).toBeGreaterThanOrEqual(now + 30_000);
  });

  it("stores nothing without the stream, for an empty one, or for an intercepted render", async () => {
    const cache = createSegmentCache();
    expect(await writeRuntimePrefetchStreamIntoSegmentCache(base(undefined, { cache }))).toBe(
      false,
    );
    // The server's runtime render failed (app-render.tsx:1182-1190).
    expect(await writeRuntimePrefetchStreamIntoSegmentCache(base(streamOf(), { cache }))).toBe(
      false,
    );
    expect(
      await writeRuntimePrefetchStreamIntoSegmentCache(
        base(streamOf("#0:runtime"), { cache, interceptionContext: "/feed" }),
      ),
    ).toBe(false);
    expect(cache.segments.valuesByRecency()).toEqual([]);
  });

  it("stores nothing when the cache was cleared while the stream arrived", async () => {
    const cache = createSegmentCache();
    const decodeStage = vi.fn(async () => {
      clearSegmentCache(cache);
      return runtimePayload();
    });
    expect(
      await writeRuntimePrefetchStreamIntoSegmentCache(
        base(streamOf("#0:runtime"), { cache, decodeStage }),
      ),
    ).toBe(false);
    expect(cache.segments.valuesByRecency()).toEqual([]);
  });
});

describe("skippedLayouts", () => {
  it("tells a render that left held layouts out from one rendered whole", () => {
    expect(skippedLayouts({ __skippedLayoutIds: ["layout:/"] })).toBe(true);
    expect(skippedLayouts({ __skippedLayoutIds: [] })).toBe(false);
    expect(skippedLayouts({})).toBe(false);
  });
});

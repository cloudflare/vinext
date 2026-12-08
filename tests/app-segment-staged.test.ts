import { describe, expect, it, vi } from "vite-plus/test";
import {
  clearSegmentCache,
  createSegmentCache,
  readRouteEntry,
} from "../packages/vinext/src/shims/internal/app-segment-cache.js";
import {
  readStageBytes,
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
    const bytes = await readStageBytes(streamOf("0:{\"a\"", ":1}\n1:dynamic"), 9);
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
    const options = base({ cache });
    expect(await writeStaticStageIntoSegmentCache(options)).toBe(true);
    const [bytes] = options.decodeStage.mock.calls[0] as unknown as [Uint8Array];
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

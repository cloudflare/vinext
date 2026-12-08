/**
 * cloudflare/vinext#3672: a URL a rewrite (next.config or middleware) maps to
 * a prerendered path never read that prerender. The build stores it under the
 * resolved pathname, as Next.js keys App ISR (build/templates/app-page.ts),
 * while the rewritten request reads its own source-partitioned key. The read
 * now falls back to the destination's build-time prerender while the
 * request's own key has no entry.
 */
import { describe, expect, it, vi } from "vite-plus/test";
import {
  readAppPageCacheResponse,
  type AppPageCacheOutcomeMetric,
} from "../packages/vinext/src/server/app-page-cache.js";
import type { ISRCacheEntry } from "../packages/vinext/src/server/isr-cache.js";
import type { CachedAppPageValue } from "../packages/vinext/src/shims/cache-handler.js";

const SOURCE = "/about?__vinext_rewrite=%2Fen%2Fabout";
const DESTINATION = "/en/about";

function entry(html: string, options: { prerendered?: boolean; isStale?: boolean } = {}) {
  const value: CachedAppPageValue = {
    kind: "APP_PAGE",
    html,
    rscData: new TextEncoder().encode("0:{}\n").buffer as ArrayBuffer,
    headers: undefined,
    postponed: undefined,
    status: undefined,
  };
  if (options.prerendered) value.prerendered = true;
  return {
    isStale: options.isStale === true,
    value: { lastModified: Date.now(), value },
  } satisfies ISRCacheEntry;
}

function read(
  store: Record<string, ISRCacheEntry>,
  options: { isRscRequest?: boolean; rewritten?: boolean } = {},
) {
  const outcomes: AppPageCacheOutcomeMetric[] = [];
  const renderFreshPageForCache = vi.fn(async () => {
    throw new Error("the test reads only");
  });
  const response = readAppPageCacheResponse({
    // As the RSC entry wires it: the request's cleanPathname is the resolved
    // pathname, and its key builders map it to the source-partitioned key.
    cleanPathname: DESTINATION,
    clearRequestContext: vi.fn(),
    isRscRequest: options.isRscRequest === true,
    isrGet: vi.fn(async (key: string) => store[key] ?? null),
    isrHtmlKey: (pathname) => `html:${pathname === DESTINATION ? SOURCE : pathname}`,
    isrRscKey: (pathname) => `rsc:${pathname === DESTINATION ? SOURCE : pathname}`,
    isrSet: vi.fn(async () => {}),
    recordCacheOutcome: (metric) => outcomes.push(metric),
    revalidateSeconds: 60,
    rewriteTargetKey:
      options.rewritten === false
        ? undefined
        : (artifact) => `${artifact}:${DESTINATION}`,
    renderFreshPageForCache,
    scheduleBackgroundRegeneration: vi.fn(),
  });
  return { response, outcomes, renderFreshPageForCache };
}

describe("rewritten request and the destination's prerender (#3672)", () => {
  it("serves the destination's build-time prerender to a rewritten HTML request", async () => {
    const { response, outcomes } = read({
      [`html:${DESTINATION}`]: entry("<p>prerendered en</p>", { prerendered: true }),
    });
    const served = await response;
    expect(served?.headers.get("x-vinext-cache")).toBe("HIT");
    expect(await served?.text()).toBe("<p>prerendered en</p>");
    expect(outcomes).toEqual([
      expect.objectContaining({
        artifact: "html",
        cacheKey: `html:${DESTINATION}`,
        outcome: "hit",
        reason: "rewrite-target-prerender",
      }),
    ]);
  });

  it("serves the destination's prerendered RSC payload to a rewritten RSC request", async () => {
    const { response } = read(
      { [`rsc:${DESTINATION}`]: entry("<p>prerendered en</p>", { prerendered: true }) },
      { isRscRequest: true },
    );
    expect((await response)?.headers.get("x-vinext-cache")).toBe("HIT");
  });

  it("prefers the request's own entry over the destination's", async () => {
    const { response } = read({
      [`html:${SOURCE}`]: entry("<p>own</p>"),
      [`html:${DESTINATION}`]: entry("<p>prerendered en</p>", { prerendered: true }),
    });
    expect(await (await response)?.text()).toBe("<p>own</p>");
  });

  it("leaves a runtime-rendered destination entry to the destination", async () => {
    const { response } = read({ [`html:${DESTINATION}`]: entry("<p>rendered at runtime</p>") });
    expect(await response).toBeNull();
  });

  it("leaves a stale destination prerender to the destination", async () => {
    const { response } = read({
      [`html:${DESTINATION}`]: entry("<p>prerendered en</p>", { prerendered: true, isStale: true }),
    });
    expect(await response).toBeNull();
  });

  it("reads no other key for a request no rewrite changed", async () => {
    const { response } = read(
      { [`html:${DESTINATION}`]: entry("<p>prerendered en</p>", { prerendered: true }) },
      { rewritten: false },
    );
    expect(await response).toBeNull();
  });
});

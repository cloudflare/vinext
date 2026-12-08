// Next.js 16.4.6 sends an App page with an ETag only when its RenderResult is
// a string: `sendRenderResult` computes `result.isDynamic ? null :
// result.toUnchunkedString()` and hashes it (server/send-payload.ts). A page
// with an ISR cache key gets that string from the response cache, on a MISS
// too (server/response-cache/utils.ts). A dynamic render, a resumed shell and
// an RSC payload, a Buffer, are sent without one.
import { generateETag as nextGenerateETag } from "next/dist/server/lib/etag.js";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  buildAppPageCachedResponse,
  finalizeAppPageHtmlCacheResponse,
  readAppPageCacheResponse,
} from "../packages/vinext/src/server/app-page-cache.js";
import {
  readAppPageConditionalRequest,
  sendStoredAppPageDocument,
  type AppPageConditionalRequest,
} from "../packages/vinext/src/server/app-page-etag.js";
import type { ISRCacheEntry } from "../packages/vinext/src/server/isr-cache.js";
import type { CachedAppPageValue } from "../packages/vinext/src/shims/cache.js";
import { DefaultCdnCacheAdapter, setCdnCacheAdapter } from "../packages/vinext/src/shims/cdn-cache.js";
import { queryInvariantObservationBuilders } from "./render-observation-test-helpers.js";

afterEach(() => {
  vi.unstubAllEnvs();
  setCdnCacheAdapter(new DefaultCdnCacheAdapter());
});

const HTML = "<!DOCTYPE html><html><body><h1>stored</h1></body></html>";

function cachedValue(html = HTML): CachedAppPageValue {
  return {
    kind: "APP_PAGE",
    html,
    rscData: new TextEncoder().encode("flight").buffer,
    headers: undefined,
    postponed: undefined,
    status: undefined,
  };
}

function cachedDocument(
  conditionalRequest?: AppPageConditionalRequest,
  options: { isRscRequest?: boolean } = {},
): Response {
  const response = buildAppPageCachedResponse(cachedValue(), {
    cacheState: "HIT",
    conditionalRequest,
    isRscRequest: options.isRscRequest === true,
    revalidateSeconds: 60,
  });
  if (!response) throw new Error("expected a cached response");
  return response;
}

function conditional(headers: Record<string, string>): AppPageConditionalRequest {
  return readAppPageConditionalRequest(new Request("https://example.com/page", { headers }));
}

describe("App page ETags on a stored document", () => {
  it("sends a stored document with the ETag Next.js gives it, and its RSC payload with none", async () => {
    const document = cachedDocument();
    expect(document.headers.get("ETag")).toBe(nextGenerateETag(HTML));
    expect(await document.text()).toBe(HTML);

    expect(cachedDocument(undefined, { isRscRequest: true }).headers.has("ETag")).toBe(false);
  });

  it("answers a matching If-None-Match with a 304, as Next.js's `fresh` does", async () => {
    const etag = nextGenerateETag(HTML);
    const notModified = cachedDocument(conditional({ "If-None-Match": etag }));
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("ETag")).toBe(etag);
    // Next.js sends the 304 before the payload's headers.
    expect(notModified.headers.has("Content-Type")).toBe(false);
    expect(notModified.headers.get("Cache-Control")).toBe("s-maxage=60, stale-while-revalidate");
    expect(await notModified.text()).toBe("");

    for (const headers of [
      { "If-None-Match": '"other"' },
      { "If-None-Match": etag, "Cache-Control": "no-cache" },
      // Next.js gives a page no Last-Modified, so If-Modified-Since gets the page.
      { "If-None-Match": etag, "If-Modified-Since": new Date().toUTCString() },
    ]) {
      const full = cachedDocument(conditional(headers));
      expect(full.status, JSON.stringify(headers)).toBe(200);
      expect(await full.text()).toBe(HTML);
    }
  });

  it("leaves the 304 to a CDN adapter that stores the completed response", () => {
    setCdnCacheAdapter(
      Object.assign(new DefaultCdnCacheAdapter(), { deferNotModifiedResponse: () => true }),
    );
    const response = cachedDocument(conditional({ "If-None-Match": nextGenerateETag(HTML) }));
    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toBe(nextGenerateETag(HTML));
  });

  it("gives a stored document no ETag with generateEtags: false", async () => {
    vi.stubEnv("__VINEXT_GENERATE_ETAGS", "false");
    const response = cachedDocument(conditional({ "If-None-Match": "*" }));
    expect(response.status).toBe(200);
    expect(response.headers.has("ETag")).toBe(false);
    expect(await response.text()).toBe(HTML);
  });

  it("answers a HIT and a STALE read's conditional request", async () => {
    const etag = nextGenerateETag(HTML);
    for (const isStale of [false, true]) {
      const entry = {
        isStale,
        value: {
          cacheControl: { revalidate: 60 },
          lastModified: 1,
          value: { ...cachedValue(), renderObservation: undefined },
        },
      } as unknown as ISRCacheEntry;
      const response = await readAppPageCacheResponse({
        cleanPathname: "/page",
        clearRequestContext() {},
        conditionalRequest: conditional({ "If-None-Match": etag }),
        isRscRequest: false,
        isrGet: async () => entry,
        isrHtmlKey: (pathname) => `html:${pathname}`,
        isrRscKey: (pathname) => `rsc:${pathname}`,
        isrSet: async () => {},
        renderFreshPageForCache: async () => {
          throw new Error("not regenerated here");
        },
        revalidateSeconds: 60,
        scheduleBackgroundRegeneration() {},
      });
      expect(response?.status, `stale: ${isStale}`).toBe(304);
      expect(response?.headers.get("ETag")).toBe(etag);
      expect(response?.headers.get("X-Nextjs-Cache")).toBe(isStale ? "STALE" : "HIT");
    }
  });
});

describe("App page ETags on a MISS", () => {
  function finalizeMiss(html: string, options: { dynamic?: boolean } = {}) {
    let decision: ((stored: boolean) => void) | undefined;
    const stored = new Promise<boolean>((resolve) => {
      decision = resolve;
    });
    const isrSet = vi.fn(async () => {});
    const writes: Promise<void>[] = [];
    const streamed = finalizeAppPageHtmlCacheResponse(
      new Response(html, {
        headers: {
          "Cache-Control": "s-maxage=60, stale-while-revalidate",
          "Content-Type": "text/html; charset=utf-8",
        },
      }),
      {
        ...queryInvariantObservationBuilders,
        capturedRscDataPromise: Promise.resolve(new TextEncoder().encode("flight").buffer),
        cleanPathname: "/page",
        consumeDynamicUsage: () => options.dynamic === true,
        getPageTags: () => ["/page"],
        isStaticEligible: true,
        isrHtmlKey: (pathname) => `html:${pathname}`,
        isrRscKey: (pathname) => `rsc:${pathname}`,
        isrSet,
        linkHeader: null,
        onStoreDecision: (isStored) => decision?.(isStored),
        revalidateSeconds: 60,
        waitUntil: (promise) => writes.push(promise),
      },
    );
    return { isrSet, streamed, stored, writes };
  }

  it("sends a document it stores with the ETag of the page it sends", async () => {
    const { isrSet, streamed, stored, writes } = finalizeMiss(HTML);
    const response = await sendStoredAppPageDocument(streamed, stored, undefined);
    await Promise.all(writes);

    expect(isrSet).toHaveBeenCalledTimes(2);
    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toBe(nextGenerateETag(HTML));
    expect(await response.text()).toBe(HTML);
  });

  it("answers a MISS's matching If-None-Match with a 304 once the page is stored", async () => {
    const { streamed, stored, writes } = finalizeMiss(HTML);
    const response = await sendStoredAppPageDocument(
      streamed,
      stored,
      conditional({ "Cache-Control": "max-age=0", "If-None-Match": nextGenerateETag(HTML) }),
    );
    await Promise.all(writes);

    expect(response.status).toBe(304);
    expect(response.headers.get("ETag")).toBe(nextGenerateETag(HTML));
    expect(await response.text()).toBe("");
  });

  it("sends a render that turned dynamic without an ETag", async () => {
    const { isrSet, streamed, stored, writes } = finalizeMiss(HTML, { dynamic: true });
    const response = await sendStoredAppPageDocument(
      streamed,
      stored,
      conditional({ "If-None-Match": nextGenerateETag(HTML) }),
    );
    await Promise.all(writes);

    expect(isrSet).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(response.headers.has("ETag")).toBe(false);
    expect(await response.text()).toBe(HTML);
  });

  it("decides at once for a response it never stores", () => {
    const onStoreDecision = vi.fn();
    finalizeAppPageHtmlCacheResponse(new Response(HTML), {
      ...queryInvariantObservationBuilders,
      bypassInterceptionContextCache: true,
      capturedRscDataPromise: null,
      cleanPathname: "/page",
      consumeDynamicUsage: () => false,
      getPageTags: () => ["/page"],
      isStaticEligible: true,
      isrHtmlKey: (pathname) => `html:${pathname}`,
      isrRscKey: (pathname) => `rsc:${pathname}`,
      isrSet: async () => {},
      linkHeader: null,
      onStoreDecision,
      revalidateSeconds: 60,
    });
    expect(onStoreDecision).toHaveBeenCalledTimes(1);
    expect(onStoreDecision).toHaveBeenCalledWith(false);
  });
});

import { describe, expect, it, vi } from "vite-plus/test";
import type {
  AppPageDispatchRoute,
  DispatchAppPageOptions,
} from "../packages/vinext/src/server/app-page-dispatch.js";
import {
  readSegmentPrefetchHeader,
  serveAppPageSegmentPrefetch,
} from "../packages/vinext/src/server/app-segment-prefetch.js";

// A page without Cache Components, as a production dispatch sees it. Only the
// fields segment serving reads are filled in.
function pageOptions(
  overrides: Record<string, unknown> = {},
): DispatchAppPageOptions<AppPageDispatchRoute> {
  return {
    cleanPathname: "/blog/hello",
    interceptionContext: null,
    isProduction: true,
    isrGet: vi.fn(async () => null),
    isrRscKey: (pathname: string) => `app:rsc:${pathname}`,
    params: { slug: "hello" },
    pprRuntime: undefined,
    request: new Request("http://localhost/blog/hello"),
    route: {
      layoutTreePositions: [0],
      layouts: [{ default() {} }],
      page: { default() {} },
      pattern: "/blog/:slug",
      routeSegments: ["blog", "[slug]"],
      slots: null,
    },
    ...overrides,
  } as unknown as DispatchAppPageOptions<AppPageDispatchRoute>;
}

function segmentRequest(key: string): Request {
  return new Request("http://localhost/blog/hello", {
    headers: { RSC: "1", "Next-Router-Prefetch": "1", "Next-Router-Segment-Prefetch": key },
  });
}

describe("readSegmentPrefetchHeader", () => {
  it("reads a segment key, and leaves the route tree to its own response", () => {
    expect(readSegmentPrefetchHeader(segmentRequest("/blog/$d$slug"))).toBe("/blog/$d$slug");
    expect(readSegmentPrefetchHeader(segmentRequest("/_tree"))).toBeNull();
    // The value vinext's client sends for a whole static shell.
    expect(readSegmentPrefetchHeader(segmentRequest("1"))).toBeNull();
  });
});

describe("serveAppPageSegmentPrefetch", () => {
  it("answers a key outside the route's tree with Next.js's empty 404", async () => {
    const renderPage = vi.fn();
    const response = await serveAppPageSegmentPrefetch(pageOptions(), "/shop/__PAGE__", {
      isDraftMode: false,
      renderPage,
    });
    expect(response?.status).toBe(404);
    expect(await response?.text()).toBe("");
    expect(response?.headers.get("x-nextjs-postponed")).toBe("2");
    expect(renderPage).not.toHaveBeenCalled();
  });

  it("serves a key in the tree from the RSC entry's segment data", async () => {
    const body = new TextEncoder().encode("layout segment").buffer as ArrayBuffer;
    const isrGet = vi.fn(async () => ({
      isExpired: false,
      value: {
        value: {
          kind: "APP_PAGE",
          html: "",
          rscData: new ArrayBuffer(0),
          segmentData: { "/blog/$d$slug": body },
        },
      },
    }));
    const response = await serveAppPageSegmentPrefetch(
      pageOptions({ isrGet }),
      "/blog/$d$slug",
      { isDraftMode: false, renderPage: vi.fn() },
    );
    expect(isrGet).toHaveBeenCalledWith("app:rsc:/blog/hello");
    expect(response?.status).toBe(200);
    expect(response?.headers.get("x-nextjs-postponed")).toBe("2");
    expect(await response?.text()).toBe("layout segment");
  });

  it("renders a key in the tree on demand when the page has no entry yet", async () => {
    // Unlike Next.js, which answers 404 without a prerender, a key the route
    // has is never a miss. A page that renders dynamically answers with its
    // ordinary prefetch payload, without the per-segment marker.
    const dynamicResponse = new Response("dynamic payload", {
      headers: { "cache-control": "private, no-store" },
    });
    const renderPage = vi.fn(async () => dynamicResponse);
    const response = await serveAppPageSegmentPrefetch(pageOptions(), "/blog/$d$slug/__PAGE__", {
      isDraftMode: false,
      renderPage,
    });
    expect(renderPage).toHaveBeenCalledTimes(1);
    expect(response).toBe(dynamicResponse);
    expect(response?.headers.get("x-nextjs-postponed")).toBeNull();
  });

  // Next.js sends a segment with the Cache-Control of the entry it was read
  // from (app-page-runtime.ts, v16.4.6, 2067-2119 and 2121-2175), so shared
  // caches hold it as long as the page.
  it("caches a stored segment for the entry's revalidate and expire", async () => {
    const isrGet = vi.fn(async () => ({
      isStale: false,
      value: {
        cacheControl: { revalidate: 60, expire: 300 },
        value: {
          kind: "APP_PAGE",
          html: "",
          rscData: new ArrayBuffer(0),
          segmentData: { "/blog/$d$slug": new ArrayBuffer(1) },
        },
      },
    }));
    const response = await serveAppPageSegmentPrefetch(
      pageOptions({ isrGet, revalidateSeconds: 60, expireSeconds: 300 }),
      "/blog/$d$slug",
      { isDraftMode: false, renderPage: vi.fn() },
    );
    expect(response?.headers.get("cache-control")).toContain("s-maxage=60");
    expect(response?.headers.get("x-nextjs-cache")).toBe("HIT");
  });

  it("serves a stale entry's segment and has the page's read schedule its regeneration", async () => {
    const isrGet = vi.fn(async () => ({
      isStale: true,
      value: {
        cacheControl: { revalidate: 60, expire: 300 },
        value: {
          kind: "APP_PAGE",
          html: "",
          rscData: new ArrayBuffer(0),
          segmentData: { "/blog/$d$slug": new TextEncoder().encode("stale").buffer },
        },
      },
    }));
    const renderPage = vi.fn(async () => new Response("stale page"));
    const response = await serveAppPageSegmentPrefetch(
      pageOptions({ isrGet, revalidateSeconds: 60, expireSeconds: 300 }),
      "/blog/$d$slug",
      { isDraftMode: false, renderPage },
    );
    expect(renderPage).toHaveBeenCalledTimes(1);
    expect(await response?.text()).toBe("stale");
    expect(response?.headers.get("x-nextjs-cache")).toBe("STALE");
  });

  it("leaves a draft mode request to the ordinary prefetch render", async () => {
    const isrGet = vi.fn(async () => null);
    const response = await serveAppPageSegmentPrefetch(pageOptions({ isrGet }), "/blog/$d$slug", {
      isDraftMode: true,
      renderPage: vi.fn(),
    });
    expect(response).toBeNull();
    expect(isrGet).not.toHaveBeenCalled();
  });

  it("reuses the entry write's split for a page rendered on demand", async () => {
    // No prerender is given, so a second split here would have nothing to
    // encode with: the body can only come from the write's.
    const renderPage = vi.fn(
      async (sink?: { arm(write: Promise<unknown>): void; settle(data: unknown): void }) => {
        let finishWrite!: () => void;
        sink?.arm(new Promise<void>((resolve) => (finishWrite = resolve)));
        sink?.settle({ "/blog/$d$slug": new TextEncoder().encode("from the write").buffer });
        finishWrite();
        return new Response("payload", { headers: { "cache-control": "s-maxage=60" } });
      },
    );
    const response = await serveAppPageSegmentPrefetch(pageOptions(), "/blog/$d$slug", {
      isDraftMode: false,
      renderPage,
    });
    expect(await response?.text()).toBe("from the write");
    expect(response?.headers.get("cache-control")).toContain("s-maxage=60");
  });

  // Next.js's legacy prerender stores its whole flight data as `/_full`
  // (app-render.tsx:10310, collect-segment-data.tsx:326-327, v16.4.6), and
  // app-page-runtime.ts:2121-2160 serves any key the entry holds.
  it("serves /_full of a page without Cache Components from its RSC entry's payload", async () => {
    const isrGet = vi.fn(async () => ({
      isStale: false,
      value: {
        value: {
          kind: "APP_PAGE",
          html: "",
          rscData: new TextEncoder().encode("whole payload").buffer,
          segmentData: { "/blog/$d$slug": new ArrayBuffer(1) },
        },
      },
    }));
    const renderPage = vi.fn();
    const response = await serveAppPageSegmentPrefetch(pageOptions({ isrGet }), "/_full", {
      isDraftMode: false,
      renderPage,
    });
    expect(response?.status).toBe(200);
    expect(response?.headers.get("x-nextjs-postponed")).toBe("2");
    expect(await response?.text()).toBe("whole payload");
    expect(renderPage).not.toHaveBeenCalled();
  });
  // A store that keeps each segment apart (Static Assets) returns the entry
  // without its segment map; the one segment asked for is read on its own.
  it("reads a segment stored apart from the entry with getSegment", async () => {
    const isrGet = vi.fn(async () => ({
      isStale: false,
      value: {
        value: {
          kind: "APP_PAGE",
          html: "",
          rscData: new ArrayBuffer(0),
          segmentDataStoredApart: true,
        },
      },
    }));
    const isrGetSegment = vi.fn(async (_key: string, segmentKey: string) =>
      segmentKey === "/blog/$d$slug" ? new TextEncoder().encode("apart").buffer : null,
    );
    const options = pageOptions({ isrGet, isrGetSegment });

    const hit = await serveAppPageSegmentPrefetch(options, "/blog/$d$slug", {
      isDraftMode: false,
      renderPage: vi.fn(),
    });
    expect(isrGetSegment).toHaveBeenCalledWith("app:rsc:/blog/hello", "/blog/$d$slug");
    expect(await hit?.text()).toBe("apart");

    const miss = await serveAppPageSegmentPrefetch(options, "/blog/$d$slug/__PAGE__", {
      isDraftMode: false,
      renderPage: vi.fn(),
    });
    expect(miss?.status).toBe(404);
  });
  function storedApartEntry() {
    return vi.fn(async () => ({
      isStale: false,
      value: {
        cacheControl: { revalidate: 60, expire: 300 },
        value: {
          kind: "APP_PAGE",
          html: "",
          rscData: new TextEncoder().encode("whole payload").buffer,
          segmentDataStoredApart: true,
        },
      },
    }));
  }

  // Next.js treats a segment it fails to load as one it has no prefetch for
  // (file-system-cache.ts:309-314, then app-page-runtime.ts:2163-2175).
  it("answers a failed read of a segment stored apart as an uncached miss, without a split", async () => {
    const isrGetSegment = vi.fn(async () => {
      throw new Error("asset fetch failed");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const prerenderToReadableStream = vi.fn();
    try {
      const response = await serveAppPageSegmentPrefetch(
        pageOptions({
          isrGet: storedApartEntry(),
          isrGetSegment,
          prerenderToReadableStream,
          revalidateSeconds: 60,
          expireSeconds: 300,
        }),
        "/blog/$d$slug",
        { isDraftMode: false, renderPage: vi.fn() },
      );
      expect(response?.status).toBe(404);
      expect(response?.headers.get("cache-control")).not.toContain("s-maxage");
      expect(prerenderToReadableStream).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("serves /_full of an entry stored apart from its payload without a segment read", async () => {
    const isrGetSegment = vi.fn(async () => null);
    const response = await serveAppPageSegmentPrefetch(
      pageOptions({ isrGet: storedApartEntry(), isrGetSegment }),
      "/_full",
      { isDraftMode: false, renderPage: vi.fn() },
    );
    expect(await response?.text()).toBe("whole payload");
    expect(isrGetSegment).not.toHaveBeenCalled();
  });

  it("serves an empty segment stored apart as a hit", async () => {
    const response = await serveAppPageSegmentPrefetch(
      pageOptions({
        isrGet: storedApartEntry(),
        isrGetSegment: vi.fn(async () => new ArrayBuffer(0)),
      }),
      "/blog/$d$slug",
      { isDraftMode: false, renderPage: vi.fn() },
    );
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe("");
  });
});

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

  it("answers /_full of a page without Cache Components with a 404, as Next.js stores none", async () => {
    const response = await serveAppPageSegmentPrefetch(pageOptions(), "/_full", {
      isDraftMode: false,
      renderPage: vi.fn(),
    });
    expect(response?.status).toBe(404);
  });
});

import { describe, expect, it, vi } from "vite-plus/test";
import {
  _getResumeDataCacheSeed,
  _runWithCacheState,
} from "../packages/vinext/src/shims/cache-request-state.js";
import { formatAppPprShellState } from "../packages/vinext/src/server/app-ppr-fallback-shell.js";
import type { ISRCacheEntry } from "../packages/vinext/src/server/isr-cache.js";

// Next.js treats a runtime prefetch (`Next-Router-Prefetch: 2` or `3`) as a
// dynamic RSC request, so it resumes from the page's stored postponed state
// and the runtime prerender fills its caches from that resume data cache
// (build/templates/app-page-runtime.ts:1470-1510 and
// server/app-render/app-render.tsx:1533-1538, v16.4.6). The prefetch then shows
// the "use cache" values of the shell's HTML (test/e2e/app-dir/segment-cache/
// prefetch-runtime, "cache values are consistent across HTML shell and runtime
// requests").

const seedAtRender = vi.hoisted(() => ({ seen: [] as unknown[] }));

vi.mock("../packages/vinext/src/server/app-page-dispatch.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../packages/vinext/src/server/app-page-dispatch.js")>();
  return {
    ...actual,
    renderAppPageStaticShell: vi.fn(async () => {
      const { _getResumeDataCacheSeed: readSeed } =
        await import("../packages/vinext/src/shims/cache-request-state.js");
      seedAtRender.seen.push(readSeed()?.cache.get("cached-timestamp")?.body ?? null);
      return {
        hasRuntimeDataAccess: true,
        isPartial: true,
        response: new Response("0:{}\n", { status: 200 }),
        varyParams: null,
      };
    }),
  };
});

const { serveAppPageRuntimePrefetch } =
  await import("../packages/vinext/src/server/app-page-static-shell-prefetch.js");

const SHELL_MARKER = "<!--vinext-ppr-dynamic-fallback-shell-->";

function ownShell(): ISRCacheEntry {
  return {
    isStale: false,
    value: {
      lastModified: 1,
      value: {
        kind: "APP_PAGE",
        html: `<html></html>${SHELL_MARKER}`,
        rscData: undefined,
        headers: undefined,
        postponed: formatAppPprShellState({
          prelude: true,
          postponed: null,
          resumeDataCache: JSON.stringify({
            cache: {
              "cached-timestamp": {
                body: "from-the-shell",
                cacheControl: { revalidate: 900, expire: 4294967294, stale: 300 },
                tags: [],
                timestamp: 1,
              },
            },
            fetch: {},
          }),
          generated: null,
        }),
        status: 200,
      },
    },
  } as ISRCacheEntry;
}

function runtimePrefetchOptions(cached: ISRCacheEntry | null) {
  return {
    cleanPathname: "/cache-from-rdc",
    dynamicConfig: undefined,
    interceptionContext: null,
    isProduction: true,
    isrGet: vi.fn(async () => cached),
    isrHtmlKey: (pathname: string) => `html:${pathname}`,
    isrRscKey: (pathname: string) => `rsc:${pathname}`,
    middlewareContext: { headers: null, status: null },
    params: {},
    pprRuntime: {},
    request: new Request("http://localhost/cache-from-rdc", { headers: { RSC: "1" } }),
    route: { layouts: [], params: [], pattern: "/cache-from-rdc" },
  } as unknown as Parameters<typeof serveAppPageRuntimePrefetch>[0];
}

describe("serveAppPageRuntimePrefetch resume data cache", () => {
  it("renders with the values the page's own shell was built with", async () => {
    seedAtRender.seen.length = 0;
    const response = await _runWithCacheState(() =>
      serveAppPageRuntimePrefetch(runtimePrefetchOptions(ownShell()), false, "prefetch"),
    );
    expect(response?.status).toBe(200);
    expect(seedAtRender.seen).toEqual(["from-the-shell"]);
  });

  it("renders without a seed when the page has no shell", async () => {
    seedAtRender.seen.length = 0;
    const seed = await _runWithCacheState(async () => {
      await serveAppPageRuntimePrefetch(runtimePrefetchOptions(null), false, "shell");
      return _getResumeDataCacheSeed();
    });
    expect(seedAtRender.seen).toEqual([null]);
    expect(seed).toBeNull();
  });
});

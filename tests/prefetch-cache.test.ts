/**
 * Prefetch cache eviction tests.
 *
 * Verifies that prefetchRscResponse() sweeps expired entries before
 * falling back to FIFO eviction, preventing expired entries from wasting
 * cache slots on link-heavy pages.
 *
 * The navigation module computes `isServer = typeof window === "undefined"`
 * at load time, so we must set globalThis.window BEFORE importing it via
 * vi.resetModules() + dynamic import().
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vite-plus/test";
import { AppElementsWire } from "../packages/vinext/src/server/app-elements.js";
import {
  createRscRequestUrl,
  VINEXT_RSC_COMPATIBILITY_ID_HEADER,
} from "../packages/vinext/src/server/app-rsc-cache-busting.js";
import {
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  NEXT_ROUTER_STALE_TIME_HEADER,
  VINEXT_DYNAMIC_STALE_TIME_HEADER,
  VINEXT_RSC_COMPLETION_METADATA_HEADER,
  VINEXT_STALE_TIME_PENDING_HEADER,
  VINEXT_MOUNTED_SLOTS_HEADER,
  VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
  VINEXT_RSC_REDIRECT_HEADER,
  VINEXT_RSC_REDIRECT_TYPE_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { appendRscCompletionMetadata } from "../packages/vinext/src/server/rsc-completion-metadata.js";
import {
  NEXT_ROUTER_STATE_TREE_HEADER,
  VINEXT_INTERCEPTION_CONTEXT_HEADER,
} from "../packages/vinext/src/server/app-rsc-vary.js";
import { decodeBrowserRouteManifest } from "../packages/vinext/src/routing/browser-route-manifest.js";
import type {
  CachedRscResponse,
  PrefetchCacheEntry,
} from "../packages/vinext/src/shims/app-router-navigation.js";

type Navigation = typeof import("../packages/vinext/src/shims/app-router-navigation.js");
let consumePrefetchResponse: Navigation["consumePrefetchResponse"];
let getPrefetchCache: Navigation["getPrefetchCache"];
let getPrefetchedUrls: Navigation["getPrefetchedUrls"];
let getCurrentInterceptionContext: Navigation["getCurrentInterceptionContext"];
let MAX_PREFETCH_CACHE_SIZE: Navigation["MAX_PREFETCH_CACHE_SIZE"];
let PREFETCH_CACHE_TTL: Navigation["PREFETCH_CACHE_TTL"];
let DYNAMIC_NAVIGATION_CACHE_TTL: Navigation["DYNAMIC_NAVIGATION_CACHE_TTL"];
let snapshotRscResponse: Navigation["snapshotRscResponse"];
let restoreRscResponse: Navigation["restoreRscResponse"];
let resolveCachedRscResponseTtlMs: Navigation["resolveCachedRscResponseTtlMs"];
let prefetchRscResponse: Navigation["prefetchRscResponse"];
let invalidatePrefetchCache: Navigation["invalidatePrefetchCache"];
let invalidateDynamicPrefetchCache: Navigation["invalidateDynamicPrefetchCache"];
let disableNavigationResponsePrefetchCacheReuse: Navigation["disableNavigationResponsePrefetchCacheReuse"];
let hasPrefetchCacheEntryForNavigation: Navigation["hasPrefetchCacheEntryForNavigation"];
let hasSearchAgnosticPrefetchShellForRoute: Navigation["hasSearchAgnosticPrefetchShellForRoute"];
let peekPrefetchResponseForNavigation: Navigation["peekPrefetchResponseForNavigation"];
let peekStaticShellPrefetchForNavigation: Navigation["peekStaticShellPrefetchForNavigation"];
let appRouterInstance: Navigation["appRouterInstance"];
let consumePrefetchResponseForNavigation: Navigation["consumePrefetchResponseForNavigation"];
let seedPrefetchResponseSnapshot: Navigation["seedPrefetchResponseSnapshot"];
let createAppPrefetchRequestHeaders: Navigation["createAppPrefetchRequestHeaders"];

beforeEach(async () => {
  // Set window BEFORE importing so isServer evaluates to false
  (globalThis as any).window = {
    __VINEXT_RSC_PREFETCH_CACHE__: new Map(),
    __VINEXT_RSC_PREFETCHED_URLS__: new Set(),
    location: {
      origin: "http://localhost",
      pathname: "/",
      search: "",
      hash: "",
      href: "http://localhost/",
    },
    navigator: { userAgent: "Mozilla/5.0" },
    addEventListener: () => {},
    history: { pushState: () => {}, replaceState: () => {}, state: null },
    dispatchEvent: () => {},
  };
  vi.resetModules();
  const nav = await import("../packages/vinext/src/shims/app-router-navigation.js");
  consumePrefetchResponse = nav.consumePrefetchResponse;
  getPrefetchCache = nav.getPrefetchCache;
  getPrefetchedUrls = nav.getPrefetchedUrls;
  getCurrentInterceptionContext = nav.getCurrentInterceptionContext;
  MAX_PREFETCH_CACHE_SIZE = nav.MAX_PREFETCH_CACHE_SIZE;
  PREFETCH_CACHE_TTL = nav.PREFETCH_CACHE_TTL;
  DYNAMIC_NAVIGATION_CACHE_TTL = nav.DYNAMIC_NAVIGATION_CACHE_TTL;
  snapshotRscResponse = nav.snapshotRscResponse;
  restoreRscResponse = nav.restoreRscResponse;
  resolveCachedRscResponseTtlMs = nav.resolveCachedRscResponseTtlMs;
  prefetchRscResponse = nav.prefetchRscResponse;
  invalidatePrefetchCache = nav.invalidatePrefetchCache;
  invalidateDynamicPrefetchCache = nav.invalidateDynamicPrefetchCache;
  disableNavigationResponsePrefetchCacheReuse = nav.disableNavigationResponsePrefetchCacheReuse;
  hasPrefetchCacheEntryForNavigation = nav.hasPrefetchCacheEntryForNavigation;
  hasSearchAgnosticPrefetchShellForRoute = nav.hasSearchAgnosticPrefetchShellForRoute;
  peekPrefetchResponseForNavigation = nav.peekPrefetchResponseForNavigation;
  peekStaticShellPrefetchForNavigation = nav.peekStaticShellPrefetchForNavigation;
  appRouterInstance = nav.appRouterInstance;
  consumePrefetchResponseForNavigation = nav.consumePrefetchResponseForNavigation;
  seedPrefetchResponseSnapshot = nav.seedPrefetchResponseSnapshot;
  createAppPrefetchRequestHeaders = nav.createAppPrefetchRequestHeaders;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete (globalThis as any).window;
  delete (globalThis as any).fetch;
});

/** Helper: fill cache with `count` entries at a given timestamp. */
function fillCache(
  count: number,
  timestamp: number,
  keyPrefix = "/page-",
  bytesPerEntry = 1,
): void {
  const cache = getPrefetchCache();
  const prefetched = getPrefetchedUrls();
  for (let i = 0; i < count; i++) {
    const key = `${keyPrefix}${i}.rsc`;
    const buffer = new ArrayBuffer(bytesPerEntry);
    cache.set(key, {
      snapshot: {
        buffer,
        contentType: "text/x-component",
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: key,
      },
      outcome: "cache-seeded",
      timestamp,
    });
    prefetched.add(key);
  }
}

function createDeferredResponse(): {
  promise: Promise<Response>;
  resolve: (response: Response) => void;
} {
  let resolve: (response: Response) => void = () => {
    throw new Error("Deferred response was not initialized");
  };
  const promise = new Promise<Response>((resolveInner) => {
    resolve = resolveInner;
  });
  return { promise, resolve };
}

function toRscUrlString(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

async function waitForPrefetchSetup(isReady: () => boolean = () => true): Promise<void> {
  const deadline = Date.now() + 1_000;

  do {
    await Promise.resolve();
    if (isReady()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  } while (Date.now() < deadline);
}

/** Drain enough macrotasks for a prefetch setup closure to run to completion. */
async function settlePrefetchSetup(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("prefetch cache eviction", () => {
  it("router.prefetch does not fetch for a bot user agent", async () => {
    const fetch = vi.fn();
    (globalThis as any).fetch = fetch;
    (globalThis as any).window.navigator.userAgent =
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

    appRouterInstance.prefetch("/dashboard");
    await waitForPrefetchSetup();

    expect(fetch).not.toHaveBeenCalled();
    expect(getPrefetchedUrls().size).toBe(0);
  });

  it("router.prefetch ignores external absolute URLs", async () => {
    const fetch = vi.fn();
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("https://external.example/dashboard");
    await waitForPrefetchSetup();

    expect(fetch).not.toHaveBeenCalled();
    expect(getPrefetchedUrls().size).toBe(0);
  });

  it("router.prefetch normalizes same-origin absolute URLs before caching", async () => {
    let fetchedUrl: unknown;
    const fetch = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      fetchedUrl = input;
      return new Response("flight", { headers: { "content-type": "text/x-component" } });
    });
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("http://localhost/dashboard?tab=1");
    await waitForPrefetchSetup(() => fetch.mock.calls.length > 0);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetchedUrl).toMatch(/^\/dashboard\?tab=1&_rsc(?:=.+)?$/);
    expect(getPrefetchedUrls().has(AppElementsWire.encodeCacheKey(String(fetchedUrl), null))).toBe(
      true,
    );
  });

  it("full router.prefetch uses the contextual trailing-slash path", async () => {
    vi.stubEnv("__VINEXT_TRAILING_SLASH", "true");
    vi.resetModules();
    const navigation = await import("../packages/vinext/src/shims/app-router-navigation.js");
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    const navigate = vi.fn(async (_href: string) => {});
    (globalThis as any).fetch = fetch;
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: { navigate },
    };

    navigation.appRouterInstance.prefetch("/dashboard", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    navigation.appRouterInstance.push("/dashboard");
    await waitForPrefetchSetup(() => navigate.mock.calls.length === 1);

    expect(toRscUrlString(fetch.mock.calls[0]![0])).toMatch(/^\/dashboard\/\?_rsc=.+$/);
    expect(navigate.mock.calls[0]?.[0]).toBe("/dashboard/");
    const headers = new Headers(fetch.mock.calls[0]![1]?.headers);
    expect(headers.get("rsc")).toBe("1");
    expect(headers.get("next-router-state-tree")).toBeNull();
    expect(headers.get("next-router-prefetch")).toBeNull();
  });

  // Ported from Next.js prefetchRoute: "prefetch" and "navigation" are full
  // stages; without Partial Prefetching "navigation" is the same as "full".
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/prefetch.ts
  it.each(["prefetch", "navigation"] as const)(
    "router.prefetch kind %s issues a full prefetch",
    async (kind) => {
      vi.stubEnv("__VINEXT_TRAILING_SLASH", "true");
      vi.resetModules();
      const navigation = await import("../packages/vinext/src/shims/app-router-navigation.js");
      const fetch = vi.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response("flight", { headers: { "content-type": "text/x-component" } }),
      );
      const navigate = vi.fn(async (_href: string) => {});
      (globalThis as any).fetch = fetch;
      (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
        bootstrap: { routeManifest: null, rsc: undefined },
        functions: { navigate },
      };

      navigation.appRouterInstance.prefetch("/dashboard", { kind });
      await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
      navigation.appRouterInstance.push("/dashboard");
      await waitForPrefetchSetup(() => navigate.mock.calls.length === 1);

      expect(toRscUrlString(fetch.mock.calls[0]![0])).toMatch(/^\/dashboard\/\?_rsc=.+$/);
      expect(navigate.mock.calls[0]?.[0]).toBe("/dashboard/");
      const headers = new Headers(fetch.mock.calls[0]![1]?.headers);
      expect(headers.get("rsc")).toBe("1");
      expect(headers.get("next-router-state-tree")).toBeNull();
      expect(headers.get("next-router-prefetch")).toBeNull();
    },
  );

  it("uses the same contextual basePath root for router.prefetch and router.push", async () => {
    vi.stubEnv("__NEXT_ROUTER_BASEPATH", "/docs");
    vi.stubEnv("__VINEXT_TRAILING_SLASH", "false");
    vi.resetModules();
    const navigation = await import("../packages/vinext/src/shims/app-router-navigation.js");
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    const navigate = vi.fn(async (_href: string) => {});
    (globalThis as any).fetch = fetch;
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: { navigate },
    };

    navigation.appRouterInstance.prefetch("/", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    navigation.appRouterInstance.push("/");
    await waitForPrefetchSetup(() => navigate.mock.calls.length === 1);

    expect(toRscUrlString(fetch.mock.calls[0]![0])).toMatch(/^\/docs\?_rsc=.+$/);
    expect(navigate.mock.calls[0]?.[0]).toBe("/docs");
  });

  it("automatic router.prefetch sends a contextual loading-shell request", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: true,
        patternParts: ["dashboard"],
        isDynamic: false,
      },
    ];
    vi.resetModules();
    const navigation = await import("../packages/vinext/src/shims/app-router-navigation.js");
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: { navigate: vi.fn() },
    };

    navigation.appRouterInstance.prefetch("/dashboard");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);

    expect(toRscUrlString(fetch.mock.calls[0]![0])).toMatch(/^\/dashboard\?_rsc=.+$/);
    const headers = new Headers(fetch.mock.calls[0]![1]?.headers);
    expect(headers.get("next-router-prefetch")).toBe("1");
    expect(headers.get("next-router-segment-prefetch")).toBe("1");
    expect(headers.get("x-vinext-rsc-render-mode")).toBe("prefetch-loading-shell");
  });

  it("automatic router.prefetch never renders the page of a dynamically rendered route", async () => {
    // Next.js's automatic prefetch of a route it renders dynamically sends only
    // the route tree when there is no loading boundary, search params or not.
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: false,
        patternParts: ["dashboard"],
        isDynamic: false,
        rendersDynamically: true,
      },
    ];
    vi.resetModules();
    const navigation = await import("../packages/vinext/src/shims/app-router-navigation.js");
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: { navigate: vi.fn() },
    };

    navigation.appRouterInstance.prefetch("/dashboard");
    navigation.appRouterInstance.prefetch("/dashboard?tab=usage");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 2);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(navigation.getPrefetchCache().size).toBe(2);
    for (const [, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("next-router-prefetch")).toBe("1");
      expect(headers.get("x-vinext-rsc-render-mode")).toBe("prefetch-loading-shell");
    }
    for (const entry of navigation.getPrefetchCache().values()) {
      expect(entry.cacheForNavigation).toBe(false);
    }
  });

  it("router.prefetch keeps a full prefetch whose page rendered dynamically for the static window", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ];
    vi.resetModules();
    const navigation = await import("../packages/vinext/src/shims/app-router-navigation.js");
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "0",
          },
        }),
    );
    (globalThis as any).fetch = fetch;
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: { navigate: vi.fn() },
    };

    navigation.appRouterInstance.prefetch("/dashboard");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    const cacheKey = AppElementsWire.encodeCacheKey(toRscUrlString(fetch.mock.calls[0]![0]), null);
    await waitForPrefetchSetup(
      () => navigation.getPrefetchCache().get(cacheKey)?.outcome === "cache-seeded",
    );
    expect(navigation.getPrefetchCache().get(cacheKey)).toMatchObject({
      cacheForNavigation: false,
      outcome: "cache-seeded",
    });

    navigation.appRouterInstance.prefetch("/dashboard");
    await settlePrefetchSetup();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("router.prefetch kind full that joins a pending automatic prefetch keeps it reusable", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ];
    vi.resetModules();
    const navigation = await import("../packages/vinext/src/shims/app-router-navigation.js");
    let respond!: () => void;
    const fetch = vi.fn(
      (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          respond = () =>
            resolve(
              new Response("flight", {
                headers: {
                  "content-type": "text/x-component",
                  [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "0",
                },
              }),
            );
        }),
    );
    (globalThis as any).fetch = fetch;
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: { navigate: vi.fn() },
    };

    navigation.appRouterInstance.prefetch("/dashboard");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    navigation.appRouterInstance.prefetch("/dashboard", { kind: "full" });
    await settlePrefetchSetup();
    expect(fetch).toHaveBeenCalledTimes(1);

    respond();
    const cacheKey = AppElementsWire.encodeCacheKey(toRscUrlString(fetch.mock.calls[0]![0]), null);
    await waitForPrefetchSetup(
      () => navigation.getPrefetchCache().get(cacheKey)?.outcome === "cache-seeded",
    );
    expect(navigation.getPrefetchCache().get(cacheKey)?.cacheForNavigation).toBe(true);
  });

  it("router.prefetch kind full reads a recent navigation's visited response instead of fetching", async () => {
    // Ported from Next.js: test/e2e/app-dir/segment-cache/force-stale/force-stale.test.ts
    // ("during a "full" prefetch, read from bfcache before issuing new prefetch request")
    vi.resetModules();
    const navigation = await import("../packages/vinext/src/shims/app-router-navigation.js");
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("fresh", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    const visitedResponse = {
      buffer: new TextEncoder().encode("visited").buffer,
      contentType: "text/x-component",
      dynamicStaleTimeSeconds: 0,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: "/dynamic.rsc",
    };
    let navigatedAt = now - navigation.PREFETCH_CACHE_TTL;
    const readVisitedResponseForFullPrefetch = vi.fn(() => ({
      navigatedAt,
      response: visitedResponse,
    }));
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: { navigate: vi.fn(), readVisitedResponseForFullPrefetch },
    };

    // Past the static stale time of the navigation: fetch as usual.
    navigation.appRouterInstance.prefetch("/dynamic", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    expect(fetch).toHaveBeenCalledTimes(1);
    navigation.invalidatePrefetchCache();

    // Within it, the visited response fulfills the prefetch, even though its
    // dynamic stale time of zero rules out a navigation reuse.
    navigatedAt = now - navigation.PREFETCH_CACHE_TTL + 1;
    navigation.appRouterInstance.prefetch("/dynamic", { kind: "full" });
    await settlePrefetchSetup();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(readVisitedResponseForFullPrefetch).toHaveBeenCalledTimes(2);
    const consumed = navigation.consumePrefetchResponse(
      toRscUrlString(fetch.mock.calls[0]![0]),
      null,
      null,
    );
    expect(consumed).not.toBeNull();
    expect(consumed?.expiresAt).toBe(navigatedAt + navigation.PREFETCH_CACHE_TTL);
    await expect(navigation.restoreRscResponse(consumed!).text()).resolves.toBe("visited");
  });

  it("router.prefetch skips a URL a navigation would serve from its visited response", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/optimistic-route-cache-keying-regression/optimistic-route-cache-keying-regression.test.ts
    vi.resetModules();
    const navigation = await import("../packages/vinext/src/shims/app-router-navigation.js");
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("fresh", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    let navigationFreshUntil: number | null = now + 1_000;
    const readVisitedResponseForFullPrefetch = vi.fn(() => ({
      navigatedAt: now,
      navigationFreshUntil,
      response: {
        buffer: new TextEncoder().encode("visited").buffer,
        contentType: "text/x-component",
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: "/dynamic.rsc",
      },
    }));
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: { navigate: vi.fn(), readVisitedResponseForFullPrefetch },
    };

    const onInvalidate = vi.fn();
    navigation.appRouterInstance.prefetch("/dynamic", { onInvalidate });
    await vi.waitFor(() => expect(readVisitedResponseForFullPrefetch).toHaveBeenCalledTimes(1));
    expect(fetch).not.toHaveBeenCalled();

    // Its subscriber hears when a navigation stops reusing the response.
    expect(onInvalidate).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onInvalidate).toHaveBeenCalledTimes(1), { timeout: 3_000 });

    // Or when the visited responses are cleared, such as by a Server Action's
    // dynamic revalidation, and only then.
    navigationFreshUntil = now + 500;
    const onClearedInvalidate = vi.fn();
    navigation.appRouterInstance.prefetch("/dynamic", { onInvalidate: onClearedInvalidate });
    await vi.waitFor(() => expect(readVisitedResponseForFullPrefetch).toHaveBeenCalledTimes(2));
    navigation.invalidateVisitedResponsePrefetches();
    expect(onClearedInvalidate).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(onClearedInvalidate).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();

    // Once a navigation wouldn't reuse it, the prefetch fetches.
    navigationFreshUntil = null;
    navigation.appRouterInstance.prefetch("/dynamic");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("router.prefetch kind full fetches when the byte budget evicts the visited response it seeded", async () => {
    vi.resetModules();
    const navigation = await import("../packages/vinext/src/shims/app-router-navigation.js");
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("fresh", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    const readVisitedResponseForFullPrefetch = vi.fn(() => ({
      navigatedAt: now,
      response: {
        buffer: new ArrayBuffer(navigation.MAX_PREFETCH_CACHE_SIZE + 1024 * 1024),
        contentType: "text/x-component",
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: "/dynamic.rsc",
      },
    }));
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: { navigate: vi.fn(), readVisitedResponseForFullPrefetch },
    };

    navigation.appRouterInstance.prefetch("/dynamic", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    expect(readVisitedResponseForFullPrefetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("router.prefetch waits for the route manifest and resolves interception from the call-time URL", async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    const location = (globalThis as any).window.location;
    location.pathname = "/feed";
    location.href = "http://localhost/feed";
    let loaded = false;
    let releaseManifest!: () => void;
    const manifestLoad = new Promise<void>((resolve) => {
      releaseManifest = resolve;
    }).then(() => {
      runtime.bootstrap.routeManifest = decodeBrowserRouteManifest({
        graphVersion: "graph:test",
        routes: [],
        layouts: [],
        slotBindings: [],
        interceptions: [
          {
            id: "interception:slot:modal:/feed->/photos/:id",
            ownerLayoutId: "layout:/feed",
            slotId: "slot:modal:/feed",
            sourcePatternParts: ["feed"],
            targetPatternParts: ["photos", ":id"],
            targetRouteId: "route:/photos/:id",
          },
        ],
        interceptionsBySlotId: [],
        rootBoundaries: [],
      });
      loaded = true;
      return true;
    });
    const runtime = {
      bootstrap: { routeManifest: null as unknown, rsc: undefined },
      functions: { navigate: vi.fn(), loadRouteManifest: () => (loaded ? null : manifestLoad) },
    };
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = runtime;

    appRouterInstance.prefetch("/photos/42", { kind: "full" });
    location.pathname = "/elsewhere";
    location.href = "http://localhost/elsewhere";
    await settlePrefetchSetup();
    expect(fetch).not.toHaveBeenCalled();

    releaseManifest();
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    const headers = new Headers(fetch.mock.calls[0]![1]?.headers);
    expect(headers.get(VINEXT_INTERCEPTION_CONTEXT_HEADER)).toBe("/feed");
  });

  // Before the manifest loads, an entry's kept source rides on every
  // prefetch. Once it shows nothing intercepts the target, the prefetch goes
  // without it, so shared caches can answer it.
  it("router.prefetch drops a kept source once the route manifest shows nothing intercepts the target", async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    const location = (globalThis as any).window.location;
    location.pathname = "/photos/1";
    location.href = "http://localhost/photos/1";
    let loaded = false;
    let releaseManifest!: () => void;
    const manifestLoad = new Promise<void>((resolve) => {
      releaseManifest = resolve;
    }).then(() => {
      runtime.bootstrap.routeManifest = decodeBrowserRouteManifest({
        graphVersion: "graph:test",
        routes: [],
        layouts: [],
        slotBindings: [],
        interceptions: [
          {
            id: "interception:slot:modal:/feed->/photos/:id",
            ownerLayoutId: "layout:/feed",
            slotId: "slot:modal:/feed",
            sourcePatternParts: ["feed"],
            targetPatternParts: ["photos", ":id"],
            targetRouteId: "route:/photos/:id",
          },
        ],
        interceptionsBySlotId: [],
        rootBoundaries: [],
      });
      loaded = true;
      return true;
    });
    const runtime = {
      bootstrap: { routeManifest: null as unknown, rsc: undefined },
      functions: {
        getPrefetchRouterState: () => ({
          pathAndSearch: "/photos/1",
          routeId: "route:/photos/1",
          routeMiss: false,
          sourceInterceptionContext: "/feed",
        }),
        loadRouteManifest: () => (loaded ? null : manifestLoad),
        navigate: vi.fn(),
      },
    };
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = runtime;

    appRouterInstance.prefetch("/about", { kind: "full" });
    await settlePrefetchSetup();
    expect(fetch).not.toHaveBeenCalled();

    releaseManifest();
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    expect(
      new Headers(fetch.mock.calls[0]![1]?.headers).get(VINEXT_INTERCEPTION_CONTEXT_HEADER),
    ).toBeNull();
  });

  it("router.prefetch sends no interception context from an unmatched URL's not-found page", async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    const location = (globalThis as any).window.location;
    location.pathname = "/feed/missing";
    location.href = "http://localhost/feed/missing";
    let routeMiss = true;
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: {
        routeManifest: decodeBrowserRouteManifest({
          graphVersion: "graph:test",
          routes: [],
          layouts: [],
          slotBindings: [],
          interceptions: [
            {
              id: "interception:slot:modal:/feed->/photos/:id",
              ownerLayoutId: "layout:/feed",
              slotId: "slot:modal:/feed",
              sourcePatternParts: ["feed"],
              targetPatternParts: ["photos", ":id"],
              targetRouteId: "route:/photos/:id",
            },
          ],
          interceptionsBySlotId: [],
          rootBoundaries: [],
        }),
        rsc: undefined,
      },
      functions: {
        getPrefetchRouterState: () => ({
          pathAndSearch: "/feed/missing",
          routeId: "route:/feed/missing",
          routeMiss,
        }),
        navigate: vi.fn(),
      },
    };

    appRouterInstance.prefetch("/photos/42", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    const headers = new Headers(fetch.mock.calls[0]![1]?.headers);
    expect(headers.get(VINEXT_INTERCEPTION_CONTEXT_HEADER)).toBeNull();
    expect(JSON.parse(decodeURIComponent(headers.get(NEXT_ROUTER_STATE_TREE_HEADER)!))).toEqual({
      pathAndSearch: "/feed/missing",
      routeId: "route:/feed/missing",
    });

    routeMiss = false;
    appRouterInstance.prefetch("/photos/43", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 2);
    expect(
      new Headers(fetch.mock.calls[1]![1]?.headers).get(VINEXT_INTERCEPTION_CONTEXT_HEADER),
    ).toBe("/feed/missing");
  });

  // A navigation to that target loads its document, so its prefetch keeps no
  // context when the root layout has a slot besides `children`.
  it("router.prefetch sends no interception context from a not-found page when the root layout has a slot", async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    const location = (globalThis as any).window.location;
    location.pathname = "/feed/missing";
    location.href = "http://localhost/feed/missing";
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: {
        routeManifest: decodeBrowserRouteManifest({
          graphVersion: "graph:test",
          routes: [],
          layouts: [],
          slotBindings: [
            {
              id: "route:/photos/:id::slot:modal:/",
              ownerLayoutId: "layout:/",
              routeId: "route:/photos/:id",
              routeSegments: null,
              slotId: "slot:modal:/",
              state: "default",
            },
          ],
          interceptions: [
            {
              id: "interception:slot:modal:/:slug->/photos/:id",
              ownerLayoutId: "layout:/:slug",
              slotId: "slot:modal:/:slug",
              sourcePatternParts: [":slug"],
              targetPatternParts: ["photos", ":id"],
              targetRouteId: "route:/photos/:id",
            },
          ],
          interceptionsBySlotId: [],
          rootBoundaries: [],
        }),
        rsc: undefined,
      },
      functions: {
        getPrefetchRouterState: () => ({
          pathAndSearch: "/feed/missing",
          routeId: "route:/feed/missing",
          routeMiss: true,
        }),
        navigate: vi.fn(),
      },
    };

    appRouterInstance.prefetch("/photos/42", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    expect(
      new Headers(fetch.mock.calls[0]![1]?.headers).get(VINEXT_INTERCEPTION_CONTEXT_HEADER),
    ).toBeNull();
  });

  // An intercept opened from an unmatched URL's not-found page keeps
  // /_not-found as its entry's source, which its navigations send, so its
  // prefetches to a target an intercept can match send it too, as Next.js
  // prefetches with the `Next-Url` it navigates with.
  it("router.prefetch sends the source an intercepted entry keeps to targets it can intercept", async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    const location = (globalThis as any).window.location;
    location.pathname = "/photos/1";
    location.href = "http://localhost/photos/1";
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: {
        routeManifest: decodeBrowserRouteManifest({
          graphVersion: "graph:test",
          routes: [],
          layouts: [],
          slotBindings: [],
          interceptions: [
            {
              id: "interception:slot:modal:/->/photos/:id",
              ownerLayoutId: "layout:/",
              slotId: "slot:modal:/",
              sourcePatternParts: [],
              targetPatternParts: ["photos", ":id"],
              targetRouteId: "route:/photos/:id",
            },
            {
              id: "interception:slot:modal:/->/files/:slug+",
              ownerLayoutId: "layout:/",
              slotId: "slot:modal:/",
              sourcePatternParts: [],
              targetPatternParts: ["files", ":slug+"],
              targetRouteId: "route:/files/:slug+",
            },
          ],
          interceptionsBySlotId: [],
          rootBoundaries: [],
        }),
        rsc: undefined,
      },
      functions: {
        getPrefetchRouterState: () => ({
          pathAndSearch: "/photos/1",
          routeId: "route:/photos/1",
          routeMiss: false,
          sourceInterceptionContext: "/_not-found",
        }),
        navigate: vi.fn(),
      },
    };

    appRouterInstance.prefetch("/photos/2", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    const headers = new Headers(fetch.mock.calls[0]![1]?.headers);
    expect(headers.get(VINEXT_INTERCEPTION_CONTEXT_HEADER)).toBe("/_not-found");
    expect(JSON.parse(decodeURIComponent(headers.get(NEXT_ROUTER_STATE_TREE_HEADER)!))).toEqual({
      pathAndSearch: "/photos/1",
      routeId: "route:/photos/1",
    });

    // Nothing intercepts `/about`, so its prefetch stays a plain one that
    // shared caches answer, as Next.js's server drops `Next-Url` there.
    appRouterInstance.prefetch("/about", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 2);
    expect(
      new Headers(fetch.mock.calls[1]![1]?.headers).get(VINEXT_INTERCEPTION_CONTEXT_HEADER),
    ).toBeNull();

    // A middleware rewrite can add the target's missing dynamic segment, so
    // `/photos` keeps the source.
    appRouterInstance.prefetch("/photos", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 3);
    expect(
      new Headers(fetch.mock.calls[2]![1]?.headers).get(VINEXT_INTERCEPTION_CONTEXT_HEADER),
    ).toBe("/_not-found");

    // A rewrite can add a required catch-all's segments as well.
    appRouterInstance.prefetch("/files", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 4);
    expect(
      new Headers(fetch.mock.calls[3]![1]?.headers).get(VINEXT_INTERCEPTION_CONTEXT_HEADER),
    ).toBe("/_not-found");
  });

  // A sibling intercept's tree stops at the interception marker, so Next.js
  // prefetches from the owner's path (`/` at the root), not the target URL. It
  // decides which targets intercept; those prefetch with the source the entry
  // keeps.
  it("router.prefetch intercepts from an intercepting route's own tree path", async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    const location = (globalThis as any).window.location;
    location.pathname = "/photos/1";
    location.href = "http://localhost/photos/1";
    let sourceInterceptionContext: string | null = "/feed";
    let sourcePathname: string | null = "/";
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: {
        routeManifest: decodeBrowserRouteManifest({
          graphVersion: "graph:test",
          routes: [],
          layouts: [],
          slotBindings: [],
          interceptions: [
            {
              id: "interception:slot:modal:/:slug->/about",
              ownerLayoutId: "layout:/:slug",
              slotId: "slot:modal:/:slug",
              sourcePatternParts: [":slug"],
              targetPatternParts: ["about"],
              targetRouteId: "route:/about",
            },
            {
              id: "interception:slot:modal:/->/photos/:id",
              ownerLayoutId: "layout:/",
              slotId: "slot:modal:/",
              sourcePatternParts: [],
              targetPatternParts: ["photos", ":id"],
              targetRouteId: "route:/photos/:id",
            },
          ],
          interceptionsBySlotId: [],
          rootBoundaries: [],
        }),
        rsc: undefined,
      },
      functions: {
        getPrefetchRouterState: () => ({
          pathAndSearch: "/photos/1",
          routeId: "route:/photos/1",
          routeMiss: false,
          sourceInterceptionContext,
          sourcePathname,
        }),
        navigate: vi.fn(),
      },
    };
    const prefetchedContext = async (href: string) => {
      getPrefetchCache().clear();
      const calls = fetch.mock.calls.length;
      appRouterInstance.prefetch(href, { kind: "full" });
      await waitForPrefetchSetup(() => fetch.mock.calls.length === calls + 1);
      return new Headers(fetch.mock.calls[calls]![1]?.headers).get(
        VINEXT_INTERCEPTION_CONTEXT_HEADER,
      );
    };

    // The tree path `/` intercepts no `/about`, which the URL's `[slug]` would.
    expect(await prefetchedContext("/about")).toBeNull();
    expect(await prefetchedContext("/photos/2")).toBe("/feed");

    // A slot intercept sends its source to every target.
    sourcePathname = null;
    expect(await prefetchedContext("/about")).toBe("/feed");

    sourceInterceptionContext = null;
    expect(await prefetchedContext("/about")).toBe("/photos/1");
  });

  it("router.prefetch skips the request when the route manifest fails to load", async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    const loadRouteManifest = vi.fn(() => Promise.resolve(false));
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: { navigate: vi.fn(), loadRouteManifest },
    };

    appRouterInstance.prefetch("/photos/42", { kind: "full" });
    await settlePrefetchSetup();

    expect(loadRouteManifest).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("router.prefetch calls onInvalidate once when the prefetched response is invalidated", async () => {
    let fetchedUrl: unknown;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      fetchedUrl = input;
      return new Response("flight", { headers: { "content-type": "text/x-component" } });
    });
    const onInvalidate = vi.fn();
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/dashboard", { onInvalidate });
    await waitForPrefetchSetup(() => getPrefetchCache().size > 0);

    const cacheKey = AppElementsWire.encodeCacheKey(String(fetchedUrl), null);
    expect(getPrefetchedUrls().has(cacheKey)).toBe(true);

    invalidatePrefetchCache();

    expect(onInvalidate).toHaveBeenCalledTimes(1);
    expect(getPrefetchedUrls().has(cacheKey)).toBe(false);
    expect(getPrefetchCache().has(cacheKey)).toBe(false);

    invalidatePrefetchCache();
    expect(onInvalidate).toHaveBeenCalledTimes(1);
  });

  it("router.prefetch preserves onInvalidate callbacks attached to an already-prefetched URL", async () => {
    const fetch = vi.fn(
      async () => new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    const firstInvalidate = vi.fn();
    const secondInvalidate = vi.fn();
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/dashboard", { onInvalidate: firstInvalidate });
    await waitForPrefetchSetup(() => getPrefetchCache().size > 0);
    appRouterInstance.prefetch("/dashboard", { onInvalidate: secondInvalidate });
    await waitForPrefetchSetup(() => {
      const entry = getPrefetchCache().values().next().value;
      return entry?.onInvalidateCallbacks?.size === 2;
    });

    expect(fetch).toHaveBeenCalledTimes(1);

    invalidatePrefetchCache();

    expect(firstInvalidate).toHaveBeenCalledTimes(1);
    expect(secondInvalidate).toHaveBeenCalledTimes(1);
  });

  it("keeps canonical full and loading-shell entries independent", async () => {
    const fullUrl = "/dashboard?_rsc";
    const loadingUrl = "/dashboard?_rsc=9qLBDIU2NgN178cB";
    const fullInvalidate = vi.fn();
    const loadingInvalidate = vi.fn();

    prefetchRscResponse(
      fullUrl,
      Promise.resolve(new Response("full", { headers: { "content-type": "text/x-component" } })),
      null,
      null,
      { onInvalidate: fullInvalidate },
      { cacheForNavigation: true },
    );
    prefetchRscResponse(
      loadingUrl,
      Promise.resolve(new Response("loading", { headers: { "content-type": "text/x-component" } })),
      null,
      null,
      { onInvalidate: loadingInvalidate },
      { cacheForNavigation: false, optimisticRouteShell: true },
    );
    await waitForPrefetchSetup(
      () =>
        getPrefetchCache().get(fullUrl)?.outcome === "cache-seeded" &&
        getPrefetchCache().get(loadingUrl)?.outcome === "cache-seeded",
    );

    const full = getPrefetchCache().get(fullUrl);
    const loading = getPrefetchCache().get(loadingUrl);
    expect(new TextDecoder().decode(full?.snapshot?.buffer)).toBe("full");
    expect(full?.cacheForNavigation).toBe(true);
    expect(new TextDecoder().decode(loading?.snapshot?.buffer)).toBe("loading");
    expect(loading?.cacheForNavigation).toBe(false);

    invalidatePrefetchCache();
    expect(fullInvalidate).toHaveBeenCalledTimes(1);
    expect(loadingInvalidate).toHaveBeenCalledTimes(1);
  });

  it("demotes completed navigation snapshots without discarding explicit prefetches", () => {
    const cache = getPrefetchCache();
    const prefetched = getPrefetchedUrls();
    const navigationKey = "/departed.rsc";
    const prefetchKey = "/prefetched.rsc";
    const staticKey = "/static.rsc";
    const dynamicKey = "/dynamic.rsc";
    const interceptedKey = "/intercepted.rsc\0/";
    const snapshot = {
      buffer: new TextEncoder().encode("flight").buffer,
      contentType: "text/x-component",
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: navigationKey,
    };

    cache.set(navigationKey, {
      cacheForNavigation: true,
      outcome: "cache-seeded",
      snapshot,
      timestamp: Date.now(),
    });
    cache.set(prefetchKey, {
      cacheForNavigation: true,
      outcome: "cache-seeded",
      prefetchKind: "navigation",
      snapshot: { ...snapshot, url: prefetchKey },
      timestamp: Date.now(),
    });
    cache.set(staticKey, {
      cacheForNavigation: true,
      outcome: "cache-seeded",
      reuseAfterHistoryRestore: true,
      snapshot: { ...snapshot, url: staticKey },
      timestamp: Date.now(),
    });
    cache.set(dynamicKey, {
      cacheForNavigation: true,
      outcome: "cache-seeded",
      reuseAfterHistoryRestore: true,
      snapshot: { ...snapshot, dynamicStaleTimeSeconds: 30, url: dynamicKey },
      timestamp: Date.now(),
    });
    cache.set(interceptedKey, {
      cacheForNavigation: true,
      outcome: "cache-seeded",
      reuseAfterHistoryRestore: true,
      snapshot: { ...snapshot, url: "/intercepted.rsc" },
      timestamp: Date.now(),
    });
    prefetched.add(navigationKey);
    prefetched.add(prefetchKey);
    const pingVisibleLinks = vi.fn();
    Reflect.set(globalThis.window, Symbol.for("vinext.navigationRuntime"), {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: { pingVisibleLinks },
    });

    disableNavigationResponsePrefetchCacheReuse();

    expect(cache.get(navigationKey)?.cacheForNavigation).toBe(false);
    expect(cache.get(prefetchKey)?.cacheForNavigation).toBe(true);
    expect(cache.get(staticKey)?.cacheForNavigation).toBe(true);
    expect(cache.get(dynamicKey)?.cacheForNavigation).toBe(true);
    expect(cache.get(interceptedKey)?.cacheForNavigation).toBe(true);
    expect(prefetched).toEqual(new Set([navigationKey, prefetchKey]));
    expect(pingVisibleLinks).toHaveBeenCalledTimes(1);

    cache.delete(navigationKey);
    pingVisibleLinks.mockClear();
    disableNavigationResponsePrefetchCacheReuse();
    expect(pingVisibleLinks).not.toHaveBeenCalled();
  });

  it("drops only BFCache-equivalent entries for a dynamic-only revalidation", async () => {
    // Next.js: a refresh() Server Action evicts only the BFCache and keeps
    // every prefetch without re-prefetching (server-action-reducer.ts calls
    // invalidateEntirePrefetchCache() only for ActionDidRevalidateStaticAndDynamic).
    vi.useFakeTimers();
    try {
      const queue =
        await import("../packages/vinext/src/shims/internal/app-prefetch-fetch-queue.js");
      let inFlightSignal: AbortSignal | undefined;
      const inFlight = queue.scheduleAppPrefetchFetch((signal) => {
        inFlightSignal = signal;
        return new Promise<Response>(() => {});
      }, "high");
      // A low-priority request the queue already sent keeps its runner but has
      // left the queue.
      let inFlightLowSignal: AbortSignal | undefined;
      const inFlightLow = queue.scheduleAppPrefetchFetch((signal) => {
        inFlightLowSignal = signal;
        return new Promise<Response>(() => {});
      }, "low");
      await Promise.resolve();
      expect(inFlightLowSignal).toBeDefined();
      // The Server Action starts the cooldown first, so a queued request is sent
      // after the revalidation.
      queue.startAppPrefetchRevalidationCooldown();
      const queued = queue.scheduleAppPrefetchFetch(() => new Promise<Response>(() => {}), "low");
      const cache = getPrefetchCache();
      const prefetched = getPrefetchedUrls();
      const snapshot = {
        buffer: new TextEncoder().encode("flight").buffer,
        contentType: "text/x-component",
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: "/",
      };
      const entries: Record<string, Partial<PrefetchCacheEntry>> = {
        "/navigation-response.rsc": {},
        // A visited seed of a prefetch Next.js keeps in its segment cache.
        "/held-navigation-response.rsc": { heldOutsideBfcache: true },
        "/auto-dynamic.rsc": {
          prefetchKind: "navigation",
          verbatimDynamicStaleTime: true,
          snapshot: { ...snapshot, dynamicStaleTimeSeconds: 0 },
        },
        "/auto-completed-dynamic.rsc": {
          prefetchKind: "navigation",
          verbatimDynamicStaleTime: true,
          snapshot: { ...snapshot, completedDynamicStaleTimeSeconds: 0 },
        },
        "/auto-in-flight.rsc": {
          prefetchKind: "navigation",
          verbatimDynamicStaleTime: true,
          fetchPromise: inFlight,
          outcome: "pending",
          pending: new Promise(() => {}),
          snapshot: undefined,
        },
        "/auto-in-flight-low.rsc": {
          prefetchKind: "navigation",
          verbatimDynamicStaleTime: true,
          fetchPromise: inFlightLow,
          outcome: "pending",
          pending: new Promise(() => {}),
          snapshot: undefined,
        },
        "/auto-queued.rsc": {
          prefetchKind: "navigation",
          verbatimDynamicStaleTime: true,
          fetchPromise: queued,
          outcome: "pending",
          pending: new Promise(() => {}),
          snapshot: undefined,
        },
        "/auto-static.rsc": { prefetchKind: "navigation", verbatimDynamicStaleTime: true },
        // A gated prefetch has no queue entry of its own, so it can't be told
        // apart from one already in flight.
        "/auto-gated.rsc": {
          prefetchKind: "navigation",
          verbatimDynamicStaleTime: true,
          fetchPromise: queue.markGatedAppPrefetchFetch(new Promise<Response>(() => {})),
          outcome: "pending",
          pending: new Promise(() => {}),
          snapshot: undefined,
        },
        // An automatic full prefetch kept only to learn the route holds a
        // dynamic render; one whose page rendered statically is kept.
        "/learning-dynamic.rsc": {
          cacheForNavigation: false,
          dynamicStaleTime: "learning-only",
          prefetchKind: "navigation",
          snapshot: { ...snapshot, dynamicStaleTimeSeconds: 30 },
        },
        "/learning-static.rsc": {
          cacheForNavigation: false,
          dynamicStaleTime: "learning-only",
          prefetchKind: "navigation",
        },
        "/full.rsc": {
          prefetchKind: "navigation",
          dynamicStaleTime: "full-prefetch",
          snapshot: { ...snapshot, dynamicStaleTimeSeconds: 0 },
        },
        "/static-shell.rsc": {
          outcome: "pending",
          pending: new Promise(() => {}),
          prefetchKind: "static-shell",
          snapshot: undefined,
        },
        "/loading-shell.rsc": { prefetchKind: "loading-shell" },
        "/route-tree.rsc": { prefetchKind: "route-tree" },
      };
      const invalidated = new Map<string, ReturnType<typeof vi.fn>>();
      for (const [key, overrides] of Object.entries(entries)) {
        const onInvalidate = vi.fn();
        invalidated.set(key, onInvalidate);
        cache.set(key, {
          cacheForNavigation: true,
          outcome: "cache-seeded",
          snapshot: { ...snapshot, url: key },
          timestamp: Date.now(),
          onInvalidateCallbacks: new Set([onInvalidate]),
          ...overrides,
        });
        prefetched.add(key);
      }
      const pingVisibleLinks = vi.fn();
      Reflect.set(globalThis.window, Symbol.for("vinext.navigationRuntime"), {
        bootstrap: { routeManifest: null, rsc: undefined },
        functions: { pingVisibleLinks },
      });

      invalidateDynamicPrefetchCache();

      const dropped = [
        "/navigation-response.rsc",
        "/auto-dynamic.rsc",
        "/auto-completed-dynamic.rsc",
        "/auto-in-flight.rsc",
        "/auto-in-flight-low.rsc",
        "/auto-gated.rsc",
        "/learning-dynamic.rsc",
      ];
      expect([...cache.keys()].sort()).toEqual(
        Object.keys(entries)
          .filter((key) => !dropped.includes(key))
          .sort(),
      );
      expect([...prefetched].sort()).toEqual([...cache.keys()].sort());
      expect(inFlightSignal?.aborted).toBe(true);
      expect(inFlightLowSignal?.aborted).toBe(true);
      expect(pingVisibleLinks).not.toHaveBeenCalled();
      // Next.js calls no onInvalidate for a BFCache eviction; the callbacks of
      // dropped entries still run on the next cache invalidation.
      for (const onInvalidate of invalidated.values()) {
        expect(onInvalidate).not.toHaveBeenCalled();
      }
      invalidatePrefetchCache();
      for (const onInvalidate of invalidated.values()) {
        expect(onInvalidate).toHaveBeenCalledTimes(1);
      }
    } finally {
      await vi.advanceTimersByTimeAsync(300);
      vi.useRealTimers();
    }
  });

  it("drops an automatic prefetch for a dynamic-only revalidation only if it rendered dynamically", async () => {
    const responses = new Map<string, Record<string, string>>([
      ["/auto-dynamic.rsc", { [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "30" }],
      ["/auto-static.rsc", {}],
    ]);
    for (const [rscUrl, headers] of responses) {
      prefetchRscResponse(
        rscUrl,
        Promise.resolve(
          new Response("flight", { headers: { "content-type": "text/x-component", ...headers } }),
        ),
        null,
        null,
        undefined,
        { cacheForNavigation: true, dynamicStaleTime: "verbatim", prefetchKind: "navigation" },
      );
    }
    // A full prefetch keeps its dynamic data, as a prefetch={true} payload does
    // in Next.js; search-agnostic and optimistic shells never reuse it verbatim.
    const kept = {
      "/full-dynamic.rsc": { dynamicStaleTime: "full-prefetch" as const },
      "/search-agnostic.rsc": { searchAgnosticShell: true },
      "/optimistic-shell.rsc": { optimisticRouteShell: true },
    };
    for (const [rscUrl, behavior] of Object.entries(kept)) {
      prefetchRscResponse(
        rscUrl,
        Promise.resolve(
          new Response("flight", {
            headers: {
              "content-type": "text/x-component",
              [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "30",
            },
          }),
        ),
        null,
        null,
        undefined,
        { cacheForNavigation: true, prefetchKind: "navigation", ...behavior },
      );
    }
    await Promise.all(
      [...getPrefetchCache().values()].map((entry) => Promise.resolve(entry.pending)),
    );

    invalidateDynamicPrefetchCache();

    expect([...getPrefetchCache().keys()].sort()).toEqual(
      ["/auto-static.rsc", ...Object.keys(kept)].sort(),
    );
  });

  it.each([
    { name: "a nonzero", dynamicStaleTime: undefined, dropsCommittedPages: true },
    { name: "a zero", dynamicStaleTime: "0", dropsCommittedPages: false },
  ])(
    "drops entries for the pages a dynamic-only revalidation rendered only with $name staleTimes.dynamic",
    async ({ dynamicStaleTime, dropsCommittedPages }) => {
      // Next.js writes the action's render to its BFCache, which a regular
      // navigation reads before any prefetch until staleTimes.dynamic elapses
      // (readFromBFCacheDuringRegularNavigation in ppr-navigations.ts).
      let invalidate = invalidateDynamicPrefetchCache;
      let cache = getPrefetchCache();
      let prefetched = getPrefetchedUrls();
      if (dynamicStaleTime !== undefined) {
        vi.stubEnv("__NEXT_CLIENT_ROUTER_DYNAMIC_STALETIME", dynamicStaleTime);
        vi.resetModules();
        const nav = await import("../packages/vinext/src/shims/app-router-navigation.js");
        invalidate = nav.invalidateDynamicPrefetchCache;
        cache = nav.getPrefetchCache();
        prefetched = nav.getPrefetchedUrls();
      }
      try {
        const snapshot = {
          buffer: new TextEncoder().encode("flight").buffer,
          contentType: "text/x-component",
          paramsHeader: null,
          renderedPathAndSearch: null,
          url: "/",
        };
        const entries: Record<string, Partial<PrefetchCacheEntry>> = {
          "/action-page?tab=1&_rsc=a": { heldOutsideBfcache: true },
          [AppElementsWire.encodeCacheKey("/action-page?tab=1&_rsc=b", "/feed")]: {
            dynamicStaleTime: "full-prefetch",
            prefetchKind: "navigation",
          },
          "/redirect-target?_rsc=c": {
            dynamicStaleTime: "full-prefetch",
            prefetchKind: "navigation",
          },
          "/action-page?_rsc=d": { heldOutsideBfcache: true },
          "/other?_rsc=e": { heldOutsideBfcache: true },
        };
        for (const [cacheKey, overrides] of Object.entries(entries)) {
          cache.set(cacheKey, {
            cacheForNavigation: true,
            outcome: "cache-seeded",
            snapshot: { ...snapshot, url: cacheKey },
            timestamp: Date.now(),
            ...overrides,
          });
          prefetched.add(cacheKey);
        }

        invalidate(["http://localhost/action-page?tab=1#top", "http://localhost/redirect-target"]);

        expect([...cache.keys()].sort()).toEqual(
          dropsCommittedPages
            ? ["/action-page?_rsc=d", "/other?_rsc=e"]
            : Object.keys(entries).sort(),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("keeps an automatic prefetch a full prefetch joined for a dynamic-only revalidation", async () => {
    const { promotePrefetchCacheEntryForNavigation } =
      await import("../packages/vinext/src/shims/app-router-navigation.js");
    prefetchRscResponse(
      "/joined.rsc",
      Promise.resolve(
        new Response("flight", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "30",
          },
        }),
      ),
      null,
      null,
      undefined,
      { cacheForNavigation: true, dynamicStaleTime: "verbatim", prefetchKind: "navigation" },
    );
    const entry = getPrefetchCache().get("/joined.rsc")!;
    // Next.js keeps the full prefetch outside its BFCache.
    promotePrefetchCacheEntryForNavigation("/joined.rsc", entry);
    await Promise.resolve(entry.pending);

    invalidateDynamicPrefetchCache();

    expect([...getPrefetchCache().keys()]).toEqual(["/joined.rsc"]);
  });

  it("gives a pending automatic prefetch a full prefetch joined the full-prefetch lifetime", async () => {
    const { promotePrefetchCacheEntryForNavigation } =
      await import("../packages/vinext/src/shims/app-router-navigation.js");
    for (const rscUrl of ["/joined-pending.rsc", "/joined-settled.rsc"]) {
      prefetchRscResponse(
        rscUrl,
        Promise.resolve(
          new Response("flight", {
            headers: {
              "content-type": "text/x-component",
              [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "0",
            },
          }),
        ),
        null,
        null,
        undefined,
        { cacheForNavigation: true, dynamicStaleTime: "verbatim", prefetchKind: "navigation" },
      );
    }
    const cache = getPrefetchCache();
    const pending = cache.get("/joined-pending.rsc")!;
    promotePrefetchCacheEntryForNavigation("/joined-pending.rsc", pending);
    await Promise.resolve(pending.pending);
    const settled = cache.get("/joined-settled.rsc")!;
    await Promise.resolve(settled.pending);
    promotePrefetchCacheEntryForNavigation("/joined-settled.rsc", settled);
    // A response that settled while its snapshot is still being prepared.
    const timestamp = Date.now();
    const preparing: PrefetchCacheEntry = {
      cacheForNavigation: true,
      expiresAt: timestamp,
      outcome: "pending",
      pending: new Promise(() => {}),
      prefetchKind: "navigation",
      snapshot: {
        buffer: new TextEncoder().encode("flight").buffer,
        contentType: "text/x-component",
        dynamicStaleTimeSeconds: 0,
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: "/joined-preparing.rsc",
      },
      timestamp,
      verbatimDynamicStaleTime: true,
    };
    cache.set("/joined-preparing.rsc", preparing);
    promotePrefetchCacheEntryForNavigation("/joined-preparing.rsc", preparing);

    // A prefetch={true} payload with a zero dynamic stale time takes the static
    // window, as Next.js's full prefetch does. An automatic prefetch that
    // already settled keeps its zero bound.
    expect(pending.expiresAt! - pending.timestamp).toBe(PREFETCH_CACHE_TTL);
    expect(preparing.expiresAt! - preparing.timestamp).toBe(PREFETCH_CACHE_TTL);
    expect(settled.expiresAt! - settled.timestamp).toBe(0);
  });

  it("marks a consumed prefetch Next.js keeps outside its BFCache", async () => {
    const { isConsumedPrefetchHeldOutsideBfcache } =
      await import("../packages/vinext/src/shims/app-router-navigation.js");
    const cache = getPrefetchCache();
    const prefetched = getPrefetchedUrls();
    const snapshot = {
      buffer: new TextEncoder().encode("flight").buffer,
      contentType: "text/x-component",
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: "/",
    };
    const entries: Record<string, [Partial<PrefetchCacheEntry>, boolean]> = {
      "/full.rsc": [
        {
          dynamicStaleTime: "full-prefetch",
          prefetchKind: "navigation",
          snapshot: { ...snapshot, dynamicStaleTimeSeconds: 30 },
        },
        true,
      ],
      "/auto-static.rsc": [{ prefetchKind: "navigation", verbatimDynamicStaleTime: true }, true],
      "/auto-dynamic.rsc": [
        {
          prefetchKind: "navigation",
          verbatimDynamicStaleTime: true,
          snapshot: { ...snapshot, dynamicStaleTimeSeconds: 30 },
        },
        false,
      ],
      "/held-seed.rsc": [{ heldOutsideBfcache: true }, true],
      "/navigation-response.rsc": [{}, false],
    };
    for (const [rscUrl, [overrides, held]] of Object.entries(entries)) {
      cache.set(rscUrl, {
        cacheForNavigation: true,
        outcome: "cache-seeded",
        snapshot: { ...snapshot, url: rscUrl },
        timestamp: Date.now(),
        ...overrides,
      });
      prefetched.add(rscUrl);
      const consumed = consumePrefetchResponse(rscUrl);
      expect(consumed).not.toBeNull();
      expect([rscUrl, isConsumedPrefetchHeldOutsideBfcache(consumed!)]).toEqual([rscUrl, held]);
    }
  });

  describe("empty-search fallback", () => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/search-params/segment-cache-search-params-shared-loading-state.test.ts
    // A navigation to a pathname with a search string reuses the pathname's
    // static prefetch when it has none of its own, or only one in flight.
    const prefetchedRscUrl = "/search-params-shared-loading-state/target-page?_rsc=prefetched";
    const targetRscUrl =
      "/search-params-shared-loading-state/target-page?param=test&_rsc=navigation";

    function staticSnapshot(overrides: Partial<CachedRscResponse> = {}): CachedRscResponse {
      return {
        buffer: new TextEncoder().encode("static-flight").buffer,
        contentType: "text/x-component",
        mountedSlotsHeader: null,
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: prefetchedRscUrl,
        ...overrides,
      };
    }

    function seedStaticPrefetch(
      snapshot: CachedRscResponse = staticSnapshot(),
      overrides: Partial<PrefetchCacheEntry> = {},
    ): void {
      getPrefetchCache().set(prefetchedRscUrl, {
        cacheForNavigation: true,
        outcome: "cache-seeded",
        prefetchKind: "navigation",
        snapshot,
        timestamp: Date.now(),
        ...overrides,
      });
      getPrefetchedUrls().add(prefetchedRscUrl);
    }

    it("reuses a static empty-search prefetch for a searched navigation and keeps it", () => {
      seedStaticPrefetch(
        staticSnapshot({
          renderedPathAndSearch: "/search-params-shared-loading-state/target-page",
        }),
      );

      // Only navigations opt in: a Link to the searched URL still prefetches it.
      expect(hasPrefetchCacheEntryForNavigation(targetRscUrl, null, null)).toBe(false);
      expect(consumePrefetchResponse(targetRscUrl, null, null)).toBeNull();
      expect(
        hasPrefetchCacheEntryForNavigation(targetRscUrl, null, null, {
          allowEmptySearchFallback: true,
        }),
      ).toBe(true);
      const consumed = consumePrefetchResponse(targetRscUrl, null, null, {
        allowEmptySearchFallback: true,
      });
      expect(consumed?.url).toBe(targetRscUrl);
      // Rendered for the requested search, as Next.js's optimistic route is.
      expect(consumed?.renderedPathAndSearch).toBe(
        "/search-params-shared-loading-state/target-page?param=test",
      );
      expect(new TextDecoder().decode(consumed!.buffer)).toBe("static-flight");
      // The entry still serves its own URL.
      expect(getPrefetchCache().has(prefetchedRscUrl)).toBe(true);
      expect(getPrefetchedUrls().has(prefetchedRscUrl)).toBe(true);
      expect(
        peekPrefetchResponseForNavigation(targetRscUrl, null, null, {
          allowEmptySearchFallback: true,
        })?.url,
      ).toBe(targetRscUrl);
    });

    it("keeps the search string a rewrite gave the pathname", () => {
      seedStaticPrefetch(staticSnapshot({ renderedPathAndSearch: "/rewritten?from=rewrite" }));

      expect(
        consumePrefetchResponse(targetRscUrl, null, null, { allowEmptySearchFallback: true })
          ?.renderedPathAndSearch,
      ).toBe("/rewritten?from=rewrite");
    });

    it("uses the fallback instead of waiting on the searched URL's own pending prefetch", async () => {
      seedStaticPrefetch();
      const deferred = createDeferredResponse();
      prefetchRscResponse(targetRscUrl, deferred.promise, null, null);

      const consumed = await consumePrefetchResponseForNavigation(targetRscUrl, null, null, {
        allowEmptySearchFallback: true,
      });

      expect(consumed?.url).toBe(targetRscUrl);
      expect(new TextDecoder().decode(consumed!.buffer)).toBe("static-flight");
      expect(getPrefetchCache().has(prefetchedRscUrl)).toBe(true);
      deferred.resolve(
        new Response("searched-flight", { headers: { "content-type": "text/x-component" } }),
      );
    });

    it("prefers the searched URL's own settled prefetch", () => {
      seedStaticPrefetch();
      getPrefetchCache().set(targetRscUrl, {
        cacheForNavigation: true,
        outcome: "cache-seeded",
        prefetchKind: "navigation",
        snapshot: {
          ...staticSnapshot(),
          buffer: new TextEncoder().encode("searched-flight").buffer,
          url: targetRscUrl,
        },
        timestamp: Date.now(),
      });

      const consumed = consumePrefetchResponse(targetRscUrl, null, null, {
        allowEmptySearchFallback: true,
      });
      expect(new TextDecoder().decode(consumed!.buffer)).toBe("searched-flight");
    });

    it.each<[string, CachedRscResponse, Partial<PrefetchCacheEntry>]>([
      ["rendered dynamically", staticSnapshot({ dynamicStaleTimeSeconds: 30 }), {}],
      [
        "became dynamic while streaming",
        staticSnapshot({ completedDynamicStaleTimeSeconds: 30, dynamicStaleTimeSeconds: 30 }),
        {},
      ],
      [
        "streamed before its cache lifetime resolved",
        staticSnapshot({ serverStaleTime: { kind: "pending" } }),
        {},
      ],
      ["redirected", staticSnapshot({ redirectHeader: "/elsewhere" }), {}],
      ["is a static shell", staticSnapshot({ staticShell: "partial" }), {}],
      ["only teaches the route", staticSnapshot(), { dynamicStaleTime: "learning-only" }],
      ["is a loading shell", staticSnapshot(), { prefetchKind: "loading-shell" }],
      ["isn't reusable for navigation", staticSnapshot(), { cacheForNavigation: false }],
      ["expired", staticSnapshot(), { expiresAt: Date.now() - 1 }],
    ])("doesn't reuse an empty-search prefetch that %s", async (_name, snapshot, overrides) => {
      seedStaticPrefetch(snapshot, overrides);

      expect(
        hasPrefetchCacheEntryForNavigation(targetRscUrl, null, null, {
          allowEmptySearchFallback: true,
        }),
      ).toBe(false);
      expect(
        consumePrefetchResponse(targetRscUrl, null, null, { allowEmptySearchFallback: true }),
      ).toBeNull();
      await expect(
        consumePrefetchResponseForNavigation(targetRscUrl, null, null, {
          allowEmptySearchFallback: true,
        }),
      ).resolves.toBeNull();
    });

    it("doesn't reuse an empty-search prefetch still in flight", async () => {
      const deferred = createDeferredResponse();
      prefetchRscResponse(prefetchedRscUrl, deferred.promise, null, null);

      // In flight, it isn't known to be static yet.
      await expect(
        consumePrefetchResponseForNavigation(targetRscUrl, null, null, {
          allowEmptySearchFallback: true,
        }),
      ).resolves.toBeNull();
      deferred.resolve(
        new Response("static-flight", { headers: { "content-type": "text/x-component" } }),
      );
    });

    it("doesn't reuse another pathname's or another search string's prefetch", () => {
      for (const rscUrl of [
        "/search-params-shared-loading-state/target-page/child?_rsc=a",
        "/search-params-shared-loading-state/target-page?other=1&_rsc=b",
      ]) {
        getPrefetchCache().set(rscUrl, {
          cacheForNavigation: true,
          outcome: "cache-seeded",
          prefetchKind: "navigation",
          snapshot: { ...staticSnapshot(), url: rscUrl },
          timestamp: Date.now(),
        });
      }

      expect(
        consumePrefetchResponse(targetRscUrl, null, null, { allowEmptySearchFallback: true }),
      ).toBeNull();
    });

    it("doesn't stand in for a navigation without a search string", () => {
      seedStaticPrefetch();

      expect(
        consumePrefetchResponse(
          "/search-params-shared-loading-state/target-page?_rsc=navigation",
          null,
          null,
          { allowEmptySearchFallback: true },
        )?.url,
      ).toBe(prefetchedRscUrl);
    });
  });

  it("reuses a prefetched response only when mounted-slot context matches", () => {
    const cache = getPrefetchCache();
    const prefetched = getPrefetchedUrls();
    const rscUrl = "/dashboard.rsc";
    const snapshot = {
      buffer: new TextEncoder().encode("flight").buffer,
      contentType: "text/x-component",
      mountedSlotsHeader: "slot:auth:/",
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: rscUrl,
    };

    cache.set(rscUrl, { outcome: "cache-seeded", snapshot, timestamp: Date.now() });
    prefetched.add(rscUrl);

    expect(consumePrefetchResponse(rscUrl, null, "slot:auth:/")).toEqual(snapshot);
    expect(cache.has(rscUrl)).toBe(false);
    expect(prefetched.has(rscUrl)).toBe(false);
  });

  it("rejects a prefetched response when mounted-slot context differs", () => {
    const cache = getPrefetchCache();
    const prefetched = getPrefetchedUrls();
    const rscUrl = "/dashboard.rsc";

    cache.set(rscUrl, {
      outcome: "cache-seeded",
      snapshot: {
        buffer: new TextEncoder().encode("flight").buffer,
        contentType: "text/x-component",
        mountedSlotsHeader: "slot:auth:/",
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: rscUrl,
      },
      timestamp: Date.now(),
    });
    prefetched.add(rscUrl);

    expect(consumePrefetchResponse(rscUrl, null, "slot:nav:/")).toBeNull();
    expect(cache.has(rscUrl)).toBe(false);
    expect(prefetched.has(rscUrl)).toBe(false);
  });

  it("preserves server mounted-slot metadata separately from prefetch request context", async () => {
    const rscUrl = "/parallel-slots.rsc";
    const responseMountedSlotsHeader = "slot:slotA:/parallel-slots slot:slotB:/parallel-slots";

    prefetchRscResponse(
      rscUrl,
      Promise.resolve(
        new Response("flight", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_MOUNTED_SLOTS_HEADER]: responseMountedSlotsHeader,
          },
        }),
      ),
      null,
      null,
    );

    await waitForPrefetchSetup(() => getPrefetchCache().get(rscUrl)?.outcome === "cache-seeded");

    const entry = getPrefetchCache().get(rscUrl);
    expect(entry?.mountedSlotsHeader).toBeNull();

    const consumed = consumePrefetchResponse(rscUrl, null, null);
    expect(consumed?.mountedSlotsHeader).toBe(responseMountedSlotsHeader);
  });

  it("matches equivalent RSC cache variants by server-declared mounted slots", () => {
    const cache = getPrefetchCache();
    const prefetched = getPrefetchedUrls();
    const originalRscUrl = "/parallel-slots.rsc?_rsc";
    const mountedVariantRscUrl = "/parallel-slots.rsc?_rsc=mounted-slot-hash";
    const mountedSlotsHeader = "slot:slotA:/parallel-slots slot:slotB:/parallel-slots";
    const snapshot = {
      buffer: new TextEncoder().encode("parallel-flight").buffer,
      contentType: "text/x-component",
      mountedSlotsHeader,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: originalRscUrl,
    };

    cache.set(originalRscUrl, {
      mountedSlotsHeader: null,
      outcome: "cache-seeded",
      snapshot,
      timestamp: Date.now(),
    });
    prefetched.add(originalRscUrl);

    expect(hasPrefetchCacheEntryForNavigation(mountedVariantRscUrl, null, mountedSlotsHeader)).toBe(
      true,
    );
    expect(consumePrefetchResponse(mountedVariantRscUrl, null, mountedSlotsHeader)).toEqual(
      snapshot,
    );
    expect(cache.has(originalRscUrl)).toBe(false);
    expect(prefetched.has(originalRscUrl)).toBe(false);
  });

  describe("mounted slots that the rendered route does not own", () => {
    const productSlots = "slot:reviews:/shop/$d$slug";

    function installRouteManifest(): void {
      (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
        bootstrap: {
          routeManifest: decodeBrowserRouteManifest({
            graphVersion: "graph:test",
            routes: [
              {
                isDynamic: false,
                layoutIds: ["layout:/"],
                pageId: "page:/about",
                paramNames: [],
                patternParts: ["about"],
                rootBoundaryId: null,
                slotIds: [],
              },
              {
                isDynamic: true,
                layoutIds: ["layout:/", "layout:/shop/$d$slug"],
                pageId: "page:/shop/:slug",
                paramNames: ["slug"],
                patternParts: ["shop", ":slug"],
                rootBoundaryId: null,
                slotIds: [productSlots],
              },
            ],
            layouts: [],
            slotBindings: [],
            interceptions: [],
            interceptionsBySlotId: [],
            rootBoundaries: [],
          }),
          rsc: undefined,
        },
        functions: { navigate: vi.fn() },
      };
    }

    function seedHomePagePrefetch(rscUrl: string, renderedPathAndSearch: string) {
      const snapshot = {
        buffer: new TextEncoder().encode("flight").buffer,
        contentType: "text/x-component",
        mountedSlotsHeader: null,
        paramsHeader: null,
        renderedPathAndSearch,
        url: rscUrl,
      };
      getPrefetchCache().set(rscUrl, {
        mountedSlotsHeader: null,
        outcome: "cache-seeded",
        snapshot,
        timestamp: Date.now(),
      });
      getPrefetchedUrls().add(rscUrl);
      return snapshot;
    }

    it("reuses a prefetch whose route owns none of the mounted slots", () => {
      installRouteManifest();
      const snapshot = seedHomePagePrefetch("/about.rsc?_rsc=home", "/about");

      expect(
        hasPrefetchCacheEntryForNavigation("/about.rsc?_rsc=product", null, productSlots),
      ).toBe(true);
      expect(consumePrefetchResponse("/about.rsc?_rsc=product", null, productSlots)).toEqual(
        snapshot,
      );
    });

    it("matches the route that the server rendered, after a rewrite", () => {
      installRouteManifest();
      seedHomePagePrefetch("/sale.rsc?_rsc=home", "/shop/shoes");
      const snapshot = seedHomePagePrefetch("/help.rsc?_rsc=home", "/about");

      expect(hasPrefetchCacheEntryForNavigation("/sale.rsc?_rsc=product", null, productSlots)).toBe(
        false,
      );
      expect(consumePrefetchResponse("/help.rsc?_rsc=product", null, productSlots)).toEqual(
        snapshot,
      );
    });

    it("router.prefetch on a page with mounted slots reuses a prefetch of another route", async () => {
      const navigation = await import("../packages/vinext/src/shims/app-router-navigation.js");
      const fetch = vi.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response("flight", { headers: { "content-type": "text/x-component" } }),
      );
      (globalThis as any).fetch = fetch;
      installRouteManifest();
      seedHomePagePrefetch("/about?_rsc=home", "/about");
      seedHomePagePrefetch("/shop/shoes?_rsc=home", "/shop/shoes");
      navigation.setMountedSlotsHeader(productSlots);

      navigation.appRouterInstance.prefetch("/about", { kind: "full" });
      await settlePrefetchSetup();
      expect(fetch).not.toHaveBeenCalled();

      navigation.appRouterInstance.prefetch("/shop/shoes", { kind: "full" });
      await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
      expect(toRscUrlString(fetch.mock.calls[0]![0])).toMatch(/^\/shop\/shoes\?_rsc=.+$/);
      expect(new Headers(fetch.mock.calls[0]![1]?.headers).get(VINEXT_MOUNTED_SLOTS_HEADER)).toBe(
        productSlots,
      );
    });

    it("keeps the exact match when the rendered route is not known", () => {
      seedHomePagePrefetch("/about.rsc?_rsc=home", "/about");

      expect(
        hasPrefetchCacheEntryForNavigation("/about.rsc?_rsc=product", null, productSlots),
      ).toBe(false);
    });

    it("keeps the exact match for an interception context", () => {
      installRouteManifest();
      const rscUrl = "/about.rsc?_rsc=home";
      const snapshot = seedHomePagePrefetch(rscUrl, "/about");
      const cache = getPrefetchCache();
      const entry = cache.get(rscUrl)!;
      cache.delete(rscUrl);
      cache.set(AppElementsWire.encodeCacheKey(rscUrl, "/feed"), { ...entry, snapshot });

      expect(
        hasPrefetchCacheEntryForNavigation("/about.rsc?_rsc=product", "/feed", productSlots),
      ).toBe(false);
    });
  });

  it("keeps learning-only prefetch responses out of navigation consumption", () => {
    const cache = getPrefetchCache();
    const prefetched = getPrefetchedUrls();
    const rscUrl = "/blog/hello.rsc";

    cache.set(rscUrl, {
      cacheForNavigation: false,
      outcome: "cache-seeded",
      snapshot: {
        buffer: new TextEncoder().encode("flight").buffer,
        contentType: "text/x-component",
        mountedSlotsHeader: null,
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: rscUrl,
      },
      timestamp: Date.now(),
    });
    prefetched.add(rscUrl);

    expect(consumePrefetchResponse(rscUrl, null, null)).toBeNull();
    expect(cache.has(rscUrl)).toBe(true);
    expect(prefetched.has(rscUrl)).toBe(true);
  });

  it("keeps route-tree prefetch responses out of navigation consumption", async () => {
    const routeTreeUrl = "/dashboard.rsc?_rsc=tree";
    const deferred = createDeferredResponse();

    prefetchRscResponse(routeTreeUrl, deferred.promise, null, null, undefined, {
      cacheForNavigation: false,
      prefetchKind: "route-tree",
    });

    deferred.resolve(new Response("tree", { headers: { "content-type": "text/x-component" } }));
    await waitForPrefetchSetup(
      () =>
        getPrefetchCache().get(routeTreeUrl)?.outcome === "cache-seeded" &&
        getPrefetchCache().get(routeTreeUrl)?.pending === undefined,
    );

    const entry = getPrefetchCache().get(routeTreeUrl);
    expect(entry?.prefetchKind).toBe("route-tree");
    expect(entry?.optimisticRouteShell).toBe(false);
    expect(hasPrefetchCacheEntryForNavigation("/dashboard.rsc", null, null)).toBe(false);
    expect(consumePrefetchResponse("/dashboard.rsc", null, null)).toBeNull();
    expect(getPrefetchCache().has(routeTreeUrl)).toBe(true);
  });

  it("derives the interception context from the current pathname", () => {
    (globalThis as any).window.location.pathname = "/feed";

    expect(getCurrentInterceptionContext()).toBe("/feed");
  });

  it("allows separate interception-context entries for the same RSC URL", () => {
    prefetchRscResponse("/photos/42.rsc", Promise.resolve(new Response("feed")), "/feed");
    prefetchRscResponse("/photos/42.rsc", Promise.resolve(new Response("gallery")), "/gallery");

    const feedKey = AppElementsWire.encodeCacheKey("/photos/42.rsc", "/feed");
    const galleryKey = AppElementsWire.encodeCacheKey("/photos/42.rsc", "/gallery");
    expect(feedKey).not.toBe(galleryKey);
    expect(getPrefetchCache().has(feedKey)).toBe(true);
    expect(getPrefetchCache().has(galleryKey)).toBe(true);
  });

  it("preserves RSC metadata when replaying cached responses", async () => {
    const response = new Response("flight", {
      headers: {
        "content-type": "text/x-component",
        [VINEXT_RSC_COMPATIBILITY_ID_HEADER]: "compat-a",
        [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "60",
        "x-vinext-params": encodeURIComponent('{"id":"2"}'),
      },
    });

    const snapshot = await snapshotRscResponse(response);
    const restored = restoreRscResponse(snapshot);

    expect(snapshot.dynamicStaleTimeSeconds).toBe(60);
    expect(restored.headers.get("content-type")).toBe("text/x-component");
    expect(restored.headers.get(VINEXT_RSC_COMPATIBILITY_ID_HEADER)).toBe("compat-a");
    expect(restored.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBe("60");
    expect(restored.headers.get("x-vinext-params")).toBe(encodeURIComponent('{"id":"2"}'));
    await expect(restored.text()).resolves.toBe("flight");
  });

  it("carries streamed redirect headers through snapshot and replay (#3745)", async () => {
    const response = new Response('0:E{"digest":"NEXT_REDIRECT;push;/about;307;"}', {
      headers: {
        "content-type": "text/x-component",
        [VINEXT_RSC_REDIRECT_HEADER]: "/about",
        [VINEXT_RSC_REDIRECT_TYPE_HEADER]: "push",
      },
    });

    const snapshot = await snapshotRscResponse(response);
    const restored = restoreRscResponse(snapshot, false);

    expect(restored.headers.get(VINEXT_RSC_REDIRECT_HEADER)).toBe("/about");
    expect(restored.headers.get(VINEXT_RSC_REDIRECT_TYPE_HEADER)).toBe("push");

    const plain = await snapshotRscResponse(
      new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    expect(plain).not.toHaveProperty("redirectHeader");
    expect(plain).not.toHaveProperty("redirectTypeHeader");
    expect(restoreRscResponse(plain).headers.get(VINEXT_RSC_REDIRECT_HEADER)).toBeNull();
  });

  it("carries the server-resolved cacheLife stale time through snapshot and replay", async () => {
    const response = new Response("flight", {
      headers: {
        "content-type": "text/x-component",
        [NEXT_ROUTER_STALE_TIME_HEADER]: "30",
      },
    });

    const snapshot = await snapshotRscResponse(response);
    const restored = restoreRscResponse(snapshot);

    expect(snapshot.serverStaleTime).toEqual({ kind: "resolved", seconds: 30 });
    expect(restored.headers.get(NEXT_ROUTER_STALE_TIME_HEADER)).toBe("30");
  });

  it("carries the pending-stale marker through snapshot and replay", async () => {
    const response = new Response("flight", {
      headers: {
        "content-type": "text/x-component",
        [VINEXT_STALE_TIME_PENDING_HEADER]: "1",
      },
    });

    const snapshot = await snapshotRscResponse(response);
    const restored = restoreRscResponse(snapshot);

    expect(snapshot.serverStaleTime).toEqual({ kind: "pending" });
    expect(restored.headers.get(VINEXT_STALE_TIME_PENDING_HEADER)).toBe("1");
  });

  it("replaces a provisional pending bound with completed dynamic metadata", async () => {
    const response = new Response(
      appendRscCompletionMetadata(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("flight"));
            controller.close();
          },
        }),
        () => ({ dynamicStaleTimeSeconds: 60, serverStaleTimeSeconds: null }),
      ),
      {
        headers: {
          "content-type": "text/x-component",
          [VINEXT_RSC_COMPLETION_METADATA_HEADER]: "1",
          [VINEXT_STALE_TIME_PENDING_HEADER]: "1",
        },
      },
    );

    const snapshot = await snapshotRscResponse(response);

    expect(snapshot.completedDynamicStaleTimeSeconds).toBe(60);
    expect(snapshot.serverStaleTime).toBeUndefined();
    expect(resolveCachedRscResponseTtlMs(snapshot, 300_000)).toBe(60_000);
    expect(restoreRscResponse(snapshot).headers.get(VINEXT_STALE_TIME_PENDING_HEADER)).toBeNull();
  });

  it("keeps the pending floor when completion metadata lacks a cacheLife result", async () => {
    const response = new Response(
      appendRscCompletionMetadata(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("flight"));
            controller.close();
          },
        }),
        () => ({ dynamicStaleTimeSeconds: 300 }),
      ),
      {
        headers: {
          "content-type": "text/x-component",
          [VINEXT_RSC_COMPLETION_METADATA_HEADER]: "1",
          [VINEXT_STALE_TIME_PENDING_HEADER]: "1",
        },
      },
    );

    const snapshot = await snapshotRscResponse(response);

    expect(snapshot.serverStaleTime).toEqual({ kind: "pending" });
    expect(resolveCachedRscResponseTtlMs(snapshot, 300_000)).toBe(30_000);
  });

  it("replaces a provisional pending bound with the completed cacheLife minimum", async () => {
    const response = new Response(
      appendRscCompletionMetadata(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("flight"));
            controller.close();
          },
        }),
        () => ({ dynamicStaleTimeSeconds: 300, serverStaleTimeSeconds: 30 }),
      ),
      {
        headers: {
          "content-type": "text/x-component",
          [VINEXT_RSC_COMPLETION_METADATA_HEADER]: "1",
          [VINEXT_STALE_TIME_PENDING_HEADER]: "1",
        },
      },
    );

    const snapshot = await snapshotRscResponse(response);

    expect(snapshot.completedDynamicStaleTimeSeconds).toBe(300);
    expect(snapshot.serverStaleTime).toEqual({ kind: "resolved", seconds: 30 });
    expect(resolveCachedRscResponseTtlMs(snapshot, 300_000)).toBe(30_000);
    expect(restoreRscResponse(snapshot).headers.get(NEXT_ROUTER_STALE_TIME_HEADER)).toBe("30");
  });

  it("releases queued App prefetch fetch slots after consuming the response body", async () => {
    let closeBody!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("flight"));
        closeBody = () => controller.close();
      },
    });
    const response = new Response(body, {
      headers: { "content-type": "text/x-component" },
    });
    const release = vi.fn();
    (response as Response & Record<symbol, (() => void) | undefined>)[
      Symbol.for("vinext.appPrefetchFetchSlotRelease")
    ] = release;

    const snapshotPromise = snapshotRscResponse(response);
    await Promise.resolve();
    expect(release).not.toHaveBeenCalled();

    closeBody();
    await expect(
      snapshotPromise.then((snapshot) => restoreRscResponse(snapshot).text()),
    ).resolves.toBe("flight");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("falls back to learning-only when no prefetch route manifest matches", async () => {
    let resolveResponse!: (response: Response) => void;
    const fetchPromise = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });
    let fetchedUrl: RequestInfo | URL | undefined;
    const fetch = vi.fn((input: RequestInfo | URL) => {
      fetchedUrl = input;
      return fetchPromise;
    });
    const navigate = vi.fn();
    (globalThis as any).fetch = fetch;
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: {
        routeManifest: null,
        rsc: undefined,
      },
      functions: {
        navigate,
      },
    };

    appRouterInstance.prefetch("/dashboard");
    await waitForPrefetchSetup(() => fetch.mock.calls.length > 0);

    if (fetchedUrl === undefined) {
      throw new Error("Expected router.prefetch to fetch an RSC URL");
    }

    const rscUrl =
      typeof fetchedUrl === "string"
        ? fetchedUrl
        : fetchedUrl instanceof URL
          ? fetchedUrl.href
          : fetchedUrl.url;
    const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, null);

    expect(getPrefetchCache().get(cacheKey)?.outcome).toBe("pending");

    resolveResponse(new Response("flight", { headers: { "content-type": "text/x-component" } }));
    await waitForPrefetchSetup(
      () =>
        getPrefetchCache().get(cacheKey)?.outcome === "cache-seeded" &&
        getPrefetchCache().get(cacheKey)?.pending === undefined,
    );

    const entry = getPrefetchCache().get(cacheKey);
    expect(entry?.outcome).toBe("cache-seeded");
    expect(entry?.pending).toBeUndefined();
    expect(entry?.cacheForNavigation).toBe(false);
    expect(entry?.optimisticRouteShell).toBe(true);

    const consumed = consumePrefetchResponse(rscUrl, null, null);
    expect(consumed).toBeNull();
    expect(getPrefetchCache().has(cacheKey)).toBe(true);
    expect(getPrefetchedUrls().has(cacheKey)).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("caches router.prefetch for navigation reuse on static-eligible routes (#2707)", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ];
    let fetchedUrl: string | undefined;
    let fetchedHeaders: Headers | undefined;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchedUrl = toRscUrlString(input);
      fetchedHeaders = init?.headers as Headers;
      return new Response("flight", { headers: { "content-type": "text/x-component" } });
    });
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/dashboard");
    await waitForPrefetchSetup(() => fetch.mock.calls.length > 0);

    if (fetchedUrl === undefined) {
      throw new Error("Expected router.prefetch to fetch an RSC URL");
    }
    expect(fetchedHeaders?.get("Next-Router-Prefetch")).toBe("1");
    expect(fetchedHeaders?.get("Next-Router-Segment-Prefetch")).toBe("1");

    const cacheKey = AppElementsWire.encodeCacheKey(fetchedUrl, null);
    await waitForPrefetchSetup(() => getPrefetchCache().get(cacheKey)?.outcome === "cache-seeded");

    // A second programmatic prefetch while the entry is fresh must not issue
    // another request.
    appRouterInstance.prefetch("/dashboard");
    await settlePrefetchSetup();
    expect(fetch).toHaveBeenCalledTimes(1);

    const consumed = consumePrefetchResponse(fetchedUrl, null, null);
    expect(consumed).not.toBeNull();
    if (consumed === null) return;
    await expect(restoreRscResponse(consumed).text()).resolves.toBe("flight");
  });

  it("gates Cache Components root-param router.prefetch behind the route tree", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/vary-params/root-params-segment-prefetch.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/vary-params/root-params-segment-prefetch.test.ts
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: true,
        patternParts: [":rootParam"],
        isDynamic: true,
        hasRootParams: true,
      },
    ];
    const { resolveAutoAppRoutePrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");
    expect(resolveAutoAppRoutePrefetch("/aaa").requiresRouteTreePrefetch).toBe(true);
    const routeTree = createDeferredResponse();
    const fetch = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockImplementationOnce(() => routeTree.promise)
      .mockImplementation(() =>
        Promise.resolve(
          new Response("concrete root-param page", {
            headers: { "content-type": "text/x-component" },
          }),
        ),
      );
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/aaa");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);

    const routeTreeHeaders = fetch.mock.calls[0]?.[1]?.headers as Headers | undefined;
    expect(routeTreeHeaders?.get("Next-Router-Prefetch")).toBe("1");
    expect(routeTreeHeaders?.get("Next-Router-Segment-Prefetch")).toBe("/_tree");

    routeTree.resolve(new Response("tree", { headers: { "content-type": "text/x-component" } }));
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 2);

    const pageUrl = toRscUrlString(fetch.mock.calls[1]![0]);
    const pageHeaders = fetch.mock.calls[1]?.[1]?.headers as Headers | undefined;
    expect(pageHeaders?.get("Next-Router-Prefetch")).toBe("1");
    expect(pageHeaders?.get("Next-Router-Segment-Prefetch")).toBe("/_full");
    expect(pageUrl).not.toContain("%5BrootParam%5D");

    const pageCacheKey = AppElementsWire.encodeCacheKey(pageUrl, null);
    await waitForPrefetchSetup(
      () => getPrefetchCache().get(pageCacheKey)?.outcome === "cache-seeded",
    );

    const navigationEntry = Array.from(getPrefetchCache().values()).find(
      (entry) => entry.prefetchKind === "navigation",
    );
    expect(navigationEntry?.cacheForNavigation).toBe(true);
    await settlePrefetchSetup();
  });

  it("reuses a rendered-path prefetch after the root-param route-tree gate", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: true,
        patternParts: [":rootParam"],
        isDynamic: true,
        hasRootParams: true,
      },
    ];
    const renderedPathAndSearch = "/rendered-aaa";
    const sourceExpiresAt = now + 100;
    seedPrefetchResponseSnapshot(
      `${renderedPathAndSearch}?_rsc=existing`,
      {
        buffer: new TextEncoder().encode("cached rendered page").buffer,
        contentType: "text/x-component",
        expiresAt: sourceExpiresAt,
        mountedSlotsHeader: null,
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: `${renderedPathAndSearch}?_rsc=existing`,
      },
      null,
      null,
    );
    const seededRenderedEntry = Array.from(getPrefetchCache().values()).find(
      (entry) => entry.outcome === "cache-seeded",
    );
    expect(seededRenderedEntry).toBeDefined();

    const fetch = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(
        new Response("tree", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_RENDERED_PATH_AND_SEARCH_HEADER]: encodeURIComponent(renderedPathAndSearch),
          },
        }),
      ),
    );
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/aaa");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    await waitForPrefetchSetup(() =>
      Array.from(getPrefetchCache().values()).some(
        (entry) =>
          entry !== seededRenderedEntry &&
          entry.prefetchKind === "navigation" &&
          entry.outcome === "cache-seeded",
      ),
    );

    expect(fetch).toHaveBeenCalledTimes(1);
    const routeTreeHeaders = fetch.mock.calls[0]?.[1]?.headers as Headers | undefined;
    expect(routeTreeHeaders?.get("Next-Router-Segment-Prefetch")).toBe("/_tree");
    const navigationEntry = Array.from(getPrefetchCache().values()).find(
      (entry) => entry !== seededRenderedEntry && entry.prefetchKind === "navigation",
    );
    expect(navigationEntry?.expiresAt).toBe(sourceExpiresAt);
    if (navigationEntry?.snapshot) {
      await expect(restoreRscResponse(navigationEntry.snapshot).text()).resolves.toBe(
        "cached rendered page",
      );
    }
    const navigationCacheKey = Array.from(navigationEntry?.cacheKeys ?? [])[0];
    expect(navigationCacheKey).toBeDefined();
    now = sourceExpiresAt + 1;
    expect(peekPrefetchResponseForNavigation(navigationCacheKey!, null, null)).toBeNull();
  });

  it("refetches an expired root-param route tree before selecting its rendered path", async () => {
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: true,
        patternParts: [":rootParam"],
        isDynamic: true,
        hasRootParams: true,
      },
    ];

    const oldRenderedPath = "/old-rendered-bbb";
    const newRenderedPath = "/new-rendered-bbb";
    const seedRenderedAlias = (pathAndSearch: string, body: string) =>
      seedPrefetchResponseSnapshot(
        `${pathAndSearch}?_rsc=existing`,
        {
          buffer: new TextEncoder().encode(body).buffer,
          contentType: "text/x-component",
          expiresAt: now + 10_000,
          mountedSlotsHeader: null,
          paramsHeader: null,
          renderedPathAndSearch: null,
          url: `${pathAndSearch}?_rsc=existing`,
        },
        null,
        null,
      );
    seedRenderedAlias(oldRenderedPath, "stale rendered page");
    seedRenderedAlias(newRenderedPath, "fresh rendered page");

    const routeTreeHeaders = createAppPrefetchRequestHeaders({
      fetchPriority: "low",
      interceptionContext: null,
      mountedSlotsHeader: null,
    });
    routeTreeHeaders.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
    routeTreeHeaders.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
    const routeTreeRscUrl = await createRscRequestUrl("/bbb", routeTreeHeaders);
    const routeTreeCacheKey = AppElementsWire.encodeCacheKey(routeTreeRscUrl, null);
    const expiredRouteTreeEntry: PrefetchCacheEntry = {
      cacheForNavigation: false,
      cacheKeys: new Set([routeTreeCacheKey]),
      expiresAt: now - 1,
      mountedSlotsHeader: null,
      outcome: "cache-seeded",
      prefetchKind: "route-tree",
      snapshot: {
        buffer: new TextEncoder().encode("expired tree").buffer,
        contentType: "text/x-component",
        mountedSlotsHeader: null,
        paramsHeader: null,
        renderedPathAndSearch: oldRenderedPath,
        url: routeTreeRscUrl,
      },
      timestamp: now - PREFETCH_CACHE_TTL,
    };
    getPrefetchCache().set(routeTreeCacheKey, expiredRouteTreeEntry);
    getPrefetchedUrls().add(routeTreeCacheKey);

    const fetch = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(
        new Response("fresh tree", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_RENDERED_PATH_AND_SEARCH_HEADER]: encodeURIComponent(newRenderedPath),
          },
        }),
      ),
    );
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/bbb");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    await waitForPrefetchSetup(() =>
      Array.from(getPrefetchCache().values()).some(
        (entry) => entry.prefetchKind === "navigation" && entry.outcome === "cache-seeded",
      ),
    );

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(getPrefetchCache().get(routeTreeCacheKey)).not.toBe(expiredRouteTreeEntry);
    expect(getPrefetchCache().get(routeTreeCacheKey)?.snapshot?.renderedPathAndSearch).toBe(
      newRenderedPath,
    );
    const navigationEntry = Array.from(getPrefetchCache().values()).find(
      (entry) => entry.prefetchKind === "navigation",
    );
    expect(navigationEntry?.snapshot).toBeDefined();
    if (navigationEntry?.snapshot) {
      await expect(restoreRscResponse(navigationEntry.snapshot).text()).resolves.toBe(
        "fresh rendered page",
      );
    }
  });

  it("shares an in-flight router.prefetch with navigation instead of refetching (#2707)", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ];
    const deferred = createDeferredResponse();
    let fetchedUrl: string | undefined;
    const fetch = vi.fn((input: RequestInfo | URL) => {
      fetchedUrl = toRscUrlString(input);
      return deferred.promise;
    });
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/dashboard");
    await waitForPrefetchSetup(() => fetch.mock.calls.length > 0);
    if (fetchedUrl === undefined) {
      throw new Error("Expected router.prefetch to fetch an RSC URL");
    }

    let settled = false;
    const consumedPromise = consumePrefetchResponseForNavigation(fetchedUrl, null, null).then(
      (snapshot) => {
        settled = true;
        return snapshot;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);

    deferred.resolve(new Response("flight", { headers: { "content-type": "text/x-component" } }));
    const consumed = await consumedPromise;
    expect(consumed).not.toBeNull();
    if (consumed === null) return;
    await expect(restoreRscResponse(consumed).text()).resolves.toBe("flight");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("attaches onInvalidate when reuse matches an entry under a different _rsc variant (#2707)", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ];
    // Seed a reusable entry the way a <Link prefetch={true}> would, under a
    // different `_rsc` cache-busting variant than router.prefetch computes.
    const aliasRscUrl = "/dashboard?_rsc=linkvariant";
    prefetchRscResponse(
      aliasRscUrl,
      Promise.resolve(new Response("flight", { headers: { "content-type": "text/x-component" } })),
      null,
      null,
      undefined,
      { cacheForNavigation: true },
    );
    await waitForPrefetchSetup(
      () => getPrefetchCache().get(aliasRscUrl)?.outcome === "cache-seeded",
    );

    const fetch = vi.fn();
    const onInvalidate = vi.fn();
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/dashboard", { onInvalidate });
    // The prefetch closure awaits module imports before it reaches the
    // freshness gate; wait for the observable registration instead of a
    // fixed microtask count.
    await waitForPrefetchSetup(
      () => (getPrefetchCache().get(aliasRscUrl)?.onInvalidateCallbacks?.size ?? 0) > 0,
    );

    // The alias entry satisfied the freshness gate: no new request, and the
    // callback must be registered on the matched entry, not the absent exact
    // cache key.
    expect(fetch).not.toHaveBeenCalled();

    invalidatePrefetchCache();
    expect(onInvalidate).toHaveBeenCalledTimes(1);
  });

  it("notifies onInvalidate when a learning-only prefetch is superseded (#2707)", async () => {
    // A loading-shell route: the default `kind` resolves to learning-only, and
    // a later `kind: "full"` upgrades the same URL to a reusable entry.
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: true, patternParts: ["reports"], isDynamic: false },
    ];
    let fetchedUrl: string | undefined;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      fetchedUrl = toRscUrlString(input);
      return new Response("flight", { headers: { "content-type": "text/x-component" } });
    });
    (globalThis as any).fetch = fetch;

    const onInvalidate = vi.fn();
    appRouterInstance.prefetch("/reports", { onInvalidate });
    await waitForPrefetchSetup(() => fetch.mock.calls.length > 0);
    if (fetchedUrl === undefined) {
      throw new Error("Expected router.prefetch to fetch an RSC URL");
    }
    const learningKey = AppElementsWire.encodeCacheKey(fetchedUrl, null);
    await waitForPrefetchSetup(
      () => getPrefetchCache().get(learningKey)?.outcome === "cache-seeded",
    );

    // The upgrade discards the learning-only entry. Its subscriber must be told
    // the payload is gone rather than have the callback silently dropped.
    appRouterInstance.prefetch("/reports", { kind: "full" });
    await waitForPrefetchSetup(() => onInvalidate.mock.calls.length > 0);
    expect(onInvalidate).toHaveBeenCalledTimes(1);
  });

  it("aborts an in-flight learning-only request when a full prefetch supersedes it (#2707)", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: true, patternParts: ["reports"], isDynamic: false },
    ];
    let firstSignal: AbortSignal | undefined;
    const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (fetch.mock.calls.length === 1) {
        firstSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          firstSignal?.addEventListener("abort", () => reject(firstSignal?.reason), { once: true });
        });
      }
      return Promise.resolve(
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
      );
    });
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/reports");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);

    appRouterInstance.prefetch("/reports", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 2);

    expect(firstSignal?.aborted).toBe(true);
    await waitForPrefetchSetup(() =>
      [...getPrefetchCache().values()].some((entry) => entry.outcome === "cache-seeded"),
    );
  });

  it("keeps an abort control while a superseded response body is streaming (#2707)", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: true, patternParts: ["reports"], isDynamic: false },
    ];
    let firstSignal: AbortSignal | undefined;
    const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (fetch.mock.calls.length === 1) {
        firstSignal = init?.signal ?? undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            firstSignal?.addEventListener("abort", () => controller.error(firstSignal?.reason), {
              once: true,
            });
          },
        });
        // Headers resolve immediately while arrayBuffer() remains pending.
        return Promise.resolve(
          new Response(body, { headers: { "content-type": "text/x-component" } }),
        );
      }
      return Promise.resolve(
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
      );
    });
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/reports");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    // Allow fetch()'s resolved Response to enter snapshotRscResponse(), where
    // its body remains in flight and continues to own a queue slot.
    await Promise.resolve();
    await Promise.resolve();

    appRouterInstance.prefetch("/reports", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 2);

    expect(firstSignal?.aborted).toBe(true);
    await waitForPrefetchSetup(() =>
      [...getPrefetchCache().values()].some((entry) => entry.outcome === "cache-seeded"),
    );
  });

  it("resolves relative router.prefetch policy from the call-time URL (#2707)", async () => {
    const window = (globalThis as any).window;
    window.location.pathname = "/docs/current";
    window.location.href = "http://localhost/docs/current";
    window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: ["docs", "next"], isDynamic: false },
    ];
    let fetchedUrl: string | undefined;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      fetchedUrl = toRscUrlString(input);
      return new Response("flight", { headers: { "content-type": "text/x-component" } });
    });
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("next");
    // Policy and ownership resolution run after dynamic imports. Moving the
    // browser URL in the same task must not make the relative href resolve from
    // this later location.
    window.location.pathname = "/elsewhere";
    window.location.href = "http://localhost/elsewhere";

    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    if (fetchedUrl === undefined) throw new Error("Expected the relative prefetch to fetch");
    expect(new URL(fetchedUrl, "http://localhost").pathname).toBe("/docs/next");
    const cacheKey = AppElementsWire.encodeCacheKey(fetchedUrl, null);
    await waitForPrefetchSetup(() => getPrefetchCache().get(cacheKey)?.outcome === "cache-seeded");
    expect(consumePrefetchResponse(fetchedUrl, null, null)).not.toBeNull();
  });

  it("resolves router.prefetch policy for a // pathname on the app origin", async () => {
    // "/.//a//attacker.example/p" is a local href whose pathname is
    // "//a//attacker.example/p". Next.js prefetches that pathname on the app
    // origin, so the route policy must see it too, not a URL on host "a".
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: false,
        patternParts: ["a", "attacker.example", "p"],
        isDynamic: false,
      },
    ];
    let fetchedUrl: string | undefined;
    let fetchedHeaders: Headers | undefined;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchedUrl = toRscUrlString(input);
      fetchedHeaders = new Headers(init?.headers);
      return new Response("flight", { headers: { "content-type": "text/x-component" } });
    });
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/.//a//attacker.example/p");

    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    if (fetchedUrl === undefined) throw new Error("Expected router.prefetch to fetch");
    const resolved = new URL(fetchedUrl, "http://localhost/");
    expect(resolved.origin).toBe("http://localhost");
    expect(resolved.pathname).toBe("//a//attacker.example/p");
    // The manifest route matched, so this is a navigation-reusable prefetch,
    // not the learning-only loading-shell fallback for unmatched hrefs.
    expect(fetchedHeaders?.get("x-vinext-rsc-render-mode")).toBeNull();
    const cacheKey = AppElementsWire.encodeCacheKey(fetchedUrl, null);
    await waitForPrefetchSetup(() => getPrefetchCache().get(cacheKey)?.outcome === "cache-seeded");
    expect(consumePrefetchResponse(fetchedUrl, null, null)).not.toBeNull();
  });

  it("matches prefetch entries for // pathnames by their pathname on the app origin", async () => {
    // A pathname can begin with "//". Its first segment is a path segment, not
    // a host. The server reports the rendered path raw, so its alias key is
    // "//a//attacker.example/z" and must not answer for the different page
    // "//attacker.example/z", which the request builder spells with "/.".
    const renderedPathAndSearch = "//a//attacker.example/z";
    const originalRscUrl = "/.//a//attacker.example/z?_rsc=one";

    prefetchRscResponse(
      originalRscUrl,
      Promise.resolve(
        new Response("flight", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_RENDERED_PATH_AND_SEARCH_HEADER]: encodeURIComponent(renderedPathAndSearch),
          },
        }),
      ),
      null,
      null,
    );
    await getPrefetchCache().get(originalRscUrl)?.pending;
    expect(getPrefetchCache().has(renderedPathAndSearch)).toBe(true);

    expect(hasPrefetchCacheEntryForNavigation("/.//attacker.example/z?_rsc=two", null, null)).toBe(
      false,
    );
    expect(peekPrefetchResponseForNavigation("/.//attacker.example/z?_rsc=two", null, null)).toBe(
      null,
    );
    expect(
      hasPrefetchCacheEntryForNavigation("/.//a//attacker.example/z?_rsc=two", null, null),
    ).toBe(true);
  });

  it("does not repopulate the prefetch cache across an invalidation (#2707)", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ];
    const fetch = vi.fn(
      async () => new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;

    // router.refresh() reaches invalidatePrefetchCache() while this closure is
    // still awaiting its policy import, i.e. before it registers anything.
    appRouterInstance.prefetch("/dashboard");
    invalidatePrefetchCache();

    await settlePrefetchSetup();

    // The entry would have been built from the pre-refresh cache generation.
    expect(fetch).not.toHaveBeenCalled();
    expect(getPrefetchCache().size).toBe(0);
  });

  // A navigation cancels prefetch setup only for the route it is about to
  // fetch itself. These two cases differ only in where the navigation goes, so
  // together they pin the scoping: a global "any navigation cancels everything"
  // rule passes the first and fails the second.
  it("cancels prefetch setup superseded by a navigation to the same route (#2707)", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ];
    const fetch = vi.fn(
      async () => new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/dashboard");
    appRouterInstance.push("/dashboard");

    await settlePrefetchSetup();

    // The navigation fetches /dashboard itself; a late prefetch would make it
    // two requests for one route.
    expect(fetch).not.toHaveBeenCalled();
  });

  it("cancels prefetch setup when only the navigation hash differs (#2707)", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ];
    const fetch = vi.fn(
      async () => new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/dashboard");
    appRouterInstance.push("/dashboard#details");

    await settlePrefetchSetup();

    // Hash fragments never reach an RSC request, so these are the same data
    // destination and the late prefetch would duplicate navigation's fetch.
    expect(fetch).not.toHaveBeenCalled();
  });

  it("leaves prefetch setup alone when the navigation goes elsewhere (#2707)", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
      { canPrefetchLoadingShell: false, patternParts: ["settings"], isDynamic: false },
    ];
    let fetchedUrl: string | undefined;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      fetchedUrl = toRscUrlString(input);
      return new Response("flight", { headers: { "content-type": "text/x-component" } });
    });
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/dashboard");
    appRouterInstance.push("/settings");

    await settlePrefetchSetup();

    // Nothing else is going to fetch /dashboard, so dropping it here would make
    // an explicit prefetch depend on unrelated navigation timing.
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetchedUrl).toContain("/dashboard");
  });

  it("keeps onInvalidate alive after navigation consumes the prefetch (#2707)", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ];
    let fetchedUrl: string | undefined;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      fetchedUrl = toRscUrlString(input);
      return new Response("flight", { headers: { "content-type": "text/x-component" } });
    });
    (globalThis as any).fetch = fetch;

    const onInvalidate = vi.fn();
    appRouterInstance.prefetch("/dashboard", { onInvalidate });
    await waitForPrefetchSetup(() => fetch.mock.calls.length > 0);
    if (fetchedUrl === undefined) {
      throw new Error("Expected router.prefetch to fetch an RSC URL");
    }
    const cacheKey = AppElementsWire.encodeCacheKey(fetchedUrl, null);
    await waitForPrefetchSetup(() => getPrefetchCache().get(cacheKey)?.outcome === "cache-seeded");

    // Navigation takes the payload; the cache entry is gone but the
    // subscription must outlive it.
    expect(consumePrefetchResponse(fetchedUrl, null, null)).not.toBeNull();
    expect(getPrefetchCache().get(cacheKey)).toBeUndefined();
    expect(onInvalidate).not.toHaveBeenCalled();

    invalidatePrefetchCache();
    expect(onInvalidate).toHaveBeenCalledTimes(1);
    // Fires exactly once, matching Next.js's prefetch-task contract.
    invalidatePrefetchCache();
    expect(onInvalidate).toHaveBeenCalledTimes(1);
  });

  it('caches kind: "full" router.prefetch for navigation on loading-shell routes (#2707)', async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: true, patternParts: ["reports"], isDynamic: false },
    ];
    let fetchedUrl: string | undefined;
    let fetchedHeaders: Headers | undefined;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchedUrl = toRscUrlString(input);
      fetchedHeaders = init?.headers as Headers;
      return new Response("flight", { headers: { "content-type": "text/x-component" } });
    });
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/reports", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length > 0);
    if (fetchedUrl === undefined) {
      throw new Error("Expected router.prefetch to fetch an RSC URL");
    }
    // A full prefetch requests the complete payload: the wire protocol
    // suppresses Next-Router-Prefetch (matches Link's prefetch={true}).
    expect(fetchedHeaders?.get("Next-Router-Prefetch")).toBeNull();
    expect(fetchedHeaders?.get("Next-Router-Segment-Prefetch")).toBeNull();

    const cacheKey = AppElementsWire.encodeCacheKey(fetchedUrl, null);
    await waitForPrefetchSetup(() => getPrefetchCache().get(cacheKey)?.outcome === "cache-seeded");

    expect(consumePrefetchResponse(fetchedUrl, null, null)).not.toBeNull();
  });

  it("keeps default-kind router.prefetch learning-only on loading-shell routes (#2707)", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: true, patternParts: ["reports"], isDynamic: false },
    ];
    let fetchedUrl: string | undefined;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      fetchedUrl = toRscUrlString(input);
      return new Response("flight", { headers: { "content-type": "text/x-component" } });
    });
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/reports");
    await waitForPrefetchSetup(() => fetch.mock.calls.length > 0);
    if (fetchedUrl === undefined) {
      throw new Error("Expected router.prefetch to fetch an RSC URL");
    }

    const cacheKey = AppElementsWire.encodeCacheKey(fetchedUrl, null);
    await waitForPrefetchSetup(() => getPrefetchCache().get(cacheKey)?.outcome === "cache-seeded");
    expect(consumePrefetchResponse(fetchedUrl, null, null)).toBeNull();
  });

  it("keeps automatic loading shells on the static window across dynamic bounds (#2937)", async () => {
    // Next.js parity:
    // test/e2e/app-dir/app-client-cache/client-cache.experimental.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/app-client-cache/client-cache.experimental.test.ts
    // A loading-boundary prefetch contains static shell data. Next keeps that
    // shell cached when the same Link is hovered again, even though the
    // default dynamic stale time reported by the server is zero.
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: true, patternParts: ["items", ":slug"], isDynamic: true },
    ];
    const dynamicStaleTimes = new Map([
      ["alpha", 0],
      ["bravo", 60],
      ["charlie", 600],
    ]);
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const pathname = new URL(toRscUrlString(input), "http://localhost").pathname;
      const slug = pathname.split("/").at(-1);
      const dynamicStaleTime = slug === undefined ? undefined : dynamicStaleTimes.get(slug);
      if (dynamicStaleTime === undefined) throw new Error(`Unexpected prefetch URL: ${pathname}`);
      return new Response("loading shell", {
        headers: {
          "content-type": "text/x-component",
          [VINEXT_DYNAMIC_STALE_TIME_HEADER]: String(dynamicStaleTime),
        },
      });
    });
    (globalThis as any).fetch = fetch;

    for (const [slug, dynamicStaleTime] of dynamicStaleTimes) {
      appRouterInstance.prefetch(`/items/${slug}`);
      await waitForPrefetchSetup(() =>
        Array.from(getPrefetchCache().values()).some(
          (entry) =>
            entry.snapshot?.dynamicStaleTimeSeconds === dynamicStaleTime &&
            entry.outcome === "cache-seeded" &&
            entry.pending === undefined,
        ),
      );

      const entry = Array.from(getPrefetchCache().values()).find(
        (candidate) => candidate.snapshot?.dynamicStaleTimeSeconds === dynamicStaleTime,
      );
      expect(entry).toBeDefined();
      if (!entry) return;
      expect(entry.cacheForNavigation).toBe(false);
      expect(entry.optimisticRouteShell).toBe(true);
      expect(entry.expiresAt).toBe(entry.timestamp + PREFETCH_CACHE_TTL);
    }

    appRouterInstance.prefetch("/items/alpha");
    await settlePrefetchSetup();
    expect(fetch).toHaveBeenCalledTimes(dynamicStaleTimes.size);
  });

  it("dedupes pending and fresh Cache Components encoded dynamic router.prefetch calls but refetches after expiry", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/encoded-slash-params/encoded-slash-params.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/segment-cache/encoded-slash-params/encoded-slash-params.test.ts
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: [":slug"], isDynamic: true },
    ];
    const firstResponse = createDeferredResponse();
    const fetch = vi
      .fn<(input: RequestInfo | URL) => Promise<Response>>()
      .mockImplementationOnce(() => firstResponse.promise)
      .mockResolvedValue(
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
      );
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/foo%2Fbar");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);

    // A concurrent call shares the exact pending learning-only entry.
    appRouterInstance.prefetch("/foo%2Fbar");
    await settlePrefetchSetup();
    expect(fetch).toHaveBeenCalledTimes(1);

    firstResponse.resolve(
      new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    await waitForPrefetchSetup(() => {
      const entry = getPrefetchCache().values().next().value;
      return entry?.outcome === "cache-seeded" && entry.pending === undefined;
    });
    const entry = getPrefetchCache().values().next().value;
    expect(entry?.cacheForNavigation).toBe(false);
    expect(entry?.expiresAt).toEqual(expect.any(Number));

    // A settled but fresh learning-only entry still suppresses a duplicate.
    appRouterInstance.prefetch("/foo%2Fbar");
    await settlePrefetchSetup();
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.spyOn(Date, "now").mockReturnValue((entry?.expiresAt ?? 0) + 1);
    appRouterInstance.prefetch("/foo%2Fbar");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("promotes a queued prefetch when navigation consumes it (#2722)", async () => {
    // Every route is navigation-reusable, so the queued 5th prefetch is one a
    // navigation will actually try to await.
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = Array.from(
      { length: 5 },
      (_unused, index) => ({
        canPrefetchLoadingShell: false,
        patternParts: [`dashboard-${index}`],
        isDynamic: false,
      }),
    );
    const requestedUrls: string[] = [];
    const deferredResponses: Array<(response: Response) => void> = [];
    const fetch = vi.fn((input: RequestInfo | URL) => {
      requestedUrls.push(toRscUrlString(input));
      return new Promise<Response>((resolve) => {
        deferredResponses.push(resolve);
      });
    });
    (globalThis as any).fetch = fetch;

    // Occupy every low-priority slot before scheduling the request whose
    // promotion this test exercises. Prefetch setup hashes the RSC request
    // asynchronously, so starting all five together does not guarantee that
    // dashboard-4 is the request left in the queue.
    for (let index = 0; index < 4; index++) {
      appRouterInstance.prefetch(`/dashboard-${index}`);
    }
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 4);
    appRouterInstance.prefetch("/dashboard-4");

    // Four slots are occupied and none of their bodies have been read, so the
    // queued request has not been issued — but its entry is registered.
    await waitForPrefetchSetup(
      () =>
        fetch.mock.calls.length === 4 &&
        [...getPrefetchCache().keys()].some((key) => key.includes("dashboard-4")),
    );
    expect(fetch).toHaveBeenCalledTimes(4);

    const queuedCacheKey = [...getPrefetchCache().keys()].find((key) =>
      key.includes("dashboard-4"),
    );
    if (queuedCacheKey === undefined) {
      throw new Error("Expected the queued prefetch to hold a cache entry");
    }
    const queuedRscUrl = queuedCacheKey.split("\0")[0];

    // Navigating to the queued route must start its request rather than wait
    // for the four in-flight response bodies.
    const consumed = consumePrefetchResponseForNavigation(queuedRscUrl, null, null);
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 5);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(requestedUrls[4]).toBe(queuedRscUrl);

    // The occupying prefetches are still unresolved at this point.
    deferredResponses[4](
      new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    const snapshot = await consumed;
    expect(snapshot).not.toBeNull();

    for (const resolve of deferredResponses.slice(0, 4)) {
      resolve(new Response("flight", { headers: { "content-type": "text/x-component" } }));
    }
  });

  it("removes a superseded learning-only request from the prefetch queue (#2707)", async () => {
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      ...Array.from({ length: 4 }, (_unused, index) => ({
        canPrefetchLoadingShell: false,
        patternParts: [`occupy-${index}`],
        isDynamic: false,
      })),
      { canPrefetchLoadingShell: true, patternParts: ["reports"], isDynamic: false },
    ];
    const requestedPrefetchHeaders: Array<string | null> = [];
    const deferredResponses: Array<(response: Response) => void> = [];
    const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      requestedPrefetchHeaders.push(new Headers(init?.headers).get("Next-Router-Prefetch"));
      return new Promise<Response>((resolve) => deferredResponses.push(resolve));
    });
    (globalThis as any).fetch = fetch;

    for (let index = 0; index < 4; index++) {
      appRouterInstance.prefetch(`/occupy-${index}`);
    }
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 4);

    // The learning-only request is queued behind the four occupied slots.
    appRouterInstance.prefetch("/reports");
    await waitForPrefetchSetup(() =>
      [...getPrefetchCache().keys()].some((key) => key.includes("reports")),
    );
    expect(fetch).toHaveBeenCalledTimes(4);

    // Upgrading to a full prefetch must remove that queued runner rather than
    // leave it ahead of the replacement request.
    appRouterInstance.prefetch("/reports", { kind: "full" });
    await settlePrefetchSetup();
    expect(fetch).toHaveBeenCalledTimes(4);

    deferredResponses[0](
      new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 5);
    expect(requestedPrefetchHeaders[4]).toBeNull();

    for (const resolve of deferredResponses.slice(1)) {
      resolve(new Response("flight", { headers: { "content-type": "text/x-component" } }));
    }
  });

  it("limits low-priority router.prefetch requests until queued responses are snapshotted", async () => {
    const deferredResponses: Array<{
      resolve: (response: Response) => void;
      promise: Promise<Response>;
    }> = [];
    const fetch = vi.fn(() => {
      let resolve!: (response: Response) => void;
      const promise = new Promise<Response>((resolveInner) => {
        resolve = resolveInner;
      });
      deferredResponses.push({ promise, resolve });
      return promise;
    });
    (globalThis as any).fetch = fetch;

    for (let i = 0; i < 5; i++) {
      appRouterInstance.prefetch(`/dashboard-${i}`);
    }

    await waitForPrefetchSetup(() => fetch.mock.calls.length === 4);
    expect(fetch).toHaveBeenCalledTimes(4);

    deferredResponses[0].resolve(
      new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );

    await waitForPrefetchSetup(() => fetch.mock.calls.length === 5);
    expect(fetch).toHaveBeenCalledTimes(5);

    for (const deferred of deferredResponses.slice(1)) {
      deferred.resolve(new Response("flight", { headers: { "content-type": "text/x-component" } }));
    }
  });

  it("awaits an in-flight prefetch instead of missing the navigation cache", async () => {
    const rscUrl = "/dashboard.rsc";
    const deferred = createDeferredResponse();
    let settled = false;

    prefetchRscResponse(rscUrl, deferred.promise, null, null);

    const consumedPromise = consumePrefetchResponseForNavigation(rscUrl, null, null).then(
      (snapshot) => {
        settled = true;
        return snapshot;
      },
    );

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(getPrefetchCache().get(rscUrl)?.outcome).toBe("pending");

    deferred.resolve(new Response("flight", { headers: { "content-type": "text/x-component" } }));

    const consumed = await consumedPromise;
    expect(settled).toBe(true);
    expect(consumed).not.toBeNull();
    if (consumed === null) return;
    await expect(restoreRscResponse(consumed).text()).resolves.toBe("flight");
    expect(getPrefetchCache().has(rscUrl)).toBe(false);
    expect(getPrefetchedUrls().has(rscUrl)).toBe(false);
  });

  it("fetches instead of waiting on a gated prefetch held by the revalidation cooldown", async () => {
    // Next.js navigations never wait on a prefetch, so the 300ms cooldown after
    // a revalidating Server Action never delays one (REVALIDATION_COOLDOWN_MS in
    // client/components/segment-cache/scheduler.ts).
    vi.useFakeTimers();
    try {
      const queue =
        await import("../packages/vinext/src/shims/internal/app-prefetch-fetch-queue.js");
      const rscUrl = "/dashboard.rsc";
      const deferred = createDeferredResponse();
      prefetchRscResponse(rscUrl, queue.markGatedAppPrefetchFetch(deferred.promise), null, null);

      queue.startAppPrefetchRevalidationCooldown();
      await expect(consumePrefetchResponseForNavigation(rscUrl, null, null)).resolves.toBeNull();
      expect(getPrefetchCache().get(rscUrl)?.outcome).toBe("pending");

      // A navigation already waiting stops when a revalidation starts a cooldown.
      await vi.advanceTimersByTimeAsync(300);
      const waiting = consumePrefetchResponseForNavigation(rscUrl, null, null);
      await Promise.resolve();
      queue.startAppPrefetchRevalidationCooldown();
      await expect(waiting).resolves.toBeNull();

      // Once the cooldown ends the gated prefetch is in flight, so the
      // navigation waits on it again.
      await vi.advanceTimersByTimeAsync(300);
      const consumed = consumePrefetchResponseForNavigation(rscUrl, null, null);
      deferred.resolve(new Response("flight", { headers: { "content-type": "text/x-component" } }));
      await expect(consumed).resolves.not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fetches instead of waiting on a route-tree-gated router.prefetch during the cooldown", async () => {
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: true,
        patternParts: [":rootParam"],
        isDynamic: true,
        hasRootParams: true,
      },
    ];
    const routeTree = createDeferredResponse();
    const fetch = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockImplementationOnce(() => routeTree.promise);
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/aaa");
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    const [cacheKey, entry] = Array.from(getPrefetchCache().entries()).find(
      ([, candidate]) => candidate.prefetchKind === "navigation",
    )!;
    expect(entry.outcome).toBe("pending");

    const queue = await import("../packages/vinext/src/shims/internal/app-prefetch-fetch-queue.js");
    queue.startAppPrefetchRevalidationCooldown();
    // The payload stage will be held, so the navigation fetches its own
    // response instead of waiting out the cooldown.
    const consumed = await Promise.race([
      consumePrefetchResponseForNavigation(cacheKey, null, null),
      new Promise((resolve) => setTimeout(() => resolve("waited"), 100)),
    ]);
    expect(consumed).toBeNull();

    routeTree.resolve(new Response("tree", { headers: { "content-type": "text/x-component" } }));
    await new Promise((resolve) => setTimeout(resolve, 350));
    await settlePrefetchSetup();
  });

  it("fetches instead of sending a queued prefetch held by the revalidation cooldown", async () => {
    vi.useFakeTimers();
    try {
      const queue =
        await import("../packages/vinext/src/shims/internal/app-prefetch-fetch-queue.js");
      const rscUrl = "/dashboard.rsc";
      const fetcher = vi.fn(
        async () => new Response("flight", { headers: { "content-type": "text/x-component" } }),
      );
      queue.startAppPrefetchRevalidationCooldown();
      prefetchRscResponse(rscUrl, queue.scheduleAppPrefetchFetch(fetcher, "high"), null, null);

      // The navigation neither sends the held prefetch early nor waits for it.
      await expect(consumePrefetchResponseForNavigation(rscUrl, null, null)).resolves.toBeNull();
      expect(fetcher).not.toHaveBeenCalled();

      // The prefetch still goes out once the cooldown ends.
      await vi.advanceTimersByTimeAsync(300);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await expect(
        consumePrefetchResponseForNavigation(rscUrl, null, null),
      ).resolves.not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors an explicit fallback stale window above the minimum for prefetched responses", async () => {
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const rscUrl = "/auto-full.rsc";

    prefetchRscResponse(
      rscUrl,
      Promise.resolve(new Response("flight", { headers: { "content-type": "text/x-component" } })),
      null,
      null,
      undefined,
      { fallbackTtlMs: 60_000 },
    );
    await getPrefetchCache().get(rscUrl)?.pending;

    expect(getPrefetchCache().get(rscUrl)?.expiresAt).toBe(now + 60_000);
  });

  it("floors explicit fallback stale windows for prefetched responses", async () => {
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const rscUrl = "/short-static-stale-prefetch.rsc";

    prefetchRscResponse(
      rscUrl,
      Promise.resolve(new Response("flight", { headers: { "content-type": "text/x-component" } })),
      null,
      null,
      undefined,
      { fallbackTtlMs: 5_000 },
    );
    await getPrefetchCache().get(rscUrl)?.pending;

    // Ported from Next.js segment-cache prefetch behavior:
    // packages/next/src/client/components/segment-cache/cache.ts:getStaleTimeMs
    // clamps all configured prefetch stale times to at least 30s.
    expect(getPrefetchCache().get(rscUrl)?.expiresAt).toBe(now + 30_000);
  });

  it("defaults optimistic loading shells to the static prefetch window", async () => {
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const rscUrl = "/implicit-loading-shell.rsc";

    prefetchRscResponse(
      rscUrl,
      Promise.resolve(
        new Response("loading shell", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "0",
          },
        }),
      ),
      null,
      null,
      undefined,
      { cacheForNavigation: false, optimisticRouteShell: true },
    );
    await getPrefetchCache().get(rscUrl)?.pending;

    const entry = getPrefetchCache().get(rscUrl);
    expect(entry?.prefetchKind).toBe("loading-shell");
    expect(entry?.expiresAt).toBe(now + PREFETCH_CACHE_TTL);
  });

  it("expires a zero dynamic stale time immediately instead of flooring it", async () => {
    // Every dynamic render emits this header (app-page-render.ts defaults it
    // to `experimental.staleTimes.dynamic`, which is 0). Next keeps the two
    // stale-time dimensions on separate rules: the cacheLife/router header
    // goes through `getStaleTimeMs`'s 30s floor, but the dynamic bound goes
    // through `computeDynamicStaleAt` (segment-cache/bfcache.ts), which
    // applies no floor. Flooring it here would license 30s of reuse for a
    // credentialed dynamic payload the route asked never to be reused.
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const rscUrl = "/zero-stale-prefetch.rsc";

    prefetchRscResponse(
      rscUrl,
      Promise.resolve(
        new Response("flight", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "0",
          },
        }),
      ),
      null,
      null,
      undefined,
      { fallbackTtlMs: PREFETCH_CACHE_TTL },
    );
    await getPrefetchCache().get(rscUrl)?.pending;

    expect(getPrefetchCache().get(rscUrl)?.expiresAt).toBe(now);
    expect(consumePrefetchResponse(rscUrl, null, null)).toBeNull();
  });

  it("hands an in-flight zero-stale prefetch to its waiting navigation exactly once", async () => {
    // Next applies the dynamic stale time to visited/BFCache reuse after the
    // navigation. It does not discard the request that the navigation is
    // already waiting for. The handoff is ownership transfer, not a later
    // cache hit: a settled zero-stale entry must still be unavailable to a
    // navigation that did not claim it while it was in flight.
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const rscUrl = "/zero-stale-in-flight-prefetch.rsc";
    const deferred = createDeferredResponse();

    prefetchRscResponse(rscUrl, deferred.promise, null, null, undefined, {
      fallbackTtlMs: PREFETCH_CACHE_TTL,
    });
    const consumedPromise = consumePrefetchResponseForNavigation(rscUrl, null, null);

    deferred.resolve(
      new Response("flight", {
        headers: {
          "content-type": "text/x-component",
          [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "0",
        },
      }),
    );

    const consumed = await consumedPromise;
    expect(consumed).not.toBeNull();
    await expect(restoreRscResponse(consumed!).text()).resolves.toBe("flight");
    expect(getPrefetchCache().has(rscUrl)).toBe(false);
    expect(consumePrefetchResponse(rscUrl, null, null)).toBeNull();
  });

  it("does not transfer a zero-stale prefetch after its waiting navigation is superseded", async () => {
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const rscUrl = "/superseded-zero-stale-prefetch.rsc";
    const deferred = createDeferredResponse();
    let isCurrentNavigation = true;

    prefetchRscResponse(rscUrl, deferred.promise, null, null, undefined, {
      fallbackTtlMs: PREFETCH_CACHE_TTL,
    });
    const consumedPromise = consumePrefetchResponseForNavigation(rscUrl, null, null, {
      shouldConsume: () => isCurrentNavigation,
    });

    isCurrentNavigation = false;
    deferred.resolve(
      new Response("flight", {
        headers: {
          "content-type": "text/x-component",
          [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "0",
        },
      }),
    );

    await expect(consumedPromise).resolves.toBeNull();
    expect(consumePrefetchResponse(rscUrl, null, null)).toBeNull();
  });

  it("keeps the configured static window for an explicit full prefetch of dynamic content", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/metadata/segment-cache-metadata.test.ts
    // "Because the link is prefetched with prefetch={true}, we should be able
    // to prefetch the title, even though it's dynamic." `prefetch={true}` opts
    // into caching dynamic content, so it keeps the floored static window that
    // Next gives a `full` prefetch rather than expiring at the dynamic bound.
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const rscUrl = "/full-prefetch-dynamic.rsc";

    const staticStaleTimeMs = 180_000;
    prefetchRscResponse(
      rscUrl,
      Promise.resolve(
        new Response("flight", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_STALE_TIME_PENDING_HEADER]: "1",
          },
        }),
      ),
      null,
      null,
      undefined,
      { fallbackTtlMs: staticStaleTimeMs, dynamicStaleTime: "full-prefetch" },
    );
    await getPrefetchCache().get(rscUrl)?.pending;

    expect(getPrefetchCache().get(rscUrl)?.expiresAt).toBe(now + staticStaleTimeMs);
  });

  it("keeps a nonzero completed dynamic bound for an explicit full prefetch", async () => {
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const rscUrl = "/full-prefetch-dynamic-override.rsc";

    prefetchRscResponse(
      rscUrl,
      Promise.resolve(
        new Response("flight", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "60",
          },
        }),
      ),
      null,
      null,
      undefined,
      { fallbackTtlMs: 300_000, dynamicStaleTime: "full-prefetch" },
    );
    await getPrefetchCache().get(rscUrl)?.pending;

    expect(getPrefetchCache().get(rscUrl)?.expiresAt).toBe(now + 60_000);
  });

  it("uses completed cacheLife for prefetch expiry without changing the dynamic BFCache bound", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/staleness/segment-cache-stale-time.test.ts
    // Runtime-prefetch freshness comes from cacheLife, while staleTimes.dynamic
    // independently bounds visited/BFCache reuse.
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const rscUrl = "/cache-life-prefetch.rsc";

    prefetchRscResponse(
      rscUrl,
      Promise.resolve(
        new Response(
          appendRscCompletionMetadata(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("flight"));
                controller.close();
              },
            }),
            () => ({ dynamicStaleTimeSeconds: 30, serverStaleTimeSeconds: 240 }),
          ),
          {
            headers: {
              "content-type": "text/x-component",
              [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "30",
              [VINEXT_RSC_COMPLETION_METADATA_HEADER]: "1",
            },
          },
        ),
      ),
      null,
      null,
      undefined,
      { fallbackTtlMs: 300_000 },
    );
    await getPrefetchCache().get(rscUrl)?.pending;

    const snapshot = getPrefetchCache().get(rscUrl)?.snapshot;
    expect(getPrefetchCache().get(rscUrl)?.expiresAt).toBe(now + 240_000);
    expect(snapshot?.serverStaleTime).toEqual({ kind: "resolved", seconds: 240 });
    expect(resolveCachedRscResponseTtlMs(snapshot!, 300_000)).toBe(30_000);
  });

  it("floors a shorter-than-minimum cacheLife stale time for prefetch entries", async () => {
    // cacheLife({ stale: 1 }) is honored verbatim by the visited-response cache
    // but floored here: Next.js's getStaleTimeMs clamps prefetch stale times to
    // 30s so a too-short server value cannot prevent prefetching from ever
    // paying off.
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const rscUrl = "/tiny-cache-life-prefetch.rsc";

    prefetchRscResponse(
      rscUrl,
      Promise.resolve(
        new Response("flight", {
          headers: {
            "content-type": "text/x-component",
            [NEXT_ROUTER_STALE_TIME_HEADER]: "1",
          },
        }),
      ),
      null,
      null,
      undefined,
      { fallbackTtlMs: PREFETCH_CACHE_TTL },
    );
    await getPrefetchCache().get(rscUrl)?.pending;

    expect(getPrefetchCache().get(rscUrl)?.expiresAt).toBe(now + 30_000);
  });

  it("bounds a pending-stale cold response at the floor instead of the fallback TTL", async () => {
    // A cacheable render streamed before its cacheLife resolved (#961 keeps
    // cold responses non-blocking) advertises no value, but the unresolved
    // claim — once floored — can never license less than 30s. Holding the
    // response for the 300s fallback would reproduce the headline bug on the
    // first prefetch of every entry epoch.
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const rscUrl = "/pending-stale-prefetch.rsc";

    prefetchRscResponse(
      rscUrl,
      Promise.resolve(
        new Response("flight", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_STALE_TIME_PENDING_HEADER]: "1",
          },
        }),
      ),
      null,
      null,
      undefined,
      { fallbackTtlMs: 300_000 },
    );
    await getPrefetchCache().get(rscUrl)?.pending;

    expect(getPrefetchCache().get(rscUrl)?.expiresAt).toBe(now + 30_000);
  });

  it("leaves a resolved in-flight prefetch for a newer navigation when the old navigation is stale", async () => {
    const rscUrl = "/dashboard.rsc";
    const deferred = createDeferredResponse();
    let currentNavigation = true;

    prefetchRscResponse(rscUrl, deferred.promise, null, null);

    const staleNavigationConsume = consumePrefetchResponseForNavigation(rscUrl, null, null, {
      shouldConsume: () => currentNavigation,
    });

    await Promise.resolve();
    currentNavigation = false;
    deferred.resolve(new Response("flight", { headers: { "content-type": "text/x-component" } }));

    await expect(staleNavigationConsume).resolves.toBeNull();
    expect(getPrefetchCache().get(rscUrl)?.outcome).toBe("cache-seeded");

    const consumed = await consumePrefetchResponseForNavigation(rscUrl, null, null);
    expect(consumed).not.toBeNull();
    if (consumed === null) return;
    await expect(restoreRscResponse(consumed).text()).resolves.toBe("flight");
    expect(getPrefetchCache().has(rscUrl)).toBe(false);
    expect(getPrefetchedUrls().has(rscUrl)).toBe(false);
  });

  it("sweeps expired entries before applying the byte LRU", () => {
    // Use fixed arbitrary values to avoid any dependency on the real wall clock
    const now = 1_000_000;
    const expired = now - PREFETCH_CACHE_TTL - 1_000; // 31s before `now`

    fillCache(2, expired, "/expired-", MAX_PREFETCH_CACHE_SIZE / 2);
    expect(getPrefetchCache().size).toBe(2);
    expect(getPrefetchedUrls().size).toBe(2);

    vi.spyOn(Date, "now").mockReturnValue(now);
    seedPrefetchResponseSnapshot("/new.rsc", {
      buffer: new TextEncoder().encode("new").buffer,
      contentType: "text/x-component",
      mountedSlotsHeader: null,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: "/new.rsc",
    });

    const cache = getPrefetchCache();
    expect(cache.size).toBe(1);
    expect(cache.has("/new.rsc")).toBe(true);
    // Evicted entries should be removed; the newly seeded entry remains.
    expect(getPrefetchedUrls().size).toBe(1);
  });

  it("evicts least-recently-used prefetched payloads by buffered byte size", () => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/memory-pressure/segment-cache-memory-pressure.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/memory-pressure/segment-cache-memory-pressure.test.ts
    // Use fixed arbitrary values to avoid any dependency on the real wall clock
    const now = 1_000_000;

    const oneMiB = 1024 * 1024;
    fillCache(51, now, "/page-", oneMiB);
    expect(getPrefetchCache().size).toBe(51);
    expect(getPrefetchedUrls().size).toBe(51);

    vi.spyOn(Date, "now").mockReturnValue(now);
    seedPrefetchResponseSnapshot("/new.rsc", {
      buffer: new ArrayBuffer(oneMiB),
      contentType: "text/x-component",
      mountedSlotsHeader: null,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: "/new.rsc",
    });

    const cache = getPrefetchCache();
    // 52 MiB exceeds the 50 MiB limit, so cleanup trims back to 90% capacity.
    expect(cache.size).toBe(45);
    expect(cache.has("/new.rsc")).toBe(true);
    expect(cache.has("/page-0.rsc")).toBe(false);
    expect(cache.has("/page-6.rsc")).toBe(false);
    expect(cache.has("/page-7.rsc")).toBe(true);
    expect(getPrefetchedUrls().has("/page-0.rsc")).toBe(false);
  });

  it("keeps recently touched entries during byte LRU cleanup", () => {
    // Use fixed arbitrary values to avoid any dependency on the real wall clock
    const now = 1_000_000;
    const oneMiB = 1024 * 1024;

    fillCache(51, now, "/page-", oneMiB);
    expect(getPrefetchCache().size).toBe(51);

    vi.spyOn(Date, "now").mockReturnValue(now);
    expect(hasPrefetchCacheEntryForNavigation("/page-1.rsc")).toBe(true);
    seedPrefetchResponseSnapshot("/new.rsc", {
      buffer: new ArrayBuffer(oneMiB),
      contentType: "text/x-component",
      mountedSlotsHeader: null,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: "/new.rsc",
    });

    const cache = getPrefetchCache();
    expect(cache.has("/page-0.rsc")).toBe(false);
    expect(cache.has("/page-1.rsc")).toBe(true);
    expect(getPrefetchedUrls().has("/page-0.rsc")).toBe(false);
    expect(getPrefetchedUrls().has("/page-1.rsc")).toBe(true);
  });

  it("skips pending prefetches when byte LRU cleanup needs to free memory", async () => {
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const pendingRscUrl = "/pending.rsc";
    const largeRscUrl = "/large.rsc";
    const pending = createDeferredResponse();

    prefetchRscResponse(pendingRscUrl, pending.promise, null, null);
    expect(getPrefetchCache().get(pendingRscUrl)?.outcome).toBe("pending");

    seedPrefetchResponseSnapshot(largeRscUrl, {
      buffer: new ArrayBuffer(MAX_PREFETCH_CACHE_SIZE + 1024 * 1024),
      contentType: "text/x-component",
      mountedSlotsHeader: null,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: largeRscUrl,
    });

    expect(getPrefetchCache().get(pendingRscUrl)?.outcome).toBe("pending");
    expect(getPrefetchCache().has(largeRscUrl)).toBe(false);

    pending.resolve(new Response("flight", { headers: { "content-type": "text/x-component" } }));
    await waitForPrefetchSetup(
      () => getPrefetchCache().get(pendingRscUrl)?.outcome === "cache-seeded",
    );
  });

  it("subtracts overwritten prefetch entries before applying the byte LRU", async () => {
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const largeRscUrl = "/large.rsc";

    seedPrefetchResponseSnapshot(largeRscUrl, {
      buffer: new ArrayBuffer(MAX_PREFETCH_CACHE_SIZE - 1024 * 1024),
      contentType: "text/x-component",
      mountedSlotsHeader: null,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: largeRscUrl,
    });

    prefetchRscResponse(
      largeRscUrl,
      Promise.resolve(new Response("x", { headers: { "content-type": "text/x-component" } })),
    );
    await waitForPrefetchSetup(
      () =>
        getPrefetchCache().get(largeRscUrl)?.outcome === "cache-seeded" &&
        getPrefetchCache().get(largeRscUrl)?.pending === undefined,
    );

    seedPrefetchResponseSnapshot("/small.rsc", {
      buffer: new ArrayBuffer(2 * 1024 * 1024),
      contentType: "text/x-component",
      mountedSlotsHeader: null,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: "/small.rsc",
    });

    expect(getPrefetchCache().has(largeRscUrl)).toBe(true);
    expect(getPrefetchCache().has("/small.rsc")).toBe(true);
  });

  // Regression for issue #1490: experimental.staleTimes.static should be
  // honored as the prefetch cache freshness window. The plugin injects
  // `process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME` (in seconds) at
  // build time; app-router-navigation.ts reads it when computing PREFETCH_CACHE_TTL.
  describe("staleTimes (#1490)", () => {
    const ORIGINAL_TTL_ENV = process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME;
    const ORIGINAL_DYNAMIC_TTL_ENV = process.env.__NEXT_CLIENT_ROUTER_DYNAMIC_STALETIME;

    afterEach(() => {
      if (ORIGINAL_TTL_ENV === undefined) {
        delete process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME;
      } else {
        process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME = ORIGINAL_TTL_ENV;
      }
      if (ORIGINAL_DYNAMIC_TTL_ENV === undefined) {
        delete process.env.__NEXT_CLIENT_ROUTER_DYNAMIC_STALETIME;
      } else {
        process.env.__NEXT_CLIENT_ROUTER_DYNAMIC_STALETIME = ORIGINAL_DYNAMIC_TTL_ENV;
      }
    });

    it("uses 30s when __NEXT_CLIENT_ROUTER_STATIC_STALETIME is unset", async () => {
      delete process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME;
      vi.resetModules();
      const nav = await import("../packages/vinext/src/shims/app-router-navigation.js");
      expect(nav.PREFETCH_CACHE_TTL).toBe(30_000);
    });

    it("converts seconds from __NEXT_CLIENT_ROUTER_STATIC_STALETIME into ms", async () => {
      process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME = "180";
      vi.resetModules();
      const nav = await import("../packages/vinext/src/shims/app-router-navigation.js");
      expect(nav.PREFETCH_CACHE_TTL).toBe(180_000);
    });

    it("uses the configured dynamic stale time for committed navigation snapshots", async () => {
      process.env.__NEXT_CLIENT_ROUTER_DYNAMIC_STALETIME = "30";
      process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME = "180";
      vi.resetModules();
      const nav = await import("../packages/vinext/src/shims/app-router-navigation.js");

      expect(nav.DYNAMIC_NAVIGATION_CACHE_TTL).toBe(30_000);
      expect(nav.PREFETCH_CACHE_TTL).toBe(180_000);
    });

    it("treats a freshly prefetched entry as reusable up to the configured TTL", async () => {
      process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME = "180";
      vi.resetModules();
      const nav = await import("../packages/vinext/src/shims/app-router-navigation.js");

      const cache = nav.getPrefetchCache();
      const prefetched = nav.getPrefetchedUrls();
      const rscUrl = "/dashboard.rsc";
      const now = 1_000_000;
      const snapshot = {
        buffer: new TextEncoder().encode("flight").buffer,
        contentType: "text/x-component",
        mountedSlotsHeader: null,
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: rscUrl,
      };

      cache.set(rscUrl, { outcome: "cache-seeded", snapshot, timestamp: now });
      prefetched.add(rscUrl);

      // 150 seconds later — within the configured 180s window, must reuse
      vi.spyOn(Date, "now").mockReturnValue(now + 150_000);
      expect(nav.consumePrefetchResponse(rscUrl, null, null)).toEqual(snapshot);
    });

    it("treats a stale entry as expired once the configured TTL elapses", async () => {
      process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME = "180";
      vi.resetModules();
      const nav = await import("../packages/vinext/src/shims/app-router-navigation.js");

      const cache = nav.getPrefetchCache();
      const prefetched = nav.getPrefetchedUrls();
      const rscUrl = "/dashboard.rsc";
      const now = 1_000_000;
      const snapshot = {
        buffer: new TextEncoder().encode("flight").buffer,
        contentType: "text/x-component",
        mountedSlotsHeader: null,
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: rscUrl,
      };

      cache.set(rscUrl, { outcome: "cache-seeded", snapshot, timestamp: now });
      prefetched.add(rscUrl);

      // 200 seconds later — past the 180s window, must NOT reuse
      vi.spyOn(Date, "now").mockReturnValue(now + 200_000);
      expect(nav.consumePrefetchResponse(rscUrl, null, null)).toBeNull();
    });

    it("allows automatic dynamic full prefetches to expire immediately", async () => {
      // The vulnerable shape: a route the prefetch policy treats as static
      // (no dynamic pattern segment, so the static 300s fallback applies) that
      // nonetheless renders dynamically. The server reports that by echoing
      // `staleTimes.dynamic` on every dynamic render, and the 300s static
      // fallback must not survive that signal.
      process.env.__NEXT_CLIENT_ROUTER_DYNAMIC_STALETIME = "0";
      process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME = "300";
      vi.resetModules();
      const nav = await import("../packages/vinext/src/shims/app-router-navigation.js");

      const rscUrl = "/dashboard.rsc";
      const now = 1_000_000;
      vi.spyOn(Date, "now").mockReturnValue(now);
      nav.prefetchRscResponse(
        rscUrl,
        Promise.resolve(
          new Response("flight", {
            headers: {
              "content-type": "text/x-component",
              [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "0",
            },
          }),
        ),
        null,
        null,
        undefined,
        { cacheForNavigation: true, fallbackTtlMs: nav.PREFETCH_CACHE_TTL },
      );

      const entry = nav.getPrefetchCache().get(rscUrl);
      await entry?.pending;

      expect(entry?.expiresAt).toBe(now);
      expect(nav.hasPrefetchCacheEntryForNavigation(rscUrl, null, null)).toBe(false);
      expect(nav.consumePrefetchResponse(rscUrl, null, null)).toBeNull();
    });

    it("keeps a learning-only full prefetch whose page rendered dynamically for the static window", async () => {
      // Next.js prefetches only the route tree of a page it renders
      // dynamically and keeps it for STATIC_STALETIME_MS; the page is fetched
      // on navigation whatever staleTimes.dynamic is.
      process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME = "300";
      vi.resetModules();
      const nav = await import("../packages/vinext/src/shims/app-router-navigation.js");
      const now = 1_000_000;
      vi.spyOn(Date, "now").mockReturnValue(now);
      const prefetch = (rscUrl: string, headers: Record<string, string>) => {
        nav.prefetchRscResponse(
          rscUrl,
          Promise.resolve(
            new Response("flight", { headers: { "content-type": "text/x-component", ...headers } }),
          ),
          null,
          null,
          undefined,
          {
            cacheForNavigation: true,
            dynamicStaleTime: "learning-only",
            fallbackTtlMs: nav.PREFETCH_CACHE_TTL,
          },
        );
        return nav.getPrefetchCache().get(rscUrl);
      };

      for (const seconds of ["0", "30"]) {
        const rscUrl = `/dynamic-${seconds}.rsc`;
        const entry = prefetch(rscUrl, { [VINEXT_DYNAMIC_STALE_TIME_HEADER]: seconds });
        await entry?.pending;
        expect(entry?.cacheForNavigation).toBe(false);
        expect(entry?.expiresAt).toBe(now + 300_000);
        expect(nav.hasFreshLearningOnlyPrefetchCacheEntry(rscUrl, null)).toBe(true);
        expect(nav.consumePrefetchResponse(rscUrl, null, null)).toBeNull();
      }

      // A static render stays reusable by a navigation.
      const staticEntry = prefetch("/static.rsc", {});
      await staticEntry?.pending;
      expect(staticEntry?.cacheForNavigation).toBe(true);
      expect(staticEntry?.expiresAt).toBe(now + 300_000);
      expect(nav.consumePrefetchResponse("/static.rsc", null, null)).not.toBeNull();
    });

    it("discards a learning-only prefetch only from the same mounted-slot context", async () => {
      vi.resetModules();
      const nav = await import("../packages/vinext/src/shims/app-router-navigation.js");
      const rscUrl = "/dashboard.rsc?_rsc=slot-a";
      nav.prefetchRscResponse(
        rscUrl,
        Promise.resolve(
          new Response("flight", {
            headers: {
              "content-type": "text/x-component",
              [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "0",
            },
          }),
        ),
        null,
        "slot-a",
        undefined,
        { cacheForNavigation: true, dynamicStaleTime: "learning-only" },
      );
      const entry = nav.getPrefetchCache().get(rscUrl);
      await entry?.pending;
      expect(entry?.cacheForNavigation).toBe(false);

      expect(
        nav.discardLearningOnlyPrefetchCacheEntry("/dashboard.rsc?_rsc=slot-b", null, "slot-b"),
      ).toBe(false);
      expect(nav.getPrefetchCache().get(rscUrl)).toBe(entry);
      expect(
        nav.discardLearningOnlyPrefetchCacheEntry("/dashboard.rsc?_rsc=other", null, "slot-a"),
      ).toBe(true);
      expect(nav.getPrefetchCache().has(rscUrl)).toBe(false);
    });
  });

  it("matches only search-agnostic optimistic shells across page search params", () => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/search-params/segment-cache-search-params.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/search-params/segment-cache-search-params.test.ts
    const cache = getPrefetchCache();
    const firstRscUrl = "/search-params/target-page?searchParam=a_PPR&_rsc=first";
    const secondRscUrl = "/search-params/target-page?searchParam=c_PPR&_rsc=second";
    const ordinaryShellRscUrl = "/search-params/target-page?searchParam=b_full&_rsc=full";

    cache.set(AppElementsWire.encodeCacheKey(ordinaryShellRscUrl, null), {
      cacheForNavigation: false,
      mountedSlotsHeader: null,
      optimisticRouteShell: true,
      outcome: "pending",
      pending: Promise.resolve(),
      timestamp: Date.now(),
    });
    expect(hasSearchAgnosticPrefetchShellForRoute(secondRscUrl, null, null)).toBe(false);

    cache.set(AppElementsWire.encodeCacheKey(firstRscUrl, null), {
      cacheForNavigation: false,
      mountedSlotsHeader: null,
      optimisticRouteShell: true,
      outcome: "pending",
      pending: Promise.resolve(),
      searchAgnosticShell: true,
      timestamp: Date.now(),
    });

    expect(hasSearchAgnosticPrefetchShellForRoute(secondRscUrl, null, null)).toBe(true);
    expect(hasPrefetchCacheEntryForNavigation(secondRscUrl, null, null)).toBe(false);
    // The URL's own shell isn't another query's: a repeat prefetch asks for it again.
    expect(
      hasSearchAgnosticPrefetchShellForRoute(
        "/search-params/target-page?searchParam=a_PPR&_rsc=repeat",
        null,
        null,
      ),
    ).toBe(false);
  });

  it("retains a zero-stale search-agnostic shell without making it navigation-reusable", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/search-params/segment-cache-search-params.test.ts
    // A search-agnostic PPR shell contains no query-dependent dynamic data.
    // Reusing its route shell for another search string is safe, while the
    // dynamic navigation response remains subject to staleTimes.dynamic: 0.
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const firstRscUrl = "/search-params/target-page?searchParam=a_PPR&_rsc=first";
    const secondRscUrl = "/search-params/target-page?searchParam=c_PPR&_rsc=second";

    prefetchRscResponse(
      firstRscUrl,
      Promise.resolve(
        new Response("search-agnostic shell", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_DYNAMIC_STALE_TIME_HEADER]: "0",
          },
        }),
      ),
      null,
      null,
      undefined,
      {
        cacheForNavigation: false,
        fallbackTtlMs: PREFETCH_CACHE_TTL,
        optimisticRouteShell: true,
        searchAgnosticShell: true,
      },
    );
    await getPrefetchCache().get(firstRscUrl)?.pending;

    expect(hasSearchAgnosticPrefetchShellForRoute(secondRscUrl, null, null)).toBe(true);
    expect(hasPrefetchCacheEntryForNavigation(secondRscUrl, null, null)).toBe(false);
    expect(consumePrefetchResponse(firstRscUrl, null, null)).toBeNull();
  });

  it("aliases full prefetch responses by their server-rendered path and search", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/search-params/segment-cache-search-params.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/search-params/segment-cache-search-params.test.ts
    const originalRscUrl =
      "/search-params/target-page?searchParam=rewritesToANewSearchParam&_rsc=first";
    const renderedPathAndSearch = "/search-params/target-page?searchParam=rewrittenSearchParam";
    const renderedRscUrl = `${renderedPathAndSearch}&_rsc=second`;

    prefetchRscResponse(
      originalRscUrl,
      Promise.resolve(
        new Response("flight", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_RENDERED_PATH_AND_SEARCH_HEADER]: encodeURIComponent(renderedPathAndSearch),
          },
        }),
      ),
      null,
      null,
    );
    await getPrefetchCache().get(originalRscUrl)?.pending;

    expect(hasPrefetchCacheEntryForNavigation(renderedRscUrl, null, null)).toBe(true);
    const peeked = peekPrefetchResponseForNavigation(renderedRscUrl, null, null);
    expect(peeked?.renderedPathAndSearch).toBe(renderedPathAndSearch);
    expect(await restoreRscResponse(peeked!).text()).toBe("flight");

    const consumed = consumePrefetchResponse(renderedRscUrl, null, null);
    expect(consumed?.renderedPathAndSearch).toBe(renderedPathAndSearch);
    expect(getPrefetchCache().has(originalRscUrl)).toBe(false);
    expect(getPrefetchCache().has(renderedPathAndSearch)).toBe(false);
  });

  it("seeds a committed navigation snapshot with the dynamic stale window", () => {
    const now = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const rscUrl = "/dynamic.rsc";
    const snapshot = {
      buffer: new TextEncoder().encode("flight").buffer,
      contentType: "text/x-component",
      mountedSlotsHeader: null,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: rscUrl,
    };

    seedPrefetchResponseSnapshot(rscUrl, snapshot);

    expect(getPrefetchCache().get(rscUrl)).toMatchObject({
      cacheForNavigation: true,
      expiresAt: now + DYNAMIC_NAVIGATION_CACHE_TTL,
      outcome: "cache-seeded",
      snapshot,
      timestamp: now,
    });
    expect(getPrefetchedUrls().has(rscUrl)).toBe(true);
  });

  it("uses per-response dynamic stale windows when consuming prefetched responses", () => {
    // Ported from Next.js: test/e2e/app-dir/segment-cache/staleness/segment-cache-per-page-dynamic-stale-time.test.ts
    const cache = getPrefetchCache();
    const prefetched = getPrefetchedUrls();
    const now = 1_000_000;
    const snapshot60 = {
      buffer: new TextEncoder().encode("dynamic-60").buffer,
      contentType: "text/x-component",
      dynamicStaleTimeSeconds: 60,
      mountedSlotsHeader: null,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: "/dynamic-stale-60.rsc",
    };
    const snapshot10 = {
      buffer: new TextEncoder().encode("dynamic-10").buffer,
      contentType: "text/x-component",
      dynamicStaleTimeSeconds: 10,
      mountedSlotsHeader: null,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: "/dynamic-stale-10.rsc",
    };

    cache.set(snapshot60.url, { outcome: "cache-seeded", snapshot: snapshot60, timestamp: now });
    cache.set(snapshot10.url, { outcome: "cache-seeded", snapshot: snapshot10, timestamp: now });
    prefetched.add(snapshot60.url);
    prefetched.add(snapshot10.url);

    vi.spyOn(Date, "now").mockReturnValue(now + 15_000);

    expect(consumePrefetchResponse(snapshot60.url, null, null)).toEqual(snapshot60);
    expect(consumePrefetchResponse(snapshot10.url, null, null)).toBeNull();
  });

  it("does not report stale entries as available for Link prefetch dedupe", () => {
    const cache = getPrefetchCache();
    const prefetched = getPrefetchedUrls();
    const now = 1_000_000;
    const rscUrl = "/dynamic-stale-10.rsc";
    cache.set(rscUrl, {
      outcome: "cache-seeded",
      snapshot: {
        buffer: new TextEncoder().encode("dynamic-10").buffer,
        contentType: "text/x-component",
        dynamicStaleTimeSeconds: 10,
        mountedSlotsHeader: null,
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: rscUrl,
      },
      timestamp: now,
    });
    prefetched.add(rscUrl);

    vi.spyOn(Date, "now").mockReturnValue(now + 10_000);

    expect(hasPrefetchCacheEntryForNavigation(rscUrl, null, null)).toBe(false);
    expect(getPrefetchCache().has(rscUrl)).toBe(false);
    expect(getPrefetchedUrls().has(rscUrl)).toBe(false);
  });

  it("can probe stale navigation candidates without notifying invalidation callbacks", () => {
    const cache = getPrefetchCache();
    const prefetched = getPrefetchedUrls();
    const onInvalidate = vi.fn();
    const now = 1_000_000;
    const rscUrl = "/dynamic-stale-navigation.rsc";
    cache.set(rscUrl, {
      onInvalidateCallbacks: new Set([onInvalidate]),
      outcome: "cache-seeded",
      snapshot: {
        buffer: new TextEncoder().encode("dynamic-navigation").buffer,
        contentType: "text/x-component",
        dynamicStaleTimeSeconds: 10,
        mountedSlotsHeader: null,
        paramsHeader: null,
        renderedPathAndSearch: null,
        url: rscUrl,
      },
      timestamp: now,
    });
    prefetched.add(rscUrl);

    vi.spyOn(Date, "now").mockReturnValue(now + 10_000);

    expect(
      hasPrefetchCacheEntryForNavigation(rscUrl, null, null, { notifyInvalidation: false }),
    ).toBe(false);
    expect(onInvalidate).not.toHaveBeenCalled();
    expect(getPrefetchCache().has(rscUrl)).toBe(false);
    expect(getPrefetchedUrls().has(rscUrl)).toBe(false);
  });

  it("reuses a prefetched response through an alternate rewritten RSC URL", async () => {
    const cache = getPrefetchCache();
    const prefetched = getPrefetchedUrls();
    const now = 1_000_000;
    const sourceRscUrl = "/segment-cache/page-with-dynamic-head?_rsc=source";
    const rewriteRscUrl = "/segment-cache/rewrite-to-page-with-dynamic-head?_rsc=rewrite";
    const sourceCacheKey = AppElementsWire.encodeCacheKey(sourceRscUrl, null);
    const snapshot = {
      buffer: new TextEncoder().encode("dynamic-title-flight").buffer,
      contentType: "text/x-component",
      mountedSlotsHeader: null,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: sourceRscUrl,
    };

    cache.set(sourceCacheKey, {
      expiresAt: now + PREFETCH_CACHE_TTL,
      outcome: "cache-seeded",
      snapshot,
      timestamp: now,
    });
    prefetched.add(sourceCacheKey);
    vi.spyOn(Date, "now").mockReturnValue(now);

    expect(
      hasPrefetchCacheEntryForNavigation(rewriteRscUrl, null, null, {
        additionalRscUrls: [sourceRscUrl],
      }),
    ).toBe(true);

    expect(
      consumePrefetchResponse(rewriteRscUrl, null, null, {
        additionalRscUrls: [sourceRscUrl],
      }),
    ).toEqual({
      ...snapshot,
      expiresAt: now + PREFETCH_CACHE_TTL,
    });
    expect(cache.has(sourceCacheKey)).toBe(false);
  });

  it("carries prepared elements into synchronous prefetch consumption", async () => {
    const rscUrl = "/prepared?_rsc=prepared";
    const preparedElements = { "route:/prepared": "prepared" } as never;

    prefetchRscResponse(
      rscUrl,
      Promise.resolve(
        new Response("flight", {
          headers: { "content-type": "text/x-component" },
        }),
      ),
      null,
      null,
      undefined,
      {
        prepareSnapshot: async () => preparedElements,
      },
    );
    await getPrefetchCache().get(rscUrl)?.pending;

    expect(consumePrefetchResponse("/prepared", null, null)?.preparedElements).toBe(
      preparedElements,
    );
  });

  it("does not prepare elements from a prefetched redirect (#3745)", async () => {
    const rscUrl = "/redirecting?_rsc=redirect";
    const prepareSnapshot = vi.fn(async () => ({}) as never);

    prefetchRscResponse(
      rscUrl,
      Promise.resolve(
        new Response("flight", {
          headers: {
            "content-type": "text/x-component",
            [VINEXT_RSC_REDIRECT_HEADER]: "/about",
          },
        }),
      ),
      null,
      null,
      undefined,
      { prepareSnapshot },
    );
    await getPrefetchCache().get(rscUrl)?.pending;

    expect(prepareSnapshot).not.toHaveBeenCalled();
    const consumed = consumePrefetchResponse("/redirecting", null, null);
    expect(consumed?.redirectHeader).toBe("/about");
    expect(consumed?.preparedElements).toBeUndefined();
  });

  // Ported from Next.js: fetchPrefetchResponse in
  // packages/next/src/client/components/segment-cache/cache.ts treats a
  // successful non-Flight response as a miss outside `output: "export"`.
  it("never decodes or caches a successful non-Flight prefetch response", async () => {
    const rscUrl = "/download?doc=note&_rsc=download";
    const prepareSnapshot = vi.fn(async () => ({}) as never);
    const response = new Response(':HX"data:text/javascript,0"\n0:null\n', {
      headers: {
        "content-disposition": "attachment",
        "content-type": "text/plain; charset=utf-8",
      },
    });
    const cancelBody = vi.spyOn(response.body!, "cancel");
    getPrefetchedUrls().add(rscUrl);

    prefetchRscResponse(rscUrl, Promise.resolve(response), null, null, undefined, {
      prepareSnapshot,
    });
    await getPrefetchCache().get(rscUrl)?.pending;

    expect(prepareSnapshot).not.toHaveBeenCalled();
    // The unread body would otherwise keep the request open.
    expect(cancelBody).toHaveBeenCalledOnce();
    expect(getPrefetchCache().has(rscUrl)).toBe(false);
    expect(getPrefetchedUrls().has(rscUrl)).toBe(false);
    expect(consumePrefetchResponse("/download?doc=note", null, null)).toBeNull();
  });

  it("accepts a Flight content-type regardless of case", async () => {
    const rscUrl = "/mixed-case?_rsc=mixed";
    const prepareSnapshot = vi.fn(async () => ({}) as never);

    prefetchRscResponse(
      rscUrl,
      Promise.resolve(new Response("flight", { headers: { "content-type": "Text/X-Component" } })),
      null,
      null,
      undefined,
      { prepareSnapshot },
    );
    await getPrefetchCache().get(rscUrl)?.pending;

    expect(prepareSnapshot).toHaveBeenCalledTimes(1);
    expect(getPrefetchCache().get(rscUrl)?.outcome).toBe("cache-seeded");
  });

  it.each([["text/plain; charset=utf-8"], ["application/octet-stream"], [null]])(
    "accepts any successful static export prefetch response (content-type %s)",
    async (contentType) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("__NEXT_CONFIG_OUTPUT", "export");
      const rscUrl = "/exported.txt";
      const prepareSnapshot = vi.fn(async () => ({}) as never);
      const response = new Response(new TextEncoder().encode("flight"));
      if (contentType === null) response.headers.delete("content-type");
      else response.headers.set("content-type", contentType);

      prefetchRscResponse(rscUrl, Promise.resolve(response), null, null, undefined, {
        prepareSnapshot,
      });
      await getPrefetchCache().get(rscUrl)?.pending;

      expect(prepareSnapshot).toHaveBeenCalledTimes(1);
      expect(getPrefetchCache().get(rscUrl)?.outcome).toBe("cache-seeded");
    },
  );

  it("preserves the original expiry when consuming a prefetched response", () => {
    const cache = getPrefetchCache();
    const prefetched = getPrefetchedUrls();
    const rscUrl = "/parallel-slots.rsc";
    const now = 1_000_000;
    const expiresAt = now + 15_000;
    const snapshot = {
      buffer: new TextEncoder().encode("parallel-flight").buffer,
      contentType: "text/x-component",
      dynamicStaleTimeSeconds: 15,
      mountedSlotsHeader: "slot:slotA:/parallel-slots slot:slotB:/parallel-slots",
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: rscUrl,
    };

    cache.set(rscUrl, {
      expiresAt,
      mountedSlotsHeader: snapshot.mountedSlotsHeader,
      outcome: "cache-seeded",
      snapshot,
      timestamp: now,
    });
    prefetched.add(rscUrl);

    vi.spyOn(Date, "now").mockReturnValue(now + 14_000);
    const consumed = consumePrefetchResponse(rscUrl, null, snapshot.mountedSlotsHeader);
    expect(consumed).not.toBeNull();
    if (consumed === null) {
      throw new Error("Expected prefetched response to be reusable before its expiry");
    }
    expect(consumed?.expiresAt).toBe(expiresAt);

    vi.spyOn(Date, "now").mockReturnValue(now + 16_000);
    expect(consumePrefetchResponse(rscUrl, null, snapshot.mountedSlotsHeader)).toBeNull();
  });

  it("does not sweep expired entries on under-budget cache writes", () => {
    // Use fixed arbitrary values to avoid any dependency on the real wall clock
    const now = 1_000_000;
    const expired = now - PREFETCH_CACHE_TTL - 1_000;

    const belowCapacity = 2;
    fillCache(belowCapacity, expired, "/expired-small-");

    vi.spyOn(Date, "now").mockReturnValue(now);
    seedPrefetchResponseSnapshot("/new.rsc", {
      buffer: new TextEncoder().encode("new").buffer,
      contentType: "text/x-component",
      mountedSlotsHeader: null,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: "/new.rsc",
    });

    const cache = getPrefetchCache();
    expect(cache.size).toBe(3);
    expect(cache.has("/expired-small-0.rsc")).toBe(true);
    expect(cache.has("/expired-small-1.rsc")).toBe(true);
    expect(cache.has("/new.rsc")).toBe(true);
    expect(getPrefetchedUrls().size).toBe(3);
  });
});

// Next.js prefetches a Cache Components page's static shell: a partial one is
// shown by the navigation while the page renders, a complete one is the page.
// Ported from Next.js: test/e2e/app-dir/segment-cache/basic/segment-cache-basic.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/basic/segment-cache-basic.test.ts
describe("static-shell prefetch", () => {
  function useCacheComponentsProduction(): void {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, isDynamic: false, patternParts: ["test"] },
    ];
  }

  async function prefetchStaticShell(
    shell: "partial" | "complete" | "runtime" | null,
  ): Promise<string> {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      const headers = new Headers({ "content-type": "text/x-component" });
      if (shell !== null) headers.set("X-Vinext-Static-Shell", shell);
      return new Response("0:shell", { headers });
    });
    (globalThis as any).fetch = fetch;
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: {
        getPrefetchRouterState: () => ({ pathAndSearch: "/current", routeId: "route:/current" }),
        navigate: vi.fn(),
      },
    };
    appRouterInstance.prefetch("/test");
    // Like Next.js's segment cache, the route's tree comes first
    // (fetchRouteOnCacheMiss, segment-cache/cache.ts), then the shell, here
    // whole: the mocked tree names no segments to fetch one by one.
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 2);
    const treeHeaders = fetch.mock.calls[0]?.[1]?.headers as Headers | undefined;
    expect(treeHeaders?.get("Next-Router-Segment-Prefetch")).toBe("/_tree");
    const headers = fetch.mock.calls[1]?.[1]?.headers as Headers | undefined;
    expect(headers?.get("X-Vinext-Rsc-Render-Mode")).toBe("prefetch-static-shell");
    expect(headers?.get("Next-Router-Segment-Prefetch")).not.toBe("/_tree");
    // The shell is the same from any page, so the router state stays out of
    // its request and cache key.
    expect(headers?.get("Next-Router-State-Tree")).toBeNull();
    expect(headers?.get("X-Vinext-Rsc-State-Fingerprint")).toBeNull();
    const rscUrl = toRscUrlString(fetch.mock.calls[1]![0]);
    const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, null);
    await waitForPrefetchSetup(() => getPrefetchCache().get(cacheKey)?.outcome === "cache-seeded");
    return rscUrl;
  }

  it("prefetches a Cache Components page's static shell in production", async () => {
    useCacheComponentsProduction();
    const { resolveAutoAppRoutePrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");

    expect(resolveAutoAppRoutePrefetch("/test")).toMatchObject({
      cacheForNavigation: false,
      dynamicStaleTime: "ignore",
      staticShell: true,
    });
    // An intercepted page is never prerendered, so it has no static shell.
    expect(resolveAutoAppRoutePrefetch("/test", "/feed").staticShell).toBeUndefined();
    vi.stubEnv("NODE_ENV", "development");
    expect(resolveAutoAppRoutePrefetch("/test").staticShell).toBeUndefined();
  });

  it("prefetches the static shell of a page under a loading boundary", async () => {
    useCacheComponentsProduction();
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: true, isDynamic: false, patternParts: ["loading"] },
    ];
    const { resolveAutoAppRoutePrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");

    // Next.js prefetches the page's prerender, which stops at loading.tsx only
    // where the page itself suspends.
    expect(resolveAutoAppRoutePrefetch("/loading")).toMatchObject({
      cacheForNavigation: false,
      dynamicStaleTime: "ignore",
      staticShell: true,
    });
    // Like Next.js's static prefetch, the shell never renders search params,
    // so an href with a query string gets it too.
    expect(resolveAutoAppRoutePrefetch("/loading?q=1")).toMatchObject({
      cacheForNavigation: false,
      staticShell: true,
    });
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "false");
    expect(resolveAutoAppRoutePrefetch("/loading")).toMatchObject({ cacheForNavigation: false });
    expect(resolveAutoAppRoutePrefetch("/loading").staticShell).toBeUndefined();
  });

  it("prefetches a runtime prefetch route's search-param and root-param hrefs as static shells", async () => {
    useCacheComponentsProduction();
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: false,
        instant: "runtime",
        isDynamic: false,
        patternParts: ["runtime"],
      },
      {
        canPrefetchLoadingShell: false,
        hasRootParams: true,
        instant: "runtime",
        isDynamic: true,
        patternParts: [":lang", "runtime-root"],
      },
      { canPrefetchLoadingShell: false, isDynamic: false, patternParts: ["test"] },
    ];
    const { resolveAutoAppRoutePrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");

    // Next.js renders a runtime prefetch with the request's search params, so
    // those hrefs prefetch it too.
    expect(resolveAutoAppRoutePrefetch("/runtime?q=1")).toMatchObject({
      cacheForNavigation: false,
      staticShell: true,
    });
    expect(resolveAutoAppRoutePrefetch("/en/runtime-root")).toMatchObject({
      cacheForNavigation: false,
      staticShell: true,
    });
    expect(resolveAutoAppRoutePrefetch("/test?q=1")).toMatchObject({
      cacheForNavigation: false,
      staticShell: true,
    });
    expect(resolveAutoAppRoutePrefetch("/test?q=1").prefetchesAtRuntime).toBeUndefined();
    expect(resolveAutoAppRoutePrefetch("/runtime?q=1", "/feed").staticShell).toBeUndefined();
  });

  it("prefetches the static shell of a dynamic route with parallel slots", async () => {
    useCacheComponentsProduction();
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: false,
        isDynamic: true,
        patternParts: ["team", ":teamID"],
        requiresDynamicNavigationRequest: true,
      },
    ];
    const { resolveAutoAppRoutePrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");

    // Ported from Next.js:
    // test/e2e/app-dir/parallel-route-navigations/parallel-route-navigations.test.ts
    // Next.js prefetches each slot's segments, so the shell carries the slots.
    expect(resolveAutoAppRoutePrefetch("/team/vercel")).toMatchObject({
      cacheForNavigation: false,
      dynamicStaleTime: "ignore",
      staticShell: true,
    });
    // A full render is still never reused: the active parallel branches come
    // from the click-time target tree.
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "false");
    expect(resolveAutoAppRoutePrefetch("/team/vercel")).toMatchObject({
      cacheForNavigation: false,
    });
    expect(resolveAutoAppRoutePrefetch("/team/vercel").staticShell).toBeUndefined();
  });

  it("prefetches the static shell of a page under root params", async () => {
    useCacheComponentsProduction();
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: false,
        hasRootParams: true,
        isDynamic: true,
        patternParts: [":lang"],
      },
      {
        canPrefetchLoadingShell: false,
        hasRootParams: true,
        isDynamic: true,
        patternParts: [":lang", "about"],
      },
    ];
    const { resolveAutoAppRoutePrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");

    // Like Next.js, which prerenders a shell per root param value, the page
    // gets its own shell rendered with its root params.
    for (const href of ["/en", "/en/about"]) {
      expect(resolveAutoAppRoutePrefetch(href)).toMatchObject({
        cacheForNavigation: false,
        dynamicStaleTime: "ignore",
        staticShell: true,
      });
    }
    // Development has no static shells, so the route tree still comes first.
    vi.stubEnv("NODE_ENV", "development");
    expect(resolveAutoAppRoutePrefetch("/en/about")).toMatchObject({
      cacheForNavigation: true,
      requiresRouteTreePrefetch: true,
    });
    expect(resolveAutoAppRoutePrefetch("/en/about").staticShell).toBeUndefined();
  });

  // Ported from Next.js: test/e2e/app-dir/segment-cache/app-shell-root-params
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/app-shell-root-params/app-shell-root-params.test.ts
  // Next.js keys a route's App Shell on its root params (vercel/next.js@643e34a),
  // so a locale-routed Partial Prefetching route gets one too. Without Partial
  // Prefetching it gets the path's whole static shell.
  it("prefetches a Partial Prefetching root-param route's App Shell", async () => {
    useCacheComponentsProduction();
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: false,
        hasRootParams: true,
        isDynamic: true,
        partialPrefetching: true,
        patternParts: [":lang", ":region", "posts", ":id"],
      },
      {
        canPrefetchLoadingShell: false,
        hasRootParams: true,
        isDynamic: true,
        patternParts: [":lang", "legacy", ":id"],
      },
    ];
    const { resolveAutoAppRoutePrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");

    expect(resolveAutoAppRoutePrefetch("/en/uk/posts/1")).toMatchObject({
      cacheForNavigation: false,
      prefetchStage: "shell",
      requiresRouteTreePrefetch: true,
      staticShell: true,
    });
    const legacy = resolveAutoAppRoutePrefetch("/en/legacy/1");
    expect(legacy).toMatchObject({
      cacheForNavigation: false,
      requiresRouteTreePrefetch: true,
      staticShell: true,
    });
    expect(legacy.prefetchStage).toBeUndefined();
  });

  it("prefetches a route with an unstable_instant config automatically, even when asked for a full prefetch", async () => {
    useCacheComponentsProduction();
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: false,
        instant: "static",
        isDynamic: false,
        patternParts: ["test"],
      },
    ];
    // Like Next.js (`SubtreeHasInstant`), the route's instant config decides
    // what's prefetched, so the full prefetch gets the static shell.
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("0:shell", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: {
        getPrefetchRouterState: () => ({ pathAndSearch: "/current", routeId: "route:/current" }),
        navigate: vi.fn(),
      },
    };
    appRouterInstance.prefetch("/test", { kind: "full" } as never);
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    const headers = fetch.mock.calls[0]?.[1]?.headers as Headers | undefined;
    expect(headers?.get("X-Vinext-Rsc-Render-Mode")).toBe("prefetch-static-shell");
    expect(headers?.get("Next-Router-Prefetch")).toBe("1");
  });

  // Ported from Next.js's Partial Prefetching (vercel/next.js#94510): an
  // automatic prefetch of a route that opts in gets the App Shell, and a full
  // one is prefetched like the shell, up to its stage, never with the page's
  // dynamic data. The route's tree comes first, as Next's scheduler reads the
  // route's cache entry before any segment (cache.ts:1887-1902), and a full
  // one goes in Next's two phases (scheduler.ts:2672-2686): the App Shell,
  // then the stage.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/segment-cache/scheduler.ts
  it.each([
    [undefined, "prefetch-app-shell"],
    ["full", "prefetch-partial"],
    ["prefetch", "prefetch-partial"],
    ["navigation", "prefetch-partial-navigation"],
  ] as const)(
    "prefetches a Partial Prefetching route with kind %s as %s",
    async (kind, renderMode) => {
      useCacheComponentsProduction();
      (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
        {
          canPrefetchLoadingShell: false,
          isDynamic: false,
          partialPrefetching: true,
          patternParts: ["test"],
        },
      ];
      const fetch = vi.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response("0:shell", { headers: { "content-type": "text/x-component" } }),
      );
      (globalThis as any).fetch = fetch;
      (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
        bootstrap: { routeManifest: null, rsc: undefined },
        functions: {
          getPrefetchRouterState: () => ({ pathAndSearch: "/current", routeId: "route:/current" }),
          navigate: vi.fn(),
        },
      };
      appRouterInstance.prefetch("/test", kind === undefined ? undefined : ({ kind } as never));
      const calls = kind === undefined ? 2 : 3;
      await waitForPrefetchSetup(() => fetch.mock.calls.length === calls);
      const headersAt = (index: number) =>
        fetch.mock.calls[index]?.[1]?.headers as Headers | undefined;
      expect(headersAt(0)?.get("Next-Router-Segment-Prefetch")).toBe("/_tree");
      expect(headersAt(1)?.get("X-Vinext-Rsc-Render-Mode")).toBe("prefetch-app-shell");
      expect(headersAt(calls - 1)?.get("X-Vinext-Rsc-Render-Mode")).toBe(renderMode);
      expect(headersAt(calls - 1)?.get("Next-Router-State-Tree")).toBeNull();
    },
  );

  // Ported from Next.js's split of the segment cache's fetch strategy into a
  // stage and a completeness (vercel/next.js#99706): the more complete entry
  // wins whatever stage it came from, then the deeper stage, and an entry
  // covering a shallower prefetch serves it without a request.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/segment-cache/cache.ts
  describe("stage and completeness", () => {
    function mockPartialPrefetchingRoute(
      respond: (renderMode: string | null) => { body: string; shell: string },
    ) {
      (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
        {
          canPrefetchLoadingShell: false,
          isDynamic: false,
          partialPrefetching: true,
          patternParts: ["test"],
        },
      ];
      const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const mode =
          (init?.headers as Headers | undefined)?.get("X-Vinext-Rsc-Render-Mode") ?? null;
        const { body, shell } = respond(mode);
        return new Response(body, {
          headers: { "content-type": "text/x-component", "X-Vinext-Static-Shell": shell },
        });
      });
      (globalThis as any).fetch = fetch;
      (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
        bootstrap: { routeManifest: null, rsc: undefined },
        functions: {
          getPrefetchRouterState: () => ({ pathAndSearch: "/current", routeId: "route:/current" }),
          navigate: vi.fn(),
        },
      };
      return fetch;
    }

    // `requests` counts the route tree and the App Shell a prefetch sends
    // first when the cache doesn't hold them yet.
    async function prefetchAndSettle(
      fetch: ReturnType<typeof vi.fn>,
      kind: "navigation" | undefined,
      requests = 1,
    ): Promise<string> {
      const calls = fetch.mock.calls.length;
      appRouterInstance.prefetch("/test", kind === undefined ? undefined : ({ kind } as never));
      await waitForPrefetchSetup(() => fetch.mock.calls.length === calls + requests);
      const rscUrl = toRscUrlString(fetch.mock.calls[calls + requests - 1]![0]);
      const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, null);
      await waitForPrefetchSetup(
        () => getPrefetchCache().get(cacheKey)?.outcome === "cache-seeded",
      );
      return rscUrl;
    }

    it("shows the deeper partial prefetch and drops the shell it covers", async () => {
      useCacheComponentsProduction();
      const fetch = mockPartialPrefetchingRoute((mode) => ({
        body: mode === "prefetch-partial-navigation" ? "0:navigation" : "0:app-shell",
        shell: "partial",
      }));
      const shellUrl = await prefetchAndSettle(fetch, undefined, 2);
      const navigationUrl = await prefetchAndSettle(fetch, "navigation");

      expect(getPrefetchCache().has(AppElementsWire.encodeCacheKey(shellUrl, null))).toBe(false);
      const shown = peekStaticShellPrefetchForNavigation(shellUrl);
      expect(new TextDecoder().decode(shown!.buffer)).toBe("0:navigation");
      expect(peekStaticShellPrefetchForNavigation(navigationUrl)).toBe(shown);
    });

    it("serves a later App Shell prefetch from a deeper one, with no request", async () => {
      useCacheComponentsProduction();
      const fetch = mockPartialPrefetchingRoute(() => ({
        body: "0:navigation",
        shell: "partial",
      }));
      await prefetchAndSettle(fetch, "navigation", 3);

      appRouterInstance.prefetch("/test");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it("keeps a complete App Shell over a deeper prefetch that would be partial", async () => {
      useCacheComponentsProduction();
      const fetch = mockPartialPrefetchingRoute(() => ({ body: "0:page", shell: "complete" }));
      const shellUrl = await prefetchAndSettle(fetch, undefined, 2);

      // The shell had no holes, so it's the page at every stage.
      appRouterInstance.prefetch("/test", { kind: "navigation" } as never);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(consumePrefetchResponse(shellUrl, null, null)?.staticShell).toBe("complete");
    });
  });

  it("keeps the full prefetch of a route that doesn't opt into Partial Prefetching", async () => {
    useCacheComponentsProduction();
    const { resolvePartialAppRoutePrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");
    expect(resolvePartialAppRoutePrefetch("/test", null, "prefetch")).toBeNull();
  });

  it("reads an intercepting page's unstable_instant config under its interception context", async () => {
    useCacheComponentsProduction();
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: false,
        intercepts: [
          {
            instant: "static",
            sourcePatternParts: ["feed"],
            targetPatternParts: ["photos", ":id"],
          },
          { sourcePatternParts: ["gallery"], targetPatternParts: ["photos", ":id"] },
          { sourcePatternParts: ["other"], targetPatternParts: ["photos", ":id"] },
        ],
        isDynamic: true,
        patternParts: ["photos", ":id"],
      },
      { canPrefetchLoadingShell: false, isDynamic: false, patternParts: ["feed"] },
      {
        canPrefetchLoadingShell: false,
        instant: "static",
        isDynamic: false,
        patternParts: ["gallery"],
      },
      { canPrefetchLoadingShell: false, isDynamic: false, patternParts: ["other"] },
    ];
    const { hasAppRouteInstantConfig } =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");

    expect(hasAppRouteInstantConfig("/photos/1")).toBe(false);
    // The intercepting page renders instead, so its config counts...
    expect(hasAppRouteInstantConfig("/photos/1", "/feed")).toBe(true);
    // ...with the route the interception context renders it in.
    expect(hasAppRouteInstantConfig("/photos/1", "/gallery")).toBe(true);
    expect(hasAppRouteInstantConfig("/photos/1", "/other")).toBe(false);
  });

  // Ported from Next.js's segment cache scheduler: a page that exports
  // `prefetch = "force-disabled"` never initiates a prefetch, not even an
  // explicit one (`StaticPrefetchDisabled`).
  it("never prefetches a page that exports prefetch = force-disabled", async () => {
    useCacheComponentsProduction();
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: false,
        isDynamic: false,
        patternParts: ["disabled"],
        prefetchDisabled: true,
      },
      { canPrefetchLoadingShell: false, isDynamic: false, patternParts: ["enabled"] },
    ];
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("flight", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;

    appRouterInstance.prefetch("/disabled");
    appRouterInstance.prefetch("/disabled", { kind: "full" });
    await waitForPrefetchSetup();
    expect(fetch).not.toHaveBeenCalled();

    appRouterInstance.prefetch("/enabled", { kind: "full" });
    await waitForPrefetchSetup(() => fetch.mock.calls.length === 1);
    expect(toRscUrlString(fetch.mock.calls[0]![0])).toMatch(/^\/enabled\?_rsc=/);
  });

  it("reads prefetch = force-disabled and instant = false from the route, or its intercepting page", async () => {
    useCacheComponentsProduction();
    (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: false,
        instantFalse: true,
        intercepts: [
          {
            prefetchDisabled: true,
            sourcePatternParts: ["feed"],
            targetPatternParts: ["photos", ":id"],
          },
          { sourcePatternParts: ["gallery"], targetPatternParts: ["photos", ":id"] },
        ],
        isDynamic: true,
        patternParts: ["photos", ":id"],
      },
      { canPrefetchLoadingShell: false, isDynamic: false, patternParts: ["feed"] },
      { canPrefetchLoadingShell: false, isDynamic: false, patternParts: ["gallery"] },
    ];
    const { hasAppRouteInstantFalse, isAppRoutePrefetchDisabled } =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");

    expect(isAppRoutePrefetchDisabled("/photos/1")).toBe(false);
    // The intercepting page renders instead, so its config decides.
    expect(isAppRoutePrefetchDisabled("/photos/1", "/feed")).toBe(true);
    expect(isAppRoutePrefetchDisabled("/photos/1", "/gallery")).toBe(false);
    expect(hasAppRouteInstantFalse("/photos/1")).toBe(true);
    expect(hasAppRouteInstantFalse("/feed")).toBe(false);
  });

  it("keeps a partial shell for navigations to show, never to consume", async () => {
    useCacheComponentsProduction();
    const rscUrl = await prefetchStaticShell("partial");

    expect(hasPrefetchCacheEntryForNavigation(rscUrl)).toBe(false);
    const shell = peekStaticShellPrefetchForNavigation(rscUrl);
    expect(shell?.staticShell).toBe("partial");
    // It stays cached for the next navigation.
    expect(peekStaticShellPrefetchForNavigation(rscUrl)).toBe(shell);

    // Its stream never ends, so the shell's holes suspend instead of failing.
    const reader = restoreRscResponse(shell!).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("0:shell");
    const next = await Promise.race([
      reader.read().then(() => "read"),
      new Promise((resolve) => setTimeout(() => resolve("open"), 20)),
    ]);
    expect(next).toBe("open");
    void reader.cancel();
  });

  it("lets a navigation consume a complete shell", async () => {
    useCacheComponentsProduction();
    const rscUrl = await prefetchStaticShell("complete");

    expect(peekStaticShellPrefetchForNavigation(rscUrl)).toBeNull();
    const consumed = consumePrefetchResponse(rscUrl, null, null);
    expect(consumed?.staticShell).toBe("complete");
    await expect(restoreRscResponse(consumed!).text()).resolves.toBe("0:shell");
  });

  // A runtime prefetch is the page rendered for the request, kept for the
  // dynamic stale time like a navigation's own payload.
  it("lets a navigation consume a runtime prefetch", async () => {
    useCacheComponentsProduction();
    const rscUrl = await prefetchStaticShell("runtime");
    const entry = getPrefetchCache().get(AppElementsWire.encodeCacheKey(rscUrl, null));

    expect(entry?.cacheForNavigation).toBe(true);
    expect(peekStaticShellPrefetchForNavigation(rscUrl)).toBeNull();
    expect(consumePrefetchResponse(rscUrl, null, null)?.staticShell).toBe("runtime");
  });

  describe("vary params", () => {
    function setUpShopRoute({ isRuntime = true }: { isRuntime?: boolean } = {}): void {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
      (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__ = [
        {
          canPrefetchLoadingShell: false,
          // A runtime prefetch reads search params, so it's asked for with them.
          ...(isRuntime ? { instant: "runtime" } : {}),
          isDynamic: true,
          patternParts: ["shop", ":category", ":item"],
        },
      ];
      (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
        bootstrap: {
          routeManifest: decodeBrowserRouteManifest({
            graphVersion: "graph:test",
            routes: [
              {
                isDynamic: true,
                layoutIds: ["layout:/"],
                pageId: "page:/shop/:category/:item",
                paramNames: ["category", "item"],
                patternParts: ["shop", ":category", ":item"],
                rootBoundaryId: null,
                slotIds: [],
              },
            ],
            layouts: [],
            slotBindings: [],
            interceptions: [],
            interceptionsBySlotId: [],
            rootBoundaries: [],
          }),
          rsc: undefined,
        },
        functions: { navigate: vi.fn() },
      };
    }

    function mockShellFetch(
      shell: {
        renderedPathAndSearch?: string;
        staticShell?: "complete";
        varyParams: readonly string[];
      } | null = null,
    ) {
      const fetch = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
        const url = new URL(toRscUrlString(input), "http://localhost");
        const [, , category, item] = url.pathname.split("/");
        const headers = new Headers({
          "content-type": "text/x-component",
          "X-Vinext-Static-Shell": shell?.staticShell ?? "partial",
          "X-Vinext-Params": encodeURIComponent(JSON.stringify({ category, item })),
          "X-Vinext-Rendered-Path-And-Search": encodeURIComponent(
            shell?.renderedPathAndSearch ??
              `${url.pathname}${url.search}`.replace(/[?&]_rsc=[^&]*/, ""),
          ),
          "X-Vinext-Vary-Params": JSON.stringify(shell?.varyParams ?? ["category"]),
        });
        return new Response(`0:${category}`, { headers });
      });
      (globalThis as any).fetch = fetch;
      return fetch;
    }

    function findEntry(pathAndSearch: string): PrefetchCacheEntry | undefined {
      for (const [cacheKey, entry] of getPrefetchCache()) {
        // A Partial Prefetching route's tree, requested first, is its own entry.
        if (entry.prefetchKind === "route-tree") continue;
        const url = new URL(cacheKey, "http://localhost");
        url.searchParams.delete("_rsc");
        if (`${url.pathname}${url.search}` === pathAndSearch) return entry;
      }
      return undefined;
    }

    async function prefetch(href: string, fetch: ReturnType<typeof mockShellFetch>, calls: number) {
      appRouterInstance.prefetch(href);
      await waitForPrefetchSetup(
        () => fetch.mock.calls.length === calls && findEntry(href)?.outcome === "cache-seeded",
      );
    }

    function holdShellFetch(fetch: ReturnType<typeof mockShellFetch>): () => void {
      const respond = fetch.getMockImplementation()!;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      fetch.mockImplementation(async (input, init) => {
        await held;
        return respond(input, init);
      });
      return release;
    }

    type ShopTreeNode = {
      name: string;
      param: { type: "d" } | null;
      prefetchHints: number;
      slots: Record<string, ShopTreeNode> | null;
    };

    /**
     * The shop route served per segment, as the server answers a static
     * shell: the `/_tree` body is row 0 with the tree, then the skeleton's own
     * stream; each segment comes from the per-segment cache
     * (`x-nextjs-postponed: 2`) and reads no param and no search param. The
     * runtime decodes each body's row 0 as Flight would.
     */
    function mockShopSegmentFetch() {
      const shopNode = (
        name: string,
        slots: Record<string, ShopTreeNode> | null = null,
        param: ShopTreeNode["param"] = null,
      ): ShopTreeNode => ({ name, param, prefetchHints: 0, slots });
      const tree = shopNode("", {
        children: shopNode("shop", {
          children: shopNode(
            "category",
            {
              children: shopNode("item", { children: shopNode("__PAGE__") }, { type: "d" }),
            },
            { type: "d" },
          ),
        }),
      });
      const runtime = (globalThis as any).window[Symbol.for("vinext.navigationRuntime")];
      runtime.functions.decodeFlightResponse = async (response: Response) =>
        JSON.parse((await response.text()).slice(2));
      const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const segment = new Headers(init?.headers).get("Next-Router-Segment-Prefetch");
        const treeRow = JSON.stringify({ buildId: null, staleTime: 300, tree });
        const skeleton = JSON.stringify({
          isPartial: false,
          rsc: { __rootLayout: null, __route: "route:/shop/electronics/phone" },
          staleTime: -1,
          varyParams: null,
        });
        const body =
          segment === "/_tree"
            ? `0:${treeRow}\n0:${skeleton}\n`
            : `0:${JSON.stringify({ isPartial: false, rsc: {}, staleTime: 300, varyParams: [] })}\n`;
        return new Response(body, {
          headers: { "content-type": "text/x-component", "x-nextjs-postponed": "2" },
        });
      });
      (globalThis as any).fetch = fetch;
      return fetch;
    }

    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/search-params/segment-cache-search-params.test.ts
    // ("when fetching with PPR, does not include search params in the cache
    // key"). A pending static prefetch is keyed without its search string, so
    // links to two query strings shown together share one request. Once q=a's
    // tree and segments are in, q=b's route is predicted from q=a's tree
    // (matchKnownRoute, optimistic-routes.ts:738, v16.4.6) and every segment
    // it needs is cached, none reading the search string: q=b sends nothing,
    // not even its own `/_tree`.
    it("waits on another query string's pending shell instead of fetching its own", async () => {
      setUpShopRoute({ isRuntime: false });
      const fetch = mockShopSegmentFetch();
      const release = holdShellFetch(fetch);
      const { readRouteEntry } =
        await import("../packages/vinext/src/shims/internal/app-segment-cache.js");
      const routeKey = (search: string) => ({
        nextUrl: null,
        pathname: "/shop/electronics/phone",
        search,
      });

      appRouterInstance.prefetch("/shop/electronics/phone?q=a");
      appRouterInstance.prefetch("/shop/electronics/phone?q=b");
      await waitForPrefetchSetup(() => fetch.mock.calls.length > 0);
      await settlePrefetchSetup();
      // Only q=a's route tree is in flight; q=b waits on it.
      expect(fetch).toHaveBeenCalledTimes(1);
      release();
      await waitForPrefetchSetup(() => readRouteEntry(routeKey("?q=a")) !== null);
      await settlePrefetchSetup();
      await settlePrefetchSetup();

      const segmentHeaders = fetch.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get("Next-Router-Segment-Prefetch"),
      );
      expect(segmentHeaders.filter((header) => header === "/_tree")).toHaveLength(1);
      // q=a's tree and segments are every request sent.
      expect(segmentHeaders.length).toBeGreaterThan(1);
      for (const [input] of fetch.mock.calls) {
        expect(new URL(toRscUrlString(input), "http://localhost").searchParams.get("q")).toBe("a");
      }
      // The prediction is never stored, as Next.js's synthetic entry isn't.
      expect(readRouteEntry(routeKey("?q=b"))).toBeNull();
      expect(findEntry("/shop/electronics/phone?q=b")).toBeUndefined();
    });

    it("drops a wait on another query string's pending shell that a refresh cancelled", async () => {
      setUpShopRoute({ isRuntime: false });
      const fetch = mockShellFetch();
      const release = holdShellFetch(fetch);

      const onInvalidate = vi.fn();
      appRouterInstance.prefetch("/shop/electronics/phone?q=a");
      appRouterInstance.prefetch("/shop/electronics/phone?q=b", { onInvalidate });
      await waitForPrefetchSetup(() => fetch.mock.calls.length > 0);
      await settlePrefetchSetup();
      // router.refresh() invalidates the cache while the shell is held, which
      // notifies the waiting prefetch as it would its own.
      invalidatePrefetchCache({ pingVisibleLinks: false });
      expect(onInvalidate).toHaveBeenCalledTimes(1);
      release();
      // q=a's tree, then its shell, settle before the environment is torn down.
      await waitForPrefetchSetup(() => fetch.mock.calls.length >= 2);
      await settlePrefetchSetup();
      // Only q=a's own requests went out: its route tree, which a static shell
      // asks for first (segment-cache/cache.ts fetchRouteOnCacheMiss), then
      // its shell. The dropped wait sent nothing for q=b.
      expect(fetch.mock.calls.length).toBeGreaterThan(0);
      for (const [input] of fetch.mock.calls) {
        expect(new URL(toRscUrlString(input), "http://localhost").searchParams.get("q")).toBe("a");
      }
      expect(findEntry("/shop/electronics/phone?q=b")).toBeUndefined();
      expect(onInvalidate).toHaveBeenCalledTimes(1);
    });

    it("doesn't wait on another query string's pending runtime prefetch", async () => {
      setUpShopRoute();
      const fetch = mockShellFetch();
      const release = holdShellFetch(fetch);

      // A runtime prefetch renders the request's search params.
      appRouterInstance.prefetch("/shop/electronics/phone?q=a");
      appRouterInstance.prefetch("/shop/electronics/phone?q=b");
      await waitForPrefetchSetup(() => fetch.mock.calls.length === 2);
      expect(fetch).toHaveBeenCalledTimes(2);
      release();
      // Both shells settle before the environment is torn down.
      await waitForPrefetchSetup(
        () =>
          findEntry("/shop/electronics/phone?q=a")?.pending === undefined &&
          findEntry("/shop/electronics/phone?q=b")?.pending === undefined,
      );
      await settlePrefetchSetup();
    });

    // Ported from Next.js: test/e2e/app-dir/segment-cache/prefetch-static-shell
    // An App Shell prefetch attempts a static request first, and sends the
    // runtime shell request only when the static response reports a hole for
    // request data. A route whose tree has ShouldAttemptStaticShell unset goes
    // straight to it (tests/app-segment-cache.test.ts).
    it("follows a static App Shell that needs a runtime request with a runtime one", async () => {
      setUpShopRoute({ isRuntime: false });
      (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__[0].partialPrefetching = true;
      const fetch = mockShellFetch();
      const respond = fetch.getMockImplementation()!;
      const kinds: (string | null)[] = [];
      fetch.mockImplementation(async (input, init) => {
        const kind = new Headers(init?.headers).get("Next-Router-Prefetch");
        kinds.push(kind);
        const response = await respond(input, init);
        if (kind === "1") response.headers.set("X-Vinext-Needs-Runtime-Request", "1");
        return response;
      });

      // The route's tree, the static App Shell attempt, then the runtime one.
      await prefetch("/shop/electronics/phone", fetch, 3);
      expect(kinds).toEqual(["1", "1", "3"]);
      const entry = findEntry("/shop/electronics/phone");
      expect(entry?.prefetchKind).toBe("static-shell");
      expect(entry?.stage).toBe("shell");
    });

    it("keeps a static App Shell that needs no runtime request", async () => {
      setUpShopRoute({ isRuntime: false });
      (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__[0].partialPrefetching = true;
      const fetch = mockShellFetch();

      // Each URL's route tree, then its static App Shell.
      await prefetch("/shop/electronics/phone", fetch, 2);
      await prefetch("/shop/clothing/shirt", fetch, 4);
      expect(
        fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("Next-Router-Prefetch")),
      ).toEqual(["1", "1", "1", "1"]);
    });

    // Ported from Next.js's scheduler: the route's tree comes first
    // (fetchRouteOnCacheMiss, cache.ts:1887-1902), and its hints plan the
    // prefetch. A tree without ShouldAttemptStaticShell sends the App Shell
    // straight to a runtime request, with no static attempt (prefetch-static-
    // shell, "uses a runtime shell shell and a runtime prefetch when the page
    // reads cookies").
    it("plans a Partial Prefetching route's App Shell from the tree it fetches first", async () => {
      setUpShopRoute({ isRuntime: false });
      (globalThis as any).window.__VINEXT_LINK_PREFETCH_ROUTES__[0].partialPrefetching = true;
      const fetch = mockShellFetch();
      const respond = fetch.getMockImplementation()!;
      const requests: string[] = [];
      fetch.mockImplementation(async (input, init) => {
        const headers = new Headers(init?.headers);
        if (headers.get("Next-Router-Segment-Prefetch") === "/_tree") {
          requests.push("tree");
          const tree = { name: "", param: null, prefetchHints: 0, slots: null };
          return new Response(`0:${JSON.stringify({ tree, buildId: null, staleTime: 300 })}\n`, {
            headers: { "content-type": "text/x-component" },
          });
        }
        requests.push(headers.get("Next-Router-Prefetch") ?? "none");
        return respond(input, init);
      });

      await prefetch("/shop/electronics/phone", fetch, 2);
      expect(requests).toEqual(["tree", "3"]);
    });
  });

  it("treats a prefetch the server answered without a shell as a loading shell", async () => {
    useCacheComponentsProduction();
    const rscUrl = await prefetchStaticShell(null);
    const entry = getPrefetchCache().get(AppElementsWire.encodeCacheKey(rscUrl, null));

    expect(entry?.prefetchKind).toBe("loading-shell");
    expect(entry?.cacheForNavigation).toBe(false);
    expect(peekStaticShellPrefetchForNavigation(rscUrl)).toBeNull();
  });
});

// Regression: cloudflare/vinext#4515. Next.js keeps the payload
// router.experimental_prepare() requested until the prepared navigation
// commits (vercel/next.js#101050), however long that takes; it doesn't age
// out like a prefetch.
describe("router.experimental_prepare payload lifetime", () => {
  async function loadWithPrepare() {
    vi.stubEnv("__NEXT_PREPARE_NAVIGATION", "true");
    vi.resetModules();
    const navigation = await import("../packages/vinext/src/shims/app-router-navigation.js");
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("payload", { headers: { "content-type": "text/x-component" } }),
    );
    (globalThis as any).fetch = fetch;
    (globalThis as any).window[Symbol.for("vinext.navigationRuntime")] = {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: { navigate: vi.fn() },
    };
    const router = navigation.appRouterInstance as unknown as {
      experimental_prepare: (href: string) => { push(): void };
    };
    const seed = async (start: () => void) => {
      const calls = fetch.mock.calls.length;
      start();
      await waitForPrefetchSetup(() => fetch.mock.calls.length === calls + 1);
      const rscUrl = toRscUrlString(fetch.mock.calls[calls]![0]);
      const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, null);
      await waitForPrefetchSetup(
        () => navigation.getPrefetchCache().get(cacheKey)?.outcome === "cache-seeded",
      );
      return rscUrl;
    };
    return {
      advance: (ms: number) => {
        now += ms;
      },
      navigation,
      router,
      seed,
    };
  }

  const DAY = 24 * 60 * 60 * 1000;

  it("keeps a prepared payload past a prefetch's lifetime until a navigation consumes it", async () => {
    const { advance, navigation, router, seed } = await loadWithPrepare();
    const preparedRscUrl = await seed(() => router.experimental_prepare("/dashboard"));
    const prefetchedRscUrl = await seed(() =>
      navigation.appRouterInstance.prefetch("/settings", { kind: "full" }),
    );

    advance(DAY);

    expect(navigation.consumePrefetchResponse(prefetchedRscUrl, null, null)).toBeNull();
    const consumed = navigation.consumePrefetchResponse(preparedRscUrl, null, null);
    expect(consumed).not.toBeNull();
    // The data keeps its own lifetime once a navigation owns it.
    expect(consumed?.expiresAt ?? 0).toBeLessThan(Number.POSITIVE_INFINITY);

    // Consumed: a later prefetch of the URL ages out again.
    const laterRscUrl = await seed(() =>
      navigation.appRouterInstance.prefetch("/dashboard", { kind: "full" }),
    );
    advance(DAY);
    expect(navigation.consumePrefetchResponse(laterRscUrl, null, null)).toBeNull();
  });

  it("stops keeping a prepared payload once the cache is invalidated", async () => {
    const { advance, navigation, router, seed } = await loadWithPrepare();
    await seed(() => router.experimental_prepare("/dashboard"));

    navigation.invalidatePrefetchCache({ pingVisibleLinks: false });
    const refetchedRscUrl = await seed(() =>
      navigation.appRouterInstance.prefetch("/dashboard", { kind: "full" }),
    );
    advance(DAY);

    expect(navigation.consumePrefetchResponse(refetchedRscUrl, null, null)).toBeNull();
  });
});

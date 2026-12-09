import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { applyPrefetchRequestKindHeaders } from "../packages/vinext/src/shims/app-router-navigation.js";

// Next.js's client marks each prefetch by its fetch strategy
// (client/components/segment-cache): a per-segment static request carries
// `Next-Router-Segment-Prefetch`, a runtime prefetch `Next-Router-Prefetch: 2`
// and an App Shell rendered for the request `3`, without the segment header. Next.js's router-act test
// helper classifies responses by these headers (test/lib/router-act.ts).

function headersFor(renderMode: string): Headers {
  return new Headers({
    "next-router-prefetch": "1",
    "next-router-segment-prefetch": "1",
    "x-vinext-rsc-render-mode": renderMode,
  });
}

describe("applyPrefetchRequestKindHeaders", () => {
  it.each([
    ["prefetch-partial", "2"],
    ["prefetch-partial-navigation", "2"],
  ])("sends a %s prefetch as a runtime request (%s)", (mode, value) => {
    const headers = headersFor(mode);
    applyPrefetchRequestKindHeaders(headers);
    expect(headers.get("next-router-prefetch")).toBe(value);
    expect(headers.has("next-router-segment-prefetch")).toBe(false);
  });

  // Ported from Next.js test/e2e/app-dir/segment-cache/prefetch-static-shell
  // ("prefetches a fully static route with static requests only") and
  // prefetch-app-shell ("extracts the App Shell from a fully-static prerender
  // response"): the App Shell a route without a runtime prefetch gets is the
  // stored, prerendered one, so it arrives in a static per-segment response.
  it("keeps the stored App Shell's prefetch a static one", () => {
    const headers = headersFor("prefetch-app-shell");
    applyPrefetchRequestKindHeaders(headers);
    expect(headers.get("next-router-prefetch")).toBe("1");
    expect(headers.get("next-router-segment-prefetch")).toBe("1");
  });

  it("sends the App Shell of a route that prefetches at runtime as a RuntimeShell request (3)", () => {
    const headers = headersFor("prefetch-app-shell");
    applyPrefetchRequestKindHeaders(headers, true);
    expect(headers.get("next-router-prefetch")).toBe("3");
    expect(headers.has("next-router-segment-prefetch")).toBe(false);
  });

  it.each(["prefetch-static-shell", "prefetch-loading-shell", "prefetch-dynamic-shell"])(
    "keeps a %s prefetch a static one",
    (mode) => {
      const headers = headersFor(mode);
      applyPrefetchRequestKindHeaders(headers);
      expect(headers.get("next-router-prefetch")).toBe("1");
      expect(headers.get("next-router-segment-prefetch")).toBe("1");
    },
  );

  it("leaves a request that isn't a prefetch alone", () => {
    const headers = new Headers({ "x-vinext-rsc-render-mode": "prefetch-app-shell" });
    applyPrefetchRequestKindHeaders(headers);
    expect(headers.has("next-router-prefetch")).toBe(false);
  });
});

// The server renders an App Shell for the request only when a segment's
// `unstable_instant` asks for a runtime prefetch (`prefetchesAtRuntime` in
// server/app-page-static-shell-prefetch.ts); every other Partial Prefetching
// route gets its stored App Shell. The policy says which, so the prefetch is
// labelled as the request kind the server answers with.
describe("resolveAutoAppRoutePrefetch prefetchesAtRuntime", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    delete (globalThis as any).window;
  });

  async function resolveFor(route: Record<string, unknown>) {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    (globalThis as any).window = {
      location: { origin: "http://localhost", href: "http://localhost/" },
      __VINEXT_LINK_PREFETCH_ROUTES__: [
        {
          canPrefetchLoadingShell: false,
          isDynamic: true,
          partialPrefetching: true,
          patternParts: ["posts", ":id"],
          ...route,
        },
      ],
    };
    vi.resetModules();
    const { resolveAutoAppRoutePrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");
    return resolveAutoAppRoutePrefetch("/posts/1");
  }

  it("leaves a Partial Prefetching route's stored App Shell a static prefetch", async () => {
    const policy = await resolveFor({});
    expect(policy).toMatchObject({ prefetchStage: "shell", staticShell: true });
    expect(policy.prefetchesAtRuntime).toBeUndefined();
  });

  it("marks the App Shell of a route with a runtime unstable_instant as rendered at runtime", async () => {
    const policy = await resolveFor({ instant: "runtime" });
    expect(policy).toMatchObject({
      prefetchStage: "shell",
      prefetchesAtRuntime: true,
      staticShell: true,
    });
  });
});

// Ported from Next.js's segment cache scheduler: the Speculative phase of a
// `<Link prefetch={true}>` to a Partial Prefetching route sends a static
// request first only when the route tree's ShouldAttemptStaticPrefetch hint
// is set (scheduler.ts:1158-1171, 2300-2334), and a runtime prefetch
// otherwise (prefetch-static-shell, "speculative: uses a runtime prefetch
// when the page reads searchParams"). The App Shell's own static attempt
// reads ShouldAttemptStaticShell.
describe("attemptsStaticRequestFirst", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    delete (globalThis as any).window;
  });

  async function loadFor(prefetchHints: number | null) {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    (globalThis as any).window = {
      location: { origin: "http://localhost", href: "http://localhost/" },
      __VINEXT_LINK_PREFETCH_ROUTES__: [
        {
          canPrefetchLoadingShell: false,
          isDynamic: false,
          partialPrefetching: true,
          patternParts: ["posts"],
        },
      ],
    };
    vi.resetModules();
    const policyModule =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");
    if (prefetchHints !== null) {
      const { describeRouteTreeSegments, upsertRouteEntry } =
        await import("../packages/vinext/src/shims/internal/app-segment-cache.js");
      const tree = {
        name: "",
        param: null,
        prefetchHints,
        slots: { children: { name: "posts", param: null, prefetchHints, slots: null } },
      };
      upsertRouteEntry({
        buildId: null,
        compatibilityId: null,
        couldBeIntercepted: false,
        key: { nextUrl: null, pathname: "/posts", search: "" },
        rootParamNames: [],
        segments: describeRouteTreeSegments(tree),
        skeleton: { __route: "route:/posts", __layoutIds: [] } as never,
        staleAt: Date.now() + 60_000,
        status: "fulfilled",
        tree,
      });
    }
    return policyModule;
  }

  const SHOULD_ATTEMPT_STATIC_SHELL = 0b100000000000000;
  const SHOULD_ATTEMPT_STATIC_PREFETCH = 0b1000000000000000;

  it.each(["prefetch", "navigation"] as const)(
    "sends a %s stage as a runtime prefetch while the route tree is unknown",
    async (stage) => {
      const { attemptsStaticRequestFirst, resolvePartialAppRoutePrefetch } = await loadFor(null);
      const policy = resolvePartialAppRoutePrefetch("/posts", null, stage)!;
      expect(policy.staticPrefetchAttempt).toBeUndefined();
      expect(attemptsStaticRequestFirst(policy)).toBe(false);
    },
  );

  it("tries a static prefetch first when the tree's ShouldAttemptStaticPrefetch is set", async () => {
    const { attemptsStaticRequestFirst, resolvePartialAppRoutePrefetch } = await loadFor(
      SHOULD_ATTEMPT_STATIC_SHELL | SHOULD_ATTEMPT_STATIC_PREFETCH,
    );
    const policy = resolvePartialAppRoutePrefetch("/posts", null, "prefetch")!;
    expect(policy.staticPrefetchAttempt).toBe(true);
    expect(attemptsStaticRequestFirst(policy)).toBe(true);
  });

  it("goes straight to a runtime prefetch when only the shell is static", async () => {
    const {
      attemptsStaticRequestFirst,
      resolveAutoAppRoutePrefetch,
      resolvePartialAppRoutePrefetch,
    } = await loadFor(SHOULD_ATTEMPT_STATIC_SHELL);
    expect(attemptsStaticRequestFirst(resolveAutoAppRoutePrefetch("/posts"))).toBe(true);
    expect(
      attemptsStaticRequestFirst(resolvePartialAppRoutePrefetch("/posts", null, "prefetch")!),
    ).toBe(false);
  });

  it("sends the App Shell of a tree without ShouldAttemptStaticShell at runtime", async () => {
    const { attemptsStaticRequestFirst, resolveAutoAppRoutePrefetch } = await loadFor(0);
    const policy = resolveAutoAppRoutePrefetch("/posts");
    expect(policy.prefetchesAtRuntime).toBe(true);
    expect(attemptsStaticRequestFirst(policy)).toBe(false);
  });
});

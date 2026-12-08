/**
 * ISR cache unit tests.
 *
 * Tests cache key generation, normalization, hash truncation, background
 * regeneration deduplication, and cache value builders.
 *
 * These complement the integration-level ISR tests in features.test.ts
 * by testing the ISR cache layer in isolation.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import {
  isrCacheKey,
  pagesIsrCacheKey,
  appIsrCacheKey,
  appIsrFallbackShellKey,
  appIsrHtmlKey,
  appIsrRscKey,
  appIsrRouteKey,
  isrGet,
  isrGetFallbackShell,
  isrGetFallbackShellSegment,
  isrGetReadsFallbackShells,
  isrReadRouteTreeSkeleton,
  isrPageReadsFindOwnShells,
  isrSet,
  buildPagesCacheValue,
  buildAppPageCacheValue,
  normalizeMountedSlotsHeader,
  triggerBackgroundRegeneration,
  coalesceOnDemandRevalidation,
  coalesceOnDemandResponse,
} from "../packages/vinext/src/server/isr-cache.js";
import {
  DefaultCdnCacheAdapter,
  setCdnCacheAdapter,
  type CdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";
import { APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL } from "../packages/vinext/src/server/app-rsc-render-mode.js";
import { fnv1a64 } from "../packages/vinext/src/utils/hash.js";
import { buildPageCacheTags } from "../packages/vinext/src/server/implicit-tags.js";
import { markAppPprDynamicFallbackShellHtml } from "../packages/vinext/src/server/app-ppr-fallback-shell.js";
import { runWithExecutionContext } from "../packages/vinext/src/shims/request-context.js";
import {
  createRequestContext,
  getRequestContext,
  isInsideUnifiedScope,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import {
  MemoryCacheHandler,
  setCacheHandler,
  revalidatePath,
  type CachedFetchValue,
} from "../packages/vinext/src/shims/cache.js";

// ─── isrCacheKey ────────────────────────────────────────────────────────

// Revalidation secret
describe("revalidation secret", () => {
  const secretKey = Symbol.for("vinext.isrCache.devRevalidateSecret");
  const globals = globalThis as unknown as Record<PropertyKey, unknown>;
  const originalBakedSecret = process.env.__VINEXT_REVALIDATE_SECRET;

  beforeEach(() => {
    delete process.env.__VINEXT_REVALIDATE_SECRET;
    delete globals[secretKey];
  });

  afterEach(() => {
    if (originalBakedSecret === undefined) {
      delete process.env.__VINEXT_REVALIDATE_SECRET;
    } else {
      process.env.__VINEXT_REVALIDATE_SECRET = originalBakedSecret;
    }
    delete globals[secretKey];
    vi.resetModules();
  });

  it("shares the development fallback across separately evaluated module copies", async () => {
    vi.resetModules();
    const firstModule = await import("../packages/vinext/src/server/isr-cache.js");
    const secret = firstModule.getRevalidateSecret();

    // Simulate Vite's separate RSC/SSR module graphs by discarding the module
    // registry while leaving the process global intact.
    vi.resetModules();
    const secondModule = await import("../packages/vinext/src/server/isr-cache.js");
    const differentSecret = `${secret.slice(0, -1)}${secret.endsWith("0") ? "1" : "0"}`;

    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(secondModule).not.toBe(firstModule);
    expect(secondModule.getRevalidateSecret()).toBe(secret);
    expect(secondModule.isOnDemandRevalidateRequest(secret)).toBe(true);
    expect(secondModule.isOnDemandRevalidateRequest(differentSecret)).toBe(false);
  });

  it("prefers the baked production secret over the development fallback slot", async () => {
    globals[secretKey] = "development-fallback";
    process.env.__VINEXT_REVALIDATE_SECRET = "baked-production-secret";
    vi.resetModules();

    const module = await import("../packages/vinext/src/server/isr-cache.js");

    expect(module.getRevalidateSecret()).toBe("baked-production-secret");
    expect(module.isOnDemandRevalidateRequest("baked-production-secret")).toBe(true);
    expect(module.isOnDemandRevalidateRequest("development-fallback")).toBe(false);
  });
});

// Cache keys
describe("isrCacheKey", () => {
  it("keeps long pathnames whose fnv1a64 digests collide in separate entries", () => {
    // Found by a collision search: the two segments leave fnv1a64 in the same
    // state, so any shared tail collides too. A crafted request path must not
    // share another long path's entry.
    const tail = `-${"x".repeat(200)}`;
    const first = `/articles/801726145630c3c4${tail}`;
    const second = `/articles/fb1316807b9cbf78${tail}`;
    expect(fnv1a64(first)).toBe(fnv1a64(second));

    const key = isrCacheKey("pages", first);
    expect(key).toMatch(/^pages:__hash:[0-9a-f]{64}$/);
    expect(key).not.toBe(isrCacheKey("pages", second));
    expect(appIsrHtmlKey(first)).not.toBe(appIsrHtmlKey(second));
  });

  it("generates pages: prefix for Pages Router", () => {
    expect(isrCacheKey("pages", "/about")).toBe("pages:/about");
  });

  it("generates app: prefix for App Router", () => {
    expect(isrCacheKey("app", "/dashboard")).toBe("app:/dashboard");
  });

  it("preserves root / without stripping", () => {
    expect(isrCacheKey("pages", "/")).toBe("pages:/");
  });

  it("strips trailing slash from non-root paths", () => {
    expect(isrCacheKey("pages", "/about/")).toBe("pages:/about");
  });

  it("does not strip trailing slash from root", () => {
    expect(isrCacheKey("pages", "/")).toBe("pages:/");
  });

  it("handles deeply nested paths", () => {
    expect(isrCacheKey("app", "/blog/2024/01/my-post")).toBe("app:/blog/2024/01/my-post");
  });

  it("hashes very long paths (> 200 chars)", () => {
    const longPath = "/" + "a".repeat(250);
    const key = isrCacheKey("pages", longPath);
    expect(key).toMatch(/^pages:__hash:/);
    // Hash should be deterministic
    const key2 = isrCacheKey("pages", longPath);
    expect(key).toBe(key2);
  });

  it("does not hash paths that produce keys <= 200 chars", () => {
    const shortPath = "/about";
    const key = isrCacheKey("pages", shortPath);
    expect(key).toBe("pages:/about");
    expect(key).not.toContain("__hash:");
  });

  it("different long paths produce different hashes", () => {
    const path1 = "/" + "a".repeat(250);
    const path2 = "/" + "b".repeat(250);
    expect(isrCacheKey("pages", path1)).not.toBe(isrCacheKey("pages", path2));
  });

  it("includes buildId in key when provided", () => {
    expect(isrCacheKey("pages", "/about", "abc123")).toBe("pages:abc123:/about");
  });

  it("includes buildId in app router key", () => {
    expect(isrCacheKey("app", "/dashboard", "build-42")).toBe("app:build-42:/dashboard");
  });

  it("preserves root with buildId", () => {
    expect(isrCacheKey("pages", "/", "v1")).toBe("pages:v1:/");
  });

  it("strips trailing slash with buildId", () => {
    expect(isrCacheKey("pages", "/about/", "v1")).toBe("pages:v1:/about");
  });

  it("hashes long paths with buildId", () => {
    const longPath = "/" + "a".repeat(250);
    const key = isrCacheKey("pages", longPath, "build-99");
    expect(key).toMatch(/^pages:build-99:__hash:/);
  });

  it("without buildId format is unchanged (backward compat)", () => {
    expect(isrCacheKey("pages", "/about")).toBe("pages:/about");
    expect(isrCacheKey("app", "/dashboard")).toBe("app:/dashboard");
  });
});

describe("App Router ISR cache key primitives", () => {
  const originalBuildId = process.env.__VINEXT_BUILD_ID;

  afterEach(() => {
    if (originalBuildId === undefined) {
      delete process.env.__VINEXT_BUILD_ID;
      return;
    }

    process.env.__VINEXT_BUILD_ID = originalBuildId;
  });

  it("builds separate html, rsc, and route keys from the normalized pathname", () => {
    delete process.env.__VINEXT_BUILD_ID;

    expect(appIsrHtmlKey("/about/")).toBe("app:v3:/about:html");
    expect(appIsrRscKey("/about/")).toBe("app:v3:/about:rsc");
    // Route-handler entries didn't change with the page v3 format, so their keys stay v2.
    expect(appIsrRouteKey("/api/feed")).toBe("app:v2:/api/feed:route");
    expect(appIsrRouteKey("/api/feed/")).toBe("app:v2:/api/feed:route:trailing-slash");
  });

  it("includes the build id when present", () => {
    process.env.__VINEXT_BUILD_ID = "build-42";

    expect(appIsrHtmlKey("/dashboard")).toBe("app:v3:build-42:/dashboard:html");
  });

  it("supports explicit build ids when deriving suffixed app keys", () => {
    expect(appIsrCacheKey("/dashboard", "html", "build-42")).toBe(
      "app:v3:build-42:/dashboard:html",
    );
  });

  it("keeps fallback shell keys apart from the page keys of the same pathname", () => {
    // A request for `/en/%5Bslug%5D` decodes to the shell's own pathname.
    expect(appIsrFallbackShellKey("/en/[slug]", "html", "build-42")).toBe(
      "app-fallback-shell:v1:build-42:/en/[slug]:html",
    );
    // No build ID can spell a shell key as a page key.
    expect(appIsrFallbackShellKey("/en/[slug]", "html", "release")).not.toBe(
      appIsrCacheKey("/en/[slug]", "html", "release:fallback-shell"),
    );
    expect(appIsrFallbackShellKey("/en/[slug]", "html")).toMatch(/^app-fallback-shell:/);
    expect(appIsrFallbackShellKey("/en/[slug]", "html", "build-42")).not.toBe(
      appIsrCacheKey("/en/[slug]", "html", "build-42"),
    );
    expect(appIsrFallbackShellKey("/en/[slug]", "rsc", "build-42")).not.toBe(
      appIsrCacheKey("/en/[slug]", "rsc", "build-42"),
    );

    const longPathname = `/en/${"x".repeat(220)}/[slug]`;
    expect(appIsrFallbackShellKey(longPathname, "html", "build-42")).toMatch(
      /^app-fallback-shell:v1:build-42:__hash:[a-f0-9]{64}:html$/,
    );
    expect(appIsrFallbackShellKey(longPathname, "html", "build-42")).not.toBe(
      appIsrCacheKey(longPathname, "html", "build-42"),
    );
  });

  it("does not read pre-v2 App entries when the build id stays stable", async () => {
    process.env.__VINEXT_BUILD_ID = "stable-build";
    setCacheHandler(new MemoryCacheHandler());
    const legacyValue = buildAppPageCacheValue("<html>legacy</html>");
    for (const legacyKey of [
      "app:stable-build:/dashboard:html",
      "app:stable-build:/dashboard:rsc",
      "app:stable-build:/api/feed:route",
      "app:stable-build:/api/feed:route:trailing-slash",
    ]) {
      await isrSet(legacyKey, legacyValue, { cacheControl: { revalidate: 3600 } });
    }

    await expect(isrGet(appIsrHtmlKey("/dashboard"))).resolves.toBeNull();
    await expect(isrGet(appIsrRscKey("/dashboard"))).resolves.toBeNull();
    await expect(isrGet(appIsrRouteKey("/api/feed"))).resolves.toBeNull();
    await expect(isrGet(appIsrRouteKey("/api/feed/"))).resolves.toBeNull();
  });

  // v3 stores a page's own PPR shell under the page keys. A v2 reader would
  // serve that shell as the finished page, so a rollback with a stable build
  // id must not reach v3 page entries, nor v3 code reach v2 ones. Route-handler
  // entries didn't change, so they stay v2 and reachable across the deploy.
  it("keeps v2 App page entries unreachable and v2 route entries reachable when the build id stays stable", async () => {
    process.env.__VINEXT_BUILD_ID = "stable-build";
    setCacheHandler(new MemoryCacheHandler());
    const v2Value = buildAppPageCacheValue("<html>v2</html>");
    for (const v2Key of [
      "app:v2:stable-build:/dashboard:html",
      "app:v2:stable-build:/dashboard:rsc",
      "app:v2:stable-build:/api/feed:route",
    ]) {
      await isrSet(v2Key, v2Value, { cacheControl: { revalidate: 3600 } });
    }

    expect(appIsrHtmlKey("/dashboard")).toBe("app:v3:stable-build:/dashboard:html");
    await expect(isrGet(appIsrHtmlKey("/dashboard"))).resolves.toBeNull();
    await expect(isrGet(appIsrRscKey("/dashboard"))).resolves.toBeNull();
    expect(appIsrRouteKey("/api/feed")).toBe("app:v2:stable-build:/api/feed:route");
    await expect(isrGet(appIsrRouteKey("/api/feed"))).resolves.not.toBeNull();
  });

  it("hashes long pathname keys while preserving the cache entry suffix", () => {
    delete process.env.__VINEXT_BUILD_ID;

    const key = appIsrRscKey("/" + "a".repeat(250));

    expect(key).toMatch(/^app:v3:__hash:[0-9a-f]{64}:rsc$/);
  });

  it("keys mounted-slot RSC variants by normalized mounted-slot header", () => {
    delete process.env.__VINEXT_BUILD_ID;

    const first = appIsrRscKey("/feed", "slot:modal:/ slot:sidebar:/");
    const second = appIsrRscKey("/feed", "slot:sidebar:/ slot:modal:/");

    expect(first).toBe(second);
    expect(first).toMatch(/^app:v3:\/feed:rsc:slots:[0-9a-f]{64}$/);
  });

  it("bounds RSC cache-key cardinality against attacker-supplied mounted-slot values", () => {
    // SECURITY-AUDIT-2026-05 F-PROD-1: an attacker who forges
    // X-Vinext-Mounted-Slots: <unique-value> must not be able to fan out
    // unbounded distinct cache keys (per-write KV billing / wallet attack).
    delete process.env.__VINEXT_BUILD_ID;

    const keys = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      // Each of these violates the legitimate slot:<name>:<treePath> wire
      // shape and must be dropped by normalization.
      keys.add(appIsrRscKey("/feed", `attacker-${i}`));
    }
    // All 1000 distinct attacker values collapse to the same "no slots" key.
    expect(keys.size).toBe(1);
    expect(keys.values().next().value).toBe("app:v3:/feed:rsc");
  });

  it("caps cache-key cardinality when an attacker pads the mounted-slots header", () => {
    delete process.env.__VINEXT_BUILD_ID;

    // Even when every token has the legitimate wire shape, the raw header
    // length is capped (4096 bytes). When attacker payloads exceed the cap
    // they are dropped to null, collapsing into the no-slots cache key.
    const keys = new Set<string>();
    for (let batch = 0; batch < 100; batch++) {
      // 1000 legitimate tokens per batch easily exceeds the 4 KiB length cap.
      const tokens = Array.from({ length: 1000 }, (_, i) => `slot:b${batch}_s${i}:/`).join(" ");
      keys.add(appIsrRscKey("/feed", tokens));
    }
    expect(keys.size).toBe(1);
    expect(keys.values().next().value).toBe("app:v3:/feed:rsc");
  });

  it("keys intercepted RSC variants by source context", () => {
    delete process.env.__VINEXT_BUILD_ID;

    const fromFeed = appIsrRscKey("/photos/42", "slot:modal:/", undefined, "/feed");
    const fromGallery = appIsrRscKey("/photos/42", "slot:modal:/", undefined, "/gallery");
    const direct = appIsrRscKey("/photos/42", "slot:modal:/");

    expect(fromFeed).not.toBe(fromGallery);
    expect(fromFeed).not.toBe(direct);
    expect(fromFeed).toMatch(/^app:v3:\/photos\/42:rsc:source:[0-9a-f]{64}:slots:[0-9a-f]{64}$/);
  });

  it("keys supplemental RSC variants by their verified interception id", () => {
    delete process.env.__VINEXT_BUILD_ID;

    const modal = appIsrRscKey(
      "/photos/42",
      null,
      undefined,
      "/feed",
      "interception:slot:modal:/feed:/feed->/photos/:id",
    );
    const drawer = appIsrRscKey(
      "/photos/42",
      null,
      undefined,
      "/feed",
      "interception:slot:drawer:/feed:/feed->/photos/:id",
    );

    expect(modal).not.toBe(drawer);
    expect(modal).toMatch(/^app:v3:\/photos\/42:rsc:source:[0-9a-f]{64}:selector:[0-9a-f]{64}$/);
  });

  // The source is matched on its raw segments, so `/%66eed` does not reach a
  // static `/feed` source and the two can render different source trees.
  it("keys intercepted RSC variants by the raw source context", () => {
    delete process.env.__VINEXT_BUILD_ID;

    const encoded = appIsrRscKey("/photos/1", "modal", undefined, "/%66eed");
    const plain = appIsrRscKey("/photos/1", "modal", undefined, "/feed");

    expect(encoded).not.toBe(plain);
    expect(appIsrRscKey("/photos/1", "modal", undefined, "/feed")).toBe(plain);
  });

  it("ignores invalid source context before keying intercepted RSC variants", () => {
    delete process.env.__VINEXT_BUILD_ID;

    const invalidSource = appIsrRscKey("/photos/42", "modal", undefined, "/feed?tab=popular");
    const direct = appIsrRscKey("/photos/42", "modal");

    expect(invalidSource).toBe(direct);
  });

  it("keys RSC loading-shell prefetch variants separately from normal navigation variants", () => {
    delete process.env.__VINEXT_BUILD_ID;

    expect(appIsrRscKey("/feed", null, APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL)).toBe(
      "app:v3:/feed:rsc:prefetch-loading-shell",
    );
    expect(
      appIsrRscKey("/feed", "slot:modal:/", APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL),
    ).toMatch(/^app:v3:\/feed:rsc:slots:[0-9a-f]{64}:prefetch-loading-shell$/);
  });
});

describe("normalizeMountedSlotsHeader", () => {
  it("returns null for missing or blank mounted-slot headers", () => {
    expect(normalizeMountedSlotsHeader(null)).toBeNull();
    expect(normalizeMountedSlotsHeader("   \t\n  ")).toBeNull();
  });

  it("deduplicates and sorts whitespace-separated slot ids", () => {
    expect(
      normalizeMountedSlotsHeader(" slot:sidebar:/  slot:modal:/ slot:sidebar:/\tslot:cart:/ "),
    ).toBe("slot:cart:/ slot:modal:/ slot:sidebar:/");
  });
});

// ─── buildPagesCacheValue ───────────────────────────────────────────────

describe("buildPagesCacheValue", () => {
  it("builds correct structure", () => {
    const value = buildPagesCacheValue("<html>test</html>", { title: "Test" });
    expect(value.kind).toBe("PAGES");
    expect(value.html).toBe("<html>test</html>");
    expect(value.pageData).toEqual({ title: "Test" });
    expect(value.headers).toBeUndefined();
    expect(value.status).toBeUndefined();
  });

  it("includes status when provided", () => {
    const value = buildPagesCacheValue("<html>404</html>", {}, 404);
    expect(value.status).toBe(404);
  });
});

// ─── buildAppPageCacheValue ─────────────────────────────────────────────

describe("buildAppPageCacheValue", () => {
  it("builds correct structure", () => {
    const value = buildAppPageCacheValue("<html>app</html>");
    expect(value.kind).toBe("APP_PAGE");
    expect(value.html).toBe("<html>app</html>");
    expect(value.rscData).toBeUndefined();
    expect(value.headers).toBeUndefined();
    expect(value.postponed).toBeUndefined();
    expect(value.status).toBeUndefined();
  });

  it("includes rscData when provided", () => {
    const rscData = new ArrayBuffer(8);
    const value = buildAppPageCacheValue("<html>app</html>", rscData);
    expect(value.rscData).toBe(rscData);
  });

  it("includes status when provided", () => {
    const value = buildAppPageCacheValue("<html>app</html>", undefined, 200);
    expect(value.status).toBe(200);
  });
});

// ─── Expire ceiling handling ────────────────────────────────────────────

describe("ISR expire ceiling", () => {
  beforeEach(() => {
    vi.useRealTimers();
    setCacheHandler(new MemoryCacheHandler());
  });

  it("serves stale within expire and retains entries beyond expire for blocking regeneration", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);

    await isrSet("expire-test", buildPagesCacheValue("<html>cached</html>", {}), {
      cacheControl: { revalidate: 1, expire: 3 },
    });

    vi.setSystemTime(2_500);
    const stale = await isrGet("expire-test");
    expect(stale?.isStale).toBe(true);
    expect(stale?.value.value?.kind).toBe("PAGES");

    vi.setSystemTime(4_500);
    const expired = await isrGet("expire-test");
    expect(expired).toMatchObject({ isStale: true, isExpired: true });
    expect(expired?.value.value?.kind).toBe("PAGES");

    // Hard expiry is a serving boundary, not deletion. The old value remains
    // available as regeneration input until the fresh write replaces it.
    await expect(isrGet("expire-test")).resolves.toMatchObject({
      isStale: true,
      isExpired: true,
    });
  });

  it("preserves legacy revalidate context while writing cache-control metadata", async () => {
    let setContext: Record<string, unknown> | undefined;
    setCacheHandler({
      async get() {
        return null;
      },
      async set(_key, _data, ctx) {
        setContext = ctx;
      },
      async revalidateTag() {},
    });

    await isrSet("compat-test", buildPagesCacheValue("<html>cached</html>", {}), {
      cacheControl: { revalidate: 60, expire: 300 },
      tags: ["tag"],
    });

    expect(setContext).toEqual({
      cacheControl: { revalidate: 60, expire: 300 },
      revalidate: 60,
      tags: ["tag"],
    });
  });

  it("stores revalidate false without creating a revalidation deadline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);

    await isrSet("static-test", buildPagesCacheValue("<html>static</html>", {}), {
      cacheControl: { revalidate: false },
    });

    vi.setSystemTime(1_000 + 10 * 31_536_000 * 1000);
    const cached = await isrGet("static-test");
    expect(cached?.isStale).toBe(false);
    expect(cached?.value.cacheControl).toEqual({ revalidate: false });
  });

  it("retains expired entries surfaced by custom cache handlers", async () => {
    setCacheHandler({
      async get() {
        return {
          lastModified: Date.now() - 10_000,
          cacheState: "expired",
          value: buildPagesCacheValue("<html>expired</html>", {}),
        };
      },
      async set() {},
      async revalidateTag() {},
    });

    await expect(isrGet("expired-handler-entry")).resolves.toMatchObject({
      isStale: true,
      isExpired: true,
      value: {
        cacheState: "expired",
        value: { kind: "PAGES", html: "<html>expired</html>" },
      },
    });
  });
});

// ─── Tag invalidation durability ────────────────────────────────────────

describe("MemoryCacheHandler tag invalidation durability", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // A path's own shell shares its page's key. Its producer reads the key, then
  // writes; a page another request stores in between must survive the write.
  it("never lets a path's own shell replace a page stored after the shell's read", async () => {
    const handler = new MemoryCacheHandler();
    const key = appIsrHtmlKey("/posts/one");
    const shell = (html: string) =>
      buildAppPageCacheValue(markAppPprDynamicFallbackShellHtml(html));
    const shellWrite = { appPageShellPart: "document", revalidate: false, tags: [] };

    expect(await handler.get(key, { appPageShellPart: "document" })).toBeNull();
    await handler.set(key, buildAppPageCacheValue("<p>page</p>"), { revalidate: false, tags: [] });
    await handler.set(key, shell("<p>shell</p>"), shellWrite);
    expect((await handler.get(key))?.value).toMatchObject({ html: "<p>page</p>" });

    // A shell still replaces a shell, and anything replaces a shell.
    const other = appIsrHtmlKey("/posts/two");
    await handler.set(other, shell("<p>old shell</p>"), shellWrite);
    await handler.set(other, shell("<p>new shell</p>"), shellWrite);
    expect((await handler.get(other))?.value).toMatchObject({
      html: markAppPprDynamicFallbackShellHtml("<p>new shell</p>"),
    });
    await handler.set(other, buildAppPageCacheValue("<p>page</p>"), {
      revalidate: false,
      tags: [],
    });
    expect((await handler.get(other))?.value).toMatchObject({ html: "<p>page</p>" });
  });

  // Next.js keeps every tag invalidation in an unbounded map, so an entry
  // stored before an invalidation is never served again, however many other
  // tags are revalidated later.
  // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/server/lib/incremental-cache/tags-manifest.external.ts
  it("keeps unread entries invalidated after many later revalidations", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    const handler = new MemoryCacheHandler();
    setCacheHandler(handler);

    const pathname = "/posts/secret";
    const tags = buildPageCacheTags(pathname, [], ["posts", "[slug]"], "page");
    const policy = { cacheControl: { revalidate: false as const }, tags };
    await isrSet(appIsrHtmlKey(pathname), buildAppPageCacheValue("<p>draft</p>"), policy);
    await isrSet(
      appIsrRscKey(pathname),
      buildAppPageCacheValue("", new TextEncoder().encode("<p>draft (rsc)</p>").buffer),
      policy,
    );
    // A fetch made by the page carries only its own tags; the page's implicit
    // tags reach it as read-time soft tags.
    const fetchValue: CachedFetchValue = {
      kind: "FETCH",
      data: { headers: {}, body: "draft", url: "https://api.example/posts/secret" },
      tags: [],
      revalidate: false,
    };
    await handler.set("fetch:secret", fetchValue, { tags: [] });

    vi.setSystemTime(2_000);
    await Promise.resolve(revalidatePath(pathname));
    expect(await isrGet(appIsrHtmlKey(pathname))).toBeNull();
    expect(await handler.get("fetch:secret", { softTags: tags })).toBeNull();

    // Revalidate more distinct paths than the old 10,000-marker cap held.
    vi.setSystemTime(3_000);
    for (let i = 0; i <= 10_000; i++) {
      await Promise.resolve(revalidatePath(`/posts/other-${i}`));
    }

    expect(await isrGet(appIsrRscKey(pathname))).toBeNull();
    expect(await handler.get("fetch:secret", { softTags: tags })).toBeNull();
  });
});

// ─── triggerBackgroundRegeneration ───────────────────────────────────────

describe("coalesceOnDemandRevalidation", () => {
  it("keeps the request that starts a shared revalidation alive until it settles", async () => {
    // Concurrent res.revalidate() calls for the page await the same render,
    // and workerd drops a canceled request's pending I/O.
    let finish: () => void = () => {};
    const rendered = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const creator = { waitUntil: vi.fn() };
    const joiner = { waitUntil: vi.fn() };

    const first = runWithExecutionContext(creator, () =>
      coalesceOnDemandRevalidation("coalesce-lifetime", () => rendered),
    );
    const second = runWithExecutionContext(joiner, () =>
      coalesceOnDemandRevalidation("coalesce-lifetime", () => rendered),
    );

    expect(second).toBe(first);
    expect(creator.waitUntil).toHaveBeenCalledOnce();
    expect(joiner.waitUntil).not.toHaveBeenCalled();
    finish();
    await first;
  });
});

describe("coalesceOnDemandResponse", () => {
  it("releases the body a HEAD revalidation leaves out", async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    });
    const response = await coalesceOnDemandResponse(
      "coalesce-head-body",
      "HEAD",
      async () => new Response(body, { headers: { "x-test": "1" } }),
    );

    expect(canceled).toBe(true);
    expect(response?.body).toBeNull();
    expect(response?.headers.get("x-test")).toBe("1");
  });

  it("preserves a HEAD response when cancelling the unused body rejects", async () => {
    const bodyError = new Error("render stream failed");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(bodyError);
      },
    });
    const [readBody, unusedBody] = body.tee();
    await expect(new Response(readBody).text()).rejects.toBe(bodyError);

    const response = await coalesceOnDemandResponse(
      "coalesce-head-errored-body",
      "HEAD",
      async () => new Response(unusedBody, { status: 202, headers: { etag: '"test"' } }),
    );

    expect(response?.status).toBe(202);
    expect(response?.headers.get("etag")).toBe('"test"');
    expect(response?.body).toBeNull();
  });

  it("still reports errors reading a GET response body", async () => {
    const bodyError = new Error("render stream failed");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(bodyError);
      },
    });

    await expect(
      coalesceOnDemandResponse("coalesce-get-errored-body", "GET", async () => new Response(body)),
    ).rejects.toBe(bodyError);
  });

  it.each([204, 205, 304])("copies a bodyless %s response", async (status) => {
    const response = await coalesceOnDemandResponse(
      `coalesce-bodyless-${status}`,
      "GET",
      async () => new Response(null, { status }),
    );

    expect(response?.status).toBe(status);
    expect(response?.body).toBeNull();
  });
});

describe("triggerBackgroundRegeneration", () => {
  it("calls the render function", async () => {
    const renderFn = vi.fn().mockResolvedValue(undefined);
    triggerBackgroundRegeneration("regen-test-1", renderFn);
    // Wait for the async operation
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(renderFn).toHaveBeenCalledOnce();
  });

  it("deduplicates concurrent regeneration for same key", async () => {
    let resolveFirst: () => void;
    const firstPromise = new Promise<void>((r) => {
      resolveFirst = r;
    });
    const renderFn1 = vi.fn().mockReturnValue(firstPromise);
    const renderFn2 = vi.fn().mockResolvedValue(undefined);

    triggerBackgroundRegeneration("regen-test-2", renderFn1);
    triggerBackgroundRegeneration("regen-test-2", renderFn2);

    // Only the first should have been called
    expect(renderFn1).toHaveBeenCalledOnce();
    expect(renderFn2).not.toHaveBeenCalled();

    // Complete the first
    resolveFirst!();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it("allows regeneration after previous completes", async () => {
    const renderFn1 = vi.fn().mockResolvedValue(undefined);
    triggerBackgroundRegeneration("regen-test-3", renderFn1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(renderFn1).toHaveBeenCalledOnce();

    // After completion, a new regeneration should be allowed
    const renderFn2 = vi.fn().mockResolvedValue(undefined);
    triggerBackgroundRegeneration("regen-test-3", renderFn2);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(renderFn2).toHaveBeenCalledOnce();
  });

  it("handles render function errors gracefully", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const renderFn = vi.fn().mockRejectedValue(new Error("render failed"));

    triggerBackgroundRegeneration("regen-test-4", renderFn);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(renderFn).toHaveBeenCalledOnce();
    expect(consoleError).toHaveBeenCalled();

    // After error, key should be cleared so new regeneration is possible
    const renderFn2 = vi.fn().mockResolvedValue(undefined);
    triggerBackgroundRegeneration("regen-test-4", renderFn2);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(renderFn2).toHaveBeenCalledOnce();

    consoleError.mockRestore();
  });

  it("reports error via onRequestError handler when errorContext is provided", async () => {
    let finishReporting!: () => void;
    const reportingFinished = new Promise<void>((resolve) => {
      finishReporting = resolve;
    });
    const handler = vi.fn((..._args: unknown[]) => reportingFinished);
    globalThis.__VINEXT_onRequestErrorHandler__ = handler;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const waitUntilPromises: Promise<unknown>[] = [];

    try {
      const renderFn = vi.fn().mockRejectedValue(new Error("regen failed"));
      await runWithExecutionContext(
        {
          waitUntil(promise) {
            waitUntilPromises.push(promise);
          },
        },
        async () => {
          triggerBackgroundRegeneration("regen-report-error", renderFn, {
            routerKind: "App Router",
            routePath: "/blog/[slug]",
            routeType: "render",
          });
        },
      );

      await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
      expect(waitUntilPromises).toHaveLength(2);
      const regeneration = waitUntilPromises[0];
      let regenerationSettled = false;
      void regeneration.then(() => {
        regenerationSettled = true;
      });
      await Promise.resolve();
      expect(regenerationSettled).toBe(false);

      const [error, request, context] = handler.mock.calls[0];
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("regen failed");
      expect(request).toEqual({ path: "regen-report-error", method: "GET", headers: {} });
      expect(context).toEqual({
        routerKind: "App Router",
        routePath: "/blog/[slug]",
        routeType: "render",
        revalidateReason: "stale",
      });

      finishReporting();
      await regeneration;
      expect(regenerationSettled).toBe(true);
    } finally {
      finishReporting();
      delete globalThis.__VINEXT_onRequestErrorHandler__;
      consoleError.mockRestore();
    }
  });

  it("does not report an error that an inner render boundary already reported", async () => {
    const handler = vi.fn();
    globalThis.__VINEXT_onRequestErrorHandler__ = handler;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const reportedError = new Error("already reported");

    try {
      triggerBackgroundRegeneration(
        "regen-already-reported",
        vi.fn().mockRejectedValue(reportedError),
        {
          routerKind: "App Router",
          routePath: "/blog/[slug]",
          routeType: "render",
          shouldReport: (error) => error !== reportedError,
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(handler).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalled();
    } finally {
      delete globalThis.__VINEXT_onRequestErrorHandler__;
      consoleError.mockRestore();
    }
  });

  it("does NOT call onRequestError handler when errorContext is omitted", async () => {
    const handler = vi.fn();
    globalThis.__VINEXT_onRequestErrorHandler__ = handler;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const renderFn = vi.fn().mockRejectedValue(new Error("regen failed"));
      triggerBackgroundRegeneration("regen-no-ctx", renderFn);
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(consoleError).toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();

      // Not reported, so VINEXT_QUIET still logs it.
      vi.stubEnv("VINEXT_QUIET", "1");
      consoleError.mockClear();
      triggerBackgroundRegeneration("regen-no-ctx-quiet", renderFn);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(consoleError).toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      delete globalThis.__VINEXT_onRequestErrorHandler__;
      consoleError.mockRestore();
    }
  });

  it("preserves non-Error throw values when reporting", async () => {
    const handler = vi.fn();
    globalThis.__VINEXT_onRequestErrorHandler__ = handler;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const renderFn = vi.fn().mockRejectedValue("string error");
      triggerBackgroundRegeneration("regen-string-error", renderFn, {
        routerKind: "Pages Router",
        routePath: "/about",
        routeType: "render",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(handler).toHaveBeenCalledOnce();
      const [error] = handler.mock.calls[0];
      expect(error).toBe("string error");
    } finally {
      delete globalThis.__VINEXT_onRequestErrorHandler__;
      consoleError.mockRestore();
    }
  });

  it("different keys run independently", async () => {
    const renderFnA = vi.fn().mockResolvedValue(undefined);
    const renderFnB = vi.fn().mockResolvedValue(undefined);

    triggerBackgroundRegeneration("regen-test-5a", renderFnA);
    triggerBackgroundRegeneration("regen-test-5b", renderFnB);

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(renderFnA).toHaveBeenCalledOnce();
    expect(renderFnB).toHaveBeenCalledOnce();
  });

  it("calls ctx.waitUntil with the regen promise when ctx is in ALS", async () => {
    const waitUntil = vi.fn();
    const ctx = { waitUntil };

    let resolveRender: () => void;
    const renderPromise = new Promise<void>((r) => {
      resolveRender = r;
    });
    const renderFn = vi.fn().mockReturnValue(renderPromise);

    await runWithExecutionContext(ctx, async () => {
      triggerBackgroundRegeneration("regen-ctx-1", renderFn);
    });

    expect(waitUntil).toHaveBeenCalledOnce();
    expect(waitUntil).toHaveBeenCalledWith(expect.any(Promise));

    resolveRender!();
    await renderPromise;
  });

  it("preserves unified request context for async work started by regeneration", async () => {
    let releaseRender!: () => void;
    const resumeRender = new Promise<void>((resolve) => {
      releaseRender = resolve;
    });

    let regenPromise: Promise<unknown> | null = null;
    const executionContext = {
      waitUntil(promise: Promise<unknown>) {
        regenPromise = promise;
      },
    };

    let sawUnifiedScope = false;
    let collectedTags: string[] = [];

    await runWithExecutionContext(executionContext, async () => {
      await runWithRequestContext(
        createRequestContext({ currentRequestTags: ["outer-tag"] }),
        async () => {
          triggerBackgroundRegeneration("regen-unified-scope", async () => {
            await resumeRender;
            sawUnifiedScope = isInsideUnifiedScope();
            collectedTags = [...getRequestContext().currentRequestTags];
          });
        },
      );
    });

    expect(isInsideUnifiedScope()).toBe(false);
    if (!regenPromise) {
      throw new Error("expected triggerBackgroundRegeneration to register waitUntil");
    }
    const pendingRegen = regenPromise;

    releaseRender();
    await Promise.resolve(pendingRegen);

    expect(sawUnifiedScope).toBe(true);
    expect(collectedTags).toEqual(["outer-tag"]);
  });

  it("does not require ctx — works without it", async () => {
    const renderFn = vi.fn().mockResolvedValue(undefined);
    // No ctx passed — should not throw
    triggerBackgroundRegeneration("regen-no-ctx", renderFn);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(renderFn).toHaveBeenCalledOnce();
  });
});

// ─── revalidatePath with type parameter ──────────────────────────────────

describe("revalidatePath type parameter", () => {
  let handler: MemoryCacheHandler;

  function staticRouteSegments(pathname: string): string[] {
    return pathname.split("/").filter(Boolean);
  }

  /** Helper: store a FETCH cache entry with path + implicit hierarchy tags. */
  async function seedEntry(
    path: string,
    body: string,
    routeSegments = staticRouteSegments(path),
  ): Promise<void> {
    const tags = buildPageCacheTags(path, [], routeSegments, "page");
    const value: CachedFetchValue = {
      kind: "FETCH",
      data: { headers: {}, body, url: path },
      tags,
      revalidate: false,
    };
    await handler.set(`entry:${path}`, value, { tags });
  }

  beforeEach(() => {
    handler = new MemoryCacheHandler();
    setCacheHandler(handler);
  });

  it("invalidates the layout path AND all child paths when type is 'layout'", async () => {
    await seedEntry("/dashboard", "dashboard-root");
    await seedEntry("/dashboard/settings", "settings");
    await seedEntry("/dashboard/profile", "profile");
    await seedEntry("/about", "about-page");

    // All four entries should be present before revalidation
    expect(await handler.get("entry:/dashboard")).not.toBeNull();
    expect(await handler.get("entry:/dashboard/settings")).not.toBeNull();
    expect(await handler.get("entry:/dashboard/profile")).not.toBeNull();
    expect(await handler.get("entry:/about")).not.toBeNull();

    await Promise.resolve(revalidatePath("/dashboard", "layout"));

    // All three dashboard entries should be invalidated
    expect(await handler.get("entry:/dashboard")).toBeNull();
    expect(await handler.get("entry:/dashboard/settings")).toBeNull();
    expect(await handler.get("entry:/dashboard/profile")).toBeNull();

    // /about should NOT be invalidated
    expect(await handler.get("entry:/about")).not.toBeNull();
  });

  it("invalidates only the exact path when type is 'page'", async () => {
    await seedEntry("/about", "about-page");
    await seedEntry("/about/team", "about-team");

    await Promise.resolve(revalidatePath("/about", "page"));

    // Only /about should be invalidated
    expect(await handler.get("entry:/about")).toBeNull();
    // /about/team should remain
    expect(await handler.get("entry:/about/team")).not.toBeNull();
  });

  it("invalidates the exact path when no type is specified", async () => {
    await seedEntry("/about", "about-page");
    await seedEntry("/about/team", "about-team");

    await Promise.resolve(revalidatePath("/about"));

    // Only /about should be invalidated
    expect(await handler.get("entry:/about")).toBeNull();
    // /about/team should remain
    expect(await handler.get("entry:/about/team")).not.toBeNull();
  });

  it("uses route pattern tags for typed dynamic route invalidation", async () => {
    await seedEntry("/blog/hello", "hello", ["blog", "[slug]"]);

    await Promise.resolve(revalidatePath("/blog/hello", "layout"));
    expect(await handler.get("entry:/blog/hello")).not.toBeNull();

    await Promise.resolve(revalidatePath("/blog/[slug]", "layout"));
    expect(await handler.get("entry:/blog/hello")).toBeNull();

    await seedEntry("/blog/hello", "hello", ["blog", "[slug]"]);

    await Promise.resolve(revalidatePath("/blog/hello"));
    expect(await handler.get("entry:/blog/hello")).toBeNull();
  });

  it("handles deeply nested children under a layout prefix", async () => {
    await seedEntry("/app", "app-root");
    await seedEntry("/app/blog", "blog");
    await seedEntry("/app/blog/2024", "blog-2024");
    await seedEntry("/app/blog/2024/01/post", "blog-post");

    await Promise.resolve(revalidatePath("/app", "layout"));

    // All entries under /app should be invalidated
    expect(await handler.get("entry:/app")).toBeNull();
    expect(await handler.get("entry:/app/blog")).toBeNull();
    expect(await handler.get("entry:/app/blog/2024")).toBeNull();
    expect(await handler.get("entry:/app/blog/2024/01/post")).toBeNull();
  });

  it("does not invalidate paths that merely share a string prefix", async () => {
    // /dashboard-admin starts with "/dashboard" as a string, but it's NOT
    // a child route of /dashboard — it's a sibling. The prefix match must
    // be path-segment-aware (match "/dashboard/" or exact "/dashboard").
    await seedEntry("/dashboard", "dashboard");
    await seedEntry("/dashboard-admin", "dashboard-admin");
    await seedEntry("/dashboard/settings", "settings");

    await Promise.resolve(revalidatePath("/dashboard", "layout"));

    expect(await handler.get("entry:/dashboard")).toBeNull();
    expect(await handler.get("entry:/dashboard/settings")).toBeNull();
    // /dashboard-admin should NOT be invalidated — different route
    expect(await handler.get("entry:/dashboard-admin")).not.toBeNull();
  });

  it("handles root path '/' with layout type — invalidates everything", async () => {
    await seedEntry("/", "home");
    await seedEntry("/about", "about");
    await seedEntry("/dashboard", "dashboard");
    await seedEntry("/dashboard/settings", "settings");

    await Promise.resolve(revalidatePath("/", "layout"));

    // Root layout covers all routes
    expect(await handler.get("entry:/")).toBeNull();
    expect(await handler.get("entry:/about")).toBeNull();
    expect(await handler.get("entry:/dashboard")).toBeNull();
    expect(await handler.get("entry:/dashboard/settings")).toBeNull();
  });

  it("handles root path '/' with page type — invalidates only the root page", async () => {
    await seedEntry("/", "home");
    await seedEntry("/about", "about");

    await Promise.resolve(revalidatePath("/", "page"));

    // Root page should be invalidated
    expect(await handler.get("entry:/")).toBeNull();
    // Other pages should remain — "page" type targets only the exact route
    expect(await handler.get("entry:/about")).not.toBeNull();
  });

  it("trailing slash on layout path is normalized — same as without trailing slash", async () => {
    await seedEntry("/dashboard", "dashboard-root");
    await seedEntry("/dashboard/settings", "settings");
    await seedEntry("/about", "about-page");

    // revalidatePath("/dashboard/", "layout") must behave like ("/dashboard", "layout")
    await Promise.resolve(revalidatePath("/dashboard/", "layout"));

    expect(await handler.get("entry:/dashboard")).toBeNull();
    expect(await handler.get("entry:/dashboard/settings")).toBeNull();
    // /about should NOT be invalidated
    expect(await handler.get("entry:/about")).not.toBeNull();
  });

  it("type 'page' invalidates via /page tag, not the bare path tag", async () => {
    // Seed two synthetic entries to prove the tag paths are distinct:
    // Entry A: only the /page leaf tag — only revalidatePath(path, "page") should hit it
    // Entry B: only the bare _N_T_ path tag — only revalidatePath(path) should hit it
    const pageOnlyValue: CachedFetchValue = {
      kind: "FETCH",
      data: { headers: {}, body: "page-only", url: "/about" },
      tags: ["_N_T_/about/page"],
      revalidate: false,
    };
    const barePathValue: CachedFetchValue = {
      kind: "FETCH",
      data: { headers: {}, body: "bare-path", url: "/about" },
      tags: ["/about", "_N_T_/about"],
      revalidate: false,
    };
    await handler.set("entry:page-only", pageOnlyValue, { tags: ["_N_T_/about/page"] });
    await handler.set("entry:bare-path", barePathValue, { tags: ["/about", "_N_T_/about"] });

    await Promise.resolve(revalidatePath("/about", "page"));

    // "page" type targets the /page leaf tag only
    expect(await handler.get("entry:page-only")).toBeNull();
    // The bare path entry should NOT be touched
    expect(await handler.get("entry:bare-path")).not.toBeNull();
  });

  it("trailing slash on page path is normalized — same as without trailing slash", async () => {
    await seedEntry("/about", "about-page");
    await seedEntry("/about/team", "about-team");

    // revalidatePath("/about/", "page") must be equivalent to ("/about", "page")
    await Promise.resolve(revalidatePath("/about/", "page"));

    expect(await handler.get("entry:/about")).toBeNull();
    // /about/team should remain — only the exact path was invalidated
    expect(await handler.get("entry:/about/team")).not.toBeNull();
  });
});

// Next.js decodes each segment before looking up the prerender/response cache.
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/route-modules/route-module.ts
describe("Pages cache pathname identity", () => {
  it("does not reinterpret persisted legacy keys when the build ID stays the same", async () => {
    const cache = new MemoryCacheHandler();
    const oldKey = isrCacheKey("pages", "/posts/%66irst", "stable");
    const newKey = pagesIsrCacheKey("/posts/%2566irst", "stable");
    await cache.set(
      oldKey,
      buildPagesCacheValue("<p>first</p>", { pageProps: { slug: "first" } }),
      {},
    );
    expect(await cache.get(oldKey)).not.toBeNull();
    expect(await cache.get(newKey)).toBeNull();
  });

  it.each([null, "locale:en", "locale:fr", JSON.stringify(["fr.example", "fr"])])(
    "shares equivalent encodings and trailing slashes within variant %s",
    (variant) => {
      for (const [left, right] of [
        ["/posts/first", "/posts/%66irst/"],
        ["/posts/caf%C3%A9", "/posts/caf%c3%a9/"],
        ["/posts/a%2Fb", "/posts/a%2fb/"],
      ]) {
        expect(pagesIsrCacheKey(left, "build-a", variant)).toBe(
          pagesIsrCacheKey(right, "build-a", variant),
        );
      }
    },
  );

  it("keeps escaped delimiters, literal escapes, locale and domain variants distinct", () => {
    const paths = [
      "/a/b",
      "/a%2Fb",
      "/a%252Fb",
      "/a%252fb",
      "/a%3Fb",
      "/a%253Fb",
      "/a%23b",
      "/a%2523b",
      "/a%5Cb",
      "/a%255Cb",
      "/first",
      "/%2566irst",
    ];
    const variants = [null, "locale:en", "locale:fr", JSON.stringify(["en.example", "en"])];
    const keys = paths.flatMap((pathname) =>
      variants.map((variant) => pagesIsrCacheKey(pathname, "build-a", variant)),
    );
    expect(new Set(keys).size).toBe(keys.length);
  });
});

// A shell is read from the data cache first, then from the adapter that
// packages the build's shells, so one of its segments stored apart is asked of
// them in the same order.
describe("isrGetFallbackShellSegment", () => {
  afterEach(() => setCdnCacheAdapter(new DefaultCdnCacheAdapter()));

  function packagedAdapter(bytes: ArrayBuffer | null) {
    const getSegment = vi.fn(async () => bytes);
    setCdnCacheAdapter({
      async get() {
        return null;
      },
      getSegment,
    } as unknown as CdnCacheAdapter);
    return getSegment;
  }

  it("reads the data cache's segment without asking the packaged adapter", async () => {
    const handler = Object.assign(new MemoryCacheHandler(), {
      getSegment: vi.fn(async () => new TextEncoder().encode("data").buffer),
    });
    setCacheHandler(handler);
    const packaged = packagedAdapter(new TextEncoder().encode("packaged").buffer);

    const bytes = await isrGetFallbackShellSegment("shell-key", "/_index");

    expect(new TextDecoder().decode(bytes!)).toBe("data");
    expect(handler.getSegment).toHaveBeenCalledWith("shell-key", "/_index");
    expect(packaged).not.toHaveBeenCalled();
  });

  it("asks the packaged adapter when the data cache has no such segment", async () => {
    const handler = Object.assign(new MemoryCacheHandler(), {
      getSegment: vi.fn(async () => null),
    });
    setCacheHandler(handler);
    const packaged = packagedAdapter(new TextEncoder().encode("packaged").buffer);

    const bytes = await isrGetFallbackShellSegment("shell-key", "/_index");

    expect(new TextDecoder().decode(bytes!)).toBe("packaged");
    expect(packaged).toHaveBeenCalledWith("shell-key", "/_index");
  });
});

// `/_tree` sends the skeleton stored with the page's entry: from its segment
// map, or read on its own from a store that keeps segments apart.
describe("isrReadRouteTreeSkeleton", () => {
  afterEach(() => setCdnCacheAdapter(new DefaultCdnCacheAdapter()));

  function entryHandler(value: Record<string, unknown>) {
    return Object.assign(new MemoryCacheHandler(), {
      get: vi.fn(async () => ({
        lastModified: Date.now(),
        value: { kind: "APP_PAGE", html: "", rscData: new ArrayBuffer(0), ...value },
      })),
      getSegment: vi.fn(async (_key: string, segmentKey: string) =>
        segmentKey === "/_tree" ? new TextEncoder().encode("apart").buffer : null,
      ),
    });
  }

  it("reads the skeleton from the entry's segment map", async () => {
    const handler = entryHandler({
      segmentData: { "/_tree": new TextEncoder().encode("map").buffer },
    });
    setCacheHandler(handler);

    const skeleton = await isrReadRouteTreeSkeleton("page-key", false);

    expect(new TextDecoder().decode(skeleton!)).toBe("map");
    expect(handler.getSegment).not.toHaveBeenCalled();
  });

  it("reads the skeleton of an entry stored apart on its own", async () => {
    const handler = entryHandler({ segmentDataStoredApart: true });
    setCacheHandler(handler);

    const skeleton = await isrReadRouteTreeSkeleton("page-key", false);

    expect(new TextDecoder().decode(skeleton!)).toBe("apart");
    expect(handler.getSegment).toHaveBeenCalledWith("page-key", "/_tree");
  });

  it("has no skeleton for an entry without segments", async () => {
    setCacheHandler(entryHandler({}));
    await expect(isrReadRouteTreeSkeleton("page-key", false)).resolves.toBeNull();
  });
});

describe("isrGetFallbackShell", () => {
  afterEach(() => setCdnCacheAdapter(new DefaultCdnCacheAdapter()));

  it.each([
    { age: 30, state: { isStale: true } },
    { age: 90, state: { isStale: true } },
    { age: 150, state: { isStale: true, isExpired: true } },
  ])("serves a packaged shell stale until it expires ($age s old)", async ({ age, state }) => {
    setCacheHandler(new MemoryCacheHandler());
    setCdnCacheAdapter({
      async get() {
        return {
          lastModified: Date.now() - age * 1000,
          cacheControl: { revalidate: 60, expire: 120 },
          value: buildAppPageCacheValue("<html>shell</html>"),
        };
      },
    } as unknown as CdnCacheAdapter);

    const entry = await isrGetFallbackShell(appIsrFallbackShellKey("/posts/[slug]", "html"));

    expect(entry).toMatchObject(state);
    expect(entry?.isExpired).toBe(state.isExpired);
  });

  it("reads a missing shell once through the default adapter a data adapter registers", async () => {
    const handler = new MemoryCacheHandler();
    const get = vi.spyOn(handler, "get");
    setCacheHandler(handler);
    // As `cache: { data: kvDataAdapter() }` registers it, for its build identity.
    setCdnCacheAdapter(new DefaultCdnCacheAdapter("build-42"));

    // Its page read reads the data cache, where shells are stored.
    expect(isrGetReadsFallbackShells()).toBe(true);
    await expect(isrGetFallbackShell(appIsrHtmlKey("/posts/hello"))).resolves.toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("knows the default adapter another copy of its module registered", async () => {
    vi.resetModules();
    const copy = await import("../packages/vinext/src/shims/cdn-cache.js");
    expect(copy.DefaultCdnCacheAdapter).not.toBe(DefaultCdnCacheAdapter);
    // As a duplicated stage module registers it first.
    setCdnCacheAdapter(new copy.DefaultCdnCacheAdapter("build-42"));

    expect(isrGetReadsFallbackShells()).toBe(true);
  });

  it("reads a subclass of the default adapter for a shell the data cache doesn't have", async () => {
    setCacheHandler(new MemoryCacheHandler());
    const edgeGet = vi.fn(async () => null);
    // A subclass that stores pages at an edge.
    class EdgeCdnCacheAdapter extends DefaultCdnCacheAdapter {
      override get = edgeGet;
    }
    setCdnCacheAdapter(new EdgeCdnCacheAdapter());

    expect(isrGetReadsFallbackShells()).toBe(false);
    await expect(isrGetFallbackShell(appIsrHtmlKey("/posts/hello"))).resolves.toBeNull();
    expect(edgeGet).toHaveBeenCalledTimes(1);
  });

  it("reads an edge adapter for a shell the data cache doesn't have", async () => {
    setCacheHandler(new MemoryCacheHandler());
    const edgeGet = vi.fn(async () => null);
    setCdnCacheAdapter({ get: edgeGet } as unknown as CdnCacheAdapter);

    expect(isrGetReadsFallbackShells()).toBe(false);
    await expect(isrGetFallbackShell(appIsrHtmlKey("/posts/hello"))).resolves.toBeNull();
    expect(edgeGet).toHaveBeenCalledTimes(1);
  });

  it("names the page part a path's own shell is read and stored under", async () => {
    const handler = new MemoryCacheHandler();
    const get = vi.spyOn(handler, "get");
    setCacheHandler(handler);

    await isrGetFallbackShell(appIsrHtmlKey("/posts/hello"), "document");
    await isrGetFallbackShell(appIsrFallbackShellKey("/posts/[slug]", "html"));

    expect(get.mock.calls[0]?.[1]).toEqual({ appPageShellPart: "document" });
    expect(get.mock.calls[1]?.[1]).toBeUndefined();
  });

  it("knows which page reads find a path's own shell", () => {
    // The default adapter's page read reads the data cache.
    expect(isrPageReadsFindOwnShells()).toBe(true);
    setCdnCacheAdapter(new DefaultCdnCacheAdapter("build-42"));
    expect(isrPageReadsFindOwnShells()).toBe(true);

    // An edge's page read finds the shell only when it hands it to the render.
    setCdnCacheAdapter({ get: vi.fn(async () => null) } as unknown as CdnCacheAdapter);
    expect(isrPageReadsFindOwnShells()).toBe(false);
    setCdnCacheAdapter({
      get: vi.fn(async () => null),
      pageReadsOwnShells: true,
    } as unknown as CdnCacheAdapter);
    expect(isrPageReadsFindOwnShells()).toBe(true);
  });
});

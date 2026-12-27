import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import {
  BUILT_IN_CACHE_LIFE_PROFILES,
  parseCacheLifeProfiles,
  resolveCacheLifeProfiles,
  serializeCacheLifeProfiles,
} from "../packages/vinext/src/utils/cache-life-profiles.js";

const DEFAULTS = { expireTime: 31_536_000, staticStaleTime: 300 };

describe("resolveCacheLifeProfiles", () => {
  it("keeps the built-in profiles, filling default's stale from staleTimes.static", () => {
    expect(resolveCacheLifeProfiles(undefined, DEFAULTS, vi.fn())).toEqual({
      ...BUILT_IN_CACHE_LIFE_PROFILES,
      default: { stale: 300, revalidate: 900, expire: 4294967294 },
    });
    // Like Next.js, expireTime does not touch the built-in default's expire.
    expect(
      resolveCacheLifeProfiles(undefined, { expireTime: 1234, staticStaleTime: 45 }, vi.fn())
        .default,
    ).toEqual({ stale: 45, revalidate: 900, expire: 4294967294 });
  });

  it("adds custom profiles next to the built-ins, keeping their gaps", () => {
    const profiles = resolveCacheLifeProfiles(
      { blog: { stale: 120, revalidate: 600 } },
      DEFAULTS,
      vi.fn(),
    );
    expect(profiles.blog).toEqual({ stale: 120, revalidate: 600 });
    expect(profiles.hours).toEqual(BUILT_IN_CACHE_LIFE_PROFILES.hours);
  });

  it("replaces an overridden built-in whole, not field by field", () => {
    const profiles = resolveCacheLifeProfiles({ hours: { revalidate: 10 } }, DEFAULTS, vi.fn());
    expect(profiles.hours).toEqual({ revalidate: 10 });
  });

  it("fills a configured default's missing fields from staleTimes.static and expireTime", () => {
    const defaults = { expireTime: 1234, staticStaleTime: 45 };
    expect(resolveCacheLifeProfiles({ default: {} }, defaults, vi.fn()).default).toEqual({
      stale: 45,
      revalidate: 900,
      expire: 1234,
    });
    expect(
      resolveCacheLifeProfiles({ default: { stale: 5, revalidate: 30 } }, defaults, vi.fn())
        .default,
    ).toEqual({ stale: 5, revalidate: 30, expire: 1234 });
  });

  it("warns about and drops values that are not numbers, including NaN", () => {
    const warn = vi.fn();
    const profiles = resolveCacheLifeProfiles(
      { blog: { revalidate: "60", expire: 600, stale: Number.NaN }, broken: 5 },
      DEFAULTS,
      warn,
    );
    expect(profiles.blog).toEqual({ expire: 600 });
    expect(profiles).not.toHaveProperty("broken");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("`cacheLife.blog.revalidate`"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("`cacheLife.blog.stale`"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("`cacheLife.broken`"));
  });

  it("round-trips Infinity through the define", () => {
    const profiles = resolveCacheLifeProfiles(
      { forever: { stale: Infinity, revalidate: Infinity, expire: Infinity } },
      DEFAULTS,
      vi.fn(),
    );
    expect(parseCacheLifeProfiles(serializeCacheLifeProfiles(profiles))).toEqual(profiles);
  });
});

describe("resolveNextConfig cacheLife", () => {
  it("reads top-level cacheLife", async () => {
    const resolved = await resolveNextConfig({ cacheLife: { blog: { revalidate: 60 } } });
    expect(resolved.cacheLife.blog).toEqual({ revalidate: 60 });
    expect(resolved.cacheLife.default).toEqual({ stale: 300, revalidate: 900, expire: 4294967294 });
  });

  it("lets a legacy experimental.cacheLife replace the top-level key", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolved = await resolveNextConfig({
      cacheLife: { top: { revalidate: 1 } },
      experimental: { cacheLife: { legacy: { revalidate: 2 } } },
    });
    expect(resolved.cacheLife.legacy).toEqual({ revalidate: 2 });
    expect(resolved.cacheLife).not.toHaveProperty("top");
    warn.mockRestore();
  });

  it("fills a configured default from expireTime and staleTimes.static", async () => {
    const resolved = await resolveNextConfig({
      expireTime: 7200,
      experimental: { staleTimes: { static: 45 } },
      cacheLife: { default: { revalidate: 60 } },
    });
    expect(resolved.cacheLife.default).toEqual({ stale: 45, revalidate: 60, expire: 7200 });
  });
});

// These tests read plain "use cache" entries from the memory handler they set,
// so it is plain "use cache"'s store too: a handler set from outside vinext is
// otherwise a data cache adapter, which plain "use cache" doesn't use.
function useAsPlainUseCacheStore(handler: object): void {
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("vinext.useCacheDefaultHandler")] =
    handler;
}

describe("cacheLife() with configured profiles", () => {
  // Each test reads plain "use cache" entries from the memory handler it sets,
  // as a process that hasn't run plain "use cache" yet does.
  beforeEach(() => {
    delete (globalThis as Record<PropertyKey, unknown>)[
      Symbol.for("vinext.useCacheDefaultHandler")
    ];
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function importShimsWithProfiles(
    userProfiles: Record<string, unknown>,
    defaults = DEFAULTS,
  ) {
    vi.stubEnv(
      "__VINEXT_CACHE_LIFE_PROFILES",
      serializeCacheLifeProfiles(resolveCacheLifeProfiles(userProfiles, defaults, vi.fn())),
    );
    vi.resetModules();
    const cache = await import("../packages/vinext/src/shims/cache.js");
    const runtime = await import("../packages/vinext/src/shims/cache-runtime.js");
    return { ...cache, ...runtime };
  }

  it("stores a custom profile's revalidate and expire on the use cache entry", async () => {
    const { MemoryCacheHandler, cacheLife, registerCachedFunction, setCacheHandler } =
      await importShimsWithProfiles({ blog: { stale: 45, revalidate: 120, expire: 3600 } });
    const handler = new MemoryCacheHandler();
    setCacheHandler(handler);
    useAsPlainUseCacheStore(handler);
    const set = vi.spyOn(handler, "set");

    await registerCachedFunction(async () => {
      cacheLife("blog");
      return "post";
    }, "test:custom-profile")();

    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0][1]).toMatchObject({ revalidate: 120 });
    expect(set.mock.calls[0][2]).toMatchObject({
      cacheControl: { stale: 45, revalidate: 120, expire: 3600 },
    });
  });

  it("fills a partial custom profile's stored lifetime from the default profile", async () => {
    const { MemoryCacheHandler, cacheLife, registerCachedFunction, setCacheHandler } =
      await importShimsWithProfiles({
        default: { stale: 20, revalidate: 300, expire: 7200 },
        blog: { revalidate: 60 },
      });
    const handler = new MemoryCacheHandler();
    setCacheHandler(handler);
    useAsPlainUseCacheStore(handler);
    const set = vi.spyOn(handler, "set");

    await registerCachedFunction(async () => {
      cacheLife("blog");
      return "post";
    }, "test:partial-custom-profile")();

    expect(set.mock.calls[0][2]).toMatchObject({
      cacheControl: { stale: 20, revalidate: 60, expire: 7200 },
    });
  });

  it("gives a partial custom profile the default's stale from staleTimes.static", async () => {
    const { MemoryCacheHandler, cacheLife, registerCachedFunction, setCacheHandler } =
      await importShimsWithProfiles(
        { blog: { revalidate: 10 } },
        { expireTime: 31_536_000, staticStaleTime: 45 },
      );
    const handler = new MemoryCacheHandler();
    setCacheHandler(handler);
    useAsPlainUseCacheStore(handler);
    const set = vi.spyOn(handler, "set");

    await registerCachedFunction(async () => {
      cacheLife("blog");
      return "post";
    }, "test:stale-from-static-stale-time")();

    expect(set.mock.calls[0][2]).toMatchObject({
      cacheControl: { stale: 45, revalidate: 10, expire: 4294967294 },
    });
  });

  it("uses an overridden built-in instead of the built-in values", async () => {
    const { cacheLife, _consumeRequestScopedCacheLife, _runWithCacheState } =
      await importShimsWithProfiles({ hours: { stale: 1, revalidate: 2, expire: 3 } });

    await _runWithCacheState(async () => {
      cacheLife("hours");
      expect(_consumeRequestScopedCacheLife()).toEqual({ stale: 1, revalidate: 2, expire: 3 });
    });
  });

  // Ported from Next.js: packages/next/src/server/use-cache/cache-life.ts
  it("throws for a profile that is not configured", async () => {
    const { cacheLife } = await importShimsWithProfiles({ blog: { revalidate: 60 } });

    expect(() => cacheLife("nonexistent-profile")).toThrow(
      'Unknown `cacheLife()` profile "nonexistent-profile" is not configured in next.config.js\n' +
        "module.exports = {\n" +
        "  cacheLife: {\n" +
        '    "nonexistent-profile": ...\n' +
        "  }\n" +
        "}",
    );
    expect(() => cacheLife(" blog ")).toThrow(
      'Unknown `cacheLife()` profile " blog " is not configured in next.config.js\n' +
        'Did you mean "blog" without the spaces?',
    );
    // Object prototype keys are not profiles.
    expect(() => cacheLife("toString")).toThrow("Unknown `cacheLife()` profile");
  });
});

// Ported from Next.js:
// test/e2e/app-dir/use-cache-default-profile-expire-zero/use-cache-default-profile-expire-zero.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-default-profile-expire-zero/use-cache-default-profile-expire-zero.test.ts
//
// Next.js only reports `nested-use-cache-no-explicit-cachelife` when the app's
// `default` cacheLife profile is itself prerenderable
// (use-cache-wrapper.ts: `shouldReportNestedCacheError`). With a dynamic
// default, such as `cacheLife: { default: { expire: 0 } }` or
// `{ default: { revalidate: 0 } }`, the nested short-lived cache must just
// become a dynamic hole.
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  resolveCacheLifeProfiles,
  serializeCacheLifeProfiles,
} from "../packages/vinext/src/utils/cache-life-profiles.js";

async function loadRuntimeWithDefaultProfile(defaultProfile: Record<string, number> | undefined) {
  vi.resetModules();
  const profiles = resolveCacheLifeProfiles(
    defaultProfile ? { default: defaultProfile } : undefined,
    { expireTime: 31536000, staticStaleTime: 300 },
    () => {},
  );
  vi.stubEnv("__VINEXT_CACHE_LIFE_PROFILES", serializeCacheLifeProfiles(profiles));
  const runtime = await import("../packages/vinext/src/shims/cache-runtime.js");
  const cache = await import("../packages/vinext/src/shims/cache.js");
  cache.setCacheHandler(new cache.MemoryCacheHandler());
  return { ...runtime, ...cache };
}

async function renderNested(
  key: string,
  defaultProfile: Record<string, number> | undefined,
  innerLife: Record<string, number>,
) {
  const { registerCachedFunction, cacheLife } = await loadRuntimeWithDefaultProfile(defaultProfile);
  const inner = registerCachedFunction(async () => {
    cacheLife(innerLife);
    return new Date().toISOString();
  }, `${key}:inner`);
  const outer = registerCachedFunction(async () => `outer-${await inner()}`, `${key}:outer`);
  return outer();
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

// Each dynamic `default` form (an `expire` under 5 minutes, `revalidate: 0`),
// with the inner life that raises its nested error under a prerenderable
// default. `revalidate` and `expire` defaults keep the other field prerenderable.
const cases: {
  name: string;
  defaultProfile: Record<string, number>;
  innerLife: Record<string, number>;
  error: RegExp;
}[] = [
  {
    name: "a short expire",
    defaultProfile: { expire: 0 },
    innerLife: { expire: 60 },
    error: /short `expire`.*nested-use-cache-no-explicit-cachelife/s,
  },
  {
    name: "zero revalidate",
    defaultProfile: { revalidate: 0 },
    innerLife: { revalidate: 0 },
    error: /zero `revalidate`.*nested-use-cache-no-explicit-cachelife/s,
  },
];

describe.each([
  ["prerender", { VINEXT_PRERENDER: "1" }],
  ["dev", { NODE_ENV: "development" }],
])("use-cache-default-profile-expire-zero (%s)", (_mode, env) => {
  describe.each(cases)("$name", ({ name, defaultProfile, innerLife, error }) => {
    it("does not error when the cache is nested under a dynamic default profile", async () => {
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      await expect(
        renderNested(`test:dynamic-default:${name}`, defaultProfile, innerLife),
      ).resolves.toMatch(/^outer-\d{4}-/);
    });

    it("still errors with the built-in default profile", async () => {
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      await expect(
        renderNested(`test:builtin-default:${name}`, undefined, innerLife),
      ).rejects.toThrow(error);
    });
  });
});

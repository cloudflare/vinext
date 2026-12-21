// Ported from Next.js:
// test/e2e/app-dir/use-cache-default-profile-expire-zero/use-cache-default-profile-expire-zero.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-default-profile-expire-zero/use-cache-default-profile-expire-zero.test.ts
//
// Next.js only reports `nested-use-cache-no-explicit-cachelife` when the app's
// `default` cacheLife profile is itself prerenderable
// (use-cache-wrapper.ts: `shouldReportNestedCacheError`). With
// `cacheLife: { default: { expire: 0 } }` the nested short-lived cache must
// just become a dynamic hole.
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

async function renderNested(key: string) {
  const { registerCachedFunction, cacheLife } = await loadRuntimeWithDefaultProfile(currentDefault);
  const inner = registerCachedFunction(async () => {
    cacheLife({ expire: 60 });
    return new Date().toISOString();
  }, `${key}:inner`);
  const outer = registerCachedFunction(async () => `outer-${await inner()}`, `${key}:outer`);
  return outer();
}

let currentDefault: Record<string, number> | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe.each([
  ["prerender", { VINEXT_PRERENDER: "1" }],
  ["dev", { NODE_ENV: "development" }],
])("use-cache-default-profile-expire-zero (%s)", (_mode, env) => {
  it("does not error when a short-lived cache is nested under a dynamic default profile", async () => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    currentDefault = { expire: 0 };
    await expect(renderNested("test:default-expire-zero")).resolves.toMatch(/^outer-\d{4}-/);
  });

  it("still errors with the built-in default profile", async () => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    currentDefault = undefined;
    await expect(renderNested("test:default-builtin")).rejects.toThrow(
      /nested-use-cache-no-explicit-cachelife/,
    );
  });
});

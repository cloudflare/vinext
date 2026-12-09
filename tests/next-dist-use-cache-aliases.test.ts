/**
 * `cacheLife` and `cacheTag` imported by their module paths reach vinext's
 * cache shim, as `next/cache` does. Next.js 16.4.6's `next/cache` re-exports
 * them from `next/dist/server/use-cache/cache-life` and `cache-tag`, and apps
 * import those paths directly
 * (test/e2e/app-dir/segment-cache/prefetch-static-shell/app/uses-runtime-after-navigation).
 * The real modules read `process.env.__NEXT_USE_CACHE` and Next's own work-unit
 * store, so in a vinext build `cacheLife()` threw "only available with the
 * `cacheComponents` config" and failed the prerender.
 */
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import type { Plugin } from "vite-plus";
import vinext from "../packages/vinext/src/index.js";
import { PAGES_FIXTURE_DIR, aliasEntriesToRecord } from "./helpers.js";

async function getAliases(): Promise<Record<string, string>> {
  const plugins = vinext() as Plugin[];
  const configPlugin = plugins.find((plugin) => plugin.name === "vinext:config");
  if (!configPlugin?.config) throw new Error("vinext:config plugin not found");
  const configHook = (
    typeof configPlugin.config === "function" ? configPlugin.config : configPlugin.config.handler
  ) as (config: { root: string }, env: { mode: string; command: string }) => Promise<any>;
  const result = await configHook(
    { root: PAGES_FIXTURE_DIR },
    { mode: "development", command: "serve" },
  );
  return aliasEntriesToRecord(result?.resolve?.alias);
}

describe("next/dist/server/use-cache aliases", () => {
  for (const entry of ["cache-life", "cache-tag"]) {
    it(`next/dist/server/use-cache/${entry} reaches vinext's cache shim`, async () => {
      const aliases = await getAliases();
      const nextCache = aliases["next/cache"];
      expect(nextCache).toBeDefined();
      for (const specifier of [
        `next/dist/server/use-cache/${entry}`,
        `next/dist/server/use-cache/${entry}.js`,
      ]) {
        const target = aliases[specifier];
        expect(target, specifier).toBeDefined();
        expect(path.basename(target!)).toBe("cache");
        expect(path.basename(path.dirname(target!))).toBe("shims");
      }
    });
  }
});

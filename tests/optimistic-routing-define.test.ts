/**
 * `experimental.optimisticRouting` reaches the client as
 * `process.env.__NEXT_OPTIMISTIC_ROUTING`, as Next.js 16.4.6's define-env.ts
 * emits it. On by default (server/config-shared.ts:2411); a fixture that sets
 * it to `false` (test/e2e/app-dir/segment-cache/search-params) gets no
 * `matchKnownRoute` prediction: a prefetch of `?searchParam=a` never plans
 * from `?searchParam=b`'s entry (segment-cache/cache.ts:605).
 */
import { describe, expect, it } from "vite-plus/test";
import type { Plugin } from "vite-plus";
import vinext from "../packages/vinext/src/index.js";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import { PAGES_FIXTURE_DIR } from "./helpers.js";

async function defineFor(nextConfig: Record<string, unknown>): Promise<unknown> {
  const plugins = vinext({ nextConfig }) as Plugin[];
  const configPlugin = plugins.find((plugin) => plugin.name === "vinext:config");
  if (!configPlugin?.config) throw new Error("vinext:config plugin not found");
  const configHook = (
    typeof configPlugin.config === "function" ? configPlugin.config : configPlugin.config.handler
  ) as (config: { root: string }, env: { mode: string; command: string }) => Promise<any>;
  const result = await configHook(
    { root: PAGES_FIXTURE_DIR },
    { mode: "development", command: "serve" },
  );
  return result?.define?.["process.env.__NEXT_OPTIMISTIC_ROUTING"];
}

describe("experimental.optimisticRouting", () => {
  it("resolves on by default and off only when set to false", async () => {
    expect((await resolveNextConfig({})).optimisticRouting).toBe(true);
    expect(
      (await resolveNextConfig({ experimental: { optimisticRouting: true } } as never))
        .optimisticRouting,
    ).toBe(true);
    expect(
      (await resolveNextConfig({ experimental: { optimisticRouting: false } } as never))
        .optimisticRouting,
    ).toBe(false);
  });

  it("is defined for the client as a raw boolean", async () => {
    expect(await defineFor({})).toBe("true");
    expect(await defineFor({ experimental: { optimisticRouting: false } })).toBe("false");
  });
});

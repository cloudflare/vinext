/**
 * `next build` logs "Compiled successfully in <duration>" once its bundles are
 * written, before static generation (packages/next/src/build/index.ts, after
 * turbopackBuild/webpackBuild). Next.js deploy tests read that line as the sign
 * the build compiled.
 *
 * Ported from Next.js: test/e2e/nullish-config/nullish-config.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/nullish-config/nullish-config.test.ts
 */
import type { ViteBuilder } from "vite";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  createBuildLifecyclePlugins,
  formatCompileDuration,
  type BuildLifecycleContext,
} from "../packages/vinext/src/build/lifecycle.js";

type BuildAppHook = { handler: (builder: ViteBuilder) => Promise<void> };

describe("build compiled log", () => {
  it("logs Compiled successfully after the bundles and before post-build work", async () => {
    const plugins = createBuildLifecyclePlugins({
      // A deferred post build stops right after compilation, so no prerender
      // or report runs in this test.
      createContext: () =>
        ({ hasAppDir: true, hasPagesDir: false, nextConfig: {} }) as BuildLifecycleContext,
      isEnabled: () => true,
      shouldDeferPostBuild: () => true,
      shouldPrepare: () => false,
      shouldBuildPlainPages: () => false,
    });
    const prepare = plugins.find((plugin) => plugin.name === "vinext:build-lifecycle-prepare")
      ?.buildApp as BuildAppHook;
    const finalize = plugins.find((plugin) => plugin.name === "vinext:build-lifecycle-finalize")
      ?.buildApp as BuildAppHook;
    const builder = { environments: {}, config: {} } as unknown as ViteBuilder;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      await prepare.handler(builder);
      expect(log).not.toHaveBeenCalled();
      await finalize.handler(builder);
      const lines = log.mock.calls.map((args) => String(args[0]));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^ {2}✓ Compiled successfully in \d+ms$/);
    } finally {
      log.mockRestore();
    }
  });

  it("does not log when the vinext build lifecycle is disabled", async () => {
    const plugins = createBuildLifecyclePlugins({
      createContext: () => ({}) as BuildLifecycleContext,
      isEnabled: () => false,
      shouldPrepare: () => false,
      shouldBuildPlainPages: () => false,
    });
    const builder = { environments: {}, config: {} } as unknown as ViteBuilder;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      for (const plugin of plugins) {
        await (plugin.buildApp as BuildAppHook | undefined)?.handler(builder);
      }
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("formats durations like Next.js durationToString", () => {
    expect(formatCompileDuration(0.4567)).toBe("457ms");
    expect(formatCompileDuration(2)).toBe("2000ms");
    expect(formatCompileDuration(3.21)).toBe("3.2s");
    expect(formatCompileDuration(45.4)).toBe("45s");
    expect(formatCompileDuration(150)).toBe("2.5min");
  });
});

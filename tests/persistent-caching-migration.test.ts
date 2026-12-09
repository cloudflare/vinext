/**
 * Ported from Next.js: test/e2e/persistent-caching-migration/persistent-caching-migration.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/persistent-caching-migration/persistent-caching-migration.test.ts
 *
 * Next.js validates next.config against its schema before every build and dev
 * start, with either bundler. The removed `experimental.turbopackPersistentCaching*`
 * options are unrecognized keys that it turns into fatal errors
 * (normalizeNextConfigZodErrors in packages/next/src/server/config.ts).
 */
import path from "node:path";
import { resolveConfig } from "vite";
import { describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import { buildPagesFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/config-persistent-caching-migration",
);

describe("persistent-caching-migration", () => {
  it("fails the build on the old option", async () => {
    let error: unknown;
    try {
      await buildPagesFixture(FIXTURE_DIR);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      [
        "Fatal next config errors found in next.config.js that must be fixed:",
        `    Unrecognized key(s) in object: 'turbopackPersistentCaching' at "experimental"`,
        "    Use 'experimental.turbopackFileSystemCacheForDev' instead.",
        "    Learn more: https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopackFileSystemCache",
        "These configuration options are required or have been migrated. Please update your configuration.",
        "See more info here: https://nextjs.org/docs/messages/invalid-next-config",
      ].join("\n"),
    );
  }, 60_000);

  it("fails the dev server on the old option", async () => {
    await expect(
      resolveConfig(
        { root: FIXTURE_DIR, configFile: false, plugins: [vinext()], logLevel: "silent" },
        "serve",
        "development",
        "development",
      ),
    ).rejects.toThrow("Use 'experimental.turbopackFileSystemCacheForDev' instead.");
  }, 60_000);

  it("names vinext({ nextConfig }) when the inline config overrides next.config.js", async () => {
    let error: unknown;
    try {
      await resolveConfig(
        {
          root: FIXTURE_DIR,
          configFile: false,
          plugins: [
            vinext({
              nextConfig: { experimental: { turbopackPersistentCachingForBuild: true } } as never,
            }),
          ],
          logLevel: "silent",
        },
        "serve",
        "development",
        "development",
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(
      "Fatal next config errors found in vinext({ nextConfig }) that must be fixed:",
    );
    expect(message).toContain(
      `Unrecognized key(s) in object: 'turbopackPersistentCachingForBuild' at "experimental"`,
    );
    expect(message).not.toContain("next.config.js");
  }, 60_000);

  it.each([
    ["turbopackPersistentCaching", "turbopackFileSystemCacheForDev"],
    ["turbopackPersistentCachingForDev", "turbopackFileSystemCacheForDev"],
    ["turbopackPersistentCachingForBuild", "turbopackFileSystemCacheForBuild"],
  ])("points experimental.%s at experimental.%s", async (option, replacement) => {
    await expect(
      resolveNextConfig({ experimental: { [option]: true } } as never, FIXTURE_DIR),
    ).rejects.toThrow(
      `Unrecognized key(s) in object: '${option}' at "experimental"\n    Use 'experimental.${replacement}' instead.`,
    );
  });

  it("names every old option in one message, preferring the build replacement", async () => {
    await expect(
      resolveNextConfig(
        {
          experimental: {
            turbopackPersistentCachingForDev: true,
            turbopackPersistentCachingForBuild: true,
          },
        } as never,
        FIXTURE_DIR,
      ),
    ).rejects.toThrow(
      `Unrecognized key(s) in object: 'turbopackPersistentCachingForDev', 'turbopackPersistentCachingForBuild' at "experimental"\n    Use 'experimental.turbopackFileSystemCacheForBuild' instead.`,
    );
  });

  it("accepts the new options", async () => {
    await expect(
      resolveNextConfig(
        {
          experimental: {
            turbopackFileSystemCacheForDev: true,
            turbopackFileSystemCacheForBuild: true,
          },
        } as never,
        FIXTURE_DIR,
      ),
    ).resolves.toBeTruthy();
  });
});

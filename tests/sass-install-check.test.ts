/**
 * Ported from Next.js: test/e2e/app-dir/scss/webpack-error/webpack-error.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/webpack-error/webpack-error.test.ts
 *
 * When a Sass file is compiled without `sass` installed, webpack
 * (shared/lib/format-webpack-messages.ts) and Turbopack
 * (shared/lib/turbopack/utils.ts) both report Next's install message.
 *
 * The repo installs `sass`, so the missing case is covered by the deploy
 * suite; these tests pin the message, the installed path and Vite's
 * `sass-embedded` fallback.
 */
import path from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  SASS_MODULE_ID_RE,
  isSassInstalled,
  sassNotInstalledMessage,
} from "../packages/vinext/src/plugins/sass-install-check.js";
import { buildPagesFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/css-url-assets-pages");

describe("Sass install check", () => {
  it("uses Next's message, naming the file from the root", () => {
    expect(sassNotInstalledMessage("/root", "/root/styles/global.scss")).toBe(
      "./styles/global.scss\n" +
        "To use Next.js' built-in Sass support, you first need to install `sass`.\n" +
        "Run `npm i sass` or `yarn add sass` inside your workspace.\n" +
        "\nLearn more: https://nextjs.org/docs/messages/install-sass",
    );
  });

  it("matches Sass modules only", () => {
    expect(SASS_MODULE_ID_RE.test("/root/styles/global.scss")).toBe(true);
    expect(SASS_MODULE_ID_RE.test("/root/styles/a.module.sass?direct")).toBe(true);
    expect(SASS_MODULE_ID_RE.test("/root/styles/global.css")).toBe(false);
  });

  it("finds the installed sass and still builds Sass", async () => {
    await expect(isSassInstalled(FIXTURE_DIR)).resolves.toBe(true);
    await expect(buildPagesFixture(FIXTURE_DIR)).resolves.toBeTruthy();
  }, 60_000);

  // This fixture's sass-embedded throws for its missing platform package, so
  // Vite's Sass worker uses `sass` instead.
  const EMBEDDED_FIXTURE_DIR = path.resolve(
    import.meta.dirname,
    "fixtures/sass-embedded-missing-platform",
  );

  it("falls back to sass when sass-embedded can't load its platform package", async () => {
    await expect(isSassInstalled(EMBEDDED_FIXTURE_DIR)).resolves.toBe(true);
  });

  it("isn't installed when sass-embedded can't load and sass is missing", async () => {
    vi.resetModules();
    vi.doMock("node:module", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:module")>();
      // The check only uses createRequire.
      return {
        createRequire(from: string | URL) {
          const require = actual.createRequire(from);
          const resolve = (specifier: string) => {
            if (specifier === "sass") throw new Error("Cannot find module 'sass'");
            return require.resolve(specifier);
          };
          return Object.assign(resolve.bind(null), require, { resolve });
        },
      };
    });
    try {
      const check = await import("../packages/vinext/src/plugins/sass-install-check.js");
      await expect(check.isSassInstalled(EMBEDDED_FIXTURE_DIR)).resolves.toBe(false);
    } finally {
      vi.doUnmock("node:module");
      vi.resetModules();
    }
  });
});

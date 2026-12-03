/**
 * Ported from Next.js: test/e2e/app-dir/scss/webpack-error/webpack-error.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/webpack-error/webpack-error.test.ts
 *
 * When a Sass file is compiled without `sass` installed, webpack
 * (shared/lib/format-webpack-messages.ts) and Turbopack
 * (shared/lib/turbopack/utils.ts) both report Next's install message.
 *
 * The repo installs `sass`, so the missing case is covered by the deploy
 * suite; these tests pin the message and the installed path.
 */
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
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
    expect(isSassInstalled(FIXTURE_DIR)).toBe(true);
    await expect(buildPagesFixture(FIXTURE_DIR)).resolves.toBeTruthy();
  }, 60_000);
});

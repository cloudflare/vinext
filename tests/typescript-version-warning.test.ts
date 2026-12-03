/**
 * Ported from Next.js: test/e2e/typescript-version-warning/typescript-version-warning.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/typescript-version-warning/typescript-version-warning.test.ts
 *
 * `next build` and `next dev` warn, without failing, when a TypeScript project
 * has a `typescript` older than 5.1.0 installed (lib/verify-typescript-setup.ts).
 * The fixture checks in a stub `typescript` 4.0.6 package.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { resolveConfig } from "vite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  getTypeScriptVersionWarning,
  isOlderThanMinimumTypeScript,
} from "../packages/vinext/src/build/verify-typescript-version.js";
import { buildPagesFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-typescript-version-warning");
const WARNING =
  "Minimum recommended TypeScript version is v5.1.0, older versions can potentially be incompatible with Next.js. Detected: 4.0.6";

describe("TypeScript version warning", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("warns during the build and still builds", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const entry = await buildPagesFixture(FIXTURE_DIR);
    expect((await fs.stat(entry)).isFile()).toBe(true);
    expect(warn.mock.calls.map((call) => String(call[0]))).toContain(`[vinext] ${WARNING}`);
  }, 60_000);

  it("warns for the dev server but not vite preview, like next dev and next start", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolve = (isPreview: boolean) =>
      resolveConfig(
        { root: FIXTURE_DIR, configFile: false, plugins: [vinext()], logLevel: "silent" },
        "serve",
        "development",
        "development",
        isPreview,
      );
    await resolve(true);
    expect(warn.mock.calls.map((call) => String(call[0]))).not.toContain(`[vinext] ${WARNING}`);
    await resolve(false);
    expect(warn.mock.calls.map((call) => String(call[0]))).toContain(`[vinext] ${WARNING}`);
  }, 60_000);

  it("treats a .tsx page as a TypeScript project", () => {
    expect(
      getTypeScriptVersionWarning({
        root: FIXTURE_DIR,
        intentDirs: [path.join(FIXTURE_DIR, "pages")],
      }),
    ).toBe(WARNING);
  });

  it("doesn't warn without a tsconfig or TypeScript files", () => {
    expect(getTypeScriptVersionWarning({ root: FIXTURE_DIR, intentDirs: [] })).toBeNull();
  });

  it.each([
    ["4.0.6", true],
    ["5.0.4", true],
    ["5.1.0-beta", true],
    ["5.1.0", false],
    ["5.9.3", false],
    ["6.0.0-dev.20260101", false],
  ])("TypeScript %s is older than 5.1.0: %s", (version, older) => {
    expect(isOlderThanMinimumTypeScript(version)).toBe(older);
  });
});

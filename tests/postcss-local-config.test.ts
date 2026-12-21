/**
 * Per-directory PostCSS configs.
 *
 * Turbopack picks a PostCSS config per stylesheet:
 * - with `experimental.turbopackLocalPostcssConfig: true`
 *   (`PostCssConfigLocation::LocalPathOrProjectPath`) the nearest config from
 *   the CSS file's directory wins, falling back to the project root;
 * - by default (`ProjectPathOrLocalPath`) the project root config wins, and the
 *   CSS file's directory is searched only when the root has none.
 *
 * Ported from Next.js:
 *   test/e2e/app-dir/turbopack-postcss-multiple-configs/turbopack-postcss-multiple-configs.test.ts
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/turbopack-postcss-multiple-configs/turbopack-postcss-multiple-configs.test.ts
 * Source: turbopack/crates/turbopack-node/src/transforms/postcss.rs (PostCssConfigLocation)
 *
 * The fixtures use `"type": "commonjs"` so the CommonJS `postcss.config.js`
 * files load regardless of the separate `"type": "module"` issue. The root
 * config of `app-postcss-local-configs` leaves `color` alone, like upstream's,
 * and turns `background-color: red` green, which shows where it ran.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { NextConfigInput } from "../packages/vinext/src/config/next-config.js";
import {
  buildAppFixture,
  createIsolatedFixture,
  removeIsolatedFixtureSync,
  startFixtureServer,
} from "./helpers.js";

// `color: red`, not `background-color: red`.
const TEXT_RED = /(?<![-\w])color\s*:\s*red/;

async function startServer(fixture: string, nextConfig?: NextConfigInput) {
  const dir = await createIsolatedFixture(
    path.resolve(import.meta.dirname, "./fixtures", fixture),
    `vinext-${fixture}-`,
  );
  const { server, baseUrl } = await startFixtureServer(dir, { appRouter: true, nextConfig });
  // Render once so dependency optimization settles before the server closes
  // and the isolated fixture is removed.
  const res = await fetch(`${baseUrl}/`);
  expect(res.status).toBe(200);
  await res.text();
  return { dir, server, baseUrl };
}

async function fetchCss(baseUrl: string, file: string): Promise<string> {
  const res = await fetch(`${baseUrl}/${file}?direct`);
  expect(res.status).toBe(200);
  return res.text();
}

describe("experimental.turbopackLocalPostcssConfig: true", () => {
  let dir: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ dir, server, baseUrl } = await startServer("app-postcss-local-configs"));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (dir) removeIsolatedFixtureSync(dir);
  });

  it("renders the page", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="dir1-file01"');
    expect(html).toContain('id="dir2-file01"');
  });

  it("applies each directory's PostCSS config over the root config", async () => {
    const dir1 = await fetchCss(baseUrl, "styles/dir1/style01.module.css");
    const dir2 = await fetchCss(baseUrl, "styles/dir2/style01.module.css");
    expect(dir1).toMatch(/color\s*:\s*(blue|#00f)/);
    expect(dir2).toMatch(/color\s*:\s*(purple|#800080)/);
    expect(`${dir1}\n${dir2}`).not.toMatch(TEXT_RED);
  });

  it("runs only the directory's config, not the root config as well", async () => {
    const dir1 = await fetchCss(baseUrl, "styles/dir1/style01.module.css");
    expect(dir1).toMatch(/background-color\s*:\s*red/);
  });

  it("applies the directory's config to global CSS", async () => {
    const css = await fetchCss(baseUrl, "styles/dir2/global.css");
    expect(css).toMatch(/color\s*:\s*(purple|#800080)/);
    expect(css).not.toMatch(TEXT_RED);
  });

  it("applies the root config where a directory has none", async () => {
    const css = await fetchCss(baseUrl, "styles/root/style01.module.css");
    expect(css).toMatch(/background-color\s*:\s*green/);
    expect(css).toMatch(TEXT_RED);
  });
});

describe("experimental.turbopackLocalPostcssConfig: true, production build", () => {
  let dir: string;
  let outDir: string | undefined;
  let css: string;

  beforeAll(async () => {
    dir = await createIsolatedFixture(
      path.resolve(import.meta.dirname, "./fixtures/app-postcss-local-configs"),
      "vinext-app-postcss-local-configs-build-",
    );
    const serverEntry = await buildAppFixture(dir);
    outDir = path.dirname(path.dirname(serverEntry));
    const cssDir = path.join(outDir, "client/_next/static/css");
    const cssFiles = (await fs.readdir(cssDir)).filter((file) => file.endsWith(".css"));
    css = (
      await Promise.all(cssFiles.map((file) => fs.readFile(path.join(cssDir, file), "utf8")))
    ).join("\n");
  }, 120_000);

  afterAll(async () => {
    if (outDir) await fs.rm(outDir, { recursive: true, force: true });
    if (dir) removeIsolatedFixtureSync(dir);
  });

  it("emits each directory's transform and the root config's", () => {
    expect(css).toMatch(/color\s*:\s*(blue|#00f)/);
    expect(css).toMatch(/color\s*:\s*(purple|#800080)/);
    expect(css).toMatch(/background-color\s*:\s*green/);
    expect(css).toMatch(/background-color\s*:\s*red/);
  });
});

describe("default mode: root PostCSS config present", () => {
  let dir: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    // The same app without the flag: next.config.js is replaced by `{}`.
    ({ dir, server, baseUrl } = await startServer("app-postcss-local-configs", {}));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (dir) removeIsolatedFixtureSync(dir);
  });

  it("applies the root config, not the directory's", async () => {
    const css = await fetchCss(baseUrl, "styles/dir1/style01.module.css");
    expect(css).toMatch(/background-color\s*:\s*green/);
    expect(css).toMatch(TEXT_RED);
  });
});

describe("default mode: no root PostCSS config", () => {
  let dir: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ dir, server, baseUrl } = await startServer("app-postcss-local-config-fallback"));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (dir) removeIsolatedFixtureSync(dir);
  });

  it("falls back to the stylesheet directory's PostCSS config", async () => {
    const css = await fetchCss(baseUrl, "styles/dir1/style01.module.css");
    expect(css).toMatch(/color\s*:\s*(blue|#00f)/);
    expect(css).not.toMatch(TEXT_RED);
  });
});

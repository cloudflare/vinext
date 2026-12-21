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

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { preprocessCSS, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { NextConfigInput } from "../packages/vinext/src/config/next-config.js";
import {
  buildAppFixture,
  createIsolatedFixture,
  removeIsolatedFixtureSync,
  startFixtureServer,
} from "./helpers.js";

const execFileAsync = promisify(execFile);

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

/** The declarations of the first rule with this selector. */
function ruleBody(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `${selector} in ${css}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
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

  it("transforms an @imported stylesheet with its own directory's config", async () => {
    // styles/root/imports.css (root config) imports styles/dir1/imported.css
    // (dir1's config). Turbopack processes each file with its own config.
    const css = await fetchCss(baseUrl, "styles/root/imports.css");
    const imported = ruleBody(css, ".dir1-imported");
    expect(imported).toMatch(/color\s*:\s*(blue|#00f)/);
    expect(imported).toMatch(/background-color\s*:\s*red/);
    const importer = ruleBody(css, ".root-imports");
    expect(importer).toMatch(TEXT_RED);
    expect(importer).toMatch(/background-color\s*:\s*green/);
  });

  it("loads a TypeScript config that Node can't run natively", async () => {
    const css = await fetchCss(baseUrl, "styles/dir3/style01.module.css");
    expect(css).toMatch(/color\s*:\s*orange/);
    expect(css).not.toMatch(TEXT_RED);
  });

  it("treats transpilePackages stylesheets as app code, other node_modules as foreign", async () => {
    // `css-pkg` is in the fixture's transpilePackages, so like app code its
    // stylesheet gets the nearest config (styles/dir1's). Any other package's
    // stylesheet gets the project root's config only. The files don't need to
    // exist: preprocessCSS compiles the given source as that file.
    const source = ".pkg { color: red; background-color: red; }";
    const nested = path.join(dir, "styles/dir1/node_modules");
    const transpiled = await preprocessCSS(
      source,
      path.join(nested, "css-pkg/style.css"),
      server.config,
    );
    expect(transpiled.code).toMatch(/color\s*:\s*(blue|#00f)/);
    expect(transpiled.code).toMatch(/background-color\s*:\s*red/);
    const foreign = await preprocessCSS(
      source,
      path.join(nested, "other-pkg/style.css"),
      server.config,
    );
    expect(foreign.code).toMatch(TEXT_RED);
    expect(foreign.code).toMatch(/background-color\s*:\s*green/);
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
    expect(css).toMatch(/color\s*:\s*orange/);
  });
});

describe("TypeScript per-directory config, loaded by published vinext", () => {
  // Vitest routes vinext's own `import()` through Vite, which transpiles any
  // TypeScript. Published vinext imports configs natively, where Node rejects
  // syntax such as enums, so this runs the dist build in a plain Node process.
  const distPostcss = path.resolve(
    import.meta.dirname,
    "../packages/vinext/dist/plugins/postcss.js",
  );
  const fixture = path.resolve(import.meta.dirname, "fixtures/app-postcss-local-configs");

  it("applies a config Node's type stripping can't run", async () => {
    if (!existsSync(distPostcss)) throw new Error("Build vinext first: vp run vinext#build");
    const script = `
import path from "node:path";
import { preprocessCSS, resolveConfig } from "vite";
import { resolvePerFilePostcssConfig } from ${JSON.stringify(pathToFileURL(distPostcss).href)};
const root = ${JSON.stringify(fixture)};
const config = await resolveConfig(
  {
    root,
    configFile: false,
    logLevel: "silent",
    css: { postcss: resolvePerFilePostcssConfig(root, true, []) },
  },
  "serve",
);
const { code } = await preprocessCSS(".x { color: red; }", path.join(root, "styles/dir3/x.css"), config);
console.log("css:" + JSON.stringify(code));
`;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      { cwd: path.resolve(import.meta.dirname, ".."), timeout: 50_000 },
    );
    const line = stdout.split("\n").find((candidate) => candidate.startsWith("css:"));
    expect(line, stdout).toBeDefined();
    expect(JSON.parse(line!.slice("css:".length))).toMatch(/color\s*:\s*orange/);
  }, 60_000);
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

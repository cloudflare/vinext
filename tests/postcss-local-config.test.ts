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
import { preprocessCSS, resolveConfig, type UserConfig, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { NextConfigInput } from "../packages/vinext/src/config/next-config.js";
import { resolvePerFilePostcssConfig } from "../packages/vinext/src/plugins/postcss.js";
import {
  buildAppFixture,
  createIsolatedFixture,
  removeIsolatedFixtureSync,
  startFixtureServer,
} from "./helpers.js";

const execFileAsync = promisify(execFile);

type PostcssOption = NonNullable<UserConfig["css"]>["postcss"];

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
  const escaped = selector.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  const start = css.search(new RegExp(`${escaped}\\s*\\{`));
  expect(start, `${selector} in ${css}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}

/** The contents of the first block with this prelude, braces matched. */
function blockBody(css: string, prelude: string): string {
  const open = css.indexOf(`${prelude} {`);
  expect(open, `${prelude} in ${css}`).toBeGreaterThanOrEqual(0);
  const start = css.indexOf("{", open) + 1;
  let depth = 1;
  for (let i = start; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(start, i);
  }
  throw new Error(`Unclosed ${prelude} in ${css}`);
}

function countOf(css: string, text: string): number {
  return css.split(text).length - 1;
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

  it("runs an imported stylesheet's config inside the import's conditions, as that file", async () => {
    // styles/root/conditional-imports.css imports styles/dir4 files, three of
    // them with media, supports and layer conditions. dir4's plugin appends a
    // rule to the root it gets, recording its source file and `to`. Turbopack
    // transforms each file before it applies the import's conditions, so the
    // rule stays inside them, and the plugin sees the imported file.
    const css = await fetchCss(baseUrl, "styles/root/conditional-imports.css");
    const wrapped = [
      blockBody(css, "@media screen"),
      blockBody(css, "@supports (display: grid)"),
      blockBody(css, "@layer base"),
    ];
    for (const body of wrapped) {
      expect(body).toContain(".dir4-child");
      expect(countOf(body, ".dir4-appended")).toBe(1);
      expect(body).toMatch(/--from:\s*"child\.css"/);
      expect(body).toMatch(/--to:\s*"child\.css"/);
    }
    // The unconditioned import's rule is appended after its own nodes.
    expect(countOf(css, ".dir4-appended")).toBe(4);
    const plain = ruleBody(css, ".dir4-appended");
    expect(plain).toMatch(/--from:\s*"plain\.css"/);
    expect(plain).toMatch(/--to:\s*"plain\.css"/);
    expect(css.indexOf(".dir4-plain")).toBeLessThan(css.indexOf(".dir4-appended"));
    // The importer itself still gets the root config.
    expect(ruleBody(css, ".root-conditional-imports")).toMatch(/background-color\s*:\s*green/);
  });

  it("runs the importer's config once when its nodes surround an import", async () => {
    // styles/dir4/importer.css has a comment and an @layer statement before
    // its @import of styles/dir1/imported.css, and a rule after it. Turbopack
    // transforms the importer once, so dir4's plugin appends one rule, at the
    // end, and the imported file gets dir1's config only.
    const css = await fetchCss(baseUrl, "styles/dir4/importer.css");
    expect(countOf(css, ".dir4-appended")).toBe(1);
    const appended = ruleBody(css, ".dir4-appended");
    expect(appended).toMatch(/--from:\s*"importer\.css"/);
    expect(css.indexOf(".dir4-importer")).toBeLessThan(css.indexOf(".dir4-appended"));
    expect(css.indexOf("@layer base")).toBeLessThan(css.indexOf(".dir1-imported"));
    expect(css.indexOf(".dir1-imported")).toBeLessThan(css.indexOf(".dir4-importer"));
    expect(ruleBody(css, ".dir1-imported")).toMatch(/color\s*:\s*(blue|#00f)/);
    expect(css).not.toContain("vinext:postcss-config");
  });

  it("transforms an imported stylesheet before the file it imports first", async () => {
    // styles/root/nested-imports.css imports styles/dir6/outer.css, which
    // starts with an @import of styles/dir1/imported.css. postcss-import puts
    // imported.css's nodes before any of outer.css's, but outer.css is still
    // their importer: Turbopack transforms outer.css with its @import in
    // place, so the rule dir6's plugin prepends comes before imported.css.
    const css = await fetchCss(baseUrl, "styles/root/nested-imports.css");
    expect(ruleBody(css, ".dir1-imported")).toMatch(/color\s*:\s*(blue|#00f)/);
    expect(ruleBody(css, ".dir6-outer")).toMatch(/color\s*:\s*maroon/);
    expect(countOf(css, ".dir6-prepend")).toBe(1);
    expect(css.indexOf(".dir6-prepend")).toBeLessThan(css.indexOf(".dir1-imported"));
    expect(css.indexOf(".dir1-imported")).toBeLessThan(css.indexOf(".dir6-outer"));
    expect(css.indexOf(".dir6-outer")).toBeLessThan(css.indexOf(".root-nested-imports"));
    expect(ruleBody(css, ".root-nested-imports")).toMatch(/background-color\s*:\s*green/);
  });

  it("keeps an imported stylesheet in place when the importer's plugin removes comments", async () => {
    // styles/dir7/layered.css has an @layer statement, an @import of
    // styles/dir1/imported.css and a rule. dir7's plugin removes every
    // comment; the imported stylesheet still goes where its @import was.
    const css = await fetchCss(baseUrl, "styles/dir7/layered.css");
    expect(css.indexOf("@layer base")).toBeGreaterThanOrEqual(0);
    expect(css.indexOf("@layer base")).toBeLessThan(css.indexOf(".dir1-imported"));
    expect(css.indexOf(".dir1-imported")).toBeLessThan(css.indexOf(".dir7-layered"));
    expect(ruleBody(css, ".dir1-imported")).toMatch(/color\s*:\s*(blue|#00f)/);
    expect(ruleBody(css, ".dir7-layered")).toMatch(/color\s*:\s*olive/);
  });

  it("gives a stylesheet that only imports others its own file as the source", async () => {
    // styles/root/via-import-only.css imports styles/dir4/only-imports.css,
    // which holds only an @import of styles/dir1/imported.css. dir4's plugin
    // appends one rule recording the file of the root it gets.
    const css = await fetchCss(baseUrl, "styles/root/via-import-only.css");
    expect(countOf(css, ".dir4-appended")).toBe(1);
    expect(ruleBody(css, ".dir4-appended")).toMatch(/--from:\s*"only-imports\.css"/);
    expect(ruleBody(css, ".dir1-imported")).toMatch(/color\s*:\s*(blue|#00f)/);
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
  // TypeScript and would hide a native import Node rejects (enums,
  // extensionless imports). This runs the dist build in a plain Node process.
  const distPostcss = path.resolve(
    import.meta.dirname,
    "../packages/vinext/dist/plugins/postcss.js",
  );
  const fixture = path.resolve(import.meta.dirname, "fixtures/app-postcss-local-configs");

  it("applies TypeScript configs Node can't run, ES module and CommonJS", async () => {
    // styles/dir3's config imports `./color` without an extension, and an enum
    // through it. styles/dir5's `.cts` config uses `require` and
    // `module.exports`.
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
    css: { postcss: resolvePerFilePostcssConfig(root, true, []).config },
  },
  "serve",
);
const compile = async (dir) =>
  (await preprocessCSS(".x { color: red; }", path.join(root, "styles", dir, "x.css"), config)).code;
console.log("css:" + JSON.stringify({ dir3: await compile("dir3"), dir5: await compile("dir5") }));
`;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      { cwd: path.resolve(import.meta.dirname, ".."), timeout: 50_000 },
    );
    const line = stdout.split("\n").find((candidate) => candidate.startsWith("css:"));
    expect(line, stdout).toBeDefined();
    const css = JSON.parse(line!.slice("css:".length));
    expect(css.dir3).toMatch(/color\s*:\s*orange/);
    expect(css.dir5).toMatch(/color\s*:\s*teal/);
  }, 60_000);

  it("lets a TypeScript config's plugin import a module when PostCSS runs it", async () => {
    // styles/dir8's `.mts` config, which Node can run, imports `./helper.ts`
    // from its plugin's `Once` hook, after the config has loaded. `close()`
    // closes the runner it loaded through; the config loads again after it.
    if (!existsSync(distPostcss)) throw new Error("Build vinext first: vp run vinext#build");
    const script = `
import path from "node:path";
import { preprocessCSS, resolveConfig } from "vite";
import { resolvePerFilePostcssConfig } from ${JSON.stringify(pathToFileURL(distPostcss).href)};
const root = ${JSON.stringify(fixture)};
const perFile = resolvePerFilePostcssConfig(root, true, []);
const config = await resolveConfig(
  { root, configFile: false, logLevel: "silent", css: { postcss: perFile.config } },
  "serve",
);
const compile = async () => {
  try {
    return (await preprocessCSS(".x { color: red; }", path.join(root, "styles/dir8/x.css"), config)).code;
  } catch (error) {
    return String(error?.message ?? error);
  }
};
const first = await compile();
await perFile.close();
const afterClose = await compile();
console.log("css:" + JSON.stringify({ first, afterClose, loads: globalThis.__dir8PostcssConfigLoads }));
`;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      { cwd: path.resolve(import.meta.dirname, ".."), timeout: 50_000 },
    );
    const line = stdout.split("\n").find((candidate) => candidate.startsWith("css:"));
    expect(line, stdout).toBeDefined();
    const { first, afterClose, loads } = JSON.parse(line!.slice("css:".length));
    expect(first).toMatch(/color\s*:\s*navy/);
    expect(afterClose).toMatch(/color\s*:\s*navy/);
    expect(loads).toBe(2);
  }, 60_000);

  it("runs a TypeScript config that throws once, and reports its error", async () => {
    // TypeScript configs go through one loader, so a config that fails while
    // it runs isn't run a second time by another.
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
    css: { postcss: resolvePerFilePostcssConfig(root, true, []).config },
  },
  "serve",
);
let message = "no error";
try {
  await preprocessCSS(".x { color: red; }", path.join(root, "styles/throwing-config/x.css"), config);
} catch (error) {
  message = String(error?.message ?? error);
}
console.log("result:" + JSON.stringify({ runs: globalThis.__postcssConfigRuns, message }));
`;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      { cwd: path.resolve(import.meta.dirname, ".."), timeout: 50_000 },
    );
    const line = stdout.split("\n").find((candidate) => candidate.startsWith("result:"));
    expect(line, stdout).toBeDefined();
    const { runs, message } = JSON.parse(line!.slice("result:".length));
    expect(runs).toBe(1);
    expect(message).toContain("postcss config failed while running");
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

describe("default mode: root PostCSS config Vite doesn't search for", () => {
  // Turbopack finds `postcss.config.json` and `.config/postcssrc*`;
  // postcss-load-config, which Vite uses, finds neither. Each root in
  // tests/fixtures/postcss-root-config-names has one.
  const fixture = path.resolve(import.meta.dirname, "fixtures/postcss-root-config-names");

  it.each([
    ["json", /color\s*:\s*indigo/],
    ["config-dir", /color\s*:\s*coral/],
  ])("applies the root config of %s", async (name, expected) => {
    const root = path.join(fixture, name);
    const config = await resolveConfig(
      {
        root,
        configFile: false,
        logLevel: "silent",
        css: { postcss: resolvePerFilePostcssConfig(root, false, [])?.config as PostcssOption },
      },
      "serve",
    );
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(root, "styles/x.css"),
      config,
    );
    expect(code).toMatch(expected);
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

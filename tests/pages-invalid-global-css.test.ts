/**
 * Ported from Next.js:
 * - test/e2e/app-dir/scss/invalid-global/invalid-global.test.ts
 *   https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/invalid-global/invalid-global.test.ts
 * - test/e2e/app-dir/scss/invalid-global-with-app/invalid-global-with-app.test.ts
 *   https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/invalid-global-with-app/invalid-global-with-app.test.ts
 * - test/e2e/app-dir/scss/valid-and-invalid-global/valid-and-invalid-global.test.ts
 *   https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/valid-and-invalid-global/valid-and-invalid-global.test.ts
 *
 * In a Pages Router project with no app/ directory, both of Next's bundlers
 * fail `next build` when a module other than pages/_app imports first-party
 * global CSS (Turbopack: validate_pages_css_imports / CssGlobalImportIssue in
 * crates/next-api/src/module_graph.rs; webpack: getGlobalImportError() in
 * build/webpack/config/blocks/css). The deploy suite runs these with
 * IS_TURBOPACK_TEST=1, so the webpack-only "Failed to compile" check is skipped.
 * The upstream dev variants are in pages-invalid-global-css-dev.test.ts.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import mdx from "@mdx-js/rollup";
import { createBuilder, type BuildOptions, type PluginOption } from "vite";
import { describe, expect, it } from "vite-plus/test";
import vinext, { type VinextOptions } from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixture } from "./helpers.js";

const FIXTURES = [
  ["Invalid Global CSS", "pages-invalid-global-css"],
  ["Invalid Global CSS with Custom App", "pages-invalid-global-css-with-app"],
  ["Valid and Invalid Global CSS with Custom App", "pages-valid-and-invalid-global-css"],
] as const;

function fixturePath(fixtureName: string): string {
  return path.resolve(import.meta.dirname, "fixtures", fixtureName);
}

async function buildRoot(
  root: string,
  outDir: string,
  plugins: PluginOption[] = [],
  build: BuildOptions = {},
  vinextOptions: Omit<VinextOptions, "appDir"> = {},
): Promise<{ error: unknown; output: string }> {
  let error: unknown;
  const logged: string[] = [];
  try {
    const builder = await createBuilder({
      root,
      configFile: false,
      cacheDir: path.join(outDir, ".vite"),
      build: { ...build, outDir },
      plugins: [...plugins, vinext({ ...vinextOptions, appDir: root })],
      logLevel: "error",
      customLogger: {
        info: (msg) => logged.push(msg),
        warn: (msg) => logged.push(msg),
        warnOnce: (msg) => logged.push(msg),
        error: (msg) => logged.push(msg),
        clearScreen: () => {},
        hasErrorLogged: () => false,
        hasWarned: false,
      },
    });
    await builder.buildApp();
  } catch (caught) {
    error = caught;
  }
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : "";
  return { error, output: `${logged.join("\n")}\n${message}` };
}

async function buildFixture(
  fixtureName: string,
  plugins: PluginOption[] = [],
  build: BuildOptions = {},
): Promise<{ error: unknown; output: string }> {
  const fixtureRoot = await createIsolatedFixture(
    fixturePath(fixtureName),
    `vinext-${fixtureName}-`,
  );
  try {
    return await buildRoot(fixtureRoot, path.join(fixtureRoot, "dist"), plugins, build);
  } finally {
    await removeIsolatedFixture(fixtureRoot);
  }
}

async function readEmittedCss(dir: string): Promise<string> {
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  const cssFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".css"))
    .map((entry) => path.join(entry.parentPath, entry.name));
  const contents = await Promise.all(cssFiles.map((file) => fs.readFile(file, "utf8")));
  return contents.join("\n").replace(/\s+/g, "");
}

describe.each(FIXTURES)("%s", (_name, fixtureName) => {
  it("should fail to build", async () => {
    const { error, output } = await buildFixture(fixtureName);

    expect(error, "vinext build should reject, like next build").toBeInstanceOf(Error);
    expect(output).toContain("styles/global.scss");
    expect(output).toMatch(/Please move all first-party global CSS imports.*?pages(\/|\\)_app/);
    expect(output).toMatch(/Location:.*pages[\\/]index\.js/);
  }, 120_000);
});

// Imports Next.js has no counterpart for, which still add global CSS to a
// vinext build: a query Vite compiles as CSS, `?direct` (non-injecting only in
// Vite's dev server), and an extensionless package.json#imports specifier
// that resolves to the stylesheet.
describe.each([
  ["with a query", "pages-invalid-global-css-query"],
  ["with ?direct", "pages-invalid-global-css-direct"],
  ["through a package.json#imports subpath", "pages-invalid-global-css-subpath-import"],
])("Invalid Global CSS imported %s", (_name, fixtureName) => {
  it("should fail to build", async () => {
    const { error, output } = await buildFixture(fixtureName);

    expect(error, "vinext build should reject, like next build").toBeInstanceOf(Error);
    expect(output).toContain("Import path: ../styles/global.scss");
    expect(output).toMatch(/Please move all first-party global CSS imports.*?pages(\/|\\)_app/);
    expect(output).toMatch(/Location:.*pages[\\/]index\.js/);
  }, 120_000);
});

// The CSS Module marker is case-sensitive, like Vite's cssModuleRE and Next's
// `/\.module\.css$/` rules: Vite compiles `global.MODULE.css` as global CSS.
describe("Invalid Global CSS with an uppercase .MODULE. in its name", () => {
  it("should fail to build", async () => {
    const { error, output } = await buildFixture("pages-invalid-global-css-uppercase-module");

    expect(error, "vinext build should reject, like next build").toBeInstanceOf(Error);
    expect(output).toContain("Import path: ../styles/global.MODULE.css");
    expect(output).toMatch(/Location:.*pages[\\/]index\.js/);
  }, 120_000);
});

// A page with a custom `pageExtensions` extension, compiled by the app's own
// plugin: the check reads the compiled module's imports, whatever the
// importer's file extension (Turbopack exempts only stylesheet parents).
const markdownAsMdx = () => mdx({ mdExtensions: [], mdxExtensions: [".mdx", ".md"] });

describe("Invalid Global CSS imported from a custom-extension page", () => {
  it("should fail to build", async () => {
    const { error, output } = await buildFixture("pages-invalid-global-css-md-page", [
      markdownAsMdx(),
    ]);

    expect(error, "vinext build should reject, like next build").toBeInstanceOf(Error);
    expect(output).toContain("Import path: ../styles/global.scss");
    expect(output).toMatch(/Location:.*pages[\\/]index\.md/);
  }, 120_000);
});

// Turbopack checks every edge reachable from the page entry, not only the
// page's own imports.
describe("Invalid Global CSS imported from a module a page imports", () => {
  it("should fail to build", async () => {
    const { error, output } = await buildFixture("pages-invalid-global-css-nested");

    expect(error, "vinext build should reject, like next build").toBeInstanceOf(Error);
    expect(output).toContain("Import path: ../styles/global.css");
    expect(output).toMatch(/Location:.*components[\\/]theme\.js/);
  }, 120_000);
});

// Global CSS outside the project root. Webpack accepts it only from an issuer
// inside the root (a path prefix) and outside node_modules
// (`allowedPagesGlobalCSSPath` with `allowedPagesGlobalCSSIssuer` in
// build/webpack/config/blocks/css/index.ts), unless `transpilePackages` or
// `experimental.craCompat` lifts the issuer condition; Turbopack rejects it
// from any importer. The fixture holds three project roots beside a `shared/`
// directory outside all of them, and `prefixed-lib/` beside `prefixed/`.
async function buildOutsideRootFixture(
  projectDir: string,
  vinextOptions: Omit<VinextOptions, "appDir"> = {},
): Promise<{ error: unknown; output: string; css: string }> {
  const fixtureRoot = await createIsolatedFixture(
    fixturePath("pages-global-css-outside-root"),
    "vinext-pages-global-css-outside-root-",
  );
  try {
    const root = path.join(fixtureRoot, projectDir);
    const outDir = path.join(root, "dist");
    const result = await buildRoot(root, outDir, [], {}, vinextOptions);
    const css = result.error === undefined ? await readEmittedCss(path.join(outDir, "client")) : "";
    return { ...result, css };
  } finally {
    await removeIsolatedFixture(fixtureRoot);
  }
}

describe("Global CSS outside the project root", () => {
  it("builds when a page inside the root imports it", async () => {
    const { error, output, css } = await buildOutsideRootFixture("page-imports-stylesheet");

    expect(error, output).toBeUndefined();
    expect(css).toContain(".outside-root-text{margin-left:13px}");
  }, 120_000);

  it("fails to build when a module outside the root imports it", async () => {
    const { error, output } = await buildOutsideRootFixture("page-imports-module");

    expect(error, "vinext build should reject, like next build").toBeInstanceOf(Error);
    expect(output).toContain("Location: ../shared/theme.js");
    expect(output).toContain("Import path: global.css");
  }, 120_000);

  // Webpack tests the issuer against the root as a string condition, a path
  // prefix: `prefixed-lib/theme.js` counts as inside the `prefixed` root.
  it("builds when a module whose path starts with the root's imports it", async () => {
    const { error, output, css } = await buildOutsideRootFixture("prefixed");

    expect(error, output).toBeUndefined();
    expect(css).toContain(".outside-root-text{margin-left:13px}");
  }, 120_000);

  it.each([
    ["transpilePackages", { transpilePackages: [] }],
    ["experimental.craCompat", { experimental: { craCompat: true } }],
  ])(
    "builds when a module outside the root imports it, with %s",
    async (_name, nextConfig) => {
      const { error, output, css } = await buildOutsideRootFixture("page-imports-module", {
        nextConfig,
      });

      expect(error, output).toBeUndefined();
      expect(css).toContain(".outside-root-text{margin-left:13px}");
    },
    120_000,
  );
});

// A plugin that adds its own entry (here `entry.js`, which imports global
// CSS) to vinext's Pages client build.
function emitAuxiliaryEntry(fileName: string): PluginOption {
  return {
    name: "test:emit-auxiliary-entry",
    apply: "build",
    buildStart() {
      if (this.environment.name !== "client") return;
      this.emitFile({ type: "chunk", id: path.join(this.environment.config.root, fileName) });
    },
  };
}

describe("Invalid Global CSS in a Pages build with an auxiliary entry", () => {
  it("should still fail to build for the page", async () => {
    const { error, output } = await buildFixture("pages-invalid-global-css", [
      emitAuxiliaryEntry("entry.js"),
    ]);

    expect(error, "vinext build should reject, like next build").toBeInstanceOf(Error);
    expect(output).toMatch(/Location:.*pages[\\/]index\.js/);
  }, 120_000);
});

describe("Pages Router global CSS imports that Next.js accepts", () => {
  it("builds global CSS from pages/_app, from node_modules, from a path containing node_modules, @imported by a CSS Module, ?inline and ?transform-only", async () => {
    // Built in place: the fixture's own node_modules holds the stylesheet
    // package, and output and caches go to a temporary directory.
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-pages-valid-global-css-"));
    try {
      const { error, output } = await buildRoot(fixturePath("pages-valid-global-css"), outDir);

      expect(error, output).toBeUndefined();
      const css = await readEmittedCss(path.join(outDir, "client"));
      expect(css).toContain(".red-text{color:red}");
      expect(css).toContain(".vendor-text{margin-left:7px}");
      expect(css).toContain(".not-node-modules-text{margin-left:17px}");
      // The stylesheet the CSS Module @imports is bundled into it.
      expect(css).toContain("{margin-top:11px}");
    } finally {
      await fs.rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("builds a page that references global CSS with new URL(…, import.meta.url)", async () => {
    const { error, output } = await buildFixture("pages-global-css-new-url");

    expect(error, output).toBeUndefined();
  }, 120_000);

  // Builds with their own input or a library entry leave vinext's Pages client
  // entry out, so their graph is not the Pages app's: Next.js never sees it.
  it("builds an explicitly targeted entry that imports global CSS", async () => {
    const { error, output } = await buildFixture("pages-invalid-global-css", [], {
      rolldownOptions: { input: "entry.js" },
    });

    expect(error, output).toBeUndefined();
  }, 120_000);

  // The chunk a plugin emits into the Pages client build is not reachable
  // from the Pages entry: like Turbopack's traversal from the page entry, the
  // check leaves it alone.
  it("builds an auxiliary entry, emitted beside the Pages entry, that imports global CSS", async () => {
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-pages-auxiliary-entry-"));
    try {
      const { error, output } = await buildRoot(fixturePath("pages-valid-global-css"), outDir, [
        emitAuxiliaryEntry("auxiliary-entry.js"),
      ]);

      expect(error, output).toBeUndefined();
    } finally {
      await fs.rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("builds a library entry that imports global CSS", async () => {
    const { error, output } = await buildFixture("pages-invalid-global-css", [], {
      lib: { entry: "entry.js", formats: ["es"], fileName: "library" },
    });

    expect(error, output).toBeUndefined();
  }, 120_000);

  // Turbopack's production check traverses from each page's client module
  // (crates/next-api/src/pages.rs, `validate_pages_css_imports` with
  // `self.client_module()`), which doesn't reach the client runtime that loads
  // instrumentation-client, so `next build --turbopack` accepts this import.
  it("builds global CSS imported from instrumentation-client, which no page imports", async () => {
    const { error, output } = await buildFixture("pages-global-css-instrumentation-client");

    expect(error, output).toBeUndefined();
  }, 120_000);

  it("builds a page that imports global CSS when the project has an app/ directory", async () => {
    const { error, output } = await buildFixture("pages-global-css-hybrid");

    expect(error, output).toBeUndefined();
  }, 120_000);
});

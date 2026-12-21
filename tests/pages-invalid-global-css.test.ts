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
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import mdx from "@mdx-js/rollup";
import { createBuilder, createServer, type BuildOptions, type PluginOption } from "vite";
import type { ViteDevServer } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { pagesRouter } from "../packages/vinext/src/routing/pages-router.js";
import { createIsolatedFixture, removeIsolatedFixture, startFixtureServer } from "./helpers.js";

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
): Promise<{ error: unknown; output: string }> {
  let error: unknown;
  const logged: string[] = [];
  try {
    const builder = await createBuilder({
      root,
      configFile: false,
      cacheDir: path.join(outDir, ".vite"),
      build: { ...build, outDir },
      plugins: [...plugins, vinext({ appDir: root })],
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
  it("builds global CSS from pages/_app, from node_modules, @imported by a CSS Module, ?inline and ?transform-only", async () => {
    // Built in place: the fixture's own node_modules holds the stylesheet
    // package, and output and caches go to a temporary directory.
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-pages-valid-global-css-"));
    try {
      const { error, output } = await buildRoot(fixturePath("pages-valid-global-css"), outDir);

      expect(error, output).toBeUndefined();
      const css = await readEmittedCss(path.join(outDir, "client"));
      expect(css).toContain(".red-text{color:red}");
      expect(css).toContain(".vendor-text{margin-left:7px}");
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

  it("builds a page that lists global CSS in import.meta.hot.accept()", async () => {
    const { error, output } = await buildFixture("pages-global-css-hot-accept");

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

// Ported from the dev variants ("should show a build error") of the same
// Next.js suites: the request for the page's client module fails with the
// error, which Vite reports in its overlay.
describe("Valid and Invalid Global CSS with Custom App (dev)", () => {
  let fixtureRoot: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(
      fixturePath("pages-valid-and-invalid-global-css"),
      "vinext-pages-valid-and-invalid-global-css-dev-",
    );
    ({ server, baseUrl } = await startFixtureServer(fixtureRoot));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  it("should show a build error", async () => {
    const res = await fetch(`${baseUrl}/pages/index.js`);
    const body = await res.text();

    expect(res.status).toBe(500);
    expect(body).toContain("styles/global.scss");
    expect(body).toMatch(/Please move all first-party global CSS imports.*?pages(\/|\\)_app/);
    expect(body).toMatch(/Location:.*pages[\\/]index\.js/);
  });

  it("serves pages/_app, which may import global CSS", async () => {
    const res = await fetch(`${baseUrl}/pages/_app.js`);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("styles/global.scss");
  });
});

describe("Invalid Global CSS imported through a package.json#imports subpath (dev)", () => {
  let fixtureRoot: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(
      fixturePath("pages-invalid-global-css-subpath-import"),
      "vinext-pages-invalid-global-css-subpath-import-dev-",
    );
    ({ server, baseUrl } = await startFixtureServer(fixtureRoot));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  it("should show a build error", async () => {
    const res = await fetch(`${baseUrl}/pages/index.js`);
    const body = await res.text();

    expect(res.status).toBe(500);
    expect(body).toContain("Import path: ../styles/global.scss");
    expect(body).toMatch(/Location:.*pages[\\/]index\.js/);
  });
});

describe("Invalid Global CSS imported from a custom-extension page (dev)", () => {
  let fixtureRoot: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(
      fixturePath("pages-invalid-global-css-md-page"),
      "vinext-pages-invalid-global-css-md-page-dev-",
    );
    ({ server, baseUrl } = await startFixtureServer(fixtureRoot, {
      prependPlugins: [markdownAsMdx()],
    }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  it("should show a build error", async () => {
    // Vite adds `?import` to imports of non-JS extensions, as the browser
    // requests the page module.
    const res = await fetch(`${baseUrl}/pages/index.md?import`);
    const body = await res.text();

    expect(res.status).toBe(500);
    expect(body).toContain("Import path: ../styles/global.scss");
    expect(body).toMatch(/Location:.*pages[\\/]index\.md/);
  });
});

// `new URL("…", import.meta.url)` references the stylesheet as a URL asset,
// not as CSS: Turbopack only flags graph targets that are CSS modules, so
// Next.js accepts it, and Vite rewrites it to the asset's URL without adding
// the stylesheet to the page.
describe("A stylesheet referenced with new URL(…, import.meta.url) (dev)", () => {
  let fixtureRoot: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(
      fixturePath("pages-global-css-new-url"),
      "vinext-pages-global-css-new-url-dev-",
    );
    ({ server, baseUrl } = await startFixtureServer(fixtureRoot));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  it("serves the page with the asset URL, without a css-global error", async () => {
    const res = await fetch(`${baseUrl}/pages/index.js`);
    const body = await res.text();

    expect(res.status, body).toBe(200);
    expect(body).toContain('new URL("/styles/global.css", ');
    // No stylesheet import is added to the page module.
    expect(body).not.toMatch(/import\s*["']\/styles\/global\.css/);
    expect(body).not.toContain("css-global");
  });
});

// A dependency listed in `import.meta.hot.accept()` is not loaded by it:
// Vite tracks it apart from the module's imports and adds no stylesheet, and
// Turbopack only reads `module.hot` / `import.meta.turbopackHot` as HMR.
describe("A stylesheet listed only in import.meta.hot.accept() (dev)", () => {
  let fixtureRoot: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(
      fixturePath("pages-global-css-hot-accept"),
      "vinext-pages-global-css-hot-accept-dev-",
    );
    ({ server, baseUrl } = await startFixtureServer(fixtureRoot));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  it("serves the page without a css-global error", async () => {
    const res = await fetch(`${baseUrl}/pages/index.js`);
    const body = await res.text();

    expect(res.status, body).toBe(200);
    expect(body).toContain('import.meta.hot.accept("/styles/global.css"');
    expect(body).not.toMatch(/import\s*["']\/styles\/global\.css/);
  });

  it("serves a page that uses import.meta.hot?.accept?.(), which Vite also reads", async () => {
    const res = await fetch(`${baseUrl}/pages/optional-call.js`);
    const body = await res.text();

    expect(res.status, body).toBe(200);
    expect(body).toContain('import.meta.hot?.accept?.("/styles/global.css"');
    expect(body).not.toMatch(/import\s*["']\/styles\/global\.css/);
  });

  it("serves a page that uses import.meta.hot?.accept(), which Vite also reads", async () => {
    const res = await fetch(`${baseUrl}/pages/optional.js`);
    const body = await res.text();

    expect(res.status, body).toBe(200);
    expect(body).toContain('import.meta.hot?.accept("/styles/global.css"');
    expect(body).not.toMatch(/import\s*["']\/styles\/global\.css/);
  });

  it("leaves a module listed only in import.meta.hot.accept() out of the Pages graph", async () => {
    const page = await fetch(`${baseUrl}/pages/accept-module.js`);
    expect(page.status, await page.text()).toBe(200);

    const result = await server.environments.client.transformRequest("/lib/accepted.js");
    expect(result?.code).toContain("/styles/global.css");
  });
});

describe("Invalid Global CSS imported from a module a page imports (dev)", () => {
  let fixtureRoot: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(
      fixturePath("pages-invalid-global-css-nested"),
      "vinext-pages-invalid-global-css-nested-dev-",
    );
    ({ server, baseUrl } = await startFixtureServer(fixtureRoot));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  it("should show a build error for the imported module", async () => {
    // The browser requests the page first, then what it imports.
    const page = await fetch(`${baseUrl}/pages/index.js`);
    expect(page.status, await page.text()).toBe(200);

    const res = await fetch(`${baseUrl}/components/theme.js`);
    const body = await res.text();

    expect(res.status).toBe(500);
    expect(body).toContain("Import path: ../styles/global.css");
    expect(body).toMatch(/Location:.*components[\\/]theme\.js/);
  });

  const PAGE_WITH_THEME =
    'import { theme } from "../components/theme.js";\n\n' +
    "export default function Home() {\n  return <div className={theme}>Themed.</div>;\n}\n";
  const PAGE_WITHOUT_THEME =
    "export default function Home() {\n  return <div>No theme.</div>;\n}\n";

  // A fresh transform, as after an HMR invalidation.
  async function retransform(url: string) {
    const env = server.environments.client;
    const mod = await env.moduleGraph.getModuleByUrl(url);
    if (mod) env.moduleGraph.invalidateModule(mod);
    return env.transformRequest(url);
  }

  // An HMR edit of the page, then its new transform.
  async function editPage(code: string): Promise<void> {
    await fs.writeFile(path.join(fixtureRoot, "pages", "index.js"), code);
    await retransform("/pages/index.js");
  }

  it("transforms files under reserved pages/ directories, which are not pages, without a css-global error", async () => {
    for (const url of ["/pages/_app/index.js", "/pages/_error/index.js"]) {
      const result = await server.environments.client.transformRequest(url);
      expect(result?.code, url).toContain("/styles/global.css");
    }
  });

  it("transforms a declaration file in pages/ without a css-global error", async () => {
    const result = await server.environments.client.transformRequest("/pages/env.d.ts");

    expect(result?.code).toContain("/styles/global.css");
  });

  it("drops a module from the Pages graph once the page no longer imports it", async () => {
    await expect(retransform("/components/theme.js")).rejects.toThrow(
      /Global CSS cannot be imported from files other than your Custom <App>/,
    );

    await editPage(PAGE_WITHOUT_THEME);

    const result = await retransform("/components/theme.js");
    expect(result?.code).toContain("/styles/global.css");
  });

  // Vite reuses the inline plugin object across a restart: the new server
  // starts with no Pages graph, rather than the edges the old one had.
  it("starts a restarted server with no Pages graph", async () => {
    await editPage(PAGE_WITH_THEME);
    await expect(retransform("/components/theme.js")).rejects.toThrow(
      /Location:.*components[\\/]theme\.js/,
    );
    // The page drops the import while the old server's graph still has it.
    await fs.writeFile(path.join(fixtureRoot, "pages", "index.js"), PAGE_WITHOUT_THEME);

    await server.restart();
    const result = await server.environments.client.transformRequest("/components/theme.js");
    expect(result?.code).toContain("/styles/global.css");
  });

  // Nothing transforms a deleted page again, so the imports it had are
  // dropped when the watcher reports the deletion: neither its route nor a
  // file recreated at the same path brings them back.
  it("drops a deleted page's imports from the Pages graph, also when the page is recreated", async () => {
    const pagePath = path.join(fixtureRoot, "pages", "index.js");
    await editPage(PAGE_WITH_THEME);
    await expect(retransform("/components/theme.js")).rejects.toThrow(
      /Location:.*components[\\/]theme\.js/,
    );

    await fs.rm(pagePath);
    await vi.waitFor(
      async () => {
        const result = await retransform("/components/theme.js");
        expect(result?.code).toContain("/styles/global.css");
      },
      { timeout: 10_000, interval: 100 },
    );

    // Recreated without the import: once the route scanner (whose cached
    // routes the plugin reads) lists it, it is a root again, though nothing
    // has transformed it yet. Rendering the page would transform its client
    // module, which drops its old edges anyway.
    await fs.writeFile(pagePath, PAGE_WITHOUT_THEME);
    const pagesDir = path.join(await fs.realpath(fixtureRoot), "pages");
    await vi.waitFor(
      async () => {
        const routes = await pagesRouter(pagesDir);
        expect(routes.map((route) => route.pattern)).toContain("/");
      },
      { timeout: 10_000, interval: 100 },
    );
    const result = await retransform("/components/theme.js");
    expect(result?.code).toContain("/styles/global.css");
  });
});

// Turbopack's dev check traverses from the page's chunk-group entries
// (`validate_pages_css_imports_individual` with a per-page graph), the client
// runtime among them, which loads instrumentation-client, and webpack accepts
// global CSS only from `_app`: both reject this import in dev.
describe("Global CSS imported from instrumentation-client (dev)", () => {
  let fixtureRoot: string;
  let server: ViteDevServer;

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(
      fixturePath("pages-global-css-instrumentation-client"),
      "vinext-pages-global-css-instrumentation-client-dev-",
    );
    ({ server } = await startFixtureServer(fixtureRoot));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  it("should show a build error", async () => {
    await expect(
      server.environments.client.transformRequest("/instrumentation-client.js"),
    ).rejects.toThrow(/Location: instrumentation-client\.js/);
  });
});

// With `pageExtensions: ["page.js"]`, `pages/helper.js` is not a page: the
// Pages client entry leaves it out, so it is not part of the Pages graph.
describe("Global CSS imported from a file in pages/ without a page extension (dev)", () => {
  let fixtureRoot: string;
  let server: ViteDevServer;

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(
      fixturePath("pages-invalid-global-css-page-extensions"),
      "vinext-pages-invalid-global-css-page-extensions-dev-",
    );
    ({ server } = await startFixtureServer(fixtureRoot));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  it("transforms the non-page file without a css-global error", async () => {
    const result = await server.environments.client.transformRequest("/pages/helper.js");

    expect(result?.code).toContain("/styles/global.css");
  });

  it("rejects a page whose name starts with _document but whose route is not /_document", async () => {
    await expect(
      server.environments.client.transformRequest("/pages/_document.theme.page.js"),
    ).rejects.toThrow(/Location:.*pages[\\/]_document\.theme\.page\.js/);
  });

  it("still rejects the page", async () => {
    await expect(
      server.environments.client.transformRequest("/pages/index.page.js"),
    ).rejects.toThrow(/Location:.*pages[\\/]index\.page\.js/);
  });
});

// The dev check belongs to the Pages graph of vinext's Pages client
// environment (`client`). A module of that environment that no Pages module
// imports, or another environment with a client consumer, such as one a plugin
// adds for its own entry, is not the Pages app's graph, like a targeted build.
describe("Global CSS imported outside the Pages client graph (dev)", () => {
  let fixtureRoot: string;
  let server: ViteDevServer;

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(
      fixturePath("pages-invalid-global-css"),
      "vinext-pages-invalid-global-css-other-env-",
    );
    server = (await createServer({
      root: fixtureRoot,
      configFile: false,
      cacheDir: path.join(fixtureRoot, ".vite"),
      logLevel: "error",
      server: { middlewareMode: true, ws: false },
      environments: { widget: { consumer: "client" } },
      plugins: [vinext({ appDir: fixtureRoot })],
    })) as unknown as ViteDevServer;
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  it("transforms an entry of another environment that imports global CSS without a css-global error", async () => {
    const result = await server.environments.widget.transformRequest("/entry.js");

    expect(result?.code).toContain("/styles/global.scss");
  });

  it("transforms an entry no Pages module imports, in the Pages client environment, without a css-global error", async () => {
    const result = await server.environments.client.transformRequest("/entry.js");

    expect(result?.code).toContain("/styles/global.scss");
  });

  it("still rejects the page in the Pages client environment", async () => {
    await expect(server.environments.client.transformRequest("/pages/index.js")).rejects.toThrow(
      /Global CSS cannot be imported from files other than your Custom <App>/,
    );
  });
});

describe("A require() whose require target is not a stylesheet (dev)", () => {
  let fixtureRoot: string;
  let server: ViteDevServer;

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(
      fixturePath("pages-global-css-require-condition"),
      "vinext-pages-global-css-require-condition-dev-",
    );
    ({ server } = await startFixtureServer(fixtureRoot));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  it("resolves it with the require condition, without a css-global error", async () => {
    // `#conditional` maps `import` to global CSS and `require` to a CommonJS
    // file: a require() loads the CommonJS file, so it adds no global CSS.
    const resolved = await server.environments.client.pluginContainer.resolveId(
      "#conditional",
      path.join(fixtureRoot, "pages", "index.js"),
      { kind: "require-call" },
    );

    expect(resolved?.id).toMatch(/[\\/]lib[\\/]value\.cjs$/);
  });
});

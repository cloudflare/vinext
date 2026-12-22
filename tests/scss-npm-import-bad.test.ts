/**
 * Ported from Next.js: test/e2e/app-dir/scss/npm-import-bad/npm-import-bad.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/scss/npm-import-bad/npm-import-bad.test.ts
 *
 * A stylesheet that `@import`s a package path that doesn't resolve
 * (`nprogress` is not installed) must fail with Next's resolve error,
 * `Module not found: Can't resolve 'nprogress/nprogress.css'`, as Turbopack
 * reports every resolve failure (turbopack-core/src/issue/resolve.rs).
 *
 * The other stylesheets in the fixture cover the same failure for relative,
 * nested and tsconfig-`paths`-shaped requests, and the requests whose handling
 * stays as it was.
 */

import path from "node:path";
import { createBuilder, createServer, type ViteDevServer } from "vite-plus";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { isLeftToPreprocessor } from "../packages/vinext/src/utils/stylesheet-load-paths.js";
import { createIsolatedFixture, removeIsolatedFixture } from "./helpers.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/scss-npm-import-bad");
const CANT_RESOLVE = /Can't resolve '[^']*?nprogress[^']*?'/;
const NPROGRESS_NOT_FOUND = "Module not found: Can't resolve 'nprogress/nprogress.css'";

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.message}\n${error.stack ?? ""}`;
  return String(error);
}

async function transformError(server: ViteDevServer, url: string): Promise<string> {
  try {
    await server.environments.client.transformRequest(url);
  } catch (error) {
    return errorText(error);
  }
  throw new Error(`transforming ${url} should fail`);
}

describe("CSS Import from node_modules (unresolvable)", () => {
  const tempDirs: string[] = [];

  async function makeFixture(): Promise<string> {
    const root = await createIsolatedFixture(FIXTURE, "vinext-scss-npm-import-bad-");
    tempDirs.push(root);
    return root;
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map(removeIsolatedFixture));
  });

  it("should fail the build", async () => {
    const root = await makeFixture();
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root, disableAppRouter: true })],
      logLevel: "silent",
    });

    let caught: unknown;
    try {
      await builder.buildApp();
    } catch (error) {
      caught = error;
    }

    expect(caught, "the build should fail").toBeDefined();
    const text = errorText(caught);
    expect(text).toMatch(CANT_RESOLVE);
    expect(text).toMatch(/Build failed|Build error occurred/);
    expect(text).toContain(NPROGRESS_NOT_FOUND);
    expect(text).toContain("styles/global.scss");
    expect(text).not.toContain("ENOENT");
  }, 120_000);

  it("should show the error in dev with Lightning CSS", async () => {
    const root = await makeFixture();
    const server = await createServer({
      root,
      configFile: false,
      plugins: [
        vinext({
          appDir: root,
          disableAppRouter: true,
          nextConfig: { experimental: { useLightningcss: true } },
        }),
      ],
      logLevel: "silent",
      server: { port: 0 },
    });
    try {
      const text = await transformError(server, "/styles/global.scss");
      expect(text).toContain(NPROGRESS_NOT_FOUND);
      expect(text).not.toContain("ENOENT");
    } finally {
      await server.close();
    }
  }, 60_000);
});

describe("CSS Import from node_modules (unresolvable), dev", () => {
  let root: string;
  let server: ViteDevServer;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE, "vinext-scss-npm-import-bad-dev-");
    server = await createServer({
      root,
      configFile: false,
      plugins: [
        vinext({
          appDir: root,
          disableAppRouter: true,
          nextConfig: { sassOptions: { loadPaths: [path.join(root, "sass-lib")] } },
        }),
      ],
      logLevel: "silent",
      server: { port: 0 },
    });
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (root) await removeIsolatedFixture(root);
  });

  it("should show a build error", async () => {
    const text = await transformError(server, "/styles/global.scss");
    expect(text).toMatch(CANT_RESOLVE);
    expect(text).toContain(NPROGRESS_NOT_FOUND);
    expect(text).not.toContain("ENOENT");
  });

  it("names a relative request as written", async () => {
    const text = await transformError(server, "/styles/plain.css");
    expect(text).toContain("Module not found: Can't resolve './missing.css'");
    expect(text).not.toContain("ENOENT");
  });

  it("reports a request in a stylesheet another one imports", async () => {
    const text = await transformError(server, "/styles/nested.css");
    expect(text).toContain("Module not found: Can't resolve './missing.css'");
    expect(text).not.toContain("ENOENT");
  });

  it("names a request matching a tsconfig `paths` key as written", async () => {
    const text = await transformError(server, "/styles/aliased.css");
    expect(text).toContain("Module not found: Can't resolve '@/styles/missing.css'");
    expect(text).not.toContain("ENOENT");
  });

  it("still inlines imports that resolve, and leaves an unresolved url() alone", async () => {
    const result = await server.environments.client.transformRequest("/styles/resolves.css");
    expect(result?.code).toContain(".base");
    expect(result?.code).toContain("missing-image.png");
    // `.css` in a query or fragment doesn't make the image a `.css` request.
    expect(result?.code).toContain("missing-image.png?fallback=.css");
    expect(result?.code).toContain("missing-image.png#icon.css");
  });

  it("leaves a Sass `@use` of a .css file on the load paths to Sass", async () => {
    const result = await server.environments.client.transformRequest("/styles/load-path.scss");
    expect(result?.code).toContain(".theme");
  });
});

// Sass also loads from the `SASS_PATH` directories, after Vite's importer.
describe("CSS Import from node_modules (unresolvable), SASS_PATH", () => {
  let root: string;
  let server: ViteDevServer;
  const previousSassPath = process.env.SASS_PATH;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE, "vinext-scss-npm-import-bad-sass-path-");
    process.env.SASS_PATH = path.join(root, "sass-lib");
    server = await createServer({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root, disableAppRouter: true })],
      logLevel: "silent",
      server: { port: 0 },
    });
  }, 60_000);

  afterAll(async () => {
    if (previousSassPath === undefined) delete process.env.SASS_PATH;
    else process.env.SASS_PATH = previousSassPath;
    await server?.close();
    if (root) await removeIsolatedFixture(root);
  });

  it("leaves a Sass `@use` of a .css file on SASS_PATH to Sass", async () => {
    const result = await server.environments.client.transformRequest("/styles/load-path.scss");
    expect(result?.code).toContain(".theme");
  });
});

// `less` isn't a dependency here, so Vite can't compile a `.less` file in a
// test. Vite's Less file manager is the only caller that passes a synthetic
// `<dir>/*` importer; Less then does its own lookup and reports what it can't
// find.
describe("isLeftToPreprocessor", () => {
  const lessImporter = path.join(FIXTURE, "styles", "*");
  const scss = path.join(FIXTURE, "styles", "load-path.scss");
  const css = path.join(FIXTURE, "styles", "plain.css");
  const sassLib = path.join(FIXTURE, "sass-lib");

  it("leaves every request from Vite's Less file manager to Less", () => {
    expect(isLeftToPreprocessor(undefined, "theme.css", lessImporter, {})).toBe(true);
    expect(isLeftToPreprocessor(undefined, "missing.css", lessImporter, {})).toBe(true);
  });

  it("leaves a file on the Sass `loadPaths` to Sass", () => {
    const options = { scss: { loadPaths: [sassLib] } };
    expect(isLeftToPreprocessor(options, "theme.css", scss, {})).toBe(true);
    expect(isLeftToPreprocessor(options, "theme.css?inline", scss, {})).toBe(true);
    expect(isLeftToPreprocessor(options, "missing.css", scss, {})).toBe(false);
  });

  it("reads SASS_PATH only for Sass importers", () => {
    const env = { SASS_PATH: sassLib };
    expect(isLeftToPreprocessor(undefined, "theme.css", scss, env)).toBe(true);
    expect(isLeftToPreprocessor(undefined, "theme.css", scss, {})).toBe(false);
    expect(isLeftToPreprocessor(undefined, "theme.css", css, env)).toBe(false);
  });

  // Sass reads an empty `SASS_PATH` entry as the working directory.
  it("reads an empty SASS_PATH entry as the working directory", () => {
    const fromCwd = path.relative(process.cwd(), path.join(sassLib, "theme.css"));
    for (const SASS_PATH of [path.delimiter, "", `/nonexistent${path.delimiter}`]) {
      expect(isLeftToPreprocessor(undefined, fromCwd, scss, { SASS_PATH })).toBe(true);
    }
    expect(isLeftToPreprocessor(undefined, fromCwd, scss, { SASS_PATH: "/nonexistent" })).toBe(
      false,
    );
  });
});

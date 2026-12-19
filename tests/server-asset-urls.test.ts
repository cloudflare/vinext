/**
 * `vinext:server-asset-urls` only runs in an app with a route or middleware
 * Next.js compiles for the edge runtime, and puts the asset imports it adds
 * after the hashbang and the directive prologue (`"use client"`,
 * `"use server"`), which must stay at the top of the module, and ahead of the
 * module's own code.
 *
 * Nothing at runtime shows a misplaced directive in the fixture route
 * (tests/pages-edge-blob-assets.test.ts covers the runtime behaviour), so this
 * checks the transform's output directly.
 */
import fs from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";
import { parseAst } from "vite";
import { describe, expect, it } from "vite-plus/test";
import { createServerAssetUrlsPlugin } from "../packages/vinext/src/plugins/server-asset-urls.js";
import { createValidFileMatcher } from "../packages/vinext/src/routing/file-matcher.js";
import {
  hasEdgeRuntimeRoutes,
  isEdgeRuntimeSource,
} from "../packages/vinext/src/routing/edge-runtime-routes.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-edge-blob-assets");
// A Pages and App Router app with no edge route or middleware.
const NODE_ONLY_FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-build-outdir");
const MODULE_ID = path.join(FIXTURE_DIR, "pages/api/edge.js");
const ASSET_EXPRESSION = 'new URL("../../src/text-file.txt", import.meta.url)';
const ASSET_IMPORT_RE =
  /^import __vinext_server_asset_0 from ".*\/src\/text-file\.txt\?vinext-server-asset";$/;

function unwrapHook(hook: unknown): Function {
  return typeof hook === "function" ? hook : (hook as { handler: Function }).handler;
}

async function transform(code: string): Promise<string> {
  const plugin: Plugin = createServerAssetUrlsPlugin({
    fetchCacheModule: "/fetch-cache.js",
    hasEdgeRuntimeRoutes: () => true,
  });
  const result = await unwrapHook(plugin.transform).call(
    { resolve: async () => null, environment: undefined },
    code,
    MODULE_ID,
  );
  expect(result).not.toBeNull();
  // The output must still be a valid module.
  parseAst(result.code);
  return result.code;
}

describe("vinext:server-asset-urls import placement", () => {
  it("puts the imports first in a module without a prologue", async () => {
    const lines = (await transform(`export const url = ${ASSET_EXPRESSION};\n`)).split("\n");
    expect(lines[0]).toMatch(ASSET_IMPORT_RE);
    expect(lines[1]).toBe("export const url = new URL(__vinext_server_asset_0);");
  });

  it('keeps a "use client" directive first', async () => {
    const lines = (
      await transform(`"use client";\nexport const url = ${ASSET_EXPRESSION};\n`)
    ).split("\n");
    expect(lines[0]).toBe('"use client";');
    expect(lines[1]).toMatch(ASSET_IMPORT_RE);
  });

  it("keeps the hashbang and every directive of the prologue ahead of the imports", async () => {
    const lines = (
      await transform(
        `#!/usr/bin/env node\n'use strict';\n"use server";\nexport async function action() {\n  return ${ASSET_EXPRESSION};\n}\n`,
      )
    ).split("\n");
    expect(lines.slice(0, 3)).toEqual(["#!/usr/bin/env node", "'use strict';", '"use server";']);
    expect(lines[3]).toMatch(ASSET_IMPORT_RE);
  });

  it("does not treat a string expression after other code as a directive", async () => {
    const lines = (
      await transform(`export const url = ${ASSET_EXPRESSION};\n"use client";\n`)
    ).split("\n");
    expect(lines[0]).toMatch(ASSET_IMPORT_RE);
  });
});

// Only the global constructors: as with webpack's `new URL()` handling in
// Next.js's edge compiler, a module's own binding of the name is left alone.
describe("vinext:server-asset-urls global constructors", () => {
  async function transformOrNull(code: string): Promise<string | null> {
    const plugin: Plugin = createServerAssetUrlsPlugin({
      fetchCacheModule: "/fetch-cache.js",
      hasEdgeRuntimeRoutes: () => true,
    });
    const result = await unwrapHook(plugin.transform).call(
      { resolve: async () => null, environment: undefined },
      code,
      MODULE_ID,
    );
    return result?.code ?? null;
  }

  it.each([
    [
      "an imported URL",
      `import { URL } from "./url.js";\nexport const url = ${ASSET_EXPRESSION};\n`,
    ],
    ["a URL class", `class URL {}\nexport const url = ${ASSET_EXPRESSION};\n`],
    ["a URL parameter", `export function make(URL) {\n  return ${ASSET_EXPRESSION};\n}\n`],
  ])("leaves the expression alone with %s in scope", async (_name, code) => {
    expect(await transformOrNull(code)).toBeNull();
  });

  // An identifier spelled with a Unicode escape still names the binding the
  // transform would otherwise generate.
  it("picks a binding prefix no identifier uses, escapes included", async () => {
    const code = await transformOrNull(
      `const __vinext_server_ass\\u0065t_0 = 1;\nexport const url = ${ASSET_EXPRESSION};\n`,
    );
    expect(code).toMatch(/^import ___vinext_server_asset_0 from /);
    expect(code).toContain("export const url = new URL(___vinext_server_asset_0);");
  });

  it("rewrites the global URL next to a shadowed one in another scope", async () => {
    const code = await transformOrNull(
      `function make(URL) {\n  return ${ASSET_EXPRESSION};\n}\nexport const url = ${ASSET_EXPRESSION};\n`,
    );
    expect(code).toContain(`return ${ASSET_EXPRESSION};`);
    expect(code).toContain("export const url = new URL(__vinext_server_asset_0);");
  });

  // Turbopack (`parse_directives` in turbopack-ecmascript/src/analyzer/imports.rs)
  // reads either comment ahead of the first argument; the last one wins.
  it.each([
    ['new URL(/* webpackIgnore: true */ "../../src/text-file.txt", import.meta.url)'],
    ['new URL(/* turbopackIgnore: true */ "../../src/text-file.txt", import.meta.url)'],
    ['new URL(\n  // webpackIgnore: true\n  "../../src/text-file.txt",\n  import.meta.url,\n)'],
    [
      'new URL(/* webpackIgnore: false */ /* turbopackIgnore: true */ "../../src/text-file.txt", import.meta.url)',
    ],
  ])("leaves %s alone", async (expression) => {
    expect(await transformOrNull(`export const url = ${expression};\n`)).toBeNull();
  });

  it.each([
    ['new URL(/* webpackIgnore: false */ "../../src/text-file.txt", import.meta.url)'],
    [
      'new URL(/* turbopackIgnore: true */ /* webpackIgnore: false */ "../../src/text-file.txt", import.meta.url)',
    ],
    ['new URL(/* webpackChunkName: "x" */ "../../src/text-file.txt", import.meta.url)'],
    ['new URL("../../src/text-file.txt", /* webpackIgnore: true */ import.meta.url)'],
  ])("rewrites %s", async (expression) => {
    expect(await transformOrNull(`export const url = ${expression};\n`)).toContain(
      "export const url = new URL(__vinext_server_asset_0);",
    );
  });

  it("skips the entry URL of the global Worker only", async () => {
    expect(
      await transformOrNull(`export const worker = new Worker(${ASSET_EXPRESSION});\n`),
    ).toBeNull();
    const code = await transformOrNull(
      `import { Worker } from "./worker.js";\nexport const worker = new Worker(${ASSET_EXPRESSION});\n`,
    );
    expect(code).toContain("new Worker(new URL(__vinext_server_asset_0))");
  });
});

// The `?vinext-server-asset` query is public: a module can write it after any
// path. Only the files the transform itself resolved become asset modules.
describe("vinext:server-asset-urls asset modules", () => {
  const ASSET_FILE = path.join(FIXTURE_DIR, "src/text-file.txt");

  function hooks() {
    const plugin: Plugin = createServerAssetUrlsPlugin({
      fetchCacheModule: "/fetch-cache.js",
      hasEdgeRuntimeRoutes: () => true,
    });
    const context = {
      resolve: async () => null,
      environment: undefined,
      addWatchFile: () => {},
      error: (message: string) => {
        throw new Error(message);
      },
    };
    return {
      transform: (code: string) => unwrapHook(plugin.transform).call(context, code, MODULE_ID),
      resolveId: (source: string) => unwrapHook(plugin.resolveId).call(context, source, MODULE_ID),
      load: (id: string) => unwrapHook(plugin.load).call(context, id),
    };
  }

  it("serves a file the transform referenced", async () => {
    const plugin = hooks();
    await plugin.transform(`export const url = ${ASSET_EXPRESSION};\n`);
    const id = plugin.resolveId(`${ASSET_FILE}?vinext-server-asset`);
    expect(id).toBe(`\0vinext-server-asset:${ASSET_FILE}`);
    expect(plugin.load(id).code).toContain(fs.readFileSync(ASSET_FILE).toString("base64"));
  });

  it("refuses a file a module names with the query itself", async () => {
    const plugin = hooks();
    await plugin.transform(`export const url = ${ASSET_EXPRESSION};\n`);
    const other = path.join(FIXTURE_DIR, "package.json");
    expect(plugin.resolveId(`${other}?vinext-server-asset`)).toBeNull();
    expect(plugin.resolveId("/etc/passwd?vinext-server-asset")).toBeNull();
    expect(plugin.load(`\0vinext-server-asset:${other}`)).toBeNull();
    expect(plugin.load("\0vinext-server-asset:/etc/passwd")).toBeNull();
  });
});

describe("vinext:server-asset-urls edge gate", () => {
  function appliesTo(hasEdge: boolean, consumer: "server" | "client"): boolean {
    let scans = 0;
    const plugin: Plugin = createServerAssetUrlsPlugin({
      fetchCacheModule: "/fetch-cache.js",
      hasEdgeRuntimeRoutes: () => {
        scans++;
        return hasEdge;
      },
    });
    const applies = (environment: unknown) =>
      (plugin.applyToEnvironment as (environment: unknown) => boolean)(environment);
    const result = applies({ config: { consumer } });
    // Every server environment shares one scan per resolved config.
    applies({ config: { consumer } });
    expect(scans).toBeLessThanOrEqual(1);
    return result;
  }

  it("applies to server environments of an app with edge routes", () => {
    expect(appliesTo(true, "server")).toBe(true);
  });

  it("does not apply at all in an app without edge routes", () => {
    expect(appliesTo(false, "server")).toBe(false);
  });

  it("never applies to the client", () => {
    expect(appliesTo(true, "client")).toBe(false);
  });
});

// Next.js: `runDependingOnPageType` in build/entries.ts, from the runtime
// build/analysis/get-page-static-info.ts reads.
describe("edge runtime detection", () => {
  it.each([
    ["pages", 'export const config = { runtime: "edge" };', true],
    ["pages", "export const config = { runtime: 'experimental-edge' };", true],
    ["pages", 'export const runtime = "edge";', true],
    [
      "pages",
      'export const runtime = "nodejs";\nexport const config = { runtime: "edge" };',
      false,
    ],
    ["pages", 'export const config = { runtime: "nodejs" };', false],
    ["pages", "export default function Page() {}", false],
    ["app", 'export const runtime = "edge";', true],
    ["app", 'export const config = { runtime: "edge" };', false],
    ["middleware", "export function middleware() {}", true],
    ["middleware", 'export const config = { runtime: "nodejs" };', false],
    ["middleware", 'export const runtime = "nodejs";', false],
  ] as const)("%s: %s → %s", (kind, code, expected) => {
    expect(isEdgeRuntimeSource(code, kind)).toBe(expected);
  });

  const fileMatcher = createValidFileMatcher();

  it("finds the edge API route of the fixture app", () => {
    expect(
      hasEdgeRuntimeRoutes({
        pagesDir: path.join(FIXTURE_DIR, "pages"),
        appDir: null,
        middlewarePath: null,
        fileMatcher,
      }),
    ).toBe(true);
  });

  it("finds none in an app without edge routes", () => {
    expect(
      hasEdgeRuntimeRoutes({
        pagesDir: path.join(NODE_ONLY_FIXTURE_DIR, "pages"),
        appDir: path.join(NODE_ONLY_FIXTURE_DIR, "app"),
        middlewarePath: null,
        fileMatcher,
      }),
    ).toBe(false);
  });

  it("finds an edge App Router route", () => {
    expect(
      hasEdgeRuntimeRoutes({
        pagesDir: null,
        appDir: path.resolve(import.meta.dirname, "fixtures/app-basic/app"),
        middlewarePath: null,
        fileMatcher,
      }),
    ).toBe(true);
  });

  // One small app per case, ported from how Next.js assigns a runtime: segment
  // config is read from a segment's files only, private folders aren't routes,
  // a page inherits the nearest layout's runtime unless it sets its own, a
  // route handler doesn't inherit, and some Pages entries always run on Node.js.
  it.each([
    ["app-helper", false, 'a colocated helper exporting runtime = "edge"'],
    ["app-private", false, "an edge page in a private folder"],
    ["app-layout-route-handler", false, "an edge layout over a route handler only"],
    ["app-layout-page", true, "an edge nested layout over a page"],
    ["app-page-override", false, 'an edge layout over a page with runtime = "nodejs"'],
    [
      "app-parallel-slot",
      false,
      'an edge layout over a runtime = "nodejs" page and a slot page without a runtime',
    ],
    ["app-parallel-slot-layout", true, "an edge layout inside a slot, over the slot's page"],
    ["pages-node-only-entries", false, "edge _app, _document, _error, 404 and 500"],
    ["pages-node-only-index-entries", false, "edge _app/index and 404/index"],
    ["pages-declaration-file", false, 'a declaration file declaring runtime = "edge"'],
    ["pages-node-modules-route", true, "an edge page under a route directory named node_modules"],
    ["pages-symlinked-dir", false, "an edge page reached only through a symlinked directory"],
  ])("tests/fixtures/edge-runtime-scan/%s → %s (%s)", (name, expected) => {
    const appRoot = path.resolve(import.meta.dirname, "fixtures/edge-runtime-scan", name);
    const dir = (sub: string) =>
      fs.existsSync(path.join(appRoot, sub)) ? path.join(appRoot, sub) : null;
    expect(
      hasEdgeRuntimeRoutes({
        pagesDir: dir("pages"),
        appDir: dir("app"),
        middlewarePath: null,
        fileMatcher,
      }),
    ).toBe(expected);
  });

  // A layout, page or route in two page extensions: route discovery uses the
  // first in `pageExtensions` order (`findFileWithExts`,
  // `findRouteFileWithExts`), whatever order the directory lists them in.
  it.each([
    ["app-layout-extension-order", ["js", "tsx"], false, "layout.js, without a runtime"],
    ["app-layout-extension-order", ["tsx", "js"], true, 'layout.tsx, with runtime = "edge"'],
    ["app-page-extension-order", ["tsx", "js"], false, "page.tsx, without a runtime"],
    ["app-page-extension-order", ["js", "tsx"], true, 'page.js, with runtime = "edge"'],
    ["pages-extension-order", ["tsx", "js"], false, "index.tsx, without a runtime"],
    ["pages-extension-order", ["js", "tsx"], true, 'index.js, with runtime: "edge"'],
  ])(
    "tests/fixtures/edge-runtime-scan/%s with pageExtensions %j → %s (%s)",
    (name, pageExtensions, expected) => {
      const appRoot = path.resolve(import.meta.dirname, "fixtures/edge-runtime-scan", name);
      const dir = (sub: string) =>
        fs.existsSync(path.join(appRoot, sub)) ? path.join(appRoot, sub) : null;
      expect(
        hasEdgeRuntimeRoutes({
          pagesDir: dir("pages"),
          appDir: dir("app"),
          middlewarePath: null,
          fileMatcher: createValidFileMatcher(pageExtensions),
        }),
      ).toBe(expected);
    },
  );

  // Without a runtime config, a middleware file is edge code; a proxy file,
  // which always runs on Node.js, is not.
  it("never counts a proxy file, which always runs on Node.js", () => {
    const proxyPath = path.resolve(
      import.meta.dirname,
      "fixtures/app-prerender-proxy-redirect/proxy.ts",
    );
    expect(isEdgeRuntimeSource(fs.readFileSync(proxyPath, "utf8"), "middleware")).toBe(true);
    expect(
      hasEdgeRuntimeRoutes({
        pagesDir: null,
        appDir: null,
        middlewarePath: proxyPath,
        fileMatcher,
      }),
    ).toBe(false);
  });
});

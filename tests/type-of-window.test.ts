/**
 * Ported from Next.js: test/e2e/app-dir/typeof-window/typeof-window.test.ts
 * https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/typeof-window/typeof-window.test.ts
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createBuilder, parseAst, parseSync, type ESTree, type Plugin } from "vite";
import vinext from "../packages/vinext/src/index.js";
import { forEachAstChild } from "../packages/vinext/src/plugins/ast-utils.js";
import {
  consumerEnvironmentConditionFilter,
  getImportMetaEnvReplacement,
  getTypeofWindowReplacement,
  mayFoldChangeScannedImports,
  replaceConsumerEnvironmentConditions,
  replaceTypeofWindow,
} from "../packages/vinext/src/plugins/typeof-window.js";
import {
  assertSupportedViteVersion,
  supportsNativeTypeofWindowFolding,
} from "../packages/vinext/src/utils/vite-version.js";

vi.mock("../packages/vinext/src/utils/vite-version.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../packages/vinext/src/utils/vite-version.js")>();
  return { ...actual, assertSupportedViteVersion: vi.fn(actual.assertSupportedViteVersion) };
});

const temporaryDirectories: string[] = [];

function getScanTransform(plugins: readonly Plugin[]) {
  const plugin = plugins.find((candidate) => candidate.name === "vinext:typeof-window-scan");
  if (!plugin?.transform || typeof plugin.transform === "function") {
    throw new Error("vinext:typeof-window-scan transform hook not found");
  }
  const { handler } = plugin.transform;
  return function (this: ThisParameterType<typeof handler>, code: string, id: string) {
    return handler.call(this, code, id, { moduleType: "js", rawId: id, attributes: {} });
  };
}

// Models plugin-rsc's scan-strip, which reduces a module to its static imports,
// dynamic imports with a static specifier, and import.meta.glob calls.
function scannedImports(code: string): string[] {
  const specifiers: string[] = [];
  function visit(node: ESTree.Node): void {
    if (
      node.type === "ImportDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      (node.type === "ExportNamedDeclaration" && node.source)
    ) {
      specifiers.push(String(node.source?.value));
    } else if (node.type === "ImportExpression") {
      if (node.source.type === "Literal") specifiers.push(String(node.source.value));
      if (node.source.type === "TemplateLiteral" && node.source.expressions.length === 0) {
        specifiers.push(String(node.source.quasis[0].value.cooked));
      }
    } else if (
      node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      node.callee.object.type === "MetaProperty" &&
      node.callee.property.type === "Identifier" &&
      node.callee.property.name === "glob"
    ) {
      specifiers.push(code.slice(node.start, node.end));
    }
    forEachAstChild(node, visit);
  }
  visit(parseAst(code));
  return specifiers;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("typeof window compilation", () => {
  it("configures the installed Vite typeof window folding strategy", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-typeof-window-define-"));
    temporaryDirectories.push(root);
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: "silent",
      environments: {
        server: { consumer: "server" },
      },
      plugins: [vinext({ react: false, rsc: false })],
    });

    const vitePackage = (await import("vite/package.json", { with: { type: "json" } })).default;
    const viteVersion = vitePackage.bundledVersions?.vite ?? (await import("vite")).version;
    const usesNativeFolding = supportsNativeTypeofWindowFolding(
      viteVersion,
      vitePackage.bundledVersions?.rolldown,
    );

    expect(builder.environments.client?.config.define?.["typeof window"]).toBe(
      usesNativeFolding ? '"object"' : undefined,
    );
    expect(builder.environments.server?.config.define?.["typeof window"]).toBe(
      usesNativeFolding ? '"undefined"' : undefined,
    );
  });

  it("filters unrelated process references before invoking JavaScript", () => {
    const lineContinuation = 'process["brow' + "\\" + '\nser"]';
    const identityEscape = String.raw`process["brow\ser"]`;
    expect(consumerEnvironmentConditionFilter.test("process.env.NODE_ENV")).toBe(false);
    expect(consumerEnvironmentConditionFilter.test("process /* comment */ . browser")).toBe(true);
    expect(consumerEnvironmentConditionFilter.test("process. /* comment */ browser")).toBe(true);
    expect(consumerEnvironmentConditionFilter.test('process["browser"]')).toBe(true);
    expect(consumerEnvironmentConditionFilter.test('process?.["browser"]')).toBe(true);
    expect(consumerEnvironmentConditionFilter.test('process?. ["browser"]')).toBe(true);
    expect(consumerEnvironmentConditionFilter.test('process?. [("browser")]')).toBe(true);
    expect(consumerEnvironmentConditionFilter.test("(process).browser")).toBe(true);
    expect(consumerEnvironmentConditionFilter.test("browser && process.browser")).toBe(true);
    expect(consumerEnvironmentConditionFilter.test("process.brow\\u0073er")).toBe(true);
    expect(consumerEnvironmentConditionFilter.test("proce\\u0073s.browser")).toBe(true);
    expect(consumerEnvironmentConditionFilter.test(lineContinuation)).toBe(true);
    expect(consumerEnvironmentConditionFilter.test(identityEscape)).toBe(true);
    expect(
      consumerEnvironmentConditionFilter.test("const process = {}; const browser = true"),
    ).toBe(false);
  });

  it("folds computed process.browser escape and optional-chain spellings", () => {
    for (const member of [
      'process["brow' + "\\" + '\nser"]',
      String.raw`process["brow\ser"]`,
      'process?. [("browser")]',
    ]) {
      const result = replaceConsumerEnvironmentConditions(`if (${member}) import("browser-only")`, {
        processBrowser: false,
        pruneUnreachableImports: true,
      });

      expect(result?.code, member).not.toContain("browser-only");
    }
  });

  it("filters large one-sided sources in linear time", () => {
    const sources = [
      "process.env.NODE_ENV; ".repeat(40_000),
      "browser; ".repeat(100_000),
      `process${" ".repeat(1_000_000)}`,
      `process["${"a".repeat(1_000_000)}`,
    ];
    const start = performance.now();
    const matches = sources.map((source) => consumerEnvironmentConditionFilter.test(source));
    const elapsed = performance.now() - start;

    expect(matches).toEqual([false, false, false, false]);
    expect(elapsed).toBeLessThan(500);
  });

  it("uses native folding only from the stable Vite 8.1.4 release", () => {
    expect(supportsNativeTypeofWindowFolding("8.1.3")).toBe(false);
    expect(supportsNativeTypeofWindowFolding("8.1.4-beta.1")).toBe(false);
    expect(supportsNativeTypeofWindowFolding("8.1.4")).toBe(true);
    expect(supportsNativeTypeofWindowFolding("8.1.4+build.1")).toBe(true);
    expect(supportsNativeTypeofWindowFolding("8.2.0-beta.1")).toBe(true);
    expect(supportsNativeTypeofWindowFolding("9.0.0-beta.1")).toBe(true);
    expect(supportsNativeTypeofWindowFolding("8.1.2", "1.1.3")).toBe(false);
    expect(supportsNativeTypeofWindowFolding("8.1.2", "1.1.4-beta.1")).toBe(false);
    expect(supportsNativeTypeofWindowFolding("8.1.2", "1.1.4")).toBe(true);
    expect(supportsNativeTypeofWindowFolding("8.2.0", "1.1.3")).toBe(false);
  });

  it("skips custom scan folding for modules in the Vite cache directory", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-typeof-window-cache-"));
    temporaryDirectories.push(root);
    const cacheDir = path.join(root, ".vite-cache[custom]");
    const builder = await createBuilder({
      root,
      cacheDir,
      configFile: false,
      logLevel: "silent",
      plugins: [vinext({ react: false, rsc: false })],
    });
    const transform = getScanTransform(builder.config.plugins);
    const context = {
      environment: {
        config: {
          build: { write: false },
          cacheDir,
          consumer: "server",
        },
      },
    };
    const source = `if (typeof window !== "undefined") import("browser-only")`;
    const appPageId = path.join(root, "app/page.js");

    expect(
      await transform.call(context as never, source, path.join(cacheDir, "deps_ssr/react.js")),
    ).toBeNull();
    const cachedServerResult = await transform.call(context as never, source, appPageId);
    expect(cachedServerResult).not.toBeNull();
    expect(await transform.call(context as never, source, appPageId)).toBe(cachedServerResult);

    const clientContext = {
      environment: {
        config: {
          ...context.environment.config,
          consumer: "client",
        },
      },
    };
    const clientResult = await transform.call(clientContext as never, source, appPageId);
    expect(clientResult).not.toBe(cachedServerResult);
    expect(await transform.call(clientContext as never, source, appPageId)).toBe(clientResult);
    expect(clientResult).toMatchObject({ code: expect.stringContaining("browser-only") });
    expect(
      await transform.call(context as never, `${source}\nconsole.log("changed")`, appPageId),
    ).not.toBe(cachedServerResult);
  });

  it.each([true, false])(
    "skips the scan fold for modules without dynamic imports or import.meta only with native folding (%s)",
    async (nativeFolding) => {
      vi.mocked(assertSupportedViteVersion).mockReturnValueOnce({
        supportsNativeTypeofWindowFolding: nativeFolding,
        supportsTopLevelTsconfig: true,
        supportsQueryStylesheetPreload: true,
      });
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-typeof-window-scan-gate-"));
      temporaryDirectories.push(root);
      const builder = await createBuilder({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [vinext({ react: false, rsc: false })],
      });
      const transform = getScanTransform(builder.config.plugins);
      const environmentConfig = {
        build: { write: false },
        cacheDir: path.join(root, ".vite"),
        consumer: "server",
        isBundled: true,
      };
      const context = { environment: { config: environmentConfig } };
      const appPageId = path.join(root, "app/page.js");

      expect(
        await transform.call(
          context as never,
          `import helper from "helper"; if (typeof window !== "undefined") helper()`,
          appPageId,
        ),
      ).toEqual(
        nativeFolding
          ? null
          : expect.objectContaining({ code: expect.not.stringContaining("helper()") }),
      );
      expect(
        await transform.call(
          context as never,
          `if (process.browser) console.log(import.meta.url)`,
          appPageId,
        ),
      ).toEqual(
        nativeFolding
          ? null
          : expect.objectContaining({ code: expect.not.stringContaining("console") }),
      );
      expect(
        await transform.call(
          context as never,
          `if (process.browser) import.meta.glob("./browser/*.js")`,
          appPageId,
        ),
      ).toMatchObject({ code: expect.not.stringContaining("import.meta.glob") });
      expect(
        await transform.call(
          context as never,
          `if (typeof window !== "undefined") import.source("./browser.wasm")`,
          appPageId,
        ),
      ).toMatchObject({ code: expect.not.stringContaining("browser.wasm") });

      // Vite's define transform skips unbundled client environments, and a
      // gated result cached by a bundled client must not be reused there.
      const clientConfig = { ...environmentConfig, consumer: "client" };
      const bundledClientContext = { environment: { config: clientConfig } };
      const unbundledClientContext = {
        environment: { config: { ...clientConfig, isBundled: false } },
      };
      const serverOnlySource = `if (!process.browser) { serverOnly(); console.log(import.meta.url) }`;
      expect(
        await transform.call(bundledClientContext as never, serverOnlySource, appPageId),
      ).toEqual(
        nativeFolding
          ? null
          : expect.objectContaining({ code: expect.not.stringContaining("serverOnly") }),
      );
      expect(
        await transform.call(unbundledClientContext as never, serverOnlySource, appPageId),
      ).toMatchObject({ code: expect.not.stringContaining("serverOnly") });
    },
  );

  it("only folds references to the global window binding", () => {
    const source = `
if (typeof window !== "undefined") globalBrowserOnly()
function check(window) {
  if (typeof window !== "undefined") localWindowOnly()
}
function hoisted() {
  console.log(typeof window)
  if (false) var window
}
{
  const window = {}
  console.log(typeof window)
}
export function exported(window) {
  return typeof window
}
const WindowClass = class window {
  check() { return typeof window }
}
switch (value) {
  case 1:
    const window = {}
    console.log(typeof window)
}`;

    const result = replaceTypeofWindow(source, "undefined");

    expect(result?.code).toContain(";");
    expect(result?.code).toContain('if (typeof window !== "undefined") localWindowOnly()');
    expect(result?.code.match(/typeof window/g)).toHaveLength(6);
  });

  it("removes process.browser imports before server dependency analysis", () => {
    const result = replaceConsumerEnvironmentConditions(
      `if (process.browser) import("browser-only")
if (process.browser && enabled) import("compound-browser-only")
if (enabled && process.browser) import("reversed-browser-only")
if (process?.browser) import("optional-browser-only")
if (process["browser"]) import("computed-browser-only")
if (process.brow\\u0073er) import("escaped-property-browser-only")
if (process["brow\\u0073er"]) import("escaped-computed-browser-only")
if (proce\\u0073s.browser) import("escaped-process-browser-only")
if (process?.["browser"]) import("optional-computed-browser-only")
if (process /* comment */ . browser) import("commented-browser-only")
if (!process.browser) serverOnly()
process.browser && enabled && import("also-browser-only")
import("preserved-effect") && process.browser && import("effect-browser-only")
if ((function () {}) && process.browser) import("anonymous-effect-browser-only")
if (effect() && process.browser) primary(); else if (process.browser) import("nested-browser-only")
const nested = effect() && process.browser ? primary() : process.browser ? import("nested-expression-browser-only") : fallback()
const selected = process.browser === false ? "server" : "browser"`,
      { processBrowser: false, pruneUnreachableImports: true },
    );

    expect(result?.code).not.toContain("browser-only");
    expect(result?.code).not.toContain("compound-browser-only");
    expect(result?.code).not.toContain("reversed-browser-only");
    expect(result?.code).not.toContain("optional-browser-only");
    expect(result?.code).not.toContain("computed-browser-only");
    expect(result?.code).not.toContain("escaped-property-browser-only");
    expect(result?.code).not.toContain("escaped-computed-browser-only");
    expect(result?.code).not.toContain("escaped-process-browser-only");
    expect(result?.code).not.toContain("optional-computed-browser-only");
    expect(result?.code).not.toContain("commented-browser-only");
    expect(result?.code).not.toContain("effect-browser-only");
    expect(result?.code).not.toContain("anonymous-effect-browser-only");
    expect(result?.code).not.toContain("nested-browser-only");
    expect(result?.code).not.toContain("nested-expression-browser-only");
    expect(result?.code).toContain('import("preserved-effect")');
    expect(result?.code).toContain("function () {}");
    expect(result?.code).toContain("fallback()");
    expect(() => parseAst(result?.code ?? "")).not.toThrow();
    expect(result?.code).not.toContain("also-browser-only");
    expect(result?.code).toContain("serverOnly()");
    expect(result?.code).toContain('const selected = ("server")');
    expect(result?.code).not.toContain("process.browser");
  });

  it("preserves logical operand values outside import analysis", () => {
    const source = `const falsy = value && typeof window === "object";
const truthy = value || typeof window === "undefined";`;
    const result = replaceTypeofWindow(source, "undefined");

    expect(result?.code).toContain('value && "undefined" === "object"');
    expect(result?.code).toContain('value || "undefined" === "undefined"');
  });

  it("skips unrelated process references during import analysis", () => {
    expect(
      replaceConsumerEnvironmentConditions(
        `console.log(process.env.NODE_ENV)`,
        { processBrowser: false, pruneUnreachableImports: true },
        "example.js",
      ),
    ).toBeNull();
  });

  it("skips the import-scan fold when it cannot change scanned imports", () => {
    const scan = {
      typeofWindow: "undefined",
      processBrowser: false,
      pruneUnreachableImports: true,
    } as const;
    const unobservable = [
      `if (typeof window !== "undefined") browserOnly()`,
      `import helper from "helper"; if (process.browser) helper()`,
      `if (typeof window !== "undefined") console.log(import.meta.url, import.meta.env.MODE)`,
      `const label = "héllo 😀"; if (process.browser) console.log(label, import.meta.url)`,
    ];
    for (const source of unobservable) {
      const folded = replaceConsumerEnvironmentConditions(source, scan);
      expect(folded).not.toBeNull();
      expect(scannedImports(folded!.code)).toEqual(scannedImports(source));
      expect(
        replaceConsumerEnvironmentConditions(source, { ...scan, onlyIfScannedImportsChange: true }),
      ).toBeNull();
    }

    const observable = [
      `if (typeof window !== "undefined") import("double-quoted")`,
      `if (typeof window !== "undefined") import('single-quoted')`,
      "if (typeof window !== 'undefined') import(`template`)",
      `if (process.browser) import(/* chunk */ "commented")`,
      `if (typeof window !== "undefined") import.meta.glob("./browser/*.js")`,
      `console.log(import.meta.url); if (process.browser) import.meta.glob("./browser/*.js")`,
      `const label = "héllo 😀"; if (typeof window !== "undefined") import("after-unicode")`,
      `if (typeof window !== "undefined") import.source("./browser.wasm")`,
      `if (process.browser) import.defer("./browser.js")`,
      `if (typeof window !== "undefined") import./* phase */ source("./browser.wasm")`,
      `import(typeof window)`,
      `import.source(typeof window)`,
      `if (typeof window === "undefined") import(typeof/* comment */window)`,
    ];
    for (const source of observable) {
      const folded = replaceConsumerEnvironmentConditions(source, scan);
      expect(scannedImports(folded!.code)).not.toEqual(scannedImports(source));
      expect(
        replaceConsumerEnvironmentConditions(source, { ...scan, onlyIfScannedImportsChange: true }),
      ).toEqual(folded);
    }

    // Unstripped TypeScript import types are absent from the module record but
    // visible to plugin-rsc's scan lexer.
    const typeImport = `if (process.browser) { type T = import("browser-only").T }`;
    const foldedTypeImport = replaceConsumerEnvironmentConditions(typeImport, scan, "file.cts");
    expect(foldedTypeImport?.code).not.toContain("browser-only");
    expect(
      replaceConsumerEnvironmentConditions(
        typeImport,
        { ...scan, onlyIfScannedImportsChange: true },
        "file.cts",
      ),
    ).toEqual(foldedTypeImport);
  });

  it("prefilters import-scan folds to dynamic, phase import and import.meta syntax", () => {
    expect(mayFoldChangeScannedImports(`import("browser-only")`)).toBe(true);
    expect(mayFoldChangeScannedImports(`import /* chunk */ ("browser-only")`)).toBe(true);
    expect(mayFoldChangeScannedImports(`import.meta.glob("./*.js")`)).toBe(true);
    expect(mayFoldChangeScannedImports(`import . meta . glob("./*.js")`)).toBe(true);
    expect(mayFoldChangeScannedImports(`import.source("./module.wasm")`)).toBe(true);
    expect(mayFoldChangeScannedImports(`import . defer("./module.js")`)).toBe(true);
    expect(mayFoldChangeScannedImports(`import./**/source("./module.wasm")`)).toBe(true);
    expect(
      mayFoldChangeScannedImports(
        `import helper from "helper"; export * from "shared"; if (typeof window !== "undefined") helper()`,
      ),
    ).toBe(false);
    expect(mayFoldChangeScannedImports(`const important = typeof window`)).toBe(false);
  });

  it("preserves locally bound process.browser references", () => {
    const result = replaceConsumerEnvironmentConditions(
      `if (process.browser) globalBrowserOnly()
function check(process) {
  if (process.browser) localBrowserOnly()
}
{
  const process = { browser: true }
  console.log(process.browser)
}`,
      { processBrowser: false },
    );

    expect(result?.code).not.toContain("globalBrowserOnly");
    expect(result?.code).toContain("if (process.browser) localBrowserOnly()");
    expect(result?.code).toContain("console.log(process.browser)");
  });

  // Ported from Next.js: test/e2e/instrumentation-hook/instrumentation-hook.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/instrumentation-hook/instrumentation-hook.test.ts
  // Every fixture's register() ends in `else { await require('this should fail') }`.
  it("folds process.env.NEXT_RUNTIME comparisons before require() hoisting", () => {
    const source = `export async function register() {
  if (process.env.NEXT_RUNTIME === 'edge') {
    console.log('edge')
  } else if (process.env['NEXT_RUNTIME'] == 'nodejs') {
    console.log('nodejs')
  } else {
    await require('this should fail')
  }
  const kind = process.env?.NEXT_RUNTIME !== '' ? 'server' : require('client-only-dep')
}`;

    const server = replaceConsumerEnvironmentConditions(source, { nextRuntime: "nodejs" });
    expect(server?.code).toContain("console.log('nodejs')");
    expect(server?.code).toContain("'server'");
    expect(server?.code).not.toContain("console.log('edge')");
    expect(server?.code).not.toContain("this should fail");
    expect(server?.code).not.toContain("client-only-dep");

    const client = replaceConsumerEnvironmentConditions(source, { nextRuntime: "" });
    expect(client?.code).toContain("client-only-dep");
    expect(client?.code).not.toContain("console.log('nodejs')");
    expect(client?.code).toContain("this should fail");
  });

  it("folds negated and bare NEXT_RUNTIME conditions", () => {
    const source = `if (!(process.env.NEXT_RUNTIME === "nodejs")) require("not-nodejs-dep")
if (process.env.NEXT_RUNTIME) server(); else require("client-dep")
if (!process.env.NEXT_RUNTIME) require("no-runtime-dep")`;

    const server = replaceConsumerEnvironmentConditions(source, { nextRuntime: "nodejs" });
    expect(server?.code).not.toContain("not-nodejs-dep");
    expect(server?.code).not.toContain("client-dep");
    expect(server?.code).not.toContain("no-runtime-dep");
    expect(server?.code).toContain("server()");

    const client = replaceConsumerEnvironmentConditions(source, { nextRuntime: "" });
    expect(client?.code).toContain("not-nodejs-dep");
    expect(client?.code).toContain("client-dep");
    expect(client?.code).toContain("no-runtime-dep");
    expect(client?.code).not.toContain("server()");
  });

  it("keeps bare NEXT_RUNTIME reads whose value is used", () => {
    const source = `const runtime = process.env.NEXT_RUNTIME ?? "fallback"
const name = process.env.NEXT_RUNTIME || "none"
const either = process.env.NEXT_RUNTIME && "set"`;

    for (const nextRuntime of ["nodejs", ""]) {
      const result = replaceConsumerEnvironmentConditions(source, { nextRuntime });
      expect(result?.code ?? source).toBe(source);
    }
  });

  it("folds NEXT_RUNTIME conditions composed with boolean literals", () => {
    const source = `if (process.env.NEXT_RUNTIME === "nodejs" && true) server(); else require("not-nodejs-dep")
if (false || process.env.NEXT_RUNTIME === "edge") require("edge-dep")
const literalOnly = true && false`;

    const server = replaceConsumerEnvironmentConditions(source, { nextRuntime: "nodejs" });
    expect(server?.code).toContain("server()");
    expect(server?.code).not.toContain("not-nodejs-dep");
    expect(server?.code).not.toContain("edge-dep");
    expect(server?.code).toContain("const literalOnly = true && false");
  });

  it("keeps the var bindings a discarded NEXT_RUNTIME branch hoists", () => {
    // After DefinePlugin replacement the edge branch never runs, so edgeOnly
    // is declared but undefined.
    const source = `function main(server) {
  if (process.env.NEXT_RUNTIME === "edge") { var edgeOnly = 1; var [a, { b }] = [2, {}] }
  if (process.env.NEXT_RUNTIME === "edge") var unbraced = 1
  if (process.env.NEXT_RUNTIME === "nodejs") server(); else { var nodejsElse = 1 }
  return [typeof edgeOnly, a, b, unbraced, nodejsElse, server()]
}`;

    const server = replaceConsumerEnvironmentConditions(source, { nextRuntime: "nodejs" });
    expect(server?.code).not.toContain("= 1");
    const main = vm.runInNewContext(`${server!.code}\nmain`) as (server: () => string) => unknown;
    expect(main(() => "server")).toEqual([
      "undefined",
      undefined,
      undefined,
      undefined,
      undefined,
      "server",
    ]);
  });

  it("keeps a selected NEXT_RUNTIME statement out of the directive prologue", () => {
    const source = `function sloppy() { if (process.env.NEXT_RUNTIME === "nodejs") "use strict"; return this }`;

    const server = replaceConsumerEnvironmentConditions(source, { nextRuntime: "nodejs" });
    expect(server?.code).not.toContain("process.env");
    const context = vm.createContext();
    const sloppy = vm.runInContext(`${server!.code}\nsloppy`, context) as () => unknown;
    // Still sloppy: `this` is the global object, not undefined.
    expect(sloppy.call(undefined)).toBe(vm.runInContext("globalThis", context));
  });

  it("preserves NEXT_RUNTIME reads on locally bound process", () => {
    const result = replaceConsumerEnvironmentConditions(
      `function check(process) {
  if (process.env.NEXT_RUNTIME === "edge") require("local-edge")
}
if (process.env.NEXT_RUNTIME === "edge") require("global-edge")`,
      { nextRuntime: "nodejs" },
    );

    expect(result?.code).toContain('require("local-edge")');
    expect(result?.code).not.toContain("global-edge");
  });

  it("folds NEXT_RUNTIME before vite-plugin-commonjs hoists require() calls", async () => {
    const plugins = (vinext() as Plugin[]).flat(Infinity) as Plugin[];
    const foldIndex = plugins.findIndex((plugin) => plugin?.name === "vinext:next-runtime-fold");
    const commonjsIndex = plugins.findIndex((plugin) => plugin?.name === "vite-plugin-commonjs");
    expect(foldIndex).toBeGreaterThanOrEqual(0);
    expect(commonjsIndex).toBeGreaterThan(foldIndex);
    const fold = plugins[foldIndex];
    expect(fold.enforce).toBe("pre");

    const handler = (fold.transform as { handler: unknown }).handler as (
      this: unknown,
      code: string,
      id: string,
    ) => { code: string } | null;
    const source = `if (process.env.NEXT_RUNTIME === "nodejs") server(); else require("edge-only")`;
    const run = (consumer: "client" | "server") =>
      handler.call(
        { environment: { name: consumer === "client" ? "client" : "ssr", config: { consumer } } },
        source,
        "/app/instrumentation.ts",
      );

    expect(run("server")?.code).not.toContain("edge-only");
    expect(run("client")?.code).toContain("edge-only");
    expect(run("client")?.code).not.toContain("server()");
  });

  // Ported from Next.js: test/e2e/import-meta-env/app/page.tsx
  // https://github.com/vercel/next.js/blob/canary/test/e2e/import-meta-env/app/page.tsx
  // Turbopack folds these keys in turbopack-ecmascript analyzer/well_known/mod.rs.
  const productionServerEnv = {
    DEV: false,
    PROD: true,
    MODE: "production",
    BASE_URL: "/",
    SSR: true,
  };
  const developmentClientEnv = {
    DEV: true,
    PROD: false,
    MODE: "development",
    BASE_URL: "/docs/",
    SSR: false,
  };

  it("folds import.meta.env conditions before require() hoisting", () => {
    const source = `if (!import.meta.env.SSR) {
  require('this-server-only-package-does-not-exist')
}
if (import.meta.env.DEV && import.meta.env.PROD) {
  require('this-impossible-package-does-not-exist')
}
const page = import.meta.env['MODE'] === 'production' ? 'prod' : require('dev-only-dep')
if (import.meta.env?.BASE_URL !== '/docs/') base(); else require('docs-only-dep')`;

    const server = replaceConsumerEnvironmentConditions(source, {
      importMetaEnv: productionServerEnv,
    });
    expect(server?.code).not.toContain("this-server-only-package-does-not-exist");
    expect(server?.code).not.toContain("this-impossible-package-does-not-exist");
    expect(server?.code).not.toContain("dev-only-dep");
    expect(server?.code).not.toContain("docs-only-dep");
    expect(server?.code).toContain("'prod'");
    expect(server?.code).toContain("base()");

    const client = replaceConsumerEnvironmentConditions(source, {
      importMetaEnv: developmentClientEnv,
    });
    expect(client?.code).toContain("this-server-only-package-does-not-exist");
    expect(client?.code).not.toContain("this-impossible-package-does-not-exist");
    expect(client?.code).toContain("dev-only-dep");
    expect(client?.code).not.toContain("'prod'");
    expect(client?.code).toContain("docs-only-dep");
    expect(client?.code).not.toContain("base()");
  });

  it("folds boolean import.meta.env reads in value positions and keeps string reads", () => {
    const source = `const devTools = import.meta.env.DEV && require("dev-tools")
const mode = import.meta.env.MODE || "fallback"
const base = import.meta.env.BASE_URL && "set"
const custom = import.meta.env.VITE_FLAG ? require("flagged") : null
const loose = import.meta.env.DEV == "false" ? require("coerced") : null`;

    const result = replaceConsumerEnvironmentConditions(source, {
      importMetaEnv: productionServerEnv,
    });
    expect(result?.code).toContain("const devTools = false");
    expect(result?.code).not.toContain("dev-tools");
    expect(result?.code).toContain('const mode = import.meta.env.MODE || "fallback"');
    expect(result?.code).toContain('const base = import.meta.env.BASE_URL && "set"');
    // Keys Turbopack doesn't fold, and comparisons that would coerce, stay.
    expect(result?.code).toContain('require("flagged")');
    expect(result?.code).toContain('require("coerced")');
  });

  // Turbopack's `is_truthy` (analyzer/jsvalue/predicates.rs) makes an `&&`
  // falsy when any operand is, and an `||` truthy when any operand is.
  it("folds import.meta.env on either side of && and || in tests", () => {
    const source = `if (enabled && import.meta.env.DEV) require("reversed-and")
if (track() && !import.meta.env.SSR) { require("effectful-and") }
const tools = enabled && import.meta.env.DEV ? require("reversed-ternary") : null
if (enabled || import.meta.env.PROD) server(); else require("reversed-or")
if (track() || import.meta.env.SSR) server(); else require("effectful-or")`;
    const result = replaceConsumerEnvironmentConditions(source, {
      importMetaEnv: productionServerEnv,
      pruneUnreachableTests: true,
    });
    for (const dep of [
      "reversed-and",
      "effectful-and",
      "reversed-ternary",
      "reversed-or",
      "effectful-or",
    ]) {
      expect(result?.code).not.toContain(dep);
    }
    // The unknown left operands still run.
    expect(result?.code).toContain("{ (enabled); }");
    expect(result?.code).toContain("{ (track()); }");
    expect(result?.code).toContain("const tools = ((enabled), (null))");
    expect(result?.code).toContain("{ (enabled); server(); }");
    expect(result?.code).toContain("{ (track()); server(); }");

    // Without the option, only a known left operand decides.
    const unpruned = replaceConsumerEnvironmentConditions(source, {
      importMetaEnv: productionServerEnv,
    });
    expect(unpruned?.code ?? source).toContain('require("reversed-and")');
  });

  it("keeps the value of && and || outside tests, and ?? with a kept operand", () => {
    const source = `const value = enabled && import.meta.env.DEV
const other = enabled || import.meta.env.PROD
if ((enabled && import.meta.env.DEV) ?? fallback) require("nullish-dep")`;
    const result = replaceConsumerEnvironmentConditions(source, {
      importMetaEnv: productionServerEnv,
      pruneUnreachableTests: true,
    });
    // `enabled && false` is `enabled` when it is falsy, so the value stays, and
    // `(enabled && false) ?? fallback` is `fallback` when `enabled` is nullish.
    expect(result?.code ?? source).toBe(source);
  });

  // A conditional applies GetValue to its arm, so a folded arm must not become
  // a reference that `delete` or a call can see.
  it("keeps a folded conditional arm a value, not a reference", () => {
    const source = `delete (import.meta.env.PROD ? obj.x : 0)
const value = (import.meta.env.PROD ? obj.method : fallback)()
const name = import.meta.env.PROD ? local : other`;
    const result = replaceConsumerEnvironmentConditions(source, {
      importMetaEnv: productionServerEnv,
    });
    expect(result?.code).toContain("delete ((0, obj.x))");
    expect(result?.code).toContain("const value = ((0, obj.method))()");
    expect(result?.code).toContain("const name = (0, local)");

    // Type erasure removes `as` and `!`, so a wrapped member is a reference too.
    const typed = replaceConsumerEnvironmentConditions(
      `const a = (import.meta.env.PROD ? (obj.method as () => unknown) : fallback)()
const b = (import.meta.env.PROD ? obj.method! : fallback)()`,
      { importMetaEnv: productionServerEnv },
      "/app/page.ts",
    );
    expect(typed?.code).toContain("const a = ((0, obj.method as () => unknown))()");
    expect(typed?.code).toContain("const b = ((0, obj.method!))()");
  });

  it("keeps both closing parentheses of folded nested ternaries", () => {
    const source = `const a = import.meta.env.DEV ? z : import.meta.env.PROD ? obj.y : x
const b = import.meta.env.PROD ? (import.meta.env.DEV ? z : y) : x
const c = typeof window !== "undefined" ? z : typeof window === "undefined" ? y : x`;
    const result = replaceConsumerEnvironmentConditions(source, {
      importMetaEnv: productionServerEnv,
      typeofWindow: "undefined",
    });
    expect(result?.code).toContain("const a = ((0, obj.y))");
    expect(result?.code).toContain("const b = ((0, y))");
    expect(result?.code).toContain("const c = ((0, y))");
    expect(parseSync("x.js", result!.code).errors).toEqual([]);
  });

  it("keeps the opening parentheses of a selected nested ternary that keeps an operand", () => {
    const source = `const out = import.meta.env.PROD ? (track() && import.meta.env.DEV ? yes() : no()) : fallback()
const out2 = import.meta.env.DEV ? fallback() : track() && import.meta.env.DEV ? yes() : no()`;
    const result = replaceConsumerEnvironmentConditions(source, {
      importMetaEnv: productionServerEnv,
      pruneUnreachableTests: true,
    });
    expect(parseSync("x.js", result!.code).errors).toEqual([]);
    expect(result?.code).toContain("const out = (((track()), (no())))");
    expect(result?.code).toContain("const out2 = (((track()), (no())))");
    expect(result?.code).not.toContain("yes()");
    expect(result?.code).not.toContain("fallback()");
  });

  // `const f = c ? function () {} : 0` leaves `f.name` empty: a conditional is
  // not an anonymous function definition, so it gets no inferred name.
  it("keeps a folded anonymous function or class arm unnamed", () => {
    const source = `const fn = import.meta.env.PROD ? function () {} : null
const arrow = import.meta.env.PROD ? () => {} : null
const Klass = import.meta.env.PROD ? class {} : null
const named = import.meta.env.PROD ? function named() {} : null`;
    const result = replaceConsumerEnvironmentConditions(source, {
      importMetaEnv: productionServerEnv,
    });
    expect(result?.code).toContain("const fn = (0, function () {})");
    expect(result?.code).toContain("const arrow = (0, () => {})");
    expect(result?.code).toContain("const Klass = (0, class {})");
    expect(result?.code).toContain("const named = (function named() {})");
    const names = vm.runInNewContext(`${result!.code};
[fn.name, arrow.name, Klass.name, named.name].join(",")`);
    expect(names).toBe(",,,named");

    // Type erasure removes `as`, so a wrapped anonymous arm would be named too.
    const typed = replaceConsumerEnvironmentConditions(
      `const fn = import.meta.env.PROD ? (function () {} as () => void) : null`,
      { importMetaEnv: productionServerEnv },
      "/app/page.ts",
    );
    expect(typed?.code).toContain("const fn = (0, function () {} as () => void)");
  });

  it("folds nothing when the user defines import.meta itself", () => {
    const env = { BASE_URL: "/", MODE: "development", DEV: true, PROD: false };
    const define = { "import.meta": "({ env: { DEV: false } })" };
    expect(getImportMetaEnvReplacement({ config: { consumer: "server", env, define } })).toEqual(
      {},
    );
    expect(
      getImportMetaEnvReplacement({ config: { consumer: "server", env, define, isBundled: true } }),
    ).toEqual({});
  });

  it("leaves import.meta.env keys out of the replacement unfolded", () => {
    const source = `if (!import.meta.env.SSR) require("client-only-dep")`;
    const result = replaceConsumerEnvironmentConditions(source, {
      importMetaEnv: { DEV: false },
    });
    expect(result?.code ?? source).toBe(source);
  });

  it("reads import.meta.env values from the environment as Vite's define does", () => {
    const env = { BASE_URL: "/docs/", MODE: "production", DEV: false, PROD: true, VITE_X: "x" };
    expect(getImportMetaEnvReplacement({ config: { consumer: "server", env } })).toEqual({
      importMetaEnv: { DEV: false, PROD: true, MODE: "production", BASE_URL: "/docs/", SSR: true },
    });
    // A user define of the key wins in Vite, so it is not folded.
    expect(
      getImportMetaEnvReplacement({
        config: { consumer: "client", env, define: { "import.meta.env.MODE": '"staging"' } },
      }),
    ).toEqual({ importMetaEnv: { DEV: false, PROD: true, BASE_URL: "/docs/", SSR: false } });
  });

  // Vite's define plugin sets `import.meta.env.SSR` to the consumer after the
  // user's defines, but `import.meta.env["SSR"]` reads the env object, where
  // the user's value wins.
  it("folds a user-defined import.meta.env.SSR from the consumer in its property forms", () => {
    const env = { BASE_URL: "/", MODE: "production", DEV: false, PROD: true };
    const replacement = getImportMetaEnvReplacement({
      config: { consumer: "server", env, define: { "import.meta.env.SSR": "false" } },
    });
    expect(replacement.importMetaEnv?.SSR).toBe(true);

    const source = `if (!import.meta.env.SSR) require("client-only-dep")
if (!import.meta.env?.SSR) require("optional-client-dep")
if (!import.meta.env["SSR"]) require("computed-client-dep")`;
    const result = replaceConsumerEnvironmentConditions(source, replacement);
    expect(result?.code).not.toContain("client-only-dep");
    expect(result?.code).not.toContain("optional-client-dep");
    expect(result?.code).toContain('require("computed-client-dep")');

    // Vite only replaces the spellings its textual prefilter matches. Others
    // read the env object, where the user's value wins.
    const indirect = `if (!(import.meta.env).SSR) require("parenthesized-dep")
if (!import.meta.env /* note */ .SSR) require("commented-dep")
if (!import.meta.env.S\\u0053R) require("escaped-dep")`;
    expect(replaceConsumerEnvironmentConditions(indirect, replacement)?.code ?? indirect).toBe(
      indirect,
    );

    // An unbundled client skips the define plugin, so the injected env object,
    // where the user's value wins, answers every form.
    expect(
      getImportMetaEnvReplacement({
        config: { consumer: "client", env, define: { "import.meta.env.SSR": "true" } },
      }),
    ).toEqual({ importMetaEnv: { DEV: false, PROD: true, MODE: "production", BASE_URL: "/" } });
    // A bundled client gets the consumer's value from the define plugin.
    expect(
      getImportMetaEnvReplacement({
        config: {
          consumer: "client",
          env,
          define: { "import.meta.env.SSR": "true" },
          isBundled: true,
        },
      }),
    ).toMatchObject({ importMetaEnv: { SSR: false }, importMetaEnvPropertyOnly: new Set(["SSR"]) });
  });

  // Vite's define plugin applies a whole-object `import.meta.env` define in
  // unbundled environments, and overwrites it with its own in bundled ones.
  it("folds nothing when an unbundled environment defines the whole import.meta.env", () => {
    const env = { BASE_URL: "/", MODE: "development", DEV: true, PROD: false };
    const define = { "import.meta.env": "({ DEV: false })" };
    expect(getImportMetaEnvReplacement({ config: { consumer: "server", env, define } })).toEqual(
      {},
    );
    const source = `if (!import.meta.env.DEV) sideEffect(); else require("missing")`;
    const unbundled = replaceConsumerEnvironmentConditions(
      source,
      getImportMetaEnvReplacement({ config: { consumer: "server", env, define } }),
    );
    expect(unbundled?.code ?? source).toBe(source);

    const bundled = getImportMetaEnvReplacement({
      config: { consumer: "server", env, define, isBundled: true },
    });
    expect(bundled.importMetaEnv).toMatchObject({ DEV: true, SSR: true });
  });

  it("folds import.meta.env in vinext:next-runtime-fold per environment", () => {
    const plugins = (vinext() as Plugin[]).flat(Infinity) as Plugin[];
    const fold = plugins.find((plugin) => plugin?.name === "vinext:next-runtime-fold")!;
    const transform = fold.transform as {
      filter: { code: RegExp };
      handler: (this: unknown, code: string, id: string) => { code: string } | null;
    };
    const source = `if (!import.meta.env.SSR) require("client-only-dep")
if (enabled && import.meta.env.DEV) require("dev-only-dep")`;
    expect(transform.filter.code.test(source)).toBe(true);
    // `import.meta?.env` is the same read, and Vite's define rewrites it too.
    expect(transform.filter.code.test(`if (!import.meta?.env.SSR) require("x")`)).toBe(true);
    const env = { BASE_URL: "/", MODE: "production", DEV: false, PROD: true };
    const run = (consumer: "client" | "server") =>
      transform.handler.call(
        {
          environment: {
            name: consumer === "client" ? "client" : "rsc",
            config: { consumer, env, define: {} },
          },
        },
        source,
        "/app/page.tsx",
      );

    expect(run("server")?.code).not.toContain("client-only-dep");
    expect(run("client")?.code).toContain("client-only-dep");
    // Production: DEV is false on both sides, whichever operand it is.
    expect(run("server")?.code).not.toContain("dev-only-dep");
    expect(run("client")?.code).not.toContain("dev-only-dep");

    // `.js` files may contain JSX, and this fold runs before `vinext:jsx-in-js`.
    const jsxInJs = transform.handler.call(
      { environment: { name: "rsc", config: { consumer: "server", env, define: {} } } },
      `if (!import.meta.env.SSR) require("jsx-client-dep")
export default function Page() { return <main>page</main> }`,
      "/app/page.js",
    );
    expect(jsxInJs?.code).not.toContain("jsx-client-dep");
    expect(jsxInJs?.code).toContain("<main>page</main>");

    const optionalMeta = transform.handler.call(
      { environment: { name: "rsc", config: { consumer: "server", env, define: {} } } },
      `if (!import.meta?.env.SSR) require("optional-meta-dep")
if (import.meta?.env?.DEV) require("optional-dev-dep")`,
      "/app/page.tsx",
    );
    expect(optionalMeta?.code).not.toContain("optional-meta-dep");
    expect(optionalMeta?.code).not.toContain("optional-dev-dep");

    // A user define can't change `import.meta.env.SSR`: Vite overrides it.
    const overridden = transform.handler.call(
      {
        environment: {
          name: "rsc",
          config: { consumer: "server", env, define: { "import.meta.env.SSR": "false" } },
        },
      },
      source,
      "/app/page.tsx",
    );
    expect(overridden?.code).not.toContain("client-only-dep");
  });

  it("removes nested dead branches in the selected branch", () => {
    const result = replaceTypeofWindow(
      `if (typeof window === "undefined") {
  if (typeof window !== "undefined") import("browser-only")
  serverOnly()
}`,
      "undefined",
    );

    expect(result?.code).not.toContain("browser-only");
    expect(result?.code).toContain("serverOnly()");
  });

  it("keeps function body var bindings out of default parameter scope", () => {
    const result = replaceTypeofWindow(
      `function load(value = typeof window !== "undefined" ? import("browser-only") : null) {
  var window
  return value
}`,
      "undefined",
    );

    expect(result?.code).not.toContain("browser-only");
    expect(result?.code).toContain("value = (null)");
    expect(result?.code).toContain("var window");
  });

  it("preserves window bindings declared in loop headers", () => {
    const result = replaceTypeofWindow(
      `for (const window of windows) console.log(typeof window)
for (let window; condition; ) console.log(typeof window)`,
      "undefined",
    );

    expect(result).toBeNull();
  });

  it("keeps switch-case bindings out of the discriminant scope", () => {
    const result = replaceTypeofWindow(
      `switch (typeof window) {
  case typeof window:
    let window
    console.log(typeof window)
}`,
      "undefined",
    );

    expect(result?.code).toContain('switch ("undefined")');
    expect(result?.code.match(/typeof window/g)).toHaveLength(2);
  });

  it("contains var window bindings in TypeScript namespaces and static blocks", () => {
    const result = replaceTypeofWindow(
      `namespace Loader {
  if (condition) var window
  console.log(typeof window)
}
class BrowserLoader {
  static {
    if (condition) var window
    console.log(typeof window)
  }
}
console.log(typeof window)`,
      "undefined",
      "/app/page.ts",
    );

    expect(result?.code.match(/typeof window/g)).toHaveLength(2);
    expect(result?.code).toContain('console.log("undefined")');
  });

  it("preserves selected conditional expression precedence", () => {
    const result = replaceTypeofWindow(
      `const value = typeof window === "undefined" ? (serverValue, fallbackValue) : browserValue`,
      "undefined",
    );

    expect(result?.code).toBe("const value = (serverValue, fallbackValue)");
  });

  it("uses the resolved environment consumer for custom client environments", () => {
    expect(getTypeofWindowReplacement({ config: { consumer: "client" } })).toBe("object");
    expect(getTypeofWindowReplacement({ config: { consumer: "server" } })).toBe("undefined");
  });

  it("removes browser-only dynamic imports from server bundles", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-typeof-window-"));
    temporaryDirectories.push(root);

    await fs.mkdir(path.join(root, "app"), { recursive: true });
    await fs.mkdir(path.join(root, "node_modules", "my-differentiated-files"), {
      recursive: true,
    });
    const workspaceNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    for (const packageName of ["react", "react-dom"]) {
      await fs.symlink(
        path.join(workspaceNodeModules, packageName),
        path.join(root, "node_modules", packageName),
        "junction",
      );
    }
    await fs.writeFile(
      path.join(root, "app", "layout.jsx"),
      `export default function Root({ children }) { return <html><body>{children}</body></html> }`,
    );
    await fs.writeFile(
      path.join(root, "app", "page.jsx"),
      `'use client'
if (typeof window !== 'undefined') {
  import('my-differentiated-files/browser').then((mod) => console.log(mod.default))
}
function load(value = typeof window !== 'undefined' ? import('my-differentiated-files/browser') : null) {
  var window
  return value
}
load()
export default function Page() { return <h1>Page loaded</h1> }`,
    );
    await fs.writeFile(
      path.join(root, "node_modules", "my-differentiated-files", "package.json"),
      JSON.stringify({
        name: "my-differentiated-files",
        version: "1.0.0",
        type: "module",
        exports: {
          "./browser": { browser: "./browser.js", node: null },
        },
      }),
    );
    await fs.writeFile(
      path.join(root, "node_modules", "my-differentiated-files", "browser.js"),
      `export default "BROWSER"`,
    );

    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [vinext({ appDir: root })],
    });

    await expect(builder.buildApp()).resolves.toBeUndefined();

    const ssrFiles = await fs.readdir(path.join(root, "dist", "server", "ssr"), {
      recursive: true,
    });
    const ssrJavaScript = await Promise.all(
      ssrFiles
        .filter(
          (file) =>
            typeof file === "string" &&
            /\.[cm]?js$/.test(file) &&
            path.basename(file) !== "vinext-client-assets.js",
        )
        .map((file) => fs.readFile(path.join(root, "dist", "server", "ssr", file), "utf8")),
    );
    expect(ssrJavaScript.join("\n")).not.toContain("my-differentiated-files");

    const clientFiles = await fs.readdir(path.join(root, "dist", "client"), { recursive: true });
    const clientJavaScript = await Promise.all(
      clientFiles
        .filter((file) => typeof file === "string" && /\.[cm]?js$/.test(file))
        .map((file) => fs.readFile(path.join(root, "dist", "client", file), "utf8")),
    );
    expect(clientJavaScript.join("\n")).toContain("BROWSER");
  }, 30000);
});

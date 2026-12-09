/**
 * The first request of a cold dev server parsed the same files again and
 * again: every route module once per segment-config read in the report
 * helpers, every edge-reachable file once per runtime walk, and every
 * transformed module in plugins that had nothing to rewrite in it. These
 * tests pin the gates and caches that skip those parses, by counting the
 * calls to Vite's `parseSync` (which `ast-utils` and `build/report` both use).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  extractExportConstBoolean,
  extractExportConstNumber,
  extractExportConstString,
  hasRuntimeExportedName,
} from "../packages/vinext/src/build/report.js";
import {
  createCjsDefaultImportInteropPlugin,
  mayImportCommonJsDefault,
} from "../packages/vinext/src/plugins/cjs-default-import-interop.js";
import { findInvalidClientImports } from "../packages/vinext/src/plugins/client-graph-server-apis.js";
import { createCreateRequireCallsPlugin } from "../packages/vinext/src/plugins/create-require-calls.js";
import {
  createDevReexportFollowingPlugin,
  mayImportBindings,
} from "../packages/vinext/src/plugins/dev-reexport-following.js";
import { collectEdgeOnlyFiles } from "../packages/vinext/src/plugins/edge-runtime-conditions.js";
import {
  createExtensionlessDynamicImportPlugin,
  mayContainTemplateDynamicImport,
} from "../packages/vinext/src/plugins/extensionless-dynamic-import.js";

const parser = vi.hoisted(() => ({ calls: 0 }));

vi.mock("vite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vite")>();
  return {
    ...actual,
    parseSync: (...args: Parameters<typeof actual.parseSync>) => {
      parser.calls++;
      return actual.parseSync(...args);
    },
  };
});

type TransformHandler = (this: unknown, code: string, id: string) => unknown;

function transformHandler(plugin: { transform?: unknown }): TransformHandler {
  return (plugin.transform as { handler: TransformHandler }).handler;
}

let uniqueId = 0;
/** A source text no earlier test (or memo entry) has seen. */
function unique(code: string): string {
  return `${code}\n// ${process.pid}-${uniqueId++}\n`;
}

beforeEach(() => {
  parser.calls = 0;
});

describe("report segment-config helpers", () => {
  it("parse a route module once for any number of reads of the same text", () => {
    const code = unique(
      [
        'export const dynamic = "force-static";',
        "export const dynamicParams = false;",
        "export const revalidate = 60;",
        "export async function generateStaticParams() { return []; }",
        "export default function Page() { return <main />; }",
      ].join("\n"),
    );

    expect(extractExportConstString(code, "dynamic")).toBe("force-static");
    expect(extractExportConstString(code, "runtime")).toBeNull();
    expect(extractExportConstBoolean(code, "dynamicParams")).toBe(false);
    expect(extractExportConstNumber(code, "revalidate")).toBe(60);
    expect(hasRuntimeExportedName(code, "generateStaticParams")).toBe(true);
    expect(parser.calls).toBe(1);
  });

  it("parse again when the text changes", () => {
    const before = unique("export const revalidate = 10;");
    const after = before.replace("10", "20");

    expect(extractExportConstNumber(before, "revalidate")).toBe(10);
    expect(extractExportConstNumber(after, "revalidate")).toBe(20);
    expect(extractExportConstNumber(before, "revalidate")).toBe(10);
    expect(parser.calls).toBe(2);
  });
});

describe("cjs-default-import-interop gate", () => {
  it("passes the imports the rewrite handles", () => {
    expect(mayImportCommonJsDefault('import Player from "react-player";')).toBe(true);
    expect(mayImportCommonJsDefault('import/* c */Player from "react-player";')).toBe(true);
    expect(mayImportCommonJsDefault('import Player, { a } from "react-player";')).toBe(true);
    expect(mayImportCommonJsDefault('export { default } from "use-media";')).toBe(true);
    expect(mayImportCommonJsDefault('export { a,\n  default as b } from "use-media";')).toBe(true);
    expect(mayImportCommonJsDefault('const m = import("use-media");')).toBe(true);
  });

  it("rules out modules with only named, namespace or bare imports", () => {
    expect(mayImportCommonJsDefault('import { a } from "x";\nexport const b = a;')).toBe(false);
    expect(mayImportCommonJsDefault('import * as ns from "x";\nimport "y";')).toBe(false);
    expect(mayImportCommonJsDefault("export default function Page() {}")).toBe(false);
  });

  it("does not parse a module the gate rules out", async () => {
    const handler = transformHandler(createCjsDefaultImportInteropPlugin());
    const code = unique('import { a } from "x";\nexport const b = a;');

    await expect(handler.call({}, code, "/project/app/page.tsx")).resolves.toBeUndefined();
    expect(parser.calls).toBe(0);
  });
});

describe("dev-reexport-following gate", () => {
  it("passes import declarations with bindings", () => {
    expect(mayImportBindings('import { Button } from "@heroui/react";')).toBe(true);
    expect(mayImportBindings('import{Button}from"@heroui/react";')).toBe(true);
    expect(mayImportBindings('import * as ui from "@heroui/react";')).toBe(true);
    expect(mayImportBindings('import Button from "@heroui/react";')).toBe(true);
    expect(mayImportBindings('import /* c */ Button from "@heroui/react";')).toBe(true);
  });

  it("rules out bare imports, import() and import.meta", () => {
    expect(mayImportBindings('import "./styles.css";')).toBe(false);
    expect(mayImportBindings('const m = import("./a"); const u = import.meta.url;')).toBe(false);
    expect(mayImportBindings("const important = 1;")).toBe(false);
  });

  it("does not parse a module the gate rules out", async () => {
    const handler = transformHandler(createDevReexportFollowingPlugin());
    const code = unique('import "./styles.css";\nexport const from = 1;');

    await expect(
      handler.call({ environment: { name: "rsc" } }, code, "/project/app/page.tsx"),
    ).resolves.toBeNull();
    expect(parser.calls).toBe(0);
  });
});

describe("extensionless-dynamic-import gate", () => {
  it("passes dynamic imports of template literals", () => {
    expect(mayContainTemplateDynamicImport("import(`./locales/${locale}`)")).toBe(true);
    expect(mayContainTemplateDynamicImport("import( /* c */ `./locales/${locale}`)")).toBe(true);
    expect(mayContainTemplateDynamicImport("import( // c\n  `./locales/${locale}`)")).toBe(true);
  });

  it("rules out string imports and templates elsewhere", () => {
    expect(mayContainTemplateDynamicImport('import("./locales/en")')).toBe(false);
    expect(mayContainTemplateDynamicImport("import(name); const s = `./${name}`;")).toBe(false);
  });

  it("does not parse a module the gate rules out", () => {
    const handler = transformHandler(createExtensionlessDynamicImportPlugin());
    const code = unique('const page = await import("./page.js");');

    expect(handler.call({}, code, "/project/app/page.ts")).toBeNull();
    expect(parser.calls).toBe(0);
  });
});

describe("client-graph-server-apis analysis", () => {
  it("does not parse a module with no candidate import or directive", () => {
    expect(findInvalidClientImports(unique('import { a } from "vinext/x";'))).toEqual([]);
    expect(parser.calls).toBe(0);
  });

  it("reports the statement start for a module and the name start for an API", () => {
    const code =
      'import { headers } from "next/headers";\nimport { a, "after" as b } from "next/server";';

    expect(findInvalidClientImports(code)).toEqual([
      { name: "next/headers", start: 0 },
      { name: "after", start: code.indexOf('"after"') },
    ]);
  });
});

describe("edge-runtime-conditions import walk", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  it("parses each reachable file once per text, across walks and collections", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-edge-walk-"));
    roots.push(root);
    const appDir = path.join(root, "app");
    fs.mkdirSync(appDir);
    const page = path.join(appDir, "page.tsx");
    const lib = path.join(appDir, "lib.ts");
    const util = path.join(appDir, "util.ts");
    const middleware = path.join(root, "middleware.ts");
    fs.writeFileSync(
      page,
      'import { x } from "./lib";\nexport const runtime = "edge";\nexport default function Page() { return x; }\n',
    );
    fs.writeFileSync(lib, 'import { y } from "./util";\nexport const x = y;\n');
    fs.writeFileSync(util, "export const y = 1;\n");
    fs.writeFileSync(middleware, 'import { x } from "./app/lib";\nexport default () => x;\n');

    const resolved: string[] = [];
    const resolve = async (specifier: string, importer: string) => {
      resolved.push(`${path.relative(root, importer)} -> ${specifier}`);
      return `${path.join(path.dirname(importer), specifier)}.ts`;
    };
    const project = {
      root,
      appDir,
      pagesDir: null,
      middlewarePath: middleware,
      instrumentationPath: null,
      extensionRegex: /\.(?:tsx|ts|jsx|js)$/,
    };

    const readFileSync = vi.spyOn(fs, "readFileSync");
    let reads: string[] = [];
    const first = await collectEdgeOnlyFiles(project, resolve).finally(() => {
      reads = readFileSync.mock.calls
        .map(([file]) => String(file))
        .filter((file) => file.startsWith(root));
      readFileSync.mockRestore();
    });
    // The root scan and the walks share one read of each file: the page and
    // middleware are read for their runtime and walked without a second read.
    expect(reads.sort()).toEqual([lib, middleware, page, util].sort());
    expect(Object.fromEntries(first)).toEqual({
      [page]: false,
      [lib]: false,
      [util]: false,
      [middleware]: true,
    });
    // The page's runtime read, then page, lib and util in the route walk and
    // the middleware alone in its walk: lib and util come from the cache.
    expect(parser.calls).toBe(5);
    // lib -> ./util is shared by both walks and resolved once.
    expect(resolved.sort()).toEqual([
      path.join("app", "lib.ts") + " -> ./util",
      path.join("app", "page.tsx") + " -> ./lib",
      "middleware.ts -> ./app/lib",
    ]);

    parser.calls = 0;
    await collectEdgeOnlyFiles(project, resolve);
    // Only the runtime read, which is not part of the walk.
    expect(parser.calls).toBe(1);

    fs.writeFileSync(util, "export const y = 2;\n");
    parser.calls = 0;
    await collectEdgeOnlyFiles(project, resolve);
    expect(parser.calls).toBe(2);
  });
});

describe("create-require-calls parse", () => {
  const id = "/app/node_modules/esm-lib/index.js";
  const transformIn = async (plugin: { transform?: unknown }, environment: string, code: string) =>
    transformHandler(plugin).call(
      {
        environment: { name: environment, config: { resolve: { external: [] } } },
        resolve: async () => ({ id: "/app/node_modules/nested-ext/index.js", external: false }),
      },
      code,
      id,
    ) as Promise<{ code: string } | null>;

  it("parses a module once for every server environment, and again once edited", async () => {
    const plugin = createCreateRequireCallsPlugin({
      isNodeServerEnvironment: () => true,
      getRoot: () => "/app",
    });
    const code = unique(
      'import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nexport const x = load("nested-ext");\n',
    );

    const rsc = await transformIn(plugin, "rsc", code);
    const ssr = await transformIn(plugin, "ssr", code);
    expect(parser.calls).toBe(1);
    expect(rsc?.code).toContain('from "virtual:vinext-create-require/rsc/0"');
    expect(ssr?.code).toContain('from "virtual:vinext-create-require/ssr/1"');

    await transformIn(plugin, "rsc", `${code}// edited\n`);
    expect(parser.calls).toBe(2);
  });
});

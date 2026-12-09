/**
 * cloudflare/vinext#3757: `import data from "../data" with { type: "json" }`
 * where `data` has no `.json` extension. Ported from Next.js
 * test/e2e/import-attributes and test/e2e/import-assertion, whose pages
 * import an extensionless JSON file with the attribute.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build, createBuilder, type Plugin, type Rollup } from "vite";
import { afterEach, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createJsonImportAttributesPlugin } from "../packages/vinext/src/plugins/json-import-attributes.js";

function unwrapHook(hook: any): (...args: any[]) => any {
  return typeof hook === "function" ? hook : hook.handler;
}

describe("vinext:json-import-attributes", () => {
  let root = "";

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = "";
  });

  it("tags extensionless JSON imports and drops the attribute", () => {
    const plugin = createJsonImportAttributesPlugin();
    const transform = unwrapHook(plugin.transform);
    const result = transform.call(
      {},
      [
        `import data from '../data' with { type: 'json' };`,
        `export { default as other } from "./other" with { type: "json" };`,
        `import config from "./config.json" with { type: "json" };`,
        `const lazy = () => import("./lazy", { with: { type: "json" } });`,
        `export default function Ts(): string { return data.foo }`,
      ].join("\n"),
      "/app/pages/ts.ts",
    );
    expect(result.code).toContain(`import data from "../data?vinext-json";`);
    expect(result.code).toContain(`export { default as other } from "./other?vinext-json";`);
    // `.json` targets are Vite's own.
    expect(result.code).toContain(`import config from "./config.json" with { type: "json" };`);
    expect(result.code).toContain(`import("./lazy?vinext-json")`);
  });

  // Cases from community PR cloudflare/vinext#3760.
  it("leaves `.json`/`.json5` targets, non-literal and non-JSON imports alone", () => {
    const plugin = createJsonImportAttributesPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import a from "./a.json" with { type: "json" };`,
      `import b from "./b.json5" with { type: "json" };`,
      `import c from "./c" with { type: "css" };`,
      `const f = await import(name, { with: { type: "json" } });`,
    ].join("\n");
    expect(transform.call({}, code, "/app/page.ts")).toBeNull();
  });

  it("rewrites `export *` and legacy dynamic `assert` options", () => {
    const plugin = createJsonImportAttributesPlugin();
    const transform = unwrapHook(plugin.transform);
    const result = transform.call(
      {},
      [
        `export * from "./all" with { type: 'json' };`,
        `const d = import("./d", { assert: { type: "json" } });`,
      ].join("\n"),
      "/app/page.ts",
    );
    expect(result.code).toContain(`export * from "./all?vinext-json";`);
    expect(result.code).toContain(`import("./d?vinext-json")`);
  });

  it("leaves imports without a JSON type attribute alone", () => {
    const plugin = createJsonImportAttributesPlugin();
    const transform = unwrapHook(plugin.transform);
    const filter = (plugin.transform as { filter: { code: RegExp } }).filter.code;
    const code = `import data from "../data";\nimport css from "./a.css" with { type: "css" };`;
    expect(filter.test(code)).toBe(false);
    expect(transform.call({}, code, "/app/page.js")).toBeNull();
  });

  // Ported from Next.js: test/e2e/turbopack-import-with-type/index.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/turbopack-import-with-type/index.test.ts
  it("serves `type: 'text'` as a string and `type: 'bytes'` (behind its flag) as a Uint8Array", async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-text-bytes-")));
    const jsContent = `export const nope = 'nope'\n\nthrow new Error('please dont execute me')\n`;
    fs.writeFileSync(path.join(root, "data.txt"), "hello world\n");
    fs.writeFileSync(path.join(root, "data.bin"), "this is some data\n");
    fs.writeFileSync(path.join(root, "data.json"), `{ "hello": "world" }\n`);
    fs.writeFileSync(path.join(root, "some.js"), jsContent);
    fs.writeFileSync(
      path.join(root, "entry.js"),
      [
        `import text from "./data.txt" with { type: "text" };`,
        `import jsAsText from "./some.js" with { type: "text" };`,
        `import bytes from "./data.bin" with { type: "bytes" };`,
        `import jsAsBytes from "./some.js" with { type: "bytes" };`,
        `import json from "./data.json" with { type: "json" };`,
        `import jsonAsText from "./data.json" with { type: "text" };`,
        `export default { text, jsAsText, bytes, jsAsBytes, json, jsonAsText };`,
      ].join("\n"),
    );

    await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [createJsonImportAttributesPlugin({ isBytesImportEnabled: () => true }) as Plugin],
      build: {
        outDir: path.join(root, "dist"),
        ssr: true,
        rollupOptions: {
          input: { entry: path.join(root, "entry.js") },
          output: { format: "esm", entryFileNames: "[name].mjs" },
        },
      },
    });

    const { default: result } = (await import(
      pathToFileURL(path.join(root, "dist", "entry.mjs")).href
    )) as { default: Record<string, unknown> };
    expect(result.text).toBe("hello world\n");
    expect(result.jsAsText).toBe(jsContent);
    expect(result.bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(result.bytes as Uint8Array)).toBe("this is some data\n");
    expect(new TextDecoder().decode(result.jsAsBytes as Uint8Array)).toBe(jsContent);
    expect(result.json).toEqual({ hello: "world" });
    expect(result.jsonAsText).toBe(`{ "hello": "world" }\n`);
  });

  it("leaves `type: 'bytes'` alone without experimental.turbopackImportTypeBytes", () => {
    const transform = unwrapHook(createJsonImportAttributesPlugin().transform);
    const code = `import bytes from "./data.bin" with { type: "bytes" };`;
    expect(transform.call({}, code, "/app/route.js")).toBeNull();
  });

  // From community PR cloudflare/vinext#3760: the whole vinext() pipeline.
  it("builds a Pages Router page importing an extensionless JSON file", async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-json-attributes-app-")));
    fs.symlinkSync(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(root, "node_modules"),
      "dir",
    );
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "json-attributes-fixture", private: true, type: "module" }),
    );
    fs.writeFileSync(path.join(root, "data"), `{\n  "foo": "foo-from-extensionless-json"\n}\n`);
    fs.mkdirSync(path.join(root, "pages"));
    fs.writeFileSync(
      path.join(root, "pages", "index.tsx"),
      `import data from "../data" with { type: "json" };\n\nexport default function Page() {\n  return <p>{data.foo}</p>;\n}\n`,
    );

    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await builder.buildApp();

    const outDir = path.join(root, "dist");
    const output = fs
      .readdirSync(outDir, { recursive: true })
      .map(String)
      .filter((file) => /\.m?js$/.test(file))
      .map((file) => fs.readFileSync(path.join(outDir, file), "utf8"))
      .join("\n");
    expect(output).toContain("foo-from-extensionless-json");
  }, 120_000);

  it("builds an extensionless JSON module imported with `with { type: 'json' }`", async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-json-attributes-")));
    fs.writeFileSync(path.join(root, "data"), `{\n  "foo": "foo"\n}\n`);
    fs.mkdirSync(path.join(root, "pages"));
    fs.writeFileSync(
      path.join(root, "pages", "es.js"),
      `import data from '../data' with { type: 'json' }\n\nexport default function Es() {\n  return data.foo\n}\n`,
    );
    fs.writeFileSync(
      path.join(root, "pages", "ts.ts"),
      `import data from '../data' with { type: 'json' }\n\nexport default function Ts(): string {\n  return data.foo\n}\n`,
    );

    const output = (await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [createJsonImportAttributesPlugin() as Plugin],
      build: {
        outDir: path.join(root, "dist"),
        ssr: true,
        rollupOptions: {
          input: {
            es: path.join(root, "pages", "es.js"),
            ts: path.join(root, "pages", "ts.ts"),
          },
          output: { format: "esm", entryFileNames: "[name].mjs" },
        },
      },
    })) as Rollup.RollupOutput | Rollup.RollupOutput[];
    expect(output).toBeDefined();

    for (const name of ["es", "ts"]) {
      const module = (await import(pathToFileURL(path.join(root, "dist", `${name}.mjs`)).href)) as {
        default: () => string;
      };
      expect(module.default()).toBe("foo");
    }
  });
});

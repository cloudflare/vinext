/**
 * `resolveAlias: { "some-lib": false }` resolves to an empty module with
 * Turbopack's interop (Next.js 16.4.6
 * test/e2e/app-dir/turbopack-resolve-alias-false): a namespace import is `{}`,
 * named and default imports are `undefined`, `import()` gives `{}` and
 * `require()` gives `{}`. `some-lib` is not installed, so without the plugin
 * the build fails to resolve it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { build } from "vite";
import { createEmptyAliasPlugin } from "../packages/vinext/src/plugins/empty-alias.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-empty-alias-"));
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe("resolveAlias false", () => {
  it("resolves the request to an empty module with Turbopack's interop", async () => {
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
    // The import forms live in separate modules, as in the Next.js fixture's
    // routes, but one build: a `require()` must not change what the static
    // imports see.
    fs.writeFileSync(
      path.join(tmpDir, "esm.js"),
      `import * as namespaceImport from "some-lib";
import { someExport as namedImport } from "some-lib";
import defaultImport from "some-lib";
export const esm = {
  namespaceImport,
  namedImportIsUndefined: namedImport === undefined,
  defaultImportIsUndefined: defaultImport === undefined,
};
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "cjs.js"),
      `export const required = require("some-lib");\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "entry.js"),
      `export { esm } from "./esm.js";
export { required } from "./cjs.js";
export const dynamicImport = await import("some-lib");
export const wildcard = await import("empty-pkg/deep/file");
`,
    );

    const outDir = path.join(tmpDir, "dist");
    await build({
      root: tmpDir,
      configFile: false,
      logLevel: "silent",
      plugins: [createEmptyAliasPlugin(() => ["some-lib", "empty-pkg/*"])],
      build: {
        outDir,
        ssr: path.join(tmpDir, "entry.js"),
        rolldownOptions: { output: { entryFileNames: "entry.mjs" } },
      },
    });

    const output = (await import(pathToFileURL(path.join(outDir, "entry.mjs")).href)) as {
      esm: Record<string, unknown>;
      required: unknown;
      dynamicImport: unknown;
      wildcard: unknown;
    };
    expect(JSON.parse(JSON.stringify(output.esm))).toEqual({
      namespaceImport: {},
      namedImportIsUndefined: true,
      defaultImportIsUndefined: true,
    });
    expect(JSON.parse(JSON.stringify(output.required))).toEqual({});
    expect(JSON.parse(JSON.stringify(output.dynamicImport))).toEqual({});
    expect(JSON.parse(JSON.stringify(output.wildcard))).toEqual({});
  }, 60_000);
});

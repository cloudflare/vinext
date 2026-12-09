import { execFile } from "node:child_process";
import fs from "node:fs";
import nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vite-plus/test";
import {
  enableRebuildImportScope,
  propagateRebuildQuery,
} from "../packages/vinext/src/server/rebuild-import-scope.js";

const execFileAsync = promisify(execFile);
const hasRegisterHooks = typeof nodeModule.registerHooks === "function";

describe("rebuild import scope", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-rebuild-")));
  const serverDir = path.join(root, "dist", "server");
  fs.mkdirSync(path.join(serverDir, "ssr"), { recursive: true });
  const server = pathToFileURL(serverDir).href;
  const entry = `${server}/index.js?vinext-rebuild=1-abc`;

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(!hasRegisterHooks)("passes a rebuilt parent's query on within its output root", () => {
    expect(enableRebuildImportScope(serverDir)).toBe(true);

    expect(propagateRebuildQuery(`${server}/ssr/index.js`, entry)).toBe(
      `${server}/ssr/index.js?vinext-rebuild=1-abc`,
    );
    // A chunk importing the entry back gets the entry's own URL.
    expect(
      propagateRebuildQuery(
        `${server}/index.js`,
        `${server}/_next/static/a.js?vinext-rebuild=1-abc`,
      ),
    ).toBe(entry);
  });

  it.skipIf(!hasRegisterHooks)("leaves other imports alone", () => {
    expect(enableRebuildImportScope(serverDir)).toBe(true);
    const chunk = `${server}/_next/static/chunk.js`;

    // The first build's graph, imported by bare URL.
    expect(propagateRebuildQuery(chunk, `${server}/index.js`)).toBe(chunk);
    // Built-ins, packages and modules outside the output root stay shared.
    expect(propagateRebuildQuery("node:fs", entry)).toBe("node:fs");
    const dependency = pathToFileURL(path.join(root, "node_modules/react/index.js")).href;
    expect(propagateRebuildQuery(dependency, entry)).toBe(dependency);
    const nested = `${server}/node_modules/pkg/index.js`;
    expect(propagateRebuildQuery(nested, entry)).toBe(nested);
    const outside = pathToFileURL(path.join(root, "other/index.js")).href;
    expect(propagateRebuildQuery(outside, entry)).toBe(outside);
    // A rebuilt parent outside any registered output root.
    expect(propagateRebuildQuery(outside, `${outside}?vinext-rebuild=1-abc`)).toBe(outside);
    // A URL that already has a query keeps it.
    expect(propagateRebuildQuery(`${chunk}?raw`, entry)).toBe(`${chunk}?raw`);
  });

  // Node's own ESM loader, which the Vitest module runner does not use.
  it.skipIf(!hasRegisterHooks)(
    "gives a rebuilt entry a module graph of its own in Node",
    async () => {
      const dir = path.join(root, "graph");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "shared.mjs"), "export const instance = {};\n");
      fs.writeFileSync(
        path.join(dir, "chunk.mjs"),
        'export { instance } from "./shared.mjs";\nexport { marker } from "./index.mjs";\n',
      );
      fs.writeFileSync(
        path.join(dir, "index.mjs"),
        'export const marker = import.meta.url;\nexport { instance } from "./shared.mjs";\nexport const chunk = () => import("./chunk.mjs");\n',
      );
      const scopeModule = path.resolve(
        import.meta.dirname,
        "../packages/vinext/src/server/rebuild-import-scope.ts",
      );
      const entryHref = pathToFileURL(path.join(dir, "index.mjs")).href;
      const script = `
        const { enableRebuildImportScope } = await import(${JSON.stringify(pathToFileURL(scopeModule).href)});
        const first = await import(${JSON.stringify(entryHref)});
        enableRebuildImportScope(${JSON.stringify(dir)});
        const rebuilt = await import(${JSON.stringify(`${entryHref}?vinext-rebuild=2`)});
        const rebuiltChunk = await rebuilt.chunk();
        console.log(JSON.stringify({
          freshShared: rebuilt.instance !== first.instance,
          chunkShared: rebuiltChunk.instance === rebuilt.instance,
          chunkEntry: rebuiltChunk.marker === rebuilt.marker,
          firstChunkEntry: (await first.chunk()).marker === first.marker,
        }));
      `;
      const { stdout } = await execFileAsync(process.execPath, [
        "--input-type=module",
        "-e",
        script,
      ]);
      expect(JSON.parse(stdout)).toEqual({
        freshShared: true,
        chunkShared: true,
        chunkEntry: true,
        firstChunkEntry: true,
      });
    },
    30_000,
  );
});

import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vite-plus/test";
import {
  enableRebuildImportScope,
  importRebuiltServerEntry,
  propagateRebuildQuery,
} from "../packages/vinext/src/server/rebuild-import-scope.js";

const execFileAsync = promisify(execFile);
const WITHOUT_REGISTER_HOOKS = pathToFileURL(
  path.resolve(import.meta.dirname, "./fixtures/without-register-hooks.mjs"),
).href;

const scopeModule = path.resolve(
  import.meta.dirname,
  "../packages/vinext/src/server/rebuild-import-scope.ts",
);

describe("rebuild import scope", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-rebuild-")));
  const serverDir = path.join(root, "dist", "server");
  fs.mkdirSync(path.join(serverDir, "ssr"), { recursive: true });
  const server = pathToFileURL(serverDir).href;
  const entry = `${server}/index.js?vinext-rebuild=1-abc`;
  enableRebuildImportScope(serverDir);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("passes a rebuilt parent's query on within its output root", () => {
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

  it("keeps a query or fragment the import already has", () => {
    const chunk = `${server}/_next/static/chunk.js`;
    expect(propagateRebuildQuery(`${chunk}?mode=x`, entry)).toBe(
      `${chunk}?mode=x&vinext-rebuild=1-abc`,
    );
    expect(propagateRebuildQuery(`${chunk}#part`, entry)).toBe(
      `${chunk}?vinext-rebuild=1-abc#part`,
    );
    expect(propagateRebuildQuery(`${chunk}?mode=x#part`, entry)).toBe(
      `${chunk}?mode=x&vinext-rebuild=1-abc#part`,
    );
    // A token the URL already has is left as it is.
    expect(propagateRebuildQuery(`${chunk}?vinext-rebuild=2`, entry)).toBe(
      `${chunk}?vinext-rebuild=2`,
    );
  });

  it("propagates within an output root that sits in a node_modules directory", () => {
    const outputDir = path.join(root, "node_modules", "app", "dist", "server");
    fs.mkdirSync(outputDir, { recursive: true });
    enableRebuildImportScope(outputDir);
    const output = pathToFileURL(outputDir).href;
    const rebuilt = `${output}/index.js?vinext-rebuild=3`;

    expect(propagateRebuildQuery(`${output}/chunk.js`, rebuilt)).toBe(
      `${output}/chunk.js?vinext-rebuild=3`,
    );
    // A package below the output root is still a dependency.
    const nested = `${output}/node_modules/pkg/index.js`;
    expect(propagateRebuildQuery(nested, rebuilt)).toBe(nested);
  });

  it("propagates within an output root nested in a package of another", () => {
    const outerDir = path.join(root, "outer");
    const nestedDir = path.join(outerDir, "node_modules", "app", "dist");
    fs.mkdirSync(nestedDir, { recursive: true });
    enableRebuildImportScope(outerDir);
    enableRebuildImportScope(nestedDir);
    const outer = pathToFileURL(outerDir).href;
    const nested = pathToFileURL(nestedDir).href;

    expect(propagateRebuildQuery(`${nested}/chunk.js`, `${nested}/index.js?vinext-rebuild=4`)).toBe(
      `${nested}/chunk.js?vinext-rebuild=4`,
    );
    // The outer output's other packages are still its dependencies.
    const dependency = `${outer}/node_modules/pkg/index.js`;
    expect(propagateRebuildQuery(dependency, `${outer}/index.js?vinext-rebuild=5`)).toBe(
      dependency,
    );
    expect(propagateRebuildQuery(dependency, `${nested}/index.js?vinext-rebuild=4`)).toBe(
      dependency,
    );
  });

  it("passes the token between the roots of one entry, and only those", () => {
    const [entryDir, generatedDir, otherDir] = ["entry", "generated", "other"].map((name) => {
      const dir = path.join(root, "siblings", name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });
    enableRebuildImportScope(entryDir, generatedDir);
    enableRebuildImportScope(otherDir);
    const generated = pathToFileURL(path.join(generatedDir, "values.js")).href;

    expect(
      propagateRebuildQuery(generated, `${pathToFileURL(entryDir).href}/index.js?vinext-rebuild=6`),
    ).toBe(`${generated}?vinext-rebuild=6`);
    expect(
      propagateRebuildQuery(generated, `${pathToFileURL(otherDir).href}/index.js?vinext-rebuild=7`),
    ).toBe(generated);
  });

  it("leaves other imports alone", () => {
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
  });

  it("does not evict a nested root's CommonJS while an outer rebuild is evaluating", async () => {
    const outerDir = path.join(root, "overlap");
    const innerDir = path.join(outerDir, "sub");
    fs.mkdirSync(innerDir, { recursive: true });
    const sharedPath = path.join(innerDir, "shared.cjs");
    fs.writeFileSync(sharedPath, "module.exports = {};\n");
    const req = createRequire(sharedPath);
    let release!: () => void;
    const paused = new Promise<void>((resolve) => (release = resolve));

    const outer = importRebuiltServerEntry(
      `${pathToFileURL(outerDir).href}/index.js?vinext-rebuild=1`,
      [outerDir],
      req.cache,
      async () => {
        const before = req(sharedPath);
        await paused;
        return before === req(sharedPath);
      },
    );
    const inner = importRebuiltServerEntry(
      `${pathToFileURL(innerDir).href}/index.js?vinext-rebuild=1`,
      [innerDir],
      req.cache,
      async () => req(sharedPath),
    );
    // Let the inner import run if it does not wait for the outer one.
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();

    expect(await outer).toBe(true);
    expect(await inner).not.toBeUndefined();
  });

  // Node's own ESM loader, which the Vitest module runner does not use. The
  // off-thread hook is what Node 22.0 to 22.14, without module.registerHooks,
  // run.
  it.each([
    ["in-thread", []],
    ["off-thread", ["--import", WITHOUT_REGISTER_HOOKS]],
  ])(
    "gives a rebuilt entry a module graph of its own in Node (%s hook)",
    async (name, preload) => {
      const dir = path.join(root, `graph-${name}`);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "shared.mjs"), "export const instance = {};\n");
      fs.writeFileSync(
        path.join(dir, "chunk.mjs"),
        [
          'export { instance } from "./shared.mjs";',
          'export { instance as queried } from "./shared.mjs?mode=x";',
          'export { marker } from "./index.mjs";',
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(dir, "index.mjs"),
        [
          "export const marker = import.meta.url;",
          'export { instance } from "./shared.mjs";',
          'export { instance as queried } from "./shared.mjs?mode=x";',
          'export const chunk = () => import("./chunk.mjs");',
          "",
        ].join("\n"),
      );
      const entryHref = pathToFileURL(path.join(dir, "index.mjs")).href;
      const script = `
        const scope = await import(${JSON.stringify(pathToFileURL(scopeModule).href)});
        const first = await import(${JSON.stringify(entryHref)});
        await (await first.chunk()).marker;
        scope.enableRebuildImportScope(${JSON.stringify(dir)});
        const rebuilt = await import(${JSON.stringify(`${entryHref}?vinext-rebuild=2`)});
        const rebuiltChunk = await rebuilt.chunk();
        console.log(JSON.stringify({
          freshShared: rebuilt.instance !== first.instance,
          freshQueried: rebuilt.queried !== first.queried,
          chunkShared: rebuiltChunk.instance === rebuilt.instance,
          chunkQueried: rebuiltChunk.queried === rebuilt.queried,
          chunkEntry: rebuiltChunk.marker === rebuilt.marker,
          firstChunkEntry: (await first.chunk()).marker === first.marker,
        }));
      `;
      const { stdout } = await execFileAsync(process.execPath, [
        ...preload,
        "--input-type=module",
        "-e",
        script,
      ]);
      expect(JSON.parse(stdout)).toEqual({
        freshShared: true,
        freshQueried: true,
        chunkShared: true,
        chunkQueried: true,
        chunkEntry: true,
        firstChunkEntry: true,
      });
    },
    30_000,
  );

  it.each([
    ["in-thread", []],
    ["off-thread", ["--import", WITHOUT_REGISTER_HOOKS]],
  ])(
    "gives an entry outside its server directory that directory's rebuilt modules (%s hook)",
    async (name, preload) => {
      const base = path.join(root, `outside-${name}`);
      const entryDir = path.join(base, "entry");
      const serverDir = path.join(base, "server");
      fs.mkdirSync(entryDir, { recursive: true });
      fs.mkdirSync(serverDir, { recursive: true });
      fs.writeFileSync(path.join(serverDir, "values.mjs"), "export const instance = {};\n");
      fs.writeFileSync(
        path.join(entryDir, "index.mjs"),
        'export { instance } from "../server/values.mjs";\n',
      );
      const entryHref = pathToFileURL(path.join(entryDir, "index.mjs")).href;
      const script = `
        const scope = await import(${JSON.stringify(pathToFileURL(scopeModule).href)});
        const first = await import(${JSON.stringify(entryHref)});
        scope.enableRebuildImportScope(${JSON.stringify(serverDir)}, ${JSON.stringify(entryDir)});
        const rebuilt = await import(${JSON.stringify(`${entryHref}?vinext-rebuild=2`)});
        console.log(JSON.stringify({ fresh: rebuilt.instance !== first.instance }));
      `;
      const { stdout } = await execFileAsync(process.execPath, [
        ...preload,
        "--input-type=module",
        "-e",
        script,
      ]);
      expect(JSON.parse(stdout)).toEqual({ fresh: true });
    },
    30_000,
  );

  // module.register needs worker access under the permission model. Without
  // it, the off-thread fallback is skipped instead of failing the import.
  it("imports a rebuilt entry under the permission model without worker access", async () => {
    const dir = path.join(root, "permission");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "index.mjs"), "export const marker = import.meta.url;\n");
    const entryHref = pathToFileURL(path.join(dir, "index.mjs")).href;
    const script = `
      const scope = await import(${JSON.stringify(pathToFileURL(scopeModule).href)});
      await import(${JSON.stringify(entryHref)});
      scope.enableRebuildImportScope(${JSON.stringify(dir)});
      const rebuilt = await import(${JSON.stringify(`${entryHref}?vinext-rebuild=2`)});
      console.log(JSON.stringify({ marker: rebuilt.marker }));
    `;
    const { stdout } = await execFileAsync(process.execPath, [
      "--permission",
      "--allow-fs-read=*",
      "--import",
      WITHOUT_REGISTER_HOOKS,
      "--input-type=module",
      "-e",
      script,
    ]);
    expect(JSON.parse(stdout)).toEqual({ marker: `${entryHref}?vinext-rebuild=2` });
  }, 30_000);

  it.each([
    ["in-thread", []],
    ["off-thread", ["--import", WITHOUT_REGISTER_HOOKS]],
  ])(
    "keeps every enabled output root scoped in Node (%s hook)",
    async (name, preload) => {
      const roots = ["a", "b"].map((id) => path.join(root, `roots-${name}`, id));
      for (const dir of roots) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "shared.mjs"), "export const instance = {};\n");
        fs.writeFileSync(path.join(dir, "index.mjs"), 'export * from "./shared.mjs";\n');
      }
      const [a, b] = roots.map((dir) => pathToFileURL(path.join(dir, "index.mjs")).href);
      const script = `
        const scope = await import(${JSON.stringify(pathToFileURL(scopeModule).href)});
        const firstA = await import(${JSON.stringify(a)});
        const firstB = await import(${JSON.stringify(b)});
        scope.enableRebuildImportScope(${JSON.stringify(roots[0])});
        scope.enableRebuildImportScope(${JSON.stringify(roots[1])});
        const secondA = await import(${JSON.stringify(`${a}?vinext-rebuild=2`)});
        const secondB = await import(${JSON.stringify(`${b}?vinext-rebuild=2`)});
        const thirdA = await import(${JSON.stringify(`${a}?vinext-rebuild=3`)});
        console.log(JSON.stringify({
          freshA: secondA.instance !== firstA.instance,
          freshB: secondB.instance !== firstB.instance,
          freshAgainA: thirdA.instance !== secondA.instance,
        }));
      `;
      const { stdout } = await execFileAsync(process.execPath, [
        ...preload,
        "--input-type=module",
        "-e",
        script,
      ]);
      expect(JSON.parse(stdout)).toEqual({ freshA: true, freshB: true, freshAgainA: true });
    },
    30_000,
  );
});

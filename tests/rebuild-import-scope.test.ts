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
  importFirstServerEntry,
  importRebuiltServerEntry,
  propagateRebuildQuery,
  registerServerOutputRoots,
} from "../packages/vinext/src/server/rebuild-import-scope.js";

const execFileAsync = promisify(execFile);
const WITHOUT_REGISTER_HOOKS = pathToFileURL(
  path.resolve(import.meta.dirname, "./fixtures/without-register-hooks.mjs"),
).href;

const prodServerModule = pathToFileURL(
  path.resolve(import.meta.dirname, "../packages/vinext/dist/server/prod-server.js"),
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

  it.each([
    ["outer first", ["outer", "outer/inner"]],
    ["inner first", ["outer/inner", "outer"]],
  ])("keeps an entry nested in another's root to itself (%s)", (name, order) => {
    const base = path.join(root, `nested-${name.replace(" ", "-")}`);
    for (const dir of order) {
      fs.mkdirSync(path.join(base, dir), { recursive: true });
      enableRebuildImportScope(path.join(base, dir));
    }
    const outer = pathToFileURL(path.join(base, "outer")).href;
    const inner = `${outer}/inner`;

    // Each entry's rebuild still reaches its own modules.
    expect(propagateRebuildQuery(`${outer}/chunk.js`, `${outer}/index.js?vinext-rebuild=8`)).toBe(
      `${outer}/chunk.js?vinext-rebuild=8`,
    );
    expect(propagateRebuildQuery(`${inner}/chunk.js`, `${inner}/index.js?vinext-rebuild=9`)).toBe(
      `${inner}/chunk.js?vinext-rebuild=9`,
    );
    // And never the other's.
    expect(propagateRebuildQuery(`${outer}/private.js`, `${inner}/index.js?vinext-rebuild=9`)).toBe(
      `${outer}/private.js`,
    );
    expect(propagateRebuildQuery(`${inner}/chunk.js`, `${outer}/index.js?vinext-rebuild=8`)).toBe(
      `${inner}/chunk.js`,
    );
    // A token another loaded copy's hook gave is left as it is.
    expect(
      propagateRebuildQuery(
        `${outer}/private.js?mode=x&vinext-rebuild=9`,
        `${inner}/index.js?vinext-rebuild=9`,
      ),
    ).toBe(`${outer}/private.js?mode=x&vinext-rebuild=9`);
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

  it("does not evict CommonJS while the first import of the same root is evaluating", async () => {
    const dir = path.join(root, "first-pending");
    fs.mkdirSync(dir, { recursive: true });
    const sharedPath = path.join(dir, "shared.cjs");
    fs.writeFileSync(sharedPath, "module.exports = {};\n");
    const req = createRequire(sharedPath);
    let release!: () => void;
    const paused = new Promise<void>((resolve) => (release = resolve));
    let rebuiltStarted = false;

    const first = importFirstServerEntry([dir], async () => {
      const before = req(sharedPath);
      await paused;
      return before === req(sharedPath);
    });
    const rebuilt = importRebuiltServerEntry(
      `${pathToFileURL(dir).href}/index.js?vinext-rebuild=1`,
      [dir],
      req.cache,
      async () => {
        rebuiltStarted = true;
      },
    );
    // Let the rebuilt import run if it does not wait for the first one.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(rebuiltStarted).toBe(false);
    release();

    expect(await first).toBe(true);
    await rebuilt;
    expect(rebuiltStarted).toBe(true);
  });

  it("does not evict CommonJS under a first import that starts while a rebuild waits", async () => {
    const outerDir = path.join(root, "queued-rebuild");
    const innerDir = path.join(outerDir, "inner");
    fs.mkdirSync(innerDir, { recursive: true });
    const sharedPath = path.join(outerDir, "shared.cjs");
    fs.writeFileSync(sharedPath, "module.exports = {};\n");
    const req = createRequire(sharedPath);
    let releaseOuter!: () => void;
    const outerPaused = new Promise<void>((resolve) => (releaseOuter = resolve));
    let releaseInner!: () => void;
    const innerPaused = new Promise<void>((resolve) => (releaseInner = resolve));
    const order: string[] = [];

    const outer = importFirstServerEntry([outerDir], () => outerPaused);
    // Waits for the outer first import.
    const rebuilt = importRebuiltServerEntry(
      `${pathToFileURL(outerDir).href}/index.js?vinext-rebuild=1`,
      [outerDir],
      req.cache,
      async () => {
        order.push("rebuilt");
      },
    );
    // Starts while the rebuild waits, and requires a module of the outer root.
    const inner = importFirstServerEntry([innerDir], async () => {
      order.push("inner");
      const before = req(sharedPath);
      await innerPaused;
      return before === req(sharedPath);
    });
    releaseOuter();
    // Let the rebuild evict, and the inner import run, in whichever order.
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseInner();

    await outer;
    await rebuilt;
    expect(await inner).toBe(true);
    expect(order).toEqual(["rebuilt", "inner"]);
  });

  it("evicts a nested root's CommonJS the outer build loaded, under a first import queued after the rebuild", async () => {
    const outerDir = path.join(root, "queued-ownership");
    const innerDir = path.join(outerDir, "inner");
    fs.mkdirSync(innerDir, { recursive: true });
    const sharedPath = path.join(innerDir, "shared.cjs");
    fs.writeFileSync(sharedPath, "module.exports = { build: 1 };\n");
    const req = createRequire(sharedPath);
    let releaseOuter!: () => void;
    const outerPaused = new Promise<void>((resolve) => (releaseOuter = resolve));

    // The outer first import loads build 1 of the nested root's module.
    const outer = importFirstServerEntry([outerDir], async () => {
      req(sharedPath);
      await outerPaused;
    });
    fs.writeFileSync(sharedPath, "module.exports = { build: 2 };\n");
    // Waits for the outer first import.
    const rebuilt = importRebuiltServerEntry(
      `${pathToFileURL(outerDir).href}/index.js?vinext-rebuild=1`,
      [outerDir],
      req.cache,
      async () => req(sharedPath).build,
    );
    // Starts while the rebuild waits, and waits for it.
    const inner = importFirstServerEntry([innerDir], async () => req(sharedPath).build);
    releaseOuter();

    await outer;
    expect(await rebuilt).toBe(2);
    expect(await inner).toBe(2);
  });

  it("does not evict CommonJS under a queued import whose output symlink is retargeted", async () => {
    const base = path.join(root, "retarget");
    const [aDir, bDir] = ["a", "b"].map((dir) => path.join(base, dir));
    const linkDir = path.join(base, "current");
    fs.mkdirSync(aDir, { recursive: true });
    fs.mkdirSync(bDir);
    fs.symlinkSync(aDir, linkDir, "dir");
    const sharedPath = path.join(linkDir, "shared.cjs");
    fs.writeFileSync(path.join(aDir, "shared.cjs"), "module.exports = {};\n");
    fs.writeFileSync(path.join(bDir, "shared.cjs"), "module.exports = {};\n");
    const req = createRequire(path.join(base, "index.js"));
    const rebuild = (dir: string, load: () => Promise<unknown>) =>
      importRebuiltServerEntry(
        `${pathToFileURL(dir).href}/index.js?vinext-rebuild=1`,
        [dir],
        req.cache,
        load,
      );
    let releaseA!: () => void;
    const aPaused = new Promise<void>((resolve) => (releaseA = resolve));
    let releaseFirst!: () => void;
    const firstPaused = new Promise<void>((resolve) => (releaseFirst = resolve));
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => (firstStarted = resolve));

    const rebuiltA = rebuild(aDir, () => aPaused);
    // Waits for the rebuild of its target, A, and is loaded from B.
    const first = importFirstServerEntry([linkDir], async () => {
      firstStarted();
      const before = req(sharedPath);
      await firstPaused;
      return before === req(sharedPath);
    });
    fs.unlinkSync(linkDir);
    fs.symlinkSync(bDir, linkDir, "dir");
    releaseA();
    await started;
    const rebuiltB = rebuild(bDir, async () => undefined);
    // Let the rebuild of B evict if it does not wait for the first import.
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseFirst();

    await rebuiltA;
    await rebuiltB;
    expect(await first).toBe(true);
  });

  it.each([
    ["first", false],
    ["rebuilt", true],
  ])("drops the ownership a failed %s import of a nested root added", async (name, rebuilt) => {
    const outerDir = path.join(root, `failed-${name}`);
    const innerDir = path.join(outerDir, "inner");
    fs.mkdirSync(innerDir, { recursive: true });
    const sharedPath = path.join(innerDir, "shared.cjs");
    fs.writeFileSync(sharedPath, "module.exports = { build: 1 };\n");
    const req = createRequire(sharedPath);
    const fail = async () => {
      throw new Error("failed import");
    };

    await expect(
      rebuilt
        ? importRebuiltServerEntry(
            `${pathToFileURL(innerDir).href}/index.js?vinext-rebuild=1`,
            [innerDir],
            req.cache,
            fail,
          )
        : importFirstServerEntry([innerDir], fail),
    ).rejects.toThrow("failed import");
    // The outer build loads build 1 of a module below the nested root.
    await importFirstServerEntry([outerDir], async () => req(sharedPath));
    fs.writeFileSync(sharedPath, "module.exports = { build: 2 };\n");

    const build = await importRebuiltServerEntry(
      `${pathToFileURL(outerDir).href}/index.js?vinext-rebuild=1`,
      [outerDir],
      req.cache,
      async () => req(sharedPath).build,
    );

    expect(build).toBe(2);
    expect(
      propagateRebuildQuery(
        pathToFileURL(sharedPath).href,
        `${pathToFileURL(outerDir).href}/index.js?vinext-rebuild=2`,
      ),
    ).toBe(`${pathToFileURL(sharedPath).href}?vinext-rebuild=2`);
  });

  it("keeps the ownership of a nested root whose import failed after one succeeded", async () => {
    const outerDir = path.join(root, "failed-after-owned");
    const innerDir = path.join(outerDir, "inner");
    fs.mkdirSync(innerDir, { recursive: true });
    const sharedPath = path.join(innerDir, "shared.cjs");
    fs.writeFileSync(sharedPath, "module.exports = {};\n");
    const req = createRequire(sharedPath);

    const held = await importFirstServerEntry([innerDir], async () => req(sharedPath));
    await expect(
      importRebuiltServerEntry(
        `${pathToFileURL(innerDir).href}/index.js?vinext-rebuild=1`,
        [innerDir],
        req.cache,
        async () => {
          throw new Error("failed import");
        },
      ),
    ).rejects.toThrow("failed import");
    const kept = req(sharedPath);
    await importRebuiltServerEntry(
      `${pathToFileURL(outerDir).href}/index.js?vinext-rebuild=1`,
      [outerDir],
      req.cache,
      async () => undefined,
    );

    // The failed rebuild evicted the inner root's own module, as it does.
    expect(kept).not.toBe(held);
    // The outer rebuild leaves the inner root's module alone.
    expect(req(sharedPath)).toBe(kept);
  });

  it.each([
    ["rebuilt", true],
    ["imported once", false],
  ])("keeps the CommonJS of an entry nested in a rebuilt root (%s)", async (name, rebuilt) => {
    const outerDir = path.join(root, `cjs-${name.replace(" ", "-")}`);
    const innerDir = path.join(outerDir, "inner");
    fs.mkdirSync(innerDir, { recursive: true });
    const innerShared = path.join(innerDir, "shared.cjs");
    const outerShared = path.join(outerDir, "shared.cjs");
    fs.writeFileSync(innerShared, "module.exports = {};\n");
    fs.writeFileSync(outerShared, "module.exports = {};\n");
    const req = createRequire(innerShared);
    let held: unknown;
    if (rebuilt) {
      held = await importRebuiltServerEntry(
        `${pathToFileURL(innerDir).href}/index.js?vinext-rebuild=1`,
        [innerDir],
        req.cache,
        async () => req(innerShared),
      );
    } else {
      registerServerOutputRoots(innerDir);
      held = req(innerShared);
    }
    const outerBefore = req(outerShared);

    await importRebuiltServerEntry(
      `${pathToFileURL(outerDir).href}/index.js?vinext-rebuild=1`,
      [outerDir],
      req.cache,
      async () => undefined,
    );

    expect(req(innerShared)).toBe(held);
    expect(req(outerShared)).not.toBe(outerBefore);
  });

  it("evicts CommonJS cached under a symlinked output root's own path", async () => {
    const realDir = path.join(root, "symlink-real");
    const linkDir = path.join(root, "symlink-link");
    fs.mkdirSync(realDir);
    fs.symlinkSync(realDir, linkDir, "dir");
    // The cache key Node uses under --preserve-symlinks.
    const lexical = path.join(linkDir, "shared.cjs");
    const cache: NodeJS.Require["cache"] = { [lexical]: undefined };

    const kept = await importRebuiltServerEntry(
      `${pathToFileURL(linkDir).href}/index.js?vinext-rebuild=1`,
      [linkDir],
      cache,
      async () => lexical in cache,
    );

    expect(kept).toBe(false);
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

  it.each([
    ["in-thread", []],
    ["off-thread", ["--import", WITHOUT_REGISTER_HOOKS]],
  ])(
    "keeps an entry nested in another's root to itself in Node (%s hook)",
    async (name, preload) => {
      const outerDir = path.join(root, `nested-node-${name}`);
      const innerDir = path.join(outerDir, "inner");
      fs.mkdirSync(innerDir, { recursive: true });
      fs.writeFileSync(path.join(outerDir, "private.mjs"), "export const instance = {};\n");
      fs.writeFileSync(path.join(innerDir, "shared.mjs"), "export const instance = {};\n");
      fs.writeFileSync(
        path.join(outerDir, "index.mjs"),
        [
          'export { instance } from "./private.mjs";',
          'export { instance as inner } from "./inner/shared.mjs";',
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(innerDir, "index.mjs"),
        [
          'export { instance } from "./shared.mjs";',
          'export { instance as outer } from "../private.mjs";',
          "",
        ].join("\n"),
      );
      const [outer, inner] = [outerDir, innerDir].map(
        (dir) => pathToFileURL(path.join(dir, "index.mjs")).href,
      );
      const script = `
        const scope = await import(${JSON.stringify(pathToFileURL(scopeModule).href)});
        const firstOuter = await import(${JSON.stringify(outer)});
        const firstInner = await import(${JSON.stringify(inner)});
        scope.enableRebuildImportScope(${JSON.stringify(outerDir)});
        scope.enableRebuildImportScope(${JSON.stringify(innerDir)});
        const outer2 = await import(${JSON.stringify(`${outer}?vinext-rebuild=2`)});
        const inner2 = await import(${JSON.stringify(`${inner}?vinext-rebuild=3`)});
        console.log(JSON.stringify({
          outerFresh: outer2.instance !== firstOuter.instance,
          outerKeepsInner: outer2.inner === firstInner.instance,
          innerFresh: inner2.instance !== firstInner.instance,
          innerKeepsOuter: inner2.outer === firstOuter.instance,
        }));
      `;
      const { stdout } = await execFileAsync(process.execPath, [
        ...preload,
        "--input-type=module",
        "-e",
        script,
      ]);
      expect(JSON.parse(stdout)).toEqual({
        outerFresh: true,
        outerKeepsInner: true,
        innerFresh: true,
        innerKeepsOuter: true,
      });
    },
    30_000,
  );

  it.each([
    {
      name: "a missing module",
      shared: "export const value = 1;\n",
      extra: undefined,
      error: "ERR_MODULE_NOT_FOUND",
    },
    {
      name: "a thrown evaluation",
      shared: [
        'throw Object.assign(new Error("broken build"), { code: "BROKEN" });',
        "export const value = 1;",
        "",
      ].join("\n"),
      extra: "export const extra = true;\n",
      error: "BROKEN",
    },
  ])(
    "retries a failed rebuilt import with a fresh graph in Node ($name)",
    async ({ name, shared, extra, error }) => {
      const dir = path.join(root, `failed-retry-${name.replaceAll(" ", "-")}`);
      fs.mkdirSync(dir);
      const file = (name: string) => path.join(dir, name);
      fs.writeFileSync(file("shared.mjs"), shared);
      fs.writeFileSync(file("shared.cjs"), "module.exports = { value: 1 };\n");
      if (extra !== undefined) fs.writeFileSync(file("extra.mjs"), extra);
      fs.writeFileSync(
        file("index.mjs"),
        [
          'import { createRequire } from "node:module";',
          'export { value } from "./shared.mjs";',
          'export { extra } from "./extra.mjs";',
          'export const cjs = createRequire(import.meta.url)("./shared.cjs").value;',
          "",
        ].join("\n"),
      );
      const entryUrl = `${pathToFileURL(file("index.mjs")).href}?vinext-rebuild=2`;
      const script = `
        import fs from "node:fs";
        import { createRequire } from "node:module";
        const scope = await import(${JSON.stringify(pathToFileURL(scopeModule).href)});
        const req = createRequire(${JSON.stringify(file("index.mjs"))});
        const importEntry = () =>
          scope.importRebuiltServerEntry(
            ${JSON.stringify(entryUrl)},
            [${JSON.stringify(dir)}],
            req.cache,
            (url = ${JSON.stringify(entryUrl)}) => import(url),
          );
        const first = await importEntry().catch((error) => error);
        // The previous build loads the output's CommonJS meanwhile.
        req("./shared.cjs");
        // The output is complete now.
        fs.writeFileSync(${JSON.stringify(file("shared.mjs"))}, "export const value = 2;\\n");
        fs.writeFileSync(${JSON.stringify(file("shared.cjs"))}, "module.exports = { value: 2 };\\n");
        fs.writeFileSync(${JSON.stringify(file("extra.mjs"))}, "export const extra = true;\\n");
        const retry = await importEntry();
        console.log(JSON.stringify({
          error: first.code,
          value: retry.value,
          cjs: retry.cjs,
          reused: (await importEntry()) === retry,
        }));
      `;
      const { stdout } = await execFileAsync(process.execPath, [
        "--input-type=module",
        "-e",
        script,
      ]);
      expect(JSON.parse(stdout)).toEqual({ error, value: 2, cjs: 2, reused: true });
    },
    30_000,
  );

  it.each([
    ["in-thread", []],
    ["off-thread", ["--import", WITHOUT_REGISTER_HOOKS]],
  ])(
    "keeps a nested entry imported after an outer rebuild to itself in Node (%s hook)",
    async (name, preload) => {
      const outerDir = path.join(root, `late-nested-${name}`);
      const innerDir = path.join(outerDir, "inner");
      fs.mkdirSync(innerDir, { recursive: true });
      fs.writeFileSync(path.join(innerDir, "shared.mjs"), "export const instance = {};\n");
      fs.writeFileSync(path.join(innerDir, "index.mjs"), 'export * from "./shared.mjs";\n');
      fs.writeFileSync(
        path.join(outerDir, "index.mjs"),
        'export const inner = () => import("./inner/shared.mjs");\n',
      );
      const [outer, inner] = [outerDir, innerDir].map(
        (dir) => pathToFileURL(path.join(dir, "index.mjs")).href,
      );
      const script = `
        const scope = await import(${JSON.stringify(pathToFileURL(scopeModule).href)});
        await import(${JSON.stringify(outer)});
        scope.enableRebuildImportScope(${JSON.stringify(outerDir)});
        const rebuiltOuter = await import(${JSON.stringify(`${outer}?vinext-rebuild=2`)});
        // The nested entry's first import, after the outer rebuild's hook.
        scope.registerServerOutputRoots(${JSON.stringify(innerDir)});
        const firstInner = await import(${JSON.stringify(inner)});
        const lazy = await rebuiltOuter.inner();
        console.log(JSON.stringify({ sameInstance: lazy.instance === firstInner.instance }));
      `;
      const { stdout } = await execFileAsync(process.execPath, [
        ...preload,
        "--input-type=module",
        "-e",
        script,
      ]);
      expect(JSON.parse(stdout)).toEqual({ sameInstance: true });
    },
    30_000,
  );

  // A symlinked entry file is imported under its real path, in a directory
  // of its own. Run against the built prod-server, as Node loads it.
  it.each([
    ["in-thread", []],
    ["off-thread", ["--import", WITHOUT_REGISTER_HOOKS]],
  ])(
    "gives a symlinked entry file's real directory the rebuilt modules (%s hook)",
    async (name, preload) => {
      const base = path.join(root, `entry-link-${name}`);
      const serverDir = path.join(base, "server");
      const actualDir = path.join(base, "actual");
      fs.mkdirSync(serverDir, { recursive: true });
      fs.mkdirSync(actualDir, { recursive: true });
      fs.writeFileSync(path.join(actualDir, "dep.mjs"), "export const instance = {};\n");
      const actualEntry = path.join(actualDir, "index.mjs");
      fs.writeFileSync(actualEntry, 'export { instance } from "./dep.mjs";\n');
      const entryPath = path.join(serverDir, "index.mjs");
      fs.symlinkSync(actualEntry, entryPath);
      const script = `
        import fs from "node:fs";
        const { importServerEntryModule } = await import(${JSON.stringify(prodServerModule)});
        const entryPath = ${JSON.stringify(entryPath)};
        const serverDir = ${JSON.stringify(serverDir)};
        const first = await importServerEntryModule(entryPath, serverDir);
        const later = new Date(Date.now() + 60_000);
        fs.utimesSync(${JSON.stringify(actualEntry)}, later, later);
        const rebuilt = await importServerEntryModule(entryPath, serverDir);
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

  it.each([
    ["in-thread", []],
    ["off-thread", ["--import", WITHOUT_REGISTER_HOOKS]],
  ])(
    "keeps the hooks of two loaded copies apart (%s hook)",
    async (name, preload) => {
      const roots = ["a", "b"].map((id) => path.join(root, `two-copies-${name}`, id));
      for (const dir of roots) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "shared.mjs"), "export const instance = {};\n");
        fs.writeFileSync(path.join(dir, "index.mjs"), 'export * from "./shared.mjs";\n');
      }
      const script = `
      import { pathToFileURL } from "node:url";
      const scopeUrl = ${JSON.stringify(pathToFileURL(scopeModule).href)};
      const copies = [await import(scopeUrl + "?copy=1"), await import(scopeUrl + "?copy=2")];
      const entries = ${JSON.stringify(roots)}.map((dir) => pathToFileURL(dir + "/index.mjs").href);
      const first = [];
      for (const [i, dir] of ${JSON.stringify(roots)}.entries()) {
        first.push(await import(entries[i]));
        copies[i].enableRebuildImportScope(dir);
      }
      const fresh = [];
      for (const [i, entry] of entries.entries()) {
        fresh.push((await import(entry + "?vinext-rebuild=2")).instance !== first[i].instance);
      }
      console.log(JSON.stringify(fresh));
    `;
      const { stdout } = await execFileAsync(process.execPath, [
        ...preload,
        "--input-type=module",
        "-e",
        script,
      ]);
      expect(JSON.parse(stdout)).toEqual([true, true]);
    },
    30_000,
  );

  it("registers one off-thread hook however many output roots are enabled", async () => {
    const roots = Array.from({ length: 10 }, (_, id) => path.join(root, "many-roots", `${id}`));
    for (const dir of roots) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "shared.mjs"), "export const instance = {};\n");
      fs.writeFileSync(path.join(dir, "index.mjs"), 'export * from "./shared.mjs";\n');
    }
    const script = `
      import nodeModule from "node:module";
      import { pathToFileURL } from "node:url";
      const register = nodeModule.register;
      let registered = 0;
      nodeModule.register = (...args) => {
        registered++;
        return register.apply(nodeModule, args);
      };
      const scope = await import(${JSON.stringify(pathToFileURL(scopeModule).href)});
      const fresh = [];
      for (const dir of ${JSON.stringify(roots)}) {
        const entry = pathToFileURL(dir + "/index.mjs").href;
        const first = await import(entry);
        scope.enableRebuildImportScope(dir);
        fresh.push((await import(entry + "?vinext-rebuild=2")).instance !== first.instance);
      }
      console.log(JSON.stringify({ registered, fresh: fresh.every(Boolean) }));
    `;
    const { stdout } = await execFileAsync(process.execPath, [
      "--import",
      WITHOUT_REGISTER_HOOKS,
      "--input-type=module",
      "-e",
      script,
    ]);
    expect(JSON.parse(stdout)).toEqual({ registered: 1, fresh: true });
  }, 30_000);
});

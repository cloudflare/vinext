import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  importServerEntryModule,
  rememberCurrentServerEntryImportMtime,
  resolveServerEntryImportUrl,
} from "../packages/vinext/src/server/prod-server.js";

/**
 * Unit tests for the production server's entry import helper.
 *
 * The helper must satisfy two requirements that used to conflict:
 *
 * 1. The first import of a built entry must use the bare (query-less)
 *    canonical file:// URL, so emitted chunks that import the entry back by
 *    bare specifier or via realpath-derived URLs resolve to the SAME module
 *    instance. The previous unconditional
 *    `?t=<mtime>` query created a second instance of the whole server bundle
 *    and module-level singletons diverged.
 *
 * 2. Re-importing the same path after a rebuild (test suites rebuilding a
 *    fixture to the same output path within one process) must still load the
 *    fresh build, not Node's cached copy — the reason the `?vinext-rebuild=` query
 *    existed in the first place.
 *
 * The URL choice is asserted via resolveServerEntryImportUrl: Node's
 * native ESM loader keys its cache on the full URL (query included), so the
 * chosen URL fully determines the cache behavior. (The end-to-end module
 * identity for the bare-URL case is additionally covered here and by the
 * production-server integration test; the rebuild case cannot be asserted
 * end-to-end under the Vitest module runner, which does not replicate
 * Node's query-sensitive ESM cache for externalized files.)
 */
describe("server entry import URL resolution", () => {
  const tmpDirs: string[] = [];
  const originalRequire = Object.getOwnPropertyDescriptor(globalThis, "require");

  function makeTmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-entry-import-"));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    if (originalRequire) {
      Object.defineProperty(globalThis, "require", originalRequire);
    } else {
      Reflect.deleteProperty(globalThis, "require");
    }
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("uses the bare canonical URL for the first import of a path", () => {
    const dir = makeTmpDir();
    const entryPath = path.join(dir, "entry.mjs");
    fs.writeFileSync(entryPath, `export const state = {};\n`);

    const url = resolveServerEntryImportUrl(entryPath);

    expect(url).toBe(pathToFileURL(fs.realpathSync.native(entryPath)).href);
    expect(url).not.toContain("?");
  });

  it("keeps the bare URL for repeated imports of an unchanged build", () => {
    const dir = makeTmpDir();
    const entryPath = path.join(dir, "entry.mjs");
    fs.writeFileSync(entryPath, `export const state = {};\n`);

    const first = resolveServerEntryImportUrl(entryPath);
    const second = resolveServerEntryImportUrl(entryPath);

    expect(second).toBe(first);
    expect(second).not.toContain("?");
  });

  it("resolves symlinked paths to the same canonical bare URL", () => {
    const dir = makeTmpDir();
    const realDir = path.join(dir, "real");
    const linkDir = path.join(dir, "link");
    fs.mkdirSync(realDir);
    fs.symlinkSync(realDir, linkDir, "junction");
    const realEntryPath = path.join(realDir, "entry.mjs");
    fs.writeFileSync(realEntryPath, `export const state = {};\n`);

    const viaLink = resolveServerEntryImportUrl(path.join(linkDir, "entry.mjs"));
    const viaReal = resolveServerEntryImportUrl(realEntryPath);

    expect(viaLink).toBe(viaReal);
    expect(viaLink).not.toContain("?");
  });

  it("cache-busts only when the same path is reimported after a rebuild", () => {
    const dir = makeTmpDir();
    const entryPath = path.join(dir, "entry.mjs");

    fs.writeFileSync(entryPath, `export const state = { marker: "build-1" };\n`);
    const firstBuildUrl = resolveServerEntryImportUrl(entryPath);
    expect(firstBuildUrl).not.toContain("?");

    // Rebuild to the same path with a guaranteed-different mtime.
    fs.writeFileSync(entryPath, `export const state = { marker: "build-2" };\n`);
    const bumped = new Date(Date.now() + 10_000);
    fs.utimesSync(entryPath, bumped, bumped);
    const rebuiltMtime = fs.statSync(entryPath).mtimeMs;

    const secondBuildUrl = resolveServerEntryImportUrl(entryPath);
    expect(secondBuildUrl).toBe(`${firstBuildUrl}?vinext-rebuild=${rebuiltMtime}`);

    // Importing again without another rebuild keeps the busted URL stable,
    // so the rebuilt module instance is reused rather than re-evaluated or
    // replaced by the original bare-URL cache entry.
    const thirdImportUrl = resolveServerEntryImportUrl(entryPath);
    expect(thirdImportUrl).toBe(secondBuildUrl);
  });

  it("can keep the bare URL after a same-process global-only entry injection", () => {
    const dir = makeTmpDir();
    const entryPath = path.join(dir, "entry.mjs");

    fs.writeFileSync(entryPath, `export const state = { marker: "build-1" };\n`);
    const firstBuildUrl = resolveServerEntryImportUrl(entryPath);
    expect(firstBuildUrl).not.toContain("?");

    fs.writeFileSync(
      entryPath,
      [
        'globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS = [["/blog/:slug",["/blog/post-a"]]];',
        `export const state = { marker: "build-1" };`,
        "",
      ].join("\n"),
    );
    const bumped = new Date(Date.now() + 10_000);
    fs.utimesSync(entryPath, bumped, bumped);

    rememberCurrentServerEntryImportMtime(entryPath);
    expect(resolveServerEntryImportUrl(entryPath)).toBe(firstBuildUrl);

    // A later rebuild is still told apart from the injected build.
    const rebuilt = new Date(Date.now() + 20_000);
    fs.utimesSync(entryPath, rebuilt, rebuilt);
    expect(resolveServerEntryImportUrl(entryPath)).toContain("?vinext-rebuild=");
  });

  it("shares the module instance with chunks that import the entry by bare specifier", async () => {
    const dir = makeTmpDir();
    const entryPath = path.join(dir, "entry.mjs");
    const chunkPath = path.join(dir, "chunk.mjs");
    fs.writeFileSync(entryPath, `export const state = { ready: false };\n`);
    fs.writeFileSync(chunkPath, `export { state } from "./entry.mjs";\n`);

    const entry = await importServerEntryModule(entryPath);
    entry.state.ready = true;

    // The chunk resolves "./entry.mjs" bare — exactly like a code-split
    // server chunk importing the entry back. It must observe the same
    // instance the server is using, not a second evaluation.
    const chunk = await import(pathToFileURL(fs.realpathSync.native(chunkPath)).href);
    expect(chunk.state).toBe(entry.state);
    expect(chunk.state.ready).toBe(true);
  });

  it("refreshes the output root's build values for a rebuilt nested entry", async () => {
    const dir = makeTmpDir();
    const fixtureDir = path.resolve(import.meta.dirname, "fixtures/prod-server-nested-entry");
    fs.cpSync(fixtureDir, dir, { recursive: true });
    const serverDir = path.join(dir, "server");
    const entryPath = path.join(serverDir, "entries", "index.js");
    const leafPath = path.join(serverDir, "__vinext_build_values.js");
    const buildTime = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(leafPath, buildTime, buildTime);

    expect((await importServerEntryModule(entryPath, serverDir)).readBuildId()).toBe("first");

    // Rebuild to the same path: only the fixed-name leaf's contents change.
    // The entry keeps its bytes and mtime, and the leaf keeps its mtime too.
    fs.copyFileSync(path.join(dir, "rebuild", "__vinext_build_values.js"), leafPath);
    fs.utimesSync(leafPath, buildTime, buildTime);

    // Concurrent imports after the rebuild all wait for the refresh.
    const builds = await Promise.all(
      [0, 1].map(() =>
        importServerEntryModule(entryPath, serverDir).then((entry) => entry.readBuildId()),
      ),
    );
    expect(builds).toEqual(["second", "second"]);
    // The entry is evaluated again, so its top-level reads see the new values.
    expect((await importServerEntryModule(entryPath, serverDir)).buildId).toBe("second");
  });

  it("rebinds require relative to each ESM server entry", async () => {
    function writeEntry(value: string): string {
      const dir = makeTmpDir();
      const entryPath = path.join(dir, "entry.mjs");
      fs.writeFileSync(
        path.join(dir, "entry-relative.cjs"),
        `module.exports = { value: ${JSON.stringify(value)} };\n`,
      );
      fs.writeFileSync(
        entryPath,
        'export const loaded = globalThis.require("./entry-relative.cjs").value;\n',
      );
      return entryPath;
    }

    Object.defineProperty(globalThis, "require", {
      configurable: true,
      value: () => ({ value: "wrong pre-existing resolver" }),
      writable: true,
    });

    const [first, second] = await Promise.all([
      importServerEntryModule(writeEntry("first entry")),
      importServerEntryModule(writeEntry("second entry")),
    ]);
    expect(first.loaded).toBe("first entry");
    expect(second.loaded).toBe("second entry");
  });

  it("requires a rebuild's own CommonJS modules", async () => {
    const dir = makeTmpDir();
    const entryPath = path.join(dir, "entry.mjs");
    const dependencyPath = path.join(dir, "node_modules", "dep", "index.cjs");
    fs.mkdirSync(path.dirname(dependencyPath), { recursive: true });
    function writeBuild(value: string, mtime: Date): void {
      fs.writeFileSync(
        path.join(dir, "entry-relative.cjs"),
        `module.exports = { value: ${JSON.stringify(value)} };\n`,
      );
      fs.writeFileSync(dependencyPath, `module.exports = { value: ${JSON.stringify(value)} };\n`);
      fs.writeFileSync(
        entryPath,
        [
          'export const local = globalThis.require("./entry-relative.cjs");',
          "export const loaded = local.value;",
          'export const dependency = globalThis.require("./node_modules/dep/index.cjs").value;',
          "",
        ].join("\n"),
      );
      fs.utimesSync(entryPath, mtime, mtime);
    }

    writeBuild("first", new Date("2026-01-01T00:00:00Z"));
    const first = await importServerEntryModule(entryPath);
    expect([first.loaded, first.dependency]).toEqual(["first", "first"]);

    // Rebuild to the same path: the output's own CommonJS module is loaded
    // again, while a package below it stays the instance already loaded.
    writeBuild("second", new Date("2026-01-02T00:00:00Z"));
    const second = await importServerEntryModule(entryPath);
    expect([second.loaded, second.dependency]).toEqual(["second", "first"]);

    // Importing the rebuilt entry again keeps the instance its graph loaded:
    // the entry and a later require() share it.
    const again = await importServerEntryModule(entryPath);
    expect(again).toBe(second);
    expect(createRequire(entryPath)("./entry-relative.cjs")).toBe(second.local);
  });

  it("loads a fresh graph when a rebuild returns to an earlier build", async () => {
    const dir = makeTmpDir();
    const entryPath = path.join(dir, "entry.mjs");
    function writeBuild(value: string, mtime: Date): void {
      fs.writeFileSync(
        path.join(dir, "entry-relative.cjs"),
        `module.exports = { value: ${JSON.stringify(value)} };\n`,
      );
      fs.writeFileSync(
        entryPath,
        [
          'export const local = globalThis.require("./entry-relative.cjs");',
          "export const loaded = local.value;",
          "",
        ].join("\n"),
      );
      fs.utimesSync(entryPath, mtime, mtime);
    }
    const firstTime = new Date("2026-01-01T00:00:00Z");
    const secondTime = new Date("2026-01-02T00:00:00Z");

    writeBuild("first", firstTime);
    const first = await importServerEntryModule(entryPath);
    writeBuild("second", secondTime);
    const second = await importServerEntryModule(entryPath);
    expect(second.loaded).toBe("second");

    // Restore the first build, its mtime included, and then the second: each
    // change of build is a graph of its own, whose CommonJS is the one a
    // later require() returns, never the instance an earlier graph cached.
    for (const [value, mtime, earlier] of [
      ["first", firstTime, first],
      ["second", secondTime, second],
    ] as const) {
      writeBuild(value, mtime);
      const restored = await importServerEntryModule(entryPath);
      expect(restored).not.toBe(earlier);
      expect(restored.loaded).toBe(value);
      expect(createRequire(entryPath)("./entry-relative.cjs")).toBe(restored.local);
    }
  });

  it("keeps a first import's CommonJS while a rebuild of it waits", async () => {
    const dir = makeTmpDir();
    const entryPath = path.join(dir, "entry.mjs");
    fs.writeFileSync(path.join(dir, "shared.cjs"), "module.exports = {};\n");
    const gate = globalThis as typeof globalThis & { __vinextFirstImportPause?: Promise<void> };
    let release!: () => void;
    gate.__vinextFirstImportPause = new Promise<void>((resolve) => (release = resolve));
    fs.writeFileSync(
      entryPath,
      [
        'const before = globalThis.require("./shared.cjs");',
        "await globalThis.__vinextFirstImportPause;",
        'export const consistent = before === globalThis.require("./shared.cjs");',
        "",
      ].join("\n"),
    );
    fs.utimesSync(entryPath, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));

    try {
      const first = importServerEntryModule(entryPath);
      // Let the first import reach its pause, then rebuild the entry.
      await new Promise((resolve) => setTimeout(resolve, 20));
      fs.utimesSync(entryPath, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
      const rebuilt = importServerEntryModule(entryPath);
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();

      expect((await first).consistent).toBe(true);
      expect((await rebuilt).consistent).toBe(true);
    } finally {
      delete gate.__vinextFirstImportPause;
    }
  });
});

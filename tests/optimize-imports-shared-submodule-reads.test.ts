/**
 * A sub-module already in the export-map cache must not be read from disk
 * again, nor its failed candidate paths probed again, when a later walk
 * reaches it through `export *`.
 */
import { describe, it, expect } from "vite-plus/test";
import {
  buildBarrelExportMap,
  forgetWildcardResolutions,
} from "../packages/vinext/src/plugins/optimize-imports.js";

function createFiles(files: Map<string, string>) {
  const reads: string[] = [];
  const readFile = async (p: string): Promise<string | null> => {
    reads.push(p);
    return files.get(p) ?? null;
  };
  return { reads, readFile };
}

describe("buildBarrelExportMap shared sub-modules", () => {
  it("does not re-read a cached sub-module reached from a second barrel", async () => {
    const root = "/fake/shared-submodules";
    const submodules = 10;
    const files = new Map<string, string>();
    // Extensionless specifiers, so each one probes `./modN` before `./modN.js`.
    const barrel = Array.from({ length: submodules }, (_, i) => `export * from "./mod${i}";`).join(
      "\n",
    );
    files.set(`${root}/a.js`, barrel);
    files.set(`${root}/b.js`, barrel);
    for (let i = 0; i < submodules; i++) {
      files.set(`${root}/mod${i}.js`, `export function fn${i}() {}`);
    }
    const { reads, readFile } = createFiles(files);
    const cache = new Map();

    const mapA = await buildBarrelExportMap(`${root}/a.js`, readFile, cache);
    expect(mapA?.size).toBe(submodules);
    for (let i = 0; i < submodules; i++) {
      expect(cache.has(`${root}/mod${i}.js`)).toBe(true);
    }

    reads.length = 0;
    const mapB = await buildBarrelExportMap(`${root}/b.js`, readFile, cache);
    expect(mapB?.size).toBe(submodules);
    expect(mapB?.get("fn3")).toEqual({
      source: `${root}/mod3.js`,
      isNamespace: false,
      originalName: "fn3",
    });

    // Walking the second barrel only needs to read its own entry: every
    // sub-module it re-exports is already in the cache.
    expect(reads).toEqual([`${root}/b.js`]);
  });

  it("does not probe a missing sub-module again from a second barrel", async () => {
    const root = "/fake/missing-submodule";
    const barrel = `export * from "./missing";\nexport const own = 1;`;
    const files = new Map([
      [`${root}/a.js`, barrel],
      [`${root}/b.js`, barrel],
    ]);
    const { reads, readFile } = createFiles(files);
    const cache = new Map();

    expect([...((await buildBarrelExportMap(`${root}/a.js`, readFile, cache)) ?? [])]).toEqual([
      ["own", { source: `${root}/a.js`, isNamespace: false, originalName: "own" }],
    ]);
    // The first walk tried every candidate path.
    expect(reads.length).toBeGreaterThan(10);

    reads.length = 0;
    expect((await buildBarrelExportMap(`${root}/b.js`, readFile, cache))?.has("own")).toBe(true);
    expect(reads).toEqual([`${root}/b.js`]);
  });

  it("reads a sub-module reached twice in one walk once, and maps it for both", async () => {
    const root = "/fake/diamond";
    const files = new Map([
      [`${root}/index.js`, `export * from "./a.js";\nexport * from "./b.js";`],
      [`${root}/a.js`, `export * from "./shared.js";\nexport const a = 1;`],
      [`${root}/b.js`, `export * from "./shared.js";\nexport const b = 1;`],
      [`${root}/shared.js`, `export const shared = 1;`],
    ]);
    const { reads, readFile } = createFiles(files);
    const cache = new Map();

    const map = await buildBarrelExportMap(`${root}/index.js`, readFile, cache);
    expect([...(map?.keys() ?? [])].sort()).toEqual(["a", "b", "shared"]);
    expect(reads.filter((p) => p === `${root}/shared.js`)).toHaveLength(1);
    // `b.js` re-exports `shared` too, so its own cached map holds it.
    expect(new Set(cache.get(`${root}/b.js`).keys())).toEqual(new Set(["b", "shared"]));
  });

  it("does not keep a resolution probed before the resolutions were forgotten", async () => {
    const root = "/fake/invalidated-probe";
    const files = new Map([
      [`${root}/index.js`, `export * from "./value";`],
      [`${root}/value.ts`, `export const fromTs = 1;`],
    ]);
    // Hold the first probe of `value.js` until the test lets it go, and answer
    // it as the disk was when it started: no such file.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let probing!: () => void;
    const probed = new Promise<void>((resolve) => (probing = resolve));
    let held = false;
    const readFile = async (p: string): Promise<string | null> => {
      if (p === `${root}/value.js` && !held) {
        held = true;
        probing();
        await released;
        return null;
      }
      return files.get(p) ?? null;
    };
    const cache = new Map();

    const walk = buildBarrelExportMap(`${root}/index.js`, readFile, cache);
    await probed;
    // `value.js` is created while the probe is in flight, and the plugin's
    // `watchChange` forgets the resolutions for the create event.
    files.set(`${root}/value.js`, `export const fromJs = 1;`);
    forgetWildcardResolutions(cache);
    release();
    await walk;

    // An update to the barrel drops its map, but keeps the resolutions.
    cache.delete(`${root}/index.js`);
    const map = await buildBarrelExportMap(`${root}/index.js`, readFile, cache);
    expect([...(map?.keys() ?? [])]).toEqual(["fromJs"]);
  });

  it("does not trust a sub-module mapped by a read from before its file was deleted", async () => {
    const root = "/fake/deleted-during-read";
    const files = new Map([
      [`${root}/index.js`, `export * from "./value";`],
      [`${root}/value.js`, `export const fromJs = 1;`],
      [`${root}/value.ts`, `export const fromTs = 1;`],
    ]);
    // Hold the first read of `value.js`, and answer it as the disk was when it
    // started: the file still there.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let reading!: () => void;
    const read = new Promise<void>((resolve) => (reading = resolve));
    let held = false;
    const readFile = async (p: string): Promise<string | null> => {
      if (p === `${root}/value.js` && !held) {
        held = true;
        const content = files.get(p) ?? null;
        reading();
        await released;
        return content;
      }
      return files.get(p) ?? null;
    };
    const cache = new Map();

    const walk = buildBarrelExportMap(`${root}/index.js`, readFile, cache);
    await read;
    // `value.js` is deleted while it is read. No export map holds it yet, so
    // the plugin's `watchChange` only forgets the resolutions.
    files.delete(`${root}/value.js`);
    forgetWildcardResolutions(cache);
    release();
    await walk;
    // The old walk still mapped the deleted file.
    expect(cache.has(`${root}/value.js`)).toBe(true);

    cache.delete(`${root}/index.js`);
    const map = await buildBarrelExportMap(`${root}/index.js`, readFile, cache);
    expect([...(map?.keys() ?? [])]).toEqual(["fromTs"]);
  });
});

import { execFile } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vite-plus/test";
import { REBUILD_IMPORT_PARAM } from "../packages/vinext/src/server/rebuild-import-param.js";
import { propagateRebuildQueryWithin } from "../packages/vinext/src/server/rebuild-import-scope.js";

const execFileAsync = promisify(execFile);
const RESOLVE_TS_SOURCES = pathToFileURL(
  path.resolve(import.meta.dirname, "./fixtures/resolve-ts-sources.mjs"),
).href;
const WITHOUT_REGISTER_HOOKS = pathToFileURL(
  path.resolve(import.meta.dirname, "./fixtures/without-register-hooks.mjs"),
).href;
const scopeModule = pathToFileURL(
  path.resolve(import.meta.dirname, "../packages/vinext/src/server/rebuild-import-scope.ts"),
).href;
const fixture = path.resolve(import.meta.dirname, "./fixtures/prod-server-rebuild");

const server = "file:///app/dist/server/";
const entry = `${server}index.js?vinext-rebuild=1-abc`;

function propagate(url: string, parentURL: string, groups: string[][] = [[server]]): string {
  return propagateRebuildQueryWithin(url, parentURL, groups, REBUILD_IMPORT_PARAM);
}

describe("rebuild import scope", () => {
  it("passes a rebuilt parent's query on within its output root", () => {
    expect(propagate(`${server}ssr/index.js`, entry)).toBe(
      `${server}ssr/index.js?vinext-rebuild=1-abc`,
    );
    // A chunk importing the entry back gets the entry's own URL.
    expect(propagate(`${server}index.js`, `${server}_next/static/a.js?vinext-rebuild=1-abc`)).toBe(
      entry,
    );
  });

  it("keeps a query or fragment the import already has", () => {
    const chunk = `${server}_next/static/chunk.js`;
    expect(propagate(`${chunk}?mode=x`, entry)).toBe(`${chunk}?mode=x&vinext-rebuild=1-abc`);
    expect(propagate(`${chunk}#part`, entry)).toBe(`${chunk}?vinext-rebuild=1-abc#part`);
    expect(propagate(`${chunk}?mode=x#part`, entry)).toBe(
      `${chunk}?mode=x&vinext-rebuild=1-abc#part`,
    );
    // A token the URL already has is left as it is.
    expect(propagate(`${chunk}?vinext-rebuild=2`, entry)).toBe(`${chunk}?vinext-rebuild=2`);
  });

  it("passes the token between the roots of one entry, and only those", () => {
    const groups = [["file:///app/entry/", "file:///app/generated/"], ["file:///app/other/"]];
    const generated = "file:///app/generated/values.js";
    expect(propagate(generated, "file:///app/entry/index.js?vinext-rebuild=6", groups)).toBe(
      `${generated}?vinext-rebuild=6`,
    );
    expect(propagate(generated, "file:///app/other/index.js?vinext-rebuild=7", groups)).toBe(
      generated,
    );
  });

  it("leaves packages below the output root alone, from the root down", () => {
    const output = "file:///app/node_modules/app/dist/server/";
    const rebuilt = `${output}index.js?vinext-rebuild=3`;
    // An output root that itself sits in a node_modules directory is scoped.
    expect(propagate(`${output}chunk.js`, rebuilt, [[output]])).toBe(
      `${output}chunk.js?vinext-rebuild=3`,
    );
    // A package below it is still a dependency.
    const nested = `${output}node_modules/pkg/index.js`;
    expect(propagate(nested, rebuilt, [[output]])).toBe(nested);
  });

  it("leaves other imports alone", () => {
    const chunk = `${server}_next/static/chunk.js`;
    // The first build's graph, imported by bare URL.
    expect(propagate(chunk, `${server}index.js`)).toBe(chunk);
    // Built-ins, packages and modules outside the output root stay shared.
    expect(propagate("node:fs", entry)).toBe("node:fs");
    const dependency = "file:///app/node_modules/react/index.js";
    expect(propagate(dependency, entry)).toBe(dependency);
    const outside = "file:///app/other/index.js";
    expect(propagate(outside, entry)).toBe(outside);
    // A rebuilt parent outside any registered output root.
    expect(propagate(outside, `${outside}?vinext-rebuild=1-abc`)).toBe(outside);
  });

  // Node's own ESM loader, which the Vitest module runner does not use. The
  // off-thread hook is what Node 22.0 to 22.14, without module.registerHooks,
  // run. The second entry's roots are enabled after the hook is registered.
  it.each([
    ["in-thread", []],
    ["off-thread", ["--import", WITHOUT_REGISTER_HOOKS]],
  ])(
    "gives a rebuilt entry a module graph of its own in Node (%s hook)",
    async (_name, preload) => {
      const graphDir = path.join(fixture, "graph");
      const graphEntry = pathToFileURL(path.join(graphDir, "index.mjs")).href;
      const outsideEntry = pathToFileURL(path.join(fixture, "outside", "entry", "index.mjs")).href;
      const script = `
        const scope = await import(${JSON.stringify(scopeModule)});
        const first = await import(${JSON.stringify(graphEntry)});
        await (await first.chunk()).marker;
        const rebuiltUrl = ${JSON.stringify(`${graphEntry}?vinext-rebuild=2`)};
        const rebuilt = await scope.importRebuiltServerEntry(rebuiltUrl, [${JSON.stringify(graphDir)}], {}, () => import(rebuiltUrl));
        const rebuiltChunk = await rebuilt.chunk();

        const outsideFirst = await import(${JSON.stringify(outsideEntry)});
        const outsideUrl = ${JSON.stringify(`${outsideEntry}?vinext-rebuild=2`)};
        const outsideRebuilt = await scope.importRebuiltServerEntry(
          outsideUrl,
          [${JSON.stringify(path.join(fixture, "outside", "server"))}, ${JSON.stringify(path.join(fixture, "outside", "entry"))}],
          {},
          () => import(outsideUrl),
        );
        console.log(JSON.stringify({
          freshShared: rebuilt.instance !== first.instance,
          freshQueried: rebuilt.queried !== first.queried,
          chunkShared: rebuiltChunk.instance === rebuilt.instance,
          chunkQueried: rebuiltChunk.queried === rebuilt.queried,
          chunkEntry: rebuiltChunk.marker === rebuilt.marker,
          firstChunkEntry: (await first.chunk()).marker === first.marker,
          outsideFresh: outsideRebuilt.instance !== outsideFirst.instance,
        }));
      `;
      const { stdout } = await execFileAsync(process.execPath, [
        "--import",
        RESOLVE_TS_SOURCES,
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
        outsideFresh: true,
      });
    },
    30_000,
  );

  // Node 22.0 to 22.14 under the permission model without --allow-worker
  // refuse module.register. The rebuilt entry is then loaded as it was before
  // the scope existed: re-evaluated under its own URL, with the previous
  // build's other modules and CommonJS kept.
  it("loads a rebuilt entry as before when the permission model refuses the hook", async () => {
    const graphDir = path.join(fixture, "graph");
    const graphEntry = pathToFileURL(path.join(graphDir, "index.mjs")).href;
    const cachedCommonJs = path.join(graphDir, "cached.cjs");
    const script = `
      const scope = await import(${JSON.stringify(scopeModule)});
      const first = await import(${JSON.stringify(graphEntry)});
      const rebuiltUrl = ${JSON.stringify(`${graphEntry}?vinext-rebuild=2`)};
      const cache = { [${JSON.stringify(cachedCommonJs)}]: {} };
      const rebuilt = await scope.importRebuiltServerEntry(rebuiltUrl, [${JSON.stringify(graphDir)}], cache, () => import(rebuiltUrl));
      console.log(JSON.stringify({
        freshEntry: rebuilt.marker !== first.marker,
        sharedKept: rebuilt.instance === first.instance,
        commonJsKept: Object.keys(cache),
      }));
    `;
    const { stdout } = await execFileAsync(process.execPath, [
      "--permission",
      "--allow-fs-read=*",
      "--import",
      RESOLVE_TS_SOURCES,
      "--import",
      WITHOUT_REGISTER_HOOKS,
      "--input-type=module",
      "-e",
      script,
    ]);
    expect(JSON.parse(stdout)).toEqual({
      freshEntry: true,
      sharedKept: true,
      commonJsKept: [cachedCommonJs],
    });
  }, 30_000);
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  NITRO_PRERENDER_OUTPUT_DIR,
  emitNitroPrerenderOutput,
} from "../packages/vinext/src/build/nitro-prerender-output.js";
import {
  NITRO_PRERENDER_DIR_KEY,
  withNitroPrerenderSeed,
} from "../packages/vinext/src/server/nitro-prerender-seed.js";
import type { PrerenderFiles } from "../packages/vinext/src/server/prerender-files.js";

// #3431: a Nitro build's server output (`.output/server`) has to carry the
// prerender output, the way `vinext start` reads it from `dist/server`, and
// the service Nitro dispatches to has to seed it before its first request.

const tmpDirs: string[] = [];

function makeServerDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-nitro-prerender-"));
  tmpDirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    const filePath = path.join(dir, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }
  return dir;
}

const dirSymbol = Symbol.for(NITRO_PRERENDER_DIR_KEY);

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  Reflect.deleteProperty(globalThis, dirSymbol);
  vi.restoreAllMocks();
});

describe("emitNitroPrerenderOutput", () => {
  it("ships the manifest and every prerendered file under vinext-prerender/", () => {
    const manifestDir = makeServerDir({
      "vinext-prerender.json": '{"routes":[]}',
      "prerendered-routes/index.html": "<p>home</p>",
      "prerendered-routes/blog/post.html": "<p>post</p>",
      "prerendered-routes/blog/post.rsc": "0:[]",
    });
    const emitted = new Map<string, string>();

    const shipped = emitNitroPrerenderOutput({
      manifestDir,
      bundle: {},
      emitAsset: (fileName, source) => emitted.set(fileName, Buffer.from(source).toString()),
    });

    expect(shipped).toBe(true);
    expect(Object.fromEntries(emitted)).toEqual({
      [`${NITRO_PRERENDER_OUTPUT_DIR}/vinext-prerender.json`]: '{"routes":[]}',
      [`${NITRO_PRERENDER_OUTPUT_DIR}/prerendered-routes/index.html`]: "<p>home</p>",
      [`${NITRO_PRERENDER_OUTPUT_DIR}/prerendered-routes/blog/post.html`]: "<p>post</p>",
      [`${NITRO_PRERENDER_OUTPUT_DIR}/prerendered-routes/blog/post.rsc`]: "0:[]",
    });
  });

  it("records the output directory, relative to each entry chunk, and leaves other chunks alone", () => {
    const manifestDir = makeServerDir({ "vinext-prerender.json": "{}" });
    const bundle = {
      "index.mjs": { type: "chunk", fileName: "index.mjs", code: "entry();", isEntry: true },
      "_ssr/index.mjs": {
        type: "chunk",
        fileName: "_ssr/index.mjs",
        code: "ssr();",
        isEntry: true,
      },
      "_libs/react.mjs": {
        type: "chunk",
        fileName: "_libs/react.mjs",
        code: "react();",
        isEntry: false,
      },
      "style.css": { type: "asset", fileName: "style.css" },
    };

    emitNitroPrerenderOutput({ manifestDir, bundle, emitAsset: () => {} });

    const record = (url: string) =>
      `globalThis[Symbol.for("${NITRO_PRERENDER_DIR_KEY}")] ??= new URL("${url}", import.meta.url).href;`;
    // Appended, so the chunk's own lines (and its source map) don't move.
    expect(bundle["index.mjs"].code.startsWith("entry();\n")).toBe(true);
    expect(bundle["index.mjs"].code).toContain(record(`./${NITRO_PRERENDER_OUTPUT_DIR}/`));
    expect(bundle["_ssr/index.mjs"].code).toContain(record(`../${NITRO_PRERENDER_OUTPUT_DIR}/`));
    expect(bundle["_libs/react.mjs"].code).toBe("react();");
  });

  it("ships nothing when the build prerendered nothing", () => {
    const manifestDir = makeServerDir({});
    const bundle = {
      "index.mjs": { type: "chunk", fileName: "index.mjs", code: "entry();", isEntry: true },
    };
    const emitAsset = vi.fn();

    expect(emitNitroPrerenderOutput({ manifestDir, bundle, emitAsset })).toBe(false);
    expect(emitAsset).not.toHaveBeenCalled();
    expect(bundle["index.mjs"].code).toBe("entry();");
  });
});

describe("withNitroPrerenderSeed", () => {
  it("passes requests straight through when no prerender output was shipped", async () => {
    const seed = vi.fn(async () => 0);
    const entry = withNitroPrerenderSeed({ fetch: () => new Response("live") }, seed);

    const response = await entry.fetch(new Request("http://localhost/"));

    expect(await response.text()).toBe("live");
    expect(seed).not.toHaveBeenCalled();
  });

  it("seeds once, from the shipped directory, before the first request is handled", async () => {
    const serverDir = makeServerDir({ "vinext-prerender.json": "{}" });
    Reflect.set(globalThis, dirSymbol, pathToFileURL(`${serverDir}/`).href);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const order: string[] = [];
    const seed = vi.fn(async (dir: string | PrerenderFiles) => {
      order.push(`seed:${typeof dir === "string" ? path.resolve(dir) : "files"}`);
      return 2;
    });
    const entry = withNitroPrerenderSeed(
      {
        fetch: (request: Request) => {
          order.push(`fetch:${new URL(request.url).pathname}`);
          return new Response("ok");
        },
      },
      seed,
    );

    await Promise.all([
      entry.fetch(new Request("http://localhost/a")),
      entry.fetch(new Request("http://localhost/b")),
    ]);
    await entry.fetch(new Request("http://localhost/c"));

    expect(seed).toHaveBeenCalledTimes(1);
    expect(order).toEqual([`seed:${path.resolve(serverDir)}`, "fetch:/a", "fetch:/b", "fetch:/c"]);
    expect(console.log).toHaveBeenCalledWith(
      "[vinext] Seeded 2 pre-rendered routes into memory cache",
    );
  });

  it("keeps serving when seeding fails", async () => {
    const serverDir = makeServerDir({});
    Reflect.set(globalThis, dirSymbol, pathToFileURL(`${serverDir}/`).href);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const entry = withNitroPrerenderSeed({ fetch: () => new Response("rendered") }, async () => {
      throw new Error("bad manifest");
    });

    const response = await entry.fetch(new Request("http://localhost/"));

    expect(await response.text()).toBe("rendered");
    expect(console.error).toHaveBeenCalledWith(
      "[vinext] Failed to seed pre-rendered routes:",
      expect.any(Error),
    );
  });
});

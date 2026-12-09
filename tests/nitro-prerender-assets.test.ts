import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  NITRO_PRERENDER_ASSETS_PLUGIN_ID,
  createNitroPrerenderAssetsPlugin,
  registerNitroPrerenderAssetsPlugin,
} from "../packages/vinext/src/build/nitro-prerender-output.js";
import {
  NITRO_PRERENDER_ASSETS_KEY,
  decodeNitroPrerenderAssets,
  withNitroPrerenderSeed,
} from "../packages/vinext/src/server/nitro-prerender-seed.js";
import {
  createMemoryPrerenderFiles,
  readPrerenderText,
  type PrerenderFiles,
} from "../packages/vinext/src/server/prerender-files.js";
import { seedMemoryCacheFromPrerender } from "../packages/vinext/src/server/seed-cache.js";

// #3431 on a Nitro preset without a filesystem (Cloudflare, Deno Deploy, the
// Vercel and Netlify edge presets): the prerender output can't ship as files
// beside the server entry, so a Nitro plugin the build generates carries it
// inline and hands it to the seed. Nitro's server assets can't carry it: under
// Vite, a bundled `.html` asset is parsed as an HTML entry and fails the build.

const assetsSymbol = Symbol.for(NITRO_PRERENDER_ASSETS_KEY);
const tmpDirs: string[] = [];

function makeServerDir(files: Record<string, string | Uint8Array>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-nitro-assets-"));
  tmpDirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    const filePath = path.join(dir, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }
  return dir;
}

/** Evaluate the generated plugin module and run its default export. */
async function runPlugin(source: string): Promise<void> {
  expect(source).toContain("export default function ");
  const body = source.replace("export default function ", "return function ");
  const plugin = vm.runInThisContext(`(function () {\n${body}\n})()`) as () => void;
  plugin();
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  Reflect.deleteProperty(globalThis, assetsSymbol);
  vi.restoreAllMocks();
});

describe("registerNitroPrerenderAssetsPlugin", () => {
  it("registers the plugin on a preset without a filesystem, rendered when Nitro bundles it", () => {
    let manifestDir: string | undefined;
    const options: Parameters<typeof registerNitroPrerenderAssetsPlugin>[0] = {
      node: false,
      preset: "cloudflare-module",
    };
    registerNitroPrerenderAssetsPlugin(options, () => manifestDir);
    registerNitroPrerenderAssetsPlugin(options, () => manifestDir);

    expect(options.plugins).toEqual([NITRO_PRERENDER_ASSETS_PLUGIN_ID]);
    const template = options.virtual?.[NITRO_PRERENDER_ASSETS_PLUGIN_ID];
    expect(typeof template).toBe("function");

    // The prerender phase runs after setup and before Nitro renders the module.
    manifestDir = makeServerDir({ "vinext-prerender.json": "{}" });
    expect((template as () => string)()).toContain(
      JSON.stringify({ "vinext-prerender.json": Buffer.from("{}").toString("base64") }),
    );
  });

  it("leaves Node presets, dev and Nitro's own prerenderer alone", () => {
    for (const options of [
      { node: true, preset: "node-server" },
      { node: false, dev: true },
      { node: false, preset: "nitro-prerender" },
    ]) {
      const copy: Parameters<typeof registerNitroPrerenderAssetsPlugin>[0] = { ...options };
      registerNitroPrerenderAssetsPlugin(copy, () => undefined);
      expect(copy.plugins).toBeUndefined();
      expect(copy.virtual).toBeUndefined();
    }
  });
});

describe("createNitroPrerenderAssetsPlugin", () => {
  it("inlines only the manifest and the rendered routes, text and bytes alike", async () => {
    const manifestDir = makeServerDir({
      "vinext-prerender.json": '{"routes":[]}',
      "vinext-server.json": '{"prerenderSecret":"secret"}',
      "prerendered-routes/index.html": "<p>home</p>",
      "prerendered-routes/api/static.route": new Uint8Array([0, 255, 1]),
    });

    await runPlugin(createNitroPrerenderAssetsPlugin(manifestDir));

    const assets = Reflect.get(globalThis, assetsSymbol) as Record<string, string>;
    expect(Object.keys(assets).sort()).toEqual([
      "prerendered-routes/api/static.route",
      "prerendered-routes/index.html",
      "vinext-prerender.json",
    ]);
    const files = decodeNitroPrerenderAssets(assets);
    expect(readPrerenderText(files, "vinext-prerender.json")).toBe('{"routes":[]}');
    expect(readPrerenderText(files, "prerendered-routes/index.html")).toBe("<p>home</p>");
    expect(files.read("prerendered-routes/api/static.route")).toEqual(new Uint8Array([0, 255, 1]));
    expect(files.read("prerendered-routes/missing.html")).toBeNull();
  });

  // Next.js's collectSegmentData stores the whole payload as `/_full`
  // (collect-segment-data.tsx); the bundle carries those bytes once, and the
  // seed restores the segment from the entry's payload.
  it("inlines a `/_full` segment that repeats its entry's payload once", async () => {
    const manifestDir = makeServerDir({
      "vinext-prerender.json": JSON.stringify({
        buildId: "build-1",
        routes: [
          {
            route: "/",
            status: "skipped",
            reason: "dynamic",
            path: "/",
            segments: { entry: "static-shell", keys: ["/_tree", "/_full"], revalidate: false },
          },
        ],
      }),
      "prerendered-routes/index.static-shell.rsc": "shell payload",
      "prerendered-routes/index.segments/_tree.segment.rsc": "tree",
      "prerendered-routes/index.segments/_full.segment.rsc": "shell payload",
      // Another page's `/_full` that differs from its payload stays.
      "prerendered-routes/other.rsc": "other payload",
      "prerendered-routes/other.segments/_full.segment.rsc": "something else",
    });

    await runPlugin(createNitroPrerenderAssetsPlugin(manifestDir));
    const assets = Reflect.get(globalThis, assetsSymbol) as Record<string, string>;
    expect(Object.keys(assets)).not.toContain(
      "prerendered-routes/index.segments/_full.segment.rsc",
    );
    expect(Object.keys(assets)).toContain("prerendered-routes/other.segments/_full.segment.rsc");

    const shells: Array<Record<string, string>> = [];
    await seedMemoryCacheFromPrerender(decodeNitroPrerenderAssets(assets), {
      buildAppPageStaticShellKey: (pathname) => `shell:${pathname}`,
      writeAppPageFallbackShellEntry: async (_key, data) => {
        shells.push(
          Object.fromEntries(
            Object.entries(data.segmentData ?? {}).map(([key, bytes]) => [
              key,
              new TextDecoder().decode(bytes),
            ]),
          ),
        );
      },
    });
    expect(shells).toEqual([{ "/_tree": "tree", "/_full": "shell payload" }]);
  });

  // A page without Cache Components keeps its segments on its RSC entry, whose
  // payload is the `.rsc` file: a `/_full` equal to it is left out the same way.
  it("inlines a page's `/_full` that repeats its `.rsc` once, and seeds it on the RSC entry", async () => {
    const manifestDir = makeServerDir({
      "vinext-prerender.json": JSON.stringify({
        buildId: "build-1",
        routes: [
          {
            route: "/",
            status: "rendered",
            router: "app",
            revalidate: false,
            segments: { entry: "rsc", keys: ["/_tree", "/_full"] },
          },
        ],
      }),
      "prerendered-routes/index.html": "<p>home</p>",
      "prerendered-routes/index.rsc": "page payload",
      "prerendered-routes/index.segments/_tree.segment.rsc": "tree",
      "prerendered-routes/index.segments/_full.segment.rsc": "page payload",
    });

    await runPlugin(createNitroPrerenderAssetsPlugin(manifestDir));
    const assets = Reflect.get(globalThis, assetsSymbol) as Record<string, string>;
    expect(Object.keys(assets)).not.toContain(
      "prerendered-routes/index.segments/_full.segment.rsc",
    );
    expect(Object.keys(assets)).toContain("prerendered-routes/index.segments/_tree.segment.rsc");

    const pages: Array<{ key: string; segments: Record<string, string> | null }> = [];
    await seedMemoryCacheFromPrerender(decodeNitroPrerenderAssets(assets), {
      buildAppPageHtmlKey: (pathname) => `html:${pathname}`,
      buildAppPageRscKey: (pathname) => `rsc:${pathname}`,
      writeAppPageEntry: async (key, data) => {
        pages.push({
          key,
          segments: data.segmentData
            ? Object.fromEntries(
                Object.entries(data.segmentData).map(([segmentKey, bytes]) => [
                  segmentKey,
                  new TextDecoder().decode(bytes),
                ]),
              )
            : null,
        });
      },
    });
    expect(pages).toEqual([
      { key: "html:/", segments: null },
      { key: "rsc:/", segments: { "/_tree": "tree", "/_full": "page payload" } },
    ]);
  });

  it("inlines nothing when the build prerendered nothing", async () => {
    await runPlugin(createNitroPrerenderAssetsPlugin(undefined));
    expect(Reflect.get(globalThis, assetsSymbol)).toEqual({});
  });
});

describe("seeding from the inlined output", () => {
  it("seeds once from the files the Nitro plugin recorded", async () => {
    Reflect.set(globalThis, assetsSymbol, {
      "vinext-prerender.json": Buffer.from("{}").toString("base64"),
    });
    const sources: Array<string | PrerenderFiles> = [];
    const entry = withNitroPrerenderSeed({ fetch: () => new Response("ok") }, async (source) => {
      sources.push(source);
      return 0;
    });

    await entry.fetch(new Request("https://example.com/"));
    await entry.fetch(new Request("https://example.com/"));

    expect(sources).toHaveLength(1);
    expect(typeof sources[0]).toBe("object");
    expect(readPrerenderText(sources[0] as PrerenderFiles, "vinext-prerender.json")).toBe("{}");
  });

  it("seeds pages and Route Handlers from files in memory", async () => {
    const encoder = new TextEncoder();
    const files = createMemoryPrerenderFiles(
      new Map([
        [
          "vinext-prerender.json",
          encoder.encode(
            JSON.stringify({
              buildId: "build-1",
              routes: [
                { route: "/", status: "rendered", router: "app", revalidate: false },
                {
                  route: "/api/static",
                  status: "rendered",
                  router: "route",
                  revalidate: false,
                  headers: { "content-type": "application/json" },
                },
              ],
            }),
          ),
        ],
        ["prerendered-routes/index.html", encoder.encode("<p>home</p>")],
        ["prerendered-routes/index.rsc", encoder.encode("0:[]")],
        ["prerendered-routes/api/static.route", encoder.encode('{"ok":true}')],
      ]),
    );
    const pages: Array<{ key: string; html: string; rsc: string | null }> = [];
    const routes: Array<{ key: string; body: string; status: number }> = [];

    const seeded = await seedMemoryCacheFromPrerender(files, {
      buildAppPageHtmlKey: (pathname) => `html:${pathname}`,
      buildAppPageRscKey: (pathname) => `rsc:${pathname}`,
      buildAppRouteKey: (pathname) => `route:${pathname}`,
      writeAppPageEntry: async (key, data) => {
        pages.push({
          key,
          html: data.html,
          rsc: data.rscData ? new TextDecoder().decode(data.rscData) : null,
        });
      },
      writeAppRouteEntry: async (key, data) => {
        routes.push({ key, body: new TextDecoder().decode(data.body), status: data.status });
      },
    });

    expect(seeded).toBe(2);
    expect(pages).toEqual([
      { key: "html:/", html: "<p>home</p>", rsc: null },
      { key: "rsc:/", html: "", rsc: "0:[]" },
    ]);
    expect(routes).toEqual([{ key: "route:/api/static", body: '{"ok":true}', status: 200 }]);
  });
});

import fs from "node:fs";
import path from "node:path";
import { createBuilder, type PluginOption } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture } from "./helpers.js";

const FIXTURE_SOURCE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-stable-server-chunks");
// app-basic links `vinext` itself, which the multi-stage entries import.
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "./fixtures/app-basic/node_modules");

// Content-hash tokens such as `-Bx3k_9aZ.js` in file names and import specifiers.
const HASH_TOKEN = /-[A-Za-z0-9_-]{8}\.js\b/g;
const normalizeHashes = (source: string) => source.replace(HASH_TOKEN, "-HASH.js");

function snapshotServer(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of fs.readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (file.endsWith(".js")) out.set(file, fs.readFileSync(path.join(dir, file), "utf8"));
  }
  return out;
}

function vinextPlugins(root: string, multiStage: boolean): PluginOption[] {
  if (!multiStage) return [vinext({ appDir: root })];
  const request = path.join(root, "stages/request.ts");
  return [
    vinext({
      appDir: root,
      cache: {
        cdn: {
          adapter: path.join(root, "stages/cache-adapter.ts"),
          output: {
            type: "multi-stage",
            entry: request,
            entries: { request, response: path.join(root, "stages/response.ts") },
          },
        },
      },
    }),
  ];
}

async function buildOnce(root: string, multiStage: boolean): Promise<Map<string, string>> {
  fs.rmSync(path.join(root, "dist"), { recursive: true, force: true });
  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: vinextPlugins(root, multiStage),
  });
  await builder.buildApp();
  return snapshotServer(path.join(root, "dist/server"));
}

/**
 * Compare two builds of the same source. Each file is matched by its name with
 * content hashes masked, and sorted by whether its own code changed.
 */
function compareBuilds(first: Map<string, string>, second: Map<string, string>) {
  const byMaskedName = (build: Map<string, string>) =>
    new Map([...build].map(([file, source]) => [normalizeHashes(file), { file, source }]));
  const a = byMaskedName(first);
  const b = byMaskedName(second);
  expect([...b.keys()].sort()).toEqual([...a.keys()].sort());

  const changed: string[] = [];
  const renamed: string[] = [];
  for (const [key, { file, source }] of a) {
    const other = b.get(key)!;
    if (normalizeHashes(source) !== normalizeHashes(other.source)) changed.push(file);
    else if (file !== other.file) renamed.push(`${file} -> ${other.file}`);
  }
  return { changed: changed.sort(), renamed };
}

// https://github.com/cloudflare/vinext/issues/5140
describe("server chunk names across identical builds", () => {
  const fixtureDirs: string[] = [];
  afterAll(() => {
    for (const dir of fixtureDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function isolatedFixture(): Promise<string> {
    const dir = await createIsolatedFixture(
      FIXTURE_SOURCE_DIR,
      "vinext-chunk-stability-",
      undefined,
      NODE_MODULES_DIR,
    );
    fixtureDirs.push(dir);
    return dir;
  }

  it.each([
    ["single-stage", false],
    ["multi-stage", true],
  ])(
    "keeps per-build values in one leaf module in a %s output",
    async (_, multiStage) => {
      const root = await isolatedFixture();
      const first = await buildOnce(root, multiStage);
      const second = await buildOnce(root, multiStage);
      const { changed, renamed } = compareBuilds(first, second);

      // The build ID, preview credentials and secrets differ on every build.
      // Only the fixed-name modules that hold them may change, so no chunk is
      // renamed for importing one that did.
      expect(renamed).toEqual([]);
      expect(changed.filter((file) => !file.endsWith("__vinext_build_values.js"))).toEqual([]);
      expect(changed).toContain("__vinext_build_values.js");
    },
    300_000,
  );

  it("serves both routers from a build that reads the leaf module", async () => {
    const root = await isolatedFixture();
    const server = await buildOnce(root, false);
    const values = server.get("__vinext_build_values.js") ?? "";
    expect(values).toContain('"__VINEXT_BUILD_ID"');
    expect(values).toContain('"__VINEXT_PRERENDER_SECRET"');

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server: httpServer } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.join(root, "dist"),
      noCompression: true,
    });
    try {
      const address = httpServer.address();
      const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      const app = await fetch(new URL("/about", baseUrl));
      expect(app.status).toBe(200);
      expect(await app.text()).toContain("about");
      const pages = await fetch(new URL("/legacy", baseUrl));
      expect(pages.status).toBe(200);
      expect(await pages.text()).toContain("legacy");
    } finally {
      httpServer.close();
    }
  }, 300_000);
});

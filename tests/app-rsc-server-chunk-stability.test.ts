import fs from "node:fs";
import path from "node:path";
import { createBuilder, type InlineConfig, type PluginOption } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { parseModuleRecord } from "../packages/vinext/src/plugins/ast-utils.js";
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

async function buildOnce(
  root: string,
  multiStage: boolean,
  config: InlineConfig = {},
): Promise<Map<string, string>> {
  fs.rmSync(path.join(root, "dist"), { recursive: true, force: true });
  const builder = await createBuilder({
    ...config,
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

  async function isolatedFixture(filter?: (src: string) => boolean): Promise<string> {
    const dir = await createIsolatedFixture(
      FIXTURE_SOURCE_DIR,
      "vinext-chunk-stability-",
      filter,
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

  it("names stage chunks with the host's chunkFileNames when they stay in the output root", async () => {
    const root = await isolatedFixture();
    const built = await buildOnce(root, true, {
      environments: {
        rsc: {
          build: {
            rolldownOptions: {
              output: {
                // A root name for the request stage's chunk, a directory for
                // every other chunk.
                chunkFileNames: (chunk) =>
                  chunk.name.endsWith("~virtual_vinext-request-stage")
                    ? `${chunk.name}.js`
                    : `stable/${chunk.name}.js`,
              },
            },
          },
        },
      },
    });
    const server = new Map(
      [...built].map(([file, source]) => [file.split(path.sep).join("/"), source]),
    );

    // A stage chunk given a root name takes it; one given a directory keeps
    // its own hashed name in the root.
    const requestStage = "vinext-stage-runtime~virtual_vinext-request-stage.js";
    expect(server.has(requestStage)).toBe(true);
    const responseStages = [...server.keys()].filter((file) =>
      /^vinext-stage-runtime~virtual_vinext-response-stage-[\w-]+\.js$/.test(file),
    );
    expect(responseStages).toHaveLength(1);
    const responseStage = responseStages[0]!;
    const stageChunk = /app-router-entry|virtual_vinext-(?:rsc-entry|request-stage|response-stage)/;
    const hostDirFiles = [...server.keys()].filter((file) => file.startsWith("stable/"));
    expect(hostDirFiles.length).toBeGreaterThan(0);
    expect(hostDirFiles.filter((file) => stageChunk.test(file))).toEqual([]);

    // They still import the files deploy steps rewrite in the output root.
    expect(server.get(requestStage)).toMatch(/["']\.\/vinext-client-assets\.js["']/);
    expect(server.get(responseStage)).toMatch(/["']\.\/vinext-client-assets\.js["']/);
    expect(server.get(responseStage)).toMatch(/["']\.\/__vinext_cacheability_manifest\.js["']/);

    // Every relative import of every server chunk resolves to a built file.
    const unresolved: string[] = [];
    for (const [file, source] of server) {
      const record = parseModuleRecord(source, "js");
      expect(record, file).not.toBeNull();
      const specifiers = [
        ...record!.staticImports.map((statement) => statement.moduleRequest.value),
        ...record!.staticExports.flatMap((statement) =>
          statement.entries.flatMap((entry) =>
            entry.moduleRequest ? [entry.moduleRequest.value] : [],
          ),
        ),
        ...record!.dynamicImports.flatMap(({ moduleRequest }) => {
          const literal = /^(["'`])([^"'`]*)\1$/.exec(
            source.slice(moduleRequest.start, moduleRequest.end),
          );
          return literal ? [literal[2]!] : [];
        }),
      ];
      for (const specifier of specifiers) {
        if (!specifier.startsWith(".")) continue;
        const target = path.posix.join(path.posix.dirname(file), specifier);
        if (!server.has(target)) unresolved.push(`${file} -> ${specifier}`);
      }
    }
    expect(unresolved).toEqual([]);
  }, 300_000);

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

      // User code can neither shadow the binding the build values are read
      // through, nor stop the import with text that looks like it.
      const buildId = JSON.parse(values.slice(values.indexOf("{"), values.lastIndexOf("}") + 1))
        .__VINEXT_BUILD_ID as string;
      for (const [route, count] of [
        ["/shadowed", 1],
        ["/quoted", 2],
      ] as const) {
        const response = await fetch(new URL(route, baseUrl));
        const main = /<main>(.*?)<\/main>/.exec(await response.text())?.[1];
        expect.soft({ route, status: response.status, main }).toEqual({
          route,
          status: 200,
          main: `build:${buildId}:${count}`,
        });
      }
    } finally {
      httpServer.close();
    }
  }, 300_000);

  // prod-server imports a rebuilt entry with a cache-busting query, but the
  // entry's import of the fixed-name leaf module resolves to the instance the
  // process loaded for the previous build. A Pages Router build is used: an
  // App Router entry can't be evaluated twice in one process, since React
  // allows one RSC renderer at a time.
  it("serves the values of a Pages rebuild to the same output path in one process", async () => {
    const root = await isolatedFixture(
      (src) => path.relative(FIXTURE_SOURCE_DIR, src).split(path.sep)[0] !== "app",
    );
    expect(fs.existsSync(path.join(root, "app"))).toBe(false);
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const renderedBuildIds: string[] = [];
    const leafBuildIds: string[] = [];
    for (let build = 0; build < 2; build++) {
      const values = (await buildOnce(root, false)).get("__vinext_build_values.js") ?? "";
      leafBuildIds.push(
        JSON.parse(values.slice(values.indexOf("{"), values.lastIndexOf("}") + 1))
          .__VINEXT_BUILD_ID,
      );
      const { server: httpServer } = await startProdServer({
        port: 0,
        host: "127.0.0.1",
        outDir: path.join(root, "dist"),
        noCompression: true,
      });
      try {
        const address = httpServer.address();
        const port = typeof address === "object" && address ? address.port : 0;
        const response = await fetch(`http://127.0.0.1:${port}/legacy`);
        const buildId = /"buildId":"([^"]+)"/.exec(await response.text())?.[1];
        renderedBuildIds.push(buildId ?? `status ${response.status}`);
      } finally {
        httpServer.close();
      }
    }
    expect(leafBuildIds[0]).not.toBe(leafBuildIds[1]);
    expect(renderedBuildIds).toEqual(leafBuildIds);
  }, 300_000);
});

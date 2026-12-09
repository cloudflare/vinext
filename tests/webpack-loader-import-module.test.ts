/**
 * A webpack loader's `this.importModule()` and WebAssembly ES module
 * integration (`import { add } from "./add.wasm"`), like Next.js 16.4.6 with
 * Turbopack.
 *
 * Ported from Next.js:
 * - test/e2e/app-dir/webpack-loader-import-module/webpack-loader-import-module.test.ts
 *   (the fixture is tests/fixtures/app-webpack-loader-import-module, with a
 *   rule added for the callback forms)
 * https://github.com/vercel/next.js/tree/v16.4.6/test/e2e/app-dir
 */
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { build, type Plugin, type Rollup } from "vite";
import { createWasmModuleImportPlugin } from "../packages/vinext/src/plugins/wasm-module-import.js";
import { createImportModuleEvaluator } from "../packages/vinext/src/plugins/webpack-import-module.js";
import { createLoaderRunner } from "../packages/vinext/src/plugins/webpack-loader-runner.js";
import {
  buildAppFixture,
  closeProdServer,
  fetchHtml,
  startFixtureServer,
  type TestServerResult,
} from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-webpack-loader-import-module");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-import-module-"));
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

// A WebAssembly binary from its sections (every size here fits one LEB128 byte).
const wasmName = (value: string) => [value.length, ...Buffer.from(value)];
const section = (id: number, bytes: number[]) => [id, bytes.length, ...bytes];
const wasmBinary = (sections: number[][]) =>
  Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sections.flat()]);
const I32 = 0x7f;
/** Exports `add(a, b)`. */
const ADD_WASM = wasmBinary([
  section(1, [1, 0x60, 2, I32, I32, 1, I32]),
  section(3, [1, 0]),
  section(7, [1, ...wasmName("add"), 0, 0]),
  section(10, [1, 7, 0, 0x20, 0, 0x20, 1, 0x6a, 0x0b]),
]);
/**
 * Imports `double` from "./math.mjs" and exports `quad(x)`, which calls it
 * twice, as `quad` and as `times-four` (not an identifier).
 */
const quadWasm = (importModule: string) =>
  wasmBinary([
    section(1, [1, 0x60, 1, I32, 1, I32]),
    section(2, [1, ...wasmName(importModule), ...wasmName("double"), 0, 0]),
    section(3, [1, 0]),
    section(7, [2, ...wasmName("quad"), 0, 1, ...wasmName("times-four"), 0, 1]),
    section(10, [1, 8, 0, 0x20, 0, 0x10, 0, 0x10, 0, 0x0b]),
  ]);
const QUAD_WASM = quadWasm("./math.mjs");
/** The same, importing `double` from a module the host provides (wasm-bindgen style). */
const HOST_QUAD_WASM = quadWasm("__wbindgen_placeholder__");

function writeFiles(dir: string, files: Record<string, string | Buffer>) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
}

describe("this.importModule", () => {
  it("evaluates the request in the promise and callback forms and tracks its files", async () => {
    const root = path.join(tmpDir, "loader-runner");
    writeFiles(root, {
      "package.json": JSON.stringify({ type: "module" }),
      "loaders/import-module.cjs": `module.exports = function () {
  const callback = this.async();
  const promised = this.importModule("./data.mjs");
  this.importModule("./data.mjs", (error, viaCallback) => {
    if (error) return callback(error);
    this.importModule("./data.mjs", { publicPath: "/" }, (optionsError, viaOptions) => {
      if (optionsError) return callback(optionsError);
      promised.then(
        (viaPromise) =>
          callback(null, JSON.stringify({
            viaPromise: viaPromise.default,
            sum: viaPromise.sum,
            viaCallback: viaCallback.default,
            viaOptions: viaOptions.default,
          })),
        callback,
      );
    });
  });
};
`,
      "src/data.mjs": `import { add } from "./add.wasm";
import leaf from "./leaf.ts";
export default leaf.label;
export const sum = add(2, 3);
`,
      "src/leaf.ts": `const label: string = "from leaf";\nexport default { label };\n`,
      "src/add.wasm": ADD_WASM,
      "src/page.js": "",
    });

    const runner = createLoaderRunner(root, {
      evaluateModule: createImportModuleEvaluator({
        root,
        getAliases: () => [],
        getPlugins: () => [createWasmModuleImportPlugin()],
      }).evaluate,
    });
    const watched: string[] = [];
    const plugin = {
      addWatchFile: (file: string) => watched.push(file),
      warn: () => {},
      resolve: () => null,
    } as unknown as Rollup.PluginContext;
    const result = await runner.run(plugin, {
      items: [{ loader: "./loaders/import-module.cjs", options: {} }],
      resourcePath: path.join(root, "src/page.js"),
      resourceDir: path.join(root, "src"),
      query: "",
      content: Buffer.from(""),
      target: "node",
      mode: "production",
      sourceMap: false,
    });

    expect(JSON.parse(result.content.toString("utf8"))).toEqual({
      viaPromise: "from leaf",
      sum: 5,
      viaCallback: "from leaf",
      viaOptions: "from leaf",
    });
    // Every evaluated file is a dependency of the module, the WebAssembly
    // binary included, so editing one re-runs the loader.
    const normalized = watched.map((file) => path.normalize(file));
    for (const file of ["src/data.mjs", "src/leaf.ts", "src/add.wasm"]) {
      expect(normalized).toContain(path.join(root, file));
    }
  }, 60_000);

  it("shares one evaluation in a build and evaluates again per call in dev", async () => {
    const root = path.join(tmpDir, "reuse");
    writeFiles(root, {
      "package.json": JSON.stringify({ type: "module" }),
      "counter.mjs": "export const box = {};\n",
      "user.mjs": `import { box } from "./counter.mjs";\nexport default box;\n`,
    });
    const evaluator = (reuse: boolean) =>
      createImportModuleEvaluator({
        root,
        getAliases: () => [],
        getPlugins: () => [],
        shouldReuse: () => reuse,
      });

    const issuer = path.join(root, "page.js");
    const inBuild = evaluator(true);
    const first = await inBuild.evaluate("./counter.mjs", root, issuer);
    const second = await inBuild.evaluate("./user.mjs", root, issuer);
    // One environment: the module ran once, and both calls see it.
    expect((second.exports as { default: unknown }).default).toBe(
      (first.exports as { box: unknown }).box,
    );
    // The dependencies are still each call's own files.
    expect(first.dependencies.map((file) => path.normalize(file))).toEqual([
      path.join(root, "counter.mjs"),
    ]);
    expect(second.dependencies.map((file) => path.normalize(file)).sort()).toEqual(
      [path.join(root, "counter.mjs"), path.join(root, "user.mjs")].sort(),
    );
    await inBuild.close();
    // A call after close() gets a new environment.
    const third = await inBuild.evaluate("./counter.mjs", root, issuer);
    expect((third.exports as { box: unknown }).box).not.toBe(
      (first.exports as { box: unknown }).box,
    );
    await inBuild.close();

    const inDev = evaluator(false);
    const a = await inDev.evaluate("./counter.mjs", root, issuer);
    const b = await inDev.evaluate("./counter.mjs", root, issuer);
    expect((a.exports as { box: unknown }).box).not.toBe((b.exports as { box: unknown }).box);
  }, 60_000);

  describe("fails a build cycle instead of waiting on it forever", () => {
    const root = path.join(tmpDir, "cycle");
    // Each `*.cycle.js` module's loader imports the module its first line
    // names, and exports what that module exports.
    const loader = `module.exports = async function (source) {
  const request = /import-module: (\\S+)/.exec(source)[1];
  const imported = await this.importModule(request);
  return "export default " + JSON.stringify(imported.default) + ";";
};
`;
    beforeAll(() => {
      writeFiles(root, {
        "package.json": JSON.stringify({ type: "module" }),
        "loaders/cycle.cjs": loader,
        // a.cycle.js's build evaluates b.mjs, which imports a.cycle.js.
        "direct/a.cycle.js": "// import-module: ./b.mjs\n",
        "direct/b.mjs": `import a from "./a.cycle.js";\nexport default a;\n`,
        // a.cycle.js's build evaluates c.cycle.js, whose build evaluates d.mjs,
        // which imports c.cycle.js: in the shared environment, d.mjs would
        // wait on c.cycle.js's pending transform, which waits on d.mjs.
        "nested/a.cycle.js": "// import-module: ./c.cycle.js\n",
        "nested/c.cycle.js": "// import-module: ./d.mjs\n",
        "nested/d.mjs": `import c from "./c.cycle.js";\nexport default c;\n`,
      });
    });

    // The `*.cycle.js` rule, as a plugin of the evaluation environment.
    function setup(reuse: boolean) {
      let runner: ReturnType<typeof createLoaderRunner> | undefined;
      const evaluator = createImportModuleEvaluator({
        root,
        getAliases: () => [],
        shouldReuse: () => reuse,
        getPlugins: () => [
          {
            name: "test:cycle-loader",
            load: {
              filter: { id: /\.cycle\.js$/ },
              async handler(id) {
                const result = await runner!.run(this as unknown as Rollup.PluginContext, {
                  items: [{ loader: "./loaders/cycle.cjs", options: {} }],
                  resourcePath: id,
                  resourceDir: path.dirname(id),
                  query: "",
                  content: fs.readFileSync(id),
                  target: "node",
                  mode: "production",
                  sourceMap: false,
                });
                return result.content.toString("utf8");
              },
            },
          },
        ],
      });
      runner = createLoaderRunner(root, { evaluateModule: evaluator.evaluate });
      const plugin = {
        addWatchFile: () => {},
        warn: () => {},
        resolve: () => null,
      } as unknown as Rollup.PluginContext;
      const build = (file: string) =>
        runner!.run(plugin, {
          items: [{ loader: "./loaders/cycle.cjs", options: {} }],
          resourcePath: path.join(root, file),
          resourceDir: path.dirname(path.join(root, file)),
          query: "",
          content: fs.readFileSync(path.join(root, file)),
          target: "node",
          mode: "production",
          sourceMap: false,
        });
      return { evaluator, build };
    }

    for (const reuse of [true, false]) {
      it(`names the cycle (${reuse ? "shared build environment" : "dev"})`, async () => {
        const { evaluator, build } = setup(reuse);
        try {
          await expect(build("direct/a.cycle.js")).rejects.toThrow(
            /There is a circular build dependency, which makes it impossible to create this module: direct\/a\.cycle\.js -> direct\/b\.mjs -> direct\/a\.cycle\.js/,
          );
          await expect(build("nested/a.cycle.js")).rejects.toThrow(
            /There is a circular build dependency, which makes it impossible to create this module: nested\/c\.cycle\.js -> nested\/d\.mjs -> nested\/c\.cycle\.js/,
          );
        } finally {
          await evaluator.close();
        }
      }, 30_000);
    }
  });
});

describe("WebAssembly ES module integration", () => {
  const root = path.join(tmpDir, "wasm");
  beforeAll(() => {
    writeFiles(root, {
      "package.json": JSON.stringify({ type: "module" }),
      "add.wasm": ADD_WASM,
      "quad.wasm": QUAD_WASM,
      "host-quad.wasm": HOST_QUAD_WASM,
      "math.mjs": "export function double(value) {\n  return value * 2;\n}\n",
      "entry.js": `import { add } from "./add.wasm";
import { quad, "times-four" as timesFour } from "./quad.wasm";
export const results = { add: add(1, 2), quad: quad(3), timesFour: timesFour(5) };
`,
    });
  });

  it("instantiates the module with its imports and exports its exports on the server", async () => {
    const outDir = path.join(root, "dist-server");
    await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [createWasmModuleImportPlugin()],
      build: {
        outDir,
        ssr: path.join(root, "entry.js"),
        rolldownOptions: { output: { entryFileNames: "entry.mjs" } },
      },
    });
    const output = (await import(pathToFileURL(path.join(outDir, "entry.mjs")).href)) as {
      results: unknown;
    };
    expect(output.results).toEqual({ add: 3, quad: 12, timesFour: 20 });
  }, 60_000);

  it("keeps a worker's compiled module as the default export and adds the named exports", async () => {
    // @cloudflare/vite-plugin's additionalModulesPlugin: a worker's `.wasm`
    // import becomes an external `CompiledWasm` module, which workerd
    // provides and the plugin's renderChunk points at the emitted file.
    const cloudflareModules: Plugin = {
      name: "test:cloudflare-additional-modules",
      enforce: "pre",
      resolveId: {
        filter: { id: /\.wasm(\?module)?$/ },
        async handler(source, importer, options) {
          const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
          if (!resolved) return null;
          const file = resolved.id.replace(/\?.*$/, "");
          return {
            id: `__CLOUDFLARE_MODULE__CompiledWasm__${file}__CLOUDFLARE_MODULE__`,
            external: true,
          };
        },
      },
    };
    writeFiles(root, {
      "worker.js": `import addModule from "./add.wasm";
import { add } from "./add.wasm";
import quadModule from "./quad.wasm";
import { quad } from "./quad.wasm";
import hostQuadModule from "./host-quad.wasm";
const hostQuad = await WebAssembly.instantiate(hostQuadModule, {
  __wbindgen_placeholder__: { double: (value) => value * 2 },
});
export const results = {
  modules: [addModule, quadModule, hostQuadModule].every((m) => m instanceof WebAssembly.Module),
  add: add(1, 2),
  quad: quad(3),
  hostQuad: hostQuad.exports.quad(4),
};
`,
    });
    const outDir = path.join(root, "dist-worker");
    await build({
      root,
      configFile: false,
      logLevel: "silent",
      // vinext's plugin comes first, as vinext() comes before cloudflare().
      plugins: [createWasmModuleImportPlugin(), cloudflareModules],
      build: {
        outDir,
        ssr: path.join(root, "worker.js"),
        rolldownOptions: { output: { entryFileNames: "worker.mjs" } },
      },
    });

    // Stand in for workerd: each compiled module reference becomes a module
    // whose default export is the compiled file.
    const entry = path.join(outDir, "worker.mjs");
    let code = fs.readFileSync(entry, "utf8");
    const references = new Set(
      code.match(/__CLOUDFLARE_MODULE__CompiledWasm__.+?__CLOUDFLARE_MODULE__/g) ?? [],
    );
    expect(references.size).toBe(3);
    let index = 0;
    for (const reference of references) {
      const file = reference.slice(
        "__CLOUDFLARE_MODULE__CompiledWasm__".length,
        -"__CLOUDFLARE_MODULE__".length,
      );
      const stub = `compiled-${index++}.mjs`;
      fs.writeFileSync(
        path.join(outDir, stub),
        `import fs from "node:fs";\nexport default await WebAssembly.compile(fs.readFileSync(${JSON.stringify(file)}));\n`,
      );
      code = code.replaceAll(reference, `./${stub}`);
    }
    fs.writeFileSync(entry, code);

    const output = (await import(pathToFileURL(entry).href)) as { results: unknown };
    expect(output.results).toEqual({ modules: true, add: 3, quad: 12, hostQuad: 16 });
  }, 60_000);

  it("fetches and instantiates the emitted file in the browser", async () => {
    const outDir = path.join(root, "dist-client");
    await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [createWasmModuleImportPlugin()],
      build: {
        outDir,
        assetsInlineLimit: 0,
        rolldownOptions: {
          input: path.join(root, "entry.js"),
          // An app build drops an entry's exports; the test reads them.
          preserveEntrySignatures: "strict",
          output: { entryFileNames: "entry.js" },
        },
      },
    });
    const files = fs.readdirSync(outDir, { recursive: true, encoding: "utf8" });
    const wasmFiles = files.filter((file) => file.endsWith(".wasm"));
    expect(wasmFiles).toHaveLength(2);

    // Run the chunk with `fetch` serving the emitted files.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL) => {
      const file = path.join(outDir, new URL(String(input), "http://localhost/").pathname);
      return new Response(fs.readFileSync(file), {
        headers: { "content-type": "application/wasm" },
      });
    }) as typeof fetch;
    try {
      const output = (await import(pathToFileURL(path.join(outDir, "entry.js")).href)) as {
        results: unknown;
      };
      expect(output.results).toEqual({ add: 3, quad: 12, timesFour: 20 });
    } finally {
      globalThis.fetch = realFetch;
    }
  }, 60_000);
});

/** The text of the element with `id`. */
function textOf(html: string, id: string): string | undefined {
  const match = new RegExp(`<p[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</p>`).exec(html);
  return match?.[1]!.replaceAll("<!-- -->", "").replaceAll("&amp;", "&");
}

function expectImportModuleOutput(html: string, mode: "development" | "production") {
  expect(textOf(html, "title")).toBe("Import Module Works");
  expect(textOf(html, "items")).toBe("apple, banana, cherry");
  // CJS dependency that itself requires a JSON file
  expect(textOf(html, "cjs-greeting")).toBe("hello from cjs");
  expect(textOf(html, "version")).toBe("1.0.0");
  // ESM dependency imported from config-data.ts
  expect(textOf(html, "esm-label")).toBe("hello from esm");
  // ESM .mjs module (config-data.mjs)
  expect(textOf(html, "mjs-title")).toBe("ESM Config Works");
  expect(textOf(html, "mjs-esm-label")).toBe("hello from esm");
  // resolveAlias: importModule with alias as request
  expect(textOf(html, "alias-value")).toBe("resolved via alias");
  // resolveAlias: dependency of importModule target uses alias
  expect(textOf(html, "alias-dep-label")).toBe("hello from esm");
  // loader rules: importModule on file requiring custom loader
  expect(textOf(html, "custom-data-value")).toBe("hello from custom loader");
  // loader rules: dependency of importModule target needs custom loader
  expect(textOf(html, "consumed-value")).toBe("hello from custom loader");
  // new URL('./image.png', import.meta.url) in url-wasm-data.ts
  expect(textOf(html, "image-url")).toContain("image");
  expect(textOf(html, "image-url")).toMatch(/\.png/);
  // WebAssembly add(1, 2) from add.wasm in url-wasm-data.ts
  expect(textOf(html, "wasm-add-result")).toBe("3");
  // Dynamic import('./module.js') in url-wasm-data.ts
  expect(textOf(html, "dynamic-value")).toBe("loaded dynamically");
  // The same from url-wasm-data.mjs
  expect(textOf(html, "mjs-image-url")).toContain("image");
  expect(textOf(html, "mjs-image-url")).toMatch(/\.png/);
  expect(textOf(html, "mjs-wasm-add-result")).toBe("30");
  expect(textOf(html, "mjs-dynamic-value")).toBe("loaded dynamically");
  // The callback forms (vinext's addition to the fixture).
  expect(textOf(html, "via-callback")).toBe("ESM Config Works");
  expect(textOf(html, "via-callback-options")).toBe("resolved via alias");
  // A `type: "asset"` module imported by the evaluated module has the URL the
  // app serves the file under, like a static image import's.
  expect(textOf(html, "asset-url")).toMatch(
    mode === "production"
      ? /^\/_next\/static\/media\/logo\.asset\.[0-9a-f]{8}\.svg$/
      : /^\/logo\.asset\.svg\?no-inline&v=[0-9a-f]{8}$/,
  );
}

async function expectAssetServed(html: string, baseUrl: string) {
  const asset = await fetch(new URL(textOf(html, "asset-url")!, baseUrl));
  expect(asset.status).toBe(200);
  expect(await asset.text()).toContain("<circle");
}

describe("webpack-loader-import-module in production", () => {
  let server: Server | undefined;
  let outDir = "";
  let baseUrl = "";

  beforeAll(async () => {
    const entry = await buildAppFixture(FIXTURE_DIR);
    outDir = path.dirname(path.dirname(entry));
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({ port: 0, outDir, noCompression: true }));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }, 120_000);

  afterAll(async () => {
    await closeProdServer(server);
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("should support this.importModule() in a webpack loader", async () => {
    const { res, html } = await fetchHtml(baseUrl, "/");
    expect(res.status).toBe(200);
    expectImportModuleOutput(html, "production");
    // The client build emitted the asset.
    await expectAssetServed(html, baseUrl);
  });
});

describe("webpack-loader-import-module in development", () => {
  let dev: TestServerResult;

  beforeAll(async () => {
    dev = await startFixtureServer(FIXTURE_DIR, { appRouter: true });
  }, 60_000);

  afterAll(async () => {
    await dev?.server.close();
  });

  it("should support this.importModule() in a webpack loader", async () => {
    const { res, html } = await fetchHtml(dev.baseUrl, "/");
    expect(res.status).toBe(200);
    expectImportModuleOutput(html, "development");
    await expectAssetServed(html, dev.baseUrl);
    // The first request compiles the page, and each of its loader's
    // importModule calls evaluates in an environment of its own (dev).
  }, 60_000);
});

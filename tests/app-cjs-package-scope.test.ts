/**
 * Test: server build output under a CommonJS package scope.
 *
 * Next.js pins the module type of its build output with a package.json in
 * `.next`, and gives its generated Server Actions entrypoint an `.mjs`
 * extension (vercel/next.js#101164), so the output stays valid when the
 * project's package.json declares `"type": "commonjs"`. A vinext app with the
 * same package.json must still build and serve pages that use inline and
 * exported Server Actions, in dev and in production. The Pages Router server
 * output must load under the same scope.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  createBuilder,
  createServer,
  type Plugin,
  type UserConfig,
  type ViteDevServer,
} from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { workersCacheCdnAdapter } from "../packages/cloudflare/src/cache/workers-cache-cdn-adapter.js";
import vinext, { type VinextOptions } from "../packages/vinext/src/index.js";
import {
  createIsolatedFixture,
  fetchHtml,
  sourceVinextWorkerDeps,
  startFixtureServer,
  removeIsolatedFixtureSync,
} from "./helpers.js";

const FIXTURE_SOURCE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-cjs-package-scope");
const PAGES_FIXTURE_SOURCE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/pages-cjs-package-scope",
);

const CF_PAGES_FIXTURE_SOURCE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/cf-pages-cjs-package-scope",
);
const CF_APP_FIXTURE_SOURCE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/cf-app-cjs-package-scope",
);
const OUTPUT_SCOPE_FIXTURE_SOURCE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-cjs-output-scope",
);
const MJS_PAGES_FIXTURE_SOURCE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-cjs-mjs-pages",
);
const NESTED_MODULE_SCOPE_FIXTURE_SOURCE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-cjs-nested-module-scope",
);

/** Builds a copy of a fixture, keeping its own package.json. */
async function buildIsolatedFixture(
  sourceDir: string,
  prefix: string,
  config: {
    vinextOptions?: Omit<VinextOptions, "appDir">;
    plugins?: Plugin[];
    environments?: UserConfig["environments"];
    onFixture?: (fixtureDir: string) => void;
  } = {},
): Promise<string> {
  const fixtureDir = await createIsolatedFixture(sourceDir, prefix);
  config.onFixture?.(fixtureDir);
  const builder = await createBuilder({
    root: fixtureDir,
    configFile: false,
    plugins: [vinext({ ...config.vinextOptions, appDir: fixtureDir }), ...(config.plugins ?? [])],
    environments: config.environments,
    logLevel: "silent",
  });
  await builder.buildApp();
  return fixtureDir;
}

type CloudflarePrerenderBuild = { fixtureDir: string; routes: PrerenderRouteResult[] };

/** Builds a copy of a Cloudflare fixture and prerenders it, as `vinext build` does. */
async function buildCloudflareAndPrerender(
  sourceDir: string,
  workerEnvironment: string,
  childEnvironments?: string[],
): Promise<CloudflarePrerenderBuild> {
  const fixtureDir = await createIsolatedFixture(
    sourceDir,
    "vinext-cf-cjs-scope-",
    undefined,
    path.resolve(import.meta.dirname, "./fixtures/cf-app-basic/node_modules"),
  );
  const { cloudflare } = (await import(
    pathToFileURL(path.join(fixtureDir, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
  )) as {
    cloudflare: (options?: {
      inspectorPort?: false;
      viteEnvironment?: { name: string; childEnvironments?: string[] };
    }) => Plugin;
  };
  const builder = await createBuilder({
    root: fixtureDir,
    configFile: false,
    plugins: [
      vinext({ appDir: fixtureDir }),
      cloudflare({
        inspectorPort: false,
        viteEnvironment: { name: workerEnvironment, childEnvironments },
      }),
    ],
    logLevel: "silent",
  });
  await builder.buildApp();
  const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
  const result = await runPrerender({
    root: fixtureDir,
    routeRootConfig: {
      rscOutDir: builder.environments.rsc?.config.build.outDir,
      ssrOutDir: builder.environments.ssr?.config.build.outDir,
      clientOutDir: builder.environments.client?.config.build.outDir,
    },
  });
  return { fixtureDir, routes: result?.routes ?? [] };
}

/** Imports a built server entry with Node's own loader, as `vinext start` does. */
function importWithNode(entry: string, cwd: string) {
  return spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(entry).href)});`],
    { encoding: "utf-8", cwd },
  );
}

async function startBuiltServer(fixtureDir: string): Promise<{ server: Server; baseUrl: string }> {
  const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
  const { server } = await startProdServer({
    port: 0,
    host: "127.0.0.1",
    outDir: path.join(fixtureDir, "dist"),
    noCompression: true,
    silent: true,
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

/** Submits each rendered Server Action form without JavaScript. */
async function expectActionsRedirect(baseUrl: string): Promise<void> {
  const { res, html } = await fetchHtml(baseUrl, "/");
  expect(res.status).toBe(200);
  expect(html).toContain("CJS Package Scope");

  const actionFields = [...html.matchAll(/name="(\$ACTION_ID_[^"]+)"/g)].map((match) => match[1]);
  expect(actionFields).toHaveLength(2);
  const locations: string[] = [];
  for (const field of actionFields) {
    const form = new FormData();
    form.append(field, "");
    const action = await fetch(`${baseUrl}/`, {
      method: "POST",
      headers: { Origin: baseUrl },
      body: form,
      redirect: "manual",
    });
    expect(action.status).toBe(303);
    locations.push(new URL(action.headers.get("location") ?? "", baseUrl).search);
  }
  expect(locations.sort()).toEqual(["?action=exported", "?action=inline"]);
}

describe('A root package.json with "type": "commonjs"', () => {
  it("fixture declares a CommonJS package scope", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(FIXTURE_SOURCE_DIR, "package.json"), "utf-8"));
    expect(pkg.type).toBe("commonjs");
  });

  describe("dev", () => {
    let server: ViteDevServer;
    let baseUrl: string;

    beforeAll(async () => {
      ({ server, baseUrl } = await startFixtureServer(FIXTURE_SOURCE_DIR, { appRouter: true }));
    }, 60_000);

    afterAll(async () => {
      await server?.close();
    });

    it("runs inline and exported Server Actions", async () => {
      await expectActionsRedirect(baseUrl);
    });
  });

  describe("production", () => {
    let fixtureDir: string;
    let server: Server | undefined;

    beforeAll(async () => {
      fixtureDir = await buildIsolatedFixture(FIXTURE_SOURCE_DIR, "vinext-cjs-scope-");
    }, 120_000);

    afterAll(() => {
      server?.close();
      if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
    });

    it("pins the server output to ESM with a nested package scope", () => {
      const serverDir = path.join(fixtureDir, "dist", "server");
      expect(JSON.parse(fs.readFileSync(path.join(serverDir, "package.json"), "utf-8"))).toEqual({
        type: "module",
      });
      // The fixed entry paths the production server and prerender load.
      expect(fs.existsSync(path.join(serverDir, "index.js"))).toBe(true);
      expect(fs.existsSync(path.join(serverDir, "ssr", "index.js"))).toBe(true);
      // The project's own scope stays CommonJS.
      expect(JSON.parse(fs.readFileSync(path.join(fixtureDir, "package.json"), "utf-8")).type).toBe(
        "commonjs",
      );
    });

    it("emits generated server modules that plain Node loads as ESM", () => {
      // Loads the generated Server Actions owner manifest and the other
      // generated modules the RSC entry imports.
      const result = importWithNode(
        path.join(fixtureDir, "dist", "server", "index.js"),
        fixtureDir,
      );
      expect(result.stderr).not.toContain("SyntaxError");
      expect(result.status).toBe(0);
    });

    it("runs inline and exported Server Actions", async () => {
      let baseUrl: string;
      ({ server, baseUrl } = await startBuiltServer(fixtureDir));
      await expectActionsRedirect(baseUrl);
    }, 60_000);
  });

  // Ported from Next.js: test/e2e/app-dir/package-json-type-commonjs (vercel/next.js#101164),
  // which runs a Server Action from `.mjs` app files under a CommonJS root.
  describe.each([
    { label: ".mjs app files", sourceDir: MJS_PAGES_FIXTURE_SOURCE_DIR },
    {
      label: 'an app/ directory set back to "type": "module"',
      sourceDir: NESTED_MODULE_SCOPE_FIXTURE_SOURCE_DIR,
    },
  ])("with $label", ({ sourceDir }) => {
    describe("dev", () => {
      let server: ViteDevServer;
      let baseUrl: string;

      beforeAll(async () => {
        ({ server, baseUrl } = await startFixtureServer(sourceDir, { appRouter: true }));
      }, 60_000);

      afterAll(async () => {
        await server?.close();
      });

      it("runs inline and exported Server Actions", async () => {
        await expectActionsRedirect(baseUrl);
      });
    });

    describe("production", () => {
      let fixtureDir: string;
      let server: Server | undefined;

      beforeAll(async () => {
        fixtureDir = await buildIsolatedFixture(sourceDir, "vinext-cjs-scope-variant-");
      }, 120_000);

      afterAll(() => {
        server?.close();
        if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
      });

      it("emits a server entry that plain Node loads as ESM", () => {
        const serverDir = path.join(fixtureDir, "dist", "server");
        expect(fs.existsSync(path.join(serverDir, "ssr", "index.js"))).toBe(true);
        const result = importWithNode(path.join(serverDir, "index.js"), fixtureDir);
        expect(result.stderr).not.toContain("SyntaxError");
        expect(result.status).toBe(0);
      });

      it("runs inline and exported Server Actions", async () => {
        let baseUrl: string;
        ({ server, baseUrl } = await startBuiltServer(fixtureDir));
        await expectActionsRedirect(baseUrl);
      }, 60_000);
    });
  });

  describe("production with custom server output options", () => {
    let fixtureDir: string;

    beforeAll(async () => {
      fixtureDir = await buildIsolatedFixture(FIXTURE_SOURCE_DIR, "vinext-cjs-scope-output-", {
        environments: {
          // An array-shaped output and an empty assetsDir are both valid.
          rsc: { build: { assetsDir: "" } },
          ssr: { build: { rolldownOptions: { output: [{}] } } },
        },
        plugins: [
          {
            name: "test:emit-commonjs-package-json",
            apply: "build",
            // Post-ordered and registered after vinext, so it runs after
            // vinext's own generateBundle hook.
            generateBundle: {
              order: "post",
              handler() {
                if (this.environment.name !== "rsc") return;
                this.emitFile({
                  type: "asset",
                  fileName: "package.json",
                  source: JSON.stringify({ name: "emitted", type: "commonjs" }),
                });
              },
            },
          },
        ],
      });
    }, 120_000);

    afterAll(() => {
      if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
    });

    it("keeps an emitted package.json, pinned to ESM", () => {
      const serverDir = path.join(fixtureDir, "dist", "server");
      expect(JSON.parse(fs.readFileSync(path.join(serverDir, "package.json"), "utf-8"))).toEqual({
        name: "emitted",
        type: "module",
      });
    });

    it("emits .js entries and chunks that plain Node loads as ESM", () => {
      const serverDir = path.join(fixtureDir, "dist", "server");
      const files = fs.readdirSync(serverDir, { recursive: true, encoding: "utf-8" });
      expect(files).toContain("index.js");
      expect(files).toContain(path.join("ssr", "index.js"));
      expect(files.filter((file) => file.endsWith(".mjs"))).toEqual([]);
      const result = importWithNode(path.join(serverDir, "index.js"), fixtureDir);
      expect(result.stderr).not.toContain("SyntaxError");
      expect(result.status).toBe(0);
    });
  });

  describe('production with a "type": "module" root and output in a CommonJS package', () => {
    let fixtureDir: string;

    beforeAll(async () => {
      fixtureDir = await buildIsolatedFixture(
        OUTPUT_SCOPE_FIXTURE_SOURCE_DIR,
        "vinext-cjs-output-scope-",
        {
          vinextOptions: {
            rscOutDir: "cjs-output/server",
            ssrOutDir: "cjs-output/server/ssr",
            clientOutDir: "cjs-output/client",
          },
        },
      );
    }, 120_000);

    afterAll(() => {
      if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
    });

    it("pins the server output directory to ESM", () => {
      const serverDir = path.join(fixtureDir, "cjs-output", "server");
      expect(JSON.parse(fs.readFileSync(path.join(serverDir, "package.json"), "utf-8"))).toEqual({
        type: "module",
      });
      const result = importWithNode(path.join(serverDir, "index.js"), fixtureDir);
      expect(result.stderr).not.toContain("SyntaxError");
      expect(result.status).toBe(0);
    });
  });

  describe("production into a directory with a CommonJS package.json", () => {
    let fixtureDir: string | undefined;

    afterAll(() => {
      if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
    });

    it("fails the build instead of emitting a server Node can't load", async () => {
      // `emptyOutDir: false` keeps cjs-output/package.json ("type": "commonjs")
      // in the RSC output directory.
      const build = buildIsolatedFixture(
        OUTPUT_SCOPE_FIXTURE_SOURCE_DIR,
        "vinext-cjs-outdir-pkg-",
        {
          vinextOptions: {
            rscOutDir: "cjs-output",
            ssrOutDir: "cjs-output/ssr",
            clientOutDir: "cjs-output-client",
          },
          environments: { rsc: { build: { emptyOutDir: false } } },
          onFixture: (dir) => {
            fixtureDir = dir;
          },
        },
      );
      await expect(build).rejects.toThrow(/doesn't declare "type": "module"/);
      expect(fs.readFileSync(path.join(fixtureDir!, "cjs-output", "package.json"), "utf-8")).toBe(
        fs.readFileSync(
          path.join(OUTPUT_SCOPE_FIXTURE_SOURCE_DIR, "cjs-output", "package.json"),
          "utf-8",
        ),
      );
    }, 120_000);
  });

  describe("production into a symlink to a directory in a CommonJS package", () => {
    let fixtureDir: string;

    beforeAll(async () => {
      fixtureDir = await buildIsolatedFixture(
        OUTPUT_SCOPE_FIXTURE_SOURCE_DIR,
        "vinext-cjs-output-symlink-",
        {
          vinextOptions: { rscOutDir: "linked-server", ssrOutDir: "linked-server/ssr" },
          // linked-server/ looks like part of the "type": "module" root, but
          // Node loads its modules from their real path inside cjs-output/.
          onFixture: (dir) => {
            fs.mkdirSync(path.join(dir, "cjs-output", "server"), { recursive: true });
            fs.symlinkSync(
              path.join(dir, "cjs-output", "server"),
              path.join(dir, "linked-server"),
              "junction",
            );
          },
        },
      );
    }, 120_000);

    afterAll(() => {
      if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
    });

    it("pins the real output directory to ESM", () => {
      const result = importWithNode(path.join(fixtureDir, "linked-server", "index.js"), fixtureDir);
      expect(result.stderr).not.toContain("SyntaxError");
      expect(result.status).toBe(0);
    });
  });

  describe("production into a directory with a BOM-prefixed module package.json", () => {
    let fixtureDir: string;

    beforeAll(async () => {
      fixtureDir = await buildIsolatedFixture(FIXTURE_SOURCE_DIR, "vinext-cjs-scope-bom-", {
        environments: { rsc: { build: { emptyOutDir: false } } },
        onFixture: (dir) => {
          // Node accepts the byte order mark and loads the output as ESM.
          fs.mkdirSync(path.join(dir, "dist", "server"), { recursive: true });
          fs.writeFileSync(
            path.join(dir, "dist", "server", "package.json"),
            `\uFEFF${JSON.stringify({ type: "module" })}`,
          );
        },
      });
    }, 120_000);

    afterAll(() => {
      if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
    });

    it("builds and emits a server entry that plain Node loads", () => {
      const result = importWithNode(
        path.join(fixtureDir, "dist", "server", "index.js"),
        fixtureDir,
      );
      expect(result.stderr).not.toContain("SyntaxError");
      expect(result.status).toBe(0);
    });
  });

  describe("Pages Router production with the SSR output beside the sources", () => {
    let fixtureDir: string | undefined;

    afterAll(() => {
      if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
    });

    it("fails the build instead of replacing the project's package.json", async () => {
      // The client assets module goes beside the SSR output directory, which
      // is now the project root: its CommonJS scope would make it unloadable.
      const build = buildIsolatedFixture(
        PAGES_FIXTURE_SOURCE_DIR,
        "vinext-pages-cjs-scope-outdir-",
        {
          plugins: [
            {
              name: "test:ssr-out-dir",
              configEnvironment(name) {
                return name === "ssr" ? { build: { outDir: "server" } } : null;
              },
            },
          ],
          onFixture: (dir) => {
            fixtureDir = dir;
          },
        },
      );
      await expect(build).rejects.toThrow(/isn't in a "type": "module" package scope/);
      expect(fs.readFileSync(path.join(fixtureDir!, "package.json"), "utf-8")).toBe(
        fs.readFileSync(path.join(PAGES_FIXTURE_SOURCE_DIR, "package.json"), "utf-8"),
      );
    }, 120_000);
  });

  describe("Cloudflare Pages Router build with prerendering", () => {
    let build: CloudflarePrerenderBuild | undefined;

    beforeAll(async () => {
      build = await buildCloudflareAndPrerender(CF_PAGES_FIXTURE_SOURCE_DIR, "ssr");
    }, 180_000);

    afterAll(() => {
      if (build) removeIsolatedFixtureSync(build.fixtureDir);
    });

    it("prerenders from the host-owned index.mjs Worker entry", () => {
      // vinext builds a Pages Worker pinned to `ssr` to dist/server, like the App Router's `rsc`.
      expect(fs.existsSync(path.join(build!.fixtureDir, "dist", "server", "index.mjs"))).toBe(true);
      expect(build!.routes.find((route) => route.route === "/")).toMatchObject({
        status: "rendered",
      });
    });
  });

  describe("Cloudflare App Router build with prerendering", () => {
    let build: CloudflarePrerenderBuild | undefined;

    beforeAll(async () => {
      build = await buildCloudflareAndPrerender(CF_APP_FIXTURE_SOURCE_DIR, "rsc", ["ssr"]);
    }, 180_000);

    afterAll(() => {
      if (build) removeIsolatedFixtureSync(build.fixtureDir);
    });

    it("prerenders from the host-owned index.mjs Worker and its ssr/index.js child", () => {
      const serverDir = path.join(build!.fixtureDir, "dist", "server");
      expect(fs.existsSync(path.join(serverDir, "index.mjs"))).toBe(true);
      // plugin-rsc imports the child SSR entry as a fixed ssr/index.js.
      expect(fs.existsSync(path.join(serverDir, "ssr", "index.js"))).toBe(true);
      expect(build!.routes.find((route) => route.route === "/")).toMatchObject({
        status: "rendered",
      });
    });
  });

  describe("Cloudflare App Router with an auxiliary Worker", () => {
    let fixtureDir: string | undefined;
    let devFixtureDir: string | undefined;
    let devServer: ViteDevServer | undefined;

    afterAll(async () => {
      await devServer?.close();
      if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
      if (devFixtureDir) removeIsolatedFixtureSync(devFixtureDir);
    });

    it("keeps the CDN adapter's exports out of the auxiliary Worker's entry in dev", async () => {
      devFixtureDir = await createIsolatedFixture(
        CF_APP_FIXTURE_SOURCE_DIR,
        "vinext-cf-app-aux-worker-dev-",
        undefined,
        path.resolve(import.meta.dirname, "./fixtures/cf-app-basic/node_modules"),
      );
      const { cloudflare } = (await import(
        pathToFileURL(
          path.join(devFixtureDir, "node_modules/@cloudflare/vite-plugin/dist/index.mjs"),
        ).href
      )) as {
        cloudflare: (options?: {
          inspectorPort?: false;
          viteEnvironment?: { name: string; childEnvironments?: string[] };
          auxiliaryWorkers?: { config: { name: string; main: string } }[];
        }) => Plugin;
      };
      devServer = await createServer({
        root: devFixtureDir,
        configFile: false,
        plugins: [
          vinext({ appDir: devFixtureDir, cache: { cdn: workersCacheCdnAdapter() } }),
          cloudflare({
            inspectorPort: false,
            viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
            auxiliaryWorkers: [{ config: { name: "aux-worker", main: "./aux-worker.js" } }],
          }),
          sourceVinextWorkerDeps(),
        ],
        server: { host: "127.0.0.1", port: 0 },
        logLevel: "silent",
      });

      const workerEntry = "virtual:cloudflare/worker-entry";
      const aux = await devServer.environments.aux_worker!.transformRequest(workerEntry);
      expect(aux?.code).toBeDefined();
      expect(aux!.code).not.toMatch(/VinextCachedResponse|VinextUncachedResponse/);
      const entry = await devServer.environments.rsc!.transformRequest(workerEntry);
      expect(entry?.code).toMatch(/VinextCachedResponse/);
    }, 180_000);

    it("pins the rsc output's module type, not the auxiliary Worker's", async () => {
      fixtureDir = await createIsolatedFixture(
        CF_APP_FIXTURE_SOURCE_DIR,
        "vinext-cf-app-cjs-aux-worker-",
        undefined,
        path.resolve(import.meta.dirname, "./fixtures/cf-app-basic/node_modules"),
      );
      const { cloudflare } = (await import(
        pathToFileURL(path.join(fixtureDir, "node_modules/@cloudflare/vite-plugin/dist/index.mjs"))
          .href
      )) as {
        cloudflare: (options?: {
          inspectorPort?: false;
          viteEnvironment?: { name: string; childEnvironments?: string[] };
          auxiliaryWorkers?: { config: { name: string; main: string } }[];
        }) => Plugin;
      };
      const builder = await createBuilder({
        root: fixtureDir,
        configFile: false,
        plugins: [
          vinext({ appDir: fixtureDir }),
          cloudflare({
            inspectorPort: false,
            viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
            auxiliaryWorkers: [{ config: { name: "aux-worker", main: "./aux-worker.js" } }],
          }),
        ],
        logLevel: "silent",
      });
      await builder.buildApp();

      const auxDir = path.join(fixtureDir, "dist", "aux_worker");
      expect(fs.readdirSync(auxDir)).toEqual(
        expect.arrayContaining([expect.stringMatching(/^index\.m?js$/)]),
      );
      expect(fs.existsSync(path.join(auxDir, "package.json"))).toBe(false);
      const serverPackage = path.join(fixtureDir, "dist", "server", "package.json");
      expect(JSON.parse(fs.readFileSync(serverPackage, "utf-8"))).toMatchObject({
        type: "module",
      });
    }, 180_000);
  });

  // The Pages Router's entry Worker must own the CDN adapter's host-entry
  // exports alone, as the App Router's `rsc` environment does, whatever its
  // auxiliary Workers' environments are named.
  describe("Cloudflare Pages Router with an auxiliary Worker", () => {
    let fixtureDir: string | undefined;
    let devFixtureDir: string | undefined;
    let devServer: ViteDevServer | undefined;

    afterAll(async () => {
      await devServer?.close();
      if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
      if (devFixtureDir) removeIsolatedFixtureSync(devFixtureDir);
    });

    it("keeps the CDN adapter's exports out of the auxiliary Worker's entry in dev", async () => {
      devFixtureDir = await createIsolatedFixture(
        CF_PAGES_FIXTURE_SOURCE_DIR,
        "vinext-cf-pages-aux-worker-dev-",
        undefined,
        path.resolve(import.meta.dirname, "./fixtures/cf-app-basic/node_modules"),
      );
      // The Cloudflare plugin keeps each Worker's export types in module state
      // shared by every dev server of the process, keyed by Worker name. Load
      // a fresh instance so the App Router dev server above doesn't leave its
      // Workers' types in place of this fixture's.
      const { cloudflare } = (await import(
        `${
          pathToFileURL(
            path.join(devFixtureDir, "node_modules/@cloudflare/vite-plugin/dist/index.mjs"),
          ).href
        }?pages-router-aux-worker`
      )) as {
        cloudflare: (options?: {
          inspectorPort?: false;
          auxiliaryWorkers?: {
            config: { name: string; main: string };
            viteEnvironment?: { name: string };
          }[];
        }) => Plugin;
      };
      const workerEntry = "virtual:cloudflare/worker-entry";
      // The Cloudflare plugin loads every Worker's entry while the dev server
      // starts, so record each environment's transformed entry: an auxiliary
      // Worker given the adapter's exports fails to load and the start throws.
      const hostEntries = new Map<string, string>();
      let startError: unknown;
      devServer = await createServer({
        root: devFixtureDir,
        configFile: false,
        plugins: [
          vinext({ appDir: devFixtureDir, cache: { cdn: workersCacheCdnAdapter() } }),
          cloudflare({
            inspectorPort: false,
            // The entry Worker keeps the environment name the plugin derives
            // from its Wrangler name; the auxiliary Worker takes `ssr`.
            auxiliaryWorkers: [
              {
                config: { name: "aux-worker", main: "./aux-worker.js" },
                viteEnvironment: { name: "ssr" },
              },
            ],
          }),
          sourceVinextWorkerDeps(),
          {
            name: "test:record-host-entries",
            enforce: "post",
            transform(code, id) {
              if (id.replace(/^\0/, "") === workerEntry) {
                hostEntries.set(this.environment.name, code);
              }
            },
          } as Plugin,
        ],
        server: { host: "127.0.0.1", port: 0 },
        logLevel: "silent",
      }).catch((error: unknown) => {
        startError = error;
        return undefined;
      });

      expect(hostEntries.get("vinext_cf_pages_cjs_package_scope")).toMatch(/VinextCachedResponse/);
      expect(hostEntries.get("ssr")).toBeDefined();
      expect(hostEntries.get("ssr")).not.toMatch(/VinextCachedResponse|VinextUncachedResponse/);
      expect(startError).toBeUndefined();
    }, 180_000);

    // @cloudflare/vite-plugin 1.x builds an `experimental.prerenderWorker` from
    // the same Worker entry, with the same `build.manifest: true`, as the entry
    // Worker. It keeps the stages: a prerender Worker whose entry delegates to
    // vinext's fetch handler dispatches to the adapter's response-stage exports
    // as the entry Worker does. Auxiliary Workers keep their own entries.
    it("builds the request/response stages into the entry and prerender Workers, not auxiliary ones", async () => {
      fixtureDir = await createIsolatedFixture(
        CF_PAGES_FIXTURE_SOURCE_DIR,
        "vinext-cf-pages-aux-worker-build-",
        undefined,
        path.resolve(import.meta.dirname, "./fixtures/cf-app-basic/node_modules"),
      );
      const { cloudflare } = (await import(
        pathToFileURL(path.join(fixtureDir, "node_modules/@cloudflare/vite-plugin/dist/index.mjs"))
          .href
      )) as {
        cloudflare: (options?: {
          inspectorPort?: false;
          auxiliaryWorkers?: { config: { name: string; main: string } }[];
          experimental?: { prerenderWorker?: { config: { name: string; main: string } } };
        }) => Plugin;
      };
      const builder = await createBuilder({
        root: fixtureDir,
        configFile: false,
        plugins: [
          vinext({ appDir: fixtureDir, cache: { cdn: workersCacheCdnAdapter() } }),
          cloudflare({
            inspectorPort: false,
            auxiliaryWorkers: [{ config: { name: "aux-worker", main: "./aux-worker.js" } }],
            experimental: {
              prerenderWorker: {
                // Delegates without re-exporting, so its named entrypoints come
                // from the host-entry transform alone.
                config: { name: "prerender-worker", main: "./prerender-worker.js" },
              },
            },
          }),
        ],
        logLevel: "silent",
      });
      await builder.buildApp();

      const output = (environment: string) => {
        const dir = path.resolve(
          fixtureDir!,
          builder.environments[environment]!.config.build.outDir,
        );
        const files = fs.readdirSync(dir, { recursive: true }).map(String);
        const entry = files.find((file) => /^index\.m?js$/.test(file));
        return {
          entry: entry ? fs.readFileSync(path.join(dir, entry), "utf-8") : undefined,
          stages: files.filter((file) => /vinext-(?:request|response)-stage/.test(file)),
        };
      };
      for (const environment of ["vinext_cf_pages_cjs_package_scope", "prerender_worker"]) {
        const worker = output(environment);
        expect(worker.entry).toMatch(/export\s*\{[^}]*\bVinextCachedResponse\b[^}]*\}/);
        expect(worker.entry).toMatch(/export\s*\{[^}]*\bVinextUncachedResponse\b[^}]*\}/);
        // The stages are entries of their own at the output root.
        expect(worker.stages).toEqual(
          expect.arrayContaining([
            expect.stringMatching(/^[^/\\]*vinext-request-stage[^/\\]*\.js$/),
            expect.stringMatching(/^[^/\\]*vinext-response-stage[^/\\]*\.js$/),
          ]),
        );
      }
      const aux = output("aux_worker");
      expect(aux.entry).toBeDefined();
      expect(aux.entry).not.toMatch(/VinextCachedResponse|VinextUncachedResponse/);
      expect(aux.stages).toEqual([]);
    }, 180_000);
  });

  describe("Pages Router production", () => {
    let fixtureDir: string;
    let server: Server | undefined;

    beforeAll(async () => {
      fixtureDir = await buildIsolatedFixture(PAGES_FIXTURE_SOURCE_DIR, "vinext-pages-cjs-scope-");
    }, 120_000);

    afterAll(() => {
      server?.close();
      if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
    });

    it("emits a server entry that plain Node loads as ESM", () => {
      // entry.js imports ../vinext-client-assets.js, outside dist/server.
      const result = importWithNode(
        path.join(fixtureDir, "dist", "server", "entry.js"),
        fixtureDir,
      );
      expect(result.stderr).not.toContain("SyntaxError");
      expect(result.status).toBe(0);
    });

    it("serves a page", async () => {
      let baseUrl: string;
      ({ server, baseUrl } = await startBuiltServer(fixtureDir));
      const { res, html } = await fetchHtml(baseUrl, "/");
      expect(res.status).toBe(200);
      expect(html).toContain("CJS Package Scope Pages");
      expect(html).toContain("getServerSideProps");
    }, 60_000);
  });
});

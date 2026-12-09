// `navigator.serviceWorker.register(new URL(..., import.meta.url))` support.
// Ported from Next.js:
// test/e2e/app-dir/service-worker/service-worker-register.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/service-worker/service-worker-register.test.ts
// test/e2e/app-dir/service-worker-scopes/service-worker-scopes.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/service-worker-scopes/service-worker-scopes.test.ts
// test/e2e/app-dir/service-worker-multiple/service-worker-multiple.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/service-worker-multiple/service-worker-multiple.test.ts
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import {
  build,
  createBuilder,
  createServer,
  preview,
  type PreviewServer,
  type ViteDevServer,
} from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  analyzeServiceWorkerCalls,
  serviceWorkerFileName,
  serviceWorkerRegisterArguments,
} from "../packages/vinext/src/plugins/service-worker.js";
import {
  appendHeadersRule,
  serviceWorkerHeadersRule,
} from "../packages/vinext/src/utils/service-worker.js";
import { closeProdServer, createIsolatedFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-service-worker");
const PAGES_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/pages-service-worker");
const CONFLICT_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-service-worker-conflict",
);
const SERVER_ONLY_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-service-worker-server-only",
);

function rewrite(code: string, basePath = "", id = "/app/page.js"): string {
  const { calls } = analyzeServiceWorkerCalls(code, id);
  let output = code;
  for (const call of [...calls].reverse()) {
    output =
      output.slice(0, call.argsStart) +
      serviceWorkerRegisterArguments(code, call, basePath) +
      output.slice(call.argsEnd);
  }
  return output;
}

describe("service worker register() analysis", () => {
  it("serves the root scope at sw.js and other scopes at scope-derived names", () => {
    expect(serviceWorkerFileName("/")).toBe("sw.js");
    expect(serviceWorkerFileName("/offline/mode")).toMatch(/^sw-offline-mode-[0-9a-f]{16}\.js$/);
    // Turbopack's `service_worker_chunk_filename` hashes the trimmed scope with
    // xxh3 (turbopack-ecmascript/src/references/service_worker.rs), so the file
    // name matches the one Next.js 16.4 serves.
    expect(serviceWorkerFileName("/offline/mode/")).toBe("sw-offline-mode-d018e1151e9a8ee2.js");
    // The slug is lossy, so the hash keeps distinct scopes apart.
    expect(serviceWorkerFileName("/foo/bar")).not.toBe(serviceWorkerFileName("/foo-bar"));
  });

  it("rewrites the script URL and pins the scope, keeping the user's options", () => {
    expect(
      rewrite(
        `navigator.serviceWorker.register(new URL("../lib/pwa", import.meta.url), { updateViaCache: "none" })`,
      ),
    ).toBe(
      `navigator.serviceWorker.register("/_next/static/service-worker/sw.js", ({ ...{ updateViaCache: "none" }, scope: "/" }))`,
    );
    expect(rewrite(`navigator.serviceWorker.register(new URL("./sw", import.meta.url))`)).toBe(
      `navigator.serviceWorker.register("/_next/static/service-worker/sw.js", ({ scope: "/" }))`,
    );
  });

  it("prefixes the script URL and scope with basePath", () => {
    expect(
      rewrite(`navigator.serviceWorker.register(new URL("./sw", import.meta.url))`, "/base"),
    ).toBe(
      `navigator.serviceWorker.register("/base/_next/static/service-worker/sw.js", ({ scope: "/base" }))`,
    );
    const nested = rewrite(
      `navigator.serviceWorker.register(new URL("./sw", import.meta.url), { scope: "/offline" })`,
      "/base",
    );
    expect(nested).toContain(
      `"/base/_next/static/service-worker/${serviceWorkerFileName("/offline")}"`,
    );
    expect(nested).toContain(`scope: "/base/offline"`);
  });

  it("registers a non-object options argument at the default scope", () => {
    expect(
      rewrite(`navigator.serviceWorker.register(new URL("./sw", import.meta.url), options)`),
    ).toBe(
      `navigator.serviceWorker.register("/_next/static/service-worker/sw.js", ({ ...options, scope: "/" }))`,
    );
  });

  it("reads an options object through a const binding declared once", () => {
    expect(
      rewrite(
        `const options = { scope: "/offline" };\nnavigator.serviceWorker.register(new URL("./sw", import.meta.url), options)`,
      ),
    ).toContain(
      `"/_next/static/service-worker/${serviceWorkerFileName("/offline")}", ({ ...options, scope: "/offline" })`,
    );
    // A reassignable or shadowed binding isn't followed: default scope, as
    // for any options value that isn't known statically.
    for (const declarations of [
      `let options = { scope: "/offline" };`,
      `const options = { scope: "/offline" }; function f() { const options = {}; }`,
      `const options = { scope: "/offline" }; function f(options) {}`,
      `const options = { scope: "/offline" }; try {} catch (options) {}`,
    ]) {
      expect(
        rewrite(
          `${declarations}\nnavigator.serviceWorker.register(new URL("./sw", import.meta.url), options)`,
        ),
      ).toContain(`"/_next/static/service-worker/sw.js", ({ ...options, scope: "/" })`);
    }
  });

  it("reads a const options object through TypeScript wrappers", () => {
    for (const wrapped of [
      `const options = { scope: "/offline" } as const;`,
      `const options = { scope: "/offline" } satisfies RegistrationOptions;`,
      `const options = { scope: "/offline" as const };`,
    ]) {
      expect(
        rewrite(
          `${wrapped}\nnavigator.serviceWorker.register(new URL("./sw", import.meta.url), options as RegistrationOptions)`,
          "",
          "/app/page.ts",
        ),
      ).toContain(`scope: "/offline" })`);
    }
  });

  it("leaves calls with a relative or dynamic scope untouched and warns", () => {
    const relative = analyzeServiceWorkerCalls(
      `navigator.serviceWorker.register(new URL("./sw", import.meta.url), { scope: "offline" })`,
      "/app/page.js",
    );
    expect(relative.calls).toEqual([]);
    expect(relative.warnings[0]).toContain("does not start with `/`");

    const dynamic = analyzeServiceWorkerCalls(
      `navigator.serviceWorker.register(new URL("./sw", import.meta.url), { scope: getScope() })`,
      "/app/page.js",
    );
    expect(dynamic.calls).toEqual([]);
    expect(dynamic.warnings[0]).toContain("not statically analyze-able");
  });

  it("ignores registrations that do not name a worker module", () => {
    for (const code of [
      `navigator.serviceWorker.register("/sw.js")`,
      `navigator.serviceWorker.register(new URL("https://example.com/sw.js", import.meta.url))`,
      `navigator.serviceWorker.register(new URL(name, import.meta.url))`,
      `other.serviceWorker.register(new URL("./sw", import.meta.url))`,
    ]) {
      expect(analyzeServiceWorkerCalls(code, "/app/page.js").calls).toEqual([]);
    }
  });
});

describe("Cloudflare _headers rule", () => {
  it("revalidates workers and allows their basePath scope after broader rules", () => {
    expect(serviceWorkerHeadersRule("/base")).toBe(
      [
        "# Service workers (generated by vinext)",
        "/base/_next/static/service-worker/*",
        "  ! Cache-Control",
        "  ! Service-Worker-Allowed",
        "  Cache-Control: public, max-age=0, must-revalidate",
        "  Service-Worker-Allowed: /base",
        "",
      ].join("\n"),
    );
  });

  it("is appended to an app's own _headers once", () => {
    const rule = serviceWorkerHeadersRule("");
    const userHeaders = "/*\n  X-Frame-Options: DENY";
    const merged = appendHeadersRule(userHeaders, rule);
    expect(merged).toBe(`${userHeaders}\n${rule}`);
    expect(appendHeadersRule(merged, rule)).toBe(merged);
  });
});

describe("service worker production build", () => {
  let fixtureDir = "";
  let baseUrl = "";
  let server: Server | undefined;

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(FIXTURE_DIR, "vinext-service-worker-");
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      // The app's worker plugins apply to service workers, as to Vite's web
      // worker bundles.
      worker: {
        plugins: () => [
          {
            name: "test:worker-marker",
            transform: {
              filter: { id: /sw-message\.ts$/ },
              handler: (code) => code.replace("intercepted-by-vinext-sw", "$&:worker-plugin"),
            },
          },
        ],
      },
      logLevel: "silent",
    });
    await builder.buildApp();

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      outDir: path.join(fixtureDir, "dist"),
      noCompression: true,
    }));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }, 120_000);

  afterAll(async () => {
    await closeProdServer(server);
    if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("builds workers with the app's and vinext's worker plugins", () => {
    const worker = fs.readFileSync(
      path.join(fixtureDir, "dist", "client", "_next", "static", "service-worker", "sw.js"),
      "utf8",
    );
    expect(worker).toContain("intercepted-by-vinext-sw:worker-plugin");
    // A "use server" import is a Server Function reference, not its body.
    expect(worker).toContain("Server Functions cannot be called");
    expect(worker).not.toContain("service-worker-server-action-body");
  });

  it("compiles each worker into one self-contained script per scope", () => {
    const workerDir = path.join(fixtureDir, "dist", "client", "_next", "static", "service-worker");
    const offlineFile = serviceWorkerFileName("/offline/mode");
    expect(fs.readdirSync(workerDir).sort()).toEqual([offlineFile, "sw.js"].sort());

    const worker = fs.readFileSync(path.join(workerDir, "sw.js"), "utf8");
    // The imported module is bundled in, and the classic script loads nothing.
    expect(worker).toContain("intercepted-by-vinext-sw");
    expect(worker).not.toMatch(/^\s*(?:import|export)\b/m);
    expect(worker).toContain("addEventListener");
    // Assets the worker references are inlined, as nothing else is served.
    expect(worker).toContain("data:text/plain");
  });

  it("rewrites the registering client module", () => {
    const chunksDir = path.join(fixtureDir, "dist", "client", "_next", "static");
    const clientCode = fs
      .readdirSync(chunksDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
      .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
      .find((code) => code.includes("/_next/static/service-worker/sw.js"));
    expect(clientCode).toBeDefined();
    expect(clientCode).toContain(
      `/_next/static/service-worker/${serviceWorkerFileName("/offline/mode")}`,
    );
    expect(clientCode).toMatch(/updateViaCache:\s*["'`]none["'`]/);
    expect(clientCode).toMatch(/scope:\s*["'`]\/offline\/mode["'`]/);
    // The raw worker source is no longer emitted as an asset.
    expect(clientCode).not.toMatch(/pwa[-.][\w-]+\.ts/);
  });

  it("serves the worker as a revalidated, mutable asset with Service-Worker-Allowed", async () => {
    const response = await fetch(`${baseUrl}/_next/static/service-worker/sw.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(response.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(response.headers.get("service-worker-allowed")).toBe("/");
    const etag = response.headers.get("etag");
    expect(etag).toBeTruthy();

    const conditional = await fetch(`${baseUrl}/_next/static/service-worker/sw.js`, {
      headers: { "If-None-Match": etag! },
      // undici sends `Cache-Control: no-cache` with conditional headers
      // unless told otherwise, which defeats the ETag check.
      cache: "force-cache",
    });
    expect(conditional.status).toBe(304);

    const offline = await fetch(
      `${baseUrl}/_next/static/service-worker/${serviceWorkerFileName("/offline/mode")}`,
    );
    expect(offline.status).toBe(200);
    expect(offline.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
  });

  it("serves the worker with the same headers from vite preview", async () => {
    let previewServer: PreviewServer | undefined;
    try {
      previewServer = await preview({
        root: fixtureDir,
        configFile: false,
        plugins: [vinext({ appDir: fixtureDir })],
        logLevel: "silent",
        preview: { port: 0, host: "127.0.0.1" },
      });
      const previewUrl = previewServer.resolvedUrls!.local[0]!.replace(/\/$/, "");
      const response = await fetch(`${previewUrl}/_next/static/service-worker/sw.js`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
      expect(response.headers.get("service-worker-allowed")).toBe("/");
      expect(await response.text()).toContain("intercepted-by-vinext-sw");
      const conditional = await fetch(`${previewUrl}/_next/static/service-worker/sw.js`, {
        headers: { "If-None-Match": response.headers.get("etag")! },
        cache: "force-cache",
      });
      expect(conditional.status).toBe(304);
    } finally {
      await previewServer?.close();
    }
  });
});

describe("service worker dev server", () => {
  let fixtureDir = "";
  let server: ViteDevServer | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(FIXTURE_DIR, "vinext-service-worker-dev-");
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
    server = await createServer({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
      server: { port: 0 },
      // No dep discovery: a run it starts can still be writing to the deps
      // directory when the server closes, which rejects unhandled.
      optimizeDeps: { noDiscovery: true },
      // The legacy array form of the app's worker plugins, which Vite still
      // accepts for web workers.
      worker: {
        plugins: [
          {
            name: "test:worker-marker",
            transform: {
              filter: { id: /sw-message\.ts$/ },
              handler: (code: string) =>
                code.replace("intercepted-by-vinext-sw", "$&:worker-plugin"),
            },
          },
        ] as never,
      },
    });
    await server.listen();
    baseUrl = server.resolvedUrls!.local[0]!.replace(/\/$/, "");
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("serves the registered worker bundle with the service worker headers", async () => {
    const page = await server!.environments.client.transformRequest("/app/page.tsx");
    expect(page?.code).toContain(`"/_next/static/service-worker/sw.js"`);

    const response = await fetch(`${baseUrl}/_next/static/service-worker/sw.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(response.headers.get("service-worker-allowed")).toBe("/");
    const body = await response.text();
    expect(body).toContain("intercepted-by-vinext-sw:worker-plugin");
    expect(body).not.toMatch(/^\s*(?:import|export)\b/m);

    const conditional = await fetch(`${baseUrl}/_next/static/service-worker/sw.js`, {
      headers: { "If-None-Match": `"other", W/${response.headers.get("etag")}` },
      cache: "force-cache",
    });
    expect(conditional.status).toBe(304);
  });

  it("rebuilds the worker when the registering module switches its source", async () => {
    const pageFile = path.join(fixtureDir, "app", "page.tsx");
    const page = fs.readFileSync(pageFile, "utf8");
    fs.writeFileSync(pageFile, page.replace('"../lib/pwa"', '"../lib/pwa-offline"'));
    const pageModule =
      await server!.environments.client.moduleGraph.getModuleByUrl("/app/page.tsx");
    server!.environments.client.moduleGraph.invalidateModule(pageModule!);
    await server!.environments.client.transformRequest("/app/page.tsx");

    const body = await (await fetch(`${baseUrl}/_next/static/service-worker/sw.js`)).text();
    expect(body).toContain("skipWaiting");
    expect(body).not.toContain("intercepted-by-vinext-sw");
  });
  it("serves the latest registration for a scope after another module takes it over", async () => {
    // The page still registers its own worker at "/". In dev, the module that
    // registered a scope last wins, as an earlier one may be unreachable now.
    fs.writeFileSync(
      path.join(fixtureDir, "lib", "register-root.ts"),
      `navigator.serviceWorker.register(new URL("./pwa", import.meta.url));\n`,
    );
    await server!.environments.client.transformRequest("/lib/register-root.ts");

    const body = await (await fetch(`${baseUrl}/_next/static/service-worker/sw.js`)).text();
    expect(body).toContain("intercepted-by-vinext-sw");
  });

  it("stops serving a worker once an edit removes its registration", async () => {
    // The edit leaves no `serviceWorker` reference, so the transform filter
    // skips the module and only the file watcher can forget its registration.
    const file = path.join(fixtureDir, "lib", "register-root.ts");
    fs.writeFileSync(file, "export {};\n");
    // The watcher reports real paths (macOS tmp dirs sit behind a symlink).
    server!.watcher.emit("change", fs.realpathSync(file));

    const response = await fetch(`${baseUrl}/_next/static/service-worker/sw.js`);
    expect(response.status).toBe(404);
  });
});

describe("conflicting service worker registrations", () => {
  let fixtureDir = "";

  afterAll(() => {
    if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("fails the build when different workers register for the same scope", async () => {
    fixtureDir = await createIsolatedFixture(
      CONFLICT_FIXTURE_DIR,
      "vinext-service-worker-conflict-",
    );
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await expect(builder.buildApp()).rejects.toThrow(
      /Multiple service workers with different source files were registered for scope '\/'/,
    );
  }, 120_000);
});

describe("service worker server-only imports", () => {
  let fixtureDir = "";

  afterAll(() => {
    if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("fails the build when a worker imports server-only", async () => {
    fixtureDir = await createIsolatedFixture(
      SERVER_ONLY_FIXTURE_DIR,
      "vinext-service-worker-server-only-",
    );
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await expect(builder.buildApp()).rejects.toThrow(/depends on "server-only"/);
  }, 120_000);
});

// Ported from Next.js: test/e2e/service-worker-pages/service-worker-pages.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/service-worker-pages/service-worker-pages.test.ts
// The browser half (registration, control, interception) needs a browser; this
// checks the build and the served script, which are what vinext produces.
describe("service worker Pages Router production build", () => {
  let fixtureDir = "";
  let baseUrl = "";
  let server: Server | undefined;

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(PAGES_FIXTURE_DIR, "vinext-pages-service-worker-");
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
    const outDir = path.join(fixtureDir, "dist");
    for (const buildOptions of [
      {
        outDir: path.join(outDir, "server"),
        ssr: "virtual:vinext-server-entry",
        rolldownOptions: { output: { entryFileNames: "entry.js" } },
      },
      {
        outDir: path.join(outDir, "client"),
        manifest: true,
        ssrManifest: true,
        rolldownOptions: { input: "virtual:vinext-client-entry" },
      },
    ]) {
      await build({
        root: fixtureDir,
        configFile: false,
        plugins: [vinext({ disableAppRouter: true })],
        logLevel: "silent",
        build: buildOptions,
      });
    }

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const started = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
    });
    server = "server" in started ? started.server : started;
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }, 120_000);

  afterAll(async () => {
    await closeProdServer(server);
    if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("registers the worker at sw.js, the root scope's file", () => {
    const clientDir = path.join(fixtureDir, "dist", "client");
    const clientCode = fs
      .readdirSync(clientDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
      .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
      .find((code) => code.includes("/_next/static/service-worker/sw.js"));
    expect(clientCode).toBeDefined();
    expect(clientCode).toMatch(/scope:\s*["'`]\/["'`]/);
  });

  it("serves the worker chunk as a revalidated, mutable asset", async () => {
    const response = await fetch(`${baseUrl}/_next/static/service-worker/sw.js`);
    expect(response.status).toBe(200);
    const cacheControl = response.headers.get("cache-control");
    expect(cacheControl).not.toContain("immutable");
    expect(cacheControl).toContain("max-age=0");
    expect(response.headers.get("service-worker-allowed")).toBe("/");
    expect(await response.text()).toContain("intercepted-by-pages-sw");
  });

  it("does not inline the worker source into the server bundle", () => {
    // The Pages Router runs the page on the server too, where
    // vinext:server-url-assets would otherwise read the worker's `new URL()`
    // as an asset to fetch.
    const serverDir = path.join(fixtureDir, "dist", "server");
    const serverCode = fs
      .readdirSync(serverDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.m?js$/.test(entry.name))
      .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
      .join("\n");
    // server-url-assets inlines an asset's bytes as base64.
    const workerSource = fs.readFileSync(path.join(fixtureDir, "lib", "pwa.ts"));
    expect(serverCode).not.toContain(workerSource.toString("base64"));
    expect(serverCode).not.toContain("intercepted-by-pages-sw");
  });
});

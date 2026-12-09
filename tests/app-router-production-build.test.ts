import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder } from "vite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { runPrerender } from "../packages/vinext/src/build/run-prerender.js";
import {
  APP_FIXTURE_DIR,
  createIsolatedFixture,
  fetchRsc,
  startFixtureServer,
  testCacheDir,
} from "./helpers.js";

type BuiltAppHandler = (request: Request) => Promise<Response | string | null | undefined>;

type ClientManifestEntry = {
  dynamicImports?: string[];
  file: string;
  imports?: string[];
  isEntry?: boolean;
  name?: string;
  src?: string;
};

function isBuiltAppHandler(value: unknown): value is BuiltAppHandler {
  return typeof value === "function";
}

// These tests call built handlers directly, as an embedding, so no server owns
// the requests' background work (ISR writes, segment-data collection). Like a
// host that owns the request's lifetime, the file hands the handlers a
// waitUntil through Next.js's builtin request context and settles that work
// before a test removes the build it loads modules from.
const NEXT_REQUEST_CONTEXT_SYMBOL = Symbol.for("@next/request-context");
const embedderBackgroundWork = new Set<Promise<unknown>>();
const embedderRequestContext = {
  waitUntil(promise: Promise<unknown>) {
    embedderBackgroundWork.add(promise);
  },
};

beforeAll(() => {
  Reflect.set(globalThis, NEXT_REQUEST_CONTEXT_SYMBOL, { get: () => embedderRequestContext });
});

afterAll(() => {
  Reflect.deleteProperty(globalThis, NEXT_REQUEST_CONTEXT_SYMBOL);
});

/** Settle the handlers' background work, including work it schedules in turn. */
async function settleEmbedderBackgroundWork(): Promise<void> {
  while (embedderBackgroundWork.size > 0) {
    const pending = [...embedderBackgroundWork];
    embedderBackgroundWork.clear();
    await Promise.allSettled(pending);
  }
}

/** List every file under `dir` (recursively) as sorted `/`-joined relative paths. */
function listFiles(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), relative));
    else out.push(relative);
  }
  return out.sort();
}

/** Concatenate every `.js` file under `dir` (recursively) for substring checks. */
// Client file names are hash-only; chunk names live in the client build manifest.
function clientChunks(clientDir: string): { name: string; file: string }[] {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(clientDir, ".vite", "manifest.json"), "utf-8"),
  ) as Record<string, { file: string; name?: string }>;
  return Object.values(manifest).flatMap(({ name, file }) =>
    name && file.endsWith(".js") ? [{ name, file: path.join(clientDir, file) }] : [],
  );
}

function clientChunkNames(clientDir: string): string[] {
  return clientChunks(clientDir).map((chunk) => chunk.name);
}

function clientChunkFileByName(clientDir: string, match: (name: string) => boolean) {
  return clientChunks(clientDir).find((chunk) => match(chunk.name))?.file;
}

function readAllJs(dir: string, skipDirs: readonly string[] = []): string {
  let out = "";
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out += skipDirs.includes(entry.name) ? "" : readAllJs(full);
    else if (entry.name.endsWith(".js")) out += fs.readFileSync(full, "utf-8");
  }
  return out;
}

// Ported from Next.js: test/production/app-dir/dangling-symlink-project-dir/
// https://github.com/vercel/next.js/tree/canary/test/production/app-dir/dangling-symlink-project-dir
describe("App Router convention discovery with dangling symlinks", () => {
  it("discovers pages and a symlinked proxy in development and production", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-dangling-symlink-"));
    const appDir = path.join(root, "src");
    try {
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(root, "node_modules"),
        "junction",
      );
      fs.mkdirSync(path.join(root, "src", "app"), { recursive: true });
      fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
      fs.writeFileSync(
        path.join(root, "src", "app", "layout.tsx"),
        "export default function Root({ children }) { return <html><body>{children}</body></html>; }",
      );
      fs.writeFileSync(
        path.join(root, "src", "app", "page.tsx"),
        "export default function Page() { return <p>symlink test page</p>; }",
      );
      fs.writeFileSync(
        path.join(root, "src", "proxy-impl.ts"),
        `import { NextResponse } from "next/server";
export function proxy() {
  const response = NextResponse.next();
  response.headers.set("x-test-proxy", "symlinked");
  return response;
}`,
      );
      fs.symlinkSync("missing", path.join(root, "dangling-link"), "file");
      fs.symlinkSync("missing.ts", path.join(root, "instrumentation.ts"), "file");
      fs.symlinkSync("missing.ts", path.join(root, "src", "middleware.ts"), "file");
      fs.symlinkSync("proxy-impl.ts", path.join(root, "src", "proxy.ts"), "file");

      async function expectPage(baseUrl: string) {
        const response = await fetch(baseUrl);
        const html = await response.text();
        expect(response.status, html).toBe(200);
        expect(response.headers.get("x-test-proxy")).toBe("symlinked");
        expect(html).toContain("symlink test page");
      }

      const dev = await startFixtureServer(root, { appDir });
      try {
        await expectPage(dev.baseUrl);
      } finally {
        await dev.server.close();
      }

      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [vinext({ appDir })],
        logLevel: "silent",
      });
      await builder.buildApp();
      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const { server } = await startProdServer({
        host: "127.0.0.1",
        port: 0,
        outDir: path.join(root, "dist"),
        silent: true,
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing TCP server address");
        await expectPage(`http://127.0.0.1:${address.port}`);
      } finally {
        await server[Symbol.asyncDispose]();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("App Router Production build", () => {
  let fixtureDir: string;
  let outDir: string;

  beforeAll(async () => {
    // Build only the routes exercised below, rather than rebuilding every
    // unrelated app-basic regression fixture for each build-ID variant.
    const fixturePaths = [
      "package.json",
      "tsconfig.json",
      "instrumentation.ts",
      "instrumentation-state.ts",
      "prod-singleton-state.ts",
      "app/layout.tsx",
      "app/page.tsx",
      "app/not-found.tsx",
      "app/about",
      "app/actions",
      "app/blog",
      "app/components",
      "app/dashboard",
      "app/use-cache-client-import",
    ].map((entry) => path.join(APP_FIXTURE_DIR, entry));
    fixtureDir = await createIsolatedFixture(
      APP_FIXTURE_DIR,
      "vinext-app-production-build-",
      (src) =>
        fixturePaths.some(
          (entry) =>
            src === entry || src.startsWith(entry + path.sep) || entry.startsWith(src + path.sep),
        ),
      path.join(APP_FIXTURE_DIR, "node_modules"),
    );
    outDir = path.join(fixtureDir, "dist");
  });

  afterAll(() => {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("produces RSC/SSR/client bundles via vite build", async () => {
    const builder = await createBuilder({
      root: fixtureDir,
      cacheDir: testCacheDir(fixtureDir),
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await builder.buildApp();

    // RSC entry should exist (at dist/server/index.js)
    expect(fs.existsSync(path.join(outDir, "server", "index.js"))).toBe(true);
    // SSR entry should exist (at dist/server/ssr/index.js)
    expect(fs.existsSync(path.join(outDir, "server", "ssr", "index.js"))).toBe(true);
    // Client bundle should exist
    expect(fs.existsSync(path.join(outDir, "client"))).toBe(true);

    // Client JS should land under Next.js's canonical `_next/static/chunks/`
    // directory.
    const clientAssets = fs.readdirSync(path.join(outDir, "client", "_next", "static", "chunks"));
    expect(clientAssets.some((f: string) => f.endsWith(".js"))).toBe(true);
    // Client references that the same routes reach load through a route group
    // chunk (app/actions renders two).
    const chunkNames = clientChunkNames(path.join(outDir, "client"));
    expect(chunkNames.some((name) => name.includes("client-reference-group"))).toBe(true);
    const clientJs = readAllJs(path.join(outDir, "client"));

    // Ported from Next.js:
    // test/production/app-dir/browser-chunks/browser-chunks.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/production/app-dir/browser-chunks/browser-chunks.test.ts
    //
    // Dev overlay and HMR plumbing must not create a production client chunk
    // edge. Keep this list focused on symbols/module ids that only belong to
    // vinext's App Router dev overlay path.
    for (const devOnlyNeedle of [
      "dev-error-overlay",
      "vinext-dev-error-overlay",
      "installDevErrorOverlay",
      "installViteHmrErrorHandler",
      "rsc:update",
    ]) {
      expect(clientJs).not.toContain(devOnlyNeedle);
    }

    // A "use cache" module that a Client Component imports reaches the
    // browser as server references, `.mts` modules included: neither its
    // function bodies nor its module-scope values are bundled.
    expect(clientJs).toContain("call-client-imported-mts-cache");
    expect(clientJs).not.toContain("mts-cache-server-marker");
    expect(clientJs).not.toContain("client-mts-cache:");

    // Ported from the client-reference chunk ownership covered by Next.js:
    // test/e2e/app-dir/client-reference-chunking/client-reference-chunking.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/client-reference-chunking/client-reference-chunking.test.ts
    //
    // `next/link` is a client reference used by selected routes. It must remain
    // a lazy chunk instead of being pulled into the eager App Router bootstrap
    // by vinext's manual chunk policy.
    const clientManifest = JSON.parse(
      fs.readFileSync(path.join(outDir, "client", ".vite", "manifest.json"), "utf-8"),
    ) as Record<string, ClientManifestEntry>;
    const browserEntryKey = Object.keys(clientManifest).find(
      (key) => clientManifest[key]?.isEntry === true,
    );
    const linkEntryKey = Object.keys(clientManifest).find((key) => {
      const entry = clientManifest[key];
      const source = entry?.src?.replaceAll("\\", "/") ?? key.replaceAll("\\", "/");
      return entry?.name === "link" || /\/shims\/link\.(?:js|tsx)$/.test(source);
    });
    const serverActionClientKey = Object.keys(clientManifest).find((key) => {
      const source = clientManifest[key]?.src?.replaceAll("\\", "/") ?? key.replaceAll("\\", "/");
      return source.includes("/server/app-browser-server-action-client.");
    });
    expect(browserEntryKey).toBeDefined();
    expect(linkEntryKey).toBeDefined();
    expect(serverActionClientKey).toBeDefined();

    const eagerKeys = new Set<string>();
    const visitEagerImports = (key: string): void => {
      if (eagerKeys.has(key)) return;
      eagerKeys.add(key);
      for (const importedKey of clientManifest[key]?.imports ?? []) {
        visitEagerImports(importedKey);
      }
    };
    if (browserEntryKey) visitEagerImports(browserEntryKey);
    expect(linkEntryKey ? eagerKeys.has(linkEntryKey) : true).toBe(false);

    // The browser RouteManifest grows with every route of the app, so the
    // eager bootstrap must not inline it (#3957). It loads from its own lazy
    // chunk, which carries only the maps and fields the browser reads.
    const readClientChunk = (key: string): string =>
      fs.readFileSync(path.join(outDir, "client", clientManifest[key]!.file), "utf-8");
    const eagerJs = [...eagerKeys].map(readClientChunk).join("\n");
    // Route ids that are `route:` plus their pattern are not serialized, so
    // check layout and slot ids.
    for (const graphId of ["layout:/dashboard", "slot:team:/dashboard"]) {
      expect(eagerJs).not.toContain(graphId);
    }
    const routeManifestKey = Object.keys(clientManifest).find((key) =>
      key.includes("vinext-app-route-manifest"),
    );
    expect(routeManifestKey).toBeDefined();
    expect(eagerKeys.has(routeManifestKey!)).toBe(false);
    expect(
      [...eagerKeys].some((key) =>
        (clientManifest[key]?.dynamicImports ?? []).includes(routeManifestKey!),
      ),
    ).toBe(true);
    const routeManifestJs = readClientChunk(routeManifestKey!);
    expect(routeManifestJs).toContain("layout:/dashboard");
    expect(routeManifestJs).toContain("slot:team:/dashboard");
    expect(routeManifestJs).toContain("JSON.parse(");
    for (const unreadField of ["routeHandlerId", "templateIds", "boundaries", "defaults"]) {
      expect(routeManifestJs).not.toContain(unreadField);
    }

    // RSC bundle should contain route handling code
    const rscEntry = fs.readFileSync(path.join(outDir, "server", "index.js"), "utf-8");
    expect(rscEntry).toContain("handler");
    // The Node production host starts the request root outside the bundled
    // Worker handler, so the default export must retain its registration hook.
    expect(rscEntry).toContain("__ensureInstrumentation");
    expect(readAllJs(path.join(outDir, "server"))).not.toContain("cloudflare:workers");
    expect(readAllJs(path.join(outDir, "server"))).not.toContain("cloudflare-workers");

    // The Node server renders HTML with React's Node Fizz build, as Next.js
    // does: the SSR bundle imports the condition-resolved entries, which Node
    // resolves to server.node / static.node, instead of the edge build.
    const ssrJs = readAllJs(path.join(outDir, "server", "ssr"));
    expect(ssrJs).toMatch(/from\s*["'`]react-dom\/server["'`]/);
    expect(ssrJs).not.toContain("react-dom/server.edge");
    expect(ssrJs).not.toContain("react-dom/static.edge");
    // The Flight server is its Node build too, so both schedule their work the
    // same way (#4770), and plugin-rsc's runtime shares it instead of bundling
    // the edge build beside it.
    // Every build of the Flight server exports decodeReplyFromAsyncIterable,
    // and only the Node build exports decodeReplyFromBusboy.
    const rscJs = readAllJs(path.join(outDir, "server"), ["ssr"]);
    const flightExports = rscJs.match(/\.decodeReplyFromAsyncIterable\s*=/g)?.length ?? 0;
    const nodeFlightExports = rscJs.match(/\.decodeReplyFromBusboy\s*=/g)?.length ?? 0;
    expect(nodeFlightExports).toBeGreaterThan(0);
    expect(flightExports).toBe(nodeFlightExports);

    // Asset manifest should be generated
    expect(fs.existsSync(path.join(outDir, "server", "__vite_rsc_assets_manifest.js"))).toBe(true);

    // BUILD_ID must be written to dist/server so post-build tools such as
    // seed-cache and the e2e deploy harness can read the build identifier
    // without parsing the (minified) server bundle. Regression guard: the
    // vinext:build-id plugin previously used closeBundle, which does not fire
    // during the multi-environment buildApp() pipeline, so the file was
    // silently never written for pure App Router apps.
    const buildIdPath = path.join(outDir, "server", "BUILD_ID");
    expect(fs.existsSync(buildIdPath)).toBe(true);
    const buildId = fs.readFileSync(buildIdPath, "utf-8").trim();
    expect(buildId.length).toBeGreaterThan(0);
    const rscBuildId = fs.readFileSync(path.join(outDir, "server", "RSC_BUILD_ID"), "utf-8").trim();
    expect(rscBuildId).toMatch(/^[0-9a-f]{32}$/);
    // The per-build RSC identity stamps server responses only. If it reaches a
    // client chunk, every build renames that chunk and all of its importers.
    expect(readAllJs(path.join(outDir, "server"))).toContain(rscBuildId);
    expect(clientJs).not.toContain(rscBuildId);
    // Nor may the random default build ID (generateBuildId is not pinned
    // here). Next.js keeps it out of client chunks, so pinning only
    // deploymentId keeps chunk names stable.
    expect(clientJs).not.toContain(buildId);

    const warmupManifestPath = path.join(outDir, "server", "vinext-prerender-paths.json");
    expect(fs.existsSync(warmupManifestPath)).toBe(false);
    expect(fs.existsSync(path.join(outDir, "server", "prerendered-routes"))).toBe(false);
  }, 30000);

  it("omits the browser server-action client when the app has no server actions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-action-free-client-"));

    try {
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      fs.mkdirSync(path.join(tmpDir, "app"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "page.tsx"),
        `export default function Page() {
  return <p>action-free</p>;
}
`,
      );

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      const clientDir = path.join(tmpDir, "dist", "client");
      const manifest = fs.readFileSync(path.join(clientDir, ".vite", "manifest.json"), "utf-8");
      expect(manifest).not.toContain("app-browser-server-action-client");
      expect(readAllJs(clientDir)).not.toContain("UnrecognizedActionError");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30000);

  it("loads each client reference from its own chunk with disableNextLikeChunking", async () => {
    const builder = await createBuilder({
      root: fixtureDir,
      cacheDir: testCacheDir(fixtureDir),
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir, disableNextLikeChunking: true })],
      logLevel: "silent",
    });
    await builder.buildApp();

    const clientAssets = fs.readdirSync(path.join(outDir, "client", "_next", "static", "chunks"));
    expect(clientAssets.some((f: string) => f.endsWith(".js"))).toBe(true);
    const chunkNames = clientChunkNames(path.join(outDir, "client"));
    expect(chunkNames.some((name) => name.includes("client-reference-group"))).toBe(false);
  }, 30000);

  // Route grouping with another chunk group broke hydration in a prototype
  // (out-of-order evaluation), so either kind of foreign group turns it off.
  it("loads each client reference from its own chunk when the client build has user chunk groups", async () => {
    const builder = await createBuilder({
      root: fixtureDir,
      cacheDir: testCacheDir(fixtureDir),
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      environments: {
        client: {
          build: {
            rolldownOptions: {
              output: {
                codeSplitting: { groups: [{ name: "user-react-dom", test: /react-dom/ }] },
              },
            },
          },
        },
      },
      logLevel: "silent",
    });
    await builder.buildApp();

    const clientAssets = fs.readdirSync(path.join(outDir, "client", "_next", "static", "chunks"));
    expect(clientAssets.some((f: string) => f.endsWith(".js"))).toBe(true);
    const chunkNames = clientChunkNames(path.join(outDir, "client"));
    expect(chunkNames).toContain("user-react-dom");
    expect(chunkNames.some((name) => name.includes("client-reference-group"))).toBe(false);
  }, 30000);

  it("loads each client reference from its own chunk when a plugin adds a chunk group in outputOptions", async () => {
    const builder = await createBuilder({
      root: fixtureDir,
      cacheDir: testCacheDir(fixtureDir),
      configFile: false,
      plugins: [
        {
          name: "test:add-client-chunk-group",
          outputOptions(output) {
            if (this.environment?.name !== "client") return;
            const codeSplitting =
              typeof output.codeSplitting === "object" ? output.codeSplitting : {};
            return {
              ...output,
              codeSplitting: {
                ...codeSplitting,
                groups: [
                  { name: "plugin-react-dom", test: /react-dom/ },
                  ...(codeSplitting.groups ?? []),
                ],
              },
            };
          },
        },
        vinext({ appDir: fixtureDir }),
      ],
      logLevel: "silent",
    });
    await builder.buildApp();

    const clientAssets = fs.readdirSync(path.join(outDir, "client", "_next", "static", "chunks"));
    expect(clientAssets.some((f: string) => f.endsWith(".js"))).toBe(true);
    const chunkNames = clientChunkNames(path.join(outDir, "client"));
    expect(chunkNames).toContain("plugin-react-dom");
    expect(chunkNames.some((name) => name.includes("client-reference-group"))).toBe(false);
  }, 30000);

  it("keeps code-split chunks of separately bundled workers apart when their code is identical", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-worker-chunk-names-"));

    try {
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      fs.mkdirSync(path.join(tmpDir, "app"));
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "workers.tsx"),
        `"use client";
import { useEffect } from "react";
export function Workers() {
  useEffect(() => {
    new Worker(new URL("./worker-a.ts", import.meta.url), { type: "module" });
    new Worker(new URL("./worker-b.ts", import.meta.url), { type: "module" });
  }, []);
  return null;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "page.tsx"),
        `import { Workers } from "./workers";
export default function Page() {
  return <main><Workers /></main>;
}
`,
      );
      for (const id of ["a", "b"]) {
        fs.writeFileSync(
          path.join(tmpDir, "app", `worker-${id}.ts`),
          `import(\`./lazy-${id}\`).then((m) => self.postMessage(m.value));\n`,
        );
        // Identical code, so a content hash alone can't tell the chunks apart.
        fs.writeFileSync(
          path.join(tmpDir, "app", `lazy-${id}.ts`),
          `export const value = "same";\n`,
        );
      }

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        worker: { format: "es" },
        build: { sourcemap: true },
        logLevel: "silent",
      });
      await builder.buildApp();

      const workersDir = path.join(tmpDir, "dist", "client", "_next", "static", "workers");
      const files = fs.readdirSync(workersDir);
      // Hash-only names: no worker source names in public URLs.
      expect(files.filter((f) => /worker-|lazy-/.test(f))).toEqual([]);
      const mapSources = files
        .filter((f) => f.endsWith(".js.map"))
        .map(
          (f) =>
            (
              JSON.parse(fs.readFileSync(path.join(workersDir, f), "utf-8")) as {
                sources: string[];
              }
            ).sources,
        );
      for (const id of ["a", "b"]) {
        expect(
          mapSources.filter((sources) =>
            sources.some((source) => source.endsWith(`lazy-${id}.ts`)),
          ),
        ).toHaveLength(1);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30000);

  it("groups client references that import URLs without measuring them", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-group-url-import-"));

    try {
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      fs.mkdirSync(path.join(tmpDir, "app"));
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "a.tsx"),
        `"use client";
import confetti from "https://esm.sh/canvas-confetti@1.9.3";
export function A() { return <p onClick={() => confetti()}>a</p>; }
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "b.tsx"),
        `"use client";\nexport function B() { return <p>b</p>; }\n`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "page.tsx"),
        `import { A } from "./a";
import { B } from "./b";
export default function Page() {
  return <main><A /><B /></main>;
}
`,
      );

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      // Loading the external URL module never settles, which hung the build.
      await builder.buildApp();

      const group = clientChunkFileByName(path.join(tmpDir, "dist", "client"), (name) =>
        name.includes("client-reference-group"),
      );
      expect(group).toBeDefined();
      expect(fs.readFileSync(group!, "utf-8")).toContain("https://esm.sh/canvas-confetti@1.9.3");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30000);

  // Ported from test/e2e/app-dir/client-reference-side-effects: a "use client"
  // module the page imports only for its side effects never renders, so, as
  // with Turbopack, it never runs, even when a reference the same routes reach
  // renders. Grouped with that reference, it ran whenever the group loaded.
  it("keeps a side-effect-only client module out of the group of a rendered reference", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-group-side-effect-only-"));

    try {
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      fs.mkdirSync(path.join(tmpDir, "app"));
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "side-effect-only.ts"),
        `"use client";\nif (typeof window !== "undefined") (window as any).SIDE_EFFECT_ONLY_MARKER = true;\n`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "a.tsx"),
        `"use client";\nexport function A() { return <p>A_MARKER</p>; }\n`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "b.tsx"),
        `"use client";\nexport function B() { return <p>B_MARKER</p>; }\n`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "page.tsx"),
        `import "./side-effect-only";
import { A } from "./a";
import { B } from "./b";
export default function Page() {
  return <main><A /><B /></main>;
}
`,
      );

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      const group = clientChunkFileByName(path.join(tmpDir, "dist", "client"), (name) =>
        name.includes("client-reference-group"),
      );
      // The rendered references still share their group.
      expect(group).toBeDefined();
      const groupSource = fs.readFileSync(group!, "utf-8");
      expect(groupSource).toContain("A_MARKER");
      expect(groupSource).toContain("B_MARKER");
      expect(groupSource).not.toContain("SIDE_EFFECT_ONLY_MARKER");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30000);

  it("charges only the barrel re-exports a client reference imports when sideEffects lists files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-group-barrel-side-effects-"));

    try {
      const rootModules = path.resolve(import.meta.dirname, "../node_modules");
      fs.mkdirSync(path.join(tmpDir, "node_modules"));
      for (const entry of fs.readdirSync(rootModules)) {
        fs.symlinkSync(
          path.join(rootModules, entry),
          path.join(tmpDir, "node_modules", entry),
          "junction",
        );
      }
      // Library builds commonly mark only CSS as side-effectful and import
      // files with explicit extensions.
      const pkgDir = path.join(tmpDir, "node_modules", "barrel-pkg");
      fs.mkdirSync(path.join(pkgDir, "parts"), { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: "barrel-pkg",
          type: "module",
          sideEffects: ["**/*.css"],
          exports: "./index.js",
        }),
      );
      fs.writeFileSync(
        path.join(pkgDir, "index.js"),
        `export { Small } from "./small.js";\nexport * from "./parts/index.js";\n`,
      );
      fs.writeFileSync(
        path.join(pkgDir, "small.js"),
        `export function Small() { return "SMALL_MARKER"; }\n`,
      );
      fs.writeFileSync(
        path.join(pkgDir, "parts", "index.js"),
        `export { Big } from "./big.js";\nexport { Big2 } from "./big2.js";\n`,
      );
      for (const name of ["Big", "Big2"]) {
        fs.writeFileSync(
          path.join(pkgDir, "parts", `${name.toLowerCase()}.js`),
          `export function ${name}() { return "BIG_MARKER${"x".repeat(150_000)}"; }\n`,
        );
      }
      fs.mkdirSync(path.join(tmpDir, "app"));
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "uses-small.tsx"),
        `"use client";
import { Small } from "barrel-pkg";
export function UsesSmall() { return <p>{Small()}</p>; }
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "local.tsx"),
        `"use client";\nexport function Local() { return <p>LOCAL_MARKER</p>; }\n`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "page.tsx"),
        `import { Local } from "./local";
import { UsesSmall } from "./uses-small";
export default function Page() {
  return <main><UsesSmall /><Local /></main>;
}
`,
      );

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      const clientDir = path.join(tmpDir, "dist", "client");
      const group = clientChunkFileByName(clientDir, (name) =>
        name.includes("client-reference-group"),
      );
      expect(group).toBeDefined();
      const groupSource = fs.readFileSync(group!, "utf-8");
      expect(groupSource).toContain("SMALL_MARKER");
      expect(groupSource).toContain("LOCAL_MARKER");
      expect(readAllJs(clientDir)).not.toContain("BIG_MARKER");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30000);

  it("groups a client reference whose browser module lacks a rendered export", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-group-missing-export-"));

    try {
      // Client references to packages load through the package specifier, so
      // the client build resolves the package's browser condition.
      const rootModules = path.resolve(import.meta.dirname, "../node_modules");
      fs.mkdirSync(path.join(tmpDir, "node_modules"));
      for (const entry of fs.readdirSync(rootModules)) {
        fs.symlinkSync(
          path.join(rootModules, entry),
          path.join(tmpDir, "node_modules", entry),
          "junction",
        );
      }
      const pkgDir = path.join(tmpDir, "node_modules", "cond-pkg");
      fs.mkdirSync(pkgDir);
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: "cond-pkg",
          type: "module",
          exports: { ".": { "react-server": "./server.js", default: "./browser.js" } },
        }),
      );
      fs.writeFileSync(
        path.join(pkgDir, "server.js"),
        `"use client";\nexport function Foo() { return null; }\nexport function Extra() { return null; }\n`,
      );
      fs.writeFileSync(
        path.join(pkgDir, "browser.js"),
        `"use client";\nexport function Foo() { return null; }\n`,
      );
      fs.mkdirSync(path.join(tmpDir, "app"));
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "b.tsx"),
        `"use client";\nexport function B() { return <p>b</p>; }\n`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "page.tsx"),
        `import { Extra, Foo } from "cond-pkg";
import { B } from "./b";
export default function Page() {
  return <main><Foo />{Math.random() > 2 ? <Extra /> : null}<B /></main>;
}
`,
      );

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      // The group reads the missing `Extra` as undefined, as the browser
      // module would.
      const chunksDir = path.join(tmpDir, "dist", "client", "_next", "static", "chunks");
      const group = fs
        .readdirSync(chunksDir)
        .map((file) => fs.readFileSync(path.join(chunksDir, file), "utf8"))
        .filter((code) => code.includes("get Foo()"));
      expect(group).toHaveLength(1);
      expect(group[0]).toContain("get B()");
      expect(group[0]).toMatch(/get Extra\(\)\{\}/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30000);

  it("names only emitted chunks in Flight rows, with stylesheets in import order", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-flight-chunks-css-"));

    try {
      const rootModules = path.resolve(import.meta.dirname, "../node_modules");
      fs.mkdirSync(path.join(tmpDir, "node_modules"));
      for (const entry of fs.readdirSync(rootModules)) {
        fs.symlinkSync(
          path.join(rootModules, entry),
          path.join(tmpDir, "node_modules", entry),
          "junction",
        );
      }
      const write = (file: string, code: string) => {
        fs.mkdirSync(path.dirname(path.join(tmpDir, file)), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, file), code);
      };
      write(
        "app/layout.tsx",
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      // Client components on two routes share a module with a stylesheet of
      // its own. They share another stylesheet with a third route's, which the
      // build puts in a chunk that holds only CSS and Vite then removes.
      write("app/pure.css", ".pure { padding: 0; }\n");
      write("app/shared.css", ".shared { --winner: shared; }\n");
      write(
        "app/shared.ts",
        `import "./shared.css";\nexport function label(name: string) { return name.toUpperCase(); }\n`,
      );
      for (const name of ["a", "b"]) {
        write(`app/${name}/own.css`, `.shared { --winner: ${name}; }\n`);
        write(
          `app/${name}/widget.tsx`,
          `"use client";\nimport "../pure.css";\nimport { label } from "../shared";\nimport "./own.css";\nexport function Widget() { return <p className="shared">{label("${name}")}</p>; }\n`,
        );
        write(
          `app/${name}/page.tsx`,
          `import { Widget } from "./widget";\nexport default function Page() { return <Widget />; }\n`,
        );
      }
      write(
        "app/c/widget.tsx",
        `"use client";\nimport "../pure.css";\nexport function Widget() { return <p>c</p>; }\n`,
      );
      write(
        "app/c/page.tsx",
        `import { Widget } from "./widget";\nexport default function Page() { return <Widget />; }\n`,
      );

      const hosts: [file: string, hostId: string][] = [];
      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        environments: {
          client: {
            build: {
              modulePreload: {
                resolveDependencies: (file, deps, { hostId }) => {
                  hosts.push([file, hostId]);
                  return deps;
                },
              },
            },
          },
        },
        logLevel: "silent",
      });
      await builder.buildApp();

      const clientDir = path.join(tmpDir, "dist", "client");
      const publicManifest = fs.readFileSync(
        path.join(clientDir, "vinext-client-entry-manifest.json"),
        "utf8",
      );
      // Source file paths stay with Vite's build manifest, out of the public
      // assets.
      expect(publicManifest).not.toContain("widget.tsx");
      const sources = JSON.parse(
        fs.readFileSync(
          path.join(clientDir, ".vite", "vinext-client-reference-sources.json"),
          "utf8",
        ),
      ) as Record<string, string>;
      expect(sources).toHaveProperty(["app/c/widget.tsx"]);
      // vinext's own client components load with the browser entry, so their
      // rows name no chunks. layout-segment-context stays out of the vinext
      // chunk (see ROUTE_OWNED_CLIENT_SHIMS), so it keeps a chunk of its own.
      expect(
        Object.keys(sources)
          .map((file) => path.basename(file))
          .sort(),
      ).toEqual(["layout-segment-context.tsx", "widget.tsx", "widget.tsx", "widget.tsx"]);
      const { appClientReferenceChunks } = JSON.parse(publicManifest) as {
        appClientReferenceChunks: {
          modules: { file: string; imports: string[]; css: string[] }[];
        };
      };
      // resolveDependencies sees the chunk that dynamically imports the
      // registering modules as the host, as for Vite's own dynamic imports.
      const viteManifest = JSON.parse(
        fs.readFileSync(path.join(clientDir, ".vite", "manifest.json"), "utf8"),
      ) as Record<string, { file: string }>;
      const host = Object.entries(viteManifest).find(([key]) =>
        key.endsWith("virtual:vinext-client-reference-chunks"),
      )?.[1].file;
      const moduleFiles = new Set(appClientReferenceChunks.modules.map((module) => module.file));
      const moduleHosts = hosts.filter(([file]) => moduleFiles.has(file));
      expect(moduleHosts.length).toBeGreaterThan(0);
      for (const [, hostId] of moduleHosts) expect(hostId).toBe(host);
      const cssOf = (file: string) => fs.readFileSync(path.join(clientDir, file), "utf8");
      const widgets = appClientReferenceChunks.modules.filter((module) =>
        module.css.some((file) => /--winner:\s*[ab]\b/.test(cssOf(file))),
      );
      expect(widgets).toHaveLength(2);
      for (const module of appClientReferenceChunks.modules) {
        for (const file of [module.file, ...module.imports, ...module.css]) {
          expect(fs.existsSync(path.join(clientDir, file)), file).toBe(true);
        }
      }
      for (const module of widgets) {
        // As in Vite's preload helper, the stylesheet of the shared module
        // loads first, so each route's own rule wins.
        const order = (rule: RegExp) => module.css.findIndex((file) => rule.test(cssOf(file)));
        expect(order(/--winner:\s*shared/)).toBeGreaterThanOrEqual(0);
        expect(order(/--winner:\s*shared/)).toBeLessThan(order(/--winner:\s*[ab]\b/));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30000);

  describe("client output across rebuilds", () => {
    // With generateBuildId pinned, nothing that reaches the browser may vary
    // between builds of identical source, even without a deploymentId.
    // Otherwise every deploy renames unchanged chunks, defeating CDN/browser
    // cache reuse and dropping long-lived tabs' chunks (vinext#3626).
    const keyCacheDir = () => path.join(fixtureDir, ".vinext", "cache");

    async function buildClient(onNextConfigLoad?: () => void) {
      fs.rmSync(outDir, { recursive: true, force: true });
      const builder = await createBuilder({
        root: fixtureDir,
        cacheDir: testCacheDir(fixtureDir),
        configFile: false,
        plugins: [
          vinext({
            appDir: fixtureDir,
            nextConfig: () => {
              onNextConfigLoad?.();
              return { generateBuildId: () => "pinned-build" };
            },
          }),
        ],
        logLevel: "silent",
      });
      await builder.buildApp();
      const clientDir = path.join(outDir, "client");
      // The fixture's client component imports a "use cache" module, whose
      // reference names land in a client chunk.
      const cacheReferenceNames = [
        ...new Set(readAllJs(clientDir).match(/\$\$vinext_cache_[0-9a-f]{64}/g) ?? []),
      ].sort();
      expect(cacheReferenceNames.length).toBeGreaterThan(0);
      return {
        cacheReferenceNames,
        // Compare contents too: some client files (build manifests,
        // .vite/manifest.json) carry no content hash in their name.
        files: listFiles(clientDir).map(
          (file) =>
            `${file}:${createHash("sha256")
              .update(fs.readFileSync(path.join(clientDir, file)))
              .digest("hex")}`,
        ),
        rscBuildId: fs.readFileSync(path.join(outDir, "server", "RSC_BUILD_ID"), "utf-8"),
        // @vitejs/plugin-rsc encrypts Server Action and "use cache" closure
        // arguments with the key this module exports.
        encryptionKeyModule: fs.readFileSync(
          path.join(outDir, "server", "__vite_rsc_encryption_key.js"),
          "utf-8",
        ),
      };
    }

    let encryptionKeyLoads = 0;
    // Evaluate the module afresh each time, since it reads process.env when
    // it is evaluated.
    async function loadEncryptionKey(): Promise<string> {
      const copy = path.join(outDir, "server", `encryption-key-${++encryptionKeyLoads}.mjs`);
      fs.copyFileSync(path.join(outDir, "server", "__vite_rsc_encryption_key.js"), copy);
      const mod = await import(pathToFileURL(copy).href);
      return mod.default;
    }

    function readCachedKey(): string {
      const info = JSON.parse(fs.readFileSync(path.join(keyCacheDir(), ".rscinfo"), "utf-8"));
      return info["encryption.key"];
    }

    beforeEach(() => {
      vi.stubEnv("__VINEXT_SHARED_RSC_BUILD_IDENTITY", "");
      vi.stubEnv("__VINEXT_SHARED_RSC_COMPATIBILITY_ID", "");
      vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "");
      fs.rmSync(keyCacheDir(), { recursive: true, force: true });
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    // Ported from Next.js:
    // test/production/app-dir/server-action-period-hash/server-action-period-hash.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/production/app-dir/server-action-period-hash/server-action-period-hash.test.ts
    it("emits identical client files when identical source is rebuilt", async () => {
      const first = await buildClient();
      // Without NEXT_SERVER_ACTIONS_ENCRYPTION_KEY, the generated key is
      // cached outside dist/, which every build wipes.
      expect(fs.existsSync(path.join(keyCacheDir(), ".rscinfo"))).toBe(true);
      const second = await buildClient();
      // The server-side build identity still changes per build.
      expect(second.rscBuildId).not.toBe(first.rscBuildId);
      expect(second.files).toEqual(first.files);
      // Closure arguments encrypted by the first build still decrypt.
      expect(second.encryptionKeyModule).toBe(first.encryptionKeyModule);
      expect(await loadEncryptionKey()).toBe(readCachedKey());
    }, 60000);

    // Ported from Next.js: getActionEncryptionKey in
    // packages/next/src/server/app-render/encryption-utils.ts reads
    // NEXT_SERVER_ACTIONS_ENCRYPTION_KEY at runtime before the build's key.
    it("encrypts closure arguments with NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", async () => {
      const buildKey = Buffer.alloc(32, 1).toString("base64");
      const runtimeKey = Buffer.alloc(32, 2).toString("base64");
      vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", buildKey);
      await buildClient();
      vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "");
      expect(await loadEncryptionKey()).toBe(buildKey);
      vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", runtimeKey);
      expect(await loadEncryptionKey()).toBe(runtimeKey);
    }, 60000);

    // Next evaluates next.config before generateEncryptionKeyBase64, so a
    // config that sets the variable chooses the key.
    it("uses a NEXT_SERVER_ACTIONS_ENCRYPTION_KEY that next.config sets", async () => {
      const configKey = Buffer.alloc(32, 3).toString("base64");
      const { cacheReferenceNames } = await buildClient(() => {
        process.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY = configKey;
      });
      vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "");
      expect(await loadEncryptionKey()).toBe(configKey);
      // Reference names derive from the same key as a build with it preset.
      fs.rmSync(keyCacheDir(), { recursive: true, force: true });
      vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", configKey);
      expect((await buildClient()).cacheReferenceNames).toEqual(cacheReferenceNames);
    }, 60000);

    it("renames cache references once the generated key cache is removed", async () => {
      const first = await buildClient();
      fs.rmSync(keyCacheDir(), { recursive: true, force: true });
      const second = await buildClient();
      expect(second.cacheReferenceNames).not.toEqual(first.cacheReferenceNames);
    }, 60000);

    // Ported from Next.js:
    // test/production/app-dir/server-action-period-hash/server-action-period-hash-custom-key.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/production/app-dir/server-action-period-hash/server-action-period-hash-custom-key.test.ts
    it("renames cache references when NEXT_SERVER_ACTIONS_ENCRYPTION_KEY changes", async () => {
      vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "my-secret-key1");
      const first = await buildClient();
      vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "my-secret-key2");
      const second = await buildClient();
      expect(second.cacheReferenceNames).not.toEqual(first.cacheReferenceNames);
    }, 60000);

    it("keeps cache references for the same NEXT_SERVER_ACTIONS_ENCRYPTION_KEY without a key cache", async () => {
      vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "my-secret-key");
      const first = await buildClient();
      fs.rmSync(keyCacheDir(), { recursive: true, force: true });
      const second = await buildClient();
      expect(second.files).toEqual(first.files);
    }, 60000);
  });

  it("adopts __VINEXT_SHARED_BUILD_ID so the runtime and BUILD_ID file agree", async () => {
    // The `vite build` CLI resolves the build ID once and shares it via
    // __VINEXT_SHARED_BUILD_ID so that every plugin instance in a build (App
    // Router buildApp + the separate hybrid Pages Router vite.build) uses the
    // same ID. Without it, each instance mints its own random UUID and the
    // runtime buildId, prerender manifest, and dist/server/BUILD_ID diverge.
    const sharedBuildId = "shared-test-build-id-1234";
    const previous = process.env.__VINEXT_SHARED_BUILD_ID;
    process.env.__VINEXT_SHARED_BUILD_ID = sharedBuildId;
    try {
      const builder = await createBuilder({
        root: fixtureDir,
        cacheDir: testCacheDir(fixtureDir),
        configFile: false,
        plugins: [vinext({ appDir: fixtureDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      // The emitted BUILD_ID file uses the shared ID.
      expect(fs.readFileSync(path.join(outDir, "server", "BUILD_ID"), "utf-8").trim()).toBe(
        sharedBuildId,
      );
      // The shared ID is baked into the module the App Router runtime bundle
      // reads process.env.__VINEXT_BUILD_ID from, so cache keys and data
      // routes line up with the BUILD_ID file.
      const buildValues = fs.readFileSync(
        path.join(outDir, "server", "__vinext_build_values.js"),
        "utf-8",
      );
      expect(buildValues).toContain(sharedBuildId);
    } finally {
      if (previous === undefined) delete process.env.__VINEXT_SHARED_BUILD_ID;
      else process.env.__VINEXT_SHARED_BUILD_ID = previous;
    }
  }, 30000);

  it("adopts the shared prerender discovery secret in the Worker and server manifest", async () => {
    // Hybrid builds instantiate vinext twice; the CLI-provided value must win
    // so the later Pages build cannot invalidate the App Worker's capability.
    const sharedSecret = "ab".repeat(32);
    const previous = process.env.__VINEXT_SHARED_PRERENDER_SECRET;
    process.env.__VINEXT_SHARED_PRERENDER_SECRET = sharedSecret;
    try {
      const builder = await createBuilder({
        root: fixtureDir,
        cacheDir: testCacheDir(fixtureDir),
        configFile: false,
        plugins: [vinext({ appDir: fixtureDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      expect(
        JSON.parse(fs.readFileSync(path.join(outDir, "server", "vinext-server.json"), "utf-8")),
      ).toEqual({ prerenderSecret: sharedSecret, compress: true, generateEtags: true });
      expect(
        fs.readFileSync(path.join(outDir, "server", "__vinext_build_values.js"), "utf-8"),
      ).toContain(sharedSecret);
    } finally {
      if (previous === undefined) delete process.env.__VINEXT_SHARED_PRERENDER_SECRET;
      else process.env.__VINEXT_SHARED_PRERENDER_SECRET = previous;
    }
  }, 30000);

  it("adopts the shared build ID even when generateBuildId is set", async () => {
    // The shared ID must win over a per-instance generateBuildId, because the
    // CLI already resolved it through the user's generateBuildId once. A
    // non-deterministic generateBuildId (e.g. returning null → a fresh random
    // UUID per instance, per resolveBuildId()) would otherwise re-diverge across
    // the buildApp() and hybrid Pages vite.build() instances — the exact bug
    // this coordination exists to prevent.
    const sharedBuildId = "shared-wins-over-generate-5678";
    const previous = process.env.__VINEXT_SHARED_BUILD_ID;
    process.env.__VINEXT_SHARED_BUILD_ID = sharedBuildId;
    try {
      const builder = await createBuilder({
        root: fixtureDir,
        cacheDir: testCacheDir(fixtureDir),
        configFile: false,
        // generateBuildId returning null falls back to a random UUID per
        // instance; the shared ID must still be adopted.
        plugins: [vinext({ appDir: fixtureDir, nextConfig: { generateBuildId: () => null } })],
        logLevel: "silent",
      });
      await builder.buildApp();

      expect(fs.readFileSync(path.join(outDir, "server", "BUILD_ID"), "utf-8").trim()).toBe(
        sharedBuildId,
      );
      const buildValues = fs.readFileSync(
        path.join(outDir, "server", "__vinext_build_values.js"),
        "utf-8",
      );
      expect(buildValues).toContain(sharedBuildId);
    } finally {
      if (previous === undefined) delete process.env.__VINEXT_SHARED_BUILD_ID;
      else process.env.__VINEXT_SHARED_BUILD_ID = previous;
    }
  }, 30000);

  it("keeps the build ID out of static export client JS", async () => {
    // Static export compares each payload's deployment version against the
    // initial page's, like Next.js' navigation build ID from the initial RSC
    // payload. Inlining it would rename client chunks on every export build.
    const buildId = "static-export-build-marker";
    const builder = await createBuilder({
      root: fixtureDir,
      cacheDir: testCacheDir(fixtureDir),
      configFile: false,
      plugins: [
        vinext({
          appDir: fixtureDir,
          nextConfig: { output: "export", generateBuildId: () => buildId },
        }),
      ],
      logLevel: "silent",
    });
    await builder.buildApp();

    expect(readAllJs(path.join(outDir, "server"))).toContain(buildId);
    expect(readAllJs(path.join(outDir, "client"))).not.toContain(buildId);
  }, 30000);

  it("adopts __VINEXT_SHARED_RSC_COMPATIBILITY_ID across the App Router build", async () => {
    // Companion to the build-ID coordination: createRscCompatibilityId() mints a
    // random UUID per plugin instance when no deploymentId is pinned, so a hybrid
    // app+pages build would otherwise bake two different RSC-compat tokens. The
    // CLI resolves it once and shares it via __VINEXT_SHARED_RSC_COMPATIBILITY_ID;
    // the plugin always adopts it when set. The server bundles carry it; the
    // browser reads it from the server-rendered page instead of its bundle.
    const sharedCompatId = "shared-rsc-compat-id-9012";
    const previous = process.env.__VINEXT_SHARED_RSC_COMPATIBILITY_ID;
    process.env.__VINEXT_SHARED_RSC_COMPATIBILITY_ID = sharedCompatId;
    try {
      const builder = await createBuilder({
        root: fixtureDir,
        cacheDir: testCacheDir(fixtureDir),
        configFile: false,
        plugins: [vinext({ appDir: fixtureDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      // Depending on chunking the token can land in the RSC entry or a shared
      // server chunk, so scan the whole server output tree.
      expect(readAllJs(path.join(outDir, "server"))).toContain(sharedCompatId);
      expect(readAllJs(path.join(outDir, "client"))).not.toContain(sharedCompatId);
    } finally {
      if (previous === undefined) delete process.env.__VINEXT_SHARED_RSC_COMPATIBILITY_ID;
      else process.env.__VINEXT_SHARED_RSC_COMPATIBILITY_ID = previous;
    }
  }, 30000);

  it("keeps the build ID out of a client chunk that reads NextURL.buildId", async () => {
    // As in Next.js, NextURL.buildId is undefined in the browser. Inlining the
    // build ID, a random UUID unless generateBuildId is pinned, would rename
    // this chunk and its importers on every build.
    const buildId = "vinext-build-id-marker-3f9c";
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-client-next-url-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "package.json"), `{"type":"module"}`);
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      fs.mkdirSync(path.join(tmpDir, "app"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "page.tsx"),
        `import { LogBuildId } from "./log-build-id";

export default function Page() {
  return <LogBuildId />;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "log-build-id.tsx"),
        // NextURL reached through the public API: next/server doesn't export
        // the class itself at runtime.
        `"use client";
import { NextRequest } from "next/server";

export function LogBuildId() {
  return (
    <button
      onClick={() => console.log("client-next-url", new NextRequest(location.href).nextUrl.buildId)}
    >
      log
    </button>
  );
}
`,
      );

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir, nextConfig: { generateBuildId: () => buildId } })],
        logLevel: "silent",
      });
      await builder.buildApp();

      const clientJs = readAllJs(path.join(tmpDir, "dist", "client"));
      expect(clientJs).toContain("client-next-url");
      expect(clientJs).not.toContain(buildId);
      expect(readAllJs(path.join(tmpDir, "dist", "server"))).toContain(buildId);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 120000);

  it("builds proxy.ts that reads __filename before redirecting", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/proxy-nfc-traced/proxy-nfc-traced.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/proxy-nfc-traced/proxy-nfc-traced.test.ts
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-proxy-cjs-globals-"));

    try {
      fs.writeFileSync(path.join(tmpDir, "package.json"), `{"type":"module"}`);
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      fs.mkdirSync(path.join(tmpDir, "app"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "page.tsx"),
        `export default function Page() {
  return <p>hello world</p>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "proxy.ts"),
        `import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

export default function proxy(request: NextRequest) {
  if (request.nextUrl.pathname === "/home") {
    return NextResponse.redirect(new URL("/", request.url));
  }
  console.log(__filename);
  return NextResponse.next();
}
`,
      );

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      const built: { default?: unknown } = await import(
        pathToFileURL(path.join(tmpDir, "dist", "server", "index.js")).href
      );
      expect(isBuiltAppHandler(built.default)).toBe(true);
      if (!isBuiltAppHandler(built.default)) return;

      const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        const redirectResponse = await built.default(new Request("http://localhost/home"));
        expect(redirectResponse).toBeInstanceOf(Response);
        if (!(redirectResponse instanceof Response)) return;
        expect(redirectResponse.status).toBe(307);
        expect(redirectResponse.headers.get("location")).toBe("/");

        const rootResponse = await built.default(new Request("http://localhost/"));
        expect(rootResponse).toBeInstanceOf(Response);
        if (!(rootResponse instanceof Response)) return;
        expect(await rootResponse.text()).toContain("hello world");
        expect(logSpy).toHaveBeenCalledWith(path.join(tmpDir, "dist", "server", "index.js"));
      } finally {
        logSpy.mockRestore();
      }
    } finally {
      await settleEmbedderBackgroundWork();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 120000);

  it("serves TypeScript language service from a production route handler", async () => {
    // Ported from Next.js: test/e2e/twoslash/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/twoslash/index.test.ts
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-twoslash-typescript-"));

    try {
      fs.writeFileSync(path.join(tmpDir, "package.json"), `{"type":"module"}`);
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      fs.mkdirSync(path.join(tmpDir, "app"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "app", "route.ts"),
        `import { API } from "typescript/unstable/sync";
import { createVirtualFileSystem } from "typescript/unstable/fs";

const code = "type X = Promise<number>;\\n'hello'.toUpperCase()";

export function GET(request) {
  const root = "/vinext-typescript-api";
  const fileName = root + "/input.ts";
  const configFileName = root + "/tsconfig.json";
  const compilerOptions = request.nextUrl.searchParams.has("esnext")
    ? { target: "ESNext", lib: ["ESNext", "DOM"] }
    : {};
  const fs = createVirtualFileSystem({
    [fileName]: code,
    [configFileName]: JSON.stringify({ compilerOptions, files: ["input.ts"] }),
  });
  const api = new API({ cwd: root, fs });

  try {
    const snapshot = api.updateSnapshot({ openProjects: [configFileName] });
    const project = snapshot.getProjects()[0];
    const promise = project.checker.getSymbolAtPosition(fileName, 9);
    const upper = project.checker.getSymbolAtPosition(fileName, 34);
    return Response.json({
      promise:
        promise && project.checker.typeToString(project.checker.getDeclaredTypeOfSymbol(promise)),
      upper: upper && project.checker.typeToString(project.checker.getTypeOfSymbol(upper)),
    });
  } finally {
    api.close();
  }
}
`,
      );

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      const externals = JSON.parse(
        fs.readFileSync(path.join(tmpDir, "dist", "server", "vinext-externals.json"), "utf-8"),
      ) as string[];
      expect(externals).toEqual(
        expect.arrayContaining(["typescript/unstable/sync", "typescript/unstable/fs"]),
      );

      const built: { default?: unknown } = await import(
        `${pathToFileURL(path.join(tmpDir, "dist", "server", "index.js")).href}?t=${Date.now()}`
      );
      expect(isBuiltAppHandler(built.default)).toBe(true);
      if (!isBuiltAppHandler(built.default)) return;

      for (const mode of ["default", "esnext"]) {
        const response = await built.default(new Request(`http://localhost/?${mode}`));
        expect(response).toBeInstanceOf(Response);
        if (!(response instanceof Response)) return;
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          promise: "Promise<T>",
          upper: "() => string",
        });
      }
    } finally {
      await settleEmbedderBackgroundWork();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 120000);

  it("fails the production build when proxy.ts has an invalid export", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-app-proxy-invalid-build-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "package.json"), `{"type":"module"}`);
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      fs.mkdirSync(path.join(tmpDir, "app"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "page.tsx"),
        `export default function Page() { return <p>hello world</p>; }\n`,
      );
      fs.writeFileSync(path.join(tmpDir, "proxy.ts"), `export function middleware() {}\n`);

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      // `next build` (Turbopack) reports the missing export as a build issue,
      // printed to stderr unindented. vinext prints it the same way and fails
      // the build with a one-line error pointing at it, because Vite's CLI
      // indents every line of an error a plugin throws
      // (build/build-error-report.ts).
      const printed: string[] = [];
      const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        printed.push(args.map(String).join(" "));
      });
      try {
        await expect(builder.buildApp()).rejects.toThrow(
          "Build failed with Error, reported above.",
        );
      } finally {
        errorSpy.mockRestore();
      }
      expect(printed.join("\n")).toContain(
        "> Build error occurred\nError: ./proxy.ts\nError: Proxy is missing expected function export name\nThis function is what Next.js runs for every request handled by this proxy (previously called middleware).",
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 120000);

  // Ported from Next.js:
  // test/production/app-dir/use-cache-generate-static-params-server-action/use-cache-generate-static-params-server-action.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/production/app-dir/use-cache-generate-static-params-server-action/use-cache-generate-static-params-server-action.test.ts
  // A Server Action returned from "use cache" must stay callable on the
  // server, in generateStaticParams() during the prerender and in a render.
  it('can call a server action returned from "use cache" during generateStaticParams', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-use-cache-gsp-action-"));

    try {
      fs.writeFileSync(path.join(tmpDir, "package.json"), `{"type":"module"}`);
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      const pageDir = path.join(tmpDir, "app", "(group)", "static-params", "[slug]");
      fs.mkdirSync(pageDir, { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(pageDir, "actions.ts"),
        `"use server";

export async function getSlug() {
  return "known";
}
`,
      );
      fs.writeFileSync(
        path.join(pageDir, "page.tsx"),
        `import { getSlug } from "./actions";

async function getCachedAction() {
  "use cache";
  return getSlug;
}

export async function generateStaticParams() {
  const action = await getCachedAction();
  return [{ slug: await action() }];
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <p>{slug}</p>;
}
`,
      );

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      const result = await runPrerender({ root: tmpDir, concurrency: 1 });
      expect(result?.routes).toContainEqual(
        expect.objectContaining({ path: "/static-params/known", status: "rendered" }),
      );

      const built: { default?: unknown } = await import(
        `${pathToFileURL(path.join(tmpDir, "dist", "server", "index.js")).href}?t=${Date.now()}`
      );
      expect(isBuiltAppHandler(built.default)).toBe(true);
      if (!isBuiltAppHandler(built.default)) return;
      const response = await built.default(new Request("http://localhost/static-params/known"));
      expect(response).toBeInstanceOf(Response);
      if (!(response instanceof Response)) return;
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("<p>known</p>");
    } finally {
      await settleEmbedderBackgroundWork();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 120000);

  // Next.js returns the value decoded from one branch of the callable-cache
  // Flight stream and saves the other branch, so a serializer error rejects
  // the call instead of persisting an error row.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/use-cache/use-cache-wrapper.ts
  it('fails prerendering when a callable "use cache" result cannot be serialized', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-use-cache-serialization-"));

    try {
      fs.writeFileSync(path.join(tmpDir, "package.json"), `{"type":"module"}`);
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      fs.mkdirSync(path.join(tmpDir, "app"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "page.tsx"),
        `export default function Page() { return <p>hello world</p>; }\n`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "opengraph-image.tsx"),
        `import { ImageResponse } from "next/og";

export const size = { width: 1200, height: 630 };

export default async function OpenGraphImage() {
  "use cache";

  return new ImageResponse(
    <div style={{ display: "flex", width: "100%", height: "100%" }}>
      vinext use-cache serialization regression
    </div>,
    size,
  );
}
`,
      );

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      const built: { default?: unknown } = await import(
        `${pathToFileURL(path.join(tmpDir, "dist", "server", "index.js")).href}?t=${Date.now()}`
      );
      expect(isBuiltAppHandler(built.default)).toBe(true);
      if (!isBuiltAppHandler(built.default)) return;

      await expect(built.default(new Request("http://localhost/opengraph-image"))).rejects.toThrow(
        /Only plain objects/,
      );

      await expect(runPrerender({ root: tmpDir, concurrency: 1 })).rejects.toThrow(
        /Metadata route returned 500/,
      );
    } finally {
      await settleEmbedderBackgroundWork();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 120000);

  it("serves production build via preview server", async () => {
    const { preview } = await import("vite");

    const previewServer = await preview({
      root: fixtureDir,
      cacheDir: testCacheDir(fixtureDir),
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      preview: { port: 0 },
      logLevel: "silent",
    });

    const addr = previewServer.httpServer.address();
    const previewUrl = addr && typeof addr === "object" ? `http://localhost:${addr.port}` : null;
    expect(previewUrl).not.toBeNull();

    try {
      // Home page renders SSR HTML
      const homeRes = await fetch(`${previewUrl}/`);
      expect(homeRes.status).toBe(200);
      const homeHtml = await homeRes.text();
      expect(homeHtml).toContain("Welcome to App Router");
      expect(homeHtml).toContain("<script");
      expect(homeHtml).toMatch(
        /<script[^>]+type="module"[^>]+src="\/_next\/static\/chunks\/[^"]+\.js"/,
      );

      // Dynamic route works
      const blogRes = await fetch(`${previewUrl}/blog/test-post`);
      expect(blogRes.status).toBe(200);
      const blogHtml = await blogRes.text();
      expect(blogHtml).toContain("Blog Post");
      expect(blogHtml).toContain("test-post");

      // Nested layout works
      const dashRes = await fetch(`${previewUrl}/dashboard`);
      expect(dashRes.status).toBe(200);
      const dashHtml = await dashRes.text();
      expect(dashHtml).toContain("Dashboard");
      expect(dashHtml).toContain("dashboard-layout");

      // 404 for nonexistent routes
      const notFoundRes = await fetch(`${previewUrl}/no-such-page`);
      expect(notFoundRes.status).toBe(404);

      // RSC requests work
      const rscRes = await fetchRsc(previewUrl!, "/about");
      expect(rscRes.status).toBe(200);
      expect(rscRes.headers.get("content-type")).toContain("text/x-component");
    } finally {
      previewServer.httpServer.close();
    }
  }, 30000);

  it("keeps server entries when top-level output names are client-only", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-top-level-client-names-"));

    try {
      fs.writeFileSync(path.join(tmpDir, "package.json"), `{"type":"module"}`);
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      fs.mkdirSync(path.join(tmpDir, "app"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "page.tsx"),
        `export default function Page() {
  return <p>Top-level names</p>;
}
`,
      );

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
        build: {
          rolldownOptions: {
            output: {
              entryFileNames: "_next/static/chunks/[hash].js",
              chunkFileNames: "_next/static/chunks/[hash].js",
            },
          },
        },
      });
      await builder.buildApp();

      const clientEntryManifest = JSON.parse(
        fs.readFileSync(
          path.join(tmpDir, "dist", "client", "vinext-client-entry-manifest.json"),
          "utf-8",
        ),
      );
      expect(clientEntryManifest.appBrowserEntry).toMatch(/^_next\/static\/chunks\/[\w-]{8}\.js$/);
      expect(fs.existsSync(path.join(tmpDir, "dist", "server", "ssr", "index.js"))).toBe(true);

      const rscEntryPath = path.join(tmpDir, "dist", "server", "index.js");
      const rscModule = await import(pathToFileURL(rscEntryPath).href);
      const response = await rscModule.default(new Request("http://localhost/"));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Top-level names");
    } finally {
      await settleEmbedderBackgroundWork();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 120000);

  it("emits and serves Pages client entry in hybrid builds with basePath + assetPrefix", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-hybrid-basepath-assetprefix-"));

    try {
      fs.writeFileSync(path.join(tmpDir, "package.json"), `{"type":"module"}`);
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      fs.mkdirSync(path.join(tmpDir, "app"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "app", "page.tsx"),
        `export default function Page() {
  return <p>App Router</p>;
}
`,
      );
      fs.mkdirSync(path.join(tmpDir, "pages"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "pages", "legacy.tsx"),
        `export default function Legacy() {
  return <p>Pages Router</p>;
}
`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "next.config.mjs"),
        `export default { basePath: "/app", assetPrefix: "/cdn" };`,
      );

      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      const clientDir = path.join(tmpDir, "dist", "client");
      const clientEntryManifestPath = path.join(clientDir, "vinext-client-entry-manifest.json");
      expect(fs.existsSync(clientEntryManifestPath)).toBe(true);

      const clientEntryManifest = JSON.parse(fs.readFileSync(clientEntryManifestPath, "utf-8"));
      expect(clientEntryManifest.pagesClientEntry).toBeTruthy();
      expect(clientEntryManifest.appBrowserEntry).toBeTruthy();

      // The Pages client entry should be written under the assetPrefix path
      // (cdn/_next/static/...) because assetPrefix is a path prefix.
      const pagesEntryPath = clientEntryManifest.pagesClientEntry;
      expect(pagesEntryPath.startsWith("cdn/_next/static/")).toBe(true);
      expect(pagesEntryPath).toMatch(/^cdn\/_next\/static\/chunks\/[\w-]{8}\.js$/);

      // The App browser entry should also be under the assetPrefix path
      const appEntryPath = clientEntryManifest.appBrowserEntry;
      expect(appEntryPath.startsWith("cdn/_next/static/")).toBe(true);
      expect(appEntryPath).toMatch(/^cdn\/_next\/static\/chunks\/[\w-]{8}\.js$/);
      expect(appEntryPath).not.toBe(pagesEntryPath);

      // Import the RSC handler and verify the baked constants
      const rscEntryPath = path.join(tmpDir, "dist", "server", "index.js");
      const rscMtime = fs.statSync(rscEntryPath).mtimeMs;
      const rscModule = await import(`${pathToFileURL(rscEntryPath).href}?t=${rscMtime}`);
      expect(rscModule.__basePath).toBe("/app");
      expect(rscModule.__assetPrefix).toBe("/cdn");
      expect(rscModule.__hasPagesDir).toBe(true);

      // Verify the RSC handler can serve the App route under basePath
      const appResponse = await rscModule.default(new Request("http://localhost/app"));
      expect(appResponse.status).toBe(200);
      const appHtml = await appResponse.text();
      expect(appHtml).toContain("App Router");

      // The App HTML should include the App browser entry script
      // addressed through the assetPrefix (CDN) path, not basePath.
      const appScriptMatch = appHtml.match(/<script[^>]+type="module"[^>]+src="\/cdn\/[^"]+\.js"/);
      expect(appScriptMatch).toBeTruthy();
    } finally {
      await settleEmbedderBackgroundWork();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 120000);
});

// File metadata is deliberately stricter than Next.js's encodeFormData key.
// Next.js covers binary contents in test/e2e/app-dir/use-cache/use-cache.test.ts.
describe("use cache production argument isolation", () => {
  let root: string;
  let handler: BuiltAppHandler;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-cache-arguments-"));
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
    fs.writeFileSync(
      path.join(root, "next.config.mjs"),
      "export default { cacheComponents: true };",
    );
    fs.symlinkSync(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(root, "node_modules"),
      "junction",
    );
    fs.mkdirSync(path.join(root, "app", "api", "check"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "app", "layout.tsx"),
      "export default function Root({ children }) { return <html><body>{children}</body></html>; }",
    );
    fs.writeFileSync(
      path.join(root, "app", "page.tsx"),
      "export default function Page() { return <p>Cache arguments</p>; }",
    );
    fs.copyFileSync(
      path.join(APP_FIXTURE_DIR, "app", "api", "use-cache-arguments", "route.ts"),
      path.join(root, "app", "api", "check", "route.ts"),
    );
    fs.cpSync(
      path.join(APP_FIXTURE_DIR, "app", "use-cache-slot-markers"),
      path.join(root, "app", "use-cache-slot-markers"),
      { recursive: true },
    );
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const built = await import(pathToFileURL(path.join(root, "dist", "server", "index.js")).href);
    expect(isBuiltAppHandler(built.default)).toBe(true);
    handler = built.default;
  }, 120000);

  afterAll(async () => {
    await settleEmbedderBackgroundWork();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  async function request(
    query: Record<string, string>,
  ): Promise<{ execution: number; value: unknown }> {
    const response = await handler(
      new Request(`http://localhost/api/check?${new URLSearchParams(query)}`),
    );
    expect(response).toBeInstanceOf(Response);
    if (!(response instanceof Response)) throw new Error("Expected a response");
    expect(response.status).toBe(200);
    return response.json();
  }

  it("preserves a parallel slot named like the page cache marker in a cached layout", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await handler(new Request("http://localhost/use-cache-slot-markers"));
      expect(response).toBeInstanceOf(Response);
      if (!(response instanceof Response)) throw new Error("Expected a response");
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("<p>page marker slot content</p>");
      expect(html).toContain("<p>cached layout with marker-named slots</p>");
    }
  });

  for (const reverse of [false, true]) {
    it.each([
      ["bytes", "file", { text: "X" }],
      ["nested", "nested", { text: "X" }],
      ["promise", "promise", { text: "X" }],
      ["augmented-promise", "augmented-promise", { text: "X" }],
      ["map-file", "map-file", { text: "X" }],
      ["set-file", "set-file", { text: "X" }],
      ["form-file", "form-file", { text: "X" }],
      ["shared-file", "shared-file", { text: "X" }],
      ["captured-file", "captured-file", { text: "X" }],
    ] as const)(
      `isolates %s across requests (attacker first: ${reverse})`,
      async (label, kind, change) => {
        const base = { kind, partition: `${label}-${reverse}` };
        const firstInput = reverse ? { ...base, ...change } : base;
        const secondInput = reverse ? base : { ...base, ...change };
        const first = await request(firstInput);
        const second = await request(secondInput);
        expect(second.value).not.toEqual(first.value);
        expect(second.execution).not.toBe(first.execution);
        expect(await request(firstInput)).toEqual(first);
        expect(await request(secondInput)).toEqual(second);
      },
    );
  }

  // Like Next.js (use-cache-wrapper.ts, `encodeFormData`), a File's name and
  // MIME type are keyed with its bytes, since the cached function observes them.
  it.each([
    ["filename", { name: "public.txt" }],
    ["mime", { type: "application/pdf" }],
  ] as const)("serves a File differing only in %s its own entry", async (label, change) => {
    const base = { kind: "file", partition: `metadata-${label}` };
    const first = await request(base);
    const second = await request({ ...base, ...change });
    expect(second.value).not.toEqual(first.value);
    expect(second.execution).not.toBe(first.execution);
    expect(await request(base)).toEqual(first);
    expect(await request({ ...base, ...change })).toEqual(second);
  });

  // lastModified defaults to the construction time and does not survive a
  // multipart submission, so Next.js leaves it out of the key.
  it("reuses the entry for a File differing only in timestamp", async () => {
    const base = { kind: "file", partition: "metadata-timestamp" };
    const first = await request(base);
    expect(await request({ ...base, time: "333" })).toEqual(first);
  });

  it("separates equal-size file contents with identical metadata", async () => {
    const base = { kind: "file", partition: "same-size" };
    const first = await request({ ...base, text: "A" });
    const second = await request({ ...base, text: "B" });
    expect(second.value).not.toEqual(first.value);
    expect(second.execution).not.toBe(first.execution);
    expect(await request({ ...base, text: "A" })).toEqual(first);
  });

  it("uses Flight completion order while reusing identical promise schedules", async () => {
    const base = { kind: "promise-order", partition: "promise-order" };
    const first = await request({ ...base, order: "forward" });
    const reverse = await request({ ...base, order: "reverse" });
    expect(reverse.value).toEqual(first.value);
    expect(reverse.execution).not.toBe(first.execution);
    expect(await request({ ...base, order: "forward" })).toEqual(first);
  });

  it("isolates indexed array values when an iterator hides them", async () => {
    const base = { kind: "array-iterator", partition: "array-iterator" };
    const first = await request({ ...base, text: "private" });
    const second = await request({ ...base, text: "public" });
    expect(first.value).toEqual(["private"]);
    expect(second.value).toEqual(["public"]);
    expect(await request({ ...base, text: "private" })).toEqual(first);
  });

  it.each(["byte-view", "data-view"])(
    "normalizes %s and reuses its canonical entry",
    async (kind) => {
      const base = { kind, partition: `normalized-${kind}` };
      const first = await request(base);
      expect(first.value).toEqual({
        type: kind === "byte-view" ? "Uint8Array" : "DataView",
        offset: 0,
        bytes: [1],
      });
      expect(await request({ ...base, standalone: "1" })).toEqual(first);
    },
  );

  it.each(["blob", "bytes", "map", "set", "nested-map", "form-order", "date"])(
    "preserves %s contents and repeat hits",
    async (kind) => {
      const base = { kind, partition: kind };
      const firstText = kind === "date" ? "2000-01-01" : "ab";
      const secondText = kind === "date" ? "2001-01-01" : "ba";
      const first = await request({ ...base, text: firstText });
      const second = await request({ ...base, text: secondText });
      expect(second.value).not.toEqual(first.value);
      expect(second.execution).not.toBe(first.execution);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await request({ ...base, text: firstText })).toEqual(first);
    },
  );

  it.each([
    "file",
    "nested",
    "promise",
    "map-file",
    "set-file",
    "form-file",
    "blob",
    "bytes",
    "form-order",
    "promise-order",
    "shared-file",
    "shared-blob",
    "captured-file",
    "captured-rich",
    "byte-view",
    "data-view",
    "nested-view",
    "array-iterator",
    "augmented-promise",
    "shared-date",
    "invalid-date",
  ])("replays %s with the original metadata and cache key", async (kind) => {
    const response = await handler(
      new Request(
        `http://localhost/api/check?${new URLSearchParams({ kind, replay: "1", partition: `replay-${kind}`, text: "ab" })}`,
      ),
    );
    expect(response).toBeInstanceOf(Response);
    if (!(response instanceof Response)) throw new Error("Expected a response");
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.hasReplay).toBe(true);
    expect(result.sameKey).toBe(true);
    expect(result.writes).toBe(2);
    expect(result.after.value).toEqual(result.first.value);
    expect(result.after.execution).toBe(result.first.execution + 1);
  });
});

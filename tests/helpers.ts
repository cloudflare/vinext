/**
 * Test helpers for vinext integration tests.
 *
 * Eliminates boilerplate for:
 * - Creating Pages Router / App Router dev servers
 * - Fetching pages and asserting on responses
 * - Static export setup
 */

import http, { type IncomingHttpHeaders } from "node:http";
import zlib from "node:zlib";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import { pathToFileURL } from "node:url";
import {
  createServer,
  build,
  type AliasOptions,
  type Plugin,
  type PluginOption,
  type ViteDevServer,
} from "vite";
import vinext from "../packages/vinext/src/index.js";
import {
  createRscRequestHeaders,
  createRscRequestUrl,
} from "../packages/vinext/src/server/app-rsc-cache-busting.js";
import path from "node:path";
import type { NextConfigInput } from "../packages/vinext/src/config/next-config.js";
import type { VinextCacheConfig } from "../packages/vinext/src/cache/cache-adapters-virtual.js";
import { afterAll, expect } from "vite-plus/test";
import { symlinkDir } from "./symlink-dir.js";

// ── Fixture paths ─────────────────────────────────────────────
export const PAGES_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/pages-basic");
export const APP_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-basic");
export const PAGES_I18N_DOMAINS_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/pages-i18n-domains",
);
export const PAGES_I18N_DOMAINS_BASEPATH_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/pages-i18n-domains-basepath",
);

// ── Shared RSC virtual module entries (used by @vitejs/plugin-rsc) ──
export const RSC_ENTRIES = {
  rsc: "virtual:vinext-rsc-entry",
  ssr: "virtual:vinext-app-ssr-entry",
  client: "virtual:vinext-app-browser-entry",
} as const;

type DefineResult = { define?: Record<string, string> } | null | void;
type ServerDefinePlugin = {
  name: string;
  configEnvironment?: (name: string, config: unknown, env: { command: string }) => DefineResult;
};

/**
 * vinext's server-define plugin, with each define that a build points at the
 * per-build values module (`__vinext_build_values.js`) resolved to the literal
 * that module holds, the way dev inlines it.
 */
export function serverDefinesWithBuildValues(plugins: readonly unknown[]): ServerDefinePlugin {
  const byName = (name: string) =>
    plugins.find((plugin) => (plugin as { name?: string } | null)?.name === name) as
      | Record<string, unknown>
      | undefined;
  const definePlugin = byName("vinext:compiler-define-server") as ServerDefinePlugin;
  const valuesPlugin = byName("vinext:build-values-module") as {
    renderChunk: (this: unknown, code: string, chunk: { fileName: string }) => unknown;
    generateBundle: (this: unknown) => void;
  };
  const readValues = (): Record<string, string> => {
    let source = "";
    // The leaf module is emitted for an environment whose chunks read it.
    const context = {
      environment: { name: "rsc", config: { consumer: "server" } },
      emitFile: (file: { source: string }) => {
        source = file.source;
      },
    };
    valuesPlugin.renderChunk.call(
      context,
      "export const id = import.meta.__vinextBuildValues.__VINEXT_BUILD_ID;",
      { fileName: "index.js" },
    );
    valuesPlugin.generateBundle.call(context);
    return JSON.parse(source.slice(source.indexOf("{"), source.lastIndexOf("}") + 1));
  };
  return {
    name: definePlugin.name,
    configEnvironment(name, config, env) {
      const result = definePlugin.configEnvironment!(name, config, env);
      if (!result?.define) return result;
      const values = readValues();
      const define = Object.fromEntries(
        Object.entries(result.define).map(([key, value]) => {
          const name = /^import\.meta\.__vinextBuildValues\.(\w+)$/.exec(value)?.[1];
          return [key, name === undefined ? value : JSON.stringify(values[name])];
        }),
      );
      return { ...result, define };
    },
  };
}

const testCacheDirs = new Map<string, string>();
let testCacheRoot: string | undefined;

if (process.env.VINEXT_PARALLEL_INTEGRATION === "true") {
  afterAll(() => {
    if (testCacheRoot) fsSync.rmSync(testCacheRoot, { recursive: true, force: true });
    testCacheDirs.clear();
    testCacheRoot = undefined;
  });
}

/**
 * A Vite cacheDir of this worker's own for a fixture root. Pass a `name` for a
 * server that runs while another server on the same root is live, so their
 * optimizers don't share one cache.
 */
export function testCacheDir(fixtureDir: string, name?: string): string | undefined {
  if (process.env.VINEXT_PARALLEL_INTEGRATION !== "true") return undefined;

  const fixture = name ? `${path.resolve(fixtureDir)}\0${name}` : path.resolve(fixtureDir);
  let cacheDir = testCacheDirs.get(fixture);
  if (!cacheDir) {
    if (!testCacheRoot) {
      testCacheRoot = path.resolve(
        import.meta.dirname,
        `../node_modules/.vite-vitest-${process.pid}`,
      );
      fsSync.mkdirSync(testCacheRoot);
    }
    cacheDir = path.join(testCacheRoot, String(testCacheDirs.size));
    testCacheDirs.set(fixture, cacheDir);
  }
  return cacheDir;
}

// ── Server lifecycle helper ───────────────────────────────────

export type TestServerResult = {
  server: ViteDevServer;
  baseUrl: string;
};

/**
 * Start a Vite dev server against a fixture directory.
 *
 * vinext() auto-registers @vitejs/plugin-rsc when an app/ directory is
 * detected, so callers do NOT need to inject rsc() manually.
 *
 * @param fixtureDir - Path to the fixture directory
 * @param opts.cache - The vinext() `cache` option, for declarative cache adapters
 * @param opts.listen - If false, creates server without listening (default: true)
 */
export async function startFixtureServer(
  fixtureDir: string,
  opts?: {
    appDir?: string | null;
    appRouter?: boolean;
    /** The vinext() `cache` option (declarative cache adapters). */
    cache?: VinextCacheConfig;
    listen?: boolean;
    /** The vinext() `nextConfig` option. */
    nextConfig?: NextConfigInput;
    /** Plugins listed ahead of vinext() in the plugins array. */
    prependPlugins?: PluginOption[];
    /** Plugins listed after vinext() in the plugins array. */
    appendPlugins?: PluginOption[];
    publicDir?: string | false;
    resolve?: { alias?: AliasOptions; preserveSymlinks?: boolean };
    server?: {
      host?: string;
      allowedHosts?: true | string[];
      cors?: boolean;
      port?: number;
    };
  },
): Promise<TestServerResult> {
  // vinext() auto-registers @vitejs/plugin-rsc when app/ is detected.
  // Pass appDir explicitly since tests run with configFile: false and
  // cwd may not be the fixture directory.
  // Note: opts.appRouter is accepted but unused — vinext auto-detects.
  let plugin: ReturnType<typeof vinext>;
  if (opts?.appDir === null) {
    const previousCwd = process.cwd();
    try {
      process.chdir(fixtureDir);
      plugin = vinext({ cache: opts?.cache, nextConfig: opts?.nextConfig });
    } finally {
      process.chdir(previousCwd);
    }
  } else {
    plugin = vinext({
      appDir: opts?.appDir ?? fixtureDir,
      cache: opts?.cache,
      nextConfig: opts?.nextConfig,
    });
  }
  const plugins = [...(opts?.prependPlugins ?? []), plugin, ...(opts?.appendPlugins ?? [])];

  const server = await createServer({
    root: fixtureDir,
    cacheDir: testCacheDir(fixtureDir),
    configFile: false,
    plugins,
    publicDir: opts?.publicDir,
    resolve: opts?.resolve,
    // Vite may discover additional deps after the first request (especially
    // with @vitejs/plugin-rsc environments) and trigger a re-optimization.
    // In non-browser test clients, we can't "reload" and would otherwise
    // see Vite's "outdated pre-bundle" error responses.
    optimizeDeps: {
      holdUntilCrawlEnd: true,
    },
    server: {
      // Avoid localhost resolving to ::1 when the test server is bound to IPv4.
      host: "127.0.0.1",
      port: 0,
      cors: false,
      ...opts?.server,
    },
    logLevel: "silent",
  });

  let baseUrl = "";
  if (opts?.listen !== false) {
    await server.listen();
    const addr = server.httpServer?.address();
    if (addr && typeof addr === "object") {
      const host = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
      baseUrl = `http://${host}:${addr.port}`;
    }
  }

  return { server, baseUrl };
}

// ── Config helpers ────────────────────────────────────────────

/**
 * Normalize a config-hook `resolve.alias` value to a find→replacement record.
 * vinext emits alias entry arrays (so tsconfig-derived entries can carry a
 * customResolver); tests assert on the object view.
 */
export function aliasEntriesToRecord(alias: unknown): Record<string, string> {
  if (Array.isArray(alias)) {
    return Object.fromEntries(
      alias.map((entry: { find: string | RegExp; replacement: string }) => [
        String(entry.find),
        entry.replacement,
      ]),
    );
  }
  return (alias ?? {}) as Record<string, string>;
}

// ── Fetch helpers ─────────────────────────────────────────────

/**
 * Fetch a page and return both the Response and the HTML text.
 */
export async function fetchHtml(
  baseUrl: string,
  urlPath: string,
  init?: RequestInit,
): Promise<{ res: Response; html: string }> {
  const res = await fetch(`${baseUrl}${urlPath}`, init);
  const html = await res.text();
  return { res, html };
}

/**
 * The path and query the client fetches for an App Router RSC payload: the
 * `_rsc` cache-busting param matching `headers` (`RSC: 1` alone by default).
 */
export function rscRequestPath(
  urlPath: string,
  headers: Headers = createRscRequestHeaders(),
): Promise<string> {
  return createRscRequestUrl(urlPath, headers);
}

/**
 * Fetch an App Router RSC payload the way the client does: `RSC: 1` plus the
 * matching `_rsc` cache-busting param. Extra headers join the hash input.
 * Server Action POSTs go to the plain path, as the client sends them.
 */
export async function fetchRsc(
  baseUrl: string,
  urlPath: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = createRscRequestHeaders();
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  const requestPath =
    init.method?.toUpperCase() === "POST" ? urlPath : await rscRequestPath(urlPath, headers);
  return fetch(`${baseUrl}${requestPath}`, { ...init, headers });
}

/**
 * Fetch a JSON endpoint and return both the Response and parsed data.
 */
export async function fetchJson(
  baseUrl: string,
  urlPath: string,
  init?: RequestInit,
  // oxlint-disable-next-line typescript/no-explicit-any
): Promise<{ res: Response; data: any }> {
  const res = await fetch(`${baseUrl}${urlPath}`, init);
  const data = await res.json();
  return { res, data };
}

export type NodeHttpResponse = {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
};

export async function createIsolatedFixture(
  fixtureDir: string,
  prefix: string,
  filter?: (src: string) => boolean,
  nodeModulesDir?: string,
): Promise<string> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  // Skip node_modules during copy — we'll replace it with a symlink to either
  // the fixture's own node_modules (when it has one) or the workspace root
  // node_modules so fixtures don't need their own install.
  await fs.cp(fixtureDir, tmpDir, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}node_modules`) && (filter == null || filter(src)),
  });

  const resolvedNodeModules =
    nodeModulesDir ?? path.resolve(import.meta.dirname, "../node_modules");
  symlinkDir(resolvedNodeModules, path.join(tmpDir, "node_modules"));

  return tmpDir;
}

/**
 * Removal options for an isolated fixture's temp directory. `force` ignores a
 * directory that is already gone; `maxRetries` retries a removal that fails
 * with ENOTEMPTY, EBUSY or EPERM, as when a file lands in the directory while
 * it is being removed.
 */
const ISOLATED_FIXTURE_RM_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 3,
  retryDelay: 100,
} as const;

/**
 * Remove a temp directory made by {@link createIsolatedFixture}, retrying a
 * removal that races a late write, so cleanup can't fail a test whose
 * assertions passed.
 *
 * A server's `close()` is expected to wait for its own writers (as dev route
 * type generation does), so cleanup isn't the place to catch one that
 * doesn't: give that writer a targeted test with a strict `rm`, like the
 * route type generation test in tests/typegen.test.ts.
 */
export async function removeIsolatedFixture(dir: string): Promise<void> {
  await fs.rm(dir, ISOLATED_FIXTURE_RM_OPTIONS);
}

/** Synchronous {@link removeIsolatedFixture}, for cleanups that run synchronously. */
export function removeIsolatedFixtureSync(dir: string): void {
  fsSync.rmSync(dir, ISOLATED_FIXTURE_RM_OPTIONS);
}

/**
 * The bare imports of vinext's Worker runtime that only exist when vinext runs
 * from source, as every test here does. The published `dist` inlines these
 * packages (`bundledDependencies` in packages/vinext/vite.config.ts), so an
 * installed vinext never imports them.
 */
export const SOURCE_VINEXT_WORKER_OPTIMIZE_DEPS_INCLUDE = Object.freeze([
  "vinext > pathslash",
  "vinext > ua-parser-js",
  "vinext > iconv-lite",
]);

/**
 * Pre-bundle {@link SOURCE_VINEXT_WORKER_OPTIMIZE_DEPS_INCLUDE} in every
 * server environment of a Cloudflare dev server. The Worker's dependency scan
 * never crawls vinext's own modules, so without this the optimizer discovers
 * them while the Worker loads its entry and re-optimizes once per package.
 * Each run swaps the deps directory under module loads already in flight,
 * which then fail with "The file does not exist at .../deps_ssr/...".
 */
export function sourceVinextWorkerDeps(): Plugin {
  return {
    name: "test:source-vinext-worker-deps",
    config() {
      // These temporary apps link to vinext outside their root. Vite 8.4 checks
      // file access separately when SSR loads client references from source.
      return {
        server: {
          fs: { allow: [".", path.resolve(import.meta.dirname, "../packages/vinext/src")] },
        },
      };
    },
    configEnvironment(name, config) {
      if ((config.consumer ?? name) === "client") return;
      return { optimizeDeps: { include: [...SOURCE_VINEXT_WORKER_OPTIMIZE_DEPS_INCLUDE] } };
    },
  };
}

export type WorkerdWorker = {
  baseUrl: string;
  /** The worker's inspector, when started with `{ inspector: true }`. */
  inspectorUrl?: URL;
  teardown(): Promise<void>;
};

type WorkerdStartupError = Error | { source: string; reason: string; cause?: unknown };

/**
 * Runs a built Worker in workerd through the wrangler copy under `root`'s
 * node_modules (wrangler's `unstable_DevEnv`, which `unstable_startWorker`
 * wraps), and resolves once workerd serves the Worker.
 */
export async function startWorkerdWorker(
  root: string,
  config: string,
  options: { inspector?: boolean } = {},
): Promise<WorkerdWorker> {
  const wranglerPath = path.join(root, "node_modules/wrangler/wrangler-dist/cli.js");
  const wrangler = (await import(pathToFileURL(wranglerPath).href)) as {
    unstable_DevEnv: new () => {
      once(event: "error" | "buildFailed", listener: (error: WorkerdStartupError) => void): void;
      once(event: "reloadComplete", listener: () => void): void;
      teardown(): Promise<void>;
      startWorker(options: {
        config: string;
        dev: {
          remote: false;
          persist: false;
          logLevel: "none";
          watch: false;
          server: { hostname: string; port: 0 };
          inspector: false | { port: 0 };
        };
      }): Promise<{ url: Promise<URL>; inspectorUrl: Promise<URL | undefined> }>;
    };
  };
  const devEnv = new wrangler.unstable_DevEnv();
  // wrangler reports startup failures as `error` events, and config parse and
  // bundling failures as `buildFailed` (like its own `waitForReloadComplete`
  // rejects on), and leaves `url`, `inspectorUrl` and `reloadComplete` pending.
  // Fail with the cause instead of waiting out the hook timeout.
  const startupError = new Promise<never>((_, reject) => {
    const fail = (error: WorkerdStartupError) => {
      reject(
        error instanceof Error
          ? error
          : new Error(`${error.source}: ${error.reason}`, { cause: error.cause }),
      );
    };
    devEnv.once("error", fail);
    devEnv.once("buildFailed", fail);
  });
  // `url` resolves once wrangler's proxy listens, before workerd has started
  // the Worker; the proxy holds requests until then. `reloadComplete` fires
  // when workerd serves the Worker, so wait for it here: otherwise a test's
  // first request pays for workerd's startup, which can outlast the default
  // 5s test timeout on a busy runner. Listen before starting so the event
  // can't be missed.
  const runtimeReady = new Promise<void>((resolve) => {
    devEnv.once("reloadComplete", () => resolve());
  });
  // `dispose()` waits for a startup that may never finish; tear down directly.
  const teardown = () => devEnv.teardown();
  try {
    const started = await Promise.race([
      devEnv.startWorker({
        config,
        dev: {
          remote: false,
          persist: false,
          logLevel: "none",
          watch: false,
          server: { hostname: "127.0.0.1", port: 0 },
          // Most tests never use the inspector. Without an explicit port, wrangler
          // probes for a free one near 9229, which parallel test processes can race
          // for, so an opted-in inspector takes an OS-assigned port instead.
          inspector: options.inspector ? { port: 0 } : false,
        },
      }),
      startupError,
    ]);
    const url = await Promise.race([started.url, startupError]);
    await Promise.race([runtimeReady, startupError]);
    if (options.inspector) {
      const inspectorUrl = await Promise.race([started.inspectorUrl, startupError]);
      if (!inspectorUrl) throw new Error("The worker started without an inspector");
      return { baseUrl: url.origin, inspectorUrl, teardown };
    }
    return { baseUrl: url.origin, teardown };
  } catch (error) {
    await teardown().catch(() => {});
    throw error;
  }
}

export async function requestNodeServerWithHost(
  port: number,
  requestPath: string,
  host: string,
  headers: Record<string, string> = {},
): Promise<NodeHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method: "GET",
        headers: {
          Host: host,
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * Raw request targets and what `next start` (Next.js 16.2.7) answers for
 * them: literal repeated slashes and backslashes get a 308 to the collapsed
 * path, percent-encoded leading delimiters stay a 404. Absolute-form targets
 * get vinext's deliberate 404 where Next.js would echo a cross-origin Location.
 */
const REPEATED_SLASH_CASES: ReadonlyArray<readonly [string, string | 404]> = [
  ["//", "/"],
  ["//?a=1", "/?a=1"],
  ["///", "/"],
  ["/\\", "/"],
  ["//evil.com", "/evil.com"],
  ["///evil.com", "/evil.com"],
  ["/\\evil.com", "/evil.com"],
  ["/\\/evil.com", "/evil.com"],
  ["/about//", "/about/"],
  ["/%2F", 404],
  ["/%5C", 404],
  ["/%2F/evil.com", 404],
  ["/%5C%5Cevil.com", 404],
  ["/.//%2Fevil.com", 404],
  // Absolute-form targets: Next.js 308s to the target's own URL (another
  // origin) without routing it. vinext never routes them either, but answers
  // 404 rather than echoing a cross-origin Location.
  ["http://evil.example/", 404],
  ["http://evil.example/about", 404],
  ["https://evil.example//evil.com?a=1", 404],
];

/**
 * Send raw request targets (backslashes and repeated slashes intact, which
 * `fetch()` would normalize) and assert the server matches Next.js. Finishes
 * with a plain `GET /` to prove the server survived.
 */
export async function expectRepeatedSlashRedirects(
  baseUrl: string,
  options: { dev?: boolean } = {},
): Promise<void> {
  const { hostname, port } = new URL(baseUrl);
  const get = (requestPath: string, headers: Record<string, string> = {}) =>
    new Promise<NodeHttpResponse>((resolve, reject) => {
      const req = http.request({ hostname, port, path: requestPath, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      });
      req.on("error", reject);
      req.end();
    });

  if (options.dev) {
    // Next.js runs its dev cross-site check before the redirect.
    const crossOrigin = await get("/about//", { Origin: "https://evil.example" });
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.headers.location).toBeUndefined();
  }

  for (const [requestPath, expected] of REPEATED_SLASH_CASES) {
    const res = await get(requestPath);
    if (expected === 404) {
      expect({ requestPath, status: res.status }).toEqual({ requestPath, status: 404 });
      continue;
    }
    expect({
      requestPath,
      status: res.status,
      location: res.headers.location,
      refresh: res.headers.refresh,
      body: res.body,
    }).toEqual({
      requestPath,
      status: 308,
      location: expected,
      refresh: `0;url=${expected}`,
      body: expected,
    });
  }

  const home = await get("/");
  expect(home.status).toBe(200);
}

/**
 * Build a Pages Router fixture's SSR server bundle into a fresh tmpdir.
 *
 * Returns the path to the built bundle (`entry.js`).
 */
export async function buildPagesFixture(
  fixtureDir: string,
  nextConfig?: NextConfigInput,
): Promise<string> {
  const serverOutDir = path.join(
    await fs.mkdtemp(path.join(os.tmpdir(), "vinext-pages-build-")),
    "server",
  );

  // Use disableAppRouter: true so the RSC/App Router pipeline is not activated.
  // This is required when the fixture has both app/ and pages/ directories
  // (hybrid); we only want the Pages Router SSR bundle here.
  await build({
    root: fixtureDir,
    cacheDir: testCacheDir(fixtureDir),
    configFile: false,
    plugins: [vinext({ disableAppRouter: true, nextConfig })],
    logLevel: "silent",
    build: {
      outDir: serverOutDir,
      emptyOutDir: true,
      ssr: "virtual:vinext-server-entry",
      rolldownOptions: {
        output: { entryFileNames: "entry.js" },
      },
    },
  });

  return path.join(serverOutDir, "entry.js");
}

/**
 * Build an App Router fixture's RSC/SSR/client bundles into a fresh isolated
 * output directory. The fixture source stays in place — only the output lands
 * in a per-call tmpdir so sequential test suites never clobber each other.
 *
 * Returns the path to the built RSC bundle (`<tmp>/server/index.js`).
 */
export async function buildAppFixture(
  fixtureDir: string,
  nextConfig?: NextConfigInput,
): Promise<string> {
  const { builder, outDir } = await createAppFixtureBuilder(fixtureDir, nextConfig);
  await builder.buildApp();

  // The SSR bundle externalizes React packages (react, react-dom) so that
  // Node loads them natively. When the bundle lives in a temp dir, Node can't
  // find react-dom via normal node_modules traversal. Symlink the project's
  // node_modules into the temp dir so the external imports resolve correctly.
  const projectNodeModules = path.resolve(import.meta.dirname, "../node_modules");
  await fs.symlink(projectNodeModules, path.join(outDir, "node_modules"));

  return path.join(outDir, "server", "index.js");
}

/**
 * The Vite builder `buildAppFixture` builds an App Router fixture with, and
 * the isolated output directory it writes to (`client/` and `server/`).
 */
export async function createAppFixtureBuilder(
  fixtureDir: string,
  nextConfig?: NextConfigInput,
  { sharedPlugins = false }: { sharedPlugins?: boolean } = {},
) {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-app-build-"));

  const rscOutDir = path.join(outDir, "server");
  const ssrOutDir = path.join(outDir, "server", "ssr");
  const clientOutDir = path.join(outDir, "client");

  const createPlugins = () =>
    vinext({ appDir: fixtureDir, rscOutDir, ssrOutDir, clientOutDir, nextConfig });
  const { createBuilder } = await import("vite");
  const builder = await createBuilder({
    root: fixtureDir,
    cacheDir: testCacheDir(fixtureDir),
    configFile: false,
    // With `sharedPlugins`, a later plugin turns `sharedConfigBuild` off over
    // @vitejs/plugin-rsc's default, so Vite resolves a config per environment.
    // Each config gets plugin instances of its own, as when Vite loads them
    // from a config file: it awaits the thenable again for each one. The
    // builder then swaps in the top-level instances before configResolved.
    plugins: sharedPlugins
      ? [
          {
            // oxlint-disable-next-line unicorn/no-thenable -- Vite awaits it on each resolveConfig
            then: (resolve: (plugins: PluginOption) => void) =>
              resolve([
                createPlugins(),
                {
                  name: "test:shared-plugins-builder",
                  enforce: "post",
                  config: {
                    order: "post",
                    handler: () => ({
                      builder: { sharedPlugins: true, sharedConfigBuild: false },
                    }),
                  },
                },
              ]),
          } as unknown as PluginOption,
        ]
      : [createPlugins()],
    logLevel: "silent",
  });
  return { builder, outDir };
}

/**
 * Build the `tests/fixtures/cf-app-basic` fixture as a Cloudflare Workers
 * bundle in-process using `createBuilder` + `@cloudflare/vite-plugin`.
 *
 * The CF plugin is loaded via a path-based import resolved from the fixture's
 * own node_modules (it is not installed at the workspace root).
 *
 * Both the App Router and Pages Router are served by the same Workers bundle —
 * there is no separate plain-Node SSR bundle for Pages Router. All prerendering
 * for both routers goes through a locally-spawned prod server over HTTP, the
 * same path used for plain Node builds.
 *
 * Pass `cache` to build with an adapter config, such as the Workers Cache CDN
 * adapter's staged gateway.
 *
 * Returns `{ root, rscBundlePath }`.
 */
export async function buildCloudflareAppFixture(
  fixtureDir: string,
  { cache }: { cache?: VinextCacheConfig } = {},
): Promise<{
  root: string;
  rscBundlePath: string;
}> {
  const tmpDir = await createIsolatedFixture(
    fixtureDir,
    "vinext-cf-build-",
    undefined,
    path.join(fixtureDir, "node_modules"),
  );
  // The caller owns `tmpDir` only once it is returned, so remove it here when
  // the build fails.
  try {
    const cfPluginPath = path.join(tmpDir, "node_modules/@cloudflare/vite-plugin/dist/index.mjs");
    const { cloudflare } = (await import(pathToFileURL(cfPluginPath).href)) as unknown as {
      cloudflare: (opts?: {
        viteEnvironment?: { name: string; childEnvironments?: string[] };
      }) => import("vite").Plugin;
    };

    const { createBuilder } = await import("vite");
    const builder = await createBuilder({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [
        vinext({ appDir: tmpDir, ...(cache ? { cache } : {}) }),
        cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } }),
      ],
      logLevel: "silent",
    });
    await builder.buildApp();
  } catch (error) {
    await removeIsolatedFixture(tmpDir);
    throw error;
  }

  return {
    root: tmpDir,
    rscBundlePath: path.join(tmpDir, "dist", "server", "index.js"),
  };
}

// ── External rewrite response headers ─────────────────────────
// app-basic and pages-basic proxy /external-headers/* to a local upstream (see
// their next.config and middleware). The expectations match next@16.2.7.

const UPSTREAM_COOKIE = "upstream-cookie=1; Path=/";
const MIDDLEWARE_COOKIE = "middleware-cookie=1; Path=/";
const CONFIG_COOKIE = "config-cookie=1; Path=/";
const ALL_MIDDLEWARE_SWITCHES = "?middleware-cookie&middleware-header&middleware-cache-control";

export type ExternalRewriteHeaders = {
  cookies: string[];
  configHeader: string | null;
  middlewareHeader: string | null;
};

export const EXTERNAL_REWRITE_HEADER_CASES: ({ path: string } & ExternalRewriteHeaders)[] = [
  // A next.config rewrite proxies without the staged config and middleware
  // headers, though middleware's cookies still precede the upstream's.
  ...["before-files", "after-files", "fallback"].flatMap((phase) => [
    {
      path: `/external-headers/${phase}/a`,
      cookies: [UPSTREAM_COOKIE],
      configHeader: null,
      middlewareHeader: null,
    },
    {
      path: `/external-headers/${phase}/a${ALL_MIDDLEWARE_SWITCHES}`,
      cookies: [MIDDLEWARE_COOKIE, UPSTREAM_COOKIE],
      configHeader: null,
      middlewareHeader: null,
    },
    {
      path: `/external-headers/${phase}/no-cookie?middleware-cookie`,
      cookies: [],
      configHeader: null,
      middlewareHeader: null,
    },
  ]),
  // A middleware rewrite keeps the staged headers, with the upstream's set
  // over them: an upstream cookie replaces the config cookie.
  {
    path: "/external-headers/middleware/a",
    cookies: [UPSTREAM_COOKIE],
    configHeader: "1",
    middlewareHeader: null,
  },
  {
    path: `/external-headers/middleware/a${ALL_MIDDLEWARE_SWITCHES}`,
    cookies: [MIDDLEWARE_COOKIE, UPSTREAM_COOKIE],
    configHeader: "1",
    middlewareHeader: "1",
  },
  {
    path: "/external-headers/middleware/no-cookie",
    cookies: [CONFIG_COOKIE],
    configHeader: "1",
    middlewareHeader: null,
  },
  {
    path: "/external-headers/middleware/no-cookie?middleware-cookie",
    cookies: [MIDDLEWARE_COOKIE],
    configHeader: "1",
    middlewareHeader: null,
  },
];

/**
 * Request an /external-headers/* path through a fresh upstream that sets a
 * cookie (except on `no-cookie` paths), `x-upstream` and a public
 * Cache-Control, and return the headers the cases above describe.
 */
export async function requestExternalRewriteHeaders(
  baseUrl: string,
  requestPath: string,
): Promise<
  ExternalRewriteHeaders & {
    status: number;
    cacheControl: string | null;
    upstreamHeader: string | null;
  }
> {
  const upstream = http.createServer((req, res) => {
    if (!req.url?.includes("no-cookie")) res.setHeader("Set-Cookie", [UPSTREAM_COOKIE]);
    res.setHeader("x-upstream", "1");
    res.setHeader("Cache-Control", "public, max-age=60");
    res.end("upstream");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = upstream.address() as { port: number };
    const response = await fetch(`${baseUrl}${requestPath}`, {
      headers: { "x-test-upstream-port": String(port) },
    });
    expect(await response.text()).toBe("upstream");
    return {
      status: response.status,
      cookies: response.headers.getSetCookie(),
      configHeader: response.headers.get("x-config-header"),
      middlewareHeader: response.headers.get("x-mw-response-header"),
      cacheControl: response.headers.get("cache-control"),
      upstreamHeader: response.headers.get("x-upstream"),
    };
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
}

/**
 * Start an upstream that answers every request with a gzip-encoded text body,
 * framed by its compressed Content-Length.
 */
export async function startGzipUpstream(): Promise<{
  port: number;
  body: string;
  hits: (pathAndQuery: string) => number;
  close: () => Promise<void>;
}> {
  const body = "gzip upstream body ".repeat(64);
  const compressed = zlib.gzipSync(body);
  const hits = new Map<string, number>();
  const upstream = http.createServer((req, res) => {
    hits.set(req.url ?? "", (hits.get(req.url ?? "") ?? 0) + 1);
    res.writeHead(200, {
      "Content-Type": "text/plain",
      "Content-Encoding": "gzip",
      "Content-Length": compressed.length,
    });
    res.end(compressed);
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  return {
    port: (upstream.address() as { port: number }).port,
    body,
    hits: (pathAndQuery) => hits.get(pathAndQuery) ?? 0,
    close: async () => {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    },
  };
}

// next.config's three rewrite phases and a middleware rewrite.
export const EXTERNAL_REWRITE_PATHS = ["before-files", "after-files", "fallback", "middleware"].map(
  (phase) => `/external-headers/${phase}/a`,
);

/**
 * Send an /external-headers/* request with a raw method (fetch() refuses
 * TRACE) and return its status and the methods the upstream received.
 */
export async function requestExternalRewriteWithMethod(
  baseUrl: string,
  requestPath: string,
  method: string,
): Promise<{ status: number; upstreamMethods: string[] }> {
  const upstreamMethods: string[] = [];
  const upstream = http.createServer((req, res) => {
    upstreamMethods.push(req.method ?? "");
    res.end("upstream");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = upstream.address() as { port: number };
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(new URL(requestPath, baseUrl), {
        agent: false,
        method,
        headers: { "x-test-upstream-port": String(port) },
      });
      req.on("response", (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end();
    });
    return { status, upstreamMethods };
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
}

/**
 * Request an /external-headers/* path with middleware's `x-mw-request-header`
 * override and a client `Connection` header naming it, a client header and an
 * invalid token. Uses node:http because fetch() rejects such a header.
 */
export async function requestExternalRewriteWithConnectionTokens(
  baseUrl: string,
  requestPath: string,
): Promise<{
  status: number;
  middlewareRequestHeader: string | string[] | undefined;
  clientNominatedHeader: string | string[] | undefined;
}> {
  let upstreamHeaders: IncomingHttpHeaders = {};
  const upstream = http.createServer((req, res) => {
    upstreamHeaders = req.headers;
    res.end("upstream");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = upstream.address() as { port: number };
    const url = new URL(`${requestPath}?middleware-request-header`, baseUrl);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(url, {
        agent: false,
        headers: {
          connection: "keep-alive, X-Mw-Request-Header, x-client-nominated, not a header",
          "x-client-nominated": "1",
          "x-test-upstream-port": String(port),
        },
      });
      req.on("response", (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end();
    });
    return {
      status,
      middlewareRequestHeader: upstreamHeaders["x-mw-request-header"],
      clientNominatedHeader: upstreamHeaders["x-client-nominated"],
    };
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
}

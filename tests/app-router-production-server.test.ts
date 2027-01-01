import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  getPagesClientAssets,
  setPagesClientAssets,
} from "../packages/vinext/src/server/pages-client-assets.js";
import {
  createCanonicalLoadingShellRscRequestHeaders,
  createRscRequestHeaders,
  createRscRequestUrl,
} from "../packages/vinext/src/server/app-rsc-cache-busting.js";
import { APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL } from "../packages/vinext/src/server/app-rsc-render-mode.js";
import { VINEXT_RSC_STATE_FINGERPRINT_HEADER } from "../packages/vinext/src/server/headers.js";
import {
  APP_FIXTURE_DIR,
  createIsolatedFixture,
  EXTERNAL_REWRITE_HEADER_CASES,
  EXTERNAL_REWRITE_PATHS,
  requestExternalRewriteWithMethod,
  expectRepeatedSlashRedirects,
  fetchRsc,
  requestExternalRewriteHeaders,
  requestExternalRewriteWithConnectionTokens,
  rscRequestPath,
  startGzipUpstream,
  testCacheDir,
  removeIsolatedFixtureSync,
} from "./helpers.js";

const ROOT_LAYOUT_NOT_FOUND_REDIRECT_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/root-layout-not-found-redirect",
);
const APP_LAYOUT_ERROR_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-layout-error",
);
const APP_PUBLIC_BASEPATH_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-public-basepath",
);

function getStylesheetHrefs(html: string): string[] {
  const hrefs: string[] = [];
  const linkPattern = /<link\b[^>]*>/g;
  let linkMatch: RegExpExecArray | null;

  while ((linkMatch = linkPattern.exec(html)) !== null) {
    const link = linkMatch[0];
    if (!/\brel=["']stylesheet["']/.test(link)) continue;

    const href = link.match(/\bhref=["']([^"']+)["']/)?.[1];
    if (href) hrefs.push(href);
  }

  return hrefs;
}

async function getLinkedStylesheetText(baseUrl: string, html: string): Promise<string> {
  return fetchStylesheetText(baseUrl, getStylesheetHrefs(html));
}

// RSC flight payloads reference CSS chunks as serialized stylesheet hints
// (e.g. `"href":"/assets/page-XXXX.css"`) rather than HTML `<link>` tags, so
// the `<link>` parser above does not see them. Pull every `.css` asset path out
// of the raw payload instead.
function getFlightStylesheetHrefs(payload: string): string[] {
  const hrefs = new Set<string>();
  const cssPattern = /["'](\/[^"']+?\.css)["']/g;
  let match: RegExpExecArray | null;
  while ((match = cssPattern.exec(payload)) !== null) {
    hrefs.add(match[1]);
  }
  return [...hrefs];
}

async function fetchStylesheetText(baseUrl: string, hrefs: string[]): Promise<string> {
  if (hrefs.length === 0) return "";

  const stylesheets = await Promise.all(
    hrefs.map(async (href) => {
      const res = await fetch(new URL(href, baseUrl));
      expect(res.status).toBe(200);
      return res.text();
    }),
  );

  return stylesheets.join("\n");
}

function getInlineStyleText(html: string): string {
  const styles: string[] = [];
  const stylePattern = /<style[^>]*>([\s\S]*?)<\/style>/g;
  let match: RegExpExecArray | null;
  while ((match = stylePattern.exec(html)) !== null) {
    styles.push(match[1]);
  }
  return styles.join("\n");
}

async function rawHttpRequest(
  url: URL,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    agent?: false;
    body?: string;
  } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const { body, ...requestOptions } = options;
  return new Promise((resolve, reject) => {
    const request = http.request(url, requestOptions, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}

// Sends a request and closes the connection as soon as the response headers
// arrive, as a browser does when a navigation is abandoned mid-render.
async function abandonAfterResponseHeaders(
  url: URL,
  headers: Record<string, string>,
): Promise<http.IncomingHttpHeaders> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { headers }, (response) => {
      request.destroy();
      resolve(response.headers);
    });
    request.on("error", (error) => {
      if (!request.destroyed) reject(error);
    });
    request.end();
  });
}

// Reads a gzip response through a streaming decoder, recording when each
// marker first appears in the decoded text.
async function readGzipStreamTimeline(
  url: URL,
  headers: Record<string, string>,
  markers: string[],
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  markerTimes: Map<string, number>;
}> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { headers }, (response) => {
      const markerTimes = new Map<string, number>();
      let text = "";
      const recordMarkers = () => {
        const now = performance.now();
        for (const marker of markers) {
          if (!markerTimes.has(marker) && text.includes(marker)) markerTimes.set(marker, now);
        }
      };
      const done = () =>
        resolve({ status: response.statusCode ?? 0, headers: response.headers, text, markerTimes });
      if (response.headers["content-encoding"] !== "gzip") {
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          text += chunk;
          recordMarkers();
        });
        response.on("end", done);
        response.on("error", reject);
        return;
      }
      const gunzip = zlib.createGunzip();
      gunzip.setEncoding("utf8");
      gunzip.on("data", (chunk: string) => {
        text += chunk;
        recordMarkers();
      });
      gunzip.on("end", done);
      gunzip.on("error", reject);
      response.on("error", reject);
      response.pipe(gunzip);
    });
    request.on("error", reject);
    request.end();
  });
}

async function withCountingFetchTarget<T>(
  fn: (targetUrl: string, getRequestCount: () => number) => Promise<T>,
): Promise<T> {
  let requestCount = 0;
  const upstream = http.createServer((_req, res) => {
    requestCount += 1;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ count: requestCount }));
  });

  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", () => {
      upstream.off("error", reject);
      resolve();
    });
  });

  const address = upstream.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve, reject) => {
      upstream.close((error) => (error ? reject(error) : resolve()));
    });
    throw new Error("Counting fetch target did not bind to a TCP port");
  }

  try {
    return await fn(`http://127.0.0.1:${address.port}/tick`, () => requestCount);
  } finally {
    await new Promise<void>((resolve, reject) => {
      upstream.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

type StartedTextSequenceTarget = {
  close: () => Promise<void>;
  url: string;
};

async function startTextSequenceTarget(options?: {
  prefix?: string;
  recordRequest?: (req: http.IncomingMessage) => void;
}): Promise<StartedTextSequenceTarget> {
  let responseCount = 0;
  const upstream = http.createServer((req, res) => {
    responseCount += 1;
    options?.recordRequest?.(req);
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end(`${options?.prefix ?? "random"}-${responseCount}`);
  });

  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", () => {
      upstream.off("error", reject);
      resolve();
    });
  });

  const address = upstream.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve, reject) => {
      upstream.close((error) => (error ? reject(error) : resolve()));
    });
    throw new Error("Text sequence target did not bind to a TCP port");
  }

  return {
    url: `http://127.0.0.1:${address.port}/random`,
    close() {
      return new Promise<void>((resolve, reject) => {
        upstream.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

async function startDelayedJsonSequenceTarget(delayMs: number): Promise<StartedTextSequenceTarget> {
  let responseCount = 0;
  const upstream = http.createServer((req, res) => {
    responseCount += 1;
    const current = responseCount;
    setTimeout(() => {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          count: current,
          method: req.method,
        }),
      );
    }, delayMs);
  });

  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", () => {
      upstream.off("error", reject);
      resolve();
    });
  });

  const address = upstream.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve, reject) => {
      upstream.close((error) => (error ? reject(error) : resolve()));
    });
    throw new Error("Delayed JSON target did not bind to a TCP port");
  }

  return {
    url: `http://127.0.0.1:${address.port}/data`,
    close() {
      return new Promise<void>((resolve, reject) => {
        upstream.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

async function waitForCondition(
  condition: () => boolean | Promise<boolean>,
  options?: { intervalMs?: number; timeoutMs?: number },
): Promise<void> {
  const intervalMs = options?.intervalMs ?? 100;
  const deadline = Date.now() + (options?.timeoutMs ?? 3000);

  while (!(await condition())) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// Building a fixture takes about 30 s on CI and close to a minute on a slower
// machine, so every hook that builds one gets this timeout: the shared
// app-basic build, and each test that needs its own build, which makes it with
// useFixtureBuild. The test's own timeout covers only its server and its
// requests.
const FIXTURE_BUILD_TIMEOUT_MS = 180_000;

type CopiedFixture = { root: string; remove: () => void };

async function copyIsolatedFixture(fixtureDir: string, prefix: string): Promise<CopiedFixture> {
  const root = await createIsolatedFixture(fixtureDir, prefix);
  return { root, remove: () => removeIsolatedFixtureSync(root) };
}

/** Copies app-basic, without its build output, to `<tmp>/fixture`. */
function copyAppBasicFixture(prefix: string, filter?: (src: string) => boolean): CopiedFixture {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = path.join(tmpDir, "fixture");
  const remove = () => fs.rmSync(tmpDir, { recursive: true, force: true });
  try {
    fs.cpSync(APP_FIXTURE_DIR, root, { recursive: true, filter });
    fs.rmSync(path.join(root, "dist"), { recursive: true, force: true });
    const fixtureNodeModules = path.join(root, "node_modules");
    if (!fs.existsSync(fixtureNodeModules)) {
      fs.symlinkSync(path.resolve(__dirname, "..", "node_modules"), fixtureNodeModules, "junction");
    }
  } catch (error) {
    remove();
    throw error;
  }
  return { root, remove };
}

/** Adds options at the top of a copied app-basic's `next.config.ts`. */
function addAppBasicNextConfigOptions(root: string, options: string): void {
  const nextConfigPath = path.join(root, "next.config.ts");
  const nextConfig = fs.readFileSync(nextConfigPath, "utf-8");
  fs.writeFileSync(
    nextConfigPath,
    nextConfig.replace(
      "const nextConfig: NextConfig = {",
      `const nextConfig: NextConfig = {${options}`,
    ),
  );
}

/**
 * Copies a fixture, lets `prepare` edit the copy, and builds it in a
 * `beforeAll` of the enclosing `describe`, then removes it in its `afterAll`.
 * Returns the root of the built copy.
 *
 * A build inside a test body could run past the test's timeout. Vitest then
 * moved on while the body kept building, and the server it started next
 * replaced the shared server's globals under the tests that ran after it.
 */
function useFixtureBuild(
  copy: () => CopiedFixture | Promise<CopiedFixture>,
  prepare?: (root: string) => void,
): () => string {
  let fixture: CopiedFixture | undefined;
  beforeAll(async () => {
    fixture = await copy();
    prepare?.(fixture.root);
    const builder = await createBuilder({
      root: fixture.root,
      configFile: false,
      plugins: [vinext({ appDir: fixture.root })],
      logLevel: "silent",
    });
    await builder.buildApp();
  }, FIXTURE_BUILD_TIMEOUT_MS);
  afterAll(() => {
    fixture?.remove();
    fixture = undefined;
  });
  return () => {
    if (!fixture) throw new Error("The fixture was not built");
    return fixture.root;
  };
}

// The globals startProdServer installs process-wide for the build it serves.
const PROD_SERVER_GLOBAL_KEYS = [
  "__vite_rsc_client_require__",
  "__vite_rsc_require__",
  "__vite_rsc_server_require__",
  "__webpack_chunk_load__",
  "__webpack_require__",
  "__VINEXT_onRequestErrorHandler__",
];

// How long a finished test waits for its fixture server to finish starting,
// then to close, before the shared server's globals go back.
const FIXTURE_SERVER_STOP_TIMEOUT_MS = 60_000;

/**
 * Starts a production server for a fixture's own build, in the current test,
 * and returns its base URL. startProdServer installs that build's globals
 * process-wide, over the shared server's. When the test finishes, timed out
 * or not, a hook registered before the server starts waits for it to finish
 * starting, closes it, and puts the globals that were there before back, so
 * the next test runs only after that.
 */
async function startFixtureProdServer(
  outDir: string,
  options: { noCompression: boolean },
): Promise<string> {
  const previousPagesClientAssets = getPagesClientAssets();
  const previousGlobals = PROD_SERVER_GLOBAL_KEYS.map((key) => ({
    key,
    exists: Reflect.has(globalThis, key),
    value: Reflect.get(globalThis, key),
  }));
  const restoreGlobals = () => {
    setPagesClientAssets(previousPagesClientAssets);
    for (const { key, exists, value } of previousGlobals) {
      if (exists) {
        Reflect.set(globalThis, key, value);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  };

  const started = (async () => {
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      outDir,
      noCompression: options.noCompression,
    });
    return server;
  })();
  onTestFinished(async () => {
    try {
      const server = await started.catch(() => undefined);
      if (!server) return;
      await new Promise<void>((resolve, reject) => {
        // close() before closeAllConnections(), as Node's docs say, so no
        // connection opens between the two.
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    } finally {
      restoreGlobals();
    }
  }, FIXTURE_SERVER_STOP_TIMEOUT_MS);

  const server = await started;
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error(`The production server for ${outDir} did not bind to a TCP port`);
  }
  return `http://127.0.0.1:${address.port}`;
}

describe("App Router Production server (startProdServer)", () => {
  const outDir = path.resolve(APP_FIXTURE_DIR, "dist");
  let server: import("node:http").Server | undefined;
  let baseUrl: string;
  let appStaticDelayTarget: StartedTextSequenceTarget | undefined;
  let appStaticDynamicTarget: StartedTextSequenceTarget | undefined;
  let appStaticRevalidateTarget: StartedTextSequenceTarget | undefined;
  let revalidatePathFetchTarget: StartedTextSequenceTarget | undefined;

  function extractRequestId(html: string): string | undefined {
    return (
      html.match(
        /data-testid="request-id"[^>]*>(?:<!--.*?-->)*RequestID:\s*(?:<!--.*?-->)*([a-z0-9]+)/,
      )?.[1] ?? html.match(/request-id[^>]*>[^<]*?([a-z0-9]{6,})/)?.[1]
    );
  }

  function extractRandomData(html: string): string | undefined {
    return html.match(/id="random-data"[^>]*>(?:<!--.*?-->)*([^<]+)/)?.[1];
  }

  function extractTextById(html: string, id: string): string | undefined {
    return html.match(new RegExp(`id="${id}"[^>]*>(?:<!--.*?-->)*([^<]+)`))?.[1];
  }

  async function fetchRandomData(pathname: string, url = baseUrl): Promise<string> {
    const response = await fetch(`${url}${pathname}`);
    expect(response.status).toBe(200);
    const html = await response.text();
    const data = extractRandomData(html);
    expect(data).toBeTruthy();
    return data ?? "";
  }

  async function expectRewrittenPathRevalidates(
    pathname: "/static" | "/dynamic",
    url = baseUrl,
  ): Promise<void> {
    const initial = await fetchRandomData(pathname, url);
    const refreshed = await fetchRandomData(pathname, url);
    expect(refreshed).toBe(initial);

    const revalidateRes = await fetch(`${url}/api/revalidate?path=${pathname}`);
    expect(revalidateRes.status).toBe(200);
    expect(await revalidateRes.json()).toEqual({ revalidated: true });

    await waitForCondition(async () => {
      const revalidated = await fetchRandomData(pathname, url);
      return revalidated !== initial;
    });
  }

  beforeAll(async () => {
    appStaticDelayTarget = await startDelayedJsonSequenceTarget(750);
    appStaticDynamicTarget = await startTextSequenceTarget({ prefix: "dynamic" });
    appStaticRevalidateTarget = await startTextSequenceTarget({ prefix: "revalidate" });
    revalidatePathFetchTarget = await startTextSequenceTarget();
    process.env.TEST_APP_STATIC_DELAY_TARGET = appStaticDelayTarget.url;
    process.env.TEST_APP_STATIC_DYNAMIC_TARGET = appStaticDynamicTarget.url;
    process.env.TEST_APP_STATIC_REVALIDATE_TARGET = appStaticRevalidateTarget.url;
    process.env.TEST_REVALIDATE_PATH_REWRITES_TARGET = revalidatePathFetchTarget.url;

    try {
      // Build the app-basic fixture to the default dist/ directory
      const builder = await createBuilder({
        root: APP_FIXTURE_DIR,
        cacheDir: testCacheDir(APP_FIXTURE_DIR),
        configFile: false,
        plugins: [
          vinext({ appDir: APP_FIXTURE_DIR }),
          {
            // Emits a client file at the output root, as Module Federation
            // does with `remoteEntry.js`.
            name: "test:emit-client-build-file",
            apply: "build",
            generateBundle() {
              if (this.environment.name !== "client") return;
              this.emitFile({
                type: "asset",
                fileName: "vinext-test-client-build-file.js",
                source: "export const remote = true;\n",
              });
              this.emitFile({
                type: "asset",
                fileName: "vinext-test-literal%name.js",
                source: "export const literal = true;\n",
              });
              this.emitFile({
                type: "asset",
                fileName: "vinext-test-literal%2Fname.js",
                source: "export const encodedDelimiter = true;\n",
              });
              // Build output outside _next/static/media, which Next.js's image
              // optimizer does not classify as static.
              this.emitFile({
                type: "asset",
                fileName: "_next/static/chunks/vinext-test-non-media.png",
                source: fs.readFileSync(
                  path.resolve(import.meta.dirname, "fixtures/images/test-4x3.png"),
                ),
              });
            },
          },
        ],
        logLevel: "silent",
      });
      await builder.buildApp();

      // Start the production server on a random available port
      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      ({ server } = await startProdServer({ port: 0, outDir, noCompression: false }));
      const addr = server!.address();
      const port = typeof addr === "object" && addr ? addr.port : 4210;
      baseUrl = `http://localhost:${port}`;
    } catch (error) {
      server?.close();
      try {
        await appStaticDelayTarget?.close();
        await appStaticDynamicTarget?.close();
        await appStaticRevalidateTarget?.close();
        await revalidatePathFetchTarget?.close();
      } finally {
        appStaticDelayTarget = undefined;
        appStaticDynamicTarget = undefined;
        appStaticRevalidateTarget = undefined;
        revalidatePathFetchTarget = undefined;
        delete process.env.TEST_APP_STATIC_DELAY_TARGET;
        delete process.env.TEST_APP_STATIC_DYNAMIC_TARGET;
        delete process.env.TEST_APP_STATIC_REVALIDATE_TARGET;
        delete process.env.TEST_REVALIDATE_PATH_REWRITES_TARGET;
      }
      throw error;
    }
  }, FIXTURE_BUILD_TIMEOUT_MS);

  afterAll(async () => {
    server?.close();
    await appStaticDelayTarget?.close();
    await appStaticDynamicTarget?.close();
    await appStaticRevalidateTarget?.close();
    await revalidatePathFetchTarget?.close();
    delete process.env.TEST_APP_STATIC_DELAY_TARGET;
    delete process.env.TEST_APP_STATIC_DYNAMIC_TARGET;
    delete process.env.TEST_APP_STATIC_REVALIDATE_TARGET;
    delete process.env.TEST_REVALIDATE_PATH_REWRITES_TARGET;
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  // Next.js 308s any raw path containing a backslash or a repeated slash to
  // the collapsed path (base-server.ts / resolve-routes.ts).
  it("redirects repeated slashes and backslashes like Next.js", async () => {
    await expectRepeatedSlashRedirects(baseUrl);
  });

  // Without VINEXT_TRUST_PROXY / VINEXT_TRUSTED_HOSTS, any client can send
  // these headers to the Node server, so NextRequest.ip / .geo must not
  // report them.
  it("ignores client-supplied IP and geo headers without proxy trust", async () => {
    const res = await fetch(`${baseUrl}/api/request-ip-geo`, {
      headers: {
        "cf-connecting-ip": "10.0.0.1",
        "x-real-ip": "10.0.0.2",
        "x-forwarded-for": "10.0.0.3, 10.0.0.4",
        "cf-ipcountry": "US",
        "cf-ipcity": "San Francisco",
        "x-vercel-ip-country": "US",
      },
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ip: null, geo: null });
  });

  // Next.js writes middleware response headers before the handler runs and
  // appends the handler's Set-Cookie afterwards, so the browser keeps the
  // handler's cookie when middleware refreshes the same one.
  it.each([
    { method: "POST", status: 200, session: /^session=; / },
    { method: "PUT", status: 200, session: /^session=rotated; / },
    { method: "DELETE", status: 307, session: /^session=; / },
  ])(
    "orders a route handler's $method cookie after middleware's refresh of it",
    async ({ method, status, session }) => {
      const res = await fetch(`${baseUrl}/api/session-refresh`, {
        method,
        headers: { cookie: "session=old" },
        redirect: "manual",
      });
      expect(res.status).toBe(status);
      const sessionCookies = res.headers
        .getSetCookie()
        .filter((cookie) => cookie.startsWith("session="));
      expect(sessionCookies).toHaveLength(2);
      expect(sessionCookies[0]).toMatch(/^session=old; .*Max-Age=600/);
      expect(sessionCookies[1]).toMatch(session);
    },
  );

  // Next.js's send-response keeps a route handler's WWW-Authenticate and
  // Proxy-Authenticate values after middleware's; singular headers stay
  // middleware-owned.
  it("keeps a route handler's authentication challenges after middleware's", async () => {
    const res = await fetch(`${baseUrl}/api/auth-challenge`);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Basic realm="middleware", Bearer realm="handler"',
    );
    expect(res.headers.get("proxy-authenticate")).toBe(
      'Basic realm="middleware", Bearer realm="handler"',
    );
    expect(res.headers.get("x-auth-source")).toBe("middleware");
  });

  it("never joins a hybrid Pages API route's challenge to middleware's", async () => {
    const res = await fetch(`${baseUrl}/api/pages-auth-challenge`);
    expect(res.status).toBe(401);
    // Next.js lets the handler's setHeader() replace middleware's challenge.
    expect(['Basic realm="middleware"', 'Bearer realm="handler"']).toContain(
      res.headers.get("www-authenticate"),
    );
  });

  // Next.js proxies a next.config external rewrite without the headers it
  // staged, and sets the upstream's headers over a middleware rewrite's.
  it.each(EXTERNAL_REWRITE_HEADER_CASES)(
    "applies config and middleware headers to external rewrites like Next.js for $path",
    async ({ path: requestPath, ...expected }) => {
      expect(await requestExternalRewriteHeaders(baseUrl, requestPath)).toEqual({
        status: 200,
        cacheControl: "public, max-age=60",
        upstreamHeader: "1",
        ...expected,
      });
    },
  );

  // Next.js forwards the fields a client names in Connection, so the client
  // can neither drop middleware's request headers nor fail the proxy.
  it.each(EXTERNAL_REWRITE_PATHS)(
    "keeps request headers the client names in Connection for %s",
    async (requestPath) => {
      expect(await requestExternalRewriteWithConnectionTokens(baseUrl, requestPath)).toEqual({
        status: 200,
        middlewareRequestHeader: "1",
        clientNominatedHeader: "1",
      });
    },
  );

  // Next.js stages next.config headers before middleware: a config Set-Cookie
  // precedes the response's own cookies, and middleware's cookie replaces it.
  it.each([
    {
      path: "/api/config-cookie",
      cookies: ["config-cookie=1; Path=/", "handler-cookie=1; Path=/"],
    },
    {
      path: "/api/config-cookie?empty-middleware-cookie",
      cookies: ["config-cookie=1; Path=/", "handler-cookie=1; Path=/"],
    },
    {
      path: "/api/config-cookie?middleware-cookie",
      cookies: ["middleware-cookie=1; Path=/", "handler-cookie=1; Path=/"],
    },
    { path: "/config-cookie-redirect", cookies: ["config-cookie=1; Path=/"] },
    { path: "/config-cookie-redirect?middleware-cookie", cookies: ["middleware-cookie=1; Path=/"] },
    {
      path: "/config-cookie-redirect?empty-middleware-cookie",
      cookies: ["config-cookie=1; Path=/"],
    },
    {
      path: "/config-cookie-response?empty-middleware-cookie",
      cookies: ["config-cookie=1; Path=/"],
    },
    { path: "/config-cookie-response", cookies: ["config-cookie=1; Path=/"] },
    { path: "/config-cookie-response?middleware-cookie", cookies: ["middleware-cookie=1; Path=/"] },
  ])("orders next.config Set-Cookie like Next.js for $path", async ({ path, cookies }) => {
    // Read raw headers: fetch() hides an empty Set-Cookie line.
    const rawCookies = await new Promise<string[]>((resolve, reject) => {
      http
        .get(`${baseUrl}${path}`, (res) => {
          res.resume();
          resolve(res.headers["set-cookie"] ?? []);
        })
        .on("error", reject);
    });
    expect(rawCookies).toEqual(cookies);
  });

  it("never lets an absolute-form request target choose the request origin", async () => {
    // `/middleware-redirect` answers `NextResponse.redirect(new URL("/about",
    // request.url))`, so routing this request would echo the target's origin.
    const res = await rawHttpRequest(new URL(baseUrl), {
      path: "http://evil.example/middleware-redirect",
      headers: { host: "app.example" },
    });
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
    expect(res.body.toString()).not.toContain("evil.example");
  });

  it("never turns a same-origin double-slash middleware redirect protocol-relative", async () => {
    const res = await fetch(`${baseUrl}/middleware-redirect-double-slash`, { redirect: "manual" });
    expect(res.status).toBe(307);
    // The App Router's trailingSlash: false rule strips the redirect target
    // to the root; it is never relativized to a protocol-relative `//`.
    expect(res.headers.get("location")).toBe("/");
  });

  it("serves the home page with SSR HTML", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Welcome to App Router");
    expect(html).toContain("<script");
  });

  it("keeps source-page paths and cache observations out of document HTML", async () => {
    const res = await fetch(`${baseUrl}/features`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("route group");
    expect(html).not.toContain("__sourcePage");
    expect(html).not.toContain("/(marketing)/features/page");
    expect(html).not.toContain("__renderObservation");
    expect(html).not.toContain("_N_T_/(marketing)");
  });

  it("bundles a static CommonJS request encoded with String.fromCharCode", async () => {
    const res = await fetch(`${baseUrl}/char-code-require`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("loaded from a character-code require");
  });

  it("builds a project-local ESM bundle that inlines CommonJS", async () => {
    const res = await fetch(`${baseUrl}/cjs/bundled-esm`);
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/full(<!-- -->)?:(<!-- -->)?1\.0\.0/);
  });

  it("builds a project-local ESM module that calls require() and assigns exports.*", async () => {
    const res = await fetch(`${baseUrl}/cjs/mixed-esm`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('data-testid="cjs-mixed-esm">esm</div>');
  });

  it("serves static asset byte ranges from the identity representation", async () => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    const href = html.match(/["'](\/_next\/static\/[^"']+\.(?:js|css))["']/)?.[1];
    if (!href) throw new Error("Expected the production HTML to reference a static asset");

    const assetUrl = new URL(href, baseUrl);
    const full = await fetch(assetUrl);
    const fullBody = new Uint8Array(await full.arrayBuffer());
    expect(fullBody.byteLength).toBeGreaterThan(10);
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("last-modified")).not.toBeNull();

    const partial = await fetch(assetUrl, {
      headers: { Range: "bytes=2-9", "Accept-Encoding": "br, gzip" },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe(`bytes 2-9/${fullBody.byteLength}`);
    expect(partial.headers.get("content-length")).toBe("8");
    expect(partial.headers.get("content-encoding")).toBeNull();
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(fullBody.subarray(2, 10));

    const hugeEnd = await fetch(assetUrl, {
      headers: { Range: "bytes=2-9007199254740992" },
    });
    expect(hugeEnd.status).toBe(206);
    expect(hugeEnd.headers.get("content-range")).toBe(
      `bytes 2-${fullBody.length - 1}/${fullBody.length}`,
    );
    expect(new Uint8Array(await hugeEnd.arrayBuffer())).toEqual(fullBody.subarray(2));

    const matchingIfRange = await fetch(assetUrl, {
      headers: {
        Range: "bytes=2-9",
        "If-Range": full.headers.get("last-modified")!,
      },
    });
    expect(matchingIfRange.status).toBe(206);
    expect(new Uint8Array(await matchingIfRange.arrayBuffer())).toEqual(fullBody.subarray(2, 10));

    const futureIfRange = await fetch(assetUrl, {
      headers: {
        Range: "bytes=2-9",
        "If-Range": "Thu, 01 Jan 2099 00:00:00 GMT",
      },
    });
    expect(futureIfRange.status).toBe(206);
    expect(futureIfRange.headers.get("content-range")).toBe(`bytes 2-9/${fullBody.byteLength}`);
    expect(new Uint8Array(await futureIfRange.arrayBuffer())).toEqual(fullBody.subarray(2, 10));

    const invalidIfRange = await fetch(assetUrl, {
      headers: {
        Range: "bytes=2-9",
        "If-Range": "Sun, 31 Feb 2099 00:00:00 GMT",
      },
    });
    expect(invalidIfRange.status).toBe(200);
    expect(invalidIfRange.headers.get("content-range")).toBeNull();
    expect(new Uint8Array(await invalidIfRange.arrayBuffer())).toEqual(fullBody);

    const unsatisfiable = await fetch(assetUrl, {
      headers: { Range: "bytes=9007199254740992-" },
    });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("content-range")).toBe(`bytes */${fullBody.byteLength}`);

    const head = await fetch(assetUrl, {
      method: "HEAD",
      headers: { Range: "bytes=2-9" },
    });
    expect(head.status).toBe(206);
    expect(head.headers.get("content-range")).toBe(`bytes 2-9/${fullBody.byteLength}`);
    expect(head.headers.get("content-length")).toBe("8");
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  it("evaluates static asset preconditions before byte ranges", async () => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    const href = html.match(/["'](\/_next\/static\/[^"']+\.(?:js|css))["']/)?.[1];
    if (!href) throw new Error("Expected the production HTML to reference a static asset");

    const assetUrl = new URL(href, baseUrl);
    const full = await rawHttpRequest(assetUrl);
    const etag = full.headers.etag;
    const lastModified = full.headers["last-modified"];
    if (!etag || !lastModified) throw new Error("Expected static validators");

    const notModified = await rawHttpRequest(assetUrl, {
      headers: { "If-None-Match": etag, Range: "bytes=0-2" },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.headers["content-range"]).toBeUndefined();
    expect(notModified.body).toHaveLength(0);

    const failed = await rawHttpRequest(assetUrl, {
      headers: { "If-Match": '"different"', Range: "bytes=0-2" },
    });
    expect(failed.status).toBe(412);
    expect(failed.headers["content-range"]).toBeUndefined();
    expect(failed.body).toHaveLength(0);

    expect(etag).toMatch(/^W\//);
    const matchingIfMatch = await rawHttpRequest(assetUrl, {
      headers: { "If-Match": etag },
    });
    expect(matchingIfMatch.status).toBe(200);
    expect(matchingIfMatch.body).toEqual(full.body);

    const range = await rawHttpRequest(assetUrl, {
      headers: {
        "If-Match": "*",
        "If-Unmodified-Since": "Thu, 01 Jan 1970 00:00:00 GMT",
        Range: "bytes=0-2",
      },
    });
    expect(range.status).toBe(206);
    expect(range.body).toEqual(full.body.subarray(0, 3));

    const head = await rawHttpRequest(assetUrl, {
      method: "HEAD",
      headers: { "If-Modified-Since": lastModified },
    });
    expect(head.status).toBe(304);
    expect(head.body).toHaveLength(0);

    const unsafe = await rawHttpRequest(assetUrl, { method: "POST" });
    expect(unsafe.status).toBe(405);
    expect(unsafe.headers.allow).toBe("GET, HEAD");

    const unsafeConditional = await rawHttpRequest(assetUrl, {
      method: "POST",
      headers: { "If-None-Match": etag },
    });
    expect(unsafeConditional.status).toBe(405);
    expect(unsafeConditional.headers.allow).toBe("GET, HEAD");

    const forcedRange = await rawHttpRequest(assetUrl, {
      headers: {
        "Cache-Control": "no-cache",
        "If-None-Match": etag,
        Range: "bytes=0-2",
      },
    });
    expect(forcedRange.status).toBe(206);
    expect(forcedRange.body).toEqual(full.body.subarray(0, 3));
  });

  // https://github.com/cloudflare/vinext/issues/3919
  it("fails a dynamic = 'error' page that passes searchParams to a client component", async () => {
    // Like Next.js, React's read of the prop's `then` fails the render, so the
    // response must finish as an error instead of leaving the stream open.
    const readBody = (res: Response) =>
      Promise.race([
        res.text(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("response body did not finish")), 5_000),
        ),
      ]);
    const pathname = "/nextjs-compat/dynamic-error-client-search-params/client-prop";
    const rsc = await fetchRsc(baseUrl, `${pathname}?foo=bar`, { headers: { RSC: "1" } });
    await expect(readBody(rsc)).resolves.toBeTypeOf("string");

    const res = await fetch(`${baseUrl}${pathname}?foo=bar`);
    expect(res.status).toBe(500);
    const html = await readBody(res);
    expect(html).toContain("</html>");
    expect(html).not.toContain('data-testid="search-params-label"');
  });

  // Ported from Next.js: test/e2e/app-dir/app-static/app-static.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/app-static/app-static.test.ts
  it("contains dynamic = 'error' failures without terminating later App Router requests", async () => {
    const errorRes = await fetch(
      `${baseUrl}/nextjs-compat/app-static-dynamic-error/static-bailout-1`,
    );
    expect(errorRes.status).toBe(500);

    const forceStaticRes = await fetch(
      `${baseUrl}/nextjs-compat/app-static-force-static/static-bailout-1`,
      {
        headers: {
          cookie: "app-static-dynamic=hidden",
          "x-app-static": "hidden",
        },
      },
    );
    expect(forceStaticRes.status).toBe(200);
    const forceStaticHtml = await forceStaticRes.text();
    expect(forceStaticHtml).toContain("/nextjs-compat/app-static-force-static");
    expect(forceStaticHtml).toContain("static-bailout-1");
    expect(forceStaticHtml).toContain('<p id="headers">[]</p>');
    expect(forceStaticHtml).toContain('<p id="cookies">[]</p>');

    const homeRes = await fetch(`${baseUrl}/`);
    expect(homeRes.status).toBe(200);
    expect(await homeRes.text()).toContain("Welcome to App Router");
  });

  // Next.js v16.2.6 only selects NOT_FOUND fallback when dynamicParams is explicitly false:
  // https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/build/static-paths/app.ts
  it("matches dynamic = 'error' dynamicParams admission semantics", async () => {
    for (const route of ["dynamic-error", "dynamic-error-true"]) {
      const unknown = await fetch(`${baseUrl}/layout-segment-config/${route}/unknown`);
      expect(unknown.status).toBe(200);
    }

    const known = await fetch(`${baseUrl}/layout-segment-config/dynamic-error-false/known`);
    expect(known.status).toBe(200);

    const unknown = await fetch(`${baseUrl}/layout-segment-config/dynamic-error-false/unknown`);
    expect(unknown.status).toBe(404);
  });

  // Ported from Next.js: test/e2e/app-dir/app-static/app-static.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-static/app-static.test.ts
  it("revalidates static App pages that combine route config and fetch revalidate", async () => {
    const initialRes = await fetch(`${baseUrl}/nextjs-compat/app-static-config-fetch-revalidate`);
    expect(initialRes.status).toBe(200);
    const initialHtml = await initialRes.text();
    const initialDate = extractTextById(initialHtml, "date");
    const initialData = extractTextById(initialHtml, "random-data");
    expect(initialDate).toBeTruthy();
    expect(initialData).toBeTruthy();

    let firstFreshDate = "";
    let firstFreshData = "";
    await waitForCondition(
      async () => {
        const res = await fetch(`${baseUrl}/nextjs-compat/app-static-config-fetch-revalidate`);
        expect(res.status).toBe(200);
        const html = await res.text();
        firstFreshDate = extractTextById(html, "date") ?? "";
        firstFreshData = extractTextById(html, "random-data") ?? "";
        return firstFreshDate !== initialDate && firstFreshData !== initialData;
      },
      { timeoutMs: 5000 },
    );

    await waitForCondition(
      async () => {
        const res = await fetch(`${baseUrl}/nextjs-compat/app-static-config-fetch-revalidate`);
        expect(res.status).toBe(200);
        const html = await res.text();
        const nextDate = extractTextById(html, "date");
        const nextData = extractTextById(html, "random-data");
        return nextDate !== firstFreshDate && nextData !== firstFreshData;
      },
      { timeoutMs: 5000 },
    );
  });

  // Ported from Next.js: test/e2e/app-dir/app-static/app-static.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-static/app-static.test.ts
  it("does not cache generated static params when the page uses dynamic fetch data", async () => {
    const pathname = "/nextjs-compat/app-static-gen-params-dynamic/one";
    const initialRes = await fetch(`${baseUrl}${pathname}`);
    expect(initialRes.status).toBe(200);
    const initialHtml = await initialRes.text();
    expect(initialHtml).toContain("/nextjs-compat/app-static-gen-params-dynamic/[slug]");
    expect(extractTextById(initialHtml, "slug")).toBe("one");
    const initialData = extractTextById(initialHtml, "data");
    expect(initialData).toBeTruthy();

    for (let index = 0; index < 3; index++) {
      const res = await fetch(`${baseUrl}${pathname}`);
      expect(res.status).toBe(200);
      const data = extractTextById(await res.text(), "data");
      expect(data).toBeTruthy();
      expect(data).not.toBe(initialData);
    }
  });

  // Ported from Next.js: test/e2e/app-dir/app-static/app-static.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-static/app-static.test.ts
  it("caches lazy dynamic params for force-static App pages", async () => {
    const pathname = "/nextjs-compat/app-static-force-static/lazy";
    const first = await fetch(`${baseUrl}${pathname}`, {
      headers: {
        cookie: "app-static-dynamic=hidden",
        "x-app-static": "hidden",
      },
    });
    expect(first.status).toBe(200);
    const firstHtml = await first.text();
    expect(extractTextById(firstHtml, "id")).toBe("lazy");
    expect(firstHtml).toContain('<p id="headers">[]</p>');
    expect(firstHtml).toContain('<p id="cookies">[]</p>');
    const firstNow = extractTextById(firstHtml, "now");
    expect(firstNow).toBeTruthy();

    const second = await fetch(`${baseUrl}${pathname}`);
    expect(second.status).toBe(200);
    expect(extractTextById(await second.text(), "now")).toBe(firstNow);
  });

  // Ported from Next.js: test/e2e/app-dir/app-static/app-static.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-static/app-static.test.ts
  it("serves stale edge App page responses without waiting for regeneration", async () => {
    const pathname = "/nextjs-compat/app-static-stale-cache-serving-edge/app-page";
    const prime = await fetch(`${baseUrl}${pathname}`);
    expect(prime.status).toBe(200);
    await prime.text();

    await new Promise((resolve) => setTimeout(resolve, 1200));
    const started = Date.now();
    const stale = await fetch(`${baseUrl}${pathname}`);
    const html = await stale.text();
    const duration = Date.now() - started;
    expect(stale.status).toBe(200);
    expect(duration).toBeLessThan(500);
    const data = JSON.parse((extractTextById(html, "data") ?? "{}").replace(/&quot;/g, '"'));
    expect(data.data.count).toBeGreaterThan(0);
  });

  // Ported from Next.js: test/e2e/app-dir/navigation/navigation.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/navigation/navigation.test.ts
  //
  // Next.js route-level global CSS is scoped to the matched App Router route's
  // CSS chunks. A sibling route that imports `scroll-padding-top: 20px` must not
  // contribute CSS to this page; otherwise native hash scrolling lands exactly
  // 20px short, which is what the upstream navigation deploy-suite observed.
  it("keeps production route-level global CSS isolated between sibling hash routes", async () => {
    const noOffsetRes = await fetch(`${baseUrl}/nextjs-compat/hash-scroll-css-isolation`);
    expect(noOffsetRes.status).toBe(200);
    const noOffsetHtml = await noOffsetRes.text();
    const noOffsetCss = await getLinkedStylesheetText(baseUrl, noOffsetHtml);
    expect(noOffsetCss).not.toContain("scroll-padding-top");

    const offsetRes = await fetch(`${baseUrl}/nextjs-compat/hash-scroll-css-isolation-with-offset`);
    expect(offsetRes.status).toBe(200);
    const offsetHtml = await offsetRes.text();
    const offsetCss = await getLinkedStylesheetText(baseUrl, offsetHtml);
    expect(offsetCss).toContain("scroll-padding-top:20px");
  });

  it("keeps production route-level global CSS isolated for intercepted modal pages", async () => {
    // Direct feed visit: the modal page module is lazy, so its CSS must
    // not be emitted when the intercept is not active.
    const feedRes = await fetch(`${baseUrl}/feed`);
    expect(feedRes.status).toBe(200);
    const feedHtml = await feedRes.text();
    const feedLinkedCss = await getLinkedStylesheetText(baseUrl, feedHtml);
    expect(feedLinkedCss).not.toContain("scroll-padding-top");
    const feedInlineCss = getInlineStyleText(feedHtml);
    expect(feedInlineCss).not.toContain("scroll-padding-top");
  });

  it("emits intercepted modal CSS on RSC navigation from feed", async () => {
    // Positive direction for the lazy intercept-page load: navigating from
    // /feed to /photos/[id] fires the intercept, so the modal page module — and
    // therefore its `scroll-padding-top` CSS chunk — must be loaded and
    // referenced in the flight payload. Without this guard, a regression where
    // the lazy modal page fails to load its CSS would pass the negative test
    // above silently. Mirrors the dev-server intercept request shape.
    const res = await fetchRsc(baseUrl, "/photos/43", {
      headers: {
        Accept: "text/x-component",
        "X-Vinext-Interception-Context": "/feed",
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/x-component");

    const payload = await res.text();
    // Confirm the intercept actually fired before asserting on its CSS.
    expect(payload).toContain("photo-modal");

    const interceptCss = await fetchStylesheetText(baseUrl, getFlightStylesheetHrefs(payload));
    expect(interceptCss).toContain("scroll-padding-top:20px");
  });

  it("only accepts an _rsc value for the headers it was computed from", async () => {
    const interceptHeaders = createRscRequestHeaders({
      interceptionContext: "/feed",
      mountedSlotsHeader: "slot:modal:/feed",
      routerState: { pathAndSearch: "/feed", routeId: "route:/feed" },
    });
    const fingerprint = interceptHeaders.get(VINEXT_RSC_STATE_FINGERPRINT_HEADER)!;
    const interceptUrl = await createRscRequestUrl("/photos/43", interceptHeaders);
    const intercepted = await fetch(`${baseUrl}${interceptUrl}`, {
      headers: interceptHeaders,
      redirect: "manual",
    });
    expect(intercepted.status).toBe(200);
    expect(await intercepted.text()).toContain("photo-modal");

    // The same values moved into other headers select the stand-alone page.
    // Its payload must not be served under the intercepted request's URL.
    const shifted = await fetch(`${baseUrl}${interceptUrl}`, {
      headers: {
        Accept: "text/x-component",
        RSC: "1",
        "Next-Url": "0,/feed,0,slot:modal:/feed",
        "X-Vinext-Mounted-Slots": fingerprint,
      },
      redirect: "manual",
    });
    expect(shifted.status).toBe(307);
    await shifted.body?.cancel();

    const loadingShellUrl = await createRscRequestUrl(
      "/photos/43",
      createCanonicalLoadingShellRscRequestHeaders(),
    );
    const fullPrefetch = await fetch(`${baseUrl}${loadingShellUrl}`, {
      headers: {
        Accept: "text/x-component",
        RSC: "1",
        "Next-Router-Prefetch": "1",
        "Next-Router-Segment-Prefetch": "1",
        [VINEXT_RSC_STATE_FINGERPRINT_HEADER]: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
      },
      redirect: "manual",
    });
    expect(fullPrefetch.status).toBe(307);
    await fullPrefetch.body?.cancel();
  });

  // Ported from Next.js: test/e2e/app-dir/app-validation/validation.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/app-validation/validation.test.ts
  describe("Next.js RSC request validation", () => {
    // Next.js's own `_rsc` hashes (packages/next/src/shared/lib/router/utils/
    // cache-busting-search-param.ts) for a request that sends only a state tree.
    const nextCacheBustingInput = (stateTree: string) => `0,0,${stateTree},0`;
    const nextSha256Hash = (stateTree: string) =>
      createHash("sha256")
        .update(nextCacheBustingInput(stateTree))
        .digest()
        .subarray(0, 12)
        .toString("base64url");
    const nextLegacyHash = (stateTree: string) => {
      let hash = 5381;
      for (const char of nextCacheBustingInput(stateTree)) {
        hash = ((hash << 5) + hash + char.charCodeAt(0)) & 0xffffffff;
      }
      return (hash >>> 0).toString(36).slice(0, 5);
    };

    it("fails an RSC render whose router state tree is invalid", async () => {
      for (const [stateTree, status] of [
        [JSON.stringify(["", ""]), 500],
        [JSON.stringify(["", {}]), 200],
        [encodeURIComponent(JSON.stringify(["", { children: ["__PAGE__", {}] }])), 200],
        ["not json", 500],
        [encodeURIComponent(JSON.stringify(["", {}, null, null, null, "", "extra"])), 500],
      ] as const) {
        const headers = new Headers({ RSC: "1", "Next-Router-State-Tree": stateTree });
        const url = await createRscRequestUrl("/dynamic-test", headers);
        const res = await fetch(`${baseUrl}${url}`, { headers, redirect: "manual" });
        expect({ stateTree, status: res.status }).toEqual({ stateTree, status });
        await res.body?.cancel();
      }

      // vinext's client sends its own prefetch state in the same header.
      const prefetchHeaders = createRscRequestHeaders({
        includePrefetchHeader: false,
        prefetchRouterState: { pathAndSearch: "/", routeId: "route:/" },
      });
      const prefetchUrl = await createRscRequestUrl("/dynamic-test", prefetchHeaders);
      const prefetch = await fetch(`${baseUrl}${prefetchUrl}`, {
        headers: prefetchHeaders,
        redirect: "manual",
      });
      expect(prefetch.status).toBe(200);
      await prefetch.body?.cancel();
    });

    it("accepts the _rsc hashes a Next.js client computes", async () => {
      const stateTree = "%5B%22%22%2C%7B%7D%5D";
      for (const hash of [nextLegacyHash(stateTree), nextSha256Hash(stateTree)]) {
        const res = await fetch(`${baseUrl}/dynamic-test?_rsc=${hash}`, {
          headers: { RSC: "1", "Next-Router-State-Tree": stateTree },
          redirect: "manual",
        });
        expect(res.status).toBe(200);
        await res.body?.cancel();

        // Next.js's layout leaves out vinext's own selector headers, so it
        // doesn't cover a request that sends one.
        const withSlots = await fetch(`${baseUrl}/dynamic-test?_rsc=${hash}`, {
          headers: {
            RSC: "1",
            "Next-Router-State-Tree": stateTree,
            "X-Vinext-Mounted-Slots": "slot:modal:/",
          },
          redirect: "manual",
        });
        expect(withSlots.status).toBe(307);
        await withSlots.body?.cancel();
      }

      // A value with a `,` could be read in another position of Next.js's
      // layout, so its hash names more than one header set.
      const ambiguousTree = JSON.stringify(["", {}]);
      const ambiguous = await fetch(
        `${baseUrl}/dynamic-test?_rsc=${nextSha256Hash(ambiguousTree)}`,
        { headers: { RSC: "1", "Next-Router-State-Tree": ambiguousTree }, redirect: "manual" },
      );
      expect(ambiguous.status).toBe(307);
      await ambiguous.body?.cancel();
    });
  });

  it("does not reuse cached HTML across requests with different CSP nonces", async () => {
    const firstRes = await fetch(`${baseUrl}/revalidate-test?csp-nonce=first`);
    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get("cache-control")).toBe("no-store, must-revalidate");
    expect(firstRes.headers.get("content-security-policy")).toBe(
      "script-src 'nonce-first' 'strict-dynamic';",
    );
    const firstHtml = await firstRes.text();
    expect(firstHtml).toContain(
      '<script nonce="first">Object.assign(((self[Symbol.for("vinext.navigationRuntime")]',
    );

    const secondRes = await fetch(`${baseUrl}/revalidate-test?csp-nonce=second`);
    expect(secondRes.status).toBe(200);
    expect(secondRes.headers.get("cache-control")).toBe("no-store, must-revalidate");
    expect(secondRes.headers.get("content-security-policy")).toBe(
      "script-src 'nonce-second' 'strict-dynamic';",
    );
    const secondHtml = await secondRes.text();
    expect(secondHtml).toContain(
      '<script nonce="second">Object.assign(((self[Symbol.for("vinext.navigationRuntime")]',
    );
    expect(secondHtml).not.toContain('nonce="first"');
  });

  it("preloads rendered next/dynamic chunks with the CSP nonce", async () => {
    // Ported from Next.js: test/e2e/app-dir/next-dynamic-csp-nonce/next-dynamic-csp-nonce.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/next-dynamic-csp-nonce/next-dynamic-csp-nonce.test.ts
    const res = await fetch(`${baseUrl}/nextjs-compat/dynamic?csp-nonce=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(
      "script-src 'nonce-vinext-test-nonce' 'strict-dynamic';",
    );

    const html = await res.text();
    const dynamicScriptPreloads =
      html.match(
        /<link\b(?=[^>]*\brel="modulepreload")(?=[^>]*\bas="script")(?=[^>]*\bfetchpriority="low")(?=[^>]*\bhref="[^"]*\/_next\/static\/chunks\/[^"]*\.js")[^>]*>/gi,
      ) ?? [];

    expect(dynamicScriptPreloads.length).toBeGreaterThan(0);
    for (const tag of dynamicScriptPreloads) {
      expect(tag).toContain('nonce="vinext-test-nonce"');
    }
  });

  // Edge case: the next/dynamic() CALL SITE is a Server Component (no
  // "use client") that lazy-loads a client component. The sibling
  // /nextjs-compat/dynamic page only calls dynamic() from "use client" modules,
  // which render in the SSR pass where the script-nonce context is set — so it
  // does not cover this path.
  //
  // Next.js parity: <PreloadChunks> is a 'use client' component, so it renders
  // in the SSR pass and the preload links carry the nonce regardless of whether
  // the dynamic() call site is a Server or Client Component. vinext matches
  // this: DynamicPreloadChunks is ALSO a 'use client' component (see
  // shims/dynamic-preload-chunks.tsx), so it renders in the SSR pass — where
  // withScriptNonce installs the provider — and the nonce is applied even for a
  // Server-Component call site. This test guards exactly that. (Before that fix
  // it was rendered in the RSC environment, where useScriptNonce() returns
  // undefined and the nonce was dropped.)
  it("preloads next/dynamic chunks with the CSP nonce when the call site is a Server Component", async () => {
    const res = await fetch(`${baseUrl}/nextjs-compat/dynamic/rsc-imports-client?csp-nonce=1`);
    expect(res.status).toBe(200);
    // Sanity: middleware ran and applied the nonce-based CSP for this route.
    expect(res.headers.get("content-security-policy")).toBe(
      "script-src 'nonce-vinext-test-nonce' 'strict-dynamic';",
    );

    const html = await res.text();
    // Sanity: the dynamically-imported client widget actually rendered, so a
    // client chunk exists and a preload link is expected.
    expect(html).toContain("rsc-imports-client-widget");

    const dynamicScriptPreloads =
      html.match(
        /<link\b(?=[^>]*\brel="modulepreload")(?=[^>]*\bas="script")(?=[^>]*\bfetchpriority="low")(?=[^>]*\bhref="[^"]*\/_next\/static\/chunks\/[^"]*\.js")[^>]*>/gi,
      ) ?? [];

    // Parity expectation: a Server-Component call site must still emit a
    // nonce-bearing preload for the dynamically-loaded client chunk.
    expect(dynamicScriptPreloads.length).toBeGreaterThan(0);
    for (const tag of dynamicScriptPreloads) {
      expect(tag).toContain('nonce="vinext-test-nonce"');
    }
  });

  it("preloads next/dynamic CSS with the CSP nonce from a Server Component call site", async () => {
    // The dynamically-loaded client widget imports CSS. Next.js's <PreloadChunks>
    // preloads dynamic CSS server-side "to avoid flash of unstyled content", so
    // the stylesheet link must be emitted with the request nonce. React Float
    // renders the `precedence` prop as the `data-precedence` attribute.
    const res = await fetch(`${baseUrl}/nextjs-compat/dynamic/rsc-imports-client?csp-nonce=1`);
    expect(res.status).toBe(200);

    const html = await res.text();
    const dynamicStylesheets = (html.match(/<link\b[^>]*>/g) ?? []).filter(
      (tag) => /\brel="stylesheet"/.test(tag) && /\bdata-precedence="dynamic"/.test(tag),
    );

    expect(dynamicStylesheets.length).toBeGreaterThan(0);
    for (const tag of dynamicStylesheets) {
      expect(tag).toContain('nonce="vinext-test-nonce"');
      // The PR deliberately drops `as="style"` — `as` is only valid on
      // rel="preload" per the HTML spec, not on rel="stylesheet".
      expect(tag).not.toContain('as="style"');
      expect(tag).toMatch(/\bcrossorigin(?:="")?/i);
    }
  });

  // Both loader targets live in app-basic's `file:` test package, which pnpm
  // installs in the workspace-root store, OUTSIDE the Vite root.
  it.each([
    {
      // https://github.com/cloudflare/vinext/issues/3723: Vite keys an
      // out-of-root dynamic entry root-relative with `../` segments, so the
      // call site's loadableGenerated module ID must too.
      label: "a loader target outside the Vite root",
      route: "/nextjs-compat/dynamic/out-of-root-package",
      moduleSuffix: "/fake-css-module-lib/dynamic-banner.js",
      markerId: "out-of-root-dynamic-banner",
    },
    {
      // A dynamic() call site in a `transpilePackages` dependency is app code to
      // Next.js, so the library's own boundary gets its CSS linked too.
      label: "a dynamic() call site inside node_modules",
      route: "/nextjs-compat/dynamic/node-modules-call-site",
      moduleSuffix: "/fake-css-module-lib/hosted-banner.js",
      markerId: "node-modules-dynamic-banner",
    },
  ])("links next/dynamic CSS for $label", async ({ route, moduleSuffix, markerId }) => {
    const clientManifest = JSON.parse(
      fs.readFileSync(path.join(outDir, "client", ".vite", "manifest.json"), "utf8"),
    ) as Record<string, { file: string; css?: string[]; isDynamicEntry?: boolean }>;
    const bannerKey = Object.keys(clientManifest).find((key) => key.endsWith(moduleSuffix));
    // Sanity: the banner really is an out-of-root dynamic entry with its own CSS.
    expect(bannerKey).toMatch(/^\.\.\//);
    const bannerEntry = clientManifest[bannerKey!];
    expect(bannerEntry.isDynamicEntry).toBe(true);
    expect(bannerEntry.css?.length).toBeGreaterThan(0);

    const res = await fetch(`${baseUrl}${route}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`id="${markerId}"`);

    const linkTags = html.match(/<link\b[^>]*>/g) ?? [];
    const hrefOf = (tag: string) => /\bhref="([^"]+)"/.exec(tag)?.[1];
    const dynamicStylesheetHrefs = linkTags
      .filter((tag) => /\brel="stylesheet"/.test(tag) && /\bdata-precedence="dynamic"/.test(tag))
      .map(hrefOf);
    for (const cssFile of bannerEntry.css!) {
      expect(dynamicStylesheetHrefs).toContain(`/${cssFile}`);
    }
    const dynamicScriptPreloadHrefs = linkTags
      .filter((tag) => /\brel="modulepreload"/.test(tag) && /\bfetchpriority="low"/i.test(tag))
      .map(hrefOf);
    expect(dynamicScriptPreloadHrefs).toContain(`/${bannerEntry.file}`);
  });

  it.each([
    // No `loading`: in the App Router the component has no boundary of its own.
    ["rsc-imports-client", /<\/h1><p id="rsc-imports-client-widget">/],
    // With `loading`: the component is inside its own (resolved) boundary.
    ["rsc-imports-client-loading", /<\/h1><!--\$--><p id="rsc-imports-client-widget">/],
  ])(
    "renders a resolved next/dynamic component with CSS inline and keeps the stylesheet nonce (%s)",
    async (page, expectedMarkup) => {
      // A precedence stylesheet inside a Suspense boundary makes React outline it
      // (a `<!--$?-->` placeholder, content in a hidden segment after the shell)
      // even when the content is already resolved, so the dynamic stylesheet must
      // render outside the boundary. It must also render ahead of the content,
      // which links the same CSS without the nonce. Render twice so the lazy
      // import is resolved.
      const url = `${baseUrl}/nextjs-compat/dynamic/${page}?csp-nonce=1`;
      await (await fetch(url)).text();
      const res = await fetch(url);
      expect(res.status).toBe(200);

      const html = await res.text();
      expect(html).toMatch(expectedMarkup);
      const dynamicStylesheets = (html.match(/<link\b[^>]*>/g) ?? []).filter(
        (tag) => /\brel="stylesheet"/.test(tag) && /\bdata-precedence="dynamic"/.test(tag),
      );
      expect(dynamicStylesheets).toHaveLength(1);
      expect(dynamicStylesheets[0]).toContain('nonce="vinext-test-nonce"');
    },
  );

  it("leaves no text separator before a next/dynamic component without loading that follows text", async () => {
    // Render twice so the lazy import is resolved.
    await (await fetch(`${baseUrl}/nextjs-compat/dynamic/use-id`)).text();
    const res = await fetch(`${baseUrl}/nextjs-compat/dynamic/use-id`);
    expect(res.status).toBe(200);

    const html = await res.text();
    // Text right before the component, whose chunk is JS-only. With no boundary
    // of its own, its script preload links must not follow the text, or React
    // leaves a `<!-- -->` separator in their place, which Next.js doesn't emit.
    expect(html).toMatch(/<div>Index<p id="dynamic-use-id">/);
    // The component's script preload is still rendered (and hoisted). Client
    // file names are hash-only, so find the chunk through the build manifest.
    const clientManifest = JSON.parse(
      fs.readFileSync(path.join(outDir, "client", ".vite", "manifest.json"), "utf8"),
    ) as Record<string, { file: string }>;
    const useIdKey = Object.keys(clientManifest).find((key) => key.endsWith("/use-id-field.tsx"));
    expect(useIdKey).toBeDefined();
    const dynamicScriptPreloads = (html.match(/<link\b[^>]*>/g) ?? []).filter(
      (tag) =>
        /\brel="modulepreload"/.test(tag) &&
        /\bfetchpriority="low"/i.test(tag) &&
        tag.includes(`href="/${clientManifest[useIdKey!].file}"`),
    );
    expect(dynamicScriptPreloads).toHaveLength(1);
  });

  it("emits next/dynamic chunk preloads without a nonce when no CSP is set", async () => {
    // No ?csp-nonce → middleware applies no CSP header, so no nonce is threaded.
    // The preload optimization is independent of CSP: the links must still be
    // emitted, but must not carry a stray/empty nonce attribute.
    const res = await fetch(`${baseUrl}/nextjs-compat/dynamic`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBeNull();

    const html = await res.text();
    const dynamicScriptPreloads =
      html.match(
        /<link\b(?=[^>]*\brel="modulepreload")(?=[^>]*\bas="script")(?=[^>]*\bfetchpriority="low")(?=[^>]*\bhref="[^"]*\/_next\/static\/chunks\/[^"]*\.js")[^>]*>/gi,
      ) ?? [];

    expect(dynamicScriptPreloads.length).toBeGreaterThan(0);
    for (const tag of dynamicScriptPreloads) {
      expect(tag).not.toContain("nonce=");
    }
  });

  // Issue #3718: a production build renders dynamic() without a loading option
  // inline in the shell, with no Suspense boundary, for client and server
  // component call sites.
  it.each(["/nextjs-compat/dynamic/default", "/nextjs-compat/dynamic/default-server"])(
    "renders next/dynamic without loading inline in the shell (%s)",
    async (urlPath) => {
      const res = await fetch(`${baseUrl}${urlPath}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(
        '<div><div id="dynamic-component">This is a dynamically imported component</div></div>',
      );
      expect(html).not.toContain("<!--$?-->");
    },
  );

  it("does not emit a server preload for an ssr:false next/dynamic boundary", async () => {
    // Next.js parity (lazy-dynamic/loadable.tsx): <PreloadChunks> renders only on
    // the ssr:true path; an ssr:false boundary bails out to CSR and emits no
    // server-side preload.
    const res = await fetch(`${baseUrl}/nextjs-compat/dynamic/ssr-false-only?csp-nonce=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(
      "script-src 'nonce-vinext-test-nonce' 'strict-dynamic';",
    );

    const html = await res.text();
    // Positive sanity: the page actually rendered (otherwise the negative
    // assertion below could pass for the wrong reason — a blank/errored page).
    // Assert the visible text, not just the id, to also catch a structural-but-
    // empty render.
    expect(html).toContain("This is static content");

    // The DynamicPreloadChunks signature is rel="modulepreload" as="script"
    // fetchPriority="low" — route bootstrap uses modulepreload instead, so this
    // matches only dynamic-boundary preloads. Match the attribute name
    // case-INSENSITIVELY: React currently serializes the `fetchPriority` prop
    // verbatim (camelCase), but if it ever lowercased it to `fetchpriority` a
    // case-sensitive matcher would match nothing and this negative assertion
    // would pass vacuously even if a preload leaked.
    const dynamicScriptPreloads = (html.match(/<link\b[^>]*>/g) ?? []).filter(
      (tag) =>
        /\brel="modulepreload"/i.test(tag) &&
        /\bas="script"/i.test(tag) &&
        /\bfetchpriority="low"/i.test(tag),
    );
    expect(dynamicScriptPreloads).toEqual([]);
  });

  describe("with assetPrefix /cdn", () => {
    const fixtureRoot = useFixtureBuild(
      () => copyAppBasicFixture("vinext-app-dynamic-asset-prefix-"),
      (root) => addAppBasicNextConfigOptions(root, '\n  assetPrefix: "/cdn",'),
    );

    it("preloads rendered next/dynamic chunks with assetPrefix and the CSP nonce", async () => {
      const tmpBaseUrl = await startFixtureProdServer(path.join(fixtureRoot(), "dist"), {
        noCompression: true,
      });

      const res = await fetch(`${tmpBaseUrl}/nextjs-compat/dynamic?csp-nonce=1`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBe(
        "script-src 'nonce-vinext-test-nonce' 'strict-dynamic';",
      );

      const html = await res.text();
      // DynamicPreloadChunks marks its modulepreload with fetchPriority="low";
      // use that signal to avoid matching route bootstrap modulepreload links.
      const dynamicScriptPreloads = (html.match(/<link\b[^>]*>/g) ?? []).filter(
        (tag) =>
          /\bfetchpriority="low"/i.test(tag) &&
          tag.includes('nonce="vinext-test-nonce"') &&
          tag.includes("/_next/static/chunks/"),
      );

      expect(dynamicScriptPreloads.length).toBeGreaterThan(0);
      for (const tag of dynamicScriptPreloads) {
        expect(tag).toMatch(/\bhref="\/cdn\/_next\/static\/chunks\/[^"]+\.js"/);
        expect(tag).toMatch(/\bcrossorigin/i);
      }
    });
  });

  describe.each([
    { label: "anonymous fallback", configuredCrossOrigin: undefined, expectedCrossOrigin: "" },
    {
      label: "configured credentials",
      configuredCrossOrigin: "use-credentials",
      expectedCrossOrigin: "use-credentials",
    },
  ])(
    "with absolute assetPrefix ($label)",
    ({ label, configuredCrossOrigin, expectedCrossOrigin }) => {
      const fixtureRoot = useFixtureBuild(
        () => copyAppBasicFixture("vinext-app-dynamic-absolute-asset-prefix-"),
        (root) =>
          addAppBasicNextConfigOptions(
            root,
            '\n  assetPrefix: "https://cdn.example.com",' +
              (configuredCrossOrigin ? `\n  crossOrigin: "${configuredCrossOrigin}",` : ""),
          ),
      );

      it(`applies ${label} to vinext-managed App Router assets with absolute assetPrefix`, async () => {
        // Ported from Next.js: test/e2e/app-dir/app-config-crossorigin/index.test.ts
        // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-config-crossorigin/index.test.ts
        const tmpBaseUrl = await startFixtureProdServer(path.join(fixtureRoot(), "dist"), {
          noCompression: true,
        });

        const res = await fetch(`${tmpBaseUrl}/nextjs-compat/dynamic?csp-nonce=1`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-security-policy")).toBe(
          "script-src 'nonce-vinext-test-nonce' 'strict-dynamic';",
        );

        const html = await res.text();
        const lowPriorityScriptPreloads = (page: string) =>
          (page.match(/<link\b[^>]*>/g) ?? []).filter(
            (tag) =>
              /\bfetchpriority="low"/i.test(tag) &&
              tag.includes("https://cdn.example.com/_next/static/chunks/"),
          );
        const dynamicScriptPreloads = lowPriorityScriptPreloads(html);

        // next/dynamic's links, and client references' hints, which leave `as` out.
        expect(dynamicScriptPreloads.filter((tag) => tag.includes('as="script"'))).not.toEqual([]);
        expect(dynamicScriptPreloads.filter((tag) => !tag.includes('as="script"'))).not.toEqual([]);
        for (const tag of dynamicScriptPreloads) {
          expect(tag).toMatch(
            /\bhref="https:\/\/cdn\.example\.com\/_next\/static\/chunks\/[^"]+\.js"/,
          );
          expect(tag).toContain('nonce="vinext-test-nonce"');
          expect(tag).toContain(`crossorigin="${expectedCrossOrigin}"`);
        }

        // Without a nonce too.
        const unnoncedHtml = await (await fetch(`${tmpBaseUrl}/nextjs-compat/dynamic`)).text();
        const unnoncedScriptPreloads = lowPriorityScriptPreloads(unnoncedHtml);
        expect(unnoncedScriptPreloads.length).toBe(dynamicScriptPreloads.length);
        for (const tag of unnoncedScriptPreloads) {
          expect(tag).not.toContain("nonce=");
          expect(tag).toContain(`crossorigin="${expectedCrossOrigin}"`);
        }

        // Client-reference stylesheets keep plugin-rsc's crossOrigin. This
        // parity port covers the scripts and next/dynamic assets.
        const cdnAssetScripts = (html.match(/<script\b[^>]*>/g) ?? []).filter((tag) =>
          tag.includes('src="https://cdn.example.com/_next/static/'),
        );
        expect(cdnAssetScripts.length).toBeGreaterThan(0);
        for (const tag of cdnAssetScripts) {
          expect(tag).toContain(`crossorigin="${expectedCrossOrigin}"`);
        }

        const bootstrapSrc = /\bsrc="([^"]+)"/.exec(cdnAssetScripts[0])?.[1];
        expect(bootstrapSrc).toBeTruthy();
        const bootstrapPreloads = (html.match(/<link\b[^>]*>/g) ?? []).filter(
          (tag) =>
            /\brel="modulepreload"/i.test(tag) && tag.includes('href="' + bootstrapSrc + '"'),
        );
        expect(bootstrapPreloads.length).toBeGreaterThan(0);
        for (const tag of bootstrapPreloads) {
          expect(tag).toContain(`crossorigin="${expectedCrossOrigin}"`);
        }

        // The error document's bootstrap script too.
        const errorRes = await fetch(`${tmpBaseUrl}/error-server-test`);
        expect(errorRes.status).toBe(500);
        const errorHtml = await errorRes.text();
        expect(errorHtml).toContain('<html id="__next_error__"');
        const errorBootstrap = (errorHtml.match(/<script\b[^>]*>/gi) ?? []).find((tag) =>
          tag.includes('id="_R_"'),
        );
        expect(errorBootstrap).toContain('src="https://cdn.example.com/_next/static/');
        expect(errorBootstrap).toContain(`crossorigin="${expectedCrossOrigin}"`);

        const cssRes = await fetch(
          `${tmpBaseUrl}/nextjs-compat/dynamic/rsc-imports-client?csp-nonce=1`,
        );
        expect(cssRes.status).toBe(200);
        const cssHtml = await cssRes.text();
        expect(cssHtml).toContain("rsc-imports-client-widget");
        const dynamicStylesheets = (cssHtml.match(/<link\b[^>]*>/g) ?? []).filter(
          (tag) =>
            /\brel="stylesheet"/i.test(tag) &&
            /\bdata-precedence="dynamic"/i.test(tag) &&
            tag.includes("https://cdn.example.com/_next/static/"),
        );

        expect(dynamicStylesheets.length).toBeGreaterThan(0);
        for (const tag of dynamicStylesheets) {
          expect(tag).toContain('nonce="vinext-test-nonce"');
          expect(tag).not.toContain('as="style"');
          expect(tag).toContain(`crossorigin="${expectedCrossOrigin}"`);
        }

        // Anonymous when unset, unlike Next.js: Vite's preload helper links a
        // lazily imported component's stylesheet as anonymous, which would
        // fail the CORS check on a no-cors copy the browser cached.
        const bannerHtml = await (await fetch(`${tmpBaseUrl}/cookie-notice-chunks`)).text();
        expect(bannerHtml).toContain('data-testid="consent-banner"');
        const clientStylesheets = (bannerHtml.match(/<link\b[^>]*>/g) ?? []).filter(
          (tag) =>
            /\brel="stylesheet"/.test(tag) &&
            tag.includes('data-precedence="vite-rsc/client-reference"'),
        );
        expect(clientStylesheets).not.toEqual([]);
        for (const tag of clientStylesheets) {
          expect(tag).toContain(`crossorigin="${expectedCrossOrigin}"`);
        }
      });
    },
  );

  it("does not collapse encoded slashes onto nested routes in production", async () => {
    const encodedRes = await fetch(`${baseUrl}/headers%2Foverride-from-middleware`);
    expect(encodedRes.status).toBe(404);
    expect(encodedRes.headers.get("e2e-headers")).not.toBe("middleware");

    const nestedRes = await fetch(`${baseUrl}/headers/override-from-middleware`);
    expect(nestedRes.status).toBe(200);
    expect(nestedRes.headers.get("e2e-headers")).toBe("middleware");
  });

  // Regression test for issue 1487 — App Router page-segment `revalidate`
  // should produce a stable cached response. Two requests inside the
  // revalidate window must return identical HTML bytes (same Date.now()
  // embedded), not re-render on every request. /revalidate-test exports
  // `revalidate = 60` and renders Date.now() into the HTML.
  it("export const revalidate: second request inside the cache window is a HIT with identical HTML", async () => {
    const res1 = await fetch(`${baseUrl}/revalidate-test`);
    expect(res1.status).toBe(200);
    const html1 = await res1.text();
    const ts1 = html1.match(/data-testid="timestamp">(?:<!--[^>]*-->)*\s*(\d+)\s*</)?.[1];
    expect(ts1).toBeTruthy();

    const res2 = await fetch(`${baseUrl}/revalidate-test`);
    expect(res2.status).toBe(200);
    const html2 = await res2.text();
    const ts2 = html2.match(/data-testid="timestamp">(?:<!--[^>]*-->)*\s*(\d+)\s*</)?.[1];

    // The HIT response must return the same timestamp baked into the HTML on
    // the MISS render. If vinext re-renders on every request, ts2 will be a
    // fresher Date.now() than ts1.
    expect(res2.headers.get("x-vinext-cache")).toBe("HIT");
    expect(ts2).toBe(ts1);
  });

  // Regression test for issue 1487 — App Router page-segment `revalidate = Infinity`
  // (and `revalidate = false`) should produce a stable cached response. Two
  // requests must return identical HTML bytes; the first MISS render writes
  // to the cache and the second is a HIT. This was historically broken
  // because `resolveAppPageCacheControl` rejected non-finite revalidate
  // intervals, so indefinite-cache pages re-rendered on every request.
  it("export const revalidate = Infinity: second request is a HIT with identical HTML", async () => {
    const res1 = await fetch(`${baseUrl}/revalidate-infinity-test`);
    expect(res1.status).toBe(200);
    const html1 = await res1.text();
    const ts1 = html1.match(/data-testid="timestamp">(?:<!--[^>]*-->)*\s*(\d+)\s*</)?.[1];
    expect(ts1).toBeTruthy();

    const res2 = await fetch(`${baseUrl}/revalidate-infinity-test`);
    expect(res2.status).toBe(200);
    const html2 = await res2.text();
    const ts2 = html2.match(/data-testid="timestamp">(?:<!--[^>]*-->)*\s*(\d+)\s*</)?.[1];

    expect(res2.headers.get("x-vinext-cache")).toBe("HIT");
    expect(ts2).toBe(ts1);
  });

  // Next.js copies every non-empty middleware response header onto the
  // request, replacing what the client sent. Confirmed against Next.js 16.2.7.
  it("copies middleware response headers onto App and Pages requests in production", async () => {
    const init = { headers: { "x-viewer-role": "staff", "x-empty-from-middleware": "client" } };

    const appPage = await (await fetch(`${baseUrl}/header-response-merge`, init)).text();
    expect(appPage).toContain('id="viewer-role">visitor<');
    expect(appPage).toContain('id="empty">client<');
    expect(appPage).toContain(
      'id="set-cookie">merged-cookie=1; Path=/, merged-cookie-2=2; Path=/<',
    );

    const appRoute = await fetch(`${baseUrl}/api/header-response-merge?override`, init);
    await expect(appRoute.json()).resolves.toEqual({
      viewerRole: "visitor",
      empty: "client",
      setCookie: "merged-cookie=1; Path=/, merged-cookie-2=2; Path=/",
      headersApiViewerRole: "visitor",
    });

    const pagesPage = await (await fetch(`${baseUrl}/pages-header-response-merge`, init)).text();
    expect(pagesPage).toContain('id="viewer-role">visitor<');
    expect(pagesPage).toContain('id="empty">client<');

    const pagesApi = await fetch(`${baseUrl}/api/pages-header-response-merge`, init);
    await expect(pagesApi.json()).resolves.toEqual({
      viewerRole: "visitor",
      empty: "client",
      setCookie: ["merged-cookie=1; Path=/", "merged-cookie-2=2; Path=/"],
    });
  });

  it("keeps a hybrid Pages getServerSideProps redirect's 307 over middleware's status", async () => {
    const res = await fetch(`${baseUrl}/middleware-rewrite-status-gssp-redirect`, {
      redirect: "manual",
    });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/about");
  });

  it("applies middleware request header overrides before App->Pages fallback rendering in production", async () => {
    const res = await fetch(`${baseUrl}/pages-header-override-delete`, {
      headers: {
        authorization: "Bearer secret",
        cookie: "a=1; b=2",
      },
    });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Pages Header Override Delete");
    expect(html).toContain('<p id="authorization"></p>');
    expect(html).toContain('<p id="cookie"></p>');
    expect(html).toContain('id="middleware-header">hello-from-middleware<');
    expect(html).toContain('"authorization":null');
    expect(html).toContain('"cookie":null');
  });

  it("lets a concrete Pages data route win a middleware rewrite over an App catch-all", async () => {
    // Next.js merges Pages and App matchers before applying dynamic-route
    // precedence, so this concrete Pages route wins over app/docs/[...slug].
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/route-matcher-managers/default-route-matcher-manager.ts
    const buildId = fs.readFileSync(path.join(outDir, "server", "BUILD_ID"), "utf8").trim();
    const res = await fetch(`${baseUrl}/_next/data/${buildId}/pages-data-rewrite-source.json`, {
      headers: { "x-nextjs-data": "1" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-nextjs-rewrite")).toBe("/docs/pages-data-rewrite-target");
    expect(res.headers.get("cache-control")).toContain("private");
    expect(res.headers.getSetCookie()).toEqual([
      "pages-rewrite-session=middleware; Path=/",
      "pages-rewrite-session=gssp; Path=/",
    ]);
    expect(await res.json()).toEqual({
      pageProps: { message: "concrete Pages GSSP" },
      __N_SSP: true,
    });
  });

  it.each([
    {
      name: "an App page continued with NextResponse.next()",
      pathname: "/about?mw-mirror-request-headers",
      status: 200,
      marker: "About",
    },
    {
      name: "an App page as RSC",
      pathname: "/about?_rsc&mw-mirror-request-headers",
      rsc: true,
      status: 200,
      marker: "About",
    },
    {
      name: "an App route handler reached by NextResponse.rewrite()",
      pathname: "/about?mw-mirror-request-headers=/api/hello",
      status: 200,
      marker: "Hello from App Router API",
    },
    {
      name: "a Pages page reached by NextResponse.rewrite()",
      pathname: "/about?mw-mirror-request-headers=/old-school",
      status: 200,
      marker: "Old School Pages Directory",
    },
    {
      name: "a middleware redirect",
      pathname: "/about?mw-mirror-request-headers=redirect",
      status: 307,
      location: "/about",
    },
    {
      name: "a middleware response",
      pathname: "/about?mw-mirror-request-headers=response",
      status: 403,
      marker: "blocked by middleware",
    },
  ])(
    "keeps middleware's copied request framing headers off $name",
    async ({ pathname, rsc, status, marker, location }) => {
      // Next.js drops these from middleware's response headers
      // (`ipcForbiddenHeaders` plus `content-length` in resolve-routes.ts),
      // so a request body's length can't frame the response.
      const body = "xxxxx";
      const res = await rawHttpRequest(new URL(pathname, baseUrl), {
        method: "GET",
        agent: false,
        headers: {
          "content-length": String(body.length),
          "content-encoding": "br",
          "keep-alive": "timeout=1",
          ...(rsc ? { rsc: "1" } : {}),
        },
        body,
      });

      expect(res.status).toBe(status);
      if (rsc) expect(res.headers["content-type"]).toContain("text/x-component");
      expect(res.headers.location).toBe(location);
      expect(res.headers["x-mw-mirrored"]).toBe("1");
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(res.headers["keep-alive"]).not.toBe("timeout=1");
      expect(res.headers["content-length"]).not.toBe(String(body.length));
      expect(res.body.toString()).toContain(marker ?? "");
    },
  );

  it("serves Pages Router edge API ImageResponse routes in hybrid production", async () => {
    // Ported from Next.js: test/e2e/og-api/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/og-api/index.test.ts
    const res = await fetch(`${baseUrl}/api/pages-og`);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/png");
    expect(res.headers.get("x-mw-ran")).toBe("true");
    expect((await res.blob()).size).toBeGreaterThan(0);
  });

  it("supports res.appendHeader in Pages API routes after middleware cookies in hybrid production", async () => {
    const res = await fetch(`${baseUrl}/api/pages-append-header`);

    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual(["mw=1; Path=/", "h=1; Path=/"]);
    expect(res.headers.get("x-multi")).toBe("a, b");
    await expect(res.json()).resolves.toEqual({
      ok: true,
      multi: ["a", "b"],
      headersMulti: ["a", "b"],
    });
  });

  it("serves dynamic routes", async () => {
    const res = await fetch(`${baseUrl}/blog/test-post`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("test-post");
  });

  it("serves nested layouts", async () => {
    const res = await fetch(`${baseUrl}/dashboard`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("dashboard-layout");
  });

  it("returns RSC stream for RSC requests", async () => {
    const res = await fetchRsc(baseUrl, "/about");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/x-component");
  });

  it("does not cache an RSC render whose client disconnected before it read cookies", async () => {
    const session = `user-${randomUUID()}`;
    const abandoned = await abandonAfterResponseHeaders(
      new URL("/late-cookie-read?_rsc", baseUrl),
      {
        RSC: "1",
        Cookie: `session=${session}`,
      },
    );
    expect(abandoned["content-type"]).toContain("text/x-component");

    // The page reads cookies 300 ms into the render, which keeps running
    // after the client has gone. Give it time to finish before checking
    // whether its payload was stored.
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const anonymous = await fetchRsc(baseUrl, "/late-cookie-read");
    expect(anonymous.status).toBe(200);
    const body = await anonymous.text();
    expect(anonymous.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(anonymous.headers.get("cache-control")).toBe("no-store, must-revalidate");
    expect(body).not.toContain(session);
    expect(body).toContain("guest");
  });

  // Like Next.js, the miss renders the root not-found inside the root layout
  // only, so the segment's layout, which reads cookies behind Suspense, never
  // runs.
  it("never caches a generated-param miss's not-found document", async () => {
    const session = `user-${randomUUID()}`;
    const res = await fetch(`${baseUrl}/late-cookie-layout/handbook/${randomUUID()}`, {
      headers: { Cookie: `session=${session}` },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    const html = await res.text();
    expect(html).toContain("404 - Page Not Found");
    expect(html).not.toContain(session);
  });

  it("never caches the error document of a page that throws", async () => {
    const session = `user-${randomUUID()}`;
    const res = await fetch(`${baseUrl}/late-cookie-layout/throws`, {
      headers: { Cookie: `session=${session}` },
    });
    expect(res.status).toBe(500);
    expect(res.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    // The document carries the failed render's payload, the late layout's included.
    const html = await res.text();
    expect(html).toContain('id="__next_error__"');
    expect(html).toContain(session);
  });

  it("never caches an intercepted navigation's RSC payload", async () => {
    const session = `user-${randomUUID()}`;
    const res = await fetch(`${baseUrl}/late-cookie-layout/photo/1.rsc`, {
      headers: {
        Accept: "text/x-component",
        Cookie: `session=${session}`,
        RSC: "1",
        "X-Vinext-Interception-Context": "/late-cookie-layout/feed",
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    const payload = await res.text();
    expect(payload).toContain("late-cookie-layout-photo-modal");
    expect(payload).toContain(session);
  });

  it("sends Next.js's never-cache policy on every Server Action response", async () => {
    const actionCacheControl = "no-cache, no-store, max-age=0, must-revalidate";
    const html = await (await fetch(`${baseUrl}/action-cache-control`)).text();
    const actionIds = [...html.matchAll(/name="\$ACTION_ID_([^"]+)"/g)].map((match) => match[1]);
    const actionId = (name: string): string => {
      const id = actionIds.find((candidate) => candidate.endsWith(`#${name}`));
      if (!id) throw new Error(`action-cache-control did not render ${name}`);
      return id;
    };
    const fetchAction = (pathname: string, id: string) =>
      fetch(`${baseUrl}${pathname}`, {
        method: "POST",
        headers: {
          Accept: "text/x-component",
          "Content-Type": "text/plain;charset=UTF-8",
          "Next-Action": id,
          Origin: baseUrl,
        },
        body: "[]",
        redirect: "manual",
      });
    const submitForm = (pathname: string, id: string) => {
      const form = new FormData();
      form.append(`$ACTION_ID_${id}`, "");
      return fetch(`${baseUrl}${pathname}`, {
        method: "POST",
        headers: { Origin: baseUrl },
        body: form,
        redirect: "manual",
      });
    };

    // The middleware and next.config policies the cases below must not keep.
    const middlewarePage = await fetch(`${baseUrl}/action-cache-control?middleware-cache-control`);
    expect(middlewarePage.headers.get("cache-control")).toBe("public, max-age=60");
    const configPage = await fetch(`${baseUrl}/action-cache-control/config-policy`);
    expect(configPage.headers.get("cache-control")).toBe("public, s-maxage=300");

    const cases: Array<[string, Promise<Response>, number]> = [
      ["fetch action", fetchAction("/action-cache-control", actionId("setTheme")), 200],
      ["failed fetch action", fetchAction("/action-cache-control", actionId("failAction")), 500],
      ["unknown action", fetchAction("/action-cache-control", "0123456789ab#missing"), 409],
      // A next.config rule or middleware policy for the page doesn't replace it.
      [
        "fetch action on a config policy path",
        fetchAction("/action-cache-control/config-policy", actionId("setTheme")),
        200,
      ],
      [
        "fetch action under a middleware policy",
        fetchAction("/action-cache-control?middleware-cache-control", actionId("setTheme")),
        200,
      ],
      // Nor does middleware's x-action-redirect make it pass as a streamed redirect.
      [
        "fetch action under a middleware redirect header",
        fetchAction(
          "/action-cache-control?middleware-cache-control&middleware-action-redirect",
          actionId("setTheme"),
        ),
        200,
      ],
      ["form action", submitForm("/action-cache-control", actionId("setTheme")), 200],
      ["failed form action", submitForm("/action-cache-control", actionId("failAction")), 500],
      [
        "form action on a config policy path",
        submitForm("/action-cache-control/config-policy", actionId("setTheme")),
        200,
      ],
      [
        "form action redirect",
        submitForm("/action-cache-control", actionId("redirectToConfigPolicy")),
        303,
      ],
    ];
    for (const [label, pending, status] of cases) {
      const res = await pending;
      await res.body?.cancel();
      expect({ label, status: res.status, cacheControl: res.headers.get("cache-control") }).toEqual(
        { label, status, cacheControl: actionCacheControl },
      );
    }

    // A fetch action's redirect streams its target's render, which keeps the
    // target's policy, as in Next.js.
    const redirected = await fetchAction(
      "/action-cache-control",
      actionId("redirectToConfigPolicy"),
    );
    expect(redirected.status).toBe(200);
    expect(redirected.headers.get("x-action-redirect")).toBe("/action-cache-control/config-policy");
    expect(redirected.headers.get("cache-control")).toBe("public, s-maxage=300");
    expect(await redirected.text()).toContain("action-cache-control-config-policy");

    // So does one from an action forwarded to a page that owns it.
    const forwarded = await fetchAction(
      "/action-cache-control/no-actions",
      actionId("redirectToConfigPolicy"),
    );
    expect(forwarded.headers.get("x-action-redirect")).toBe("/action-cache-control/config-policy");
    expect(forwarded.headers.get("cache-control")).toBe("public, s-maxage=300");
    expect(await forwarded.text()).toContain("action-cache-control-config-policy");
  });

  it("sends a config cookie once on a fetch action redirect without a Flight body", async () => {
    const ownerPathname = "/action-cache-control/config-cookie";
    const html = await (await fetch(`${baseUrl}${ownerPathname}`)).text();
    const actionIds = [...html.matchAll(/name="\$ACTION_ID_([^"]+)"/g)].map((match) => match[1]);
    const targets: Array<[string, string]> = [
      ["redirectExternally", "https://example.com/action-redirect"],
      ["redirectToRouteHandler", "/api/hello"],
    ];
    // The no-actions child page forwards the action to its owner. One config
    // rule matches both paths, so neither may add the cookie a second time.
    for (const pathname of [ownerPathname, `${ownerPathname}/no-actions`]) {
      for (const [name, target] of targets) {
        const id = actionIds.find((candidate) => candidate.endsWith(`#${name}`));
        expect(id, name).toBeDefined();
        const res = await fetch(`${baseUrl}${pathname}`, {
          method: "POST",
          headers: {
            Accept: "text/x-component",
            "Content-Type": "text/plain;charset=UTF-8",
            "Next-Action": id!,
            Origin: baseUrl,
          },
          body: "[]",
          redirect: "manual",
        });
        expect({
          pathname,
          name,
          status: res.status,
          redirect: res.headers.get("x-action-redirect"),
          cookies: res.headers.getSetCookie(),
          body: await res.text(),
        }).toEqual({
          pathname,
          name,
          status: 200,
          redirect: target,
          cookies: ["config-cookie=1; Path=/"],
          body: "",
        });
      }
    }
  });

  it("redirects header-only RSC requests at canonical page URLs to cache-separated Flight URLs", async () => {
    const res = await fetch(`${baseUrl}/about`, {
      headers: { Accept: "text/x-component", RSC: "1" },
      redirect: "manual",
    });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("/about?_rsc");

    const followedRes = await fetch(`${baseUrl}${res.headers.get("location")}`, {
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    expect(followedRes.status).toBe(200);
    expect(followedRes.headers.get("content-type")).toContain("text/x-component");
  });

  it("serves route handlers (GET /api/hello)", async () => {
    const res = await fetch(`${baseUrl}/api/hello`);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toHaveProperty("message");
  });

  // Node's fetch() decodes a gzip body but keeps the upstream Content-Length
  // and Content-Encoding. Next.js's sendResponse drops both (and
  // Transfer-Encoding) from a route handler's Response and frames the body
  // itself, so a returned fetch Response reaches the client decoded.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/send-response.ts
  it("sends a route handler's returned gzip fetch Response decoded, including fetch cache hits", async () => {
    const upstream = await startGzipUpstream();
    try {
      const key = randomUUID();
      for (const [cache, expectedUpstreamHits] of [
        ["no-store", 1],
        ["force-cache", 1],
        // The fetch cache entry replays without another upstream request.
        ["force-cache", 0],
      ] as const) {
        const upstreamPath = `/payload?key=${key}-${cache}`;
        const upstreamHitsBefore = upstream.hits(upstreamPath);
        const res = await fetch(
          `${baseUrl}/api/forwarded-fetch?port=${upstream.port}&cache=${cache}&key=${key}-${cache}`,
          { headers: { "Accept-Encoding": "identity" } },
        );

        expect(res.status).toBe(200);
        expect(res.headers.get("content-encoding")).toBeNull();
        expect(res.headers.get("content-length") ?? String(upstream.body.length)).toBe(
          String(upstream.body.length),
        );
        await expect(res.text()).resolves.toBe(upstream.body);
        expect(upstream.hits(upstreamPath) - upstreamHitsBefore).toBe(expectedUpstreamHits);
      }
    } finally {
      await upstream.close();
    }
  });

  it("does not treat a route handler's reflected static-file header as a framework signal", async () => {
    const direct = await fetch(`${baseUrl}/internal-header-secret.txt`);
    expect(direct.status).toBe(403);
    await expect(direct.text()).resolves.toBe("blocked by middleware");

    const reflected = await fetch(`${baseUrl}/api/reflect-static-file-header`, {
      headers: { "x-vinext-static-file": "/internal-header-secret.txt" },
    });
    expect(reflected.status).toBe(200);
    expect(reflected.headers.get("x-vinext-static-file")).toBe("/internal-header-secret.txt");
    expect(reflected.headers.get("vary")).toContain("RSC");
    await expect(reflected.text()).resolves.toBe("route handler body");

    const collision = await fetch(`${baseUrl}/static-file-header-collision.txt`);
    expect(collision.status).toBe(200);
    expect(collision.headers.get("x-vinext-static-file")).toBe("/internal-header-secret.txt");
    await expect(collision.text()).resolves.toBe("STATIC_FILE_HEADER_COLLISION_SAFE\n");
  });

  it("preserves config Link headers alongside React preload links", async () => {
    const res = await fetch(`${baseUrl}/config-link-preload`);
    const link = res.headers.get("link") ?? "";

    expect(res.status).toBe(200);
    expect(link).toContain('</llms.txt>; rel="describedby"; type="text/plain"');
    expect(link).not.toContain("</superseded>");
    expect(link).toContain("</agent-test.woff2>");
    expect(link).toContain("rel=preload");
  });

  it("keeps middleware Link precedence while preserving React preload links", async () => {
    const res = await fetch(`${baseUrl}/config-link-preload?middleware-link=1`);
    const link = res.headers.get("link") ?? "";

    expect(res.status).toBe(200);
    expect(link).toContain('</middleware.css>; rel="preload"; as="style"');
    expect(link).toContain("</agent-test.woff2>");
    expect(link).not.toContain("</llms.txt>");
    expect(link).not.toContain("</superseded>");
  });

  it("routes unmatched API paths through fallback rewrites to App route handlers", async () => {
    const res = await fetch(
      `${baseUrl}/api/pages-fallback-to-app/session/login?client=vinext&mw-auth`,
      {
        headers: { "x-api-fallback-handoff": "preserved" },
      },
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      body: null,
      cookie: "mw-api-fallback-user=1",
      header: "preserved",
      pathname: "/api/pages-fallback-to-app/session/login",
      query: { client: "vinext", from: "fallback", "mw-auth": "" },
      slugs: ["session", "login"],
    });
  });

  // Ported from Next.js: test/e2e/app-dir/app-static/app-static.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/app-static/app-static.test.ts
  it("lets route handlers synchronously catch updateTag errors without crashing", async () => {
    const res = await fetch(`${baseUrl}/nextjs-compat/api/update-tag-error`);
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining("updateTag can only be called from within a Server Action"),
    });

    const healthRes = await fetch(`${baseUrl}/api/hello`);
    expect(healthRes.status).toBe(200);
  });

  // Like Next.js, a trailing-slash Route Handler request is redirected before
  // middleware runs, so middleware only sees the canonical pathname.
  it("redirects a trailing-slash route handler request before middleware", async () => {
    const res = await fetch(`${baseUrl}/api/header-override-delete/?a=1`, { redirect: "manual" });

    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/api/header-override-delete?a=1");
    expect(res.headers.get("x-mw-ran")).toBeNull();

    // Following the redirect reaches middleware's exact-pathname branch.
    const followed = await fetch(`${baseUrl}/api/header-override-delete/`);
    expect(followed.status).toBe(200);
    expect(followed.url).toBe(`${baseUrl}/api/header-override-delete`);
    await expect(followed.json()).resolves.toMatchObject({
      requestMiddlewareHeader: "hello-from-middleware",
    });
  });

  it("returns 404 for nonexistent routes", async () => {
    const res = await fetch(`${baseUrl}/no-such-page`);
    expect(res.status).toBe(404);
  });

  // Ported from Next.js: test/e2e/app-dir/not-found-non-document-dynamic
  // (router-server.ts answers with `isNonHtmlSecFetchDest()`, Next.js 16.5).
  it("returns a plain-text 404 for subresource requests to unmatched routes", async () => {
    for (const dest of ["image", "font", "manifest", "script", "style"]) {
      for (const method of ["GET", "HEAD"]) {
        // A next.config rule sets a public Cache-Control on this path.
        const res = await fetch(`${baseUrl}/subresource-404/missing.png`, {
          method,
          headers: { "sec-fetch-dest": dest },
        });
        expect(res.status, `${method} ${dest}`).toBe(404);
        expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        expect(res.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(await res.text()).toBe(method === "GET" ? "Not Found" : "");
      }
    }

    // Documents, frames and fetch() requests still get the not-found page.
    for (const dest of ["document", "iframe", "empty"]) {
      const res = await fetch(`${baseUrl}/does-not-exist`, { headers: { "sec-fetch-dest": dest } });
      expect(res.status, dest).toBe(404);
      expect(await res.text()).toContain("404 - Page Not Found");
    }

    // As in Next.js, the request headers middleware leaves decide.
    const added = await fetch(`${baseUrl}/subresource-404/mw-add-dest.png`);
    expect(added.status).toBe(404);
    expect(added.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await added.text()).toBe("Not Found");
    const deleted = await fetch(`${baseUrl}/subresource-404/mw-delete-dest.png`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(deleted.status).toBe(404);
    expect(await deleted.text()).toContain("404 - Page Not Found");
    // As in Next.js's 404 case, the status and content type win over a
    // middleware next() status and headers; its other headers stay.
    const overridden = await fetch(`${baseUrl}/subresource-404/mw-status.png`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(overridden.status).toBe(404);
    expect(overridden.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(overridden.headers.get("x-subresource-mw")).toBe("1");
    expect(await overridden.text()).toBe("Not Found");

    // Next.js routes a dynamicParams = false rejection on to the same 404
    // case (NoFallbackError). Here fallback rewrites remain, so routing
    // resumes past the rejected page and route handler before the miss.
    for (const pathname of [
      "/encoded-parity/static/unlisted",
      "/metadata-static-params/unlisted-draft/data",
    ]) {
      const rejected = await fetch(`${baseUrl}${pathname}`, {
        headers: { "sec-fetch-dest": "image" },
      });
      expect(rejected.status, pathname).toBe(404);
      expect(rejected.headers.get("content-type"), pathname).toBe("text/plain; charset=utf-8");
      expect(await rejected.text()).toBe("Not Found");
    }
    const rejectedDocument = await fetch(`${baseUrl}/encoded-parity/static/unlisted`, {
      headers: { "sec-fetch-dest": "document" },
    });
    expect(rejectedDocument.status).toBe(404);
    expect(await rejectedDocument.text()).toContain("404 - Page Not Found");

    // A matched route is not affected.
    const matched = await fetch(`${baseUrl}/about`, { headers: { "sec-fetch-dest": "image" } });
    expect(matched.status).toBe(200);
    expect(matched.headers.get("content-type")).toContain("text/html");
  });

  // Next.js skips the compression middleware entirely for `compress: false`
  // (server/lib/router-server.ts).
  describe("with compress: false", () => {
    const fixtureRoot = useFixtureBuild(
      () =>
        copyIsolatedFixture(ROOT_LAYOUT_NOT_FOUND_REDIRECT_FIXTURE_DIR, "vinext-compress-false-"),
      (root) =>
        fs.writeFileSync(
          path.join(root, "next.config.mjs"),
          "export default { compress: false };\n",
        ),
    );

    it("does not compress responses when next.config sets compress: false", async () => {
      const compressBaseUrl = await startFixtureProdServer(path.join(fixtureRoot(), "dist"), {
        noCompression: false,
      });

      for (const [pathname, headers] of [
        ["/", {}],
        [await rscRequestPath("/"), { Accept: "text/x-component", RSC: "1" }],
      ] as const) {
        const res = await rawHttpRequest(new URL(`${compressBaseUrl}${pathname}`), {
          headers: { ...headers, "Accept-Encoding": "gzip, br" },
        });
        expect(res.status).toBe(200);
        expect(res.headers["content-encoding"]).toBeUndefined();
        expect(res.headers.vary ?? "").not.toContain("Accept-Encoding");
        expect(res.body.byteLength).toBeGreaterThan(0);
      }
    });
  });

  // Faithfully combines two Next.js contracts:
  // - route misses render the root not-found page inside the root layout:
  //   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/not-found/basic/index.test.ts
  // - redirect() thrown during an RSC document request becomes a 307 response:
  //   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/rsc-redirect/rsc-redirect.test.ts
  describe("with a root layout that redirects", () => {
    const fixtureRoot = useFixtureBuild(() =>
      copyIsolatedFixture(
        ROOT_LAYOUT_NOT_FOUND_REDIRECT_FIXTURE_DIR,
        "vinext-root-layout-not-found-redirect-",
      ),
    );

    it("handles route-miss root layout redirects in production", async () => {
      const redirectBaseUrl = await startFixtureProdServer(path.join(fixtureRoot(), "dist"), {
        noCompression: true,
      });

      const notFoundRes = await fetch(`${redirectBaseUrl}/random-content`);
      expect(notFoundRes.status).toBe(404);
      const html = await notFoundRes.text();
      expect(html).toContain("Root Not Found");
      expect(html).toContain('id="layout-nav"');

      const redirectRes = await fetch(`${redirectBaseUrl}/random-content`, {
        redirect: "manual",
        headers: {
          "x-vinext-root-layout-redirect": "1",
        },
      });
      expect(redirectRes.status).toBe(307);
      const location = redirectRes.headers.get("location");
      expect(location).toBeTruthy();
      expect(new URL(location!, redirectBaseUrl).pathname).toBe("/result");
      // As in Next.js, the redirect carries the route's config headers while
      // an unmatched route keeps its never-cache policy.
      expect(redirectRes.headers.get("x-config-header")).toBe("1");
      expect(redirectRes.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );

      // RSC navigations encode the redirect in the flight body (200), not a
      // 307 status line — mirrors the dev-server RSC test and pins the built
      // production path through the same boundary redirect-flight builder.
      const rscRedirectRes = await fetchRsc(redirectBaseUrl, "/random-content", {
        redirect: "manual",
        headers: {
          "x-vinext-root-layout-redirect": "1",
          Accept: "text/x-component",
        },
      });
      expect(rscRedirectRes.status).toBe(200);
      expect(rscRedirectRes.headers.get("content-type")).toContain("text/x-component");
      expect(rscRedirectRes.headers.get("x-vinext-rsc-redirect")).toBe("/result");
      const rscBody = await rscRedirectRes.text();
      expect(rscBody).toContain("NEXT_REDIRECT");
      expect(rscBody).toContain("/result");

      // `/gated` is a matched route whose page calls notFound(). As in Next.js,
      // an RSC request renders the page, so the notFound() digest and the
      // route's not-found boundary travel in the Flight payload, including a
      // redirect() in that boundary.
      const matchedRedirectRes = await fetchRsc(redirectBaseUrl, "/gated", {
        redirect: "manual",
        headers: {
          "x-vinext-gated-notfound-redirect": "1",
          Accept: "text/x-component",
        },
      });
      expect(matchedRedirectRes.status).toBe(200);
      const matchedRedirectBody = await matchedRedirectRes.text();
      expect(matchedRedirectBody).toContain("NEXT_HTTP_ERROR_FALLBACK;404");
      expect(matchedRedirectBody).toContain("NEXT_REDIRECT");

      const matchedNotFoundRes = await fetchRsc(redirectBaseUrl, "/gated", {
        redirect: "manual",
        headers: { Accept: "text/x-component" },
      });
      expect(matchedNotFoundRes.status).toBe(200);
      const matchedNotFoundBody = await matchedNotFoundRes.text();
      expect(matchedNotFoundBody).toContain("NEXT_HTTP_ERROR_FALLBACK;404");
      expect(matchedNotFoundBody).toContain("Gated Not Found");
    });
  });

  // Ported from Next.js: test/e2e/app-dir/global-error/layout-error/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/global-error/layout-error/index.test.ts
  //
  // A segment's error.tsx sits inside its layout, so a layout's error goes to
  // the boundary above it: global-error for the root layout. The browser
  // renders it from the error document's payload, so nothing renders again on
  // the server, and the error is reported and logged once.
  describe("with an error in the shell", () => {
    const fixtureRoot = useFixtureBuild(() =>
      copyIsolatedFixture(APP_LAYOUT_ERROR_FIXTURE_DIR, "vinext-app-layout-error-"),
    );

    it("answers a server component error in the shell with the error document and reports it once", async () => {
      const previousQuiet = process.env.VINEXT_QUIET;
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      type RequestErrorReport = { message: string; digest: string | undefined; path: string };
      const reports = (): RequestErrorReport[] =>
        ((
          globalThis as { __vinextLayoutErrorReports?: RequestErrorReport[] }
        ).__vinextLayoutErrorReports ??= []);
      const renderErrorLogs = () =>
        consoleError.mock.calls.filter(([label]) => label === "[vinext] Server render error:");
      const reset = () => {
        reports().length = 0;
        consoleError.mockClear();
      };

      try {
        const baseUrl = await startFixtureProdServer(path.join(fixtureRoot(), "dist"), {
          noCompression: true,
        });

        // Like Next.js, an error that rejects the document's shell answers with
        // the error document, carrying the payload of the render that failed:
        // the browser renders its error boundary, and no server component runs
        // again.
        const cases = [
          { header: "x-vinext-throw-root-layout", path: "/", message: "root layout failed" },
          // A server component the root layout renders, outside its children.
          { header: "x-vinext-throw-root-header", path: "/nested", message: "root header failed" },
          {
            header: "x-vinext-throw-nested-layout",
            path: "/nested",
            message: "nested layout failed",
          },
          { header: "x-vinext-throw-nested-page", path: "/nested", message: "nested page failed" },
        ];
        for (const { header, path: pathname, message } of cases) {
          reset();
          const res = await fetch(`${baseUrl}${pathname}`, { headers: { [header]: "1" } });
          const html = await res.text();
          expect(reports(), header).toEqual([
            { message, digest: expect.any(String), path: pathname },
          ]);
          expect(renderErrorLogs(), header).toHaveLength(1);
          expect(res.status, header).toBe(500);
          expect(res.headers.get("cache-control"), header).toContain("no-store");
          expect(html, header).toContain('<html id="__next_error__"');
          expect(html, header).toContain('<meta name="robots" content="noindex"/>');
          expect(html, header).not.toContain('id="root-layout"');
          // The payload the browser renders carries the error, by its digest.
          expect(html, header).toContain(reports()[0]!.digest!);
        }

        // VINEXT_QUIET leaves the error to onRequestError, which may redact it.
        process.env.VINEXT_QUIET = "1";
        reset();
        const quietRes = await fetch(baseUrl, { headers: { "x-vinext-throw-root-layout": "1" } });
        expect(quietRes.status).toBe(500);
        await quietRes.text();
        expect(reports()).toHaveLength(1);
        expect(renderErrorLogs()).toHaveLength(0);
      } finally {
        if (previousQuiet === undefined) delete process.env.VINEXT_QUIET;
        else process.env.VINEXT_QUIET = previousQuiet;
        consoleError.mockRestore();
        Reflect.deleteProperty(globalThis, "__vinextLayoutErrorReports");
      }
    });
  });

  // Ported from Next.js: test/e2e/app-dir/rsc-redirect/rsc-redirect.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/rsc-redirect/rsc-redirect.test.ts
  //
  // Document request (no `Rsc` header) to a page that calls `redirect()` must
  // respond with HTTP 307 + Location. The RSC variant (`RSC: 1` header)
  // returns 200 with a flight payload — that path is covered by the sibling
  // RSC redirect tests above and by issue #1347.
  //
  // See: https://github.com/cloudflare/vinext/issues/1530
  it("redirect() from Server Component returns 307 on document load (production)", async () => {
    const res = await fetch(`${baseUrl}/redirect-test`, { redirect: "manual" });
    expect(res.status).toBe(307);
    const location = res.headers.get("location");
    expect(location).toBeTruthy();
    expect(location).toContain("/about");
  });

  // Next.js stages next.config headers on the response before a page, Route
  // Handler, Server Action or Pages API route runs, so the redirects they
  // return carry them. Only redirects routing answers itself (redirects()
  // rules, trailing slash) go out without.
  it("applies config headers to redirects that application code returns (production)", async () => {
    const html = await (await fetch(`${baseUrl}/nextjs-compat/action-progressive`)).text();
    const actionField = html.match(/name="(\$ACTION_ID_[^"]+)"/)?.[1];
    if (!actionField) throw new Error("action-progressive did not render its action");
    const form = new FormData();
    form.append(actionField, "");
    form.append("name", "vinext");

    const get = (pathname: string) => fetch(`${baseUrl}${pathname}`, { redirect: "manual" });
    const cases: Array<[string, () => Promise<Response>, number, string | null]> = [
      ["redirect() in a page", () => get("/redirect-test"), 307, "1"],
      ["permanentRedirect() in a page", () => get("/permanent-redirect-test"), 308, "1"],
      [
        "Route Handler NextResponse.redirect()",
        () => get("/nextjs-compat/api/redirect-response"),
        307,
        "1",
      ],
      ["Route Handler Response.redirect()", () => get("/response-redirect-test"), 302, "1"],
      [
        "Server Action form redirect",
        () =>
          fetch(`${baseUrl}/nextjs-compat/action-progressive`, {
            method: "POST",
            headers: { Origin: baseUrl },
            body: form,
            redirect: "manual",
          }),
        303,
        "1",
      ],
      ["Pages API redirect", () => get("/api/pages-redirect"), 302, "1"],
      ["redirects() rule", () => get("/old-about"), 308, null],
    ];
    for (const [label, request, status, header] of cases) {
      const res = await request();
      await res.body?.cancel();
      expect({
        label,
        status: res.status,
        header: res.headers.get("x-redirect-config-header"),
      }).toEqual({ label, status, header });
    }
  });

  it("resolves config header collisions with Route Handler headers like Next.js (production)", async () => {
    const node = {
      collision: "config",
      challenge: "Bearer realm=config, Basic realm=handler",
      cacheState: "config",
      varyStart: "X-Config, X-Handler",
    };
    const cases = [
      { pathname: "/api/config-header-collision", status: 200, ...node },
      { pathname: "/api/config-header-collision?status=302", status: 302, ...node },
      { pathname: "/api/config-header-collision?status=304", status: 304, ...node },
      {
        pathname: "/api/config-header-collision/edge",
        status: 200,
        collision: "config, handler",
        challenge: "Bearer realm=config, Basic realm=handler",
        cacheState: "config, handler",
        varyStart: "X-Config, X-Handler",
      },
    ];
    for (const { pathname, ...expected } of cases) {
      const res = await fetch(`${baseUrl}${pathname}`, { redirect: "manual" });
      await res.body?.cancel();
      expect({
        pathname,
        status: res.status,
        collision: res.headers.get("x-config-collision"),
        challenge: res.headers.get("www-authenticate"),
        cacheState: res.headers.get("x-nextjs-cache"),
        // vinext's own RSC Vary fields follow.
        varyStart: res.headers.get("vary")?.split(", ").slice(0, 2).join(", "),
      }).toEqual({ pathname, ...expected });
    }
  });

  it("answers a config redirect with its statusCode (production)", async () => {
    const res = await fetch(`${baseUrl}/config-redirect-status-code`, { redirect: "manual" });
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toMatch(/\/about$/);
  });

  // Issue #1529: an RSC client navigation that hits a next.config.js redirect
  // must keep the cache-busting `_rsc` query on the redirect Location so the
  // browser's auto-followed request to the destination is still treated as an
  // RSC fetch. The vinext client addresses RSC navigations via the `RSC: 1`
  // header + `?_rsc=` query, so we replicate that request shape here.
  it("preserves the _rsc query on config-redirect Location for RSC navigations (#1529)", async () => {
    const res = await fetch(`${baseUrl}/old-about?_rsc=abc123`, {
      redirect: "manual",
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    expect(res.status).toBe(308);
    const location = res.headers.get("location");
    expect(location).toBeTruthy();
    expect(location).toContain("/about");
    // The App Router RSC handler canonicalizes the redirect Location by
    // recomputing the cache-busting `_rsc` param from the request headers
    // (rather than echoing the literal client value), so assert presence.
    expect(location).toContain("_rsc");
  });

  // Issue #5186: the RSC navigation keeps the original request query on the
  // config-redirect Location, as a document request does, so `<Link>` and a
  // full page load to the same URL land on the same destination.
  it("preserves the original request query on config-redirect Location for RSC navigations (#5186)", async () => {
    const res = await fetch(`${baseUrl}/old-about?x=1&_rsc=abc123`, {
      redirect: "manual",
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    expect(res.status).toBe(308);
    const location = new URL(res.headers.get("location") ?? "", baseUrl);
    expect(location.pathname).toBe("/about");
    expect(location.searchParams.get("x")).toBe("1");
    expect(location.searchParams.has("_rsc")).toBe(true);
  });

  it("serves static assets with cache headers", async () => {
    // Find an actual hashed JS asset from the build.
    const assetsDir = path.join(outDir, "client", "_next", "static", "chunks");
    const assets = fs.readdirSync(assetsDir);
    const jsFile = assets.find((f: string) => f.endsWith(".js"));
    expect(jsFile).toBeDefined();

    const res = await fetch(`${baseUrl}/_next/static/chunks/${jsFile}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(res.headers.get("cache-control")).toContain("immutable");
  });

  it("serves public files from the build output", async () => {
    // Ported from Next.js: test/production/export/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/production/export/index.test.ts
    const res = await fetch(`${baseUrl}/logo/logo.svg`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
    expect(await res.text()).toContain("vinext");
  });

  // Ported from Next.js: test/e2e/app-dir/app-routes/app-custom-routes.test.ts
  // https://github.com/vercel/next.js/pull/102709
  // fetch() forbids TRACE, so the request goes through node:http.
  it("responds with 405 for TRACE to a route handler before constructing a Fetch request", async () => {
    const res = await rawHttpRequest(new URL("/nextjs-compat/api/methods", baseUrl), {
      method: "TRACE",
    });
    expect(res.status).toBe(405);
    expect(res.body.toString()).toBe("");

    // A method that isn't a valid HTTP method still gets its 400.
    const invalid = await rawHttpRequest(new URL("/nextjs-compat/api/methods", baseUrl), {
      method: "PROPFIND",
    });
    expect(invalid.status).toBe(400);

    // Only route handlers answer the forbidden method with 405: other requests
    // still go through middleware and routing.
    const middleware = await rawHttpRequest(new URL("/middleware-redirect", baseUrl), {
      method: "TRACE",
    });
    expect(middleware.status).toBe(307);

    // A Pages API route sees the real method.
    const pagesApi = await rawHttpRequest(new URL("/api/pages-method", baseUrl), {
      method: "TRACE",
    });
    expect(pagesApi.status).toBe(200);
    expect(JSON.parse(pagesApi.body.toString())).toEqual({ method: "TRACE" });

    // onRequestError() is told the same method when that handler throws.
    const thrown = await rawHttpRequest(new URL("/api/pages-method?throw", baseUrl), {
      method: "TRACE",
    });
    expect(thrown.status).toBe(500);
    await expect
      .poll(async () => {
        const state = await (await fetch(`${baseUrl}/api/instrumentation-test`)).json();
        return state.errors
          .filter((error: { message: string }) => error.message === "pages-method TRACE error")
          .map((error: { method: string }) => error.method);
      })
      .toEqual(["TRACE"]);

    // An edge API route gets a Fetch Request, which can't carry TRACE on Node.
    const edgeApi = await rawHttpRequest(new URL("/api/pages-edge-method", baseUrl), {
      method: "TRACE",
    });
    expect(edgeApi.status).toBe(405);
    expect(edgeApi.body.toString()).toBe("");
  });

  // fetch() can't send TRACE on Node, so the stand-in method isn't forwarded.
  it.each(EXTERNAL_REWRITE_PATHS)(
    "answers TRACE to the external rewrite %s with 405",
    async (requestPath) => {
      expect(await requestExternalRewriteWithMethod(baseUrl, requestPath, "TRACE")).toEqual({
        status: 405,
        upstreamMethods: [],
      });
    },
  );

  it("returns 405 for unsupported methods on existing public files", async () => {
    const res = await fetch(`${baseUrl}/logo/logo.svg`, { method: "POST" });

    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
    expect(await res.text()).toBe("Method Not Allowed");
  });

  it("serves client build files outside _next/ that are not public files", async () => {
    const res = await fetch(`${baseUrl}/vinext-test-client-build-file.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(await res.text()).toBe("export const remote = true;\n");

    const post = await fetch(`${baseUrl}/vinext-test-client-build-file.js`, { method: "POST" });
    expect(post.status).not.toBe(200);
    await post.arrayBuffer();

    const literal = await fetch(`${baseUrl}/vinext-test-literal%25name.js`);
    expect(literal.status).toBe(200);
    expect(await literal.text()).toBe("export const literal = true;\n");

    const encodedDelimiter = await fetch(`${baseUrl}/vinext-test-literal%252Fname.js`);
    expect(encodedDelimiter.status).toBe(200);
    expect(await encodedDelimiter.text()).toBe("export const encodedDelimiter = true;\n");
  });

  // Ported from Next.js: test/integration/image-optimizer/test/util.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/integration/image-optimizer/test/util.ts
  // vinext keeps no image cache, so it matches Next.js with the image cache
  // disabled (`images.maximumDiskCacheSize: 0`): every 200 is a MISS.
  it("labels every /_next/image response x-nextjs-cache and x-vinext-cache: MISS", async () => {
    const imageUrl = `${baseUrl}/_next/image?url=%2Fheart.png&w=64&q=75`;

    const first = await fetch(imageUrl, { headers: { Accept: "image/webp" } });
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("image/png");
    expect(first.headers.get("x-nextjs-cache")).toBe("MISS");
    expect(first.headers.get("x-vinext-cache")).toBe("MISS");
    await first.arrayBuffer();

    const repeat = await fetch(imageUrl, { headers: { Accept: "image/webp" } });
    expect(repeat.status).toBe(200);
    expect(repeat.headers.get("x-nextjs-cache")).toBe("MISS");
    expect(repeat.headers.get("x-vinext-cache")).toBe("MISS");
    await repeat.arrayBuffer();

    const head = await fetch(imageUrl, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("x-nextjs-cache")).toBe("MISS");
    expect(head.headers.get("x-vinext-cache")).toBe("MISS");
  });

  // Ported from Next.js: fetchInternalImage follows a local source's redirect
  // up to images.maximumRedirects, then answers 508
  // (packages/next/src/server/image-optimizer.ts; test/e2e/image-optimizer/util.ts,
  // "should return 508 after redirecting too many times").
  it("follows a redirect a local image source answers with, up to images.maximumRedirects", async () => {
    const imagePath = (source: string) =>
      `${baseUrl}/_next/image?url=${encodeURIComponent(source)}&w=64&q=75`;

    const redirected = await fetch(imagePath("/image-source-redirect.png"), {
      headers: { Accept: "image/webp" },
    });
    expect(redirected.status).toBe(200);
    expect(redirected.headers.get("content-type")).toContain("image/png");
    await redirected.arrayBuffer();

    // A source with no image extension is routed before its type is checked.
    // Ported from Next.js: test/e2e/image-optimizer-internal-redirect
    // ("should follow a relative redirect from a relative image src").
    const routeShaped = await fetch(imagePath("/image-source-redirect"), {
      headers: { Accept: "image/webp" },
    });
    expect(routeShaped.status).toBe(200);
    expect(routeShaped.headers.get("content-type")).toContain("image/png");
    await routeShaped.arrayBuffer();

    const loop = await fetch(imagePath("/image-source-redirect-loop.png"));
    expect(loop.status).toBe(508);
    expect(await loop.text()).toBe('"url" parameter is valid but internal response is invalid');
  });

  // Next.js reads `isStatic`, which makes the image immutable, from the
  // requested URL in validateParams, before fetchInternalImage follows a
  // redirect (packages/next/src/server/image-optimizer.ts). A URL that
  // redirects to a build asset keeps a must-revalidate policy.
  it("serves a build asset an image source redirects to without the immutable policy", async () => {
    const page = await (await fetch(`${baseUrl}/image-source-redirect-asset`)).text();
    const asset = page.match(/src="(\/_next\/static\/media\/[^"]+\.png)"/)?.[1];
    expect(asset).toBeTruthy();
    const imagePath = (source: string) =>
      `${baseUrl}/_next/image?url=${encodeURIComponent(source)}&w=64&q=75`;

    const direct = await fetch(imagePath(asset!));
    expect(direct.status).toBe(200);
    expect(direct.headers.get("cache-control")).toBe("public, max-age=315360000, immutable");
    await direct.arrayBuffer();

    // Next.js serves a static file to GET and HEAD only (router-server.ts
    // answers any other method with 405), and fetchInternalImage keeps that
    // status, so a POST's build asset source is refused with it.
    const post = await fetch(imagePath(asset!), { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBeNull();
    expect(await post.text()).toBe('"url" parameter is valid but internal response is invalid');

    const redirected = await fetch(imagePath(`/image-source-redirect-to${asset}`));
    expect(redirected.status).toBe(200);
    expect(redirected.headers.get("content-type")).toContain("image/png");
    expect(redirected.headers.get("cache-control")).toBe(
      "public, max-age=31536000, must-revalidate",
    );
    await redirected.arrayBuffer();

    // The inverse: a build asset URL that redirects to a public file stays
    // immutable, as `isStatic` is read from the URL requested.
    const alias = await fetch(imagePath("/_next/static/media/image-source-alias.png"));
    expect(alias.status).toBe(200);
    expect(alias.headers.get("content-type")).toContain("image/png");
    expect(alias.headers.get("cache-control")).toBe("public, max-age=315360000, immutable");
    await alias.arrayBuffer();

    // Next.js' `isStatic` covers the build's media output only, so another
    // static-shaped URL that redirects keeps the must-revalidate policy.
    const nonMediaAlias = await fetch(imagePath("/_next/static/image-source-alias.png"));
    expect(nonMediaAlias.status).toBe(200);
    expect(nonMediaAlias.headers.get("cache-control")).toMatch(/must-revalidate$/);
    await nonMediaAlias.arrayBuffer();
  });

  // Next.js answers a static (`/_next/static/media/*`) source with a ten-year
  // immutable max-age: setResponseHeaders in
  // packages/next/src/server/image-optimizer.ts, asserted by
  // test/e2e/next-image-new/app-dir/app-dir-static.test.ts.
  it("sends a statically imported /_next/image source a ten-year immutable max-age", async () => {
    const html = await (await fetch(`${baseUrl}/image-static-source`)).text();
    const imgTag = html.match(/<img[^>]*id="static-source"[^>]*>/)?.[0];
    const src = imgTag?.match(/\ssrc="([^"]+)"/)?.[1].replaceAll("&amp;", "&");
    expect(src).toBeDefined();
    const imageUrl = new URL(src!, baseUrl);
    expect(imageUrl.pathname).toBe("/_next/image");
    expect(imageUrl.searchParams.get("url")).toMatch(/^\/_next\/static\/media\/source\..+\.png$/);

    const res = await fetch(imageUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=315360000, immutable");
    const etag = res.headers.get("etag");
    await res.arrayBuffer();

    // fetch() adds `Cache-Control: no-cache` to conditional requests, so
    // revalidate over raw HTTP like a browser does.
    const notModified = await rawHttpRequest(imageUrl, { headers: { "If-None-Match": etag! } });
    expect(notModified.status).toBe(304);
    expect(notModified.headers["cache-control"]).toBe("public, max-age=315360000, immutable");
  });

  // Only a `${basePath}/_next/static/media` (or `/_next/static/immutable/media`)
  // href is static in Next.js (`isStatic` in image-optimizer.ts). Other build
  // output keeps the larger of minimumCacheTTL and the max-age a direct
  // request for it gets.
  it("revalidates a /_next/image source from build output outside _next/static/media", async () => {
    const source = "/_next/static/chunks/vinext-test-non-media.png";
    const direct = await fetch(`${baseUrl}${source}`);
    expect(direct.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    await direct.arrayBuffer();

    const res = await fetch(`${baseUrl}/_next/image?url=${encodeURIComponent(source)}&w=64&q=75`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, must-revalidate");
    await res.arrayBuffer();
  });

  // Next.js answers a source its static handler refuses as an ImageError,
  // before it sets the image's Cache-Control.
  it("sends no image Cache-Control with a static /_next/image source's 405", async () => {
    const html = await (await fetch(`${baseUrl}/image-static-source`)).text();
    const src = html
      .match(/<img[^>]*id="static-source"[^>]*>/)?.[0]
      .match(/\ssrc="([^"]+)"/)?.[1]
      .replaceAll("&amp;", "&");
    expect(src).toBeDefined();
    const res = await fetch(new URL(src!, baseUrl), { method: "POST", body: "ignored" });
    expect(res.status).toBe(405);
    expect(res.headers.get("cache-control")).toBeNull();
    await res.arrayBuffer();
  });

  it("sends no x-nextjs-cache or x-vinext-cache on a 304 or an error from /_next/image", async () => {
    const imageUrl = `${baseUrl}/_next/image?url=%2Fheart.png&w=64&q=75`;
    const first = await fetch(imageUrl);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    await first.arrayBuffer();

    // fetch() adds `Cache-Control: no-cache` to conditional requests, which
    // forces a full response, so revalidate over raw HTTP like a browser does.
    const notModified = await rawHttpRequest(new URL(imageUrl), {
      headers: { "If-None-Match": etag! },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.headers["x-nextjs-cache"]).toBeUndefined();
    expect(notModified.headers["x-vinext-cache"]).toBeUndefined();

    for (const [query, status] of [
      ["url=%2Fheart.png&w=65&q=75", 400],
      ["url=%2Flogo%2Flogo.svg&w=64&q=75", 400],
      // Next.js keeps a missing source's 404.
      ["url=%2Fmissing.png&w=64&q=75", 404],
      // A missing build asset keeps its 404 too: Next.js' fetchInternalImage
      // rejects the status before it checks the type.
      ["url=%2F_next%2Fstatic%2Fmissing.js&w=64&q=75", 404],
    ] as const) {
      const res = await fetch(`${baseUrl}/_next/image?${query}`);
      expect(res.status, query).toBe(status);
      expect(res.headers.get("x-nextjs-cache"), query).toBeNull();
      expect(res.headers.get("x-vinext-cache"), query).toBeNull();
      const body = await res.text();
      if (status === 404) {
        expect(body, query).toBe('"url" parameter is valid but internal response is invalid');
      }
    }
  });

  // Next.js's optimizer fetches a public file through its static handler and
  // serves it with that response's ETag base64url-encoded (extractEtag),
  // unquoted, answering it with a 304 (sendEtagResponse).
  it("sends a public /_next/image source's ETag encoded and answers it with a 304", async () => {
    const direct = await fetch(`${baseUrl}/heart.png`);
    const fileEtag = direct.headers.get("etag");
    expect(fileEtag).toMatch(/^W\/"/);
    const fileBody = Buffer.from(await direct.arrayBuffer());

    const imageUrl = new URL(`${baseUrl}/_next/image?url=%2Fheart.png&w=64&q=75`);
    const first = await fetch(imageUrl);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBe(Buffer.from(fileEtag!).toString("base64url"));
    await first.arrayBuffer();

    // fetch() adds `Cache-Control: no-cache` to conditional requests, so
    // revalidate over raw HTTP like a browser does.
    for (const ifNoneMatch of [etag!, `W/${etag}`, `other, ${etag}`]) {
      const notModified = await rawHttpRequest(imageUrl, {
        headers: { "If-None-Match": ifNoneMatch },
      });
      expect(notModified.status, ifNoneMatch).toBe(304);
      expect(notModified.headers.etag).toBe(etag);
      expect(notModified.body).toHaveLength(0);
      // Only the headers Next.js sets before sendEtagResponse ends the response.
      // (The fixture's headers() rule for /_next/image adds its own CSP and
      // Content-Type to every response of the endpoint, as Next.js does.)
      expect(notModified.headers.vary).toBe("Accept");
      expect(notModified.headers["cache-control"]).toBe(first.headers.get("cache-control"));
      expect(notModified.headers["content-security-policy"]).toBe("config-csp");
      for (const name of ["content-disposition", "x-content-type-options", "accept-ranges"]) {
        expect(notModified.headers[name], name).toBeUndefined();
      }
    }
    const rawEtag = await rawHttpRequest(imageUrl, { headers: { "If-None-Match": fileEtag! } });
    expect(rawEtag.status).toBe(200);
    expect(rawEtag.headers.etag).toBe(etag);
    // Next.js's image response has no Last-Modified, so fresh() never matches
    // If-Modified-Since, even beside a matching If-None-Match.
    expect(rawEtag.headers["last-modified"]).toBeUndefined();
    const lastModified = direct.headers.get("last-modified")!;
    const revalidations: Record<string, string>[] = [
      { "If-Modified-Since": lastModified },
      { "If-None-Match": etag!, "If-Modified-Since": lastModified },
      // The image handler reads the request headers after middleware's overrides.
      { "If-None-Match": etag!, "x-mw-drop-if-none-match": "1" },
    ];
    for (const headers of revalidations) {
      const revalidated = await rawHttpRequest(imageUrl, { headers });
      expect(revalidated.status, JSON.stringify(headers)).toBe(200);
      expect(revalidated.body).toEqual(fileBody);
    }
  });

  // Next.js's static handler keeps an ETag `headers()` set, and extractEtag
  // encodes that one.
  it("encodes the ETag headers() stages for a public /_next/image source", async () => {
    const imageUrl = new URL(`${baseUrl}/_next/image?url=%2Fheart.png%3Fetag%3Dstaged&w=64&q=75`);
    const first = await fetch(imageUrl);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBe(Buffer.from('"staged-source-etag"').toString("base64url"));
    await first.arrayBuffer();
    const notModified = await rawHttpRequest(imageUrl, { headers: { "If-None-Match": etag! } });
    expect(notModified.status).toBe(304);
  });

  // Ported from Next.js: test/e2e/og-api/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/og-api/index.test.ts
  // ("should work in app route in node runtime after image optimization").
  // Next.js runs a local source through its own request handler
  // (fetchInternalImage), so a Route Handler's body is optimized like a file.
  it("serves a /_next/image source a Route Handler sends", async () => {
    const res = await fetch(
      `${baseUrl}/_next/image?url=${encodeURIComponent(`/pixel/${randomUUID()}`)}&w=640&q=75`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-nextjs-cache")).toBe("MISS");
    expect(res.headers.get("content-security-policy")).toBe(
      "script-src 'none'; frame-src 'none'; sandbox;",
    );
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it("types a Route Handler's /_next/image source by its bytes and keeps its headers off the image", async () => {
    const res = await fetch(`${baseUrl}/_next/image?url=%2Fimage-route-source%2Funtyped&w=64&q=75`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    // The source's max-age wins over the default images.minimumCacheTTL.
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400, must-revalidate");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-image-route-source")).toBeNull();
    await res.arrayBuffer();
  });

  // Next.js derives the image's ETag from the source (extractEtag) and answers
  // a matching If-None-Match with a 304 (sendEtagResponse).
  it("answers a Route Handler /_next/image source's ETag with a 304", async () => {
    const imageUrl = new URL(`${baseUrl}/_next/image?url=%2Fpixel%2Fetag&w=640&q=75`);
    const first = await fetch(imageUrl);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    // extractEtag's bare base64url value, sent unquoted, as Next.js sends it.
    expect(etag).toMatch(/^[\w-]+$/);
    await first.arrayBuffer();

    // fetch() adds `Cache-Control: no-cache` to conditional requests, which
    // forces a full response, so revalidate over raw HTTP like a browser does.
    for (const ifNoneMatch of [etag!, `W/${etag}`, `other, ${etag}`]) {
      const notModified = await rawHttpRequest(imageUrl, {
        headers: { "If-None-Match": ifNoneMatch },
      });
      expect(notModified.status, ifNoneMatch).toBe(304);
      expect(notModified.headers.etag).toBe(etag);
      expect(notModified.headers["x-nextjs-cache"]).toBeUndefined();
      expect(notModified.body.byteLength).toBe(0);
    }
  });

  // Next.js runs the image handler after middleware, with the request headers
  // it overrode, so a validator middleware removes yields no 304.
  it("checks a Route Handler /_next/image source's ETag against middleware's request headers", async () => {
    const imageUrl = new URL(
      `${baseUrl}/_next/image?url=%2Fpixel%2Fmw-drops-if-none-match&w=640&q=75`,
    );
    const first = await fetch(imageUrl);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^[\w-]+$/);
    await first.arrayBuffer();

    const revalidated = await rawHttpRequest(imageUrl, {
      headers: { "If-None-Match": etag! },
    });
    expect(revalidated.status).toBe(200);
    expect(revalidated.headers["content-type"]).toBe("image/png");
    expect(revalidated.body.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  // Next.js types a source by its bytes (detectContentType), whatever its
  // Content-Type says.
  it("refuses SVG bytes a Route Handler labels image/png as a /_next/image source", async () => {
    const res = await fetch(
      `${baseUrl}/_next/image?url=%2Fimage-route-source%2Fsvg-as-png&w=64&q=75`,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('"url" parameter is valid but image type is not allowed');
  });

  // Next.js' fetchInternalImage runs the source with the image request's
  // method, HEAD as GET, and without the image request's body. The fixture's
  // HEAD and bodyless POST answer an image, and its GET does not.
  it("runs a Route Handler /_next/image source with the image request's method", async () => {
    const imageUrl = `${baseUrl}/_next/image?url=%2Fimage-route-source%2Fmethod&w=64&q=75`;
    const post = await fetch(imageUrl, { method: "POST", body: "ignored" });
    expect(post.status).toBe(200);
    expect(post.headers.get("content-type")).toBe("image/png");
    await post.arrayBuffer();

    for (const method of ["GET", "HEAD"]) {
      const res = await fetch(imageUrl, { method });
      expect(res.status, method).toBe(400);
      await res.arrayBuffer();
    }
  });

  // Next.js' fetchInternalImage reads any 2xx source, and refuses one with no
  // body as an invalid internal response.
  it("refuses a Route Handler's empty success as an invalid internal /_next/image source", async () => {
    for (const status of [200, 204, 205]) {
      const res = await fetch(
        `${baseUrl}/_next/image?url=%2Fimage-route-source%2Fempty%2F${status}&w=64&q=75`,
      );
      expect(res.status, String(status)).toBe(400);
      expect(await res.text(), String(status)).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
    }
  });

  it("refuses a Route Handler's SVG and a page's HTML as a /_next/image source", async () => {
    const svg = await fetch(`${baseUrl}/_next/image?url=%2Fimage-route-source%2Fsvg&w=64&q=75`);
    expect(svg.status).toBe(400);
    expect(await svg.text()).toBe('"url" parameter is valid but image type is not allowed');

    const html = await fetch(`${baseUrl}/_next/image?url=%2Fabout&w=64&q=75`);
    expect(html.status).toBe(400);
    expect(html.headers.get("content-type") ?? "").not.toContain("text/html");
    expect(await html.text()).toBe("The requested resource isn't a valid image.");
  });

  // Ported from Next.js: test/e2e/image-optimizer/util.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/image-optimizer/util.ts
  // ("should error if the resource isn't a valid image"). Next.js' imageOptimizerTransform
  // keeps the type-not-allowed message for SVG without dangerouslyAllowSVG.
  it("refuses a public file that is no image as an invalid /_next/image source", async () => {
    const res = await fetch(`${baseUrl}/_next/image?url=%2Ftest1.js&w=64&q=75`);
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("The requested resource isn't a valid image.");

    const svg = await fetch(`${baseUrl}/_next/image?url=%2Ftransparent-image.svg&w=64&q=75`);
    expect(svg.status).toBe(400);
    expect(await svg.text()).toBe('"url" parameter is valid but image type is not allowed');
  });

  // Next.js' detectContentType types a source by its bytes, not its name.
  it("answers a refused public file as its bytes are typed, not its extension", async () => {
    const svgAsText = await fetch(`${baseUrl}/_next/image?url=%2Fsvg-as-text.txt&w=64&q=75`);
    expect(svgAsText.status).toBe(400);
    expect(await svgAsText.text()).toBe('"url" parameter is valid but image type is not allowed');

    const textAsSvg = await fetch(`${baseUrl}/_next/image?url=%2Ftext-as-image.svg&w=64&q=75`);
    expect(textAsSvg.status).toBe(400);
    expect(await textAsSvg.text()).toBe("The requested resource isn't a valid image.");
  });

  describe("with basePath", () => {
    const fixtureRoot = useFixtureBuild(() =>
      copyIsolatedFixture(APP_PUBLIC_BASEPATH_FIXTURE_DIR, "vinext-app-public-basepath-"),
    );

    it("serves public files under basePath, 404s without it, and gates its image endpoint", async () => {
      // Ported from Next.js: test/e2e/basepath/basepath.test.ts
      // https://github.com/vercel/next.js/blob/canary/test/e2e/basepath/basepath.test.ts
      const tmpBaseUrl = await startFixtureProdServer(path.join(fixtureRoot(), "dist"), {
        noCompression: true,
      });

      const withBasePathRes = await fetch(`${tmpBaseUrl}/app/logo/logo.svg`);
      expect(withBasePathRes.status).toBe(200);
      expect(withBasePathRes.headers.get("content-type")).toContain("image/svg+xml");

      const withoutBasePathRes = await fetch(`${tmpBaseUrl}/logo/logo.svg`);
      expect(withoutBasePathRes.status).toBe(404);

      // Next.js applies its `isNonHtmlSecFetchDest()` 404 outside the
      // basePath too (router-server.ts).
      for (const method of ["GET", "HEAD"]) {
        const res = await fetch(`${tmpBaseUrl}/missing.png`, {
          method,
          headers: { "sec-fetch-dest": "image" },
        });
        expect(res.status, method).toBe(404);
        expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        expect(res.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(await res.text()).toBe(method === "GET" ? "Not Found" : "");
      }

      // Next.js serves the image endpoint only under basePath, and middleware
      // runs before it reads a source, which must carry the basePath itself.
      const guardedRes = await fetch(
        `${tmpBaseUrl}/app/_next/image?url=%2Fimage-endpoint-guarded.png&w=640&q=75`,
      );
      expect(guardedRes.status).toBe(403);
      expect(await guardedRes.text()).toBe("image endpoint blocked by middleware");
      const unprefixedRes = await fetch(
        `${tmpBaseUrl}/_next/image?url=%2Fapp%2Fheart.png&w=640&q=75`,
      );
      expect(unprefixedRes.status).toBe(404);
      await unprefixedRes.arrayBuffer();
      const imageRes = await fetch(
        `${tmpBaseUrl}/app/_next/image?url=%2Fapp%2Fheart.png&w=640&q=75`,
      );
      expect(imageRes.status).toBe(200);
      expect(imageRes.headers.get("content-type")).toBe("image/png");
      await imageRes.arrayBuffer();
      const protectedImageRes = await fetch(
        `${tmpBaseUrl}/app/_next/image?url=%2Fapp%2Fmembers%20only%2Fprivate.png&w=640&q=75`,
      );
      // Middleware answers the source with 403, which Next.js keeps.
      expect(protectedImageRes.status).toBe(403);
      expect(await protectedImageRes.text()).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
    });
  });

  it("supports gzip compression for HTML", async () => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(res.status).toBe(200);
    // Node.js fetch auto-decompresses, but we can check the header
    // was set by looking at the original response headers
    expect(res.headers.get("content-encoding")).toBe("gzip");
  });

  it("supports brotli compression for HTML", async () => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { "Accept-Encoding": "br" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("br");
  });

  // Next.js compresses every response through the `compression` middleware in
  // server/lib/router-server.ts, including RSC payloads (text/x-component).
  it("compresses RSC responses (text/x-component)", async () => {
    const res = await rawHttpRequest(
      new URL(await rscRequestPath("/metadata-streaming-timing"), baseUrl),
      {
        headers: { Accept: "text/x-component", RSC: "1", "Accept-Encoding": "gzip" },
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/x-component");
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers["content-length"]).toBeUndefined();
    expect(res.headers.vary).toContain("Accept-Encoding");
    expect(zlib.gunzipSync(res.body).toString("utf8")).toContain("metadata-streaming-shell");
  });

  it("does not compress RSC responses for HEAD requests", async () => {
    const res = await rawHttpRequest(
      new URL(await rscRequestPath("/metadata-streaming-timing"), baseUrl),
      {
        method: "HEAD",
        headers: { Accept: "text/x-component", RSC: "1", "Accept-Encoding": "gzip" },
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers.vary).toContain("Accept-Encoding");
    expect(res.body.byteLength).toBe(0);
  });

  for (const { label, rsc, headers } of [
    { label: "HTML", rsc: false, headers: {} },
    { label: "RSC", rsc: true, headers: { Accept: "text/x-component", RSC: "1" } },
  ]) {
    it(`streams compressed ${label} incrementally`, async () => {
      // The shell flushes before the delayed generateMetadata resolves; the
      // compressor must flush it rather than buffer until the stream ends.
      const result = await readGzipStreamTimeline(
        new URL(
          rsc ? await rscRequestPath("/metadata-streaming-timing") : "/metadata-streaming-timing",
          baseUrl,
        ),
        { ...headers, "Accept-Encoding": "gzip", "user-agent": "HeadlessChrome" },
        ["metadata-streaming-shell", "Delayed streaming metadata"],
      );
      expect(result.status).toBe(200);
      expect(result.headers["content-encoding"]).toBe("gzip");
      const shellTime = result.markerTimes.get("metadata-streaming-shell");
      const metadataTime = result.markerTimes.get("Delayed streaming metadata");
      expect(shellTime).toBeDefined();
      expect(metadataTime).toBeDefined();
      expect(metadataTime! - shellTime!).toBeGreaterThan(600);
    });
  }

  it("streams HTML (response is a ReadableStream)", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    // Verify we can read the body as text (proves streaming works)
    const html = await res.text();
    expect(html.length).toBeGreaterThan(0);
  });

  it("flushes the document shell before slow generated metadata resolves", async () => {
    // Ported from Next.js: test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.7/test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
    const response = await fetch(`${baseUrl}/metadata-streaming-timing`, {
      headers: { "user-agent": "HeadlessChrome" },
    });
    expect(response.status).toBe(200);
    expect(response.body).not.toBeNull();

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let html = "";
    let shellTime: number | null = null;
    let metadataTime: number | null = null;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
      const now = performance.now();
      if (shellTime === null && html.includes("metadata-streaming-shell")) {
        shellTime = now;
      }
      if (metadataTime === null && html.includes("Delayed streaming metadata")) {
        metadataTime = now;
      }
    }
    html += decoder.decode();

    expect(shellTime).not.toBeNull();
    expect(metadataTime).not.toBeNull();
    expect(metadataTime! - shellTime!).toBeGreaterThan(600);
    expect(html).toContain("<title>Delayed streaming metadata</title>");
    expect(html).toContain('data-testid="metadata-streaming-shell"');
  });

  it("flushes the RSC navigation shell before slow generated metadata resolves", async () => {
    // Ported from Next.js: test/e2e/app-dir/instant-validation/instant-validation.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.7/test/e2e/app-dir/instant-validation/instant-validation.test.ts
    const response = await fetchRsc(baseUrl, "/metadata-streaming-timing", {
      headers: { Accept: "text/x-component", RSC: "1", "user-agent": "HeadlessChrome" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/x-component");
    expect(response.body).not.toBeNull();

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let flight = "";
    let shellTime: number | null = null;
    let metadataTime: number | null = null;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      flight += decoder.decode(value, { stream: true });
      const now = performance.now();
      if (shellTime === null && flight.includes("metadata-streaming-shell")) {
        shellTime = now;
      }
      if (metadataTime === null && flight.includes("Delayed streaming metadata")) {
        metadataTime = now;
      }
    }
    flight += decoder.decode();

    expect(shellTime).not.toBeNull();
    expect(metadataTime).not.toBeNull();
    expect(metadataTime! - shellTime!).toBeGreaterThan(600);
  });

  it("carries a delayed generateMetadata redirect in the streamed RSC payload", async () => {
    // Ported from Next.js: test/e2e/app-dir/metadata-navigation/metadata-navigation.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.7/test/e2e/app-dir/metadata-navigation/metadata-navigation.test.ts#L76-L87
    //
    // RSC navigation starts streaming before generated metadata settles, so a
    // late redirect remains an HTTP 200 and travels in the Flight error digest.
    const response = await fetchRsc(baseUrl, "/metadata-redirect-test", {
      headers: { Accept: "text/x-component", RSC: "1", "user-agent": "HeadlessChrome" },
      redirect: "manual",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/x-component");

    const flight = await response.text();
    expect(flight).toContain("NEXT_REDIRECT;replace;/about;307;");
  });

  it("renders not-found metadata when deferred generateMetadata calls notFound", async () => {
    // Ported from Next.js: test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.7/test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
    const response = await fetch(`${baseUrl}/metadata-streaming-not-found`, {
      headers: { "user-agent": "HeadlessChrome" },
    });
    expect(response.status).toBe(200);

    const html = await response.text();
    // Count title elements like Next's cheerio assertion does: the inline RSC
    // payload scripts carry the same markup as text.
    const markup = html
      .split("<script")
      .map((part, index) =>
        index === 0 ? part : part.slice(part.indexOf("</script>") + "</script>".length),
      )
      .join("");
    expect(markup.match(/<title>/g) ?? []).toHaveLength(1);
    expect(markup).toContain("<title>Streamed not-found metadata</title>");

    const rscResponse = await fetchRsc(baseUrl, "/metadata-streaming-not-found", {
      headers: { Accept: "text/x-component", RSC: "1", "user-agent": "HeadlessChrome" },
    });
    expect(rscResponse.status).toBe(200);
    const flight = await rscResponse.text();
    expect(flight).toContain("Streamed not-found metadata");
    expect(flight).toContain("NEXT_HTTP_ERROR_FALLBACK;404");
  });

  it("omits searchParams from deferred not-found convention metadata", async () => {
    // Next.js puts page.tsx in a synthetic __PAGE__ loader-tree child, so the
    // containing not-found convention receives layout-style { params } props.
    // Verified against Next.js 16.2.7 production behavior.
    const response = await fetch(
      `${baseUrl}/metadata-streaming-not-found-search-params?source=search`,
      { headers: { "user-agent": "HeadlessChrome" } },
    );
    expect(response.status).toBe(200);

    const html = await response.text();
    expect(html).toContain("<title>Streamed not-found search=false source=missing</title>");
  });

  it("uses an active slot's local not-found metadata convention", async () => {
    // Ported from Next.js loader-tree error-convention traversal:
    // packages/next/src/lib/metadata/resolve-metadata.ts
    const response = await fetch(`${baseUrl}/metadata-streaming-slot-not-found`, {
      headers: { "user-agent": "HeadlessChrome" },
    });
    expect(response.status).toBe(200);

    const html = await response.text();
    expect(html).toContain("<title>Slot-local not-found metadata</title>");
    expect(html).not.toContain("<title>Primary not-found metadata</title>");
  });

  it("reports server component render errors via instrumentation in production", async () => {
    const resetRes = await fetch(`${baseUrl}/api/instrumentation-test`, {
      method: "DELETE",
    });
    expect(resetRes.status).toBe(200);

    const errorRes = await fetch(`${baseUrl}/error-server-test`);
    expect(errorRes.status).toBe(500);

    await new Promise((resolve) => setTimeout(resolve, 200));

    const stateRes = await fetch(`${baseUrl}/api/instrumentation-test`);
    expect(stateRes.status).toBe(200);
    const state = await stateRes.json();

    expect(state.errors).toHaveLength(1);

    const err = state.errors[0];
    expect(err.message).toBe("Server component error");
    expect(err.path).toBe("/error-server-test");
    expect(err.method).toBe("GET");
    expect(err.routerKind).toBe("App Router");
    expect(err.routePath).toBe("/error-server-test");
    expect(err.routeType).toBe("render");
  });

  it("returns 400 for malformed percent-encoded path (not crash)", async () => {
    const res = await fetch(`${baseUrl}/%E0%A4%A`);
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain("Bad Request");
  });

  it("returns 400 for bare percent sign in path (not crash)", async () => {
    const res = await fetch(`${baseUrl}/%`);
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain("Bad Request");
  });

  it("revalidateTag invalidates App Router ISR page entries by fetch tag", async () => {
    const res1 = await fetch(`${baseUrl}/revalidate-tag-test`);
    expect(res1.status).toBe(200);
    const html1 = await res1.text();
    const reqId1 = extractRequestId(html1);
    expect(reqId1).toBeTruthy();

    const res2 = await fetch(`${baseUrl}/revalidate-tag-test`);
    expect(res2.status).toBe(200);
    const html2 = await res2.text();
    const reqId2 = extractRequestId(html2);
    expect(reqId2).toBe(reqId1);
    expect(res2.headers.get("x-vinext-cache")).toBe("HIT");

    const tagRes = await fetch(`${baseUrl}/api/revalidate-tag`);
    expect(tagRes.status).toBe(200);
    expect(await tagRes.text()).toBe("ok");

    const res3 = await fetch(`${baseUrl}/revalidate-tag-test`);
    expect(res3.status).toBe(200);
    const html3 = await res3.text();
    const reqId3 = extractRequestId(html3);
    expect(reqId3).toBeTruthy();
    expect(reqId3).not.toBe(reqId1);
    expect(res3.headers.get("x-vinext-cache")).toBe("MISS");
  });

  it("revalidatePath invalidates App Router ISR page entries by path tag", async () => {
    const res1 = await fetch(`${baseUrl}/revalidate-tag-test`);
    expect(res1.status).toBe(200);
    const html1 = await res1.text();
    const reqId1 = extractRequestId(html1);
    expect(reqId1).toBeTruthy();

    const res2 = await fetch(`${baseUrl}/revalidate-tag-test`);
    expect(res2.status).toBe(200);
    const html2 = await res2.text();
    const reqId2 = extractRequestId(html2);
    expect(reqId2).toBe(reqId1);
    expect(res2.headers.get("x-vinext-cache")).toBe("HIT");

    const pathRes = await fetch(`${baseUrl}/api/revalidate-path`);
    expect(pathRes.status).toBe(200);
    expect(await pathRes.text()).toBe("ok");

    const res3 = await fetch(`${baseUrl}/revalidate-tag-test`);
    expect(res3.status).toBe(200);
    const html3 = await res3.text();
    const reqId3 = extractRequestId(html3);
    expect(reqId3).toBeTruthy();
    expect(reqId3).not.toBe(reqId1);
    expect(res3.headers.get("x-vinext-cache")).toBe("MISS");
  });

  describe("revalidatePath with rewrites", () => {
    // Ported from Next.js: test/e2e/app-dir/revalidate-path-with-rewrites/revalidate-path-with-rewrites.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/revalidate-path-with-rewrites/revalidate-path-with-rewrites.test.ts
    //
    // The upstream fixture fetches https://next-data-api-endpoint.vercel.app/api/random.
    // This fixture uses a local text endpoint so the same force-cache/revalidatePath
    // contract is exercised without an external network dependency.
    it("static page should revalidate a static page that was rewritten", async () => {
      await expectRewrittenPathRevalidates("/static");
    });

    it("dynamic page should revalidate a dynamic page that was rewritten", async () => {
      await expectRewrittenPathRevalidates("/dynamic");
    });

    // Coverage for the cacheComponents: true path — the sibling tests above exercise
    // the default disabled case. The define contract must stay consistent between the
    // config-load-time environment (used by next.config rewrites) and the bundled
    // boolean expression (used by the route handler).
    describe("with cacheComponents enabled", () => {
      // As Next.js builds this case with `--debug-build-paths '!app/legacy/**/*'`,
      // copy only the App Router routes it requests: the rest of app-basic
      // exports route segment config that cacheComponents rejects.
      const cacheComponentsAppDirs = new Set([
        "api",
        "api/revalidate",
        "cache-components",
        "components",
      ]);
      const fixtureRoot = useFixtureBuild(
        () =>
          copyAppBasicFixture("vinext-app-cache-components-rewrite-", (src) => {
            const rel = path.relative(APP_FIXTURE_DIR, src);
            if (rel === "dist" || rel.startsWith(`dist${path.sep}`)) return false;
            const parts = rel.split(path.sep);
            if (parts[0] !== "app" || parts.length < 2) return true;
            if (parts.length === 2 && fs.statSync(src).isFile()) return true;
            const appRel = parts.slice(1).join("/");
            return (
              cacheComponentsAppDirs.has(appRel) ||
              appRel.startsWith("api/revalidate/") ||
              appRel.startsWith("cache-components/") ||
              appRel.startsWith("components/")
            );
          }),
        (root) => {
          addAppBasicNextConfigOptions(root, "\n  cacheComponents: true,");
          // Set the env var so next.config.ts rewrites resolve to the cache-components
          // prefix (the config is evaluated at load time, before the Vite define replaces
          // process.env.__NEXT_CACHE_COMPONENTS with the bundled boolean).
          process.env.__NEXT_CACHE_COMPONENTS = "true";
        },
      );
      afterAll(() => {
        delete process.env.__NEXT_CACHE_COMPONENTS;
      });

      it("static page should revalidate a rewritten page with cacheComponents enabled", async () => {
        const tmpBaseUrl = await startFixtureProdServer(path.join(fixtureRoot(), "dist"), {
          noCompression: true,
        });

        await expectRewrittenPathRevalidates("/static", tmpBaseUrl);
        await expectRewrittenPathRevalidates("/dynamic", tmpBaseUrl);
      });
    });
  });

  it("dedupes identical no-store fetches across metadata and page render during ISR background regeneration", async () => {
    await withCountingFetchTarget(async (targetUrl, getRequestCount) => {
      process.env.TEST_FETCH_DEDUPE_TARGET = targetUrl;
      try {
        const warmRes = await fetch(`${baseUrl}/fetch-dedupe-isr-metadata`);
        expect(warmRes.status).toBe(200);
        expect(await warmRes.text()).toContain("<title>ISR Product 1</title>");
        expect(getRequestCount()).toBe(1);

        await new Promise((resolve) => setTimeout(resolve, 1500));

        const staleRes = await fetch(`${baseUrl}/fetch-dedupe-isr-metadata`);
        expect(staleRes.status).toBe(200);
        await staleRes.arrayBuffer();

        await waitForCondition(() => getRequestCount() > 1, {
          intervalMs: 100,
          timeoutMs: 3000,
        });
        // Poll for count stabilization rather than assuming a fixed window —
        // a stray third fetch would betray dedupe leaking across the
        // metadata + page boundary in background regeneration.
        let stableCount = getRequestCount();
        let stableSince = Date.now();
        while (Date.now() - stableSince < 500) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          const current = getRequestCount();
          if (current !== stableCount) {
            stableCount = current;
            stableSince = Date.now();
          }
        }

        expect(stableCount).toBe(2);
      } finally {
        delete process.env.TEST_FETCH_DEDUPE_TARGET;
      }
    });
  });

  it("page ISR + searchParams: RSC requests stay dynamic instead of serving cached query data", async () => {
    const res1 = await fetchRsc(baseUrl, "/isr-dynamic-search?filter=crimson", {
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("content-type")).toContain("text/x-component");
    expect(res1.headers.get("x-vinext-cache")).toBeNull();
    const rsc1 = await res1.text();
    expect(rsc1).toContain("crimson");

    const res2 = await fetchRsc(baseUrl, "/isr-dynamic-search?filter=indigo", {
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    expect(res2.status).toBe(200);
    expect(res2.headers.get("x-vinext-cache")).toBeNull();
    const rsc2 = await res2.text();
    expect(rsc2).toContain("indigo");
    expect(rsc2).not.toContain("crimson");
  });

  it("page ISR + searchParams: HTML requests also skip ISR caching", async () => {
    const res1 = await fetch(`${baseUrl}/isr-dynamic-search?filter=alpha`);
    expect(res1.status).toBe(200);
    expect(res1.headers.get("x-vinext-cache")).toBeNull();
    const html1 = await res1.text();
    expect(html1).toContain("alpha");

    const res2 = await fetch(`${baseUrl}/isr-dynamic-search?filter=beta`);
    expect(res2.status).toBe(200);
    expect(res2.headers.get("x-vinext-cache")).toBeNull();
    const html2 = await res2.text();
    expect(html2).toContain("beta");
    expect(html2).not.toContain('"filter">alpha<');
  });

  // Route handler ISR caching tests
  // These tests are ORDER-DEPENDENT: they share a single production server and
  // /api/static-data cache state persists across tests. HIT depends on MISS
  // having run first, STALE re-warms explicitly. Take care when adding new tests.
  // Fixture: /api/static-data exports revalidate = 1 and returns { timestamp: Date.now() }
  it("route handler ISR: first GET returns MISS", async () => {
    const res = await fetch(`${baseUrl}/api/static-data`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-vinext-cache")).toBe("MISS");
  });

  it("route handler ISR: second GET returns cached response (HIT)", async () => {
    // First request populates cache
    const res1 = await fetch(`${baseUrl}/api/static-data`);
    const body1 = await res1.json();
    expect(res1.status).toBe(200);

    // Second request should be a cache hit with identical response
    const res2 = await fetch(`${baseUrl}/api/static-data`);
    const body2 = await res2.json();
    expect(res2.status).toBe(200);
    expect(body2.timestamp).toBe(body1.timestamp);
    expect(res2.headers.get("x-vinext-cache")).toBe("HIT");
  });

  it("route handler ISR: POST bypasses cache", async () => {
    // POST should never be cached even with revalidate set on GET
    const res = await fetch(`${baseUrl}/api/static-data`, { method: "POST" });
    // /api/static-data only exports GET, POST should be 405
    expect(res.status).toBe(405);
    expect(res.headers.get("x-vinext-cache")).toBeNull();
  });

  it("route handler ISR: dynamic handler (reads headers()) is not cached", async () => {
    // /api/dynamic-request-data exports revalidate=60 but reads headers() and cookies()
    const res1 = await fetch(`${baseUrl}/api/dynamic-request-data`, {
      headers: { "x-test-ping": "a" },
    });
    const res2 = await fetch(`${baseUrl}/api/dynamic-request-data`, {
      headers: { "x-test-ping": "b" },
    });
    // Dynamic usage should prevent ISR caching
    expect(res1.headers.get("x-vinext-cache")).toBeNull();
    expect(res2.headers.get("x-vinext-cache")).toBeNull();
  });

  it("route handler ISR: direct request.headers access is not cached", async () => {
    const res1 = await fetch(`${baseUrl}/api/dynamic-request-headers`, {
      headers: { "x-test-ping": "a" },
    });
    const res2 = await fetch(`${baseUrl}/api/dynamic-request-headers`, {
      headers: { "x-test-ping": "b" },
    });

    expect(await res1.json()).toEqual({ ping: "a" });
    expect(await res2.json()).toEqual({ ping: "b" });
    expect(res1.headers.get("x-vinext-cache")).toBeNull();
    expect(res2.headers.get("x-vinext-cache")).toBeNull();
  });

  it("route handler ISR: request.url query access is not cached", async () => {
    const res1 = await fetch(`${baseUrl}/api/dynamic-request-url?ping=a`);
    const res2 = await fetch(`${baseUrl}/api/dynamic-request-url?ping=b`);

    expect(await res1.json()).toEqual({ ping: "a" });
    expect(await res2.json()).toEqual({ ping: "b" });
    expect(res1.headers.get("x-vinext-cache")).toBeNull();
    expect(res2.headers.get("x-vinext-cache")).toBeNull();
  });

  // Node's parser keeps a `#fragment` sent on the request line; Next.js drops
  // it before handlers run, so it never reaches the pathname-keyed entry.
  it("route handler ISR: drops a request-line fragment like Next.js", async () => {
    const url = new URL(`${baseUrl}/api/isr-url-fragment`);
    const planted = await rawHttpRequest(url, { path: "/api/isr-url-fragment#planted" });
    expect(planted.status).toBe(200);
    expect(JSON.parse(planted.body.toString())).toEqual({
      pathname: "/api/isr-url-fragment",
      hash: "",
    });

    const visitor = await fetch(url);
    expect(visitor.headers.get("x-vinext-cache")).toBe("HIT");
    expect(await visitor.json()).toEqual({ pathname: "/api/isr-url-fragment", hash: "" });
  });

  it("route handler ISR: handler-set Cache-Control skips ISR caching", async () => {
    // /api/custom-cache exports revalidate=60 but sets its own Cache-Control
    const res1 = await fetch(`${baseUrl}/api/custom-cache`);
    const res2 = await fetch(`${baseUrl}/api/custom-cache`);
    // Handler controls caching — ISR should not interfere
    expect(res1.headers.get("x-vinext-cache")).toBeNull();
    expect(res2.headers.get("x-vinext-cache")).toBeNull();
  });

  it("route handler ISR: force-dynamic handler is not cached", async () => {
    // /api/force-dynamic-revalidate exports revalidate=60 AND dynamic="force-dynamic"
    const res1 = await fetch(`${baseUrl}/api/force-dynamic-revalidate`);
    const res2 = await fetch(`${baseUrl}/api/force-dynamic-revalidate`);
    expect(res1.headers.get("x-vinext-cache")).toBeNull();
    expect(res2.headers.get("x-vinext-cache")).toBeNull();
  });

  it("route handler ISR: STALE serves stale data and triggers background regen", async () => {
    // /api/static-data has revalidate=1
    // Cache may already be warm from earlier tests — ensure we have a known timestamp
    const warm = await fetch(`${baseUrl}/api/static-data`);
    const warmBody = await warm.json();
    const cachedTimestamp = warmBody.timestamp;

    // Wait for cache entry to become stale (revalidate=1, generous margin for slow CI)
    await new Promise((resolve) => setTimeout(resolve, 2000));

    // STALE — serves stale data, triggers background regen.
    // The stale response must return quickly: it must NOT block on the
    // background regeneration. Measure total duration to catch regressions.
    const staleStart = Date.now();
    const staleRes = await fetch(`${baseUrl}/api/static-data`);
    const staleDuration = Date.now() - staleStart;
    expect(staleRes.headers.get("x-vinext-cache")).toBe("STALE");
    const staleBody = await staleRes.json();
    expect(staleBody.timestamp).toBe(cachedTimestamp); // Still the old data

    // The stale response must arrive promptly; background regen runs
    // out-of-band via ctx.waitUntil(). Allow 500ms for cold-start latency.
    expect(staleDuration).toBeLessThan(500);

    // Poll until background regen completes (up to 5s)
    const deadline = Date.now() + 5000;
    let freshRes: Response;
    let freshBody: { timestamp: number };
    do {
      await new Promise((resolve) => setTimeout(resolve, 500));
      freshRes = await fetch(`${baseUrl}/api/static-data`);
      freshBody = await freshRes.json();
    } while (freshRes.headers.get("x-vinext-cache") !== "HIT" && Date.now() < deadline);

    // HIT — fresh data from background regen
    expect(freshRes.headers.get("x-vinext-cache")).toBe("HIT");
    expect(freshBody.timestamp).not.toBe(cachedTimestamp); // New data
  });

  // Test pattern ported from Next.js:
  // test/e2e/app-dir/use-cache-swr/use-cache-swr.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-swr/use-cache-swr.test.ts
  // (adapted from "use cache" SWR to route handler ISR with export const revalidate)
  it("route handler ISR: STALE completes quickly without blocking on background regen", async () => {
    // /api/slow-isr has revalidate=1 and a 1s handler delay.
    // Populate the cache (cold request, takes ~1s).
    const coldStart = Date.now();
    const cold = await fetch(`${baseUrl}/api/slow-isr`);
    expect(cold.status).toBe(200);
    const coldBody = await cold.json();
    const coldDuration = Date.now() - coldStart;
    expect(coldDuration).toBeGreaterThanOrEqual(700); // roughly 1s handler delay

    // Wait for the 1s revalidate window to expire.
    await new Promise((resolve) => setTimeout(resolve, 1500));

    // Stale request: must return the cached value quickly (< 500ms), not
    // the full 1s handler duration. If the response is blocked on background
    // regeneration, this will take ≥ 1s and fail.
    const staleStart = Date.now();
    const stale = await fetch(`${baseUrl}/api/slow-isr`);
    const staleDuration = Date.now() - staleStart;
    expect(stale.headers.get("x-vinext-cache")).toBe("STALE");
    const staleBody = await stale.json();
    expect(staleBody.timestamp).toBe(coldBody.timestamp); // Still the old data
    expect(staleDuration).toBeLessThan(500);

    // Wait for background regen to complete, then verify fresh data.
    const deadline = Date.now() + 5000;
    let freshRes: Response;
    let freshBody: { timestamp: number };
    do {
      await new Promise((resolve) => setTimeout(resolve, 500));
      freshRes = await fetch(`${baseUrl}/api/slow-isr`);
      freshBody = await freshRes.json();
    } while (freshRes.headers.get("x-vinext-cache") !== "HIT" && Date.now() < deadline);

    expect(freshRes.headers.get("x-vinext-cache")).toBe("HIT");
    expect(freshBody.timestamp).not.toBe(coldBody.timestamp);
  });

  // Next.js keeps a page's document and RSC payload in one entry, so an RSC
  // request that finds it stale regenerates the document too.
  // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/templates/app-page.ts
  it("App Router ISR: a stale RSC request regenerates the page's document too", async () => {
    const readTimestamp = (html: string) =>
      html.replaceAll("<!-- -->", "").match(/data-testid="timestamp"[^>]*>(\d+)/)?.[1];
    const fetchPayload = () => fetchRsc(baseUrl, "/isr-test");

    // An HTML render stores both entries; let them go stale (revalidate = 1).
    const filled = await fetch(`${baseUrl}/isr-test`);
    const filledTimestamp = readTimestamp(await filled.text());
    expect(filledTimestamp).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 2000));

    // Only RSC requests reach the page until its RSC entry regenerates.
    const stale = await fetchPayload();
    await stale.arrayBuffer();
    expect(stale.headers.get("x-vinext-cache")).toBe("STALE");
    await waitForCondition(
      async () => {
        const res = await fetchPayload();
        await res.arrayBuffer();
        return res.headers.get("x-vinext-cache") === "HIT";
      },
      { timeoutMs: 5000 },
    );

    const document = await fetch(`${baseUrl}/isr-test`);
    const documentTimestamp = readTimestamp(await document.text());
    expect(documentTimestamp).toBeTruthy();
    expect(documentTimestamp).not.toBe(filledTimestamp);
  });

  // Next.js keeps a page's document and RSC payload in one entry, so an RSC
  // miss stores the document too.
  // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/templates/app-page.ts
  it("App Router ISR: an RSC miss stores the page's document too", async () => {
    const pathname = "/route-cache-identity/rsc-miss-document";
    const fetchPayload = () => fetchRsc(baseUrl, pathname);
    const miss = await fetchPayload();
    await miss.arrayBuffer();
    expect(miss.headers.get("x-vinext-cache")).toBe("MISS");
    await waitForCondition(async () => {
      const res = await fetchPayload();
      await res.arrayBuffer();
      return res.headers.get("x-vinext-cache") === "HIT";
    });

    const document = await fetch(`${baseUrl}${pathname}`);
    expect(document.headers.get("x-vinext-cache")).toBe("HIT");
    expect(await document.text()).toContain("CACHE_IDENTITY_CATCH_ALL:<!-- -->rsc-miss-document");
  });

  // Next.js prerenders a page's document beside its payload, so a client page
  // that reads its searchParams makes the route dynamic. An RSC miss renders
  // the document too, so it stores neither part.
  it("App Router ISR: an RSC miss for a client page that reads searchParams stores nothing", async () => {
    const pathname = "/client-page-search-params";
    const fetchPayload = (q: string) => fetchRsc(baseUrl, `${pathname}?q=${q}`);
    const miss = await fetchPayload("first");
    await miss.arrayBuffer();
    // Give the background cache write time to settle.
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const rsc = await fetchPayload("second");
    await rsc.arrayBuffer();
    expect(rsc.headers.get("x-vinext-cache")).not.toBe("HIT");
    const document = await fetch(`${baseUrl}${pathname}?q=document`);
    expect(document.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(await document.text()).toContain('data-testid="client-page-search-params-q">document<');
  });

  it("route handler ISR: auto-HEAD returns cached headers with empty body", async () => {
    // Ensure cache is warm
    const getRes = await fetch(`${baseUrl}/api/static-data`);
    await getRes.text();
    const cacheHeader = getRes.headers.get("x-vinext-cache");
    expect(cacheHeader === "MISS" || cacheHeader === "HIT" || cacheHeader === "STALE").toBe(true);

    // HEAD against a GET-only route should return cached headers, no body
    const headRes = await fetch(`${baseUrl}/api/static-data`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("x-vinext-cache")).toBe("HIT");
    const body = await headRes.text();
    expect(body).toBe("");
  });

  // Regression for issue #1453 (route-handler revalidate sub-part): a route
  // handler whose body comes from a `"use cache"` function tagged with
  // `cacheTag()` must be evictable via `revalidateTag()`. `cacheTag()` tags
  // declared inside `"use cache"` were attached only to the inner data cache
  // entry and never propagated to the surrounding route-handler ISR entry, so
  // `revalidateTag()` left the cached route-handler response in place.
  // Fixtures: /api/use-cache-tagged (no revalidate window, tagged via
  // cacheTag("use-cache-rh-tag")) + /api/revalidate-use-cache-rh-tag.
  it("route handler ISR: revalidateTag evicts a 'use cache' cacheTag()-tagged route handler", async () => {
    // Cold request populates the cache.
    const res1 = await fetch(`${baseUrl}/api/use-cache-tagged`);
    expect(res1.status).toBe(200);
    expect(res1.headers.get("x-vinext-cache")).toBe("MISS");
    const body1 = await res1.json();

    // Second request HITs the cache — there is no revalidate window, so the
    // timestamp is stable until the tag is invalidated.
    const res2 = await fetch(`${baseUrl}/api/use-cache-tagged`);
    expect(res2.headers.get("x-vinext-cache")).toBe("HIT");
    const body2 = await res2.json();
    expect(body2.timestamp).toBe(body1.timestamp);

    // Invalidate the cacheTag declared inside the "use cache" function.
    const tagRes = await fetch(`${baseUrl}/api/revalidate-use-cache-rh-tag`);
    expect(tagRes.status).toBe(200);
    expect(await tagRes.text()).toBe("ok");

    // The next request must miss the cache and produce a fresh timestamp.
    const res3 = await fetch(`${baseUrl}/api/use-cache-tagged`);
    expect(res3.headers.get("x-vinext-cache")).toBe("MISS");
    const body3 = await res3.json();
    expect(body3.timestamp).not.toBe(body1.timestamp);
  });

  // Ported from Next.js: test/e2e/app-dir/use-cache-with-server-function-props
  // ("should be able to use nested cache functions as props").
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-with-server-function-props/use-cache-with-server-function-props.test.ts
  //
  // Inline "use cache" functions defined inside a cached component and passed
  // as props to a client component must (a) serialize as server references in
  // the RSC payload and (b) resolve back through the production
  // server-references manifest on the action POST. (b) can only fail in
  // production builds — the manifest is keyed by the plugin-rsc normalised
  // reference key and generated from serverReferenceMetaMap — so this test
  // must run against the built output, not the dev server.
  it("resolves nested 'use cache' functions passed as props when invoked as actions", async () => {
    const res = await fetch(`${baseUrl}/use-cache-nested-fn-props`);
    expect(res.status).toBe(200);
    const html = await res.text();

    // React Flight encodes server-function props with the `$h` token used by
    // this React build's SERVER_DECODE_REFERENCE_PREFIX path. Keep this
    // assertion next to the action round-trip so the test proves both halves:
    // the payload uses the server-reference encoding and the decoded reference
    // resolves through vinext's production manifest below.
    expect(html).toContain('\\"getDate\\":\\"$h');

    // Cache references keep plugin-rsc's module key while replacing the
    // derivable export name with an independently keyed alias.
    const refIds = [...new Set(html.match(/[0-9a-f]{12}#\$\$vinext_cache_[0-9a-f]{64}/g) ?? [])];
    expect(refIds.length).toBe(3);
    const [getDateRefId, getRandomRefId, getMessageRefId] = refIds;

    // The fixture's getMessage closes over this string. Match Next.js and
    // plugin-rsc's "use server" transform by serializing an encrypted binding,
    // never the plaintext capture, into the Flight payload.
    const capturedScopeValue = "closure-captured-bound-arg-vinext";
    expect(html).not.toContain(capturedScopeValue);
    const encryptedBoundArgs = [
      ...new Set(
        [...html.matchAll(/[0-9a-f]+:\\"([A-Za-z0-9+/=]{64,})\\"/g)].map((match) => match[1]),
      ),
    ];
    expect(encryptedBoundArgs).toHaveLength(2);
    const encryptedCaptureEnvelopes = encryptedBoundArgs.map((encrypted) => ({
      type: "use-cache-captures",
      encrypted,
    }));

    const invokeAction = async (actionId: string, args: unknown[] = []): Promise<string> => {
      const actionRes = await fetchRsc(baseUrl, "/use-cache-nested-fn-props", {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          "x-rsc-action": actionId,
        },
        body: JSON.stringify(args),
      });
      expect(actionRes.status).toBe(200);
      expect(actionRes.headers.get("x-nextjs-action-not-found")).toBeNull();
      const text = await actionRes.text();
      expect(text).not.toContain("Server action not found");
      return text;
    };

    const isoDateRegExp = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/;
    const date1 = (await invokeAction(getDateRefId)).match(isoDateRegExp)?.[0];
    expect(date1).toBeDefined();

    // The resolved server reference is the cached wrapper (Next.js parity:
    // the exported cached binding IS the server reference), so a second
    // invocation with identical arguments returns the cached value.
    const date2 = (await invokeAction(getDateRefId)).match(isoDateRegExp)?.[0];
    expect(date2).toBe(date1);

    const randomText = await invokeAction(getRandomRefId);
    expect(randomText).toMatch(/\d+\.\d+/);

    // Closure round-trip: the client sends the encrypted binding ahead of the
    // call args. The server-reference wrapper decrypts it before entering the
    // cached function, so plaintext values still determine the cache key.
    const messageRegExpFor = (boundArg: string): RegExp =>
      new RegExp(`message:${boundArg}:[0-9.e+-]+`);
    const resolveCapturedMessage = async () => {
      for (const envelope of encryptedCaptureEnvelopes) {
        const response = await invokeAction(getMessageRefId, [envelope]);
        const message = response.match(messageRegExpFor(capturedScopeValue))?.[0];
        if (message) {
          return { envelope, message };
        }
      }
    };
    const capturedMessage = await resolveCapturedMessage();
    if (!capturedMessage) {
      throw new Error(`No encrypted binding resolved to ${capturedScopeValue}`);
    }

    // Cached-invoke semantics for the closure-BOUND path, mirroring the
    // getDate assertion above so caching is pinned across both paths
    // (unbound getDate AND bound getMessage): the fixture appends a
    // Math.random() suffix, so a second invocation with the same bound arg
    // can only return the identical value if the bound arg produced the same
    // cache key and the entry was hit (a recompute would change the suffix).
    const message2 = (await invokeAction(getMessageRefId, [capturedMessage.envelope])).match(
      messageRegExpFor(capturedScopeValue),
    )?.[0];
    expect(message2).toBe(capturedMessage.message);
  });

  // Next.js gives every server reference a build-secret-derived identity. A
  // server-only cache helper must not become remotely callable from only its
  // source path and export name.
  // https://github.com/vercel/next.js/blob/canary/crates/next-custom-transforms/src/transforms/server_actions.rs
  it("rejects an offline-derived reference for a hidden cache function", async () => {
    const anonymous = await fetch(`${baseUrl}/use-cache-hidden-reference?record=victim`);
    expect(anonymous.status).toBe(200);
    expect(await anonymous.text()).toContain("FORBIDDEN");

    const victim = await fetch(`${baseUrl}/use-cache-hidden-reference?record=victim`, {
      headers: { Authorization: "Bearer fixture-victim-session" },
    });
    expect(victim.status).toBe(200);
    expect(await victim.text()).toContain("VICTIM_PRIVATE_RECORD");

    const predictableReferenceKey = createHash("sha256")
      .update("app/use-cache-hidden-reference/records.ts")
      .digest("hex")
      .slice(0, 12);
    const response = await fetchRsc(baseUrl, "/use-cache-hidden-reference", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "x-rsc-action": `${predictableReferenceKey}#readRecord`,
      },
      body: JSON.stringify(["victim"]),
    });
    const payload = await response.text();

    expect(response.status).toBe(409);
    expect(response.headers.get("x-nextjs-action-not-found")).toBe("1");
    expect(payload).not.toContain("VICTIM_PRIVATE_RECORD");
  });

  // Ported from Next.js:
  // test/e2e/app-dir/actions-unrecognized/actions-unrecognized.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/actions-unrecognized/actions-unrecognized.test.ts
  // test/e2e/app-dir/no-server-actions/no-server-actions.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/no-server-actions/no-server-actions.test.ts
  // Production ids are `<12-hex reference key>#<export>`: a malformed id is a
  // 400, a well-formed id that isn't in this build is a 409. Any 42-character
  // id (Next.js' own format, `'0'.repeat(42)` in those tests) is well-formed
  // too, as a client still running the app's earlier Next.js build sends one.
  it.each([
    { idType: "malformed", actionId: "123", status: 400, body: "Invalid Server Action request." },
    {
      idType: "well-formed but unavailable",
      actionId: "0123456789ab#missingAction",
      status: 409,
      body: "Server Action unavailable.",
    },
    {
      idType: "Next.js-format but unavailable",
      actionId: "0".repeat(42),
      status: 409,
      body: "Server Action unavailable.",
    },
  ])("rejects fetch and MPA actions with a $idType id", async ({ actionId, status, body }) => {
    const fetchAction = await fetch(`${baseUrl}/about`, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8", "Next-Action": actionId },
      body: "[]",
    });
    expect(fetchAction.status).toBe(status);
    expect(fetchAction.headers.get("x-nextjs-action-not-found")).toBe("1");
    expect(fetchAction.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await fetchAction.text()).toBe(body);

    const form = new FormData();
    form.append(`$ACTION_ID_${actionId}`, "");
    const formAction = await fetch(`${baseUrl}/about`, {
      method: "POST",
      headers: { Origin: baseUrl },
      body: form,
    });
    expect(formAction.status).toBe(status);
    expect(formAction.headers.get("x-nextjs-action-not-found")).toBe("1");
    expect(formAction.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await formAction.text()).toBe(body);
  });

  // Next.js' getActionModIdOrError() runs before a non-multipart fetch body is
  // read, so a stale action answers 409 rather than the body-size error. In a
  // build, the action-owner manifest settles that before the body limit.
  it("rejects a stale non-multipart fetch action with 409 before its body limit", async () => {
    // The server answers without reading the body, then drops the connection,
    // so this request gets a socket of its own rather than one fetch() could
    // hand to the next test.
    const res = await rawHttpRequest(new URL("/about", baseUrl), {
      method: "POST",
      agent: false,
      headers: {
        connection: "close",
        "content-type": "text/plain;charset=UTF-8",
        "next-action": "0123456789ab#missingAction",
      },
      body: `"${"x".repeat(2 * 1024 * 1024)}"`,
    });
    expect(res.status).toBe(409);
    expect(res.headers["x-nextjs-action-not-found"]).toBe("1");
    expect(res.body.toString()).toBe("Server Action unavailable.");
  });

  // Ported from Next.js: test/e2e/app-dir/actions-unrecognized/actions-unrecognized.test.ts
  // Next.js answers a URL-encoded fetch action with the not-found page before
  // it classifies the action id, ahead of action forwarding.
  it.each(["/non-existent-route", "/about"])(
    "answers a URL-encoded fetch action to %s with the not-found page",
    async (pathname) => {
      const res = await fetch(`${baseUrl}${pathname}`, {
        method: "POST",
        headers: {
          "next-action": "0123456789ab#missingAction",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "foo=bar",
      });
      expect(res.status).toBe(404);
      expect(res.headers.get("x-nextjs-action-not-found")).toBeNull();
      expect(res.headers.get("content-type")).toMatch(/^text\/html/);
      await res.text();
    },
  );

  // Next.js answers an RSC request before it calls the action handler, so a
  // URL-encoded fetch action with `RSC: 1` gets its page's Flight response.
  it("answers a URL-encoded RSC fetch action with the page's Flight response", async () => {
    const res = await fetchRsc(baseUrl, "/about", {
      method: "POST",
      headers: {
        "next-action": "0123456789ab#missingAction",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "foo=bar",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-nextjs-action-not-found")).toBeNull();
    expect(res.headers.get("content-type")).toMatch(/^text\/x-component/);
    await res.text();
  });

  it("rejects an MPA form POST that carries no Server Action with 400", async () => {
    const form = new FormData();
    form.append("test", "value");
    const res = await fetch(`${baseUrl}/about`, {
      method: "POST",
      headers: { Origin: baseUrl },
      body: form,
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("x-nextjs-action-not-found")).toBe("1");
    expect(await res.text()).toBe("Invalid Server Action request.");
  });

  it("middleware request header overrides still apply after middleware calls headers() first", async () => {
    // Regression for a bug where a middleware that reads `next/headers` →
    // `headers()` *before* returning `NextResponse.next({ request: { headers } })`
    // leaked the pre-override snapshot into the Server Component.
    //
    // The `headers()` call cached the sealed read-only Headers view on the
    // shared HeadersContext (`ctx.readonlyHeaders = _sealHeaders(ctx.headers)`).
    // `applyMiddlewareRequestHeaders()` then replaced `ctx.headers` with the
    // override view but did not invalidate the cached sealed snapshot, so the
    // Server Component's subsequent `headers()` call returned the original
    // pre-override request headers.
    //
    // Discovered with @clerk/nextjs, whose `clerkClient()` calls
    // `await headers()` via its internal `buildRequestLike()` helper during
    // middleware execution. Clerk's `auth()` in a Server Component then threw
    //
    //   "auth() was called but Clerk can't detect usage of clerkMiddleware()"
    //
    // because Clerk's own x-clerk-auth-* request header overrides never
    // reached the render. The fixture middleware reproduces the same prime-
    // then-override sequence without a Clerk dependency by calling
    // `await headers()` first and then returning the override response.
    //
    // The test runs against the production server (startProdServer) because
    // the bug only manifests on the inline RSC entry path that wraps the
    // entire request — including middleware execution — in the headers
    // context. The dev-mode middleware path runs middleware before the
    // headers context exists, so calling `headers()` from middleware is
    // instead an immediate error there.
    const res = await fetch(`${baseUrl}/header-override-after-prior-access`, {
      headers: {
        authorization: "Bearer secret",
        cookie: "a=1; b=2",
      },
    });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="authorization">null<');
    expect(html).toContain('id="cookie">null<');
    expect(html).toContain('id="middleware-header">hello-from-middleware<');
    expect(html).toContain('id="cookie-count">0<');
  });

  // Regression for cloudflare/vinext#1480: a node-runtime middleware that
  // matches the action path and reads the request body on POST (then falls
  // through with `NextResponse.next()`) must not prevent the server-action
  // POST from being intercepted and executed. The app-basic middleware matches
  // `/nextjs-compat/action-node-mw` and consumes the body for POSTs, mirroring
  // Next.js' `middleware-node.js`. This runs against the production server
  // because the upstream failure surfaced in the deploy suite.
  it("dispatches a server action POST under a body-reading node middleware", async () => {
    const html = await (await fetch(`${baseUrl}/nextjs-compat/action-node-mw`)).text();
    // Production action ids are hashed; extract the id from the bound form's
    // `$ACTION_1:0` reference payload rather than hardcoding it.
    const refValue = html.match(/name="\$ACTION_[^"]*:0"\s+value="([^"]+)"/)?.[1];
    expect(refValue).toBeDefined();
    const decoded = refValue!.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    const actionId = JSON.parse(decoded).id as string;
    expect(actionId).toBeTruthy();

    const res = await fetchRsc(baseUrl, "/nextjs-compat/action-node-mw", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "x-rsc-action": actionId,
      },
      body: JSON.stringify(["world"]),
    });
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get("x-nextjs-action-not-found")).toBeNull();
    expect(text).not.toContain("Server action not found");
    expect(text).toContain("echo:world");
  });

  // Ported from Next.js:
  // test/e2e/app-dir/actions/app-action-size-limit-invalid.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/actions/app-action-size-limit-invalid.test.ts
  it("returns a Flight error for a streamed server action body overflow", async () => {
    const html = await (await fetch(`${baseUrl}/nextjs-compat/action-node-mw`)).text();
    const refValue = html.match(/name="\$ACTION_[^"]*:0"\s+value="([^"]+)"/)?.[1];
    expect(refValue).toBeDefined();
    const decoded = refValue!.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    const actionId = JSON.parse(decoded).id as string;

    const oversizedPayload = JSON.stringify(["x".repeat(2 * 1024 * 1024)]);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoded = new TextEncoder().encode(oversizedPayload);
        for (let offset = 0; offset < encoded.byteLength; offset += 64 * 1024) {
          controller.enqueue(encoded.subarray(offset, offset + 64 * 1024));
        }
        controller.close();
      },
    });

    const res = await fetchRsc(baseUrl, "/nextjs-compat/action-node-mw", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "x-rsc-action": actionId,
      },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const text = await res.text();

    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("text/x-component");
    expect(text).not.toContain("echo:");
  });
});

describe("App Router production server entry module identity", () => {
  const fixtureRoot = useFixtureBuild(() => copyAppBasicFixture("vinext-prod-entry-identity-"));

  // Regression test for cloudflare/vinext#1923.
  //
  // Chunks emitted by default Vite/Rolldown builds import the server entry
  // back by its bare path: modules shared between the entry's static graph
  // (middleware, instrumentation) and lazy
  // route chunks are hoisted into the entry chunk, and the lazy chunks then
  // import them via "../../index.js" (e.g. a plain `vite@8.0.16` SSR build
  // of an entry-shared module emits `import { t as shared } from
  // "../entry.js"` in the lazy chunk).
  // Node keys its ESM cache on the full URL *including the query string*, so
  // while the production server imported the entry as `index.js?t=<mtime>`,
  // a chunk's bare back-import evaluated the entire server bundle a second
  // time. Module-level singletons (db pools, service registries) then
  // silently diverged between the two copies: boot-time initialisation ran
  // on the server's instance while route handlers read the duplicate.
  //
  // The Vite+ toolchain this repo builds with enables rolldown's
  // shared-chunk extraction, so this fixture build does not naturally emit
  // the back-import. Recreate the default-Vite layout by prepending a bare
  // entry import to the lazy route chunk before starting the server.
  it("evaluates the server bundle once even when a chunk imports the entry back by bare path", async () => {
    const outDir = path.join(fixtureRoot(), "dist");
    const EVAL_COUNT_KEY = "__vinext_test_entry_evaluations__";

    try {
      const serverDir = path.join(outDir, "server");
      const entryPath = path.join(serverDir, "index.js");

      // Count evaluations of the server entry chunk itself. Imports hoist, so
      // the prepended statement runs first in the entry's own body each time
      // the module is evaluated.
      fs.writeFileSync(
        entryPath,
        `globalThis.${EVAL_COUNT_KEY} = [...(globalThis.${EVAL_COUNT_KEY} ?? []), import.meta.url];\n` +
          fs.readFileSync(entryPath, "utf-8"),
      );

      // Recreate the Rollup chunk layout: the lazy chunk for
      // /api/prod-singleton imports the entry back by bare path.
      const staticDir = path.join(serverDir, "_next", "static");
      const routeChunkNames = fs
        .readdirSync(staticDir)
        .filter(
          (name) =>
            name.endsWith(".js") &&
            fs
              .readFileSync(path.join(staticDir, name), "utf-8")
              .includes("x-vinext-prod-singleton"),
        );
      expect(routeChunkNames).toHaveLength(1);
      const routeChunkPath = path.join(staticDir, routeChunkNames[0]);
      fs.writeFileSync(
        routeChunkPath,
        `import "../../index.js";\n` + fs.readFileSync(routeChunkPath, "utf-8"),
      );

      const baseUrl = await startFixtureProdServer(outDir, { noCompression: true });

      expect(Reflect.get(globalThis, EVAL_COUNT_KEY)).toHaveLength(1);

      const res = await fetch(`${baseUrl}/api/prod-singleton`);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-vinext-prod-singleton")).toBe("1");
      const body = await res.json();

      // Loading the lazy route chunk pulled in the bare "../../index.js"
      // import; the server bundle must still have been evaluated only once.
      // (The recorded values are the import.meta.url of each evaluation, so
      // a failure shows which URLs the two module instances were keyed on.)
      expect(Reflect.get(globalThis, EVAL_COUNT_KEY)).toHaveLength(1);

      // The route handler reads the same module-level singleton instance
      // that boot-time instrumentation register() initialised. A duplicate
      // bundle instance would report null.
      expect(body).toEqual({ initializedBy: "instrumentation-register" });
    } finally {
      Reflect.deleteProperty(globalThis, EVAL_COUNT_KEY);
    }
  });
});

/**
 * With `cacheComponents: true`, `cookies()`, `headers()` and `connection()`
 * never resolve while the build prerenders a route, as in Next.js. The
 * prerender never runs the code after them, so a page that reads a cookie the
 * build doesn't have leaves the route dynamic without a prerender error. At
 * request time the same routes read the request.
 *
 * Ported from Next.js: test/e2e/app-dir/cache-components/cache-components.test.ts
 * ("should not have route specific errors")
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components/cache-components.test.ts
 * Source: packages/next/src/server/request/{cookies,headers,connection}.ts
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const PROD_SERVER_PATH = path.resolve(
  import.meta.dirname,
  "../packages/vinext/dist/server/prod-server.js",
);
const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-cache-components-prerender-request-apis",
);
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");

describe("cacheComponents request APIs while the build prerenders", () => {
  let root: string;
  let output = "";
  let server: http.Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-cc-prerender-request-apis-",
      undefined,
      NODE_MODULES_DIR,
    );
    const result = await execFileAsync(process.execPath, [CLI_PATH, "build"], {
      cwd: root,
      env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    output = result.stdout + result.stderr;

    const { startProdServer } = (await import(
      PROD_SERVER_PATH
    )) as typeof import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      host: "127.0.0.1",
      port: 0,
      outDir: path.join(root, "dist"),
      noCompression: true,
    }));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Production server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 120_000);

  afterAll(() => {
    server?.close();
    if (root) removeIsolatedFixtureSync(root);
  });

  it("should not have route specific errors", () => {
    expect(output).toContain("Pre-rendering all routes");
    expect(output).not.toMatch('Error: Route "/');
    expect(output).not.toMatch("Error occurred prerendering page");
    expect(output).not.toMatch("ran past connection() while prerendering");
  });

  it("writes the 404 page whose not-found boundary reads cookies() under Suspense", () => {
    const html404 = path.join(root, "dist/server/prerendered-routes/404.html");
    expect(fs.existsSync(html404)).toBe(true);
    expect(fs.readFileSync(html404, "utf-8")).toContain(
      '<h1 id="not-found">This page could not be found</h1>',
    );
  });

  it("reads the request's cookies at request time", async () => {
    const response = await fetch(`${baseUrl}/cookies/exercise`, {
      headers: { cookie: "x-sentinel=hello" },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<p id="sentinel">hello</p>');
  });

  it("reads the request's headers at request time", async () => {
    const response = await fetch(`${baseUrl}/headers/exercise`, {
      headers: { "x-sentinel": "hi" },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<p id="sentinel">HI</p>');
  });

  it("renders past connection() at request time", async () => {
    const response = await fetch(`${baseUrl}/connection/exercise`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<p id="sentinel">after connection</p>');
  });

  it("leaves a metadata route that reads headers() to request time", async () => {
    const response = await fetch(`${baseUrl}/sitemap.xml`, { headers: { "x-sentinel": "hi" } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<loc>https://example.com/HI</loc>");
  });
});

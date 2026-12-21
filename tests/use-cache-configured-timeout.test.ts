// `experimental.useCacheTimeout` applies unclamped to a dev request, and is
// clamped to 90% of `staticPageGenerationTimeout` during prerendering.
//
// Ported from Next.js: test/e2e/app-dir/use-cache-configured-timeout/use-cache-configured-timeout.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-configured-timeout/use-cache-configured-timeout.test.ts
// The fixture scales the timeouts down: `staticPageGenerationTimeout: 2`
// (prerender clamp 1.8s) and `useCacheTimeout: 4`.
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-use-cache-configured-timeout");
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");
const TIMEOUT_MESSAGE =
  'A `"use cache"` function took too long during prerendering. The most common cause is passing unresolved request-specific arguments, such as `params` or `searchParams`, into the cached function. Resolve the data before calling the function and pass only the values you need.';

function expectedTimeoutErrorMessage(route: string): string {
  return `Route "${route}": ${TIMEOUT_MESSAGE}`;
}

describe("use-cache-configured-timeout (dev)", () => {
  let server: ViteDevServer;
  let baseUrl = "";

  beforeAll(async () => {
    server = await createServer({
      root: FIXTURE_DIR,
      configFile: false,
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      server: { port: 0, host: "127.0.0.1" },
      logLevel: "silent",
    });
    await server.listen();
    const address = server.httpServer?.address();
    baseUrl = address && typeof address === "object" ? `http://127.0.0.1:${address.port}` : "";
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  });

  it("doesn't clamp the dev timeout, so a fill below it completes", async () => {
    const response = await fetch(`${baseUrl}/below-dev-timeout`, {
      signal: AbortSignal.timeout(20_000),
    });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('<p id="result">cached</p>');
    expect(body).not.toContain("took too long");
  }, 60_000);

  it("applies the configured dev timeout to a fill above it", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await fetch(`${baseUrl}/above-dev-timeout`, {
        signal: AbortSignal.timeout(20_000),
      });
      const body = await response.text();
      expect(body).not.toContain('<p id="result">cached</p>');
      const logged = consoleError.mock.calls
        .flat()
        .map((value) => (value instanceof Error ? value.message : String(value)))
        .join("\n");
      expect(logged).toContain(expectedTimeoutErrorMessage("/above-dev-timeout"));
      // Like Next.js's `createErrorAtCacheCallSite`, the stack starts at the
      // cached function's caller, not at the runtime's lookup or fill.
      const timeoutError = consoleError.mock.calls
        .flat()
        .find(
          (value): value is Error =>
            value instanceof Error &&
            value.message.startsWith(expectedTimeoutErrorMessage("/above-dev-timeout")),
        );
      const firstFrame = timeoutError?.stack?.split("\n").find((line) => line.includes(" at "));
      expect(firstFrame).toMatch(/at Cached \(.*above-dev-timeout\/page\.tsx:/);
    } finally {
      consoleError.mockRestore();
    }
  }, 60_000);

  // Next.js arms the dev timeout only for a page render's request store
  // (`canCacheFillTimeOut` requires its `cacheSignal`), which route handlers,
  // Server Actions and renders that bypass caches don't have.
  it("doesn't time out a route handler's fill", async () => {
    const response = await fetch(`${baseUrl}/api/above-dev-timeout`, {
      method: "POST",
      signal: AbortSignal.timeout(20_000),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: "cached" });
  }, 60_000);

  it("doesn't time out a page's fill when the request bypasses caches", async () => {
    const response = await fetch(`${baseUrl}/above-dev-timeout`, {
      headers: { "cache-control": "no-cache" },
      signal: AbortSignal.timeout(20_000),
    });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('<p id="result">cached</p>');
    expect(body).not.toContain("took too long");
  }, 60_000);
});

describe("use-cache-configured-timeout (build)", () => {
  it("clamps the build timeout and fails both pages with a timeout error", async () => {
    const root = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-use-cache-configured-timeout-",
      undefined,
      NODE_MODULES_DIR,
    );
    let output = "";
    let failed = false;
    try {
      await execFileAsync(process.execPath, [CLI_PATH, "build"], {
        cwd: root,
        env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
        timeout: 90_000,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch (error) {
      failed = true;
      const e = error as { stdout?: string; stderr?: string; killed?: boolean };
      output = `${e.stdout ?? ""}\n${e.stderr ?? ""}${e.killed ? "\n[build killed: hung]" : ""}`;
    } finally {
      removeIsolatedFixtureSync(root);
    }
    expect(failed, "the build should fail").toBe(true);
    // A build that logs the errors and then hangs until it is killed fails too.
    expect(output).not.toContain("[build killed: hung]");
    expect(output).toContain(expectedTimeoutErrorMessage("/below-dev-timeout"));
    expect(output).toContain(expectedTimeoutErrorMessage("/above-dev-timeout"));
  }, 150_000);
});

// A "use cache" fill that never settles fails with Next.js's
// UseCacheTimeoutError after `experimental.useCacheTimeout`, instead of
// hanging the dev request or the build.
//
// Ported from Next.js: test/e2e/app-dir/use-cache-hanging/use-cache-hanging.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-hanging/use-cache-hanging.test.ts
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-use-cache-hanging");
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");
const TIMEOUT_MESSAGE =
  'A `"use cache"` function took too long during prerendering. The most common cause is passing unresolved request-specific arguments, such as `params` or `searchParams`, into the cached function. Resolve the data before calling the function and pass only the values you need.';

function expectedTimeoutErrorMessage(route: string): string {
  return `Route "${route}": ${TIMEOUT_MESSAGE}`;
}

// The page renders the caught error's message; React escapes its quotes.
function unescapeHtml(html: string): string {
  return html.replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
}

describe("use-cache-hanging (dev, useCacheTimeout: 2)", () => {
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

  async function fetchPage(pathname: string): Promise<string> {
    // A request still open after 20s is hung.
    try {
      const response = await fetch(`${baseUrl}${pathname}`, {
        signal: AbortSignal.timeout(20_000),
      });
      return unescapeHtml(await response.text());
    } catch (error) {
      return `request did not finish: ${(error as Error).name}`;
    }
  }

  it("errors a fill that hangs in the static stage after the timeout", async () => {
    const body = await fetchPage("/static");
    expect(body).toContain(`Error: <!-- -->${expectedTimeoutErrorMessage("/static")}`);
  }, 60_000);

  it("errors a fill that hangs in the runtime stage after the timeout", async () => {
    const body = await fetchPage("/runtime");
    expect(body).toContain(`Error: <!-- -->${expectedTimeoutErrorMessage("/runtime")}`);
  }, 60_000);

  it("doesn't time out long-running I/O in the dynamic stage", async () => {
    const body = await fetchPage("/dynamic");
    expect(body).toContain('<p id="cached">cached</p>');
    expect(body).not.toContain(TIMEOUT_MESSAGE);
  }, 60_000);
});

describe("use-cache-hanging (build)", () => {
  it("fails the build with a timeout error when a fill hangs during prerendering", async () => {
    const root = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-use-cache-hanging-",
      undefined,
      NODE_MODULES_DIR,
    );
    let output = "";
    let failed = false;
    try {
      await execFileAsync(process.execPath, [CLI_PATH, "build"], {
        cwd: root,
        env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
        // useCacheTimeout is 2s; a build still running after 90s is hung.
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
    expect(output).toContain(expectedTimeoutErrorMessage("/static"));
    expect(output).toContain("Prerender failed");
    // The runtime and dynamic pages are dynamic holes the prerender never fills.
    expect(output).not.toContain(expectedTimeoutErrorMessage("/runtime"));
    expect(output).not.toContain(expectedTimeoutErrorMessage("/dynamic"));
  }, 150_000);
});

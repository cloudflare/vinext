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
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-use-cache-hanging");
const NOT_FOUND_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-use-cache-hanging-not-found",
);
// Pages the build test leaves out.
const DEV_ONLY_PAGES = [
  "io",
  "connection-unawaited",
  "no-store-fetch",
  "fetch-then-unawaited",
  "caught-then-hangs",
];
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

  it("doesn't time out a fill after io(), which resolves in the dynamic stage", async () => {
    const body = await fetchPage("/io");
    expect(body).toContain('<p id="cached">cached</p>');
    expect(body).not.toContain(TIMEOUT_MESSAGE);
  }, 60_000);

  it("errors a fill that starts before an unawaited io() resolves", async () => {
    const body = await fetchPage("/io-unawaited");
    expect(body).toContain(`Error: <!-- -->${expectedTimeoutErrorMessage("/io-unawaited")}`);
  }, 60_000);

  it("doesn't time out a fill after use(io()), which resolves in the dynamic stage", async () => {
    const body = await fetchPage("/io-use");
    expect(body).toContain('<p id="cached">cached</p>');
    expect(body).not.toContain(TIMEOUT_MESSAGE);
  }, 60_000);

  it("errors a fill that starts before an unawaited connection() resolves", async () => {
    const body = await fetchPage("/connection-unawaited");
    expect(body).toContain(
      `Error: <!-- -->${expectedTimeoutErrorMessage("/connection-unawaited")}`,
    );
  }, 60_000);

  it("doesn't time out a fill after a no-store fetch, which runs in the dynamic stage", async () => {
    const body = await fetchPage("/no-store-fetch");
    expect(body).toContain('<p id="cached">cached</p>');
    expect(body).not.toContain(TIMEOUT_MESSAGE);
  }, 60_000);

  it("errors a fill that starts before an uncached fetch with a detached then() resolves", async () => {
    const body = await fetchPage("/fetch-then-unawaited");
    expect(body).toContain(
      `Error: <!-- -->${expectedTimeoutErrorMessage("/fetch-then-unawaited")}`,
    );
  }, 60_000);

  // An RSC navigation reports the request's invalid dynamic usage error once
  // its payload is consumed.
  it("reports the timeout, not an earlier caught error, as the invalid dynamic usage", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await fetch(`${baseUrl}/caught-then-hangs`, {
        headers: { RSC: "1" },
        signal: AbortSignal.timeout(20_000),
      });
      await response.text();
      const reported = consoleError.mock.calls
        .filter((args) => args[0] === "[vinext] Invalid dynamic usage:")
        .map((args) => (args[1] instanceof Error ? args[1].message : String(args[1])));
      expect(reported).toHaveLength(1);
      expect(reported[0]).toContain(expectedTimeoutErrorMessage("/caught-then-hangs"));
    } finally {
      consoleError.mockRestore();
    }
  }, 60_000);
});

// Next.js's render stage belongs to the page render: middleware's fetch with no
// cache config, earlier in the request, doesn't put an unmatched route's 404
// render in the Dynamic stage.
describe("use-cache-hanging not-found (dev, useCacheTimeout: 2)", () => {
  let server: ViteDevServer;
  let baseUrl = "";

  beforeAll(async () => {
    server = await createServer({
      root: NOT_FOUND_FIXTURE_DIR,
      configFile: false,
      plugins: [vinext({ appDir: NOT_FOUND_FIXTURE_DIR })],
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

  it("errors a not-found fill that hangs after middleware made an uncached fetch", async () => {
    let body: string;
    try {
      const response = await fetch(`${baseUrl}/missing-after-middleware-fetch`, {
        signal: AbortSignal.timeout(20_000),
      });
      expect(response.status).toBe(404);
      body = unescapeHtml(await response.text());
    } catch (error) {
      body = `request did not finish: ${(error as Error).name}`;
    }
    // The not-found page catches the timeout error and renders its message.
    expect(body).toMatch(/<p id="result">Error: <!-- -->Route "[^"]+": /);
    expect(body).toContain(TIMEOUT_MESSAGE);
  }, 60_000);
});

async function buildFixture(
  fixtureDir: string,
  prefix: string,
  filter?: (src: string) => boolean,
): Promise<{ failed: boolean; output: string }> {
  const root = await createIsolatedFixture(fixtureDir, prefix, filter, NODE_MODULES_DIR);
  try {
    await execFileAsync(process.execPath, [CLI_PATH, "build"], {
      cwd: root,
      env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
      // useCacheTimeout is 2s; a build still running after 90s is hung.
      timeout: 90_000,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
    });
    return { failed: false, output: "" };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; killed?: boolean };
    return {
      failed: true,
      output: `${e.stdout ?? ""}\n${e.stderr ?? ""}${e.killed ? "\n[build killed: hung]" : ""}`,
    };
  } finally {
    removeIsolatedFixtureSync(root);
  }
}

describe("use-cache-hanging (build)", () => {
  it("fails the build with a timeout error when a fill hangs during prerendering", async () => {
    // The `/io*` pages are dev-only cases: vinext's prerender doesn't settle a
    // render suspended on `io()` yet, whether or not it fills a cache. The
    // other dev-only pages check the dev render stage.
    const { failed, output } = await buildFixture(
      FIXTURE_DIR,
      "vinext-use-cache-hanging-",
      (src) => !DEV_ONLY_PAGES.some((page) => src.includes(`${path.sep}app${path.sep}${page}`)),
    );
    expect(failed, "the build should fail").toBe(true);
    // A build that logs the error and then hangs until it is killed fails too.
    expect(output).not.toContain("[build killed: hung]");
    expect(output).toContain(expectedTimeoutErrorMessage("/static"));
    expect(output).toContain("Prerender failed");
    // The page doesn't wait on its fill, which still fails it.
    expect(output).toContain(expectedTimeoutErrorMessage("/detached"));
    expect(output).toContain("/detached: RSC handler returned 500");
    // The runtime and dynamic pages are dynamic holes the prerender never fills.
    expect(output).not.toContain(expectedTimeoutErrorMessage("/runtime"));
    expect(output).not.toContain(expectedTimeoutErrorMessage("/dynamic"));
  }, 150_000);

  it("fails the build when the not-found page's fill hangs, even if it catches the error", async () => {
    const { failed, output } = await buildFixture(
      NOT_FOUND_FIXTURE_DIR,
      "vinext-use-cache-hanging-not-found-",
    );
    expect(failed, "the build should fail").toBe(true);
    expect(output).toContain(TIMEOUT_MESSAGE);
    expect(output).toContain("Prerender failed");
    expect(output).not.toContain("[build killed: hung]");
  }, 150_000);
});

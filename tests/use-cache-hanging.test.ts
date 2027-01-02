// A "use cache" fill that never settles fails the build with Next.js's
// UseCacheTimeoutError after `experimental.useCacheTimeout`, instead of
// hanging it. (vinext doesn't time out dev fills yet.)
//
// Ported from Next.js: test/e2e/app-dir/use-cache-hanging/use-cache-hanging.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-hanging/use-cache-hanging.test.ts
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vite-plus/test";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-use-cache-hanging");
const NOT_FOUND_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-use-cache-hanging-not-found",
);
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");
const TIMEOUT_MESSAGE =
  'A `"use cache"` function took too long during prerendering. The most common cause is passing unresolved request-specific arguments, such as `params` or `searchParams`, into the cached function. Resolve the data before calling the function and pass only the values you need.';

function expectedTimeoutErrorMessage(route: string): string {
  return `Route "${route}": ${TIMEOUT_MESSAGE}`;
}

async function buildFixture(
  fixtureDir: string,
  prefix: string,
): Promise<{ failed: boolean; output: string }> {
  const root = await createIsolatedFixture(fixtureDir, prefix, undefined, NODE_MODULES_DIR);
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
    const { failed, output } = await buildFixture(FIXTURE_DIR, "vinext-use-cache-hanging-");
    expect(failed, "the build should fail").toBe(true);
    // A build that logs the error and then hangs until it is killed fails too.
    expect(output).not.toContain("[build killed: hung]");
    expect(output).toContain(expectedTimeoutErrorMessage("/static"));
    expect(output).toContain("Prerender failed");
    // The page doesn't wait on its fill, which still fails it.
    expect(output).toContain(expectedTimeoutErrorMessage("/detached"));
    expect(output).toContain('Error occurred prerendering page "/detached"');
    // An argument or a closure capture that never resolves fails the page
    // too, instead of hanging the build while its key is serialized.
    expect(output).toContain(expectedTimeoutErrorMessage("/hanging-input"));
    expect(output).toContain(expectedTimeoutErrorMessage("/hanging-capture"));
    // A fill that runs after request data read without awaiting it still
    // times out, also while the build validates the page's static shell.
    expect(output).toContain(expectedTimeoutErrorMessage("/hole-before-fill"));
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

// `experimental.useCacheTimeout` is clamped to 90% of
// `staticPageGenerationTimeout` during prerendering. (Next.js also applies it
// unclamped to dev requests, which vinext doesn't time out yet.)
//
// Ported from Next.js: test/e2e/app-dir/use-cache-configured-timeout/use-cache-configured-timeout.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-configured-timeout/use-cache-configured-timeout.test.ts
// The fixture scales the timeouts down: `staticPageGenerationTimeout: 2`
// (prerender clamp 1.8s) and `useCacheTimeout: 4`.
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vite-plus/test";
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

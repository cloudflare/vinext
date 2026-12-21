/**
 * A failed prerender is reported with the lines `next build` prints, which
 * users and Next.js's own tests search build logs for.
 *
 * Ported from Next.js:
 * - test/e2e/app-dir/next-after-app-static/build-time-error/build-time-error.test.ts
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/next-after-app-static/build-time-error/build-time-error.test.ts
 * - test/e2e/app-dir/next-after-app-static/generate-static-params-error/index.test.ts
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/next-after-app-static/generate-static-params-error/index.test.ts
 * - test/e2e/app-dir/use-cache-configured-timeout/use-cache-configured-timeout.test.ts
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-configured-timeout/use-cache-configured-timeout.test.ts
 * Source: packages/next/src/export/worker.ts (prerender-error line) and
 * packages/next/src/build/utils.ts (`Failed to collect page data for <page>`).
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vite-plus/test";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-prerender-error-output");
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");

/** Each line appears in `output`, the next after the one before it. */
function expectLinesInOrder(output: string, lines: string[]): void {
  let from = 0;
  for (const line of lines) {
    const index = output.indexOf(line, from);
    expect(index, `${JSON.stringify(line)} after offset ${from}`).toBeGreaterThanOrEqual(0);
    from = index + line.length;
  }
}

it("prints Next.js's prerender-error and page-data lines when the build fails", async () => {
  const root = await createIsolatedFixture(
    FIXTURE_DIR,
    "vinext-prerender-error-output-",
    undefined,
    NODE_MODULES_DIR,
  );
  let output = "";
  let failed = false;
  try {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, "build"], {
        cwd: root,
        env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
        timeout: 90_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      output = stdout + stderr;
    } catch (error) {
      failed = true;
      const e = error as { stdout?: string; stderr?: string };
      output = (e.stdout ?? "") + (e.stderr ?? "");
    }
    // App Router: the page's prerender-error line, then the thrown error.
    expectLinesInOrder(output, [
      'Error occurred prerendering page "/page-throws". Read more: https://nextjs.org/docs/messages/prerender-error',
      "Error: boom from page render",
    ]);
    // App Router: the thrown error, then the page (not the `:param` pattern).
    expectLinesInOrder(output, [
      "boom from generateStaticParams",
      "Failed to collect page data for /callback/[myParam]",
    ]);
    // Pages Router: the same two lines.
    expectLinesInOrder(output, [
      'Error occurred prerendering page "/pages-throws". Read more: https://nextjs.org/docs/messages/prerender-error',
      "Error: boom from pages render",
    ]);
    expectLinesInOrder(output, [
      "boom from getStaticPaths",
      "Failed to collect page data for /paths/[slug]",
    ]);
    expect(output).not.toContain("[vinext] Error prerendering route");
    // The build fails, as `next build` does.
    expect(failed).toBe(true);
  } finally {
    removeIsolatedFixtureSync(root);
  }
}, 120_000);

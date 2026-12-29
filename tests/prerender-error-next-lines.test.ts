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
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");
const PRERENDER_ERROR = "Read more: https://nextjs.org/docs/messages/prerender-error";

/** Each line appears in `output`, the next after the one before it. */
function expectLinesInOrder(output: string, lines: Array<string | RegExp>): void {
  let from = 0;
  for (const line of lines) {
    const rest = output.slice(from);
    const match =
      typeof line === "string" ? { index: rest.indexOf(line), 0: line } : line.exec(rest);
    const index = match?.index ?? -1;
    expect(index, `${String(line)} after offset ${from}`).toBeGreaterThanOrEqual(0);
    from += index + (match?.[0].length ?? 0);
  }
}

/**
 * Run `vinext build` on a copy of `fixture` and return its output. The build
 * must fail as `next build` does, exiting with a nonzero code on its own: a
 * timeout, a signal or a full output buffer is not a failed build.
 */
async function buildFailingFixture(fixture: string): Promise<string> {
  const root = await createIsolatedFixture(
    path.resolve(import.meta.dirname, "fixtures", fixture),
    `vinext-${fixture}-`,
    undefined,
    NODE_MODULES_DIR,
  );
  try {
    await execFileAsync(process.execPath, [CLI_PATH, "build"], {
      cwd: root,
      env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (error) {
    const e = error as {
      code?: unknown;
      killed?: boolean;
      signal?: NodeJS.Signals | null;
      stdout?: string;
      stderr?: string;
    };
    const output = (e.stdout ?? "") + (e.stderr ?? "");
    expect(
      { code: e.code, killed: e.killed, signal: e.signal },
      `the build exits with a nonzero code\n${output}`,
    ).toEqual({ code: expect.any(Number), killed: false, signal: null });
    expect(e.code).not.toBe(0);
    return output;
  } finally {
    removeIsolatedFixtureSync(root);
  }
  throw new Error(`vinext build of ${fixture} succeeded; it should fail`);
}

// The user's error with its stack: a frame line follows its message.
const STACK_FRAME = /\n\s+at /;

/** How many times `line` appears in `output`. */
function countOf(output: string, line: string): number {
  return output.split(line).length - 1;
}

it("prints Next.js's prerender-error and page-data lines when the build fails", async () => {
  const output = await buildFailingFixture("app-prerender-error-output");
  // App Router: the page's prerender-error line, then the thrown error. With
  // trailingSlash the path is still the export path, `/page-throws`.
  expectLinesInOrder(output, [
    `Error occurred prerendering page "/page-throws". ${PRERENDER_ERROR}`,
    "Error: boom from page render",
    STACK_FRAME,
  ]);
  // A thrown string is logged as an Error too.
  expectLinesInOrder(output, [
    `Error occurred prerendering page "/page-throws-string". ${PRERENDER_ERROR}`,
    "Error: boom string from page render",
  ]);
  // A metadata route that throws while it renders gets the same lines, as
  // Next.js exports it as an App Route.
  expectLinesInOrder(output, [
    `Error occurred prerendering page "/metadata-throws/icon". ${PRERENDER_ERROR}`,
    "Error: boom from metadata route render",
    STACK_FRAME,
  ]);
  expect(countOf(output, 'Error occurred prerendering page "/metadata-throws/icon".')).toBe(1);
  // App Router: the thrown error with its stack, then the page (not the
  // `:param` pattern).
  expectLinesInOrder(output, [
    "Error: boom from generateStaticParams",
    STACK_FRAME,
    "Error: Failed to collect page data for /callback/[myParam]",
    STACK_FRAME,
  ]);
  // Pages Router: the same two lines.
  expectLinesInOrder(output, [
    `Error occurred prerendering page "/pages-throws". ${PRERENDER_ERROR}`,
    "Error: boom from pages render",
    STACK_FRAME,
  ]);
  expectLinesInOrder(output, [
    "Error: boom from getStaticPaths",
    STACK_FRAME,
    "Error: Failed to collect page data for /paths/[slug]",
    STACK_FRAME,
  ]);
  // Each failed page gets one prerender-error line, as the export worker logs
  // it once: not again from the SSR pass, nor from the throwing custom 500
  // page a failed Pages render renders.
  expect(countOf(output, 'Error occurred prerendering page "/page-throws".')).toBe(1);
  expect(countOf(output, 'Error occurred prerendering page "/pages-throws".')).toBe(1);
  // A `dynamic = "error"` page's static-generation bailout prints only its
  // message, not vinext's internal stack (export/worker.ts,
  // isStaticGenBailoutError).
  const bailoutMessage = 'Error: Page with `dynamic = "error"` used a dynamic API.';
  expectLinesInOrder(output, [
    `Error occurred prerendering page "/dynamic-error". ${PRERENDER_ERROR}`,
    bailoutMessage,
  ]);
  const bailoutLineEnd = output.indexOf("\n", output.indexOf(bailoutMessage));
  expect(output.slice(bailoutLineEnd)).not.toMatch(/^\n\s+at /);
  expect(output).not.toContain('prerendering page "/page-throws/"');
  expect(output).not.toContain("[vinext] Error prerendering route");
}, 120_000);

it("prints Next.js's page-data line when a metadata route's generateStaticParams throws", async () => {
  const output = await buildFailingFixture("app-prerender-metadata-error-output");
  expectLinesInOrder(output, [
    "Error: boom from metadata generateStaticParams",
    STACK_FRAME,
    "Error: Failed to collect page data for /[slug]/icon",
    STACK_FRAME,
  ]);
}, 120_000);

// A Pages-only build answers getStaticPaths from the Node production server's
// own prerender endpoint, which must send the stack too.
it("prints a Pages-only build's getStaticPaths error with its stack", async () => {
  const output = await buildFailingFixture("pages-prerender-error-output");
  expectLinesInOrder(output, [
    "Error: boom from getStaticPaths",
    STACK_FRAME,
    "Error: Failed to collect page data for /paths/[slug]",
    STACK_FRAME,
  ]);
}, 120_000);

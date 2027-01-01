/**
 * A page whose render throws while it is prerendered fails `next build` in
 * every output mode, not only `output: "export"`. Next.js throws any render
 * error during build-time prerendering:
 * packages/next/src/server/app-render/app-render.tsx
 *   `if (renderError !== undefined && renderOpts.isBuildTimePrerendering) throw renderError.thrownValue`
 * and the export worker fails the build for every page that errored
 * (packages/next/src/export/worker.ts, packages/next/src/export/index.ts).
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vite-plus/test";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");
const FIXTURE = path.resolve(import.meta.dirname, "fixtures/app-prerender-render-error");

it("fails `vinext build` when a prerendered page throws while it renders (default output)", async () => {
  const root = await createIsolatedFixture(
    FIXTURE,
    "vinext-app-prerender-render-error-",
    undefined,
    NODE_MODULES_DIR,
  );
  let exitCode: unknown = 0;
  let output = "";
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, "build"], {
      cwd: root,
      env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    output = stdout + stderr;
  } catch (error) {
    const e = error as {
      code?: unknown;
      killed?: boolean;
      signal?: NodeJS.Signals | null;
      stdout?: string;
      stderr?: string;
    };
    output = (e.stdout ?? "") + (e.stderr ?? "");
    expect({ killed: e.killed, signal: e.signal }, output).toEqual({ killed: false, signal: null });
    exitCode = e.code;
  } finally {
    removeIsolatedFixtureSync(root);
  }
  // The render errors are reported...
  expect(output).toContain("boom from force-static page render");
  expect(output).toContain("boom from force-static page after the shell");
  expect(output).toContain("boom from listed page render: a");
  expect(output).toContain("boom from pages render");
  expect(output).toContain("boom from getStaticProps after _app sent the response");
  expect(output).toContain("boom from not-found render");
  expect(output).toContain("boom from pages 404 render");
  expect(output).toContain("boom from speculative page render");
  expect(output).toContain("boom from force-static page with revalidate = 0");
  expect(output).toContain("boom from page beside a default-only slot");
  expect(output).toContain("boom from page beside a default-only force-dynamic slot");
  expect(output).toContain('Error occurred prerendering page "/dynamic-error-binding"');
  expect(output).toContain('Error occurred prerendering page "/dynamic-error-no-store"');
  expect(output).toContain("boom from page behind a query-only rewrite");
  expect(output).toContain("boom from page behind a trailing-slash rewrite");
  // ...and, as in `next build`, the build fails for each of them: a static
  // page, one whose error follows its shell, a generateStaticParams path, a
  // page without segment config (prerendered speculatively), a Pages Router
  // page that its custom 500 page answers, one whose `_app` sent a redirect
  // before it threw, a `dynamic = "error"` page that read a Cloudflare
  // binding, a Pages page without a default export (even one `next build`
  // doesn't prerender), and both routers' 404 pages.
  expect(exitCode, `vinext build should fail like next build\n${output}`).not.toBe(0);
  expect(output).toContain("Prerender failed: 16 routes errored during static generation.");
  const failedRoutes = [
    "/force-static",
    "/force-static-suspense",
    "/listed/:slug",
    "/speculative-throws",
    "/pages-throws",
    "/sent-then-throws",
    "/dynamic-error-binding",
    // `unstable_noStore()` under `dynamic = "error"` throws in Next.js, so it
    // doesn't leave the page's later error to runtime.
    "/dynamic-error-no-store",
    // A rewrite that only adds a query or a trailing slash renders the path's
    // own page.
    "/query-rewrite",
    "/trailing-slash-rewrite",
    "/force-static-revalidate-zero",
    "/app-initial-props-no-default",
    // Their slot renders only its default, so the slot's layout, which sets
    // `revalidate = 0` or `dynamic = "force-dynamic"`, doesn't make the
    // route dynamic.
    "/slot-default-only",
    "/slot-default-only-force-dynamic",
  ];
  for (const route of failedRoutes) {
    expect(output).toMatch(new RegExp(`\\n\\s+${route}: `));
  }
  expect(output).toMatch(/\n\s+\/404: RSC handler returned 500\n/);
  expect(output).toMatch(/\n\s+\/404: renderPage returned 500 for \/404/);
  // A page whose error follows a dynamic API read is skipped, with or without
  // generateStaticParams: in Next.js the read leaves the route dynamic.
  expect(output).not.toMatch(/\n\s+\/speculative-dynamic-throws: /);
  expect(output).not.toMatch(/\n\s+\/listed-dynamic\/:slug: /);
  // A Worker runtime call (`waitUntil()`) in a page without segment config
  // leaves it to runtime, like a binding read.
  expect(output).toContain("Cloudflare waitUntil is unavailable during build-time prerendering.");
  expect(output).not.toMatch(/\n\s+\/speculative-wait-until: /);
  // Pages `next build` doesn't prerender fail no build for their errors: an
  // edge runtime page, and a Pages page that a custom `_app`'s getInitialProps
  // opts out of static generation.
  expect(output).not.toMatch(/\n\s+\/edge-throws: /);
  expect(output).not.toMatch(/\n\s+\/app-initial-props-throws: /);
  // A parallel slot's `revalidate = 0` makes the route dynamic in Next.js, so
  // its sibling page's render error fails no build.
  expect(output).not.toMatch(/\n\s+\/slot-revalidate-zero: /);
  // A next.config rewrite moves a static page's path to a page that throws.
  // Next.js's export worker renders the source page itself, without request
  // rewrites, so the destination's error fails no build.
  expect(output).toContain("boom from rewrite destination");
  expect(output).not.toMatch(/\n\s+\/rewrite-source: /);
  // A page that throws only for the query a rewrite added reads
  // `searchParams` to see it, which leaves it dynamic in Next.js.
  expect(output).not.toMatch(/\n\s+\/query-rewrite-reads-query: /);
}, 120_000);

it("fails a static export when a page without segment config throws while it renders", async () => {
  const root = await createIsolatedFixture(
    path.resolve(import.meta.dirname, "fixtures/app-prerender-render-error-export"),
    "vinext-app-prerender-render-error-export-",
    undefined,
    NODE_MODULES_DIR,
  );
  let exitCode: unknown = 0;
  let output = "";
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, "build"], {
      cwd: root,
      env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    output = stdout + stderr;
  } catch (error) {
    const e = error as { code?: unknown; killed?: boolean; stdout?: string; stderr?: string };
    output = (e.stdout ?? "") + (e.stderr ?? "");
    expect(e.killed, output).toBe(false);
    exitCode = e.code;
  } finally {
    removeIsolatedFixtureSync(root);
  }
  expect(output).toContain("boom from speculative page in a static export");
  // The page isn't left out of the export as a dynamic route: like `next
  // build`, the export fails for it.
  expect(exitCode, `vinext build should fail like next build\n${output}`).not.toBe(0);
  expect(output).toContain("Static export failed: 1 route cannot be statically exported.");
  expect(output).toMatch(/\n\s+\/speculative-throws: RSC handler returned 500\n/);
}, 120_000);

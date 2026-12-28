/**
 * With `cacheComponents`, `next build` fails a route that must produce a static
 * shell but blocks on uncached data (`connection()`, a fetch with no cache
 * config) or runtime data (`cookies()`, `headers()`, `searchParams`) outside
 * <Suspense>. Like `next build`, which reports such a hole through
 * `trackAllowedDynamicAccess` with `DynamicHoleKind.RuntimeOrDynamic`, the
 * error is "Next.js encountered uncached or runtime data during prerendering"
 * whatever the data was (see the build snapshots in Next.js's
 * test/e2e/app-dir/cache-components-errors/dynamic-root-and-boundary.util.ts). Walking
 * from the root down, the first segment that exports `instant` decides whether
 * the route may block: `instant = false` allows it, and an `instant = true`
 * layout keeps the requirement for a page below it that sets `instant = false`.
 *
 * Ported from Next.js: test/e2e/app-dir/instant-validation-static-shells/instant-validation-static-shells.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/instant-validation-static-shells/instant-validation-static-shells.test.ts
 * Next.js source: packages/next/src/server/app-render/blocking-route-messages.ts,
 * packages/next/src/server/app-render/dynamic-rendering-validation.ts,
 * packages/next/src/server/app-render/instant-validation/instant-config.tsx (isPageAllowedToBlock)
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vite-plus/test";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const execFileAsync = promisify(execFile);
const viteCli = path.join(path.dirname(fileURLToPath(import.meta.resolve("vite"))), "cli.js");
// Resolves `vinext` (the workspace package) and React for the copied fixture.
const NODE_MODULES = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");

type FixtureBuild = {
  exitCode: number;
  output: string;
  /** The prerendered HTML documents, by file name. */
  prerendered: Map<string, string>;
};

function readPrerenderedHtml(root: string): Map<string, string> {
  const dir = path.join(root, "dist/server/prerendered-routes");
  const documents = new Map<string, string>();
  if (!fs.existsSync(dir)) return documents;
  for (const entry of fs.readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (entry.endsWith(".html")) {
      documents.set(entry, fs.readFileSync(path.join(dir, entry), "utf8"));
    }
  }
  return documents;
}

/** Builds a copy of the fixture with the real Vite CLI, prerendering every route. */
async function buildFixture(name: string): Promise<FixtureBuild> {
  const root = await createIsolatedFixture(
    path.resolve(import.meta.dirname, "fixtures", name),
    "vinext-instant-shells-",
    undefined,
    NODE_MODULES,
  );
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [viteCli, "build"], {
      cwd: root,
      env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
      timeout: 180_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { exitCode: 0, output: stderr + stdout, prerendered: readPrerenderedHtml(root) };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      output: `${e.stderr ?? ""}${e.stdout ?? ""}`,
      prerendered: readPrerenderedHtml(root),
    };
  } finally {
    removeIsolatedFixtureSync(root);
  }
}

describe("instant validation - opting out of static shells", () => {
  it("builds routes configured as blocking, and routes that read request data inside Suspense", async () => {
    const { exitCode, output, prerendered } = await buildFixture("app-instant-validation-valid");
    expect(output, "the prerender must have run").toContain("Pre-rendering all routes");
    expect(exitCode, `the build should succeed, but it printed:\n${output.slice(-3000)}`).toBe(0);
    expect(output).not.toContain("during prerendering");
    expect(output).toContain("Build complete.");
    // A private or short-lived cache inside <Suspense> leaves the shell intact,
    // and the route is dynamic.
    expect(output).not.toContain('Route "/private-cache-suspended"');
    expect(output).not.toContain('Route "/short-lived-cache-suspended"');
    expect([...prerendered.keys()]).not.toContain("short-lived-cache-suspended.html");
    // Request data the page calls for but never reads doesn't cut its shell short.
    expect(output).not.toContain('Route "/unread-request-data"');
    // generateMetadata() that reads headers() and then never settles, beside a
    // static body, ends the prerender as dynamic instead of holding the build.
    expect(output).not.toContain('Route "/hanging-dynamic-metadata"');
    expect([...prerendered.keys()]).not.toContain("hanging-dynamic-metadata.html");
    // Also when the metadata settled, but the body, with no hole, waits on
    // tracked work that never settles: the read ends the prerender once
    // `staticPageGenerationTimeout` passes.
    expect(output).not.toContain('Route "/dynamic-metadata-pending-body"');
    expect(output).not.toContain("Failed to build /dynamic-metadata-pending-body");
    expect([...prerendered.keys()]).not.toContain("dynamic-metadata-pending-body.html");
    // Also when the body waits on a promise the validation doesn't track,
    // which leaves no task pending.
    expect(output).not.toContain('Route "/dynamic-metadata-untracked-body"');
    expect(output).not.toContain("Failed to build /dynamic-metadata-untracked-body");
    expect([...prerendered.keys()]).not.toContain("dynamic-metadata-untracked-body.html");
    // Also beside a generateViewport() that never settles without reading
    // request data.
    expect(output).not.toContain('Route "/hanging-metadata-and-viewport"');
    expect(output).not.toContain("Failed to build /hanging-metadata-and-viewport");
    expect([...prerendered.keys()]).not.toContain("hanging-metadata-and-viewport.html");
    // The build waits for a slow `unstable_cache` call outside <Suspense>.
    expect(output).not.toContain('Route "/unstable-cache-shell"');
    // Like Next.js's fallback recovery, a not-found boundary's HTML render
    // isn't held to a static shell, and the route keeps its static artifact.
    // (test/e2e/app-dir/cache-components-errors/http-access-fallback-prerender.util.ts)
    expect([...prerendered.keys()]).toContain("not-found-client.html");
    expect(prerendered.get("not-found-client.html")).toContain("not found");
  }, 240_000);
});

describe("instant validation", () => {
  it("requires a static shell if a below a static layout page is configured as blocking", async () => {
    const { exitCode, output } = await buildFixture("app-instant-validation-blocking-below-static");
    expect(output, "the prerender must have run").toContain("Pre-rendering all routes");
    expect(exitCode, `the build should fail, but it printed:\n${output.slice(-3000)}`).not.toBe(0);
    expect(output).toContain("during prerendering");
    expect(output).toContain(
      'Route "/blocking-page-below-static": Next.js encountered uncached or runtime data during prerendering.',
    );
  }, 240_000);

  it("fails each route that blocks on uncached or runtime data outside Suspense", async () => {
    const { exitCode, output } = await buildFixture("app-instant-validation-blocking-data");
    expect(output, "the prerender must have run").toContain("Pre-rendering all routes");
    expect(exitCode, `the build should fail, but it printed:\n${output.slice(-3000)}`).not.toBe(0);
    expect(output).toContain(
      'Route "/uncached-connection": Next.js encountered uncached or runtime data during prerendering.',
    );
    expect(output).toContain(
      'Route "/uncached-fetch": Next.js encountered uncached or runtime data during prerendering.',
    );
    expect(output).toContain(
      'Route "/uncached-no-store": Next.js encountered uncached or runtime data during prerendering.',
    );
    expect(output).toContain(
      'Route "/runtime-cookies": Next.js encountered uncached or runtime data during prerendering.',
    );
    expect(output).toContain(
      'Route "/unanswered-fetch": Next.js encountered uncached or runtime data during prerendering.',
    );
    // Catching around the access, or chaining catch()/finally() on a fetch,
    // can't complete the shell.
    expect(output).toContain(
      'Route "/caught-connection": Next.js encountered uncached or runtime data during prerendering.',
    );
    expect(output).toContain(
      'Route "/fetch-catch": Next.js encountered uncached or runtime data during prerendering.',
    );
    expect(output).toContain(
      'Route "/fetch-finally": Next.js encountered uncached or runtime data during prerendering.',
    );
    // A "use cache" call whose argument waits on uncached data never starts
    // its fill, so the build doesn't wait on it.
    expect(output).toContain(
      'Route "/cached-hole-input": Next.js encountered uncached or runtime data during prerendering.',
    );
    // A shell that first fails on a slot's caught notFound() still reports the
    // hole its caught document then fails on.
    expect(output).toContain(
      'Route "/slot-not-found-hole": Next.js encountered uncached or runtime data during prerendering.',
    );
    // Next.js's prerender leaves `searchParams` hanging.
    expect(output).toContain(
      'Route "/runtime-search-params": Next.js encountered uncached or runtime data during prerendering.',
    );
    // A client page reads it in the SSR render.
    expect(output).toContain(
      'Route "/client-search-params": Next.js encountered uncached or runtime data during prerendering.',
    );
    // Catching that hole can't complete the shell.
    expect(output).toContain(
      'Route "/client-search-params-catch": Next.js encountered uncached or runtime data during prerendering.',
    );
    // Also when a hole inside Suspense let the Flight render go quiet and
    // abort before the HTML render started.
    expect(output).toContain(
      'Route "/client-search-params-after-flight-hole": Next.js encountered uncached or runtime data during prerendering.',
    );
    // A Client Component's no-store fetch in the SSR render.
    expect(output).toContain(
      'Route "/client-fetch": Next.js encountered uncached or runtime data during prerendering.',
    );
    // Also when the route imports a client module it doesn't render, whose
    // top-level await never settles: the render waits only for the modules it
    // asks for.
    expect(output).toContain(
      'Route "/unrendered-client-module": Next.js encountered uncached or runtime data during prerendering.',
    );
    // The not-found boundary that replaces a page calling notFound() renders
    // in the same prerender.
    expect(output).toContain(
      'Route "/not-found-hole": Next.js encountered uncached or runtime data during prerendering.',
    );
    // Next.js's prerender leaves a "use cache: private" call hanging, and
    // leaves out a "use cache" entry with revalidate 0, an expire under five
    // minutes or a stale time under 30 seconds, also when another route
    // filled it, and when it rejects and the page catches the error.
    expect(output).toContain(
      'Route "/private-cache": Next.js encountered uncached or runtime data during prerendering.',
    );
    expect(output).toContain(
      'Route "/short-lived-cache": Next.js encountered uncached or runtime data during prerendering.',
    );
    expect(output).toContain(
      'Route "/short-lived-cache-shared": Next.js encountered uncached or runtime data during prerendering.',
    );
    expect(output).toContain(
      'Route "/revalidate-zero-cache": Next.js encountered uncached or runtime data during prerendering.',
    );
    expect(output).toContain(
      'Route "/short-lived-cache-rejected": Next.js encountered uncached or runtime data during prerendering.',
    );
    // Dynamic metadata doesn't hide the body's hole (Next.js's
    // `dynamic-metadata-error-route`).
    expect(output).toContain(
      'Route "/dynamic-metadata-hole": Next.js encountered uncached or runtime data during prerendering.',
    );
    // A dynamic route is named as Next.js names it, not by vinext's matcher.
    expect(output).toContain(
      'Route "/dynamic-connection/[id]": Next.js encountered uncached or runtime data during prerendering.',
    );
    expect(output).not.toContain('Route "/dynamic-connection/:id"');
    expect(output).toContain("Prerender failed: 24 routes errored during static generation.");
  }, 240_000);
});

describe("instant validation with the app's own @vitejs/plugin-rsc", () => {
  // With `vinext({ rsc: false })`, SSR waits for every client reference before
  // the HTML render. Like Next.js's prerender, which waits for every pending
  // module load (`trackPendingModules`), a slow module doesn't fail a route
  // whose only hole is inside <Suspense>, also beside a module whose top-level
  // code reads uncached data.
  it("waits for slow client modules, and fails only the route reading request data outside Suspense", async () => {
    const { exitCode, output } = await buildFixture("app-instant-validation-rsc-false");
    expect(output, "the prerender must have run").toContain("Pre-rendering all routes");
    expect(exitCode, `the build should fail, but it printed:\n${output.slice(-3000)}`).not.toBe(0);
    expect(output).toContain(
      'Route "/blocking": Next.js encountered uncached or runtime data during prerendering.',
    );
    expect(output).not.toContain('Route "/": Next.js encountered');
    expect(output).toContain("Prerender failed: 1 route errored during static generation.");
  }, 240_000);
});

/**
 * Next.js canary runs the SSR of Client Components under a work unit:
 * `prerender-client` during a prerender, `request` during a request. `io()`
 * hangs in a `prerender-client` work unit, like it does in a `prerender` one
 * (packages/next/src/server/request/io.ts), so a Client Component that calls
 * `use(io())` stays behind its Suspense boundary in the static shell, just
 * like a Server Component that awaits `io()`. The client prerender is aborted
 * a task after the server payload is complete, so the build doesn't wait on
 * the hanging promise.
 *
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/request/io.ts
 */
import fs from "node:fs";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { VINEXT_BUILD_LIFECYCLE_CONFIG } from "../packages/vinext/src/build/lifecycle.js";
import { runPrerender } from "../packages/vinext/src/build/run-prerender.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-cache-stages");

function readPrerendered(root: string, route: string): string | null {
  const file = path.join(root, `dist/server/prerendered-routes/${route}.html`);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : null;
}

describe("io() during the SSR of a prerender", () => {
  let root: string;
  let prerenderResult: Awaited<ReturnType<typeof runPrerender>>;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-ssr-work-unit-io-");
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
      [VINEXT_BUILD_LIFECYCLE_CONFIG]: {},
    } as Parameters<typeof createBuilder>[0]);
    await builder.buildApp();
    prerenderResult = await runPrerender({
      root,
      routeRootConfig: {
        appDir: root,
        outDir: builder.config.build.outDir,
        rscOutDir: builder.environments.rsc!.config.build.outDir,
        ssrOutDir: builder.environments.ssr!.config.build.outDir,
        clientOutDir: builder.environments.client!.config.build.outDir,
      },
    });
  }, 180_000);

  afterAll(() => {
    if (root) removeIsolatedFixtureSync(root);
  });

  it("keeps a Client Component's io() content out of the static output", () => {
    const route = prerenderResult?.routes.find((entry) => entry.route === "/client-io");
    expect(route?.status).toBe("rendered");
    const html = readPrerendered(root, "client-io");
    // Next.js: io() hangs under `prerender-client`, so the shell has the
    // fallback and not the content below io().
    expect(html).toContain("<p>client io loading</p>");
    expect(html).not.toContain("client io content");
    // vinext has no resume: the browser renders the boundary, which carries
    // the bail-out digest its recoverable-error handler leaves unreported.
    expect(html).toContain("BAILOUT_TO_CLIENT_SIDE_RENDERING");
  });
});

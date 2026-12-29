/**
 * Next.js canary runs the SSR of Client Components under a work unit:
 * `prerender-client` during a prerender, `request` during a request. `io()`
 * hangs in a `prerender-client` work unit, like it does in a `prerender` one
 * (packages/next/src/server/request/io.ts), so a Client Component that calls
 * `use(io())` stays behind its Suspense boundary in the static shell, just
 * like a Server Component that awaits `io()`. The client prerender is aborted
 * a task after the server payload is complete and the modules it loads are
 * loaded, so the build doesn't wait on the hanging promise.
 *
 * `navigation()` and `prefetch()` resolve in a `request` work unit and throw
 * an InvariantError in a `prerender-client` one
 * (packages/next/src/server/request/cache-stages.ts).
 *
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/request/io.ts
 */
import fs from "node:fs";
import path from "node:path";
import { createBuilder, type Plugin } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { VINEXT_BUILD_LIFECYCLE_CONFIG } from "../packages/vinext/src/build/lifecycle.js";
import { runPrerender } from "../packages/vinext/src/build/run-prerender.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-cache-stages");

function readPrerendered(root: string, route: string): string | null {
  const file = path.join(root, `dist/server/prerendered-routes/${route}.html`);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : null;
}

// A plugin registered after vinext's whose post transform writes a lazy
// import(), as a plugin that generates a Client Component does.
function laterLazyImportPlugin(): Plugin {
  return {
    name: "test:later-lazy-import",
    enforce: "post",
    transform(_code, id) {
      if (!id.endsWith("/client-plugin-lazy/loader.ts")) return null;
      return { code: 'export const loadWidget = () => import("./widget");', map: null };
    },
  };
}

describe("the work unit the SSR of Client Components runs under", () => {
  let root: string;
  let server: import("node:http").Server | undefined;
  let baseUrl: string;
  let prerenderResult: Awaited<ReturnType<typeof runPrerender>>;
  const prerenderErrors: string[] = [];

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-ssr-work-unit-io-");
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root }), laterLazyImportPlugin()],
      logLevel: "silent",
      [VINEXT_BUILD_LIFECYCLE_CONFIG]: {},
    } as Parameters<typeof createBuilder>[0]);
    await builder.buildApp();
    const consoleError = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      prerenderErrors.push(args.map((arg) => String(arg)).join(" "));
    });
    try {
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
    } finally {
      consoleError.mockRestore();
    }
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.join(root, "dist"),
      noCompression: true,
    }));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  }, 180_000);

  afterAll(() => {
    server?.close();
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

  it("renders a next/dynamic component the client prerender loads into the static output", () => {
    const route = prerenderResult?.routes.find((entry) => entry.route === "/client-dynamic");
    expect(route?.status).toBe("rendered");
    const html = readPrerendered(root, "client-dynamic");
    // Next.js waits for pending dynamic import()s before its final client
    // prerender (app-render.tsx, `trackPendingModules`), so the abort doesn't
    // cut the loaded component off.
    expect(html).toContain('<p id="client-dynamic-content">client dynamic content</p>');
    expect(html).not.toContain("BAILOUT_TO_CLIENT_SIDE_RENDERING");
  });

  it("renders a React.lazy component the client prerender imports into the static output", () => {
    const route = prerenderResult?.routes.find((entry) => entry.route === "/client-lazy");
    expect(route?.status).toBe("rendered");
    const html = readPrerendered(root, "client-lazy");
    // Next.js tracks each import() of its SSR layer (`trackDynamicImport`) and
    // waits for them before its final client prerender.
    expect(html).toContain('<p id="client-lazy-content">client lazy content</p>');
    expect(html).not.toContain("BAILOUT_TO_CLIENT_SIDE_RENDERING");
  });

  it("tracks an import() a plugin after vinext's writes", () => {
    const route = prerenderResult?.routes.find((entry) => entry.route === "/client-plugin-lazy");
    expect(route?.status).toBe("rendered");
    const html = readPrerendered(root, "client-plugin-lazy");
    // Next.js wraps the import()s of whatever its loaders compile.
    expect(html).toContain('<p id="client-plugin-lazy-content">client plugin lazy content</p>');
    expect(html).not.toContain("BAILOUT_TO_CLIENT_SIDE_RENDERING");
  });

  it("resolves navigation() and prefetch() in the SSR of a request", async () => {
    const res = await fetch(`${baseUrl}/client-stages-request/1`);
    expect(res.status).toBe(200);
    const html = await res.text();
    // Next.js: both resolve under `request`, so the content below them is in
    // the server-rendered HTML.
    expect(html).toContain('<p id="client-stages-content">client stages content</p>');
    expect(html).not.toContain("<p>client stages loading</p>");
  });

  it("throws the InvariantError of navigation() in the SSR of a prerender", () => {
    // Next.js throws its InvariantError under `prerender-client` (and rejects
    // the import in a Client Component at compile time, which vinext doesn't).
    const logged = prerenderErrors.join("\n");
    expect(logged).toContain('Error occurred prerendering page "/client-stages-prerender"');
    expect(logged).toContain("Invariant: `navigation` must not be used within a Client Component.");
    // A render whose Client Component failed during SSR isn't stored, so the
    // content below navigation() never reaches the static output.
    const route = prerenderResult?.routes.find(
      (entry) => entry.route === "/client-stages-prerender",
    );
    expect(route?.status).not.toBe("rendered");
    expect(readPrerendered(root, "client-stages-prerender")).toBeNull();
  });
});

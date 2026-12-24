/**
 * Next.js canary exports `navigation()` and `prefetch()` from `next/cache`
 * (packages/next/cache.js, implemented in
 * packages/next/src/server/request/cache-stages.ts). In a request render and
 * a static prerender both resolve, so the content below them is rendered.
 * An app that imports them must build with `vinext build`.
 *
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/request/cache-stages.ts
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBuilder } from "vite";
// The in-process prerender's SSR bundle loads react-dom/static on its first
// Cache Components prerender, after Vite's build has set NODE_ENV to
// production. Importing vinext's source here already loaded react and
// react-dom/server under the test environment's NODE_ENV, so load
// react-dom/static with them: a production Fizz build would run on a
// development React. A real `vite build` sets NODE_ENV before it loads the
// config, so before React.
import "react-dom/static";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { VINEXT_BUILD_LIFECYCLE_CONFIG } from "../packages/vinext/src/build/lifecycle.js";
import { runPrerender } from "../packages/vinext/src/build/run-prerender.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-cache-stages");

describe("next/cache navigation() and prefetch()", () => {
  let root: string;
  let server: import("node:http").Server | undefined;
  let baseUrl: string;
  let prerenderResult: Awaited<ReturnType<typeof runPrerender>>;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-cache-stages-");
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
      [VINEXT_BUILD_LIFECYCLE_CONFIG]: {},
    } as Parameters<typeof createBuilder>[0]);
    await builder.buildApp();
    // The prerender phase of `vinext build`, which renders static routes in a
    // prerender work unit.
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
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      outDir: path.join(root, "dist"),
      noCompression: true,
    }));
    const addr = server.address();
    baseUrl = `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`;
  }, 180_000);

  afterAll(() => {
    server?.close();
    if (root) removeIsolatedFixtureSync(root);
  });

  it("resolves navigation() in a request render", async () => {
    const res = await fetch(`${baseUrl}/runtime-navigation/1`);
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/navigation content (<!-- -->)?1/);
  });

  it("resolves prefetch() in a request render", async () => {
    const res = await fetch(`${baseUrl}/runtime-prefetch/2`);
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/prefetch content (<!-- -->)?2/);
  });

  it("renders the content below them in the RSC payload", async () => {
    const res = await fetch(`${baseUrl}/runtime-navigation/3`, {
      headers: { Accept: "text/x-component", RSC: "1" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/x-component");
    expect(await res.text()).toContain("navigation content ");
  });

  // Ported from Next.js: packages/next/src/server/request/cache-stages.ts,
  // which checks isRequestApiAllowedInCurrentPhase before its work unit.
  it("throws in the after() work of a page render", async () => {
    Reflect.deleteProperty(globalThis, "__vinextCacheStagesAfterResults");
    const res = await fetch(`${baseUrl}/after-render`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("after-render");

    // The production server runs in this process, so the page records here.
    const deadline = Date.now() + 10_000;
    let results: Record<string, string> | undefined;
    while (Date.now() < deadline) {
      results = Reflect.get(globalThis, "__vinextCacheStagesAfterResults");
      if (results && Object.keys(results).length === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(results).toEqual({
      "prefetch()": expect.stringContaining(
        "error: Route /after-render used `prefetch()` inside `after()` while rendering. The `prefetch()` function is used to indicate the subsequent code must not run in the app shell",
      ),
      "navigation()": expect.stringContaining(
        "error: Route /after-render used `navigation()` inside `after()` while rendering. The `navigation()` function is used to indicate the subsequent code must only run during an actual navigation",
      ),
    });
  });

  it("resolves both in a static prerender", async () => {
    const route = prerenderResult?.routes.find((entry) => entry.route === "/static-navigation");
    expect(route?.status).toBe("rendered");
    const html = fs.readFileSync(
      path.join(root, "dist/server/prerendered-routes/static-navigation.html"),
      "utf-8",
    );
    expect(html).toContain("static stage content");

    const res = await fetch(`${baseUrl}/static-navigation`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("static stage content");
  });
});

describe("next/cache navigation() and prefetch() consumer types", () => {
  it("declares both through vinext/types", () => {
    // `vinext/types` loads @vinext/types/next. Its vendored next/cache
    // declarations come from the pinned next, which doesn't declare these yet.
    const declarationPath = fileURLToPath(
      new URL("../packages/types/next/index.d.ts", import.meta.url),
    );
    const pages = [
      "app/static-navigation/page.tsx",
      "app/runtime-navigation/[id]/page.tsx",
      "app/runtime-prefetch/[id]/page.tsx",
    ].map((page) => path.join(FIXTURE_DIR, page));
    const tscPath = fileURLToPath(
      new URL("bin/tsc", import.meta.resolve("typescript/package.json")),
    );
    const result = spawnSync(
      process.execPath,
      [
        tscPath,
        declarationPath,
        ...pages,
        "--ignoreConfig",
        "--jsx",
        "react-jsx",
        "--module",
        "esnext",
        "--moduleResolution",
        "bundler",
        "--noEmit",
        "--skipLibCheck",
        "--strict",
        "--target",
        "es2022",
      ],
      { encoding: "utf8" },
    );

    expect(result.error).toBeUndefined();
    expect(result.stdout + result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});

/**
 * Next.js canary exports `navigation()` and `prefetch()` from `next/cache`
 * (packages/next/cache.js, implemented in
 * packages/next/src/server/request/cache-stages.ts). In a request render and
 * a static prerender both resolve, so the content below them is rendered.
 * An app that imports them must build with `vinext build`.
 *
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/request/cache-stages.ts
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

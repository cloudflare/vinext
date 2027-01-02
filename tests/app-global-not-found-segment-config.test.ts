/**
 * Ported from Next.js:
 * test/production/segment-config-precedence/segment-config-precedence-global-not-found.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/production/segment-config-precedence/segment-config-precedence-global-not-found.test.ts
 *
 * `app/global-not-found` renders unmatched URLs without an app layout. Its
 * deployment-oriented segment exports (`runtime`, `preferredRegion`,
 * `maxDuration`) must not turn the synthetic global 404 entry into an Edge
 * route or alter its deployment config, while render-time exports such as
 * `revalidate` remain active during prerendering and ISR serving.
 */
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import type { ViteDevServer } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  buildAppFixture,
  fetchHtml,
  removeIsolatedFixtureSync,
  startFixtureServer,
} from "./helpers.js";

function createGlobalNotFoundFixture(options: { revalidateSeconds: number }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-gnf-segment-config-"));
  const appDir = path.join(dir, "app");
  fs.mkdirSync(appDir, { recursive: true });
  fs.symlinkSync(
    path.resolve(import.meta.dirname, "../node_modules"),
    path.join(dir, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );

  fs.writeFileSync(
    path.join(dir, "next.config.ts"),
    `export default {
  generateBuildId: async () => "gnf-segment-config-build-${options.revalidateSeconds}",
  experimental: {
    globalNotFound: true,
  },
};
`,
  );

  fs.writeFileSync(
    path.join(appDir, "layout.tsx"),
    `export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
  );

  fs.writeFileSync(
    path.join(appDir, "page.tsx"),
    `export const runtime = "nodejs";
export const maxDuration = 71;
export const revalidate = 41;

export default function Page() {
  return <p id="runtime">{process.env.NEXT_RUNTIME}</p>;
}
`,
  );

  fs.writeFileSync(
    path.join(appDir, "global-not-found.tsx"),
    `export const runtime = "edge";
export const preferredRegion = "sfo1";
export const maxDuration = 67;
export const revalidate = ${options.revalidateSeconds};

let renderCount = 0;

export default function GlobalNotFound() {
  renderCount += 1;
  const token = \`\${renderCount}-\${Date.now()}\`;
  return (
    <html data-global-not-found="true">
      <body>
        <p id="runtime">{process.env.NEXT_RUNTIME}</p>
        <p id="render-token">{token}</p>
      </body>
    </html>
  );
}
`,
  );

  return dir;
}

describe("App Router: global-not-found ignores deployment-only segment config (dev)", () => {
  let fixtureDir: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    fixtureDir = createGlobalNotFoundFixture({ revalidateSeconds: 37 });
    ({ server, baseUrl } = await startFixtureServer(fixtureDir, { appRouter: true }));
    await fetch(`${baseUrl}/`).catch(() => {});
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
  });

  it("serves unmatched URLs on Node.js runtime without turning global-not-found into an edge route", async () => {
    const home = await fetchHtml(baseUrl, "/");
    expect(home.res.status).toBe(200);
    expect(home.res.headers.get("x-edge-runtime")).toBeNull();
    expect(home.html).toContain('<p id="runtime">nodejs</p>');

    const missing = await fetchHtml(baseUrl, "/missing");
    expect(missing.res.status).toBe(404);
    expect(missing.res.headers.get("x-edge-runtime")).toBeNull();
    expect(missing.html).toContain('data-global-not-found="true"');
    expect(missing.html).toContain('<p id="runtime">nodejs</p>');
    expect(missing.html).not.toMatch(/<html[^>]*\blang="en"/);
  });
});

describe("App Router: global-not-found ignores deployment-only segment config (production + prerender)", () => {
  let fixtureDir: string;
  let buildOutDir: string;
  let server: http.Server | undefined;
  let baseUrl: string;
  let manifest: {
    routes?: Array<{
      route: string;
      status?: string;
      revalidate?: number | false;
      expire?: number;
      router?: string;
    }>;
  };

  beforeAll(async () => {
    fixtureDir = createGlobalNotFoundFixture({ revalidateSeconds: 37 });
    const rscBundlePath = await buildAppFixture(fixtureDir);
    buildOutDir = path.dirname(path.dirname(rscBundlePath));
    const serverDir = path.join(buildOutDir, "server");
    const prerenderDir = path.join(serverDir, "prerendered-routes");

    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");

    await prerenderApp({
      mode: "default",
      rscBundlePath,
      routes: await appRouter(path.join(fixtureDir, "app")),
      outDir: prerenderDir,
      manifestDir: serverDir,
      config: await resolveNextConfig({
        generateBuildId: async () => "gnf-segment-config-build-37",
        experimental: { globalNotFound: true },
      }),
    });

    manifest = JSON.parse(fs.readFileSync(path.join(serverDir, "vinext-prerender.json"), "utf-8"));

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: buildOutDir,
      noCompression: true,
    }));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Production server did not bind");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 180_000);

  afterAll(() => {
    server?.close();
    if (buildOutDir) removeIsolatedFixtureSync(buildOutDir);
    if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
  });

  it("preserves render-time revalidate in the prerender manifest while ignoring deployment exports", () => {
    const homeEntry = manifest.routes?.find((route) => route.route === "/");
    const notFoundEntry = manifest.routes?.find((route) => route.route === "/404");

    // Positive control for the ordinary page.
    expect(homeEntry).toMatchObject({
      route: "/",
      status: "rendered",
      revalidate: 41,
      router: "app",
    });

    expect(notFoundEntry).toMatchObject({
      route: "/404",
      status: "rendered",
      revalidate: 37,
      router: "app",
    });
    expect(typeof notFoundEntry?.expire).toBe("number");

    const html404 = fs.readFileSync(
      path.join(buildOutDir, "server", "prerendered-routes", "404.html"),
      "utf-8",
    );
    expect(html404).toContain('data-global-not-found="true"');
    expect(html404).toContain('<p id="runtime">nodejs</p>');
  });

  it("serves unmatched URLs from the prerender-seeded cache on Node.js without x-edge-runtime", async () => {
    const first = await fetch(`${baseUrl}/missing`);
    expect(first.status).toBe(404);
    expect(first.headers.get("x-edge-runtime")).toBeNull();
    expect(first.headers.get("x-nextjs-cache")).toBe("HIT");
    const firstHtml = await first.text();
    expect(firstHtml).toContain('data-global-not-found="true"');
    expect(firstHtml).toContain('<p id="runtime">nodejs</p>');

    const second = await fetch(`${baseUrl}/another-missing`);
    expect(second.status).toBe(404);
    expect(second.headers.get("x-edge-runtime")).toBeNull();
    expect(second.headers.get("x-nextjs-cache")).toBe("HIT");
    expect(await second.text()).toBe(firstHtml);
  });
});

describe("App Router: global-not-found ISR revalidation in production", () => {
  let fixtureDir: string;
  let buildOutDir: string;
  let server: http.Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    fixtureDir = createGlobalNotFoundFixture({ revalidateSeconds: 1 });
    const rscBundlePath = await buildAppFixture(fixtureDir);
    buildOutDir = path.dirname(path.dirname(rscBundlePath));
    const serverDir = path.join(buildOutDir, "server");
    const prerenderDir = path.join(serverDir, "prerendered-routes");

    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");

    await prerenderApp({
      mode: "default",
      rscBundlePath,
      routes: await appRouter(path.join(fixtureDir, "app")),
      outDir: prerenderDir,
      manifestDir: serverDir,
      config: await resolveNextConfig({
        generateBuildId: async () => "gnf-segment-config-build-1",
        experimental: { globalNotFound: true },
      }),
    });

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: buildOutDir,
      noCompression: true,
    }));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Production server did not bind");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 180_000);

  afterAll(() => {
    server?.close();
    if (buildOutDir) removeIsolatedFixtureSync(buildOutDir);
    if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
  });

  it("revalidates global-not-found after its configured revalidate window while staying non-edge", async () => {
    const extractToken = (html: string) =>
      /<p id="render-token">([^<]+)<\/p>/.exec(html)?.[1] ?? "";

    const first = await fetch(`${baseUrl}/missing-isr`);
    expect(first.status).toBe(404);
    expect(first.headers.get("x-edge-runtime")).toBeNull();
    expect(first.headers.get("x-nextjs-cache")).toBe("HIT");
    const firstHtml = await first.text();
    expect(firstHtml).toContain('<p id="runtime">nodejs</p>');
    const initialToken = extractToken(firstHtml);
    expect(initialToken).not.toBe("");

    // Wait past the 1s revalidate window so the prerender-seeded entry turns stale.
    await new Promise((resolve) => setTimeout(resolve, 1_200));

    const stale = await fetch(`${baseUrl}/missing-isr`);
    expect(stale.status).toBe(404);
    expect(stale.headers.get("x-edge-runtime")).toBeNull();
    expect(stale.headers.get("x-nextjs-cache")).toBe("STALE");
    expect(extractToken(await stale.text())).toBe(initialToken);

    // Poll briefly for background regeneration to write the fresh render.
    let freshHtml = "";
    let freshCacheHeader: string | null = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const res = await fetch(`${baseUrl}/missing-isr`);
      expect(res.status).toBe(404);
      expect(res.headers.get("x-edge-runtime")).toBeNull();
      freshCacheHeader = res.headers.get("x-nextjs-cache");
      freshHtml = await res.text();
      if (freshCacheHeader === "HIT") break;
    }

    expect(freshCacheHeader).toBe("HIT");
    expect(freshHtml).toContain('<p id="runtime">nodejs</p>');
    expect(extractToken(freshHtml)).not.toBe(initialToken);
    // Subsequent hit within the new revalidate window stays cached.
    const nextHit = await fetch(`${baseUrl}/missing-isr-2`);
    expect(nextHit.status).toBe(404);
    expect(nextHit.headers.get("x-nextjs-cache")).toBe("HIT");
    expect(await nextHit.text()).toBe(freshHtml);
  });
});

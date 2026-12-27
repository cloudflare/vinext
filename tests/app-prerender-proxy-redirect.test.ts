// With next-intl's `localePrefix: "never"`, the proxy redirects every prefixed
// URL (`/en/about` -> `/about`). Next.js's build renders the
// generateStaticParams paths directly, without running the proxy
// (packages/next/src/export/worker.ts -> export/routes/app-page.ts), so `/en`,
// `/nl`, `/en/about` and `/nl/about` are all prerendered. At runtime the proxy
// still runs before the stored page is served.
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { buildAppFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-prerender-proxy-redirect");

describe("prerenderApp with a proxy that redirects the concrete paths", () => {
  let buildDir: string;
  let prerenderDir: string;
  let routes: PrerenderRouteResult[];
  let server: Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    const rscBundlePath = await buildAppFixture(FIXTURE_DIR);
    const serverDir = path.dirname(rscBundlePath);
    buildDir = path.dirname(serverDir);
    prerenderDir = path.join(serverDir, "prerendered-routes");

    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    ({ routes } = await prerenderApp({
      mode: "default",
      rscBundlePath,
      routes: await appRouter(path.join(FIXTURE_DIR, "app")),
      outDir: prerenderDir,
      manifestDir: serverDir,
      config: await resolveNextConfig({}),
    }));

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({ port: 0, outDir: buildDir, noCompression: true }));
    const address = server.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("production server did not expose a TCP port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 180_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
  });

  it("prerenders every generateStaticParams path without running the proxy", () => {
    const localeRoutes = routes.filter((route) => route.route.startsWith("/:locale"));
    expect(
      localeRoutes.filter((route) => route.status === "error"),
      "no [locale] route should fail to prerender",
    ).toEqual([]);
    const rendered = localeRoutes
      .filter((route) => route.status === "rendered")
      .map((route) => ("path" in route && route.path) || route.route)
      .sort();
    expect(rendered).toEqual(["/en", "/en/about", "/nl", "/nl/about"]);
    expect(fs.readFileSync(path.join(prerenderDir, "nl/about.html"), "utf8")).toContain(
      "about: <!-- -->nl",
    );
  });

  it("still runs the proxy before serving the prerendered pages", async () => {
    const redirected = await fetch(`${baseUrl}/nl/about`, { redirect: "manual" });
    expect(redirected.status).toBe(307);
    expect(new URL(redirected.headers.get("location") ?? "", baseUrl).pathname).toBe("/about");
    await redirected.body?.cancel();

    // The proxy rewrites the unprefixed path to the default locale, whose
    // prerendered page is served from the seeded cache.
    const rewritten = await fetch(`${baseUrl}/about`);
    expect(rewritten.status).toBe(200);
    expect(await rewritten.text()).toContain("about: <!-- -->en");
  });
});

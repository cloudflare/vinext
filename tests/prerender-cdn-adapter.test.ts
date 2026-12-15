/**
 * Prerendering a Cloudflare Workers build that uses the Workers Cache CDN
 * adapter. The adapter serves the build through its staged gateway: the
 * request stage hands each prerender request to the App response stage, and
 * both rebuild the execution context on the way.
 *
 * Kept apart from prerender.test.ts: loading a Worker bundle replaces this
 * process's `process` global with a polyfill, so a second Cloudflare build in
 * the same file fails.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { workersCacheCdnAdapter } from "../packages/cloudflare/src/cache/workers-cache-cdn-adapter.js";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { buildCloudflareAppFixture } from "./helpers.js";

const CF_FIXTURE = path.resolve(import.meta.dirname, "./fixtures/cf-app-basic");

// The adapter's gateway imports cloudflare:workers. The prerender phase loads
// it through a Node loader hook that stubs the module
// (build/prerender-cloudflare-loader.ts), which Vitest's module runner doesn't
// apply, so stub it the same way here.
vi.mock("cloudflare:workers", () => {
  const unavailable = () => {
    throw new Error("Cloudflare bindings are unavailable during build-time prerendering.");
  };
  const inaccessible = new Proxy({}, { get: unavailable });
  return {
    tracing: undefined,
    env: inaccessible,
    exports: inaccessible,
    cache: inaccessible,
    WorkerEntrypoint: class {
      constructor() {
        unavailable();
      }
    },
  };
});

describe("Cloudflare Workers build with the Workers Cache CDN adapter (cf-app-basic)", () => {
  let outDir: string;
  let allResults: PrerenderRouteResult[];

  beforeAll(async () => {
    const { root, rscBundlePath } = await buildCloudflareAppFixture(CF_FIXTURE, {
      cache: { cdn: workersCacheCdnAdapter() },
    });
    outDir = path.join(root, "dist", "server", "prerendered-routes");

    const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
    const result = await runPrerender({ root, rscBundlePath });
    allResults = result?.routes ?? [];
  }, 180_000);

  it("renders generateStaticParams paths that middleware redirects, like next build", () => {
    // The fixture's middleware redirects every /prerender-proxy-redirect/*
    // path, as next-intl's `localePrefix: "never"` does for prefixed URLs.
    // Next.js's export worker renders the params without running it.
    for (const locale of ["en", "nl"]) {
      const r = allResults.find(
        (result) => "path" in result && result.path === `/prerender-proxy-redirect/${locale}`,
      );
      expect(r).toMatchObject({
        route: "/prerender-proxy-redirect/:locale",
        path: `/prerender-proxy-redirect/${locale}`,
        status: "rendered",
      });
      expect(
        fs.readFileSync(path.join(outDir, `prerender-proxy-redirect/${locale}.html`), "utf8"),
      ).toContain(`proxy redirect: <!-- -->${locale}`);
    }
  });
});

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
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { workersCacheCdnAdapter } from "../packages/cloudflare/src/cache/workers-cache-cdn-adapter.js";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import {
  VINEXT_CACHEABILITY_PROBE_HEADER,
  VINEXT_PRERENDER_SECRET_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { buildCloudflareAppFixture, removeIsolatedFixtureSync } from "./helpers.js";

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
  let root: string;
  let rscBundlePath: string;
  let outDir: string;
  let allResults: PrerenderRouteResult[];

  beforeAll(async () => {
    ({ root, rscBundlePath } = await buildCloudflareAppFixture(CF_FIXTURE, {
      cache: { cdn: workersCacheCdnAdapter() },
    }));
    outDir = path.join(root, "dist", "server", "prerendered-routes");

    const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
    const result = await runPrerender({ root, rscBundlePath });
    allResults = result?.routes ?? [];
  }, 180_000);

  afterAll(() => {
    if (root) removeIsolatedFixtureSync(root);
  });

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

  it("runs middleware for a cacheability probe that carries the build's secret", async () => {
    // A cacheability probe authenticates with the build's prerender secret,
    // as the build's own renders do, but it classifies the route as requests
    // see it, so middleware must run. VINEXT_PRERENDER=1 can reach a deployed
    // Worker through a next.config `env` entry or a Worker var. The probe goes
    // to the Worker directly (the Node prerender server strips its header).
    const previousFlag = process.env.VINEXT_PRERENDER;
    process.env.VINEXT_PRERENDER = "1";
    try {
      const { readPrerenderSecret } = await import("../packages/vinext/src/build/prerender.js");
      const secret = readPrerenderSecret(path.dirname(rscBundlePath));
      expect(secret).toBeTruthy();
      const worker = (await import(pathToFileURL(rscBundlePath).href)) as {
        default: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
      };
      const response = await worker.default.fetch(
        new Request("http://localhost/prerender-proxy-redirect/nl", {
          headers: {
            [VINEXT_CACHEABILITY_PROBE_HEADER]: "1",
            [VINEXT_PRERENDER_SECRET_HEADER]: secret!,
          },
          redirect: "manual",
        }),
        {},
        { waitUntil() {}, passThroughOnException() {} },
      );
      // The probe answers with its classification of the response it saw:
      // middleware's redirect, not the rendered page.
      expect(response.headers.get("content-type")).toBe("application/json");
      const payload = (await response.json()) as { status?: number; state?: string };
      expect(payload).toMatchObject({ status: 307, state: "probe-failed" });
    } finally {
      if (previousFlag === undefined) delete process.env.VINEXT_PRERENDER;
      else process.env.VINEXT_PRERENDER = previousFlag;
    }
  });
});

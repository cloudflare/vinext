// Ported from Next.js:
// test/e2e/app-dir/use-cache-default-profile-expire-zero/use-cache-default-profile-expire-zero.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-default-profile-expire-zero/use-cache-default-profile-expire-zero.test.ts
//
// With `cacheLife: { default: { expire: 0 } }`, Next.js reports
// `nested-use-cache-no-explicit-cachelife` only when the default profile is
// prerenderable (use-cache-wrapper.ts, `shouldReportNestedCacheError`), so the
// build's prerender of a nested short-lived cache must not fail.
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { buildAppFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-use-cache-default-expire-zero");
const isoDateRegExp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe("use-cache-default-profile-expire-zero", () => {
  let buildDir: string;
  let routes: PrerenderRouteResult[];
  let server: Server | undefined;
  let baseUrl: string;
  const logged: string[] = [];

  beforeAll(async () => {
    const record = (...args: unknown[]) => {
      logged.push(
        args.map((arg) => (arg instanceof Error ? String(arg.stack) : String(arg))).join(" "),
      );
    };
    vi.spyOn(console, "error").mockImplementation(record);
    vi.spyOn(console, "warn").mockImplementation(record);

    const rscBundlePath = await buildAppFixture(FIXTURE_DIR);
    const serverDir = path.dirname(rscBundlePath);
    buildDir = path.dirname(serverDir);

    // Run from source, the prerender server is in this process, so its fetch
    // calls go through the fetch the app's runtime patched, which can leave a
    // skipped dynamic route's `body.cancel()` pending. A real build forks the
    // server, so its fetch is never patched: prerender with the original one.
    const fetchGlobals = globalThis as typeof globalThis & Record<symbol, typeof fetch | undefined>;
    const patchedFetch = globalThis.fetch;
    globalThis.fetch = fetchGlobals[Symbol.for("vinext.fetchCache.originalFetch")] ?? patchedFetch;
    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { loadNextConfig, resolveNextConfig } =
      await import("../packages/vinext/src/config/next-config.js");
    ({ routes } = await prerenderApp({
      mode: "default",
      rscBundlePath,
      routes: await appRouter(path.join(FIXTURE_DIR, "app")),
      outDir: path.join(serverDir, "prerendered-routes"),
      manifestDir: serverDir,
      config: await resolveNextConfig(await loadNextConfig(FIXTURE_DIR), FIXTURE_DIR),
    }).finally(() => {
      globalThis.fetch = patchedFetch;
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
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
  });

  async function readCachedValue(pathname: string): Promise<string> {
    const response = await fetch(`${baseUrl}${pathname}`);
    const html = await response.text();
    const match = /<p id="value">([^<]*)<\/p>/.exec(html);
    if (!match) throw new Error(`Found no cached value in the HTML of ${pathname}.`);
    return match[1];
  }

  it("treats a short default cacheLife profile as a dynamic hole, not a nested-cache error", async () => {
    const initialValue = await readCachedValue("/");
    expect(initialValue).toMatch(isoDateRegExp);
    expect(logged.join("\n")).not.toContain("nested-use-cache-no-explicit-cachelife");

    // An `expire: 0` cache is a dynamic hole: the prerender leaves it out, so
    // the page is not stored and regenerates on every request.
    expect(routes.find((route) => route.route === "/")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
    await vi.waitFor(
      async () => {
        const value = await readCachedValue("/");
        expect(value).toMatch(isoDateRegExp);
        expect(value).not.toEqual(initialValue);
      },
      { timeout: 3_000, interval: 50 },
    );
  });

  it("leaves a zero-revalidate cache with a long expire out of the prerender and the page cache", async () => {
    // Like Next.js (use-cache-wrapper.ts, `revalidate === 0 || expire <
    // MIN_PRERENDERABLE_EXPIRE`), `revalidate: 0` alone makes the entry a
    // dynamic hole, whatever its `expire`.
    expect(routes.find((route) => route.route === "/revalidate-zero")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
    // The page renders dynamically: it is no ISR candidate (not even a MISS),
    // and the client router doesn't treat it as static.
    for (let i = 0; i < 2; i++) {
      const response = await fetch(`${baseUrl}/revalidate-zero`);
      const body = await response.text();
      expect(body).toMatch(/<p id="value">\d{4}-/);
      expect(body).toContain('"initialCacheKind":"dynamic"');
      expect(response.headers.get("x-vinext-cache")).toBeNull();
      expect(response.headers.get("cache-control") ?? "").not.toContain("s-maxage");
    }
  });

  it("does not error when a short-lived cache is nested under a dynamic default profile", async () => {
    // The outer cache takes the inner one's short `expire`, so it is a dynamic
    // hole too.
    expect(routes.find((route) => route.route === "/nested")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
    expect(routes.filter((route) => route.status === "error")).toEqual([]);
    expect(await readCachedValue("/nested")).toMatch(isoDateRegExp);
    expect(logged.join("\n")).not.toContain("nested-use-cache-no-explicit-cachelife");
  });
});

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
// The in-process prerender's SSR bundle loads react-dom/static on its first
// Cache Components prerender, after Vite's build has set NODE_ENV to
// production. Importing vinext's source here already loaded react and
// react-dom/server under the test environment's NODE_ENV, so load
// react-dom/static with them: a production Fizz build would run on a
// development React. A real `vite build` sets NODE_ENV before it loads the
// config, so before React.
import "react-dom/static";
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

  it("does not raise the nested-cache error for a non-nested default-profile cache", async () => {
    expect(await readCachedValue("/")).toMatch(isoDateRegExp);
    expect(logged.join("\n")).not.toContain("nested-use-cache-no-explicit-cachelife");
  });

  it("does not error when a short-lived cache is nested under a dynamic default profile", async () => {
    const nested = routes.find((route) => route.route === "/nested");
    expect(nested?.status).not.toBe("error");
    expect(routes.filter((route) => route.status === "error")).toEqual([]);
    expect(await readCachedValue("/nested")).toMatch(isoDateRegExp);
    expect(logged.join("\n")).not.toContain("nested-use-cache-no-explicit-cachelife");
  });
});

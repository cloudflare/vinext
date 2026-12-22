/**
 * With `cacheComponents: true`, Next.js's build prerenders every App Router GET
 * Route Handler that finishes within the task without request data, and
 * serves the stored response afterwards. Handlers that read request data, or
 * whose handler or body waits on a later task, stay dynamic.
 *
 * Ported from Next.js:
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components/cache-components.routes.test.ts
 * (packages/next/src/export/routes/app-route.ts,
 * packages/next/src/server/route-modules/app-route/module.ts prerenderToResponse)
 *
 * vinext runs the task check in one pass, without Next.js's cache-filling
 * prospective pass, so the cached-I/O cases of the upstream file are not
 * ported. The server stores the same response when a handler finishes within
 * the task at runtime, so a deploy without a build prerender gets it too.
 */
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { buildAppFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-cache-components-route-handlers",
);

describe("cacheComponents GET Route Handler prerendering", () => {
  let buildDir: string;
  let routes: PrerenderRouteResult[];
  let server: Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    // One build ID for the bundle and its prerendered artifacts.
    const nextConfig = { cacheComponents: true, generateBuildId: () => "route-handler-build" };
    const rscBundlePath = await buildAppFixture(FIXTURE_DIR, nextConfig);
    const serverDir = path.dirname(rscBundlePath);
    buildDir = path.dirname(serverDir);

    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    ({ routes } = await prerenderApp({
      mode: "default",
      rscBundlePath,
      routes: await appRouter(path.join(FIXTURE_DIR, "app")),
      outDir: path.join(serverDir, "prerendered-routes"),
      manifestDir: serverDir,
      config: await resolveNextConfig(nextConfig),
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

  async function json(pathname: string, init?: RequestInit) {
    const res = await fetch(`${baseUrl}${pathname}`, init);
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  function prerenderStatus(route: string, pathname = route) {
    const result = routes.find(
      (r) => r.route === route && (r.status !== "rendered" || (r.path ?? r.route) === pathname),
    );
    return result?.status === "skipped" ? `skipped:${result.reason}` : result?.status;
  }

  it("prerenders only the GET handlers that finish within the task", () => {
    for (const route of [
      "/routes/static-string-sync",
      "/routes/static-string-async",
      "/routes/static-stream-sync",
      "/routes/static-stream-async",
      "/routes/microtask",
    ]) {
      expect(prerenderStatus(route), route).toBe("rendered");
    }
    expect(prerenderStatus("/routes/:dyn", "/routes/1")).toBe("rendered");
    for (const route of [
      "/routes/dynamic-cookies",
      "/routes/dynamic-headers",
      "/routes/dynamic-stream",
      "/routes/dynamic-url",
      "/routes/task",
      "/runtime/static-after-build",
      "/runtime/task",
    ]) {
      expect(prerenderStatus(route), route).toBe("skipped:dynamic");
    }
  });

  it("should not prerender GET route handlers that use dynamic APIs", async () => {
    let body = await json("/routes/dynamic-cookies");
    expect(body.value).toBe("at runtime");
    expect(body.type).toBe("cookies");

    body = await json("/routes/dynamic-headers");
    expect(body.value).toBe("at runtime");
    expect(body.type).toBe("headers");

    body = await json("/routes/dynamic-stream");
    expect(body.value).toBe("at runtime");
    expect(body.message).toBe("dynamic stream");

    body = await json("/routes/dynamic-url?foo=bar");
    expect(body.value).toBe("at runtime");
    expect(body.search).toBe("?foo=bar");
  });

  it("should prerender GET route handlers that complete synchronously or in a microtask", async () => {
    let body = await json("/routes/microtask");
    expect(body.value).toBe("at buildtime");
    expect(body.message).toBe("microtask");

    body = await json("/routes/static-stream-sync");
    expect(body.value).toBe("at buildtime");
    expect(body.message).toBe("stream response");

    body = await json("/routes/static-stream-async");
    expect(body.value).toBe("at buildtime");
    expect(body.message).toBe("stream response");

    body = await json("/routes/static-string-sync");
    expect(body.value).toBe("at buildtime");
    expect(body.message).toBe("string response");

    body = await json("/routes/static-string-async");
    expect(body.value).toBe("at buildtime");
    expect(body.message).toBe("string response");
  });

  it("should not prerender GET route handlers that complete in a new Task", async () => {
    const body = await json("/routes/task");
    expect(body.value).toBe("at runtime");
    expect(body.message).toBe("task");
  });

  it("should prerender GET route handlers when accessing params", async () => {
    let body = await json("/routes/1");
    expect(body.value).toBe("at buildtime");
    expect(body.type).toBe("dynamic params");
    expect(body.param).toBe("1");

    body = await json("/routes/2");
    expect(body.value).toBe("at runtime");
    expect(body.type).toBe("dynamic params");
    expect(body.param).toBe("2");
  });

  it("stores a handler that finishes within the task at runtime, as the build would", async () => {
    const first = await json("/runtime/static-after-build");
    const second = await json("/runtime/static-after-build");
    expect(second.random).toBe(first.random);
  });

  it("does not store a handler that waits on a later task at runtime", async () => {
    const first = await json("/runtime/task");
    const second = await json("/runtime/task");
    expect(second.random).not.toBe(first.random);
  });
});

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
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { createPrerenderRouteHandlerEnvelopeResponse } from "../packages/vinext/src/server/prerender-route-handler-marker.js";
import { buildAppFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-cache-components-route-handlers",
);

type PrerenderedFixture = {
  baseUrl: string;
  buildDir: string;
  routes: PrerenderRouteResult[];
  server: Server;
};

/** Builds the fixture, prerenders it, and starts the production server on it. */
async function startPrerenderedFixture(nextConfig: {
  cacheComponents: true;
  generateBuildId: () => string;
  trailingSlash?: boolean;
  skipTrailingSlashRedirect?: boolean;
}): Promise<PrerenderedFixture> {
  // generateBuildId gives the bundle and its prerendered artifacts one build ID.
  const rscBundlePath = await buildAppFixture(FIXTURE_DIR, nextConfig);
  const serverDir = path.dirname(rscBundlePath);
  const buildDir = path.dirname(serverDir);

  const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
  const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
  const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
  const { routes } = await prerenderApp({
    mode: "default",
    rscBundlePath,
    routes: await appRouter(path.join(FIXTURE_DIR, "app")),
    outDir: path.join(serverDir, "prerendered-routes"),
    manifestDir: serverDir,
    config: await resolveNextConfig(nextConfig),
  });

  const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
  const { server } = await startProdServer({ port: 0, outDir: buildDir, noCompression: true });
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("production server did not expose a TCP port");
  }
  return { baseUrl: `http://127.0.0.1:${address.port}`, buildDir, routes, server };
}

async function stopPrerenderedFixture(fixture: PrerenderedFixture | undefined): Promise<void> {
  if (!fixture) return;
  await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
  fs.rmSync(fixture.buildDir, { recursive: true, force: true });
}

describe("the prerender server's Route Handler envelope", () => {
  it.each([
    { name: "dynamic", recorded: {} },
    { name: "threw", recorded: { threw: true } },
  ])(
    "answers $name without waiting on a discarded body whose cancel() never settles",
    async ({ name, recorded }) => {
      const body = new ReadableStream<Uint8Array>({
        pull: () => new Promise<void>(() => {}),
        cancel: () => new Promise<void>(() => {}),
      });
      const envelope = createPrerenderRouteHandlerEnvelopeResponse(
        new Response(body, { status: name === "threw" ? 500 : 200 }),
        recorded,
      );
      const settled = await Promise.race([
        envelope.then((response) => response.json() as Promise<{ kind: string }>),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000)),
      ]);
      expect(settled).toEqual({ kind: name });
    },
  );
});

describe("cacheComponents GET Route Handler prerendering", () => {
  let fixture: PrerenderedFixture | undefined;
  let routes: PrerenderRouteResult[];
  let baseUrl: string;

  beforeAll(async () => {
    fixture = await startPrerenderedFixture({
      cacheComponents: true,
      generateBuildId: () => "route-handler-build",
    });
    ({ routes, baseUrl } = fixture);
  }, 180_000);

  afterAll(() => stopPrerenderedFixture(fixture));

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
      // Its own copy of the build-internal marker doesn't count.
      "/routes/forged-marker",
      // The build stops waiting at the deadline instead of hanging.
      "/routes/never-settles",
      // Never run at build, since it exports a mutating method.
      "/routes/never-settles-post",
      // Its request read interrupts the prerender before it throws.
      "/routes/dynamic-then-throws",
      // exportAppRoute stores only a status below 400, or 404.
      "/routes/error-status",
    ]) {
      expect(prerenderStatus(route), route).toBe("skipped:dynamic");
    }
  });

  it("prerenders a handler with a large response header, keeping the header", async () => {
    expect(prerenderStatus("/routes/large-header")).toBe("rendered");
    const res = await fetch(`${baseUrl}/routes/large-header`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-nextjs-cache")).toBe("HIT");
    expect(res.headers.get("x-large")).toBe("a".repeat(10_000));
    expect(((await res.json()) as { value: string }).value).toBe("at buildtime");
  });

  it("stores an encoded body's bytes as the handler sent them", async () => {
    expect(prerenderStatus("/routes/gzip")).toBe("rendered");
    const res = await fetch(`${baseUrl}/routes/gzip`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-nextjs-cache")).toBe("HIT");
    // On Node a Route Handler's body goes out unframed, as the live response
    // does (app-route-handler-response.ts), so the hit carries the handler's
    // own gzip bytes rather than a decoded copy.
    const body = gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf-8");
    expect((JSON.parse(body) as { value: string }).value).toBe("at buildtime");
  });

  it("prerenders a handler with many long header names, keeping them", async () => {
    expect(prerenderStatus("/routes/many-headers")).toBe("rendered");
    const res = await fetch(`${baseUrl}/routes/many-headers`);
    expect(res.headers.get("x-nextjs-cache")).toBe("HIT");
    expect(res.headers.get(`x-89-${"n".repeat(93)}`)).toBe("1");
  });

  it("ignores the build-internal render-error header a static handler sends", () => {
    expect(prerenderStatus("/routes/forged-render-error")).toBe("rendered");
  });

  it("fails the build for a Route Handler's generateStaticParams that leaves out a required param", () => {
    // Partial params are a Cache Components page (PPR) feature only.
    expect(routes.find((r) => r.route === "/routes/partial/:a/:b")).toMatchObject({
      status: "error",
      fatal: true,
    });
  });

  it("fails the build for a handler that throws within the task", () => {
    // exportAppRoute rethrows every error but a dynamic-usage one
    // (export/routes/app-route.ts).
    expect(routes.find((r) => r.route === "/routes/throws")).toMatchObject({
      status: "error",
      fatal: true,
    });
  });

  it("serves an error status a handler returns without a shared cache policy", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(`${baseUrl}/routes/error-status`);
      expect(res.status).toBe(503);
      expect(res.headers.get("x-nextjs-cache")).toBeNull();
      expect(res.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    }
  });

  it("prerenders a returned Response.redirect(), whose headers are immutable", async () => {
    expect(routes.find((r) => r.route === "/routes/response-redirect")).toMatchObject({
      status: "rendered",
      responseStatus: 307,
      headers: { location: "https://example.com/target" },
    });
    const res = await fetch(`${baseUrl}/routes/response-redirect`, { redirect: "manual" });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://example.com/target");
    expect(res.headers.get("x-nextjs-cache")).toBe("HIT");
  });

  it("prerenders a handler that sets a cookie on its own Response, with the cookie", async () => {
    // exportAppRoute stores every outgoing header (export/routes/app-route.ts).
    expect(prerenderStatus("/routes/set-cookie")).toBe("rendered");
    const res = await fetch(`${baseUrl}/routes/set-cookie`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-nextjs-cache")).toBe("HIT");
    expect(res.headers.getSetCookie()).toEqual(["flavor=build; Path=/"]);
    expect(((await res.json()) as { value: string }).value).toBe("at buildtime");
  });

  it("prerenders a redirect() or notFound() thrown within the task, as Next.js stores them", async () => {
    // exportAppRoute stores a status below 400, or 404 (export/routes/app-route.ts).
    const redirectEntry = routes.find((r) => r.route === "/routes/redirect");
    expect(redirectEntry).toMatchObject({
      status: "rendered",
      responseStatus: 307,
      headers: { location: "/routes/static-string-sync" },
    });
    const notFoundEntry = routes.find((r) => r.route === "/routes/not-found");
    expect(notFoundEntry).toMatchObject({ status: "rendered", responseStatus: 404 });

    const redirected = await fetch(`${baseUrl}/routes/redirect`, { redirect: "manual" });
    expect(redirected.status).toBe(307);
    expect(redirected.headers.get("location")).toBe("/routes/static-string-sync");
    expect(redirected.headers.get("x-nextjs-cache")).toBe("HIT");

    const missing = await fetch(`${baseUrl}/routes/not-found`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-nextjs-cache")).toBe("HIT");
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

describe("cacheComponents GET Route Handler prerendering with trailingSlash", () => {
  let fixture: PrerenderedFixture | undefined;

  beforeAll(async () => {
    fixture = await startPrerenderedFixture({
      cacheComponents: true,
      generateBuildId: () => "route-handler-trailing-slash-build",
      trailingSlash: true,
    });
  }, 180_000);

  afterAll(() => stopPrerenderedFixture(fixture));

  it("serves the build-time response at the slash form the handler answers at", async () => {
    for (const pathname of ["/routes/static-string-sync/", "/routes/1/"]) {
      const res = await fetch(`${fixture!.baseUrl}${pathname}`);
      expect(res.status, pathname).toBe(200);
      expect(res.headers.get("x-nextjs-cache"), pathname).toBe("HIT");
      expect(((await res.json()) as { value: string }).value, pathname).toBe("at buildtime");
    }
  });

  it("serves the build-time response at both spellings of a path the redirect leaves alone", async () => {
    // Next.js keys the entry by the route with its trailing slash removed
    // (resolvedPathname in RouteModule.prepare).
    for (const pathname of ["/routes/feed.a-b", "/routes/feed.a-b/"]) {
      const res = await fetch(`${fixture!.baseUrl}${pathname}`, { redirect: "manual" });
      expect(res.status, pathname).toBe(200);
      expect(res.headers.get("x-nextjs-cache"), pathname).toBe("HIT");
      expect(((await res.json()) as { value: string }).value, pathname).toBe("at buildtime");
    }
  });

  it("serves a file-shaped path at the unslashed form the request pipeline keeps", async () => {
    const res = await fetch(`${fixture!.baseUrl}/routes/feed.xml`, { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-nextjs-cache")).toBe("HIT");
    expect(((await res.json()) as { value: string }).value).toBe("at buildtime");
  });
});

describe("cacheComponents GET Route Handler prerendering with trailingSlash and skipTrailingSlashRedirect", () => {
  let fixture: PrerenderedFixture | undefined;

  beforeAll(async () => {
    fixture = await startPrerenderedFixture({
      cacheComponents: true,
      generateBuildId: () => "route-handler-skip-trailing-slash-redirect-build",
      trailingSlash: true,
      skipTrailingSlashRedirect: true,
    });
  }, 180_000);

  afterAll(() => stopPrerenderedFixture(fixture));

  it("serves the build-time response at both spellings the handler answers at", async () => {
    // Next.js keys the entry by the route, whatever the request's spelling
    // (build/templates/app-route.ts cacheKey).
    for (const pathname of [
      "/routes/static-string-sync/",
      "/routes/static-string-sync",
      "/routes/1/",
      "/routes/1",
    ]) {
      const res = await fetch(`${fixture!.baseUrl}${pathname}`, { redirect: "manual" });
      expect(res.status, pathname).toBe(200);
      expect(res.headers.get("x-nextjs-cache"), pathname).toBe("HIT");
      expect(((await res.json()) as { value: string }).value, pathname).toBe("at buildtime");
    }
  });

  it("keeps one runtime entry for both spellings, so a store under one serves the other", async () => {
    const read = async (pathname: string) => {
      const res = await fetch(`${fixture!.baseUrl}${pathname}`, { redirect: "manual" });
      expect(res.status, pathname).toBe(200);
      return {
        cache: res.headers.get("x-nextjs-cache"),
        random: ((await res.json()) as { random: number }).random,
      };
    };
    const first = await read("/runtime/static-after-build");
    const second = await read("/runtime/static-after-build/");
    expect(second.cache).toBe("HIT");
    expect(second.random).toBe(first.random);
  });
});

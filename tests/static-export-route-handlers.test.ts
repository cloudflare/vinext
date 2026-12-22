/**
 * A static export writes the body of each GET Route Handler that opts into
 * static generation as a file at the handler's path, as Next.js does, so a
 * static host serves it. The fixture sets `trailingSlash`, which doesn't add
 * an index file for a handler. A handler that reads request data fails the
 * export, as Next.js runs every exported handler with `dynamic = "error"`.
 *
 * Ported from Next.js: test/e2e/app-dir-export/test/utils.ts (`api/json`, `api/txt`),
 * dynamicapiroute.test.ts and dynamicapiroute-force.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir-export/test/utils.ts
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { PrerenderResult } from "../packages/vinext/src/build/prerender.js";
import { runPrerender } from "../packages/vinext/src/build/run-prerender.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/static-export");
const ERROR_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/static-export-route-error");
const CONFIG_ERROR_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/static-export-route-config-error",
);
const DYNAMIC_PARAMS_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/static-export-route-dynamic-params",
);
const BASE_PATH_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/static-export-route-base-path",
);

async function build(fixtureDir: string, prefix: string) {
  const root = await createIsolatedFixture(
    fixtureDir,
    prefix,
    undefined,
    path.join(FIXTURE_DIR, "node_modules"),
  );
  const builder = await createBuilder({
    root,
    configFile: false,
    plugins: [vinext({ appDir: root })],
    logLevel: "silent",
  });
  await builder.buildApp();
  return root;
}

async function buildAndPrerender(fixtureDir: string, prefix: string) {
  const root = await build(fixtureDir, prefix);
  return { root, result: await runPrerender({ root }) };
}

describe("static export: Route Handlers", () => {
  let root = "";
  let result: PrerenderResult | null = null;

  beforeAll(async () => {
    ({ root, result } = await buildAndPrerender(
      FIXTURE_DIR,
      "vinext-static-export-route-handlers-",
    ));
  }, 240_000);

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  const read = (file: string) => fs.readFile(path.join(root, "dist/client", file), "utf8");

  it('writes a dynamic = "force-static" handler', async () => {
    expect(JSON.parse(await read("api/json"))).toEqual({ answer: 42 });
  });

  // The trailing-slash redirect sends `/api/data.json/` back to the
  // unslashed path, so the export must request the handler there.
  it("writes a handler at a file-looking path", async () => {
    expect(JSON.parse(await read("api/data.json"))).toEqual({ file: true });
  });

  it("writes a revalidate = false handler", async () => {
    expect(await read("api/txt")).toBe("this is plain text");
  });

  it("writes each generated param of a dynamic handler", async () => {
    expect(JSON.parse(await read("api/items/first"))).toEqual({ id: "first" });
    expect(JSON.parse(await read("api/items/second"))).toEqual({ id: "second" });
  });

  // Next.js names the file with the decoded param, keeping a `/` in the value
  // escaped, since a static host decodes the URL before it looks up the file.
  it("names a generated param's file with the decoded value", async () => {
    expect(JSON.parse(await read("api/items/with space"))).toEqual({ id: "with space" });
    expect(JSON.parse(await read("api/items/a%2Fb"))).toEqual({ id: "a/b" });
  });

  // Next.js's collectAppRouteSegments attaches no layouts to an App Route, so
  // a same-pattern layout's empty generateStaticParams doesn't apply.
  it("expands a handler's params from its own generateStaticParams only", async () => {
    expect(JSON.parse(await read("api/layout-params/own"))).toEqual({ id: "own" });
  });

  // `%2F` and `%252F` request different URLs but name the same file. Next.js
  // keys prerendered routes by that decoded pathname, keeping the last params.
  it("renders a handler file shared by two params once, with the last", async () => {
    expect(JSON.parse(await read("api/collapsed/%252F"))).toEqual({ id: "%252F" });
    expect(result?.routes.filter((entry) => entry.route === "/api/collapsed/:id")).toMatchObject([
      { status: "rendered", path: "/api/collapsed/%25252F" },
    ]);
  });

  // Next.js's export leaves out a public file at a handler's path.
  it("writes a handler's body over a public file at its path", async () => {
    await expect(read("api/public-collision")).resolves.toBe("handler body");
  });

  // Inside a cached function, revalidateTag() throws Next.js's cached-function
  // error instead of making the route dynamic.
  it("writes a handler that catches revalidateTag() from a cached function", async () => {
    await expect(read("api/cached-revalidate-tag")).resolves.toBe(
      "revalidated a tag in a cached function",
    );
  });

  it("writes the empty body of a handler that returns Response.error()", async () => {
    expect(await read("api/network-error")).toBe("");
  });

  // Next.js's markCurrentScopeAsDynamic() and connection() throw at the call
  // site under `dynamic = "error"`, so the handler catches it and is written.
  it("writes a handler that catches unstable_noStore(), a no-store fetch and connection()", async () => {
    const lines = (await read("api/caught-no-store")).split("\n");
    expect(lines).toHaveLength(6);
    expect(lines[0]).toContain(
      'Route /api/caught-no-store with `dynamic = "error"` couldn\'t be rendered statically because it used `unstable_noStore()`.',
    );
    expect(lines[1]).toContain(
      'Route /api/caught-no-store with `dynamic = "error"` couldn\'t be rendered statically because it used `revalidate: 0 fetch http://127.0.0.1:9/caught-no-store /api/caught-no-store`.',
    );
    expect(lines[2]).toContain(
      'Route /api/caught-no-store with `dynamic = "error"` couldn\'t be rendered statically because it used `connection()`.',
    );
    expect(lines[3]).toContain(
      'Route /api/caught-no-store with `dynamic = "error"` couldn\'t be rendered statically because it used `headers()`.',
    );
    expect(lines[4]).toContain(
      'Route /api/caught-no-store with `dynamic = "error"` couldn\'t be rendered statically because it used `cookies()`.',
    );
    expect(lines[5]).toContain(
      'Route /api/caught-no-store with `dynamic = "error"` couldn\'t be rendered statically because it used `draftMode().enable()`.',
    );
  });

  it("writes a handler that exports dynamicParams = false under an alias", async () => {
    expect(JSON.parse(await read("api/aliased/first"))).toEqual({ id: "first" });
  });

  it("leaves out an Edge runtime handler", async () => {
    await expect(fs.access(path.join(root, "dist/client/api/edge"))).rejects.toThrow();
    expect(result?.routes.find((entry) => entry.route === "/api/edge")).toMatchObject({
      status: "skipped",
      reason: "api",
    });
  });

  it.each([
    // `export { dynamicParams } from "./config"`
    "reexported",
    // `export const { dynamicParams } = { dynamicParams: true }`
    "destructured",
    // `export function dynamicParams() {}`
    "function-declared",
  ])("leaves out the %s handler, whose dynamicParams the build can't read", async (name) => {
    await expect(fs.access(path.join(root, `dist/client/api/${name}/first`))).rejects.toThrow();
    expect(result?.routes.find((entry) => entry.route === `/api/${name}/:id`)).toMatchObject({
      status: "skipped",
      reason: "api",
    });
  });

  // Next.js's hasNonStaticMethods() sees a POST exported by destructuring.
  it("leaves out a handler with a destructured POST", async () => {
    await expect(
      fs.access(path.join(root, "dist/client/api/destructured-methods")),
    ).rejects.toThrow();
    expect(
      result?.routes.find((entry) => entry.route === "/api/destructured-methods"),
    ).toMatchObject({ status: "skipped", reason: "api" });
  });

  // Next.js's hasNonStaticMethods() sees a POST exported as a class.
  it("leaves out a handler with a class POST", async () => {
    await expect(fs.access(path.join(root, "dist/client/api/class-post"))).rejects.toThrow();
    expect(result?.routes.find((entry) => entry.route === "/api/class-post")).toMatchObject({
      status: "skipped",
      reason: "api",
    });
  });

  // Next.js's `userland["GET"]` check sees no GET in `export const GET =
  // undefined`, `export let GET = undefined`, an alias of an undefined local,
  // `void 0`, an undefined destructured GET, or an ambient `declare` GET.
  it.each([
    "undefined-get",
    "let-undefined-get",
    "aliased-undefined-get",
    "void-get",
    "destructured-get",
    "declared-get",
  ])("leaves out a handler whose GET is undefined without failing the export: %s", async (name) => {
    await expect(fs.access(path.join(root, `dist/client/api/${name}`))).rejects.toThrow();
    expect(result?.routes.find((entry) => entry.route === `/api/${name}`)).toMatchObject({
      status: "skipped",
      reason: "api",
    });
  });

  // `export { mode as dynamic }` may be "force-static", so the export doesn't
  // fail for it as for a handler with no static config. It may also be
  // "force-dynamic", or an aliased `revalidate` 0, which Next.js checks before
  // any other static signal, so neither is written either.
  it.each(["aliased-config", "aliased-force-dynamic", "aliased-revalidate"])(
    "leaves out a handler whose segment config the build can't read: %s",
    async (name) => {
      await expect(fs.access(path.join(root, `dist/client/api/${name}`))).rejects.toThrow();
      expect(result?.routes.find((entry) => entry.route === `/api/${name}`)).toMatchObject({
        status: "skipped",
        reason: "api",
      });
    },
  );

  it("skips a handler's 500 without reading its body", async () => {
    await expect(fs.access(path.join(root, "dist/client/api/error-status"))).rejects.toThrow();
    expect(result?.routes.find((entry) => entry.route === "/api/error-status")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
  });

  it.each([
    // Calls redirect() only when its body stream is pulled.
    "/api/stream-redirect",
    // Uses a "use cache" function with cacheLife({ revalidate: 0 }).
    "/api/cache-life-zero",
    // force-static with a route-level revalidate = 0.
    "/api/force-static-revalidate-zero",
    // revalidateTag() and a caught revalidatePath(), which Next.js reports as
    // dynamic during the export.
    "/api/revalidate-tag",
    "/api/caught-revalidate-path",
    // A caught revalidatePath() before a redirect().
    "/api/caught-revalidate-redirect",
  ])("writes no file for %s, which is dynamic", async (route) => {
    await expect(fs.access(path.join(root, "dist/client", route))).rejects.toThrow();
    expect(result?.routes.find((entry) => entry.route === route)).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
  });

  it("writes no trailing-slash index file for a handler", async () => {
    await expect(fs.access(path.join(root, "dist/client/api/json/index.html"))).rejects.toThrow();
  });

  it("reports the handlers as rendered", () => {
    const rendered = result?.routes.filter(
      (route) => route.status === "rendered" && route.router === "route",
    );
    expect(rendered?.map((route) => ("path" in route && route.path) || route.route).sort()).toEqual(
      [
        "/api/aliased/first",
        "/api/cached-revalidate-tag",
        "/api/caught-no-store",
        "/api/collapsed/%25252F",
        "/api/data.json",
        "/api/items/a%2Fb",
        "/api/items/first",
        "/api/items/second",
        "/api/items/with%20space",
        "/api/json",
        "/api/layout-params/own",
        "/api/network-error",
        "/api/public-collision",
        "/api/txt",
      ],
    );
  });
});

describe("static export: a Route Handler that throws", () => {
  let root = "";

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it("fails the export", async () => {
    root = await build(ERROR_FIXTURE_DIR, "vinext-static-export-route-error-");
    const error = await runPrerender({ root }).then(
      () => null,
      (rejection: unknown) => rejection,
    );
    expect(error).toBeInstanceOf(Error);
    for (const route of [
      // A thrown error.
      "/api/throws",
      // A body the handler already read from, which `response.blob()` rejects.
      "/api/disturbed",
      // A module that throws while it loads.
      "/api/throws-at-load",
      // Request data, which `dynamic = "error"` rejects: read directly, read
      // before a redirect, read on a later pull of the body, and read by a
      // force-static handler.
      "/api/request-headers",
      "/api/redirect-after-headers",
      "/api/stream-headers",
      "/api/force-static-headers",
      // draftMode().enable() under force-static.
      "/api/draft-mode",
      // unstable_noStore(), which `dynamic = "error"` rejects too.
      "/api/no-store",
      // headers() and cookies() not awaited, and connection() with its
      // rejection dropped: Next.js throws at the call site.
      "/api/unawaited-headers",
      "/api/unawaited-cookies",
      "/api/connection-catch",
      // headers() not awaited inside unstable_cache, where Next.js throws its
      // cache-scope error at the call site.
      "/api/cached-headers",
    ]) {
      expect((error as Error).message).toContain(route);
      await expect(fs.access(path.join(root, "dist/client", route))).rejects.toThrow();
    }
  }, 240_000);
});

describe("static export: a Route Handler config Next.js rejects", () => {
  let root = "";

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  // Ported from Next.js: packages/next/src/server/route-modules/app-route/module.ts
  // and test/e2e/app-dir-export/test/dynamicapiroute{,-force}.test.ts
  it("fails the export", async () => {
    root = await build(CONFIG_ERROR_FIXTURE_DIR, "vinext-static-export-route-config-error-");
    const error = await runPrerender({ root }).then(
      () => null,
      (rejection: unknown) => rejection,
    );
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    // Even beside a static signal (revalidate = false).
    for (const route of ["/api/force-dynamic", "/api/force-dynamic-revalidate"]) {
      expect(message).toContain(
        `${route}: export const dynamic = "force-dynamic" on page "${route}" cannot be used with "output: export".`,
      );
    }
    // No static config, revalidate = 0 or undefined, which aren't one, and a
    // generateStaticParams that isn't a function (undefined, an object).
    for (const route of [
      "/api/unconfigured",
      "/api/revalidate-zero",
      "/api/undefined-revalidate",
      "/api/undefined-static-params",
      "/api/object-static-params",
    ]) {
      expect(message).toContain(
        `${route}: export const dynamic = "force-static"/export const revalidate not configured on route "${route}" with "output: export".`,
      );
    }
  }, 240_000);
});

describe("static export: a dynamic Route Handler with dynamicParams = true", () => {
  let root = "";

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  // Ported from Next.js: packages/next/src/build/static-paths/app.ts (buildAppStaticPaths)
  it("fails the export", async () => {
    root = await build(DYNAMIC_PARAMS_FIXTURE_DIR, "vinext-static-export-route-dynamic-params-");
    const error = await runPrerender({ root }).then(
      () => null,
      (rejection: unknown) => rejection,
    );
    expect(error).toBeInstanceOf(Error);
    // Inline, and through `export { dynamicParams }`.
    for (const route of ["/api/items/:id", "/api/named/:id"]) {
      expect((error as Error).message).toContain(
        `${route}: "dynamicParams: true" cannot be used with "output: export"`,
      );
    }
    await expect(fs.access(path.join(root, "dist/client/api/items/first"))).rejects.toThrow();
  }, 240_000);
});

describe("static export: root Route Handler under basePath", () => {
  let root = "";
  let result: PrerenderResult | null = null;

  beforeAll(async () => {
    ({ root, result } = await buildAndPrerender(
      BASE_PATH_FIXTURE_DIR,
      "vinext-static-export-route-base-path-",
    ));
  }, 240_000);

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  // Without trailingSlash, the basePath root is requested as `/docs`, as a
  // page is, so the handler runs instead of the trailing-slash redirect.
  it("writes the handler's body, not a redirect", async () => {
    expect(await fs.readFile(path.join(root, "dist/client/docs/index"), "utf8")).toBe(
      "root route handler",
    );
    expect(result?.routes.find((route) => route.route === "/")).toMatchObject({
      status: "rendered",
      router: "route",
    });
  });

  // The render goes through the router, so a next.config redirect or rewrite
  // answers instead of the handler. Its answer isn't written under the
  // handler's filename; the handler is left out of the export.
  it.each([
    "/api/redirected",
    "/api/rewritten",
    // Rewritten to another handler, which throws: not this handler's error.
    "/api/rewritten-to-throws",
  ])("writes no other route's answer for %s", async (route) => {
    await expect(fs.access(path.join(root, "dist/client/docs", route))).rejects.toThrow();
    expect(result?.routes.find((entry) => entry.route === route)).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
  });
});

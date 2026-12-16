// With next-intl's `localePrefix: "never"`, middleware redirects every
// prefixed URL (`/en/about` -> `/about`). Next.js's build renders the
// getStaticPaths paths directly, without running middleware
// (packages/next/src/export/worker.ts -> export/routes/pages.ts), so `/en`,
// `/nl`, `/en/about` and `/nl/about` are all prerendered. At runtime
// middleware still runs before the stored page is served.
//
// The Node build runs first: loading a Worker bundle replaces this process's
// `process` global with a polyfill.
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder, type Plugin } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import {
  VINEXT_CACHEABILITY_PROBE_HEADER,
  VINEXT_PRERENDER_SECRET_HEADER,
} from "../packages/vinext/src/server/headers.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-prerender-middleware-redirect",
);
const LOCALE_PATHS = ["/en", "/en/about", "/nl", "/nl/about"];

/** Builds a copy of the fixture and prerenders it, as `vinext build` does. */
async function buildAndPrerender(
  root: string,
  plugins: Plugin[],
): Promise<{ routes: PrerenderRouteResult[]; prerenderDir: string; ssrOutDir: string }> {
  const builder = await createBuilder({
    root,
    configFile: false,
    plugins: [vinext({ appDir: root }), ...plugins],
    logLevel: "silent",
  });
  await builder.buildApp();
  const ssrOutDir = path.resolve(
    root,
    builder.environments.ssr?.config.build.outDir ?? path.join("dist", "server"),
  );
  const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
  const result = await runPrerender({
    root,
    routeRootConfig: {
      ssrOutDir,
      clientOutDir: builder.environments.client?.config.build.outDir,
    },
  });
  return {
    routes: result?.routes ?? [],
    prerenderDir: path.join(root, "dist", "server", "prerendered-routes"),
    ssrOutDir,
  };
}

function expectEveryLocalePathRendered(routes: PrerenderRouteResult[], prerenderDir: string) {
  const localeRoutes = routes.filter((route) => route.route.startsWith("/:locale"));
  expect(
    localeRoutes.filter((route) => route.status !== "rendered"),
    "no [locale] path should be skipped or fail",
  ).toEqual([]);
  const rendered = localeRoutes
    .map((route) => ("path" in route && route.path) || route.route)
    .sort();
  expect(rendered).toEqual(LOCALE_PATHS);
  expect(fs.readFileSync(path.join(prerenderDir, "nl/about.html"), "utf8")).toContain(
    "about: <!-- -->nl",
  );
}

describe("prerenderPages with middleware that redirects the concrete paths (Node)", () => {
  let root: string;
  let routes: PrerenderRouteResult[];
  let prerenderDir: string;
  let server: Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    // Without wrangler.jsonc, vinext builds the fixture for Node.
    root = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-pages-prerender-mw-",
      (src) => path.basename(src) !== "wrangler.jsonc",
    );
    ({ routes, prerenderDir } = await buildAndPrerender(root, []));

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.join(root, "dist"),
      noCompression: true,
      silent: true,
    }));
    const address = server.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("production server did not expose a TCP port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 180_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("prerenders every getStaticPaths path without running middleware", () => {
    expectEveryLocalePathRendered(routes, prerenderDir);
  });

  it("still runs middleware before serving the prerendered pages", async () => {
    const redirected = await fetch(`${baseUrl}/nl/about`, { redirect: "manual" });
    expect(redirected.status).toBe(307);
    expect(new URL(redirected.headers.get("location") ?? "", baseUrl).pathname).toBe("/about");
    await redirected.body?.cancel();

    // Middleware rewrites the unprefixed path to the default locale.
    const rewritten = await fetch(`${baseUrl}/about`);
    expect(rewritten.status).toBe(200);
    expect(await rewritten.text()).toContain("about: <!-- -->en");
  });
});

describe("prerenderPages with middleware that redirects the concrete paths (Cloudflare Workers)", () => {
  let root: string;
  let routes: PrerenderRouteResult[];
  let prerenderDir: string;
  let ssrOutDir: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-cf-pages-prerender-mw-",
      undefined,
      path.resolve(import.meta.dirname, "./fixtures/cf-app-basic/node_modules"),
    );
    const { cloudflare } = (await import(
      pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
    )) as {
      cloudflare: (options?: {
        inspectorPort?: false;
        viteEnvironment?: { name: string };
      }) => Plugin;
    };
    ({ routes, prerenderDir, ssrOutDir } = await buildAndPrerender(root, [
      cloudflare({ inspectorPort: false, viteEnvironment: { name: "ssr" } }),
    ]));
  }, 180_000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("prerenders every getStaticPaths path without running middleware", () => {
    expectEveryLocalePathRendered(routes, prerenderDir);
  });

  it("runs middleware for a request without the build's prerender secret", async () => {
    // VINEXT_PRERENDER isn't authorization on its own: a next.config `env`
    // entry or a Worker var can set it in a deployed Worker. Only the build's
    // own renders, which carry its prerender secret, skip middleware.
    const previousFlag = process.env.VINEXT_PRERENDER;
    process.env.VINEXT_PRERENDER = "1";
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { resolveBuiltPagesEntryPath } =
      await import("../packages/vinext/src/build/server-entry.js");
    // The Worker as the build's prerender server runs it.
    const serverEntryPath = resolveBuiltPagesEntryPath(ssrOutDir);
    const { server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.dirname(ssrOutDir),
      serverDir: ssrOutDir,
      serverEntryPath,
      noCompression: true,
      purpose: "prerender",
      silent: true,
    });
    try {
      const address = server.address();
      if (typeof address !== "object" || address === null) {
        throw new Error("production server did not expose a TCP port");
      }
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const redirected = await fetch(`${baseUrl}/nl/about`, { redirect: "manual" });
      expect(redirected.status).toBe(307);
      expect(new URL(redirected.headers.get("location") ?? "", baseUrl).pathname).toBe("/about");
      await redirected.body?.cancel();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (previousFlag === undefined) delete process.env.VINEXT_PRERENDER;
      else process.env.VINEXT_PRERENDER = previousFlag;
    }
  });

  it("runs middleware for a cacheability probe that carries the build's secret", async () => {
    // The single-entry Worker turns an authenticated probe's header into
    // context state before the request stage sees the request, which still
    // carries the build's secret. A probe classifies the route as requests see
    // it, so middleware must run even under VINEXT_PRERENDER=1.
    const previousFlag = process.env.VINEXT_PRERENDER;
    process.env.VINEXT_PRERENDER = "1";
    try {
      const { readPrerenderSecret } = await import("../packages/vinext/src/build/prerender.js");
      const { resolveBuiltPagesEntryPath } =
        await import("../packages/vinext/src/build/server-entry.js");
      const secret = readPrerenderSecret(ssrOutDir);
      expect(secret).toBeTruthy();
      const worker = (await import(pathToFileURL(resolveBuiltPagesEntryPath(ssrOutDir)).href)) as {
        default: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
      };
      const response = await worker.default.fetch(
        new Request("http://localhost/nl/about", {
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

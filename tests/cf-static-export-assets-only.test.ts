/**
 * A static export (`output: "export"`) on Workers is static assets only, as a
 * Next.js export has no server. It builds with the vinext plugin alone, emits
 * no Worker, and its Wrangler config has an `assets` block and no `main`.
 * Static Assets serves every exported file, and a URL with no file gets the
 * exported 404 page (`not_found_handling: "404-page"`). Next.js exports only
 * the params `generateStaticParams` lists, so every other URL is a 404 there.
 * Runs the exported assets in workerd (wrangler's unstable_DevEnv).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createBuilder, resolveConfig } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { runPrerender } from "../packages/vinext/src/build/run-prerender.js";
import vinext from "../packages/vinext/src/index.js";
import {
  createIsolatedFixture,
  removeIsolatedFixture,
  startWorkerdWorker,
  type WorkerdWorker,
} from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/cf-static-export");
const TRAILING_SLASH_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/cf-static-export-trailing-slash",
);
const MIDDLEWARE_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/static-export-middleware",
);
const PAGES_API_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/static-export-pages-api",
);
// Provides wrangler, which runs the assets in workerd.
const CLOUDFLARE_NODE_MODULES = path.resolve(
  import.meta.dirname,
  "./fixtures/cf-app-basic/node_modules",
);

type ExportAssets = { root: string; worker: WorkerdWorker; baseUrl: string };

async function pathExists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}

/** Builds and exports a fixture with vinext alone, then serves its assets in workerd. */
async function startExportAssets(fixtureDir: string, prefix: string): Promise<ExportAssets> {
  const root = await createIsolatedFixture(fixtureDir, prefix, undefined, CLOUDFLARE_NODE_MODULES);
  const builder = await createBuilder({
    root,
    configFile: false,
    plugins: [vinext({ appDir: root })],
    logLevel: "silent",
  });
  await builder.buildApp();
  await runPrerender({ root });

  const worker = await startWorkerdWorker(root, path.join(root, "wrangler.jsonc"));
  return { root, worker, baseUrl: worker.baseUrl };
}

describe("static export on Workers: assets only", () => {
  let root = "";
  let worker: WorkerdWorker | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    ({ root, worker, baseUrl } = await startExportAssets(FIXTURE_DIR, "vinext-cf-static-export-"));
  }, 240_000);

  afterAll(async () => {
    await worker?.teardown();
    if (root) await removeIsolatedFixture(root);
  });

  it("builds without the Cloudflare plugin and emits no Worker", async () => {
    expect(await pathExists(path.join(root, "dist/client/en/about.html"))).toBe(true);
    expect(await pathExists(path.join(root, "dist/client/404.html"))).toBe(true);
    // The Cloudflare plugin writes these for a Worker build.
    expect(await pathExists(path.join(root, "dist/server/wrangler.json"))).toBe(false);
    expect(await pathExists(path.join(root, ".wrangler/deploy/config.json"))).toBe(false);
  });

  it("serves the exported pages", async () => {
    const res = await fetch(`${baseUrl}/en/about`);
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/Page (<!-- -->)?about/);
  });

  it("serves the exported paths of a changed generator and an optional catch-all", async () => {
    for (const [pathname, text] of [
      ["/en/feed/old", /Feed (<!-- -->)?old/],
      ["/en/docs/known", /Docs (<!-- -->)?known/],
    ] as const) {
      const res = await fetch(`${baseUrl}${pathname}`);
      expect(res.status, pathname).toBe(200);
      expect(await res.text(), pathname).toMatch(text);
    }
  });

  it("serves the exported route handler", async () => {
    const res = await fetch(`${baseUrl}/data/known`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "known" });
  });

  for (const pathname of [
    "/data/unknown",
    "/nope",
    "/a/b",
    "/a/b/c",
    "/en/x",
    "/sr/x",
    "/wp-admin/install.php?step=1",
    // Listed by the generator after the build, so never exported.
    "/en/feed/new",
    // An optional catch-all with no segments that the export doesn't list.
    "/en/docs",
  ]) {
    it(`answers 404 for ${pathname}`, async () => {
      const res = await fetch(`${baseUrl}${pathname}`, { redirect: "manual" });
      await res.body?.cancel();
      expect(res.status, pathname).toBe(404);
    });
  }

  it("answers an unmatched URL with the exported 404 page", async () => {
    const res = await fetch(`${baseUrl}/nope`, { redirect: "manual" });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(
      await fs.readFile(path.join(root, "dist/client/404.html"), "utf8"),
    );
  });
});

// With trailingSlash the export writes `about/index.html`, which the default
// html_handling serves at `/about/`.
describe("static export on Workers: trailingSlash", () => {
  let root = "";
  let worker: WorkerdWorker | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    ({ root, worker, baseUrl } = await startExportAssets(
      TRAILING_SLASH_FIXTURE_DIR,
      "vinext-cf-static-export-trailing-slash-",
    ));
  }, 240_000);

  afterAll(async () => {
    await worker?.teardown();
    if (root) await removeIsolatedFixture(root);
  });

  it("serves an exported dynamic page at its trailing-slash URL", async () => {
    const res = await fetch(`${baseUrl}/about/`, { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/Page (<!-- -->)?about/);
  });

  it("answers 404 for an unlisted param", async () => {
    const res = await fetch(`${baseUrl}/nope/`, { redirect: "manual" });
    await res.body?.cancel();
    expect(res.status).toBe(404);
  });
});

// Next.js builds an export with middleware but warns that the export doesn't
// run it (test/e2e/middleware-src: exit code 0 and the warning). An
// assets-only deploy has no Worker to run it either.
describe("static export with middleware", () => {
  it.each(["middleware.ts", "proxy.ts"])(
    "builds and warns that %s does not run",
    async (fileName) => {
      const root = await createIsolatedFixture(
        MIDDLEWARE_FIXTURE_DIR,
        "vinext-static-export-middleware-",
        undefined,
        CLOUDFLARE_NODE_MODULES,
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        if (fileName !== "middleware.ts") {
          await fs.rename(path.join(root, "middleware.ts"), path.join(root, fileName));
        }
        const builder = await createBuilder({
          root,
          configFile: false,
          plugins: [vinext({ appDir: root })],
          logLevel: "silent",
        });
        await builder.buildApp();
        await runPrerender({ root });

        expect(await pathExists(path.join(root, "dist/client/index.html"))).toBe(true);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `A static export (output: "export") disables API routes and middleware: ${fileName} does not run.`,
          ),
        );
      } finally {
        warn.mockRestore();
        await removeIsolatedFixture(root);
      }
    },
    240_000,
  );
});

// Next.js warns when its pages manifest has an API route (export/index.ts
// `hasApiRoutes`), so only a discovered Pages API route counts, not the
// `pages/api` directory itself. `isAPIRoute` counts `/api` as well as
// `/api/*` (lib/is-api-route.ts), so `pages/api.ts` is one too.
describe("static export with Pages API routes", () => {
  const apiRouteWarning = 'A static export (output: "export") disables API routes and middleware.';

  it.each([
    ["an API route in pages/api", [], false, true],
    ["only a file outside pageExtensions in pages/api", ["hello.ts"], false, false],
    ["nothing in pages/api", ["hello.ts", "notes.md"], false, false],
    ["the root API route pages/api.ts", ["notes.md"], true, true],
  ] as const)(
    "with %s, builds and warns only for an API route",
    async (_, removed, movesToRootApiRoute, warns) => {
      const root = await createIsolatedFixture(
        PAGES_API_FIXTURE_DIR,
        "vinext-static-export-pages-api-",
        undefined,
        CLOUDFLARE_NODE_MODULES,
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        if (movesToRootApiRoute) {
          await fs.rename(path.join(root, "pages/api/hello.ts"), path.join(root, "pages/api.ts"));
        }
        for (const file of removed) await fs.rm(path.join(root, "pages/api", file));
        const builder = await createBuilder({
          root,
          configFile: false,
          plugins: [vinext({ appDir: root })],
          logLevel: "silent",
        });
        await builder.buildApp();
        // The build warns. The export itself renders `pages/api.ts` as a
        // page, a separate bug, so this case stops at the build.
        if (!movesToRootApiRoute) {
          await runPrerender({ root });
          expect(await pathExists(path.join(root, "dist/client/index.html"))).toBe(true);
        }
        // The top-level build warns once.
        const warnings = warn.mock.calls.filter(
          ([message]) => typeof message === "string" && message.includes(apiRouteWarning),
        );
        expect(warnings).toHaveLength(warns ? 1 : 0);
      } finally {
        warn.mockRestore();
        await removeIsolatedFixture(root);
      }
    },
    240_000,
  );

  // A hybrid build (app/ and pages/) runs a nested Pages-only vinext instance
  // under vinext's build lifecycle, which finds the same API routes. Only the
  // top-level build warns.
  it("doesn't warn again from a hybrid build's nested Pages-only instance", async () => {
    const root = await createIsolatedFixture(
      PAGES_API_FIXTURE_DIR,
      "vinext-static-export-pages-api-nested-",
      undefined,
      CLOUDFLARE_NODE_MODULES,
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await resolveConfig(
        {
          root,
          configFile: false,
          logLevel: "silent",
          plugins: [
            vinext({
              appDir: root,
              disableAppRouter: true,
              __skipBuildLifecycle: true,
            } as Parameters<typeof vinext>[0]),
          ],
        },
        "build",
      );
      expect(
        warn.mock.calls.some(
          ([message]) => typeof message === "string" && message.includes(apiRouteWarning),
        ),
      ).toBe(false);
    } finally {
      warn.mockRestore();
      await removeIsolatedFixture(root);
    }
  }, 240_000);
});

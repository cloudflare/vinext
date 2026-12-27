import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { createBuilder, preview, type Plugin, type PreviewServer } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  resolveNextConfig,
  resolveNextConfigInput,
  type NextConfigInput,
} from "../packages/vinext/src/config/next-config.js";
import { PHASE_PRODUCTION_BUILD } from "../packages/vinext/src/shims/constants.js";
import type {
  CacheHandler,
  CacheHandlerValue,
  IncrementalCacheValue,
} from "../packages/vinext/src/shims/cache-handler.js";
import { readPrerenderSecret } from "../packages/vinext/src/build/server-manifest.js";
import { VINEXT_PRERENDER_SECRET_HEADER } from "../packages/vinext/src/server/headers.js";
import { buildPagesFixture, createIsolatedFixture, removeIsolatedFixture } from "./helpers.js";

const MARKER = "<!--VINEXT_PRERENDER_MARKER-->";
const FR_DOMAIN = "fr.example.test";
// Set only while the build and the prerender run.
const BUILD_ONLY_ENV = "VINEXT_TEST_PRERENDER_I18N_DOMAINS";

// A data cache handler other than the built-in memory one.
class MapCacheHandler implements CacheHandler {
  private readonly store = new Map<string, CacheHandlerValue>();
  async get(key: string): Promise<CacheHandlerValue | null> {
    return this.store.get(key) ?? null;
  }
  async set(key: string, value: IncrementalCacheValue | null): Promise<void> {
    this.store.set(key, { lastModified: Date.now(), value });
  }
  async revalidateTag(): Promise<void> {}
}

type Setup = {
  name: string;
  fixture: string;
  hybrid: boolean;
  nextConfig?: NextConfigInput;
  viaPreview?: boolean;
  rscOutDir?: string;
  ssrOutDir?: string;
  /** The Host the requests are sent to. */
  domain?: string;
  /** The locale directory of the prerendered pages under test. */
  localePrefix?: string;
  customCacheHandler?: boolean;
};

// `next start` serves prerendered Pages output from `.next/server/pages/<route>.html`
// from the first request, and dates it with the file's mtime, so `revalidate`
// counts from the build (server/lib/incremental-cache/file-system-cache.ts).
describe.each<Setup>([
  { name: "Pages Router", fixture: "pages-prerender-node-serve", hybrid: false },
  {
    name: "hybrid App and Pages Router",
    fixture: "pages-prerender-node-serve-hybrid",
    hybrid: true,
  },
  // Too small to keep any page: each is served from its file on every request,
  // as Next.js's FileSystemCache returns what it read.
  {
    name: "Pages Router with a 1-byte cacheMaxMemorySize",
    fixture: "pages-prerender-node-serve",
    hybrid: false,
    nextConfig: { cacheMaxMemorySize: 1 },
  },
  {
    name: "Pages Router under vite preview",
    fixture: "pages-prerender-node-serve",
    hybrid: false,
    viaPreview: true,
  },
  {
    name: "hybrid App and Pages Router under vite preview",
    fixture: "pages-prerender-node-serve-hybrid",
    hybrid: true,
    viaPreview: true,
  },
  // A following plugin moves the plain Pages SSR output; the prerender still
  // writes its manifest and pages to dist/server.
  {
    name: "Pages Router with a custom SSR outDir under vite preview",
    fixture: "pages-prerender-node-serve",
    hybrid: false,
    viaPreview: true,
    ssrOutDir: "dist/ssr",
  },
  // The prerender still writes its manifest and pages to dist/server.
  {
    name: "hybrid App and Pages Router with a custom rscOutDir under vite preview",
    fixture: "pages-prerender-node-serve-hybrid",
    hybrid: true,
    viaPreview: true,
    rscOutDir: "dist/rsc",
  },
  // `next start` reads `<locale>/<path>.html` whatever the domain
  // (server/lib/incremental-cache/file-system-cache.ts).
  ...[false, true].map((hybrid) => ({
    name: `${hybrid ? "hybrid App and Pages Router" : "Pages Router"} on an i18n.domains host`,
    fixture: hybrid ? "pages-prerender-node-serve-hybrid" : "pages-prerender-node-serve",
    hybrid,
    nextConfig: {
      i18n: {
        locales: ["en", "fr"],
        defaultLocale: "en",
        domains: [{ domain: FR_DOMAIN, defaultLocale: "fr" }],
      },
    },
    domain: FR_DOMAIN,
    localePrefix: "/fr",
  })),
  // `vite preview` resolves the plugin's config again, for the development
  // phase and with the environment it runs in; the server entry keys requests
  // with what the build resolved.
  {
    name: "hybrid App and Pages Router on an i18n.domains host only the build config sets, under vite preview",
    fixture: "pages-prerender-node-serve-hybrid",
    hybrid: true,
    viaPreview: true,
    nextConfig: (phase: string) => ({
      i18n: {
        locales: ["en", "fr"],
        defaultLocale: "en",
        ...(phase === PHASE_PRODUCTION_BUILD && process.env[BUILD_ONLY_ENV] === "1"
          ? { domains: [{ domain: FR_DOMAIN, defaultLocale: "fr" }] }
          : {}),
      },
    }),
    domain: FR_DOMAIN,
    localePrefix: "/fr",
  },
  // A custom handler replaces the FileSystemCache that reads getStaticProps
  // output (server/lib/incremental-cache/index.ts), but `next start` still
  // serves an automatically static page's `.html` (server/require.ts
  // `requirePage`, server/base-server.ts `typeof components.Component === "string"`).
  {
    name: "Pages Router with a custom data cache handler",
    fixture: "pages-prerender-node-serve",
    hybrid: false,
    customCacheHandler: true,
  },
])(
  "$name: prerendered Pages routes on the Node production server",
  ({
    fixture,
    hybrid,
    nextConfig,
    viaPreview,
    rscOutDir,
    ssrOutDir,
    domain,
    localePrefix = "",
    customCacheHandler,
  }) => {
    const ssrOutDirPlugin: Plugin = {
      name: "test:ssr-out-dir",
      configEnvironment(name) {
        return ssrOutDir && name === "ssr" ? { build: { outDir: ssrOutDir } } : null;
      },
    };
    let root: string;
    let server: http.Server | undefined;
    let previewServer: PreviewServer | undefined;
    let baseUrl: string;

    /** A GET request, on the setup's domain when it has one (fetch can't set Host). */
    function get(
      pathname: string,
      host: string | null = domain ?? null,
    ): Promise<{ status: number; cache: string | null; html: string }> {
      return new Promise((resolve, reject) => {
        const request = http.get(
          `${baseUrl}${pathname}`,
          host ? { headers: { host } } : {},
          (response) => {
            let html = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => (html += chunk));
            response.on("end", () =>
              resolve({
                status: response.statusCode ?? 0,
                cache: (response.headers["x-vinext-cache"] as string | undefined) ?? null,
                html,
              }),
            );
            response.on("error", reject);
          },
        );
        request.on("error", reject);
      });
    }

    beforeAll(async () => {
      root = await createIsolatedFixture(
        path.resolve(import.meta.dirname, "fixtures", fixture),
        "vinext-pages-prerender-node-",
      );
      process.env[BUILD_ONLY_ENV] = "1";
      const builder = await createBuilder({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [
          vinext({
            ...(hybrid ? { appDir: root } : { disableAppRouter: true }),
            nextConfig,
            rscOutDir,
          }),
          ssrOutDirPlugin,
        ],
      });
      await builder.buildApp();
      const buildConfig = nextConfig
        ? await resolveNextConfigInput(nextConfig, PHASE_PRODUCTION_BUILD)
        : undefined;
      // The prerender step `vite build` runs for `vinext({ prerender: true })`.
      const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
      await runPrerender({
        root,
        ...(hybrid
          ? {}
          : { pagesBundlePath: path.join(root, ssrOutDir ?? "dist/server", "entry.js") }),
        ...(rscOutDir ? { routeRootConfig: { rscOutDir } } : {}),
        // The inline config, which the prerender would otherwise load from next.config.
        ...(buildConfig ? { nextConfig: await resolveNextConfig(buildConfig, root) } : {}),
        concurrency: 1,
      });
      delete process.env[BUILD_ONLY_ENV];

      const serverDir = path.join(root, "dist", "server");
      const manifest = JSON.parse(
        await fs.readFile(path.join(serverDir, "vinext-prerender.json"), "utf-8"),
      ) as {
        i18nDomains?: string[];
        routes: Array<{ route: string; status: string; router?: string }>;
      };
      // The hosts the build's config listed, which the reader keys pages by.
      expect(manifest.i18nDomains).toEqual(domain ? [domain] : undefined);
      for (const route of ["/static", "/isr", "/stale"]) {
        expect(manifest.routes).toContainEqual(
          expect.objectContaining({ route, status: "rendered", router: "pages" }),
        );
        const file = path.join(serverDir, "prerendered-routes", `${localePrefix}${route}.html`);
        const html = await fs.readFile(file, "utf-8");
        await fs.writeFile(file, html.replace("</body>", `${MARKER}</body>`));
      }
      // Built half an hour ago: past `/stale`'s 60 s revalidate, within `/isr`'s hour.
      const builtAt = new Date(Date.now() - 30 * 60 * 1000);
      for (const route of ["/isr", "/stale"]) {
        const file = path.join(serverDir, "prerendered-routes", `${localePrefix}${route}.html`);
        await fs.utimes(file, builtAt, builtAt);
      }

      // The prerender ran in this process and left its own memory cache
      // installed. A `vinext start` process has the one its server entry
      // configures from next.config.
      const { configureMemoryCacheHandler, setDataCacheHandler } =
        await import("../packages/vinext/src/shims/cache-handler.js");
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("vinext.cacheHandler")];
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("vinext.explicitCacheHandler")];
      if (customCacheHandler) setDataCacheHandler(new MapCacheHandler());
      else configureMemoryCacheHandler({ cacheMaxMemorySize: buildConfig?.cacheMaxMemorySize });

      let address: ReturnType<http.Server["address"]>;
      if (viaPreview) {
        previewServer = await preview({
          root,
          configFile: false,
          logLevel: "silent",
          plugins: [
            vinext({
              ...(hybrid ? { appDir: root } : { disableAppRouter: true }),
              nextConfig,
              rscOutDir,
            }),
            ssrOutDirPlugin,
          ],
          preview: { host: "127.0.0.1", port: 0, allowedHosts: true },
        });
        address = previewServer.httpServer.address();
      } else {
        const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
        const started = await startProdServer({
          host: "127.0.0.1",
          port: 0,
          outDir: path.join(root, "dist"),
          noCompression: true,
        });
        server = started.server;
        address = server.address();
      }
      if (!address || typeof address === "string")
        throw new Error("Production server did not bind");
      baseUrl = `http://127.0.0.1:${address.port}`;
    }, 120_000);

    afterAll(async () => {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      await previewServer?.close();
      if (root) await removeIsolatedFixture(root);
      delete process.env[BUILD_ONLY_ENV];
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("vinext.cacheHandler")];
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("vinext.explicitCacheHandler")];
    });

    it("serves an automatically static page from its prerendered HTML", async () => {
      const response = await get("/static");
      expect(response.status).toBe(200);
      expect(response.html).toContain(MARKER);
    });

    // With a custom handler, getStaticProps pages render on their first request.
    const firstRequest = customCacheHandler ? { cache: "MISS", hasMarker: false } : undefined;

    it("serves a getStaticProps page from its prerendered HTML on the first request", async () => {
      const response = await get("/isr");
      expect(response.status).toBe(200);
      expect({ cache: response.cache, hasMarker: response.html.includes(MARKER) }).toEqual(
        firstRequest ?? { cache: "HIT", hasMarker: true },
      );
    });

    it("counts revalidate from the prerendered file's mtime", async () => {
      const response = await get("/stale");
      expect(response.status).toBe(200);
      expect({ cache: response.cache, hasMarker: response.html.includes(MARKER) }).toEqual(
        firstRequest ?? { cache: "STALE", hasMarker: true },
      );
    });

    // Regeneration replaces the stale build artifact; it is never served again,
    // even when memory is too small to keep the regenerated page.
    it("serves the regenerated page once a stale artifact has regenerated", async () => {
      await expect
        .poll(async () => (await get("/stale")).html.includes(MARKER), {
          timeout: 10_000,
          interval: 100,
        })
        .toBe(false);
      const response = await get("/stale");
      expect({
        stale: response.cache === "STALE",
        hasMarker: response.html.includes(MARKER),
      }).toEqual({ stale: false, hasMarker: false });
      if (domain) {
        // Next.js rewrites the one page file every host reads: the build
        // artifact is not served under the locale's own key either.
        const prefixed = await get(`${localePrefix}/stale`, null);
        expect(prefixed.html).not.toContain(MARKER);
      }
    });
  },
);

// A Pages-only build's Node server answers the prerender's getStaticPaths
// requests with the handler App, hybrid and Workers builds use
// (app-prerender-endpoints.ts), so the build reads one set of answers.
describe("Pages-only Node prerender server: getStaticPaths endpoint", () => {
  let server: http.Server | undefined;
  let restorePrerenderPhase: (() => void) | undefined;
  let baseUrl: string;
  let secret: string;

  beforeAll(async () => {
    const pagesBundlePath = await buildPagesFixture(
      path.resolve(import.meta.dirname, "fixtures", "pages-prerender-error-output"),
    );
    const serverDir = path.dirname(pagesBundlePath);
    secret = readPrerenderSecret(serverDir) ?? "";
    expect(secret).not.toBe("");
    const { enterPrerenderPhase } = await import("../packages/vinext/src/build/prerender-phase.js");
    restorePrerenderPhase = enterPrerenderPhase();
    // The server the build's prerender starts when it renders without a pool.
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const started = await startProdServer({
      host: "127.0.0.1",
      port: 0,
      outDir: path.dirname(serverDir),
      serverDir,
      serverEntryPath: pagesBundlePath,
      noCompression: true,
      purpose: "prerender",
    });
    server = started.server;
    baseUrl = `http://127.0.0.1:${started.port}`;
  }, 120_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    restorePrerenderPhase?.();
  });

  function staticPaths(query: string, headers = { [VINEXT_PRERENDER_SECRET_HEADER]: secret }) {
    return fetch(`${baseUrl}/__vinext/prerender/pages-static-paths${query}`, { headers });
  }

  it("refuses a request without the build's secret", async () => {
    const response = await staticPaths("?pattern=%2Fpaths%2F%3Aslug", {
      [VINEXT_PRERENDER_SECRET_HEADER]: "wrong",
    });
    expect(response.status).toBe(403);
  });

  it("sends a throwing getStaticPaths as the JSON error with its stack", async () => {
    const response = await staticPaths("?pattern=%2Fpaths%2F%3Aslug&locales=%5B%5D");
    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "Error: boom from getStaticPaths",
      stack: expect.stringMatching(/^Error: boom from getStaticPaths\n\s+at /),
    });
  });

  it("answers no content for a page without getStaticPaths", async () => {
    const response = await staticPaths("?pattern=%2F");
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.text()).resolves.toBe("");
  });

  it("rejects a request without a pattern", async () => {
    const response = await staticPaths("");
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.text()).resolves.toBe("missing pattern");
  });
});

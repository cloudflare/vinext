/**
 * Ported from the dev variants ("should show a build error") of Next.js:
 * - test/e2e/app-dir/scss/invalid-global/invalid-global.test.ts
 *   https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/invalid-global/invalid-global.test.ts
 * - test/e2e/app-dir/scss/invalid-global-with-app/invalid-global-with-app.test.ts
 *   https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/invalid-global-with-app/invalid-global-with-app.test.ts
 * - test/e2e/app-dir/scss/valid-and-invalid-global/valid-and-invalid-global.test.ts
 *   https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/valid-and-invalid-global/valid-and-invalid-global.test.ts
 *
 * In a Pages Router project with no app/ directory, `next dev` reports the
 * css-global error for a page whose client graph imports first-party global
 * CSS from a module other than pages/_app (Turbopack:
 * validate_pages_css_imports_individual in crates/next-api/src/module_graph.rs,
 * over the page's chunk group). Upstream asserts the redbox; vinext dev fails
 * the page's render with the same error, which its error overlay shows.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createServer, type Plugin, type ViteDevServer } from "vite";
import type { NextConfigInput } from "../packages/vinext/src/config/next-config.js";
import { describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  createIsolatedFixture,
  removeIsolatedFixture,
  sourceVinextWorkerDeps,
  startFixtureServer,
} from "./helpers.js";

const CSS_GLOBAL_TEXT = "Global CSS cannot be imported from files other than your Custom <App>.";

function fixturePath(fixtureName: string): string {
  return path.resolve(import.meta.dirname, "fixtures", fixtureName);
}

/**
 * The error the dev server serialized into the page's `__NEXT_DATA__`, or
 * the plain-text 500 it sends when the error page fails too.
 */
function reportedError(html: string): string {
  return renderedErrorMessage(html) || html;
}

/** The error the dev server serialized into the page's `__NEXT_DATA__`. */
function renderedErrorMessage(html: string): string {
  const match = /<script id="__NEXT_DATA__" type="application\/json"[^>]*>([^<]*)<\/script>/.exec(
    html,
  );
  if (!match) return "";
  const nextData = JSON.parse(match[1]) as { err?: { message?: string } };
  return nextData.err?.message ?? "";
}

/** The page whose `__NEXT_DATA__` the dev server rendered. */
function renderedPage(html: string): string | undefined {
  const match = /<script id="__NEXT_DATA__" type="application\/json"[^>]*>([^<]*)<\/script>/.exec(
    html,
  );
  return match ? (JSON.parse(match[1]) as { page?: string }).page : undefined;
}

// A fixed build ID, for `_next/data` URLs.
const NEXT_CONFIG = { generateBuildId: () => "test-build-id" };

async function withDevServer<T>(
  root: string,
  run: (server: ViteDevServer, baseUrl: string) => Promise<T>,
  nextConfig: NextConfigInput = NEXT_CONFIG,
): Promise<T> {
  const { server, baseUrl } = await startFixtureServer(root, { nextConfig });
  try {
    return await run(server, baseUrl);
  } finally {
    await server.close();
  }
}

async function withIsolatedDevServer<T>(
  fixtureName: string,
  run: (server: ViteDevServer, baseUrl: string) => Promise<T>,
  nextConfig?: NextConfigInput,
): Promise<T> {
  const root = await createIsolatedFixture(fixturePath(fixtureName), `vinext-${fixtureName}-dev-`);
  try {
    return await withDevServer(root, run, nextConfig);
  } finally {
    await removeIsolatedFixture(root);
  }
}

async function fetchPage(
  baseUrl: string,
  pathname = "/",
): Promise<{ status: number; html: string }> {
  const response = await fetch(`${baseUrl}${pathname}`);
  return { status: response.status, html: await response.text() };
}

describe.each([
  ["Invalid Global CSS", "pages-invalid-global-css"],
  ["Invalid Global CSS with Custom App", "pages-invalid-global-css-with-app"],
  ["Valid and Invalid Global CSS with Custom App", "pages-valid-and-invalid-global-css"],
])("%s (vinext dev)", (_name, fixtureName) => {
  it("should show a build error", async () => {
    await withIsolatedDevServer(fixtureName, async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl);
      const message = reportedError(html);

      expect(status).toBe(500);
      expect(message).toContain(CSS_GLOBAL_TEXT);
      expect(message).toContain("Location: pages/index.js");
      expect(message).toContain("Import path: ../styles/global.scss");
    });
  }, 60_000);
});

// Turbopack checks every edge of the page's client graph, not only the page's
// own imports, and from every module of the page's chunk group, the client
// runtime that loads instrumentation-client among them (which `next build`
// doesn't check). A side-effect re-export loads the stylesheet too.
describe.each([
  [
    "imported from a module a page imports",
    "pages-invalid-global-css-nested",
    "/",
    "components/theme.js",
    "../styles/global.css",
  ],
  [
    "re-exported with export {} from",
    "pages-invalid-global-css-reexport",
    "/",
    "pages/index.js",
    "../styles/global.css",
  ],
  [
    "imported from instrumentation-client",
    "pages-global-css-instrumentation-client",
    "/",
    "instrumentation-client.js",
    "styles/global.css",
  ],
])("Invalid Global CSS %s (vinext dev)", (_name, fixtureName, pathname, location, importPath) => {
  it("should show a build error", async () => {
    await withIsolatedDevServer(fixtureName, async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl, pathname);
      const message = reportedError(html);

      expect(status).toBe(500);
      expect(message).toContain(CSS_GLOBAL_TEXT);
      expect(message).toContain(`Location: ${location}`);
      expect(message).toContain(`Import path: ${importPath}`);
    });
  }, 60_000);
});

// Turbopack's client runtime loads the `instrumentationClientInject` modules
// through the same module as instrumentation-client.
describe("Invalid Global CSS imported from an instrumentationClientInject module (vinext dev)", () => {
  it("should show a build error", async () => {
    await withIsolatedDevServer(
      "pages-global-css-instrumentation-inject",
      async (_server, baseUrl) => {
        const { status, html } = await fetchPage(baseUrl);
        const message = reportedError(html);

        expect(status).toBe(500);
        expect(message).toContain(CSS_GLOBAL_TEXT);
        expect(message).toContain("Location: lib/client-setup.js");
        expect(message).toContain("Import path: ../styles/global.css");
      },
      { ...NEXT_CONFIG, instrumentationClientInject: ["./lib/client-setup.js"] },
    );
  }, 60_000);
});

// The error fails the page before its code runs: a getServerSideProps
// redirect answers neither the page nor its data request.
describe("Invalid Global CSS in a page whose getServerSideProps redirects (vinext dev)", () => {
  it("answers the page and its data request with the error, not the redirect", async () => {
    await withIsolatedDevServer("pages-invalid-global-css-nested", async (_server, baseUrl) => {
      const page = await fetch(`${baseUrl}/redirect`, { redirect: "manual" });
      const html = await page.text();

      expect(page.status).toBe(500);
      expect(page.headers.get("location")).toBeNull();
      expect(reportedError(html)).toContain("Location: components/theme.js");

      const data = await fetch(`${baseUrl}/_next/data/test-build-id/redirect.json`, {
        headers: { "x-nextjs-data": "1" },
        redirect: "manual",
      });
      const body = await data.text();

      expect(data.status).toBe(500);
      expect(body).not.toContain("__N_REDIRECT");
    });
  }, 60_000);
});

// Vite's dev server injects a `?transform-only` stylesheet like any other;
// only a build leaves it out of the page, so `vinext build` accepts it.
describe("Invalid Global CSS imported with ?transform-only (vinext dev)", () => {
  it("should show a build error", async () => {
    await withDevServer(fixturePath("pages-valid-global-css"), async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl, "/transform-only");
      const message = reportedError(html);

      expect(status).toBe(500);
      expect(message).toContain(CSS_GLOBAL_TEXT);
      expect(message).toContain("Location: pages/transform-only.js");
      expect(message).toContain("Import path: ../styles/global.scss");
    });
  }, 60_000);
});

// Next.js has no counterpart for `?direct`. Vite's dev server adds no
// stylesheet for it, but doesn't render the page either (its SSR fails to
// parse the stylesheet as a module, a 500 before this check existed), and
// `vinext build` rejects the import as global CSS: dev reports that error.
describe("Invalid Global CSS imported with ?direct (vinext dev)", () => {
  it("should show a build error", async () => {
    await withIsolatedDevServer("pages-invalid-global-css-direct", async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl);
      const message = reportedError(html);

      expect(status).toBe(500);
      expect(message).toContain(CSS_GLOBAL_TEXT);
      expect(message).toContain("Location: pages/index.js");
      expect(message).toContain("Import path: ../styles/global.scss");
    });
  }, 60_000);
});

// Vite invalidates the module graph only after its plugins' `watchChange`
// hooks, so a request can walk the old graph after a file watcher has already
// fired. A later request must not reuse that walk.
describe("A global CSS import added after a page was checked (vinext dev)", () => {
  it("reports the error once Vite invalidates the page", async () => {
    await withIsolatedDevServer("pages-global-css-new-url", async (server, baseUrl) => {
      // No watcher events: the test drives the invalidation itself.
      await server.watcher.close();
      expect((await fetchPage(baseUrl)).status).toBe(200);

      const pageFile = path.join(server.config.root, "pages", "index.js");
      await fs.writeFile(
        pageFile,
        `import "../styles/global.css";\n${await fs.readFile(pageFile, "utf8")}`,
      );
      server.environments.client.moduleGraph.onFileChange(pageFile);

      const { status, html } = await fetchPage(baseUrl);
      expect(status).toBe(500);
      expect(reportedError(html)).toContain("Import path: ../styles/global.css");
    });
  }, 60_000);
});

// A page that failed to transform has no transform result to compare, so its
// walk can't be reused once the page is fixed and Vite invalidates it.
describe("A global CSS import added while fixing a page that failed to transform (vinext dev)", () => {
  it("reports the error once Vite invalidates the page", async () => {
    await withIsolatedDevServer("pages-global-css-new-url", async (server, baseUrl) => {
      // No watcher events: the test drives the invalidation itself.
      await server.watcher.close();
      const pageFile = path.join(server.config.root, "pages", "index.js");
      const source = await fs.readFile(pageFile, "utf8");
      await fs.writeFile(pageFile, `export default function Home( {\n${source}`);
      server.environments.client.moduleGraph.onFileChange(pageFile);
      server.environments.ssr.moduleGraph.onFileChange(pageFile);
      expect((await fetchPage(baseUrl)).status).toBe(500);

      await fs.writeFile(pageFile, `import "../styles/global.css";\n${source}`);
      server.environments.client.moduleGraph.onFileChange(pageFile);
      server.environments.ssr.moduleGraph.onFileChange(pageFile);

      const { status, html } = await fetchPage(baseUrl);
      expect(status).toBe(500);
      expect(reportedError(html)).toContain("Import path: ../styles/global.css");
    });
  }, 60_000);
});

// Vite doesn't install a transform result computed while the module was
// invalidated, so the walk can't compare it on the next request.
describe("A page invalidated while the check transforms it (vinext dev)", () => {
  it("reports a global CSS import added afterwards", async () => {
    const root = await createIsolatedFixture(
      fixturePath("pages-global-css-new-url"),
      "vinext-pages-global-css-new-url-dev-",
    );
    const pageFile = path.join(root, "pages", "index.js");
    let invalidateTransforms = true;
    // Invalidates the page while each of its client transforms is in flight,
    // as a file event between a transform's start and end would.
    const invalidatePlugin: Plugin = {
      name: "test:invalidate-in-flight-transform",
      transform(_code, id) {
        const environment = this.environment;
        if (!invalidateTransforms || environment.name !== "client" || environment.mode !== "dev") {
          return;
        }
        if (path.resolve(id.split("?")[0]) !== pageFile) return;
        const moduleGraph = environment.moduleGraph;
        const moduleNode = moduleGraph.getModuleById(id);
        if (moduleNode) moduleGraph.invalidateModule(moduleNode);
      },
    };
    const { server, baseUrl } = await startFixtureServer(root, {
      nextConfig: NEXT_CONFIG,
      appendPlugins: [invalidatePlugin],
    });
    try {
      // No watcher events: the test drives the invalidation itself.
      await server.watcher.close();
      expect((await fetchPage(baseUrl)).status).toBe(200);
      expect(server.environments.client.moduleGraph.getModuleById(pageFile)?.transformResult).toBe(
        null,
      );
      invalidateTransforms = false;

      await fs.writeFile(
        pageFile,
        `import "../styles/global.css";\n${await fs.readFile(pageFile, "utf8")}`,
      );
      // As the file event would: the page keeps no result, as the walk
      // recorded it.
      server.environments.client.moduleGraph.onFileChange(pageFile);

      const { status, html } = await fetchPage(baseUrl);
      expect(status).toBe(500);
      expect(reportedError(html)).toContain("Import path: ../styles/global.css");
    } finally {
      await server.close();
      await removeIsolatedFixture(root);
    }
  }, 60_000);
});

describe("A page that _app's graph reaches only as a watched file (vinext dev)", () => {
  it("still checks the page as a root", async () => {
    const root = await createIsolatedFixture(
      fixturePath("pages-invalid-global-css-with-app"),
      "vinext-pages-invalid-global-css-with-app-dev-",
    );
    const appFile = path.join(root, "pages", "_app.js");
    const pageFile = path.join(root, "pages", "index.js");
    // Records the page as an imported module of _app, which doesn't import
    // it, so the walk from _app reaches the page before its own root does.
    const watchPagePlugin: Plugin = {
      name: "test:watch-page-from-app",
      transform(_code, id) {
        if (this.environment.name !== "client") return;
        if (path.resolve(id.split("?")[0]) === appFile) this.addWatchFile(pageFile);
      },
    };
    const { server, baseUrl } = await startFixtureServer(root, {
      nextConfig: NEXT_CONFIG,
      appendPlugins: [watchPagePlugin],
    });
    try {
      const { status, html } = await fetchPage(baseUrl);
      const message = reportedError(html);
      expect(status).toBe(500);
      expect(message).toContain(CSS_GLOBAL_TEXT);
      expect(message).toContain("Location: pages/index.js");
    } finally {
      await server.close();
      await removeIsolatedFixture(root);
    }
  }, 60_000);
});

// Without middleware, `next dev` answers a `_next/data` request no page
// matches by rendering /404 (router-server.ts `invokeRender`), so it compiles
// the 404 page first, and the 404 page's css-global error answers it.
describe("Invalid Global CSS in the custom 404 page (vinext dev)", () => {
  it("answers an unmatched page and data request with the error", async () => {
    await withIsolatedDevServer("pages-invalid-global-css-404", async (_server, baseUrl) => {
      expect((await fetchPage(baseUrl)).status).toBe(200);

      // The 404 page fails like any page would, so the dev server's own error
      // page answers, which escapes the message's `<App>`.
      const page = await fetchPage(baseUrl, "/missing");
      expect(page.status).toBe(500);
      expect(page.html).toContain(
        "Global CSS cannot be imported from files other than your Custom",
      );
      expect(page.html).toContain("Location: pages/404.js");

      // `next dev` answers an unmatched /favicon.ico with an empty 404 without
      // compiling /404 (router-server.ts).
      const favicon = await fetchPage(baseUrl, "/favicon.ico");
      expect(favicon.status).toBe(404);
      expect(favicon.html).toBe("");

      // A path no page matches, a path a `fallback: false` page doesn't list
      // (Next.js's NoFallbackError, which routes on to /404), and a stale
      // build ID (base-server.ts `handleNextDataRequest()` renders /404).
      expect((await fetchPage(baseUrl, "/posts/1")).status).toBe(200);
      for (const dataPath of [
        "test-build-id/missing.json",
        "test-build-id/posts/2.json",
        "stale-build-id/missing.json",
      ]) {
        const data = await fetch(`${baseUrl}/_next/data/${dataPath}`, {
          headers: { "x-nextjs-data": "1" },
        });
        const body = await data.text();
        expect(data.status, dataPath).toBe(500);
        expect(body).toContain("Global CSS cannot be imported from files other than your Custom");
        expect(body).toContain("Location: pages/404.js");
      }
    });
  }, 60_000);

  // `next dev`'s favicon short-circuit reads the final pathname
  // (router-server.ts), which keeps the request's basePath and, with i18n, the
  // locale it was given or inferred (resolve-routes.ts), so the request's own
  // /favicon.ico compiles /404 there.
  it("checks the 404 page for /favicon.ico with a basePath or i18n", async () => {
    await withIsolatedDevServer(
      "pages-invalid-global-css-404",
      async (_server, baseUrl) => {
        expect((await fetchPage(baseUrl, "/base/")).status).toBe(200);
        const favicon = await fetchPage(baseUrl, "/base/favicon.ico");
        expect(favicon.status).toBe(500);
        expect(favicon.html).toContain("Location: pages/404.js");
      },
      { ...NEXT_CONFIG, basePath: "/base" },
    );
    await withIsolatedDevServer(
      "pages-invalid-global-css-404",
      async (_server, baseUrl) => {
        for (const faviconPath of ["/favicon.ico", "/fr/favicon.ico"]) {
          const favicon = await fetchPage(baseUrl, faviconPath);
          expect(favicon.status, faviconPath).toBe(500);
          expect(favicon.html, faviconPath).toContain("Location: pages/404.js");
        }
      },
      { ...NEXT_CONFIG, i18n: { locales: ["en", "fr"], defaultLocale: "en" } },
    );
  }, 90_000);

  // A `fallback: false` page that rejects a path routes the request on
  // (router-server.ts retries after `NoFallbackError`); when nothing else
  // matches, `next dev` answers /favicon.ico with an empty 404 without
  // compiling /404, as for a path no page matches.
  it("answers /favicon.ico a catch-all rejects without checking the 404 page", async () => {
    await withIsolatedDevServer(
      "pages-invalid-global-css-404-catch-all",
      async (_server, baseUrl) => {
        expect((await fetchPage(baseUrl, "/docs")).status).toBe(200);

        const favicon = await fetchPage(baseUrl, "/favicon.ico");
        expect(favicon.status).toBe(404);
        expect(favicon.html).toBe("");

        const page = await fetchPage(baseUrl, "/missing");
        expect(page.status).toBe(500);
        expect(page.html).toContain(
          "Global CSS cannot be imported from files other than your Custom",
        );
        expect(page.html).toContain("Location: pages/404.js");
      },
    );
  }, 60_000);

  // With skipProxyUrlNormalize, vinext routes a stale data URL like Next.js
  // before its 404: a config redirect matching it answers before /404
  // renders, so the 404 page isn't compiled. Next.js applies a matching config
  // rewrite before /404 too; vinext sends its JSON 404 before rewrites run,
  // so it keeps that response without the check.
  it("answers a stale data URL's redirect or rewrite before checking the 404 page", async () => {
    await withIsolatedDevServer(
      "pages-invalid-global-css-404",
      async (_server, baseUrl) => {
        const redirected = await fetch(`${baseUrl}/_next/data/stale-build-id/moved.json`, {
          headers: { "x-nextjs-data": "1" },
          redirect: "manual",
        });
        expect(await redirected.text()).not.toContain("Global CSS cannot be imported");
        expect(redirected.status).toBe(307);
        expect(redirected.headers.get("location")).toMatch(/\/$/);

        const rewritten = await fetch(`${baseUrl}/_next/data/stale-build-id/rewritten.json`, {
          headers: { "x-nextjs-data": "1" },
        });
        expect(await rewritten.text()).not.toContain("Global CSS cannot be imported");
        expect(rewritten.status).toBe(404);

        const data = await fetch(`${baseUrl}/_next/data/stale-build-id/missing.json`, {
          headers: { "x-nextjs-data": "1" },
        });
        const body = await data.text();
        expect(data.status).toBe(500);
        expect(body).toContain("Global CSS cannot be imported from files other than your Custom");
        expect(body).toContain("Location: pages/404.js");
      },
      {
        ...NEXT_CONFIG,
        skipProxyUrlNormalize: true,
        redirects: async () => [
          {
            source: "/_next/data/stale-build-id/moved.json",
            destination: "/",
            permanent: false,
          },
        ],
        rewrites: async () => [
          { source: "/_next/data/stale-build-id/rewritten.json", destination: "/" },
        ],
      },
    );
  }, 60_000);
});

describe("Invalid Global CSS in an app with middleware and instrumentation (vinext dev)", () => {
  // With middleware, `next dev` answers a `_next/data` request for /404 with
  // `{}` before it compiles the 404 page (router-server.ts `invokeRender`).
  it("doesn't check the 404 page for its data request", async () => {
    await withIsolatedDevServer("pages-invalid-global-css-middleware", async (_server, baseUrl) => {
      const page = await fetchPage(baseUrl, "/missing");
      expect(page.status).toBe(500);
      expect(page.html).toContain("Location: pages/404.js");

      const data = await fetch(`${baseUrl}/_next/data/test-build-id/404.json`, {
        headers: { "x-nextjs-data": "1" },
      });
      const body = await data.text();
      expect(body).not.toContain("Global CSS cannot be imported");
      expect(data.status).not.toBe(500);

      // Nor for a middleware prefetch of it (/404 has getServerSideProps
      // here): `next dev` answers a middleware data request for /404 before
      // compiling it. This only pins that the check doesn't answer it.
      const prefetch = await fetch(`${baseUrl}/_next/data/test-build-id/404.json`, {
        headers: { "x-nextjs-data": "1", "x-middleware-prefetch": "1" },
      });
      expect(await prefetch.text()).not.toContain("Global CSS cannot be imported");
      expect(prefetch.status).not.toBe(500);
    });
  }, 60_000);

  // Vite, like Next.js, treats only lowercase stylesheet extensions as
  // stylesheets: `lib/theme.CSS` is a JavaScript module, whose global CSS
  // import the check reaches.
  it("checks the imports of a JavaScript module with an uppercase stylesheet extension", async () => {
    await withIsolatedDevServer("pages-invalid-global-css-middleware", async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl, "/uppercase");
      const message = reportedError(html);
      expect(status).toBe(500);
      expect(message).toContain(CSS_GLOBAL_TEXT);
      expect(message).toContain("Location: lib/theme.CSS");
    });
  }, 60_000);

  // `next dev` loads a page (findPageComponents(), which compiles it) before
  // base-server.ts answers a middleware prefetch of a getServerSideProps page
  // with `x-middleware-skip`, so the page's css-global error answers it.
  // The error response keeps middleware's and next.config's response headers,
  // as the page's render does.
  it("answers a middleware prefetch of a getServerSideProps page with the error", async () => {
    await withIsolatedDevServer(
      "pages-invalid-global-css-middleware",
      async (_server, baseUrl) => {
        const data = await fetch(`${baseUrl}/_next/data/test-build-id/invalid.json`, {
          headers: { "x-nextjs-data": "1", "x-middleware-prefetch": "1" },
        });
        const body = await data.text();
        expect(data.headers.get("x-middleware-skip")).toBeNull();
        expect(data.status).toBe(500);
        expect(body).toContain("Global CSS cannot be imported from files other than your Custom");
        expect(body).toContain("Location: pages/invalid.js");
        expect(data.headers.get("x-from-middleware")).toBe("1");
        expect(data.headers.get("set-cookie")).toContain("from-middleware=1");
        expect(data.headers.get("x-from-config")).toBe("1");
      },
      {
        ...NEXT_CONFIG,
        headers: async () => [
          { source: "/invalid", headers: [{ key: "x-from-config", value: "1" }] },
        ],
      },
    );
  }, 60_000);

  // Middleware's status is the response's status until the page sets its
  // own (resolve-routes.ts), and `next dev` sets 500 for a page that fails to
  // compile (base-server.ts), for the page and its data request.
  it("answers with 500 over a middleware status", async () => {
    await withIsolatedDevServer("pages-invalid-global-css-middleware", async (_server, baseUrl) => {
      const page = await fetchPage(baseUrl, "/invalid?middleware-status");
      expect(page.status).toBe(500);
      expect(reportedError(page.html)).toContain("Location: pages/invalid.js");
      const data = await fetch(
        `${baseUrl}/_next/data/test-build-id/invalid.json?middleware-status`,
        { headers: { "x-nextjs-data": "1" } },
      );
      expect(data.status).toBe(500);
      expect(await data.text()).toContain("Location: pages/invalid.js");
    });
  }, 60_000);

  // With i18n, `next dev`'s favicon short-circuit reads the final pathname,
  // which a middleware rewrite to a bare /favicon.ico leaves unprefixed, so it
  // answers with an empty 404 without building /404, also when the request
  // was /favicon.ico itself. vinext's resolved URL doesn't tell that rewrite
  // from one to a prefixed /favicon.ico, so a rewrite that resolves to
  // /favicon.ico renders the 404 page without the css-global check, as before
  // that check.
  it("doesn't fail an i18n middleware rewrite to /favicon.ico", async () => {
    await withIsolatedDevServer(
      "pages-invalid-global-css-middleware",
      async (_server, baseUrl) => {
        for (const rewritePath of [
          "/rewrite-to-favicon",
          "/favicon.ico?rewrite-to-favicon",
          "/fr/favicon.ico?rewrite-to-favicon",
        ]) {
          const favicon = await fetchPage(baseUrl, rewritePath);
          expect(favicon.html, rewritePath).not.toContain("Global CSS cannot be imported");
          expect(favicon.status, rewritePath).toBe(404);
        }

        // The request's own /favicon.ico still builds the 404 page.
        const ownFavicon = await fetchPage(baseUrl, "/favicon.ico");
        expect(ownFavicon.status).toBe(500);
        expect(ownFavicon.html).toContain("Location: pages/404.js");

        const page = await fetchPage(baseUrl, "/missing");
        expect(page.status).toBe(500);
        expect(page.html).toContain("Location: pages/404.js");
      },
      { ...NEXT_CONFIG, i18n: { locales: ["en", "fr"], defaultLocale: "en" } },
    );
  }, 60_000);

  // `next dev` reports a compilation error without calling onRequestError
  // (next-dev-server.ts wraps it in WrappedBuildError), which only the page
  // handler's own errors reach.
  it("doesn't report a css-global error to onRequestError", async () => {
    const errors = ((
      globalThis as { __vinextGlobalCssRequestErrors?: unknown[] }
    ).__vinextGlobalCssRequestErrors = []);
    try {
      await withIsolatedDevServer(
        "pages-invalid-global-css-middleware",
        async (_server, baseUrl) => {
          const invalid = await fetchPage(baseUrl, "/invalid");
          expect(invalid.status).toBe(500);
          expect(reportedError(invalid.html)).toContain(CSS_GLOBAL_TEXT);
          expect(errors).toEqual([]);

          // The hook itself runs for a render error.
          expect((await fetchPage(baseUrl, "/throws")).status).toBe(500);
          expect(errors).toEqual([{ message: "render failed", path: "/throws" }]);
        },
      );
    } finally {
      delete (globalThis as { __vinextGlobalCssRequestErrors?: unknown[] })
        .__vinextGlobalCssRequestErrors;
    }
  }, 60_000);
});

// Turbopack only validates Pages CSS imports when the project has no App
// Router. Creating or removing an empty app/ directory changes no module, so a
// page checked before it must follow the current layout.
describe("An app/ directory added or removed after a page was checked (vinext dev)", () => {
  it("follows the current project layout", async () => {
    await withIsolatedDevServer("pages-invalid-global-css", async (server, baseUrl) => {
      // No watcher events: chokidar reports an empty directory only with
      // addDir/unlinkDir, which change no module.
      await server.watcher.close();
      expect((await fetchPage(baseUrl)).status).toBe(500);

      const appDir = path.join(server.config.root, "app");
      await fs.mkdir(appDir);
      const withApp = await fetchPage(baseUrl);
      expect(renderedErrorMessage(withApp.html)).toBe("");
      expect(withApp.status).toBe(200);

      await fs.rmdir(appDir);
      const withoutApp = await fetchPage(baseUrl);
      expect(withoutApp.status).toBe(500);
      expect(reportedError(withoutApp.html)).toContain(CSS_GLOBAL_TEXT);
    });
  }, 60_000);
});

describe("Pages Router global CSS imports that Next.js accepts (vinext dev)", () => {
  it("serves global CSS from pages/_app, from node_modules, from a path containing node_modules, @imported by a CSS Module and ?inline", async () => {
    // Served in place: the fixture's own node_modules holds the stylesheet
    // package.
    await withDevServer(fixturePath("pages-valid-global-css"), async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl);

      expect(renderedErrorMessage(html)).toBe("");
      expect(status).toBe(200);
      expect(html).toContain("This text should be red.");
    });
  }, 60_000);

  // Vite records the asset of a `new URL(…, import.meta.url)` reference as an
  // imported module of the page, but it adds no stylesheet, and a JavaScript
  // asset referenced that way (`lib/asset.js`, which imports global CSS) never
  // runs.
  it("serves a page that references global CSS with new URL(…, import.meta.url)", async () => {
    await withIsolatedDevServer("pages-global-css-new-url", async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl);

      expect(renderedErrorMessage(html)).toBe("");
      expect(status).toBe(200);
    });
  }, 60_000);

  // Turbopack only validates Pages CSS imports when the project has no App
  // Router (crates/next-api/src/pages.rs).
  it("serves a page that imports global CSS when the project has an app/ directory", async () => {
    await withIsolatedDevServer("pages-global-css-hybrid", async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl);

      expect(renderedErrorMessage(html)).toBe("");
      expect(status).toBe(200);
    });
  }, 60_000);
});

async function withCloudflareDevServer<T>(
  fixtureName: string,
  run: (root: string, baseUrl: string) => Promise<T>,
  nextConfig?: NextConfigInput,
  extraPlugins: (root: string) => Plugin[] = () => [],
): Promise<T> {
  const root = await createIsolatedFixture(
    fixturePath(fixtureName),
    `vinext-${fixtureName}-`,
    undefined,
    fixturePath("cf-app-basic/node_modules"),
  );
  let server: ViteDevServer | undefined;
  try {
    const { cloudflare } = (await import(
      pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
    )) as {
      cloudflare: (options: { inspectorPort: false; viteEnvironment: { name: string } }) => Plugin;
    };
    server = await createServer({
      root,
      // node_modules is a symlink to cf-app-basic's, shared with other dev
      // servers; the default cacheDir would let them overwrite each other's
      // optimized deps mid-request.
      cacheDir: path.join(root, ".vite-cache"),
      configFile: false,
      plugins: [
        vinext({ appDir: root, nextConfig }),
        cloudflare({ inspectorPort: false, viteEnvironment: { name: "ssr" } }),
        sourceVinextWorkerDeps(),
        ...extraPlugins(root),
      ],
      server: { host: "127.0.0.1", port: 0 },
      logLevel: "silent",
    });
    await server.listen();
    const address = server.httpServer?.address();
    return await run(
      root,
      `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`,
    );
  } finally {
    await server?.close();
    await removeIsolatedFixture(root);
  }
}

async function fetchData(
  baseUrl: string,
  dataPath: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string; headers: Headers }> {
  const response = await fetch(`${baseUrl}/_next/data/${dataPath}`, {
    headers: { "x-nextjs-data": "1", ...headers },
    redirect: "manual",
  });
  return { status: response.status, body: await response.text(), headers: response.headers };
}

// With @cloudflare/vite-plugin, the Worker renders Pages through the
// generated server entry instead of vinext's Node handler. It reports the
// same css-global errors: before getServerSideProps redirects, for the 404
// page where Next.js renders it, and for an import an edit adds.
describe("Invalid Global CSS (Cloudflare dev)", () => {
  it("answers the page, its data request and the 404 page's requests with the error", async () => {
    await withCloudflareDevServer("cf-pages-invalid-global-css", async (root, baseUrl) => {
      expect((await fetchPage(baseUrl)).status).toBe(200);

      // `_error` carries the error in `__NEXT_DATA__`, as in the Node dev
      // handler, for the dev overlay. `next dev` doesn't use the custom /500
      // there (base-server.ts skips ensuring /500 in development).
      const page = await fetch(`${baseUrl}/invalid`, { redirect: "manual" });
      const html = await page.text();
      expect(page.status).toBe(500);
      expect(page.headers.get("location")).toBeNull();
      expect(renderedPage(html)).toBe("/_error");
      expect(html).not.toContain("Custom 500 page.");
      expect(renderedErrorMessage(html)).toContain(CSS_GLOBAL_TEXT);
      expect(renderedErrorMessage(html)).toContain("Location: components/theme.js");
      expect(renderedErrorMessage(html)).toContain("Import path: ../styles/global.css");

      // Its data request gets the same document: Next.js answers `_error`'s
      // rendered page with HTML, even when it has getServerSideProps
      // (pages-handler.ts).
      const data = await fetchData(baseUrl, "test-build-id/invalid.json");
      expect(data.status).toBe(500);
      expect(data.headers.get("content-type")).toContain("text/html");
      expect(data.body).not.toContain("__N_REDIRECT");
      expect(renderedPage(data.body)).toBe("/_error");
      expect(renderedErrorMessage(data.body)).toContain(CSS_GLOBAL_TEXT);
      expect(renderedErrorMessage(data.body)).toContain("Location: components/theme.js");

      // `_error`'s own getServerSideProps keeps the data request's semantics
      // for its redirect and notFound (base-server.ts, pages-handler.ts).
      const errorRedirect = await fetchData(baseUrl, "test-build-id/invalid.json?error-redirect");
      expect(errorRedirect.headers.get("location")).toBeNull();
      expect(errorRedirect.headers.get("content-type")).toContain("application/json");
      expect(JSON.parse(errorRedirect.body)).toMatchObject({
        pageProps: { __N_REDIRECT: "/" },
      });
      const errorNotFound = await fetchData(baseUrl, "test-build-id/invalid.json?error-not-found");
      expect(errorNotFound.status).toBe(404);
      expect(JSON.parse(errorNotFound.body)).toEqual({ notFound: true });

      // Without middleware, Next.js answers each of these by rendering /404:
      // a path no page matches, a path a `fallback: false` page doesn't list
      // (Next.js's NoFallbackError, which routes on to /404), and a stale
      // build ID.
      const missing = await fetchPage(baseUrl, "/missing");
      expect(missing.status).toBe(500);
      expect(renderedPage(missing.html)).toBe("/_error");
      expect(renderedErrorMessage(missing.html)).toContain("Location: pages/404.js");
      expect((await fetchData(baseUrl, "test-build-id/posts/1.json")).status).toBe(200);
      for (const dataPath of [
        "test-build-id/missing.json",
        "test-build-id/posts/2.json",
        "stale-build-id/missing.json",
      ]) {
        const dataMiss = await fetchData(baseUrl, dataPath);
        expect(dataMiss.status, dataPath).toBe(500);
        expect(dataMiss.body, dataPath).toContain("Location: pages/404.js");
      }

      // `next dev` answers an unmatched /favicon.ico with an empty 404 without
      // compiling /404 (router-server.ts).
      const favicon = await fetchPage(baseUrl, "/favicon.ico");
      expect(favicon.status).toBe(404);
      expect(favicon.html).toBe("");

      // The check of a page that passed is recomputed once it imports such a
      // module.
      await fs.writeFile(
        path.join(root, "pages/index.js"),
        `import { theme } from "../components/theme.js";

export default function Home() {
  return <div className={theme}>This page imports global CSS now.</div>;
}
`,
      );
      await vi.waitFor(async () => expect((await fetchPage(baseUrl)).status).toBe(500), {
        timeout: 15_000,
        interval: 250,
      });
    });
  }, 180_000);

  // The Worker's check is a module whose `load` walks the page's client
  // graph. Vite links the files the walk read to that module only once `load`
  // returns, so an edit whose file event Vite handles during the walk can't
  // invalidate it.
  it("reports an import added while the check walks the page", async () => {
    let editDuringWalk = true;
    const editPlugin = (root: string): Plugin => {
      const pageFile = path.join(root, "pages/index.js");
      let handled: () => void = () => {};
      return {
        name: "test:edit-during-walk",
        hotUpdate({ file }) {
          if (this.environment.name === "ssr" && path.resolve(file) === pageFile) handled();
        },
        async transform(_code, id) {
          if (!editDuringWalk || this.environment.name !== "client") return;
          if (path.resolve(id.split("?")[0]) !== pageFile) return;
          editDuringWalk = false;
          // The walk goes on with the page as it was read.
          const hotUpdateHandled = new Promise<void>((resolve) => (handled = resolve));
          await fs.writeFile(
            pageFile,
            `import { theme } from "../components/theme.js";

export default function Home() {
  return <div className={theme}>This page imports global CSS now.</div>;
}
`,
          );
          await Promise.race([hotUpdateHandled, new Promise((r) => setTimeout(r, 10_000))]);
          await new Promise((r) => setTimeout(r, 200));
        },
      };
    };
    await withCloudflareDevServer(
      "cf-pages-invalid-global-css",
      async (_root, baseUrl) => {
        await fetchPage(baseUrl);
        expect(editDuringWalk).toBe(false);
        await vi.waitFor(
          async () => {
            const { status, html } = await fetchPage(baseUrl);
            expect(status).toBe(500);
            expect(renderedErrorMessage(html)).toContain("Location: components/theme.js");
          },
          { timeout: 15_000, interval: 250 },
        );
      },
      undefined,
      (root) => [editPlugin(root)],
    );
  }, 180_000);

  // With skipProxyUrlNormalize, a stale data URL routes first and gets its
  // JSON 404 after middleware and config redirects, where Next.js renders /404.
  it("answers a stale data URL with the 404 page's error under skipProxyUrlNormalize", async () => {
    await withCloudflareDevServer(
      "cf-pages-invalid-global-css",
      async (_root, baseUrl) => {
        const dataMiss = await fetchData(baseUrl, "stale-build-id/missing.json");
        expect(dataMiss.status).toBe(500);
        expect(dataMiss.body).toContain("Location: pages/404.js");
      },
      { ...NEXT_CONFIG, skipProxyUrlNormalize: true },
    );
  }, 180_000);

  // Next.js stops at the first fallback rewrite whose target is a page
  // (resolve-routes.ts checks the filesystem), so that page's compilation
  // failure answers, also when the `_error` that reports it returns
  // `notFound`: the later fallback rewrite of /invalid doesn't render instead.
  it("answers a fallback rewrite to a failing page with its error render", async () => {
    await withCloudflareDevServer(
      "cf-pages-invalid-global-css",
      async (_root, baseUrl) => {
        const direct = await fetchPage(baseUrl, "/invalid?error-not-found");
        expect(direct.status).toBe(404);
        const rewritten = await fetchPage(baseUrl, "/fallback-target?error-not-found");
        expect(rewritten.status).toBe(404);
        expect(rewritten.html).not.toContain("This page imports no global CSS.");
      },
      {
        ...NEXT_CONFIG,
        rewrites: async () => ({
          beforeFiles: [],
          afterFiles: [],
          fallback: [
            { source: "/fallback-target", destination: "/invalid" },
            { source: "/invalid", destination: "/" },
          ],
        }),
      },
    );
  }, 180_000);

  it("answers a middleware prefetch and keeps the empty favicon 404 past a fallback: false page", async () => {
    await withCloudflareDevServer(
      "cf-pages-invalid-global-css-middleware",
      async (_root, baseUrl) => {
        // `next dev` compiles a getServerSideProps page before a middleware
        // prefetch's skip response (base-server.ts), so its error answers.
        const prefetch = await fetchData(baseUrl, "test-build-id/invalid.json", {
          "x-middleware-prefetch": "1",
        });
        expect(prefetch.status).toBe(500);
        expect(prefetch.headers.get("x-middleware-skip")).toBeNull();
        expect(prefetch.headers.get("x-from-middleware")).toBe("1");
        expect(renderedPage(prefetch.body)).toBe("/_error");
        expect(renderedErrorMessage(prefetch.body)).toContain("Location: components/theme.js");

        // `next dev` sets 500 for a page that fails to compile after
        // middleware's status (resolve-routes.ts, base-server.ts).
        for (const pathname of [
          "/invalid?middleware-status",
          "/_next/data/test-build-id/invalid.json?middleware-status",
        ]) {
          const response = await fetch(`${baseUrl}${pathname}`, {
            headers: pathname.startsWith("/_next/data/") ? { "x-nextjs-data": "1" } : {},
          });
          const body = await response.text();
          expect(response.status, pathname).toBe(500);
          expect(response.headers.get("x-from-middleware"), pathname).toBe("1");
          expect(response.headers.get("x-vinext-pages-dev-compile-error"), pathname).toBeNull();
          expect(renderedPage(body), pathname).toBe("/_error");
          expect(renderedErrorMessage(body), pathname).toContain("Location: components/theme.js");
        }

        // A copy of the internal marker that middleware sets keeps neither
        // the page's own status nor its place in the response.
        const markerCopy = await fetch(`${baseUrl}/?marker-copy&middleware-status`);
        expect(markerCopy.status).toBe(201);
        expect(markerCopy.headers.get("x-vinext-pages-dev-compile-error")).toBeNull();
        expect(await markerCopy.text()).toContain("This page imports no global CSS.");

        // The root catch-all rejects /favicon.ico, and routing finds nothing
        // else: `next dev` still answers the empty 404 without /404.
        const favicon = await fetchPage(baseUrl, "/favicon.ico");
        expect(favicon.status).toBe(404);
        expect(favicon.html).toBe("");

        // Any other rejected path renders the failing 404 page.
        const missing = await fetchPage(baseUrl, "/missing");
        expect(missing.status).toBe(500);
        expect(renderedErrorMessage(missing.html)).toContain("Location: pages/404.js");
      },
    );
  }, 180_000);

  // `next dev` caches no render (pages-handler.ts sets a response-cache key
  // only when `!routeModule.isDev`), so `_error` with getStaticProps shows
  // each request's own error, and answers each data request with its document
  // (`isNextDataRequest && !isErrorPage && !is500Page`).
  it("renders each request's error with _error's getStaticProps", async () => {
    await withCloudflareDevServer(
      "cf-pages-invalid-global-css-error-static-props",
      async (_root, baseUrl) => {
        const page = await fetchPage(baseUrl, "/invalid");
        expect(page.status).toBe(500);
        expect(renderedPage(page.html)).toBe("/_error");
        expect(renderedErrorMessage(page.html)).toContain("Location: components/theme.js");

        // The 404 page fails on its own import, not on the page's.
        const missing = await fetchPage(baseUrl, "/missing");
        expect(missing.status).toBe(500);
        expect(renderedPage(missing.html)).toBe("/_error");
        expect(renderedErrorMessage(missing.html)).toContain("Location: pages/404.js");

        for (let attempt = 0; attempt < 2; attempt++) {
          const data = await fetchData(baseUrl, "test-build-id/invalid.json");
          expect(data.status, `attempt ${attempt}`).toBe(500);
          expect(data.headers.get("content-type"), `attempt ${attempt}`).toContain("text/html");
          expect(renderedPage(data.body), `attempt ${attempt}`).toBe("/_error");
          expect(renderedErrorMessage(data.body), `attempt ${attempt}`).toContain(
            "Location: components/theme.js",
          );
        }
      },
    );
  }, 180_000);

  // With a basePath and i18n, the final pathname `next dev` reads keeps both
  // prefixes (resolve-routes.ts), so the request's own /favicon.ico compiles
  // /404 once the catch-all rejects it (router-server.ts).
  it("checks the 404 page for /favicon.ico with a basePath and i18n", async () => {
    await withCloudflareDevServer(
      "cf-pages-invalid-global-css-middleware",
      async (_root, baseUrl) => {
        for (const faviconPath of ["/base/favicon.ico", "/base/fr/favicon.ico"]) {
          const favicon = await fetchPage(baseUrl, faviconPath);
          expect(favicon.status, faviconPath).toBe(500);
          expect(renderedErrorMessage(favicon.html), faviconPath).toContain(
            "Location: pages/404.js",
          );
        }
      },
      {
        ...NEXT_CONFIG,
        basePath: "/base",
        i18n: { locales: ["en", "fr"], defaultLocale: "en" },
      },
    );
  }, 180_000);

  // A middleware rewrite of the request's own /favicon.ico to a bare
  // /favicon.ico leaves `next dev`'s final pathname unprefixed, even with
  // i18n, so it answers with the empty 404 once the catch-all rejects it. The
  // Worker renders the 404 page there without the css-global check, as before
  // that check, like any rewrite that resolves to /favicon.ico.
  it("doesn't fail an i18n middleware rewrite of /favicon.ico to itself", async () => {
    await withCloudflareDevServer(
      "cf-pages-invalid-global-css-middleware",
      async (_root, baseUrl) => {
        for (const rewritePath of [
          "/favicon.ico?rewrite-to-favicon",
          "/fr/favicon.ico?rewrite-to-favicon",
        ]) {
          const favicon = await fetchPage(baseUrl, rewritePath);
          expect(favicon.html, rewritePath).not.toContain("Global CSS cannot be imported");
          expect(favicon.status, rewritePath).toBe(404);
        }

        const ownFavicon = await fetchPage(baseUrl, "/favicon.ico");
        expect(ownFavicon.status).toBe(500);
        expect(renderedErrorMessage(ownFavicon.html)).toContain("Location: pages/404.js");
      },
      { ...NEXT_CONFIG, i18n: { locales: ["en", "fr"], defaultLocale: "en" } },
    );
  }, 180_000);
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder, createServer, type Plugin, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, sourceVinextWorkerDeps, startFixtureServer } from "./helpers.js";

// Issue #4810, Pages Router: each page's document carries the next/font rules
// and preloads of `_app` and of its own page, whatever the process served
// before. Next.js' next-font-manifest lists each page entry's fonts beside
// `/_app`'s. vinext once imported every page up front and gave each document
// every page's fonts.
const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/pages-font-route-isolation");
const outDir = path.resolve(FIXTURE_DIR, "dist");
const nodeModulesLink = path.join(FIXTURE_DIR, "node_modules");
const FONTS = ["font-app", "font-a", "font-b", "font-error"];

// The next/font shims keep the SSR font styles, stylesheet links and preloads
// they collect, keyed by owner module, in `Symbol.for` slots on globalThis, so
// every copy of the shims in one process shares them (font-google-base.ts,
// font-local.ts, font-utils.ts). The production server's bundled shims and the
// dev servers' shims register the same owner modules of this fixture, so the
// built stylesheet links (`/_next/static/css/<hash>.css`) would follow the
// dev requests. One process never runs both outside this test; empty the
// slots between them. The Maps are cleared in place: each shim copy holds
// its own reference to them.
function clearSsrFontState() {
  const slots = globalThis as unknown as Record<symbol, { clear?: () => void } | undefined>;
  for (const key of [
    "vinext.font.ssrFontStyles",
    "vinext.font.ssrFontUrls",
    "vinext.font.ssrFontPreloads",
    "vinext.fontLocal.ssrFontStyles",
    "vinext.fontLocal.ssrFontPreloads",
  ]) {
    slots[Symbol.for(key)]?.clear?.();
  }
}

beforeAll(() => {
  fs.rmSync(nodeModulesLink, { recursive: true, force: true });
  fs.symlinkSync(path.resolve(import.meta.dirname, "../node_modules"), nodeModulesLink);
});

afterAll(() => {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.rmSync(nodeModulesLink, { recursive: true, force: true });
});

// The page's @font-face rules: the inline `<style data-vinext-fonts>` block
// plus the stylesheets the head links to. Statically analyzable localFont()
// calls emit their rules as a `__vinext_local_font_<hash>.css` module (served
// under that name in dev, bundled into a hashed `/_next/static/css/` file in a
// build) instead of the inline block.
async function fontFaceCss(baseUrl: string, html: string): Promise<string> {
  const parts = [html.match(/<style data-vinext-fonts[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? ""];
  const hrefs = new Set<string>();
  for (const [tag] of html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/g)) {
    const href = tag.match(/href="([^"]+)"/)?.[1];
    if (href) hrefs.add(href.replaceAll("&amp;", "&"));
  }
  for (const href of hrefs) {
    const res = await fetch(new URL(href, baseUrl));
    expect({ href, status: res.status }).toEqual({ href, status: 200 });
    parts.push(await res.text());
  }
  return parts.join("\n");
}

async function fontsOf(baseUrl: string, pathname: string, status = 200) {
  const res = await fetch(`${baseUrl}${pathname}`);
  expect(res.status).toBe(status);
  const html = await res.text();
  const style = await fontFaceCss(baseUrl, html);
  const preloads = [...html.matchAll(/<link rel="preload"[^>]*as="font"[^>]*>/g)].join("\n");
  const link = res.headers.get("link") ?? "";
  // Match file names (`font-a-<hash>.woff2` built, `font-a.woff2` in dev), not
  // `font-app` for `font-a`.
  const pick = (text: string) => FONTS.filter((font) => new RegExp(`${font}[.-]`).test(text));
  return { pathname, style: pick(style), preloads: pick(preloads), link: pick(link) };
}

async function fontsInOrder(baseUrl: string) {
  const observed = [];
  for (const pathname of ["/", "/b", "/c", "/"]) {
    observed.push(await fontsOf(baseUrl, pathname));
  }
  return observed;
}

const fonts = (pathname: string, list: string[]) => ({
  pathname,
  style: list,
  preloads: list,
  link: list,
});

const EXPECTED = [
  fonts("/", ["font-app", "font-a"]),
  // A font loaded by a component the page imports.
  fonts("/b", ["font-app", "font-b"]),
  fonts("/c", ["font-app"]),
  fonts("/", ["font-app", "font-a"]),
];

describe("Pages Router next/font is scoped to the requested page (production)", () => {
  let server: import("node:http").Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    fs.rmSync(outDir, { recursive: true, force: true });
    // Build every environment the way `vinext build` does, so the SSR bundle
    // names the font assets like the client build that serves them.
    const builder = await createBuilder({
      root: FIXTURE_DIR,
      configFile: false,
      plugins: [vinext()],
      logLevel: "silent",
      build: { assetsInlineLimit: 0 },
    });
    await builder.buildApp();

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
    }));
    const addr = server!.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  }, 120000);

  afterAll(() => {
    server?.close();
    clearSsrFontState();
  });

  it("answers each page with _app's and its own fonts in any request order", async () => {
    expect(await fontsInOrder(baseUrl)).toEqual(EXPECTED);
  });

  // No pages/404: a route miss renders the custom `_error` page, whose
  // document carries `_app`'s fonts and its own, like Next.js' `/_error` entry.
  it("answers a route miss with _app's and the custom _error page's fonts", async () => {
    expect(await fontsOf(baseUrl, "/missing", 404)).toEqual(
      fonts("/missing", ["font-app", "font-error"]),
    );
  });
});

describe("Pages Router next/font is scoped to the requested page (dev)", () => {
  let server: ViteDevServer | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appDir: null }));
  }, 120000);

  afterAll(async () => {
    await server?.close();
  });

  it("answers each page with _app's and its own fonts in any request order", async () => {
    expect(await fontsInOrder(baseUrl)).toEqual(EXPECTED);
  });
});

// With resolve.preserveSymlinks, module ids keep the root's symlinked path, so
// the page files the owners are read from must keep it too. (A production
// build of a symlinked root can't resolve vinext's own dependencies under this
// repository's pnpm layout, so only dev runs here; the build reads the same ids.)
describe("Pages Router next/font through a symlinked root with resolve.preserveSymlinks (dev)", () => {
  const linkedRoot = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-fonts-")),
    "app",
  );
  let server: ViteDevServer | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    fs.symlinkSync(FIXTURE_DIR, linkedRoot, "junction");
    ({ server, baseUrl } = await startFixtureServer(linkedRoot, {
      appDir: null,
      resolve: { preserveSymlinks: true },
    }));
  }, 120000);

  afterAll(async () => {
    await server?.close();
    fs.rmSync(path.dirname(linkedRoot), { recursive: true, force: true });
  });

  it("answers each page with _app's and its own fonts in any request order", async () => {
    expect(await fontsInOrder(baseUrl)).toEqual(EXPECTED);
  });
});

// Cloudflare dev serves Pages routes through the generated server entry, whose
// font owners a virtual module computes once per page. A font the page reaches
// only through a `next/dynamic` component must be in that list. The first
// request runs the component only after its fonts were read, so it lacks the
// font (a known limitation); every later one must carry it.
describe("Pages Router next/font of a lazily loaded component (Cloudflare dev)", () => {
  let root = "";
  let server: ViteDevServer | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(
      path.resolve(import.meta.dirname, "./fixtures/cf-pages-font-lazy"),
      "vinext-cf-pages-font-lazy-",
      undefined,
      path.resolve(import.meta.dirname, "./fixtures/cf-app-basic/node_modules"),
    );
    const { cloudflare } = (await import(
      pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
    )) as {
      cloudflare: (options: { inspectorPort: false; viteEnvironment: { name: string } }) => Plugin;
    };
    server = await createServer({
      root,
      configFile: false,
      plugins: [
        vinext({ appDir: root }),
        cloudflare({ inspectorPort: false, viteEnvironment: { name: "ssr" } }),
        sourceVinextWorkerDeps(),
      ],
      server: { host: "127.0.0.1", port: 0 },
      logLevel: "silent",
    });
    await server.listen();
    const address = server.httpServer?.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }, 180000);

  afterAll(async () => {
    await server?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("carries the component's font once it has loaded", async () => {
    for (let request = 0; request < 3; request++) {
      const res = await fetch(`${baseUrl}/lazy`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Lazy heading");
      const style = await fontFaceCss(baseUrl, html);
      if (request > 0) {
        expect({ request, style: /font-lazy[.-]/.test(style) }).toEqual({ request, style: true });
      }
    }
    // Every Worker dependency was pre-bundled at startup. One the optimizer
    // discovered instead re-optimizes, swapping the deps directory under the
    // Worker's in-flight module loads, so name it here rather than flake.
    const environment = server!.environments.ssr;
    const included = new Set(environment.config.optimizeDeps.include);
    const { metadata } = environment.depsOptimizer!;
    expect(
      [...Object.keys(metadata.optimized), ...Object.keys(metadata.discovered)].filter(
        (id) => !included.has(id),
      ),
    ).toEqual([]);
  }, 60000);

  // A `pages/_app` added after the page's owners were computed. The owners
  // module must be recomputed, not served from its cached transform. (The
  // Worker keeps its evaluated entry, so the new `_app` renders only once the
  // Worker reloads, which an added `_app` does not trigger on its own; hence
  // this reads the module the entry imports instead of the page.)
  it("recomputes a page's owners when an _app is added while the server runs", async () => {
    const ownersOf = async () => {
      const result = await server!.environments.ssr.transformRequest(
        `virtual:vinext-pages-font-owners?page=${encodeURIComponent("/lazy")}`,
      );
      return result?.code ?? "";
    };
    expect(await ownersOf()).not.toContain("pages/_app.tsx");
    fs.copyFileSync(path.join(root, "late/_app.tsx"), path.join(root, "pages/_app.tsx"));
    await vi.waitFor(async () => expect(await ownersOf()).toContain("pages/_app.tsx"), {
      timeout: 15000,
      interval: 250,
    });
  }, 60000);
});

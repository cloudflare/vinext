import { afterEach, describe, expect, it } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { collectRouteSizes } from "../packages/vinext/src/build/report-sizes.js";
import { formatBuildReport } from "../packages/vinext/src/build/report.js";
import { SSR_MANIFEST_SHARED_CHUNKS_KEY } from "../packages/vinext/src/utils/manifest-paths.js";

// Next.js 15 also used gzip sizes and deduplicated initial chunks:
// https://github.com/vercel/next.js/blob/v15.5.9/packages/next/src/build/utils.ts

const roots: string[] = [];

function fixture(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-route-sizes-"));
  roots.push(root);
  const clientDir = path.join(root, "dist", "client");
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(clientDir, ...name.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return { root, clientDir };
}

function size(clientDir: string, ...files: string[]) {
  return files.reduce(
    (total, file) => total + gzipSync(fs.readFileSync(path.join(clientDir, file))).byteLength,
    0,
  );
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("collectRouteSizes", () => {
  it("follows static App Router chunks, deduplicates shared code, and excludes lazy imports", () => {
    const { root, clientDir } = fixture({
      "vinext-client-entry-manifest.json": JSON.stringify({
        appBrowserEntry: "assets/browser.js",
        appRouteManifest: "assets/route-manifest.js",
        appClientReferenceChunks: {
          references: { always: 0, page: 1, lazy: 2 },
          modules: [
            { file: "assets/always.js", imports: [], css: [] },
            {
              file: "assets/page-register.js",
              imports: [],
              css: [],
              host: { file: "assets/page-host.js", index: 0 },
            },
            { file: "assets/lazy.js", imports: [], css: [] },
          ],
        },
      }),
      ".vite/vinext-client-reference-routes.json": JSON.stringify({
        references: ["always", "page", "lazy"],
        always: [0],
        files: [[0, 1, 2]],
        routes: { "/": [0] },
        rendered: { "/": [0] },
        staticFiles: [[1]],
        routeless: [],
      }),
      ".vite/manifest.json": JSON.stringify({
        browser: { file: "assets/browser.js", imports: ["framework"] },
        framework: { file: "assets/framework.js" },
        manifest: { file: "assets/route-manifest.js" },
        host: {
          file: "assets/page-host.js",
          imports: ["page-util"],
          dynamicImports: ["lazy"],
        },
        "page-util": { file: "assets/page-util.js", imports: ["framework"] },
        lazy: { file: "assets/lazy.js" },
      }),
      "assets/browser.js": "browser",
      "assets/framework.js": "shared framework",
      "assets/route-manifest.js": "routes",
      "assets/always.js": "global client component",
      "assets/page-register.js": "register page component",
      "assets/page-host.js": "page component",
      "assets/page-util.js": "page utility",
      "assets/lazy.js": "not in the initial load",
    });
    const result = collectRouteSizes({
      root,
      clientDir,
      router: "app",
      routes: [{ pattern: "/" }],
    });

    expect(result?.shared).toBe(
      size(clientDir, "assets/browser.js", "assets/framework.js", "assets/route-manifest.js", "assets/always.js"),
    );
    expect(result?.byRoute.get("/")).toEqual({
      size: size(clientDir, "assets/page-register.js", "assets/page-host.js", "assets/page-util.js"),
      firstLoad:
        size(clientDir, "assets/page-register.js", "assets/page-host.js", "assets/page-util.js") +
        result!.shared,
    });
  });

  it("uses the Pages SSR manifest and gives API routes only the shared baseline", () => {
    const { root, clientDir } = fixture({
      "vinext-client-entry-manifest.json": JSON.stringify({ pagesClientEntry: "assets/runtime.js" }),
      ".vite/manifest.json": JSON.stringify({
        page: { file: "assets/page.js", imports: ["runtime", "util"] },
        app: { file: "assets/app.js", imports: ["vendor"] },
        runtime: { file: "assets/runtime.js", imports: ["vendor"] },
        util: { file: "assets/util.js", imports: ["vendor"] },
        vendor: { file: "assets/vendor.js" },
      }),
      ".vite/ssr-manifest.json": JSON.stringify({
        [SSR_MANIFEST_SHARED_CHUNKS_KEY]: ["assets/runtime.js", "assets/vendor.js"],
        "pages/_app.tsx": ["assets/app.js"],
        "pages/index.tsx": ["assets/page.js", "assets/util.js", "assets/page.css"],
      }),
      "assets/app.js": "custom App",
      "assets/page.js": "page",
      "assets/runtime.js": "runtime",
      "assets/util.js": "utility",
      "assets/vendor.js": "vendor",
      "assets/page.css": "not JavaScript",
    });
    const result = collectRouteSizes({
      root,
      clientDir,
      router: "pages",
      routes: [
        { pattern: "/", filePath: path.join(root, "pages", "index.tsx") },
        { pattern: "/api/hello", filePath: path.join(root, "pages", "api", "hello.ts") },
      ],
    });

    const shared = size(clientDir, "assets/runtime.js", "assets/app.js", "assets/vendor.js");
    expect(result?.shared).toBe(shared);
    expect(result?.byRoute.get("/")).toEqual({
      size: size(clientDir, "assets/page.js", "assets/util.js"),
      firstLoad: size(clientDir, "assets/page.js", "assets/util.js") + shared,
    });
    expect(result?.byRoute.get("/api/hello")).toEqual({ size: 0, firstLoad: shared });
  });

  it("keeps the old report when there is no client manifest", () => {
    const { root, clientDir } = fixture({});
    expect(
      collectRouteSizes({ root, clientDir, router: "pages", routes: [{ pattern: "/" }] }),
    ).toBeUndefined();
  });
});

describe("formatBuildReport sizes", () => {
  it("adds gzip sizes and a shared baseline", () => {
    const out = formatBuildReport(
      [
        { pattern: "/", type: "static", size: 1200, firstLoad: 51200 },
        { pattern: "/api/posts", type: "api", size: 0, firstLoad: 50000 },
      ],
      "app",
      50000,
    );
    for (const text of ["Size", "First Load JS", "1.2 kB", "51.2 kB", "0 B", "50 kB"]) {
      expect(out).toContain(text);
    }
    expect(out).toContain("+ First Load JS shared by all");
  });

  it("keeps the original table when size collection is unavailable", () => {
    const rows = [{ pattern: "/", type: "static" as const, size: 1200, firstLoad: 51200 }];
    expect(formatBuildReport(rows)).not.toContain("First Load JS");
  });
});

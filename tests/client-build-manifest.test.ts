import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  findClientEntryFile,
  findClientEntryFileFromManifest,
  findPagesClientEntryFile,
  findPagesClientEntryFileFromManifest,
  readClientBuildManifest,
} from "../packages/vinext/src/utils/client-build-manifest.js";
import {
  buildNextClientBuildManifestContent,
  buildNextClientSsgManifestContent,
  emitNextClientRuntimeManifests,
  getPagesManifestPage,
} from "../packages/vinext/src/build/next-client-runtime-manifests.js";
import { createValidFileMatcher } from "../packages/vinext/src/routing/file-matcher.js";
import type { ClientRewrites } from "../packages/vinext/src/client/client-rewrites.js";
import {
  findClientEntryFileFromVinextManifest,
  findPagesClientEntryFileFromVinextManifest,
  readClientEntryManifest,
  VINEXT_CLIENT_ENTRY_MANIFEST,
} from "../packages/vinext/src/utils/client-entry-manifest.js";
import { computeClientRuntimeMetadata } from "../packages/vinext/src/utils/client-runtime-metadata.js";
import type {
  HasCondition,
  ResolvedNextConfig,
} from "../packages/vinext/src/config/next-config.js";

describe("client build manifest helpers", () => {
  let tmpDir: string;
  let clientDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-client-build-manifest-"));
    clientDir = path.join(tmpDir, "client");
    await fsp.mkdir(path.join(clientDir, ".vite"), { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("reads Vite manifest entries used for client entry and lazy chunk computation", async () => {
    const manifestPath = path.join(clientDir, ".vite", "manifest.json");
    await fsp.writeFile(
      manifestPath,
      JSON.stringify({
        "pages-client-entry.ts": {
          file: "_next/static/vinext-client-entry-abcd.js",
          isEntry: true,
          imports: ["shared"],
          dynamicImports: ["lazy"],
          css: ["_next/static/client.css"],
          assets: ["_next/static/logo.svg"],
        },
      }),
    );

    const manifest = readClientBuildManifest(manifestPath);

    expect(manifest).toEqual({
      "pages-client-entry.ts": {
        file: "_next/static/vinext-client-entry-abcd.js",
        isEntry: true,
        imports: ["shared"],
        dynamicImports: ["lazy"],
        css: ["_next/static/client.css"],
        assets: ["_next/static/logo.svg"],
      },
    });
  });

  it("finds the client entry from the manifest before scanning disk", () => {
    const entry = findClientEntryFileFromManifest(
      {
        "pages-client-entry.ts": {
          file: "_next/static/vinext-client-entry-abcd.js",
          isEntry: true,
        },
      },
      "/docs/",
    );

    expect(entry).toBe("docs/_next/static/vinext-client-entry-abcd.js");
  });

  it("prefers the marked client entry over other isEntry chunks regardless of order", () => {
    const entry = findClientEntryFileFromManifest(
      {
        "instrumentation-client.ts": {
          file: "_next/static/vinext-instrumentation-client-0001.js",
          isEntry: true,
        },
        "pages-client-entry.ts": {
          file: "_next/static/vinext-client-entry-abcd.js",
          isEntry: true,
        },
      },
      "/",
    );

    expect(entry).toBe("_next/static/vinext-client-entry-abcd.js");
  });

  it("prefers the Pages client entry over the App browser entry in hybrid manifests", () => {
    const entry = findClientEntryFileFromManifest(
      {
        "virtual:vinext-app-browser-entry": {
          file: "_next/static/vinext-app-browser-entry-0001.js",
          isEntry: true,
        },
        "virtual:vinext-client-entry": {
          file: "_next/static/vinext-client-entry-abcd.js",
          isEntry: true,
        },
      },
      "/",
    );

    expect(entry).toBe("_next/static/vinext-client-entry-abcd.js");
  });

  it("finds only the Pages client entry when requested for Pages fallback rendering", () => {
    const manifest = {
      "virtual:vinext-app-browser-entry": {
        file: "_next/static/vinext-app-browser-entry-0001.js",
        isEntry: true,
      },
      "virtual:vinext-client-entry": {
        file: "_next/static/vinext-client-entry-abcd.js",
        isEntry: true,
      },
    };

    expect(findPagesClientEntryFileFromManifest(manifest, "/")).toBe(
      "_next/static/vinext-client-entry-abcd.js",
    );
  });

  it("finds hash-only client entries by manifest source and chunk name", async () => {
    const manifestPath = path.join(clientDir, ".vite", "manifest.json");
    await fsp.writeFile(
      manifestPath,
      JSON.stringify({
        "virtual:vinext-app-browser-entry": {
          file: "_next/static/chunks/Cq1x9Ab2.js",
          name: "index",
          src: "virtual:vinext-app-browser-entry",
          isEntry: true,
        },
        "entry-b": {
          file: "_next/static/chunks/Df3k8Lm0.js",
          name: "vinext-client-entry",
          isEntry: true,
        },
      }),
    );

    const manifest = readClientBuildManifest(manifestPath)!;

    expect(manifest["virtual:vinext-app-browser-entry"]).toMatchObject({
      name: "index",
      src: "virtual:vinext-app-browser-entry",
    });
    expect(findPagesClientEntryFileFromManifest(manifest, "/")).toBe(
      "_next/static/chunks/Df3k8Lm0.js",
    );
    expect(
      findClientEntryFileFromManifest({ app: manifest["virtual:vinext-app-browser-entry"] }, "/"),
    ).toBe("_next/static/chunks/Cq1x9Ab2.js");
  });

  it("prefers any entry's manifest identity over another entry's file name", () => {
    const manifest = {
      "virtual:vinext-app-browser-entry": {
        file: "_next/static/chunks/vinext-client-entry/index-Cq1x9Ab2.js",
        name: "index",
        src: "virtual:vinext-app-browser-entry",
        isEntry: true,
      },
      "virtual:vinext-client-entry": {
        file: "_next/static/chunks/vinext-client-entry/index-Df3k8Lm0.js",
        name: "index",
        src: "virtual:vinext-client-entry",
        isEntry: true,
      },
    };

    expect(findPagesClientEntryFileFromManifest(manifest, "/")).toBe(
      "_next/static/chunks/vinext-client-entry/index-Df3k8Lm0.js",
    );
  });

  it("does not let entries whose names contain a marker shadow vinext's entry", () => {
    const manifest = {
      "src/vinext-client-entry-debug.ts": {
        file: "_next/static/chunks/Ab12Cd34.js",
        name: "vinext-client-entry-debug",
        src: "src/vinext-client-entry-debug.ts",
        isEntry: true,
      },
      "virtual:vinext-client-entry": {
        file: "_next/static/chunks/Df3k8Lm0.js",
        name: "index",
        src: "virtual:vinext-client-entry",
        isEntry: true,
      },
    };

    expect(findPagesClientEntryFileFromManifest(manifest, "/")).toBe(
      "_next/static/chunks/Df3k8Lm0.js",
    );
  });

  it("reads vinext's entry manifest for hashed client entry names", async () => {
    await fsp.writeFile(
      path.join(clientDir, VINEXT_CLIENT_ENTRY_MANIFEST),
      JSON.stringify({
        appBrowserEntry: "_next/static/index-app.js",
        pagesClientEntry: "_next/static/index-pages.js",
      }),
    );

    const manifest = readClientEntryManifest(clientDir);

    expect(findClientEntryFileFromVinextManifest(manifest, "/docs/")).toBe(
      "docs/_next/static/index-pages.js",
    );
    expect(findPagesClientEntryFileFromVinextManifest(manifest, "/")).toBe(
      "_next/static/index-pages.js",
    );
  });

  it("falls back to the on-disk assets directory when the manifest has no entry", async () => {
    const assetsSubdir = "_next/static";
    await fsp.mkdir(path.join(clientDir, assetsSubdir), { recursive: true });
    await fsp.writeFile(path.join(clientDir, assetsSubdir, "shared.js"), "");
    await fsp.writeFile(path.join(clientDir, assetsSubdir, "vinext-client-entry-1234.js"), "");

    const entry = findClientEntryFile({
      buildManifest: {},
      clientDir,
      assetsSubdir,
      assetBase: "/docs/",
    });

    expect(entry).toBe("docs/_next/static/vinext-client-entry-1234.js");
  });

  it("uses the asset-prefix assets subdirectory for fallback entry lookup", async () => {
    const assetsSubdir = "cdn/_next/static";
    await fsp.mkdir(path.join(clientDir, assetsSubdir), { recursive: true });
    await fsp.writeFile(path.join(clientDir, assetsSubdir, "vinext-client-entry-5678.js"), "");

    const entry = findClientEntryFile({
      clientDir,
      assetsSubdir,
      assetBase: "/",
    });

    expect(entry).toBe("cdn/_next/static/vinext-client-entry-5678.js");
  });

  it("emits Next.js runtime manifests under the configured assets directory and build ID", async () => {
    emitNextClientRuntimeManifests({
      clientDir,
      assetsSubdir: "base/_next/static",
      buildId: "build-123",
      rewrites: {
        beforeFiles: [
          {
            source: "/header",
            destination: "/emitted-header-target-canary",
            has: [{ type: "header", key: "x-origin-auth", value: "emitted-header-secret-canary" }],
          },
        ],
        afterFiles: [
          {
            source: "/external",
            destination: "//example.com/emitted-protocol-relative-canary",
          },
        ],
        fallback: [],
      },
      pages: ["/hello"],
    });

    const buildManifest = await fsp.readFile(
      path.join(clientDir, "base", "_next", "static", "build-123", "_buildManifest.js"),
      "utf-8",
    );
    expect(buildManifest).toContain("self.__BUILD_MANIFEST = ");
    expect(buildManifest).toContain("__BUILD_MANIFEST_CB");
    expect(buildManifest).toContain('"requiresServerEvaluation":true');
    expect(buildManifest).toContain('"sortedPages":["/_app","/_error","/hello"]');
    expect(buildManifest).not.toContain("emitted-header-target-canary");
    expect(buildManifest).not.toContain("emitted-header-secret-canary");
    expect(buildManifest).not.toContain("emitted-protocol-relative-canary");

    const ssgManifest = await fsp.readFile(
      path.join(clientDir, "base", "_next", "static", "build-123", "_ssgManifest.js"),
      "utf-8",
    );
    expect(ssgManifest).toBe(buildNextClientSsgManifestContent());
  });

  it("publishes only client-safe rewrites in the Next.js runtime build manifest", () => {
    const rewrites: ResolvedNextConfig["rewrites"] = {
      beforeFiles: [
        {
          source: "/query/:path*",
          destination: "/rewritten/:path*",
          has: [{ type: "query", key: "preview", value: "1" }],
        },
        {
          source: "/header",
          destination: "/header-target-canary",
          has: [{ type: "header", key: "x-origin-auth", value: "header-secret-canary" }],
        },
        {
          source: "/host",
          destination: "/host-target",
          has: [{ type: "host", key: "host", value: "example.com" }],
        },
      ],
      afterFiles: [
        {
          source: "/cookie",
          destination: "/cookie-target-canary",
          has: [{ type: "cookie", key: "internal-access", value: "cookie-secret-canary" }],
        },
        {
          source: "/external",
          destination: "//example.com/protocol-relative-destination-canary",
        },
        {
          source: "/future-condition",
          destination: "/future-target-canary",
          has: [
            {
              type: "future-condition",
              key: "future-key",
              value: "future-secret-canary",
            } as unknown as HasCondition,
          ],
        },
      ],
      fallback: [
        {
          source: "/only-without-cookie",
          destination: "/target",
          missing: [{ type: "cookie", key: "seen" }],
        },
      ],
    };
    const content = buildNextClientBuildManifestContent(rewrites, []);

    const serializedManifest = content.slice(
      "self.__BUILD_MANIFEST = ".length,
      content.indexOf(";self.__BUILD_MANIFEST_CB"),
    );
    const manifest = JSON.parse(serializedManifest) as {
      __rewrites: ClientRewrites;
      sortedPages: string[];
    };

    expect(manifest).toEqual({
      __rewrites: {
        beforeFiles: [
          {
            source: "/query/:path*",
            destination: "/rewritten/:path*",
            has: [{ type: "query", key: "preview", value: "1" }],
          },
          { source: "/header", requiresServerEvaluation: true },
          {
            source: "/host",
            destination: "/host-target",
            has: [{ type: "host", key: "host", value: "example.com" }],
          },
        ],
        afterFiles: [
          { source: "/cookie", requiresServerEvaluation: true },
          { source: "/external", requiresServerEvaluation: true },
          { source: "/future-condition", requiresServerEvaluation: true },
        ],
        fallback: [{ source: "/only-without-cookie", requiresServerEvaluation: true }],
      },
      sortedPages: ["/_app", "/_error"],
    });
    expect(content).not.toContain("header-target-canary");
    expect(content).not.toContain("header-secret-canary");
    expect(content).not.toContain("cookie-target-canary");
    expect(content).not.toContain("cookie-secret-canary");
    expect(content).not.toContain("protocol-relative-destination-canary");
    expect(content).not.toContain("future-target-canary");
    expect(content).not.toContain("future-secret-canary");
    expect(content).not.toContain('"missing"');
  });

  // Next.js lists every `pages/` page and API route plus `/_app` and `/_error`
  // in `getSortedRoutes` order, from packages/next/src/shared/lib/turbopack/manifest-loader.ts
  // (`writeClientBuildManifest`). App Router-only builds still list `/_app` and `/_error`.
  it("lists Pages routes in Next.js route-priority order in the runtime build manifest", () => {
    const readSortedPages = (content: string): string[] =>
      (
        JSON.parse(
          content.slice(
            "self.__BUILD_MANIFEST = ".length,
            content.indexOf(";self.__BUILD_MANIFEST_CB"),
          ),
        ) as { sortedPages: string[] }
      ).sortedPages;
    const noRewrites = { beforeFiles: [], afterFiles: [], fallback: [] };

    expect(
      readSortedPages(
        buildNextClientBuildManifestContent(noRewrites, [
          "/hello",
          "/[slug]",
          "/",
          "/blog/[...rest]",
          "/404",
          "/500",
          "/api/[id]",
          "/api/x",
        ]),
      ),
    ).toEqual([
      "/",
      "/404",
      "/500",
      "/_app",
      "/_error",
      "/api/x",
      "/api/[id]",
      "/blog/[...rest]",
      "/hello",
      "/[slug]",
    ]);
    expect(readSortedPages(buildNextClientBuildManifestContent(noRewrites, []))).toEqual([
      "/_app",
      "/_error",
    ]);
  });

  // Ported from Next.js: packages/next/src/build/route-discovery.ts (`getPageFromPath`).
  // Real Next.js 16 lists `pages/caf%C3%A9.js` as "/caf%C3%A9" (no decoding).
  it("derives Next.js page keys from raw pages/ file paths", () => {
    const pagesDir = path.join(tmpDir, "pages");
    const matcher = createValidFileMatcher(["page.tsx", "tsx", "ts"]);
    const pageFor = (...segments: string[]) =>
      getPagesManifestPage(pagesDir, path.join(pagesDir, ...segments), matcher);

    expect(pageFor("index.tsx")).toBe("/");
    expect(pageFor("index", "index.tsx")).toBe("/index");
    expect(pageFor("blog", "index.page.tsx")).toBe("/blog");
    expect(pageFor("posts", "[id].tsx")).toBe("/posts/[id]");
    expect(pageFor("docs", "[[...slug]].tsx")).toBe("/docs/[[...slug]]");
    expect(pageFor("api", "users", "[uid].ts")).toBe("/api/users/[uid]");
    expect(pageFor("caf%C3%A9.tsx")).toBe("/caf%C3%A9");
    expect(pageFor("a b.tsx")).toBe("/a b");
  });

  it("prefers the Pages client entry over the App browser entry in on-disk fallback lookup", async () => {
    const assetsSubdir = "_next/static";
    await fsp.mkdir(path.join(clientDir, assetsSubdir), { recursive: true });
    await fsp.writeFile(path.join(clientDir, assetsSubdir, "vinext-app-browser-entry-1234.js"), "");
    await fsp.writeFile(path.join(clientDir, assetsSubdir, "vinext-client-entry-5678.js"), "");

    const entry = findClientEntryFile({
      clientDir,
      assetsSubdir,
      assetBase: "/",
    });

    expect(entry).toBe("_next/static/vinext-client-entry-5678.js");
  });

  it("does not return the App browser entry for Pages fallback lookup", async () => {
    const assetsSubdir = "_next/static";
    await fsp.mkdir(path.join(clientDir, assetsSubdir), { recursive: true });
    await fsp.writeFile(path.join(clientDir, assetsSubdir, "vinext-app-browser-entry-1234.js"), "");

    const entry = findPagesClientEntryFile({
      clientDir,
      assetsSubdir,
      assetBase: "/",
    });

    expect(entry).toBeUndefined();
  });
});

describe("computeClientRuntimeMetadata", () => {
  let tmpDir: string;
  let clientDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-client-runtime-metadata-"));
    clientDir = path.join(tmpDir, "client");
    await fsp.mkdir(path.join(clientDir, ".vite"), { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  const baseManifest = {
    "entry.js": {
      file: "_next/static/entry-abc123.js",
      isEntry: true,
      imports: ["shared.js"],
      dynamicImports: ["LazyComponent"],
    },
    "shared.js": {
      file: "_next/static/shared-def456.js",
    },
    LazyComponent: {
      file: "_next/static/lazy-ghi789.js",
      isDynamicEntry: true,
      css: ["_next/static/lazy-jkl012.css"],
    },
  };

  const expectedCssGraph = (prefix = "") => ({
    "entry.js": { imports: ["shared.js"] },
    LazyComponent: { css: [`${prefix}_next/static/lazy-jkl012.css`] },
  });

  it("returns empty metadata when no manifest exists", () => {
    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "",
    });
    expect(result).toEqual({});
  });

  it("returns empty metadata when manifest is malformed", async () => {
    await fsp.writeFile(path.join(clientDir, ".vite", "manifest.json"), "not json");
    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "",
    });
    expect(result).toEqual({});
  });

  it("computes client entry, lazy chunks, and dynamic preloads without base path or asset prefix", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify(baseManifest),
    );
    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "",
      includeClientEntry: true,
    });
    expect(result).toEqual({
      clientEntryFile: "_next/static/entry-abc123.js",
      cssGraph: expectedCssGraph(),
      lazyChunks: ["_next/static/lazy-ghi789.js"],
      dynamicPreloads: {
        LazyComponent: ["_next/static/lazy-ghi789.js", "_next/static/lazy-jkl012.css"],
      },
    });
  });

  // The build wrote `?dpl=` into every import between its chunks, so each chunk
  // URL the server names carries it too, or the browser loads that chunk under
  // two URLs (#3437). Manifest key-spaces (lazyChunks) stay unversioned.
  it("versions the chunk URLs it names with the deployment id the client build used", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        "routes.js": { file: "_next/static/routes-mno345.js" },
      }),
    );
    await fsp.writeFile(
      path.join(clientDir, VINEXT_CLIENT_ENTRY_MANIFEST),
      JSON.stringify({
        appBrowserEntry: "_next/static/entry-abc123.js",
        appRouteManifest: "_next/static/routes-mno345.js",
        deploymentId: "dpl_123",
      }),
    );
    const result = computeClientRuntimeMetadata({ clientDir, assetBase: "/", assetPrefix: "" });

    expect(result.appRouteManifestModule).toBe("/_next/static/routes-mno345.js?dpl=dpl_123");
    for (const url of [
      ...(result.appBootstrapPreinitModules ?? []),
      ...(result.appBootstrapPreloadModules ?? []),
    ]) {
      expect(url).toMatch(/\.js\?dpl=dpl_123$/);
    }
    expect(result.dynamicPreloads).toEqual({
      LazyComponent: ["_next/static/lazy-ghi789.js?dpl=dpl_123", "_next/static/lazy-jkl012.css"],
    });
    expect(result.lazyChunks).toEqual(["_next/static/lazy-ghi789.js"]);
  });

  it("collects shared Pages chunks by chunk name for hash-only file names", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify({
        "virtual:vinext-client-entry": {
          file: "_next/static/chunks/Df3k8Lm0.js",
          name: "vinext-client-entry",
          src: "virtual:vinext-client-entry",
          isEntry: true,
          imports: ["_framework.js", "_vinext.js"],
        },
        "_framework.js": { file: "_next/static/chunks/Fr4m3w0k.js", name: "framework" },
        "_vinext.js": {
          file: "_next/static/chunks/V1n3xt00.js",
          name: "vinext",
          css: ["_next/static/css/V1n3xt00.css"],
        },
        "pages/about.tsx": { file: "_next/static/chunks/Ab0ut000.js", name: "about" },
      }),
    );

    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/docs/",
      assetPrefix: "",
      includeClientEntry: "pages-client-entry",
    });

    expect(result.clientEntryFile).toBe("docs/_next/static/chunks/Df3k8Lm0.js");
    expect(result.sharedChunks).toEqual([
      "docs/_next/static/chunks/Df3k8Lm0.js",
      "docs/_next/static/chunks/Fr4m3w0k.js",
      "docs/_next/static/chunks/V1n3xt00.js",
    ]);
  });

  it("collects the Pages client entry's whole static import graph as shared chunks", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify({
        "virtual:vinext-client-entry": {
          file: "_next/static/chunks/entry.js",
          src: "virtual:vinext-client-entry",
          isEntry: true,
          imports: ["_runtime.js"],
          dynamicImports: ["pages/about.tsx"],
        },
        "_runtime.js": {
          file: "_next/static/chunks/runtime.js",
          name: "rolldown-runtime",
          imports: ["_helpers.js"],
        },
        "_helpers.js": { file: "_next/static/chunks/helpers.js" },
        "pages/about.tsx": { file: "_next/static/chunks/about.js", isDynamicEntry: true },
      }),
    );

    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "",
      includeClientEntry: "pages-client-entry",
    });

    expect(result.sharedChunks).toEqual([
      "_next/static/chunks/runtime.js",
      "_next/static/chunks/helpers.js",
    ]);
  });

  it("computes App Router bootstrap module preinitialization from the browser entry imports", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify({
        "virtual:vinext-app-browser-entry": {
          file: "_next/static/app-entry.js",
          isEntry: true,
          imports: ["shared.js", "runtime.js"],
        },
        "shared.js": {
          file: "_next/static/shared.js",
          imports: ["runtime.js", "styles.css"],
        },
        "runtime.js": {
          file: "_next/static/runtime.js",
        },
        "styles.css": {
          file: "_next/static/styles.css",
        },
      }),
    );
    await fsp.writeFile(
      path.join(clientDir, "vinext-client-entry-manifest.json"),
      JSON.stringify({ appBrowserEntry: "_next/static/app-entry.js" }),
    );

    expect(
      computeClientRuntimeMetadata({
        clientDir,
        assetBase: "/docs/",
        assetPrefix: "https://cdn.example.com/assets",
      }).appBootstrapPreinitModules,
    ).toEqual([
      "https://cdn.example.com/assets/_next/static/shared.js",
      "https://cdn.example.com/assets/_next/static/runtime.js",
    ]);

    expect(
      computeClientRuntimeMetadata({
        clientDir,
        assetBase: "/",
        assetPrefix: "",
      }).appBootstrapPreinitModules,
    ).toEqual(["/_next/static/shared.js", "/_next/static/runtime.js"]);
    expect(
      computeClientRuntimeMetadata({
        clientDir,
        assetBase: "/docs/",
        assetPrefix: "",
      }).appBootstrapPreinitModules,
    ).toEqual(["/docs/_next/static/shared.js", "/docs/_next/static/runtime.js"]);
    expect(
      computeClientRuntimeMetadata({
        clientDir,
        assetBase: "/docs/",
        assetPrefix: "/cdn",
      }).appBootstrapPreinitModules,
    ).toEqual(["/cdn/_next/static/shared.js", "/cdn/_next/static/runtime.js"]);
  });

  it("preloads rather than preinitializes chunks that would start App Router hydration", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify({
        "virtual:vinext-app-browser-entry": {
          file: "_next/static/app-entry.js",
          isEntry: true,
          imports: ["polyfill.js", "wrapper.js", "cycle-a.js"],
        },
        "polyfill.js": { file: "_next/static/polyfill.js" },
        "wrapper.js": { file: "_next/static/wrapper.js", imports: ["vendor.js"] },
        "vendor.js": { file: "_next/static/vendor.js", imports: ["polyfill.js"] },
        "cycle-a.js": { file: "_next/static/cycle-a.js", imports: ["cycle-b.js"] },
        "cycle-b.js": { file: "_next/static/cycle-b.js", imports: ["cycle-a.js"] },
      }),
    );
    await fsp.writeFile(
      path.join(clientDir, "vinext-client-entry-manifest.json"),
      JSON.stringify({
        appBrowserEntry: "_next/static/app-entry.js",
        appBrowserRuntime: "_next/static/vendor.js",
      }),
    );

    const metadata = computeClientRuntimeMetadata({ clientDir, assetBase: "/", assetPrefix: "" });
    expect(metadata.appBootstrapPreinitModules).toEqual([
      "/_next/static/polyfill.js",
      "/_next/static/cycle-a.js",
      "/_next/static/cycle-b.js",
    ]);
    expect(metadata.appBootstrapPreloadModules).toEqual([
      "/_next/static/wrapper.js",
      "/_next/static/vendor.js",
    ]);
  });

  it("finds the App Router RouteManifest chunk, with the asset prefix", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify({
        "virtual:vinext-app-browser-entry": {
          file: "_next/static/app-entry.js",
          isEntry: true,
          dynamicImports: ["virtual:vinext-app-route-manifest"],
        },
        "virtual:vinext-app-route-manifest": {
          file: "_next/static/route-manifest.js",
          isDynamicEntry: true,
        },
      }),
    );
    await fsp.writeFile(
      path.join(clientDir, "vinext-client-entry-manifest.json"),
      JSON.stringify({
        appBrowserEntry: "_next/static/app-entry.js",
        appRouteManifest: "_next/static/route-manifest.js",
      }),
    );

    const routeManifestModule = (assetBase: string, assetPrefix: string) =>
      computeClientRuntimeMetadata({ clientDir, assetBase, assetPrefix }).appRouteManifestModule;
    expect(routeManifestModule("/", "")).toBe("/_next/static/route-manifest.js");
    expect(routeManifestModule("/docs/", "")).toBe("/docs/_next/static/route-manifest.js");
    expect(routeManifestModule("/docs/", "https://cdn.example.com/assets")).toBe(
      "https://cdn.example.com/assets/_next/static/route-manifest.js",
    );
  });

  it("hashes the App Router bootstrap chunks for experimental.sri, keyed by served URL", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify({
        "virtual:vinext-app-browser-entry": {
          file: "_next/static/app-entry.js",
          isEntry: true,
          imports: ["shared.js", "vendor.js"],
          dynamicImports: ["virtual:vinext-app-route-manifest", "lazy.js"],
        },
        "shared.js": { file: "_next/static/shared.js" },
        "vendor.js": { file: "_next/static/vendor.js" },
        "virtual:vinext-app-route-manifest": {
          file: "_next/static/route-manifest.js",
          isDynamicEntry: true,
        },
        "lazy.js": { file: "_next/static/lazy.js", isDynamicEntry: true },
      }),
    );
    await fsp.writeFile(
      path.join(clientDir, "vinext-client-entry-manifest.json"),
      JSON.stringify({
        appBrowserEntry: "_next/static/app-entry.js",
        // Preloaded rather than preinitialized, and hashed all the same.
        appBrowserRuntime: "_next/static/vendor.js",
        appRouteManifest: "_next/static/route-manifest.js",
      }),
    );
    await fsp.mkdir(path.join(clientDir, "_next/static"), { recursive: true });
    for (const name of ["app-entry", "shared", "vendor", "route-manifest", "lazy"]) {
      await fsp.writeFile(path.join(clientDir, `_next/static/${name}.js`), `// ${name}\n`);
    }
    const hash = (algorithm: string, name: string) =>
      `${algorithm}-` + createHash(algorithm).update(`// ${name}\n`).digest("base64");

    // Off by default: no hashes, and no key in the client assets module.
    expect(
      computeClientRuntimeMetadata({ clientDir, assetBase: "/", assetPrefix: "" }).integrity,
    ).toBeUndefined();

    const metadata = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "",
      sriAlgorithm: "sha256",
    });
    expect(metadata.appBootstrapPreinitModules).toEqual(["/_next/static/shared.js"]);
    expect(metadata.appBootstrapPreloadModules).toEqual(["/_next/static/vendor.js"]);
    // The lazy chunk, which the client runtime loads later, is not hashed.
    expect(metadata.integrity).toEqual({
      "/_next/static/app-entry.js": hash("sha256", "app-entry"),
      "/_next/static/shared.js": hash("sha256", "shared"),
      "/_next/static/vendor.js": hash("sha256", "vendor"),
      "/_next/static/route-manifest.js": hash("sha256", "route-manifest"),
    });

    expect(
      computeClientRuntimeMetadata({
        clientDir,
        assetBase: "/",
        assetPrefix: "https://cdn.example.com",
        sriAlgorithm: "sha384",
      }).integrity,
    ).toEqual({
      "https://cdn.example.com/_next/static/app-entry.js": hash("sha384", "app-entry"),
      "https://cdn.example.com/_next/static/shared.js": hash("sha384", "shared"),
      "https://cdn.example.com/_next/static/vendor.js": hash("sha384", "vendor"),
      "https://cdn.example.com/_next/static/route-manifest.js": hash("sha384", "route-manifest"),
    });
  });

  it("finds the App Router client reference chunks, with the asset prefix", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify({
        "virtual:vinext-app-browser-entry": {
          file: "_next/static/app-entry.js",
          isEntry: true,
        },
      }),
    );
    await fsp.writeFile(
      path.join(clientDir, "vinext-client-entry-manifest.json"),
      JSON.stringify({
        appBrowserEntry: "_next/static/app-entry.js",
        appClientReferenceChunks: {
          references: { aaa: 0, bbb: 1 },
          modules: [
            {
              file: "_next/static/m.js",
              imports: ["_next/static/d.js"],
              css: ["_next/static/a.css"],
            },
            {
              file: "_next/static/m.js",
              imports: [],
              css: [],
              host: { file: "_next/static/h.js", index: 2 },
            },
          ],
        },
      }),
    );

    const referenceChunks = (assetBase: string, assetPrefix: string) =>
      computeClientRuntimeMetadata({ clientDir, assetBase, assetPrefix }).appClientReferenceChunks;
    expect(referenceChunks("/", "")).toEqual({
      references: { aaa: 0, bbb: 1 },
      modules: [
        {
          file: "/_next/static/m.js",
          imports: ["/_next/static/d.js"],
          css: ["/_next/static/a.css"],
        },
        {
          file: "/_next/static/m.js",
          imports: [],
          css: [],
          host: { file: "/_next/static/h.js", index: 2 },
        },
      ],
    });
    expect(referenceChunks("/docs/", "/cdn")!.modules[1]!.host).toEqual({
      file: "/cdn/_next/static/h.js",
      index: 2,
    });
    expect(referenceChunks("/docs/", "")!.modules[0]!.file).toBe("/docs/_next/static/m.js");
    expect(referenceChunks("/docs/", "/cdn")!.modules[0]!.imports).toEqual([
      "/cdn/_next/static/d.js",
    ]);
    expect(referenceChunks("/docs/", "https://cdn.example.com/assets")!.modules[0]!.css).toEqual([
      "https://cdn.example.com/assets/_next/static/a.css",
    ]);
  });

  it("finds the client reference chunks without a Vite build manifest", async () => {
    await fsp.rm(path.join(clientDir, ".vite", "manifest.json"), { force: true });
    await fsp.writeFile(
      path.join(clientDir, "vinext-client-entry-manifest.json"),
      JSON.stringify({
        appBrowserEntry: "_next/static/app-entry.js",
        appClientReferenceChunks: {
          references: { aaa: 0 },
          modules: [{ file: "_next/static/m.js", imports: [], css: [] }],
        },
      }),
    );

    expect(
      computeClientRuntimeMetadata({ clientDir, assetBase: "/", assetPrefix: "" })
        .appClientReferenceChunks?.modules[0]!.file,
    ).toBe("/_next/static/m.js");
  });

  it("applies base path to all paths", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify(baseManifest),
    );
    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/docs/",
      assetPrefix: "",
      includeClientEntry: true,
    });
    expect(result).toEqual({
      clientEntryFile: "docs/_next/static/entry-abc123.js",
      cssGraph: expectedCssGraph("docs/"),
      lazyChunks: ["docs/_next/static/lazy-ghi789.js"],
      dynamicPreloads: {
        LazyComponent: ["docs/_next/static/lazy-ghi789.js", "docs/_next/static/lazy-jkl012.css"],
      },
    });
  });

  it("applies path-based asset prefix", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify(baseManifest),
    );
    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "/cdn",
      includeClientEntry: true,
    });
    // lazyChunks stay base-only (SSR-manifest key-space for the modulepreload
    // exclusion); only dynamicPreloads get the assetPrefix.
    expect(result).toEqual({
      clientEntryFile: "_next/static/entry-abc123.js",
      cssGraph: expectedCssGraph(),
      lazyChunks: ["_next/static/lazy-ghi789.js"],
      dynamicPreloads: {
        LazyComponent: ["cdn/_next/static/lazy-ghi789.js", "cdn/_next/static/lazy-jkl012.css"],
      },
    });
  });

  it("applies absolute URL asset prefix", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify(baseManifest),
    );
    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "https://cdn.example.com/assets",
      includeClientEntry: true,
    });
    // lazyChunks must NOT take an absolute-URL prefix — the Pages Router
    // modulepreload-exclusion compares them against base-relative SSR-manifest
    // values, so an absolute URL here would leak lazy chunks into modulepreload.
    // Only dynamicPreloads (real <link> hrefs) get the absolute prefix.
    expect(result).toEqual({
      clientEntryFile: "_next/static/entry-abc123.js",
      cssGraph: expectedCssGraph(),
      lazyChunks: ["_next/static/lazy-ghi789.js"],
      dynamicPreloads: {
        LazyComponent: [
          "https://cdn.example.com/assets/_next/static/lazy-ghi789.js",
          "https://cdn.example.com/assets/_next/static/lazy-jkl012.css",
        ],
      },
    });
  });

  it("does not double-prefix when manifest already has asset-prefix paths", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify({
        "entry.js": {
          file: "cdn/_next/static/entry-abc123.js",
          isEntry: true,
          imports: ["shared.js"],
          dynamicImports: ["LazyComponent"],
        },
        "shared.js": {
          file: "cdn/_next/static/shared-def456.js",
        },
        LazyComponent: {
          file: "cdn/_next/static/lazy-ghi789.js",
          isDynamicEntry: true,
          css: ["cdn/_next/static/lazy-jkl012.css"],
        },
      }),
    );
    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "/cdn",
      includeClientEntry: true,
    });
    expect(result).toEqual({
      clientEntryFile: "cdn/_next/static/entry-abc123.js",
      cssGraph: expectedCssGraph("cdn/"),
      lazyChunks: ["cdn/_next/static/lazy-ghi789.js"],
      dynamicPreloads: {
        LazyComponent: ["cdn/_next/static/lazy-ghi789.js", "cdn/_next/static/lazy-jkl012.css"],
      },
    });
  });

  it("omits client entry when includeClientEntry is false", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify(baseManifest),
    );
    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "",
      includeClientEntry: false,
    });
    expect(result.clientEntryFile).toBeUndefined();
    expect(result.lazyChunks).toBeDefined();
    expect(result.dynamicPreloads).toBeDefined();
  });

  it("falls back to on-disk client entry scan when manifest has no entry", async () => {
    await fsp.mkdir(path.join(clientDir, "_next", "static"), { recursive: true });
    await fsp.writeFile(path.join(clientDir, "_next", "static", "vinext-client-entry-abcd.js"), "");
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify({
        "lazy-chunk.js": {
          file: "_next/static/lazy-1234.js",
          isDynamicEntry: true,
        },
      }),
    );
    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "",
      includeClientEntry: true,
    });
    expect(result.clientEntryFile).toBe("_next/static/vinext-client-entry-abcd.js");
    expect(result.lazyChunks).toBeDefined();
  });

  it("falls back to on-disk client entry under _next/static/chunks/ (real build layout)", async () => {
    // The real build emits client JS under `_next/static/chunks/`
    // (createClientFileNameConfig), so the on-disk fallback must recurse into it.
    // A flat scan of `_next/static` would miss the entry entirely.
    await fsp.mkdir(path.join(clientDir, "_next", "static", "chunks"), { recursive: true });
    await fsp.writeFile(
      path.join(clientDir, "_next", "static", "chunks", "vinext-client-entry-abcd.js"),
      "",
    );
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify({
        "lazy-chunk.js": {
          file: "_next/static/chunks/lazy-1234.js",
          isDynamicEntry: true,
        },
      }),
    );
    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "",
      includeClientEntry: true,
    });
    expect(result.clientEntryFile).toBe("_next/static/chunks/vinext-client-entry-abcd.js");
  });

  it("normalises lazy chunks (basePath only) and dynamic preloads (assetPrefix) into distinct key-spaces", async () => {
    await fsp.writeFile(
      path.join(clientDir, ".vite", "manifest.json"),
      JSON.stringify(baseManifest),
    );
    const result = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/docs/",
      assetPrefix: "/cdn",
      includeClientEntry: true,
    });
    // Regression guard for the absolute/path assetPrefix lazy-chunk leak: the two
    // consumers expect DIFFERENT key-spaces, so the same source chunk is
    // normalised differently. lazyChunks keep the SSR-manifest key-space
    // (basePath only) so the Pages Router modulepreload-exclusion membership test
    // matches; dynamicPreloads get the full assetPrefix because they render real
    // <link> hrefs.
    expect(result.lazyChunks).toEqual(["docs/_next/static/lazy-ghi789.js"]);
    expect(result.dynamicPreloads!.LazyComponent).toContain("cdn/_next/static/lazy-ghi789.js");
    expect(result.dynamicPreloads!.LazyComponent).not.toContain("docs/_next/static/lazy-ghi789.js");
  });
});

import { describe, it, expect, afterEach } from "vite-plus/test";
import {
  collectAssetTags,
  resolveClientModuleUrl,
  resolveSsrManifest,
  getManifestFilesForModule,
} from "../packages/vinext/src/server/pages-asset-tags.js";
import { setPagesClientAssets } from "../packages/vinext/src/server/pages-client-assets.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeManifest(entries: Record<string, string[]>): Record<string, string[]> {
  return entries;
}

// ---------------------------------------------------------------------------
// resolveSsrManifest
// ---------------------------------------------------------------------------

describe("resolveSsrManifest", () => {
  it("returns the provided manifest when non-empty", () => {
    const m = makeManifest({ "page.js": ["chunk.js"] });
    expect(resolveSsrManifest(m)).toBe(m);
  });

  it("falls back to registered runtime assets when manifest is null", () => {
    const registered = makeManifest({ "a.js": ["b.js"] });
    setPagesClientAssets({ ssrManifest: registered });
    expect(resolveSsrManifest(null)).toBe(registered);
  });

  it("falls back to registered runtime assets when manifest is empty", () => {
    const registered = makeManifest({ "a.js": ["b.js"] });
    setPagesClientAssets({ ssrManifest: registered });
    expect(resolveSsrManifest({})).toBe(registered);
  });

  it("returns null when both manifest and runtime assets are absent", () => {
    setPagesClientAssets(undefined);
    expect(resolveSsrManifest(null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// getManifestFilesForModule
// ---------------------------------------------------------------------------

describe("getManifestFilesForModule", () => {
  it("returns exact match", () => {
    const m = { "pages/about.tsx": ["about.js"] };
    expect(getManifestFilesForModule(m, "pages/about.tsx")).toEqual(["about.js"]);
  });

  it("returns suffix match when exact key absent", () => {
    const m = { "about.tsx": ["about.js"] };
    expect(getManifestFilesForModule(m, "/project/pages/about.tsx")).toEqual(["about.js"]);
  });

  it("returns null for unknown module", () => {
    const m = { "about.tsx": ["about.js"] };
    expect(getManifestFilesForModule(m, "missing.tsx")).toBeNull();
  });

  it("returns null when manifest is null", () => {
    expect(getManifestFilesForModule(null, "page.tsx")).toBeNull();
  });

  it("returns null when moduleId is null", () => {
    const m = { "about.tsx": ["about.js"] };
    expect(getManifestFilesForModule(m, null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// resolveClientModuleUrl
// ---------------------------------------------------------------------------

describe("resolveClientModuleUrl", () => {
  it("returns the first .js file with leading slash", () => {
    const m = makeManifest({ "page.tsx": ["page.css", "page.js"] });
    expect(resolveClientModuleUrl(m, "page.tsx")).toBe("/page.js");
  });

  it("normalizes missing leading slash", () => {
    const m = makeManifest({ "page.tsx": ["chunk.js"] });
    expect(resolveClientModuleUrl(m, "page.tsx")).toBe("/chunk.js");
  });

  it("keeps existing leading slash as-is", () => {
    const m = makeManifest({ "page.tsx": ["/static/chunk.js"] });
    expect(resolveClientModuleUrl(m, "page.tsx")).toBe("/static/chunk.js");
  });

  it("returns undefined when module not found", () => {
    const m = makeManifest({ "page.tsx": ["page.js"] });
    expect(resolveClientModuleUrl(m, "missing.tsx")).toBeUndefined();
  });

  it("returns undefined when only css files", () => {
    const m = makeManifest({ "page.tsx": ["style.css"] });
    expect(resolveClientModuleUrl(m, "page.tsx")).toBeUndefined();
  });

  it("preserves native ESM identity for client module URLs", () => {
    const m = makeManifest({ "page.tsx": ["page.js"] });
    expect(resolveClientModuleUrl(m, "page.tsx", "", "", "dpl_123")).toBe("/page.js");
  });
});

// ---------------------------------------------------------------------------
// collectAssetTags — helpers
// ---------------------------------------------------------------------------

function parseTags(html: string): string[] {
  return html ? html.split("\n  ").filter(Boolean) : [];
}

// ---------------------------------------------------------------------------
// collectAssetTags — basic JS/CSS injection
// ---------------------------------------------------------------------------

describe("collectAssetTags", () => {
  afterEach(() => {
    setPagesClientAssets(undefined);
  });

  it("emits stylesheet link for css files", () => {
    const manifest = makeManifest({ "page.tsx": ["style.css"] });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
    });
    expect(result).toContain('<link rel="stylesheet"');
    expect(result).toContain('href="/style.css"');
  });

  // Ported from Next.js: test/production/deployment-id-handling/deployment-id-handling.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/production/deployment-id-handling/deployment-id-handling.test.ts
  it("keeps JavaScript unqueried while tagging managed stylesheets", () => {
    const result = collectAssetTags({
      manifest: makeManifest({ "page.tsx": ["style.css", "page.js"] }),
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
      deploymentId: "dpl_123",
    });

    expect(result).toContain('href="/style.css?dpl=dpl_123"');
    expect(result).toContain('href="/page.js"');
    expect(result).toContain('src="/page.js"');
    expect(result).not.toContain("page.js?dpl=");
  });

  it("leaves stylesheets unqueried when stylesheet versioning is off (Vite < 8.3.2)", () => {
    const result = collectAssetTags({
      manifest: makeManifest({ "page.tsx": ["style.css", "page.js"] }),
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
      deploymentId: "dpl_123",
      versionStylesheets: false,
    });

    expect(result).toContain('href="/style.css"');
    expect(result).not.toContain("?dpl=");
  });

  it("emits modulepreload + script for js files", () => {
    const manifest = makeManifest({ "page.tsx": ["page.js"] });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
    });
    expect(result).toContain('<link rel="modulepreload"');
    expect(result).toContain('<script type="module"');
    expect(result).toContain('src="/page.js"');
  });

  it("applies configured crossOrigin to scripts and modulepreloads", () => {
    const manifest = makeManifest({ "page.tsx": ["page.js"] });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
      crossOrigin: "anonymous",
    });
    expect(result).toContain(
      '<link rel="modulepreload" href="/page.js" crossorigin="anonymous" />',
    );
    expect(result).toContain('src="/page.js" crossorigin="anonymous"></script>');
  });

  it("adds defer attribute when disableOptimizedLoading is false", () => {
    const manifest = makeManifest({ "page.tsx": ["page.js"] });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: false,
    });
    expect(result).toContain(" defer");
  });

  it("omits defer attribute when disableOptimizedLoading is true", () => {
    const manifest = makeManifest({ "page.tsx": ["page.js"] });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
    });
    expect(result).not.toContain(" defer");
  });

  it("deduplicates shared chunks across multiple module IDs", () => {
    const manifest = makeManifest({
      "page.tsx": ["shared.js", "page.js"],
      "_app.tsx": ["shared.js", "app.js"],
    });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx", "_app.tsx"],
      disableOptimizedLoading: true,
    });
    const tags = parseTags(result);
    const preloadTags = tags.filter((t) => t.includes("shared.js"));
    // Should appear exactly twice: once modulepreload, once script
    expect(preloadTags).toHaveLength(2);
  });

  it("emits static dependency CSS before importer CSS", () => {
    setPagesClientAssets({
      cssGraph: {
        "pages/_app.tsx": { imports: ["shared"], css: ["reset.css"] },
        "pages/index.tsx": {
          imports: ["shared"],
          css: ["page.css"],
        },
        shared: { imports: ["deep"], css: ["base.css"] },
        deep: { css: ["deep.css"] },
        lazy: { css: ["lazy.css"] },
      },
    });
    const result = collectAssetTags({
      manifest: makeManifest({
        "pages/_app.tsx": ["reset.css", "app.js"],
        "pages/index.tsx": ["page.css", "page.js"],
      }),
      moduleIds: ["/project/pages/_app.tsx", "/project/pages/index.tsx"],
      disableOptimizedLoading: true,
    });
    const stylesheetTags = parseTags(result).filter((tag) => tag.includes('rel="stylesheet"'));

    expect(stylesheetTags).toEqual([
      '<link rel="stylesheet" href="/deep.css" />',
      '<link rel="stylesheet" href="/base.css" />',
      '<link rel="stylesheet" href="/reset.css" />',
      '<link rel="stylesheet" href="/page.css" />',
    ]);
    expect(result).not.toContain("lazy.css");
  });

  it("includes all manifest assets when moduleIds is empty", () => {
    const manifest = makeManifest({
      "page.tsx": ["page.js"],
      "other.tsx": ["other.js"],
    });
    const result = collectAssetTags({
      manifest,
      moduleIds: [],
      disableOptimizedLoading: true,
    });
    expect(result).toContain("page.js");
    expect(result).toContain("other.js");
  });

  it("skips lazy chunks", () => {
    setPagesClientAssets({ lazyChunks: ["lazy.js"] });
    const manifest = makeManifest({ "page.tsx": ["lazy.js", "eager.js"] });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
    });
    expect(result).not.toContain("lazy.js");
    expect(result).toContain("eager.js");
  });

  it("strips leading slash from manifest values before building href", () => {
    const manifest = makeManifest({ "page.tsx": ["/page.js"] });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
    });
    // Should have exactly one /page.js reference, not //page.js
    expect(result).toContain('href="/page.js"');
    expect(result).not.toContain('href="//page.js"');
  });

  it("injects the registered client entry first", () => {
    setPagesClientAssets({ clientEntry: "_next/static/entry.js" });
    const manifest = makeManifest({ "page.tsx": ["page.js"] });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
    });
    const tags = parseTags(result);
    // Entry should be first
    expect(tags[0]).toContain("entry.js");
  });

  it("injects the registered development client entry without a manifest", () => {
    setPagesClientAssets({ clientEntry: "/@id/__x00__virtual:vinext-client-entry" });
    const result = collectAssetTags({
      manifest: null,
      moduleIds: [],
      scriptNonce: "dev-nonce",
      disableOptimizedLoading: false,
    });

    const tags = parseTags(result);
    expect(tags[0]).toBe(
      '<link rel="modulepreload" nonce="dev-nonce" href="/@id/__x00__virtual:vinext-client-entry" />',
    );
    expect(result).toContain(
      '<script type="module" defer nonce="dev-nonce" src="/@id/__x00__virtual:vinext-client-entry" crossorigin></script>',
    );
  });

  it("includes shared framework- chunks", () => {
    const manifest = makeManifest({
      vendor: ["framework-abc123.js"],
      "page.tsx": ["page.js"],
    });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
    });
    expect(result).toContain("framework-abc123.js");
  });

  it("includes shared vinext- chunks", () => {
    const manifest = makeManifest({
      vendor: ["vinext-runtime.js"],
      "page.tsx": ["page.js"],
    });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
    });
    expect(result).toContain("vinext-runtime.js");
  });

  it("applies nonce attribute when provided", () => {
    const manifest = makeManifest({ "page.tsx": ["page.js"] });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      scriptNonce: "abc123",
      disableOptimizedLoading: true,
    });
    expect(result).toContain('nonce="abc123"');
  });

  it("returns empty string when manifest is null and no globals set", () => {
    setPagesClientAssets(undefined);
    const result = collectAssetTags({
      manifest: null,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
    });
    expect(result).toBe("");
  });

  // basePath + assetPrefix re-anchoring: SSR-manifest values are base-anchored
  // (e.g. "docs/cdn/_next/static/x.js") so the lazy-chunk membership test
  // matches, but the EMITTED href must point where the asset is served.
  // assetPrefix REPLACES basePath for asset URLs.
  it("re-anchors hrefs to a path assetPrefix (not basePath) when both are set", () => {
    // base "/docs/" + assetPrefix "/cdn": on-disk file lives at cdn/_next/static
    // and the SSR-manifest value is base-anchored to docs/cdn/_next/static.
    const manifest = makeManifest({ "page.tsx": ["docs/cdn/_next/static/page.js"] });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
      basePath: "/docs",
      assetPrefix: "/cdn",
    });
    // Served at /cdn/_next/static/... NOT /docs/cdn/_next/static/... (which 404s).
    expect(result).toContain('src="/cdn/_next/static/page.js"');
    expect(result).toContain('href="/cdn/_next/static/page.js"');
    expect(result).not.toContain("/docs/cdn/");
  });

  it("re-anchors hrefs to an absolute assetPrefix when both basePath and assetPrefix are set", () => {
    const manifest = makeManifest({ "page.tsx": ["docs/_next/static/page.js"] });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
      basePath: "/docs",
      assetPrefix: "https://cdn.example.com",
    });
    expect(result).toContain('src="https://cdn.example.com/_next/static/page.js"');
    expect(result).not.toContain("/docs/_next/static/page.js");
  });

  it("re-anchors the injected client entry to the assetPrefix", () => {
    setPagesClientAssets({ clientEntry: "docs/cdn/_next/static/entry.js" });
    const result = collectAssetTags({
      manifest: makeManifest({ "page.tsx": [] }),
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
      basePath: "/docs",
      assetPrefix: "/cdn",
    });
    expect(result).toContain('src="/cdn/_next/static/entry.js"');
    expect(result).not.toContain("/docs/cdn/");
  });

  it("keeps the base-anchored href unchanged when no assetPrefix is set", () => {
    // basePath only (assetPrefix falls back to basePath in Next.js): assets ARE
    // served under basePath, so the base-anchored value is already correct.
    const manifest = makeManifest({ "page.tsx": ["docs/_next/static/page.js"] });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
      basePath: "/docs",
      assetPrefix: "",
    });
    expect(result).toContain('src="/docs/_next/static/page.js"');
  });

  it("still excludes lazy chunks by their base-anchored key while re-anchoring the href", () => {
    // The membership test must use the base-anchored value, NOT the re-anchored
    // href, so exclusion keeps working under basePath + assetPrefix.
    setPagesClientAssets({ lazyChunks: ["docs/cdn/_next/static/lazy.js"] });
    const manifest = makeManifest({
      "page.tsx": ["docs/cdn/_next/static/page.js", "docs/cdn/_next/static/lazy.js"],
    });
    const result = collectAssetTags({
      manifest,
      moduleIds: ["page.tsx"],
      disableOptimizedLoading: true,
      basePath: "/docs",
      assetPrefix: "/cdn",
    });
    expect(result).toContain('src="/cdn/_next/static/page.js"');
    expect(result).not.toContain("lazy.js");
  });
});

describe("build metadata cache lifecycle", () => {
  afterEach(() => setPagesClientAssets(undefined));

  it("uses replacement build metadata after cached hits and misses", () => {
    const callerManifest = {};
    const moduleIds = ["/project/pages/index.tsx", "/project/pages/missing.tsx"];
    const render = () =>
      collectAssetTags({ manifest: callerManifest, moduleIds, disableOptimizedLoading: false });
    setPagesClientAssets({
      ssrManifest: { "pages/index.tsx": ["old.js", "lazy.js", "framework-old.js"] },
      cssGraph: { "pages/index.tsx": { css: ["old.css"] } },
      lazyChunks: ["lazy.js"],
    });
    const first = render();
    expect(render()).toBe(first);
    expect(first).toContain("old.js");
    expect(first).toContain("old.css");
    expect(first).not.toContain("lazy.js");
    expect(getManifestFilesForModule(resolveSsrManifest(callerManifest), moduleIds[1])).toBeNull();

    setPagesClientAssets({
      ssrManifest: {
        "pages/index.tsx": ["new.js", "lazy.js", "framework-new.js"],
        "pages/missing.tsx": ["found.js"],
      },
      cssGraph: {
        "pages/index.tsx": { css: ["new.css"] },
        "pages/missing.tsx": { css: ["found.css"] },
      },
      lazyChunks: ["new.js"],
    });
    const second = render();
    expect(second).not.toContain("old");
    expect(second).not.toContain('src="/new.js"');
    expect(second).toContain('src="/lazy.js"');
    expect(second).toContain("framework-new.js");
    expect(second).toContain("new.css");
    expect(second).toContain("found.js");
    expect(second).toContain("found.css");
    expect(render()).toBe(second);
  });

  it("uses registered shared chunks for a caller-supplied copy of the SSR manifest", () => {
    // The Node production server passes the SSR manifest it read from disk,
    // a different object from the registered one. Hash-only file names carry
    // no chunk name, so only the registered build-time list can find them.
    const registeredManifest = {
      "pages/index.tsx": ["_next/static/chunks/Pg1ndex0.js"],
    };
    setPagesClientAssets({
      ssrManifest: registeredManifest,
      sharedChunks: ["_next/static/chunks/Fr4m3w0k.js", "_next/static/chunks/V1n3xt00.js"],
    });

    const result = collectAssetTags({
      manifest: structuredClone(registeredManifest),
      moduleIds: ["/project/pages/index.tsx"],
      disableOptimizedLoading: false,
    });

    expect(result).toContain('src="/_next/static/chunks/Pg1ndex0.js"');
    expect(result).toContain('src="/_next/static/chunks/Fr4m3w0k.js"');
    expect(result).toContain('src="/_next/static/chunks/V1n3xt00.js"');
  });

  it("keeps tag options and stylesheet tracking per request", () => {
    // Next.js keeps nonce and loading attributes on request-local document tags:
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/pages/_document.tsx
    const manifest = {
      "pages/index.tsx": [
        "/base/_next/static/page.js",
        "/base/_next/static/page.css",
        "/base/_next/static/framework-a.js",
      ],
    };
    const options = {
      manifest,
      moduleIds: ["/project/pages/index.tsx"],
      basePath: "/base",
      disableOptimizedLoading: false,
    };
    const firstStyles = new Set<string>();
    const first = collectAssetTags({
      ...options,
      scriptNonce: "first",
      initialStylesheetHrefs: firstStyles,
    });
    expect(first).toContain('nonce="first"');
    expect(first).toContain(" defer");
    expect(firstStyles).toEqual(new Set(["/base/_next/static/page.css"]));

    const secondStyles = new Set<string>();
    const second = collectAssetTags({
      ...options,
      scriptNonce: "second",
      disableOptimizedLoading: true,
      crossOrigin: "use-credentials",
      assetPrefix: "https://cdn.example.com",
      deploymentId: "two",
      initialStylesheetHrefs: secondStyles,
    });
    expect(second).not.toContain("first");
    expect(second).not.toContain(" defer");
    expect(second).toContain('nonce="second"');
    expect(second).toContain('crossorigin="use-credentials"');
    expect(second).toContain('src="https://cdn.example.com/_next/static/page.js"');
    expect(secondStyles).toEqual(
      new Set(["https://cdn.example.com/_next/static/page.css?dpl=two"]),
    );
    expect(firstStyles).toEqual(new Set(["/base/_next/static/page.css"]));
  });

  it("preserves exact-match priority and first suffix-match ordering", () => {
    const manifest = { "index.tsx": ["short.js"], "pages/index.tsx": ["long.js"] };
    for (let i = 0; i < 2; i++) {
      expect(getManifestFilesForModule(manifest, "pages/index.tsx")).toEqual(["long.js"]);
      expect(getManifestFilesForModule(manifest, "/project/pages/index.tsx")).toEqual(["short.js"]);
    }
  });
});

describe("manifest lookup scaling", () => {
  it("resolves new routes without scans and indexes missing keys only once", () => {
    let scans = 0;
    const entries = Object.fromEntries(
      Array.from({ length: 3000 }, (_, i) => [`pages/p${i}.tsx`, [`p${i}.js`]]),
    );
    const manifest = new Proxy(entries, {
      ownKeys(target) {
        scans++;
        return Reflect.ownKeys(target);
      },
    });
    expect(getManifestFilesForModule(manifest, "/project/pages/p0.tsx")).toEqual(["p0.js"]);
    const initialScans = scans;
    expect(initialScans).toBe(0);
    expect(getManifestFilesForModule(manifest, "/project/pages/p2999.tsx")).toEqual(["p2999.js"]);
    expect(scans).toBe(initialScans);
    expect(getManifestFilesForModule(manifest, "/project/pages/missing.tsx")).toBeNull();
    const afterMiss = scans;
    expect(getManifestFilesForModule(manifest, "/project/pages/another-missing.tsx")).toBeNull();
    expect(scans).toBe(afterMiss);
  });
});

describe("precomputed shared chunks", () => {
  afterEach(() => setPagesClientAssets(undefined));

  it("uses the registered build list for any manifest and scans only without one", () => {
    const manifest = new Proxy(
      { "pages/index.tsx": ["page.js"] },
      {
        ownKeys() {
          throw new Error("cold render scanned the manifest");
        },
      },
    );
    setPagesClientAssets({ ssrManifest: manifest, sharedChunks: ["framework-built.js"] });
    const options = { moduleIds: ["/project/pages/index.tsx"], disableOptimizedLoading: false };
    const html = collectAssetTags({ ...options, manifest: null });
    expect(html).toContain('src="/page.js"');
    expect(html).toContain('src="/framework-built.js"');

    // Shared chunks are build-wide (collected from chunk names), so a caller's
    // copy of the SSR manifest uses the registered list without scanning.
    const customManifest = {
      "pages/index.tsx": ["custom.js"],
      "shared.ts": ["framework-custom.js"],
    };
    const custom = collectAssetTags({ ...options, manifest: customManifest });
    expect(custom).toContain('src="/custom.js"');
    expect(custom).toContain('src="/framework-built.js"');
    expect(custom).not.toContain("framework-custom.js");

    // Without registered build metadata, fall back to the file-name scan.
    setPagesClientAssets(undefined);
    const scanned = collectAssetTags({ ...options, manifest: customManifest });
    expect(scanned).toContain('src="/framework-custom.js"');
  });
});

describe("DynamicPreloadChunks stylesheets", () => {
  afterEach(async () => {
    (await import("../packages/vinext/dist/server/pages-client-assets.js")).setPagesClientAssets(
      undefined,
    );
    delete process.env.__VINEXT_DEPLOYMENT_ID;
    delete process.env.__VINEXT_UNVERSIONED_STYLESHEETS;
  });

  async function renderStyles(): Promise<string> {
    const React = await import("react");
    const { renderToString } = await import("react-dom/server");
    const { DynamicPreloadChunks } =
      await import("../packages/vinext/src/shims/dynamic-preload-chunks.js");
    // The shim reads its assets through `vinext/server/pages-client-assets`,
    // which the package exports resolve to the built module.
    const clientAssets = await import("../packages/vinext/dist/server/pages-client-assets.js");
    clientAssets.setPagesClientAssets({
      dynamicPreloads: { "components/widget.tsx": ["_next/static/css/widget.css"] },
    });
    // React hoists a stylesheet with a precedence into the document's head.
    return renderToString(
      React.createElement(
        "html",
        null,
        React.createElement("head"),
        React.createElement(
          "body",
          null,
          React.createElement(DynamicPreloadChunks, {
            moduleIds: ["components/widget.tsx"],
            assets: "styles",
          }),
        ),
      ),
    );
  }

  it("versions a next/dynamic stylesheet with the deployment ID", async () => {
    process.env.__VINEXT_DEPLOYMENT_ID = "dpl_123";
    expect(await renderStyles()).toContain('href="/_next/static/css/widget.css?dpl=dpl_123"');
  });

  it("leaves a next/dynamic stylesheet unversioned before Vite 8.3.2", async () => {
    // Every other stylesheet href is unversioned there, so this one matches
    // the page's links and `__vite__mapDeps`.
    process.env.__VINEXT_DEPLOYMENT_ID = "dpl_123";
    process.env.__VINEXT_UNVERSIONED_STYLESHEETS = "1";
    const html = await renderStyles();
    expect(html).toContain('href="/_next/static/css/widget.css"');
    expect(html).not.toContain("dpl=");
  });
});

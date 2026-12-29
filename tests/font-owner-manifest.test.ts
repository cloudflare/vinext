import fs from "node:fs";
import os from "node:os";
import { pathToFileURL } from "node:url";
import path from "pathslash";
import { describe, expect, it } from "vite-plus/test";
import type { RscPluginManager } from "@vitejs/plugin-rsc";
import {
  buildFontOwnerManifest,
  fontInterceptFiles,
  fontRouteFiles,
} from "../packages/vinext/src/build/font-owner-manifest.js";
import { createFontOwnerManifestPlugin } from "../packages/vinext/src/plugins/font-owner-manifest.js";

// A build's module graph from each module's static imports.
const graph = (entries: [string, string[]][] = []) =>
  new Map(entries.map(([id, imported]) => [id, { imported, dynamic: [] as string[] }]));

// Issue #4810: the route font manifest lists, for each App Router route, the
// modules whose fonts its render carries, like Next.js' next-font-manifest.
describe("buildFontOwnerManifest", () => {
  const owners = new Set([
    "/app/a/fonts.ts",
    "/app/b/client.tsx",
    "/app/c/lazy.ts",
    "/app/fonts.ts",
    "/app/@modal/(.)photo/page.tsx",
    "/app/@modal/(.)video/page.tsx",
  ]);
  const files = (...paths: string[]) => ({
    files: paths,
    interceptFiles: new Map<string, string[]>(),
  });
  const build = (overrides: Partial<Parameters<typeof buildFontOwnerManifest>[0]> = {}) =>
    buildFontOwnerManifest({
      rsc: graph([
        ["/app/layout.tsx", []],
        ["/app/a/layout.tsx", ["/app/a/fonts.ts", "/app/shared.ts"]],
        ["/app/a/page.tsx", []],
        ["/app/a/fonts.ts", []],
        // Reached only through a client reference's RSC proxy: not this route's.
        ["/app/b/page.tsx", ["/app/b/client.tsx"]],
        ["/app/b/client.tsx", ["/app/fonts.ts"]],
        ["/app/c/page.tsx", ["/app/c/lazy.ts"]],
        ["/app/c/lazy.ts", []],
        ["/app/fonts.ts", []],
        ["/app/shared.ts", []],
      ]),
      ssr: graph([
        ["/app/b/client.tsx", ["/app/b/button.tsx"]],
        ["/app/b/button.tsx", ["/app/b/client.tsx"]],
      ]),
      clientReferences: new Map([["/app/b/client.tsx", "/app/b/client.tsx"]]),
      isOwner: (id) => owners.has(id),
      ownerKey: (id) => id.slice(1),
      routes: new Map([
        ["/a", files("/app/a/page.tsx", "/app/a/layout.tsx", "/app/layout.tsx")],
        ["/b", files("/app/b/page.tsx", "/app/layout.tsx")],
        ["/c", files("/app/c/page.tsx", "/app/layout.tsx")],
        ["/empty", files("/app/layout.tsx")],
      ]),
      routelessFiles: ["/app/layout.tsx"],
      globalNotFoundFiles: [],
      ...overrides,
    });

  it("lists the owners each route's files reach", () => {
    expect(build()).toEqual({
      routes: {
        "/a": ["app/a/fonts.ts"],
        // A client reference's fonts load in its SSR graph, cycles included.
        "/b": ["app/b/client.tsx"],
        "/c": ["app/c/lazy.ts"],
      },
      routeless: [],
      globalNotFound: [],
      // The browser loads a client component's fonts itself, so the payload
      // carries only server modules' fonts.
      navigation: {
        "/a": { route: ["app/a/fonts.ts"] },
        "/c": { route: ["app/c/lazy.ts"] },
      },
    });
  });

  it("gives every route the owners of a file they share", () => {
    const manifest = build({
      rsc: graph([
        ["/app/layout.tsx", ["/app/fonts.ts"]],
        ["/app/a/page.tsx", []],
        ["/app/fonts.ts", []],
      ]),
      ssr: graph(),
      clientReferences: new Map(),
      routes: new Map([
        ["/a", files("/app/a/page.tsx", "/app/layout.tsx")],
        ["/", files("/app/layout.tsx")],
      ]),
    });
    expect(manifest.routes).toEqual({ "/a": ["app/fonts.ts"], "/": ["app/fonts.ts"] });
    expect(manifest.routeless).toEqual(["app/fonts.ts"]);
    expect(manifest.globalNotFound).toEqual([]);
  });

  it("places an owner's fonts at its first next/font import", () => {
    // As Next.js' font transform puts a module's font CSS imports where its
    // first font loader import is (next-custom-transforms `fonts/mod.rs`).
    const loader = "\0virtual:vinext-google-fonts?fonts=Inter";
    const manifest = build({
      rsc: graph([
        ["/app/page.tsx", ["/app/before.ts", loader, "/app/after.ts"]],
        ["/app/before.ts", []],
        ["/app/after.ts", []],
        // No loader import in the graph: after its imports.
        ["/app/layout.tsx", ["/app/fonts.ts"]],
        ["/app/fonts.ts", []],
      ]),
      ssr: graph(),
      clientReferences: new Map(),
      isOwner: (id) =>
        [
          "/app/page.tsx",
          "/app/before.ts",
          "/app/after.ts",
          "/app/layout.tsx",
          "/app/fonts.ts",
        ].includes(id),
      isFontLoader: (id) => id === loader,
      routes: new Map([["/", files("/app/layout.tsx", "/app/page.tsx")]]),
    });
    expect(manifest.navigation["/"]?.route).toEqual([
      "app/fonts.ts",
      "app/layout.tsx",
      "app/before.ts",
      "app/page.tsx",
      "app/after.ts",
    ]);
  });

  it("reads a client reference that is itself a route file from the SSR graph", () => {
    const manifest = build({
      rsc: graph([["/app/b/client.tsx", []]]),
      ssr: graph([["/app/b/client.tsx", []]]),
      routes: new Map([["/b", files("/app/b/client.tsx")]]),
      routelessFiles: [],
    });
    expect(manifest.routes).toEqual({ "/b": ["app/b/client.tsx"] });
    expect(manifest.navigation).toEqual({});
  });

  it("keeps each intercepting route's fonts out of the documents and apart in the payload", () => {
    const manifest = build({
      rsc: graph([
        ["/app/layout.tsx", []],
        ["/app/page.tsx", []],
        ["/app/@modal/(.)photo/page.tsx", []],
        ["/app/@modal/(.)video/page.tsx", []],
      ]),
      ssr: graph(),
      clientReferences: new Map(),
      routes: new Map([
        [
          "/",
          {
            files: ["/app/page.tsx", "/app/layout.tsx"],
            interceptFiles: new Map([
              ["photo", ["/app/@modal/(.)photo/page.tsx"]],
              ["video", ["/app/@modal/(.)video/page.tsx"]],
            ]),
          },
        ],
      ]),
    });
    expect(manifest.routes).toEqual({});
    expect(manifest.navigation).toEqual({
      "/": {
        intercepts: {
          photo: ["app/@modal/(.)photo/page.tsx"],
          video: ["app/@modal/(.)video/page.tsx"],
        },
      },
    });
  });

  it("gives the standalone global-not-found render only its own fonts", () => {
    const manifest = build({
      rsc: graph([
        ["/app/layout.tsx", ["/app/fonts.ts"]],
        ["/app/global-not-found.tsx", ["/app/a/fonts.ts"]],
        ["/app/fonts.ts", []],
        ["/app/a/fonts.ts", []],
      ]),
      ssr: graph(),
      clientReferences: new Map(),
      routes: new Map(),
      globalNotFoundFiles: ["/app/global-not-found.tsx"],
    });
    expect(manifest.routeless).toEqual(["app/fonts.ts"]);
    expect(manifest.globalNotFound).toEqual(["app/a/fonts.ts"]);
  });
});

describe("fontRouteFiles", () => {
  const slot = (name: string, pagePath: string | null) => ({
    defaultPath: `/app/@${name}/default.tsx`,
    errorPath: null,
    hasPage: pagePath !== null,
    interceptingRoutes: [
      {
        convention: ".",
        layoutPaths: [],
        notFoundPath: null,
        pagePath: `/app/@${name}/(.)item/page.tsx`,
        params: [],
        sourceMatchPattern: "/",
        targetPattern: "/item",
      },
    ],
    key: `${name}:/app/@${name}`,
    layoutIndex: 0,
    layoutPath: `/app/@${name}/layout.tsx`,
    loadingPath: null,
    name,
    notFoundPath: null,
    ownerDir: "/app",
    ownerTreePath: "/app",
    pagePath,
    routeSegments: [],
  });

  // A slot renders its page when it has one, and its default only otherwise.
  it("takes a slot's default, without its layout, only when the slot has no page", () => {
    const files = fontRouteFiles({
      errorPath: null,
      layouts: ["/app/layout.tsx"],
      loadingPath: null,
      notFoundPath: null,
      pagePath: "/app/page.tsx",
      parallelSlots: [slot("modal", "/app/@modal/page.tsx"), slot("side", null)],
      pattern: "/",
      siblingIntercepts: [],
      templates: [],
    } as unknown as Parameters<typeof fontRouteFiles>[0]);
    expect(files).toContain("/app/@modal/page.tsx");
    expect(files).not.toContain("/app/@modal/default.tsx");
    expect(files).toContain("/app/@side/default.tsx");
    // The slot's layout wraps its page, and its default only when one of the
    // layout's own slots matches (tests/app-nested-slot-layout-props.test.ts).
    expect(files).toContain("/app/@modal/layout.tsx");
    expect(files).not.toContain("/app/@side/layout.tsx");
    expect(files.some((file) => file.includes("(.)item"))).toBe(false);
  });

  // The files' order is the order their fonts' CSS is linked in, so a later
  // font's rule wins the cascade as in the rendered tree:
  // Layout > Template > ... > page, and a slot's layout around its page.
  it("lists the files in the order the route renders them", () => {
    const files = fontRouteFiles({
      errorPath: null,
      layouts: ["/app/layout.tsx", "/app/blog/layout.tsx"],
      layoutTreePositions: [0, 1],
      loadingPath: null,
      notFoundPath: null,
      pagePath: "/app/blog/page.tsx",
      parallelSlots: [slot("modal", "/app/@modal/page.tsx")],
      pattern: "/blog",
      siblingIntercepts: [],
      templates: ["/app/template.tsx", "/app/blog/template.tsx"],
      templateTreePositions: [0, 1],
    } as unknown as Parameters<typeof fontRouteFiles>[0]);
    expect(files.slice(0, 7)).toEqual([
      "/app/layout.tsx",
      "/app/template.tsx",
      "/app/blog/layout.tsx",
      "/app/blog/template.tsx",
      "/app/blog/page.tsx",
      "/app/@modal/layout.tsx",
      "/app/@modal/page.tsx",
    ]);
  });
});

describe("fontInterceptFiles", () => {
  const intercept = (name: string) => ({
    convention: ".",
    layoutPaths: [],
    notFoundPath: null,
    pagePath: `/app/@modal/(.)${name}/page.tsx`,
    params: [],
    sourceMatchPattern: "/",
    targetPattern: `/${name}`,
  });

  // The request matcher names a slot's intercept by slot, source and target.
  it("gives each intercepting route its own files, by interception ID", () => {
    const files = fontInterceptFiles({
      errorPath: null,
      layouts: ["/app/layout.tsx"],
      loadingPath: null,
      notFoundPath: null,
      pagePath: "/app/page.tsx",
      parallelSlots: [
        {
          defaultPath: "/app/@modal/default.tsx",
          id: "slot:modal:/",
          interceptingRoutes: [intercept("photo"), intercept("video")],
          key: "modal:/app/@modal",
          layoutPath: null,
          name: "modal",
          pagePath: null,
        },
      ],
      pattern: "/",
      siblingIntercepts: [{ ...intercept("sibling"), id: "interception:sibling" }],
      templates: [],
    } as unknown as Parameters<typeof fontInterceptFiles>[0]);
    expect(Object.fromEntries(files)).toEqual({
      "interception:slot:modal:/:/->/photo": ["/app/@modal/(.)photo/page.tsx"],
      "interception:slot:modal:/:/->/video": ["/app/@modal/(.)video/page.tsx"],
      "interception:sibling": ["/app/@modal/(.)sibling/page.tsx"],
    });
  });
});

describe("createFontOwnerManifestPlugin stylesheets", () => {
  type Hook = (this: unknown, ...args: unknown[]) => unknown;

  // A build's font owner manifest, written by the plugin's own hooks for an RSC
  // bundle holding `app/layout.tsx`'s font CSS chunk.
  async function writeManifest(renderBuiltUrl: unknown): Promise<string> {
    const root = "/srv/app";
    const plugin = createFontOwnerManifestPlugin({
      canonicalizeModuleId: (id) => id,
      getManager: async () =>
        ({ isScanBuild: false, clientReferenceMetaMap: {} }) as unknown as RscPluginManager,
      getRoutes: () => [],
      getAlwaysRenderedFiles: () => [],
      getRoutelessFiles: () => [],
      getGlobalNotFoundFiles: () => [],
      ownerKeys: new Set(["app/layout.tsx"]),
    });
    (plugin.configResolved as Hook)({ root, base: "/", experimental: { renderBuiltUrl } });
    await (plugin.generateBundle as Hook).call(
      {
        environment: { name: "rsc" },
        getModuleIds: () => [],
        getModuleInfo: () => null,
      },
      {},
      {
        "font.js": {
          type: "chunk",
          facadeModuleId: `${root}/app/layout.tsx.__vinext_font.js`,
          viteMetadata: { importedCss: new Set(["assets/layout-font.css"]) },
        },
      },
    );
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-font-manifest-"));
    const buildApp = plugin.buildApp as { handler: Hook };
    await buildApp.handler({ config: { environments: { rsc: { build: { outDir } } } } });
    return path.join(outDir, "__vinext_font_owner_manifest.js");
  }

  it("links a renderBuiltUrl string as the href", async () => {
    const file = await writeManifest((url: string) => `https://cdn.example/${url}`);
    const { default: manifest } = await import(pathToFileURL(file).href);
    expect(manifest.stylesheets).toEqual({
      "app/layout.tsx": ["https://cdn.example/assets/layout-font.css"],
    });
  });

  it("evaluates a renderBuiltUrl runtime expression in the manifest module", async () => {
    // As @vitejs/plugin-rsc serializes its server resource manifest's hrefs.
    const file = await writeManifest((url: string) => ({
      runtime: `globalThis.__vinextFontCdn + ${JSON.stringify(url)}`,
    }));
    const global = globalThis as { __vinextFontCdn?: string };
    global.__vinextFontCdn = "https://runtime.example/";
    try {
      const { default: manifest } = await import(pathToFileURL(file).href);
      expect(manifest.stylesheets).toEqual({
        "app/layout.tsx": ["https://runtime.example/assets/layout-font.css"],
      });
    } finally {
      delete global.__vinextFontCdn;
    }
  });
});

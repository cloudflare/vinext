import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { Plugin, Rollup } from "vite";
import { createCrossEnvCssPlugin } from "../packages/vinext/src/plugins/cross-env-css.js";
import {
  BUILD_DYNAMIC_CSS_PLACEHOLDER_PREFIX,
  BUILD_DYNAMIC_SHARED_CSS_PLACEHOLDER_PREFIX,
  transformNextDynamicPreloadMetadata,
} from "../packages/vinext/src/plugins/dynamic-preload-metadata.js";
import { updateAppDevStyle } from "../packages/vinext/src/client/dev-css-update.js";
import { DynamicPreloadChunks } from "../packages/vinext/src/shims/dynamic-preload-chunks.js";
import { setPagesClientAssets } from "../packages/vinext/dist/server/pages-client-assets.js";
import { ScriptNonceProvider } from "../packages/vinext/src/shims/script-nonce-context.js";
import {
  CLIENT_REFERENCE_SHARED_CSS_PREFIX,
  toFlightChunks,
} from "../packages/vinext/src/utils/client-reference-chunks.js";

function createFakeRscPlugin(state: { isScanBuild: boolean }): Plugin {
  return {
    name: "rsc:minimal",
    api: {
      manager: state,
    },
  };
}

function callHook<T extends (...args: never[]) => unknown>(
  hook: T | { handler: T } | undefined,
  ctx: object,
  ...args: Parameters<T>
): void {
  const fn = typeof hook === "function" ? hook : hook?.handler;
  if (!fn) throw new Error("missing hook");
  void fn.apply(ctx, args);
}

describe("createCrossEnvCssPlugin", () => {
  it("isolates only cross-env shared CSS (scanRscCssIds ∩ scanSsrCssIds) with minSize: 0", () => {
    const rscState = { isScanBuild: true };
    const controller = createCrossEnvCssPlugin();
    const { plugin, codeSplittingGroup } = controller;

    callHook(plugin.configResolved, {}, {
      root: "/repo",
      plugins: [createFakeRscPlugin(rscState)],
    } as never);

    // Scan build: rsc sees global.css + server.module.css; ssr sees global.css + client.module.css
    const scanRscCtx = { environment: { name: "rsc", config: { build: { write: false } } } };
    const scanSsrCtx = { environment: { name: "ssr", config: { build: { write: false } } } };
    callHook(plugin.buildStart, scanRscCtx, {} as never);
    callHook(plugin.moduleParsed, scanRscCtx, { id: "/repo/app/global.css" } as never);
    callHook(plugin.moduleParsed, scanRscCtx, { id: "/repo/app/server.module.css" } as never);
    callHook(plugin.moduleParsed, scanRscCtx, { id: "/repo/app/raw.css?raw" } as never);
    callHook(plugin.moduleParsed, scanSsrCtx, { id: "/repo/app/global.css" } as never);
    callHook(plugin.moduleParsed, scanSsrCtx, { id: "/repo/app/client.module.css" } as never);
    callHook(plugin.moduleParsed, scanSsrCtx, { id: "/repo/app/raw.css?raw" } as never);

    // Real build starts with rsc
    rscState.isScanBuild = false;
    const realRscCtx = { environment: { name: "rsc", config: { build: { write: true } } } };
    callHook(plugin.buildStart, realRscCtx, {} as never);

    expect(codeSplittingGroup.minSize).toBe(0);
    expect(codeSplittingGroup.name("/repo/app/global.css")).toMatch(
      /^vinext-shared-css-[0-9a-f]{8}$/,
    );
    expect(codeSplittingGroup.name("/repo/app/server.module.css")).toBeNull();
    expect(codeSplittingGroup.name("/repo/app/client.module.css")).toBeNull();
    expect(codeSplittingGroup.name("/repo/app/raw.css?raw")).toBeNull();
  });

  it("reorders pure-CSS chunks ahead of own CSS, deduplicates identical client copies, and resolves placeholders", () => {
    const rscState = { isScanBuild: true };
    const controller = createCrossEnvCssPlugin(() => ({
      basePath: "",
      assetPrefix: "https://cdn.example.com",
    }));
    const { plugin } = controller;

    callHook(plugin.configResolved, {}, {
      root: "/repo",
      plugins: [createFakeRscPlugin(rscState)],
    } as never);

    const scanRscCtx = { environment: { name: "rsc", config: { build: { write: false } } } };
    const scanSsrCtx = { environment: { name: "ssr", config: { build: { write: false } } } };
    callHook(plugin.buildStart, scanRscCtx, {} as never);
    callHook(plugin.moduleParsed, scanRscCtx, { id: "/repo/app/global.css" } as never);
    callHook(plugin.moduleParsed, scanSsrCtx, { id: "/repo/app/global.css" } as never);

    rscState.isScanBuild = false;

    const moduleInfos = new Map<string, { importedIds: string[] }>([
      [
        "/repo/app/layout.tsx",
        { importedIds: ["/repo/app/global.css", "/repo/app/server.module.css"] },
      ],
      [
        "/repo/app/comp.tsx",
        { importedIds: ["/repo/app/global.css", "/repo/app/comp.module.css"] },
      ],
    ]);

    // RSC real build: vite:css-post appends shared global.css AFTER server.module.css
    const rscCtx = {
      environment: { name: "rsc", config: { build: { write: true } } },
      getModuleInfo: (id: string) => moduleInfos.get(id) ?? null,
    };
    callHook(plugin.buildStart, rscCtx, {} as never);
    callHook(
      plugin.renderChunk,
      rscCtx,
      "",
      {
        moduleIds: ["/repo/app/global.css"],
        viteMetadata: { importedCss: new Set(["_next/static/css/global.css"]) },
      } as never,
      {} as never,
      {} as never,
    );
    const rscLayoutChunk = {
      type: "chunk",
      fileName: "layout.js",
      facadeModuleId: "/repo/app/layout.tsx",
      moduleIds: ["/repo/app/layout.tsx", "/repo/app/server.module.css"],
      imports: [],
      code: "",
      viteMetadata: {
        // Vite's vite:css-post order: own CSS first, imported pure-CSS chunk last
        importedCss: new Set(["_next/static/css/server.css", "_next/static/css/global.css"]),
      },
    } as unknown as Rollup.OutputChunk;
    const rscBundle: Rollup.OutputBundle = {
      "layout.js": rscLayoutChunk,
      "_next/static/css/global.css": {
        type: "asset",
        fileName: "_next/static/css/global.css",
        source: ".g{color:red}",
      } as Rollup.OutputAsset,
    };
    callHook(plugin.generateBundle, rscCtx, {} as never, rscBundle, false);
    expect([...rscLayoutChunk.viteMetadata!.importedCss]).toEqual([
      "_next/static/css/global.css",
      "_next/static/css/server.css",
    ]);

    // Client real build: same shared CSS asset + backtick-minified placeholder in host chunk
    const clientCtx = {
      environment: { name: "client", config: { build: { write: true } } },
      getModuleInfo: (id: string) => moduleInfos.get(id) ?? null,
    };
    callHook(plugin.buildStart, clientCtx, {} as never);
    callHook(
      plugin.renderChunk,
      clientCtx,
      "",
      {
        moduleIds: ["/repo/app/global.css"],
        viteMetadata: { importedCss: new Set(["_next/static/css/global.css"]) },
      } as never,
      {} as never,
      {} as never,
    );
    const encoded = Buffer.from(JSON.stringify(["app/comp.tsx"])).toString("base64url");
    const hostChunk = {
      type: "chunk",
      fileName: "_next/static/chunks/host.js",
      facadeModuleId: "/repo/app/host.tsx",
      moduleIds: ["/repo/app/host.tsx"],
      imports: [],
      code: `const C = dynamic(loader, { loadableGenerated: { modules: ["app/comp.tsx"], css: \`${BUILD_DYNAMIC_CSS_PLACEHOLDER_PREFIX}${encoded}\` } });`,
      viteMetadata: { importedCss: new Set<string>() },
    } as unknown as Rollup.OutputChunk;
    const compChunk = {
      type: "chunk",
      fileName: "_next/static/chunks/comp.js",
      facadeModuleId: "/repo/app/comp.tsx",
      moduleIds: ["/repo/app/comp.tsx", "/repo/app/comp.module.css"],
      imports: [],
      code: "",
      viteMetadata: {
        importedCss: new Set(["_next/static/css/comp.css", "_next/static/css/global.css"]),
      },
    } as unknown as Rollup.OutputChunk;
    const clientBundle: Rollup.OutputBundle = {
      "_next/static/chunks/host.js": hostChunk,
      "_next/static/chunks/comp.js": compChunk,
      "_next/static/css/global.css": {
        type: "asset",
        fileName: "_next/static/css/global.css",
        source: ".g{color:red}",
      } as Rollup.OutputAsset,
    };
    callHook(plugin.generateBundle, clientCtx, {} as never, clientBundle, false);

    // Pure-CSS chunk reordered ahead of comp.css
    expect([...compChunk.viteMetadata!.importedCss]).toEqual([
      "_next/static/css/global.css",
      "_next/static/css/comp.css",
    ]);
    // Byte-identical cross-env asset dropped from client bundle so plugin-rsc emits it once
    expect(clientBundle["_next/static/css/global.css"]).toBeUndefined();
    // Cross-env asset tracked for client-reference precedence
    expect([...controller.getCrossEnvCssAssets()]).toEqual(["_next/static/css/global.css"]);
    // Backtick placeholder replaced with ordered absolute assetPrefix CSS URLs
    expect(hostChunk.code).toContain(
      JSON.stringify([
        "https://cdn.example.com/_next/static/css/global.css",
        "https://cdn.example.com/_next/static/css/comp.css",
      ]),
    );
  });
});

describe("transformNextDynamicPreloadMetadata CSS injection", () => {
  it("inserts dev virtual CSS imports after directives and existing static imports", async () => {
    const source = [
      `"use client";`,
      `import dynamic from "next/dynamic";`,
      `import "./global.css";`,
      `const Comp = dynamic(() => import("./comp"));`,
    ].join("\n");
    const result = await transformNextDynamicPreloadMetadata(
      source,
      "/repo/app/host.tsx",
      "/repo",
      async () => "/repo/app/comp.tsx",
      { injectDevCss: true },
    );
    expect(result).not.toBeNull();
    expect(result!.code.indexOf(`"use client";`)).toBe(0);
    expect(result!.code.indexOf(`import "./global.css";`)).toBeLessThan(
      result!.code.indexOf("virtual:vinext-dynamic-css?id="),
    );
    expect(result!.code).toContain("css: __vinext_dyn_css_0.css");
    expect(result!.code).toContain("sharedCss: __vinext_dyn_css_0.sharedCss");
  });

  it("injects a base64url placeholder for production client builds", async () => {
    const source = `import dynamic from "next/dynamic";\nconst Comp = dynamic(() => import("./comp"));`;
    const result = await transformNextDynamicPreloadMetadata(
      source,
      "/repo/app/host.tsx",
      "/repo",
      async () => "/repo/app/comp.tsx",
      { injectBuildCssPlaceholder: true },
    );
    expect(result).not.toBeNull();
    const encoded = Buffer.from(JSON.stringify(["app/comp.tsx"])).toString("base64url");
    expect(result!.code).toContain(`css: "${BUILD_DYNAMIC_CSS_PLACEHOLDER_PREFIX}${encoded}"`);
    expect(result!.code).toContain(
      `sharedCss: "${BUILD_DYNAMIC_SHARED_CSS_PLACEHOLDER_PREFIX}${encoded}"`,
    );
  });
});

describe("cross-env-css edge cases (sandwich, bottom-up non-facade chunks, sharedCss placeholder)", () => {
  it("isolates post-shared sandwiched CSS and orders non-facade bottom-up chunks + sharedCss placeholders", () => {
    const rscState = { isScanBuild: true };
    const controller = createCrossEnvCssPlugin();
    const { plugin, codeSplittingGroup } = controller;

    callHook(plugin.configResolved, {}, {
      root: "/repo",
      plugins: [createFakeRscPlugin(rscState)],
    } as never);

    // Scan: layout imports local-reset.css -> global.css -> server.module.css (sandwich)
    // comp imports global.css -> comp.module.css (no sandwich)
    const scanRscCtx = { environment: { name: "rsc", config: { build: { write: false } } } };
    const scanSsrCtx = { environment: { name: "ssr", config: { build: { write: false } } } };
    callHook(plugin.buildStart, scanRscCtx, {} as never);
    callHook(plugin.moduleParsed, scanRscCtx, {
      id: "/repo/app/layout.tsx",
      importedIds: [
        "/repo/app/local-reset.css",
        "/repo/app/global.css",
        "/repo/app/server.module.css",
      ],
    } as never);
    callHook(plugin.moduleParsed, scanRscCtx, { id: "/repo/app/local-reset.css" } as never);
    callHook(plugin.moduleParsed, scanRscCtx, { id: "/repo/app/global.css" } as never);
    callHook(plugin.moduleParsed, scanRscCtx, { id: "/repo/app/server.module.css" } as never);
    callHook(plugin.moduleParsed, scanSsrCtx, {
      id: "/repo/app/comp.tsx",
      importedIds: ["/repo/app/global.css", "/repo/app/comp.module.css"],
    } as never);
    callHook(plugin.moduleParsed, scanSsrCtx, { id: "/repo/app/global.css" } as never);
    callHook(plugin.moduleParsed, scanSsrCtx, { id: "/repo/app/comp.module.css" } as never);

    rscState.isScanBuild = false;
    const moduleInfos = new Map<string, { importedIds: string[] }>([
      [
        "/repo/app/layout.tsx",
        {
          importedIds: [
            "/repo/app/local-reset.css",
            "/repo/app/global.css",
            "/repo/app/server.module.css",
          ],
        },
      ],
      [
        "/repo/app/comp.tsx",
        { importedIds: ["/repo/app/global.css", "/repo/app/comp.module.css"] },
      ],
    ]);

    const rscCtx = {
      environment: { name: "rsc", config: { build: { write: true } } },
      getModuleInfo: (id: string) => moduleInfos.get(id) ?? null,
    };
    callHook(plugin.buildStart, rscCtx, {} as never);

    // global.css is shared; local-reset.css (plain CSS side of the sandwich) is
    // isolated as a pure-CSS chunk; server.module.css & comp.module.css stay default.
    expect(codeSplittingGroup.name("/repo/app/global.css")).toMatch(/^vinext-shared-css-/);
    expect(codeSplittingGroup.name("/repo/app/local-reset.css")).toMatch(
      /^vinext-post-shared-css-/,
    );
    expect(codeSplittingGroup.name("/repo/app/server.module.css")).toBeNull();
    expect(codeSplittingGroup.name("/repo/app/comp.module.css")).toBeNull();

    // Verify bottom-up non-facade chunk (leaf CSS appears BEFORE importer in moduleIds)
    const clientCtx = {
      environment: { name: "client", config: { build: { write: true } } },
      getModuleInfo: (id: string) => moduleInfos.get(id) ?? null,
    };
    callHook(plugin.buildStart, clientCtx, {} as never);
    callHook(
      plugin.renderChunk,
      clientCtx,
      "",
      {
        moduleIds: ["/repo/app/global.css"],
        viteMetadata: { importedCss: new Set(["_next/static/css/global.css"]) },
      } as never,
      {} as never,
      {} as never,
    );
    const encoded = Buffer.from(JSON.stringify(["app/comp.tsx"])).toString("base64url");
    const nonFacadeChunk = {
      type: "chunk",
      fileName: "_next/static/chunks/shared.js",
      facadeModuleId: null,
      // Bottom-up order: leaf stylesheet BEFORE importer comp.tsx!
      moduleIds: ["/repo/app/comp.module.css", "/repo/app/comp.tsx"],
      imports: [],
      code: `const x = { css: "${BUILD_DYNAMIC_CSS_PLACEHOLDER_PREFIX}${encoded}", sharedCss: "${BUILD_DYNAMIC_SHARED_CSS_PLACEHOLDER_PREFIX}${encoded}" };`,
      viteMetadata: {
        importedCss: new Set(["_next/static/css/comp.css", "_next/static/css/global.css"]),
      },
    } as unknown as Rollup.OutputChunk;
    const clientBundle: Rollup.OutputBundle = {
      "_next/static/chunks/shared.js": nonFacadeChunk,
    };
    callHook(plugin.generateBundle, clientCtx, {} as never, clientBundle, false);

    expect([...nonFacadeChunk.viteMetadata!.importedCss]).toEqual([
      "_next/static/css/global.css",
      "_next/static/css/comp.css",
    ]);
    expect(nonFacadeChunk.code).toContain(
      `css: ${JSON.stringify(["/_next/static/css/global.css", "/_next/static/css/comp.css"])}`,
    );
    expect(nonFacadeChunk.code).toContain(
      `sharedCss: ${JSON.stringify(["/_next/static/css/global.css"])}`,
    );
  });

  it("handles .module.css sandwiches, multi-module sandwiches, RSC shared .module.css, and re-export barrels", () => {
    const isScanBuild = { value: true };
    const { codeSplittingGroup, rscCodeSplittingGroup, plugin } = createCrossEnvCssPlugin();
    const fakeRscPlugin = {
      name: "rsc:minimal",
      api: {
        manager: {
          get isScanBuild() {
            return isScanBuild.value;
          },
        },
      },
    };
    callHook(plugin.configResolved, {}, { root: "/repo", plugins: [fakeRscPlugin] } as never);

    const rscScanCtx = { environment: { name: "rsc", config: { build: { write: false } } } };
    const ssrScanCtx = { environment: { name: "ssr", config: { build: { write: false } } } };
    callHook(plugin.buildStart, rscScanCtx, {} as never);

    // Cross-env shared stylesheets: global.css and shared-base.module.css
    callHook(plugin.moduleParsed, rscScanCtx, {
      id: "/repo/app/global.css",
      importedIds: [],
    } as never);
    callHook(plugin.moduleParsed, ssrScanCtx, {
      id: "/repo/app/global.css",
      importedIds: [],
    } as never);
    callHook(plugin.moduleParsed, rscScanCtx, {
      id: "/repo/app/shared-base.module.css",
      importedIds: [],
    } as never);
    callHook(plugin.moduleParsed, ssrScanCtx, {
      id: "/repo/app/shared-base.module.css",
      importedIds: [],
    } as never);

    // Case 1: local-reset.css -> global.css -> comp.module.css (should isolate plain local-reset.css in both envs)
    callHook(plugin.moduleParsed, ssrScanCtx, {
      id: "/repo/app/local-reset.css",
      importedIds: [],
    } as never);
    callHook(plugin.moduleParsed, ssrScanCtx, {
      id: "/repo/app/comp.module.css",
      importedIds: [],
    } as never);
    callHook(plugin.moduleParsed, ssrScanCtx, {
      id: "/repo/app/client-comp.tsx",
      importedIds: [
        "/repo/app/local-reset.css",
        "/repo/app/global.css",
        "/repo/app/comp.module.css",
      ],
    } as never);

    // Case 2: mod-a.module.css -> global.css -> mod-b.module.css (both .module.css: RSC isolates mod-b, Client isolates mod-a)
    callHook(plugin.moduleParsed, rscScanCtx, {
      id: "/repo/app/mod-a.module.css",
      importedIds: [],
    } as never);
    callHook(plugin.moduleParsed, rscScanCtx, {
      id: "/repo/app/mod-b.module.css",
      importedIds: [],
    } as never);
    callHook(plugin.moduleParsed, rscScanCtx, {
      id: "/repo/app/dual-mod.tsx",
      importedIds: [
        "/repo/app/mod-a.module.css",
        "/repo/app/global.css",
        "/repo/app/mod-b.module.css",
      ],
    } as never);

    // Case 3: Multi-module transitive sandwich: wrapper.tsx -> child-a.tsx (trans-a.css), global.css, child-b.tsx (trans-b.css)
    callHook(plugin.moduleParsed, ssrScanCtx, {
      id: "/repo/app/trans-a.css",
      importedIds: [],
    } as never);
    callHook(plugin.moduleParsed, ssrScanCtx, {
      id: "/repo/app/trans-b.css",
      importedIds: [],
    } as never);
    callHook(plugin.moduleParsed, ssrScanCtx, {
      id: "/repo/app/child-a.tsx",
      importedIds: ["/repo/app/trans-a.css"],
    } as never);
    callHook(plugin.moduleParsed, ssrScanCtx, {
      id: "/repo/app/child-b.tsx",
      importedIds: ["/repo/app/trans-b.css"],
    } as never);
    callHook(plugin.moduleParsed, ssrScanCtx, {
      id: "/repo/app/wrapper.tsx",
      importedIds: ["/repo/app/child-a.tsx", "/repo/app/global.css", "/repo/app/child-b.tsx"],
    } as never);

    isScanBuild.value = false;
    const rscModules: Record<string, { importedIds: string[] }> = {
      "/repo/app/rsc-layout.tsx": {
        importedIds: ["/repo/app/shared-base.module.css", "/repo/app/server.module.css"],
      },
      "/repo/app/shared-base.module.css": { importedIds: [] },
      "/repo/app/server.module.css": { importedIds: [] },
    };
    const rscCtx = {
      environment: { name: "rsc", config: { build: { write: true } } },
      getModuleInfo: (id: string) => rscModules[id] ?? null,
    };
    callHook(plugin.buildStart, rscCtx, {} as never);

    // Plain CSS side of mixed sandwich is isolated in both envs (zero extra JS chunks for comp.module.css)
    expect(codeSplittingGroup.name("/repo/app/local-reset.css")).toMatch(
      /^vinext-post-shared-css-/,
    );
    expect(rscCodeSplittingGroup.name("/repo/app/local-reset.css")).toMatch(
      /^vinext-post-shared-css-/,
    );
    expect(codeSplittingGroup.name("/repo/app/comp.module.css")).toBeNull();
    expect(rscCodeSplittingGroup.name("/repo/app/comp.module.css")).toBeNull();

    // Dual .module.css sandwich isolates post-shared in RSC and pre-shared in Client
    expect(rscCodeSplittingGroup.name("/repo/app/mod-b.module.css")).toMatch(
      /^vinext-post-shared-css-/,
    );
    expect(rscCodeSplittingGroup.name("/repo/app/mod-a.module.css")).toBeNull();
    expect(codeSplittingGroup.name("/repo/app/mod-a.module.css")).toMatch(
      /^vinext-post-shared-css-/,
    );
    expect(codeSplittingGroup.name("/repo/app/mod-b.module.css")).toBeNull();

    // Multi-module transitive sandwich isolates trans-b.css
    expect(codeSplittingGroup.name("/repo/app/trans-b.css")).toMatch(/^vinext-post-shared-css-/);
    expect(codeSplittingGroup.name("/repo/app/trans-a.css")).toBeNull();

    // RSC shared .module.css: stays in chunk.imports (not importedCss initially),
    // but reorderChunkImportedCss puts it into importedCss BEFORE server.module.css.
    callHook(
      plugin.renderChunk,
      rscCtx,
      "",
      {
        moduleIds: ["/repo/app/shared-base.module.css"],
        viteMetadata: { importedCss: new Set(["_next/static/css/shared-base.css"]) },
      } as never,
      {} as never,
      {} as never,
    );
    const rscLayoutChunk = {
      type: "chunk",
      fileName: "rsc-layout.js",
      facadeModuleId: "/repo/app/rsc-layout.tsx",
      moduleIds: ["/repo/app/server.module.css", "/repo/app/rsc-layout.tsx"],
      imports: ["shared-base.js"],
      viteMetadata: {
        importedCss: new Set(["_next/static/css/server.css"]),
      },
    } as unknown as Rollup.OutputChunk;
    callHook(
      plugin.generateBundle,
      rscCtx,
      {} as never,
      { "rsc-layout.js": rscLayoutChunk },
      false,
    );
    expect([...rscLayoutChunk.viteMetadata!.importedCss]).toEqual([
      "_next/static/css/shared-base.css",
      "_next/static/css/server.css",
    ]);

    // Pure re-export barrel folded out of chunk.moduleIds still resolves client dynamic CSS
    const clientModules: Record<string, { importedIds: string[] }> = {
      "/repo/app/barrel.ts": { importedIds: ["/repo/app/real-comp.tsx"] },
      "/repo/app/real-comp.tsx": { importedIds: ["/repo/app/real-comp.css"] },
    };
    const clientCtx = {
      environment: { name: "client", config: { build: { write: true } } },
      getModuleInfo: (id: string) => clientModules[id] ?? null,
    };
    callHook(plugin.buildStart, clientCtx, {} as never);
    const barrelEncoded = Buffer.from(JSON.stringify(["app/barrel.ts"])).toString("base64url");
    const callerChunk = {
      type: "chunk",
      fileName: "_next/static/chunks/caller.js",
      facadeModuleId: "/repo/app/caller.tsx",
      moduleIds: ["/repo/app/caller.tsx"],
      imports: [],
      code: `const x = { css: "${BUILD_DYNAMIC_CSS_PLACEHOLDER_PREFIX}${barrelEncoded}" };`,
      viteMetadata: { importedCss: new Set<string>() },
    } as unknown as Rollup.OutputChunk;
    const realChunk = {
      type: "chunk",
      fileName: "_next/static/chunks/real-comp.js",
      facadeModuleId: "/repo/app/real-comp.tsx",
      moduleIds: ["/repo/app/real-comp.tsx"],
      imports: [],
      code: "",
      viteMetadata: { importedCss: new Set(["_next/static/css/real-comp.css"]) },
    } as unknown as Rollup.OutputChunk;
    callHook(
      plugin.generateBundle,
      clientCtx,
      {} as never,
      {
        "_next/static/chunks/caller.js": callerChunk,
        "_next/static/chunks/real-comp.js": realChunk,
      },
      false,
    );
    expect(callerChunk.code).toContain(
      `css: ${JSON.stringify(["/_next/static/css/real-comp.css"])}`,
    );
  });
});

describe("toFlightChunks sharedCss encoding", () => {
  it("prefixes only sharedCss entries with CLIENT_REFERENCE_SHARED_CSS_PREFIX", () => {
    expect(
      toFlightChunks({
        file: "/_next/static/chunks/comp.js",
        imports: [],
        css: ["/_next/static/css/global.css", "/_next/static/css/comp.css"],
        sharedCss: ["/_next/static/css/global.css"],
      }),
    ).toEqual([
      `m/_next/static/chunks/comp.js\n${CLIENT_REFERENCE_SHARED_CSS_PREFIX}/_next/static/css/global.css\n/_next/static/css/comp.css`,
      "",
    ]);
  });
});

describe("DynamicPreloadChunks SSR rendering", () => {
  afterEach(() => {
    delete globalThis.__VINEXT_INLINE_CSS__;
    setPagesClientAssets({});
  });

  it("renders <style precedence='dynamic' href> under inlineCss without CSP nonce and falls back to <link> with nonce", () => {
    setPagesClientAssets({
      dynamicPreloads: {
        "app/comp.tsx": ["_next/static/css/comp.css"],
      },
    });
    globalThis.__VINEXT_INLINE_CSS__ = {
      "/_next/static/css/comp.css": ".comp{color:green}",
    };

    const inlineHtml = renderToStaticMarkup(
      React.createElement(DynamicPreloadChunks, {
        moduleIds: ["app/comp.tsx"],
        assets: "styles",
      }),
    );
    expect(inlineHtml).toContain("<style");
    expect(inlineHtml).toContain('data-precedence="dynamic"');
    expect(inlineHtml).toContain('data-href="/_next/static/css/comp.css"');
    expect(inlineHtml).toContain(".comp{color:green}");

    const noncedHtml = renderToStaticMarkup(
      React.createElement(
        ScriptNonceProvider,
        { nonce: "test-nonce" },
        React.createElement(DynamicPreloadChunks, {
          moduleIds: ["app/comp.tsx"],
          assets: "styles",
        }),
      ),
    );
    expect(noncedHtml).toContain("<link");
    expect(noncedHtml).toContain('rel="stylesheet"');
    expect(noncedHtml).toContain('data-precedence="dynamic"');
    expect(noncedHtml).toContain('nonce="test-nonce"');
  });

  it("uses vite-rsc/importer-resources precedence for sharedCss entries (including with deploymentId) and supports basePath with inlineCss", () => {
    const prevDpl = process.env.__VINEXT_DEPLOYMENT_ID;
    try {
      process.env.__VINEXT_DEPLOYMENT_ID = "dpl123";
      const html = renderToStaticMarkup(
        React.createElement(DynamicPreloadChunks, {
          css: ["/_next/static/css/global.css", "/_next/static/css/comp.css"],
          sharedCss: ["/_next/static/css/global.css"],
          assets: "styles",
        }),
      );
      expect(html).toContain(
        'href="/_next/static/css/global.css?dpl=dpl123" crossorigin="" data-precedence="vite-rsc/importer-resources"',
      );
      expect(html).toContain(
        'href="/_next/static/css/comp.css?dpl=dpl123" crossorigin="" data-precedence="dynamic"',
      );
    } finally {
      if (prevDpl === undefined) delete process.env.__VINEXT_DEPLOYMENT_ID;
      else process.env.__VINEXT_DEPLOYMENT_ID = prevDpl;
    }

    globalThis.__VINEXT_INLINE_CSS__ = {
      "/_next/static/css/base.css": ".b{color:green}",
    };
    const basePathInlineHtml = renderToStaticMarkup(
      React.createElement(DynamicPreloadChunks, {
        css: ["/docs/_next/static/css/base.css"],
        assets: "styles",
      }),
    );
    expect(basePathInlineHtml).toContain("<style");
    expect(basePathInlineHtml).toContain('data-precedence="dynamic"');
    expect(basePathInlineHtml).toContain(".b{color:green}");
  });
});

describe("updateAppDevStyle", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("ignores temporary vite-rsc/client-reference SSR links and tags newly injected dev <style> elements", () => {
    const clientRefLink = {
      getAttribute: (name: string) => {
        if (name === "href") return "/app/button.module.css";
        if (name === "data-precedence") return "vite-rsc/client-reference";
        return null;
      },
      href: "http://127.0.0.1:3000/app/button.module.css",
    };
    const injectedStyles: Array<{
      attrs: Record<string, string>;
      setAttribute(k: string, v: string): void;
    }> = [];

    vi.stubGlobal("document", {
      baseURI: "http://127.0.0.1:3000/page",
      head: {
        // querySelectorAll only selects permanent precedences for links, or returns injected <style>s
        querySelectorAll: (selector: string) => {
          if (selector === "style") return injectedStyles;
          return selector.includes("vite-rsc/client-reference") ? [clientRefLink] : [];
        },
      },
    });

    const fallback = vi.fn(() => {
      const style = {
        attrs: {} as Record<string, string>,
        setAttribute(k: string, v: string) {
          this.attrs[k] = v;
        },
      };
      injectedStyles.push(style);
    });
    updateAppDevStyle("id-btn", ".btn{color:blue}", "/app/button.module.css", false, fallback);
    expect(fallback).toHaveBeenCalledWith("id-btn", ".btn{color:blue}");
    expect(injectedStyles).toHaveLength(1);
    expect(injectedStyles[0]!.attrs["data-vinext-dev-css"]).toBe("/app/button.module.css");
  });

  it("skips fallback when React owns a permanent precedence <link> and reloads cleanly on rapid HMR saves", () => {
    let removedOriginal = false;
    const inserted: Array<{
      attrs: Record<string, string>;
      removed: boolean;
      listeners: Record<string, () => void>;
    }> = [];

    type FakeClone = {
      attrs: Record<string, string>;
      removed: boolean;
      listeners: Record<string, () => void>;
      isConnected: boolean;
      getAttribute(name: string): string | null;
      setAttribute(name: string, value: string): void;
      addEventListener(type: string, fn: () => void): void;
      cloneNode(): FakeClone;
      after(node: FakeClone): void;
      remove(): void;
    };
    const makeClone = (): FakeClone => {
      const clone: FakeClone = {
        attrs: {},
        removed: false,
        listeners: {},
        isConnected: true,
        getAttribute(name: string) {
          return this.attrs[name] ?? null;
        },
        setAttribute(name: string, value: string) {
          this.attrs[name] = value;
        },
        addEventListener(type: string, fn: () => void) {
          this.listeners[type] = fn;
        },
        cloneNode() {
          return makeClone();
        },
        after(node: FakeClone) {
          inserted.push(node);
        },
        remove() {
          this.removed = true;
          this.isConnected = false;
        },
      };
      return clone;
    };

    const rscOwnedLink = {
      isConnected: true,
      getAttribute: (name: string) => {
        if (name === "href") return "http://127.0.0.1:3000/app/global.css?t=12345";
        if (name === "data-precedence") return "vite-rsc/importer-resources";
        return null;
      },
      href: "http://127.0.0.1:3000/app/global.css?t=12345",
      cloneNode: () => {
        throw new Error(
          "should not clone vite-rsc/importer-resources links (Vite css-update owns them)",
        );
      },
    };
    const ownedLink = {
      isConnected: true,
      getAttribute: (name: string) => {
        if (name === "href") return "/app/comp.module.css";
        if (name === "data-precedence") return "dynamic";
        return null;
      },
      href: "http://127.0.0.1:3000/app/comp.module.css",
      cloneNode: () => makeClone(),
      after(node: ReturnType<typeof makeClone>) {
        inserted.push(node);
      },
      remove() {
        removedOriginal = true;
        this.isConnected = false;
      },
    };

    vi.stubGlobal("document", {
      baseURI: "http://127.0.0.1:3000/page",
      head: {
        querySelectorAll: () => [rscOwnedLink, ownedLink],
      },
    });

    const fallback = vi.fn();
    // RSC-owned link (even after Vite's css-update appends ?t=...) skips both
    // Vite <style> fallback and manual link cloning
    updateAppDevStyle("id-global", ".g{}", "/app/global.css", true, fallback);
    expect(fallback).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(0);

    // Initial dynamic client module evaluation: skip Vite <style> injection
    updateAppDevStyle("id", ".c{}", "/app/comp.module.css", false, fallback);
    expect(fallback).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(0);

    // Rapid double HMR save on dynamic link before first replacement loads: first pending link is cancelled
    updateAppDevStyle("id", ".c{color:blue}", "/app/comp.module.css", true, fallback);
    updateAppDevStyle("id", ".c{color:green}", "/app/comp.module.css", true, fallback);
    expect(fallback).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(2);
    expect(inserted[0]!.removed).toBe(true);
    expect(inserted[1]!.removed).toBe(false);
    expect(inserted[1]!.attrs.href).toMatch(/^\/app\/comp\.module\.css\?t=\d+$/);
    expect(inserted[1]!.attrs["data-vinext-css-url"]).toBe("/app/comp.module.css");

    // Stale load callback from cancelled first link does not remove original
    inserted[0]!.listeners.load?.();
    expect(removedOriginal).toBe(false);

    // Latest replacement load removes original
    inserted[1]!.listeners.load?.();
    expect(removedOriginal).toBe(true);

    // Unowned stylesheet: delegates to Vite's default updateStyle
    updateAppDevStyle("id2", ".other{}", "/app/other.css", false, fallback);
    expect(fallback).toHaveBeenCalledWith("id2", ".other{}");
  });
});

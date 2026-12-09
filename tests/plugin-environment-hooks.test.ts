/**
 * Plugins whose import hooks act only in some environments leave them out of
 * the others, or narrow them with a native filter, so a build doesn't call
 * into JS for every import of every environment. Each case checks that an
 * environment still gets the hooks that act there, and that a filter still
 * admits every request the handler acts on.
 */
import type { Plugin } from "vite";
import { describe, expect, it } from "vite-plus/test";
import { createAppRouteRuntimePlugin } from "../packages/vinext/src/plugins/app-route-runtime.js";
import { createEmptyAliasPlugin } from "../packages/vinext/src/plugins/empty-alias.js";
import { withoutPluginHooks } from "../packages/vinext/src/plugins/environment.js";
import { createLayoutOwnedGlobalCssPlugin } from "../packages/vinext/src/plugins/layout-owned-global-css.js";
import { createMiddlewareServerOnlyPlugin } from "../packages/vinext/src/plugins/middleware-server-only.js";
import { OgAssetOwnership } from "../packages/vinext/src/plugins/og-asset-ownership.js";
import { createOgInlineFetchAssetsPlugin } from "../packages/vinext/src/plugins/og-assets.js";
import { createTransitiveExternalsPlugin } from "../packages/vinext/src/plugins/transitive-externals.js";

function environment(
  name: string,
  consumer: "client" | "server" = name === "client" ? "client" : "server",
) {
  return { name, config: { consumer } } as unknown as Parameters<
    NonNullable<Plugin["applyToEnvironment"]>
  >[0];
}

async function applied(plugin: Plugin, name: string): Promise<Plugin | boolean> {
  const result = await plugin.applyToEnvironment!(environment(name));
  return result as Plugin | boolean;
}

function filterIds(hook: Plugin["resolveId"]): RegExp[] {
  const filter = (hook as { filter?: { id?: RegExp | RegExp[] } }).filter;
  const id = filter?.id;
  return id === undefined ? [] : Array.isArray(id) ? id : [id];
}

function admits(hook: Plugin["resolveId"], source: string): boolean {
  return filterIds(hook).some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(source);
  });
}

describe("withoutPluginHooks", () => {
  it("keeps the other hooks and drops the named ones and the top-level-only hooks", () => {
    const buildStart = () => {};
    const plugin: Plugin = {
      name: "test",
      enforce: "pre",
      configResolved() {},
      applyToEnvironment: () => true,
      buildStart,
      resolveId: () => null,
    };
    const environmentPlugin = withoutPluginHooks(plugin, ["resolveId"]);
    expect(environmentPlugin).toEqual({ name: "test", enforce: "pre", buildStart });
    // The original stays whole for the environments that need it.
    expect(plugin.resolveId).toBeTypeOf("function");
  });
});

describe("environment-scoped import hooks", () => {
  it("middleware server-only tracking runs only in non-RSC server environments", async () => {
    const plugin = createMiddlewareServerOnlyPlugin({
      getMiddlewarePath: () => null,
      getCanonicalMiddlewarePath: () => null,
      serverOnlyShimPath: "/shim.js",
    });
    expect(await applied(plugin, "ssr")).toBe(true);
    expect(await applied(plugin, "rsc")).toBe(false);
    expect(await applied(plugin, "client")).toBe(false);
  });

  it("layout-owned global CSS keeps its RSC graph hooks and drops resolution there", async () => {
    const plugin = createLayoutOwnedGlobalCssPlugin(() => "/app");
    expect(await applied(plugin, "client")).toBe(true);
    expect(await applied(plugin, "ssr")).toBe(true);
    const rscPlugin = (await applied(plugin, "rsc")) as Plugin;
    expect(rscPlugin.name).toBe(plugin.name);
    expect(rscPlugin.resolveId).toBeUndefined();
    expect(rscPlugin.resolveDynamicImport).toBeUndefined();
    expect(rscPlugin.moduleParsed).toBe(plugin.moduleParsed);
    expect(rscPlugin.buildStart).toBe(plugin.buildStart);
    expect(rscPlugin.buildEnd).toBe(plugin.buildEnd);
    expect(rscPlugin.load).toBe(plugin.load);
  });

  it("the browser build's route-runtime hook only sees requests with a query", async () => {
    const plugin = createAppRouteRuntimePlugin();
    expect(await applied(plugin, "rsc")).toBe(true);
    expect(await applied(plugin, "ssr")).toBe(true);
    const clientPlugin = (await applied(plugin, "client")) as Plugin;
    const hook = clientPlugin.resolveId as { handler: unknown };
    expect(hook.handler).toBe(plugin.resolveId);
    expect(admits(clientPlugin.resolveId, "./page.tsx?__vinext_app_runtime=edge")).toBe(true);
    expect(admits(clientPlugin.resolveId, "./page.tsx?x=1&__vinext_app_runtime=nodejs")).toBe(true);
    expect(admits(clientPlugin.resolveId, "./page.tsx")).toBe(false);
    expect(admits(clientPlugin.resolveId, "react")).toBe(false);
    expect(clientPlugin.transform).toBeUndefined();
  });

  it("resolveAlias false only registers when next.config maps a key to false", async () => {
    let keys: string[] = [];
    const plugin = createEmptyAliasPlugin(() => keys);
    expect(await applied(plugin, "client")).toBe(false);
    keys = ["some-lib"];
    expect(await applied(plugin, "client")).toBe(true);
    expect(await applied(plugin, "rsc")).toBe(true);
  });
});

describe("narrowed resolveId filters", () => {
  function configResolved(plugin: Plugin, config: Record<string, unknown>): void {
    const hook = plugin.configResolved as (config: unknown) => void;
    hook.call({}, config);
  }

  it("transitive externals only see requests for the external packages", () => {
    const plugin = createTransitiveExternalsPlugin({
      getRoot: () => "/project",
      getExternalPackages: () => ["sharp", "@scope/pkg", "dot.name"],
    });
    configResolved(plugin, { root: "/project", resolve: {}, environments: {} });
    for (const request of [
      "sharp",
      "sharp/lib/index.js",
      "@scope/pkg",
      "@scope/pkg/sub",
      "dot.name",
    ]) {
      expect(admits(plugin.resolveId, request), request).toBe(true);
    }
    for (const request of ["sharpie", "react", "@scope/pkg2", "dotxname", "./sharp", "sharp?raw"]) {
      expect(admits(plugin.resolveId, request), request).toBe(false);
    }
  });

  it("transitive externals with no external packages see no request", () => {
    const plugin = createTransitiveExternalsPlugin({
      getRoot: () => "/project",
      getExternalPackages: () => [],
    });
    configResolved(plugin, { root: "/project", resolve: {}, environments: {} });
    expect(admits(plugin.resolveId, "react")).toBe(false);
  });

  it("the @vercel/og asset hook sees every request its ownership tracks", () => {
    const aliases = [
      { find: "@og", replacement: "/vendor/og" },
      { find: /^~fonts\/(.*)$/g, replacement: "/fonts/$1" },
    ];
    const ownership = new OgAssetOwnership();
    ownership.configure("/project", aliases);
    const plugin = createOgInlineFetchAssetsPlugin();
    configResolved(plugin, { command: "build", root: "/project", resolve: { alias: aliases } });

    for (const request of ["@vercel/og", "@og", "@og/index.js", "~fonts/inter.ttf", "react"]) {
      expect(admits(plugin.resolveId, request), request).toBe(true);
    }
    // Every request the ownership tracks passes the filter.
    for (const request of ["@og", "@og/x", "~fonts/a.ttf", "./x.js", "../y.js", "\0virtual"]) {
      if (ownership.shouldTrackImport(request)) {
        expect(admits(plugin.resolveId, request), request).toBe(true);
      }
    }
    for (const request of ["./font.ttf", "../lib/og.js", "\0virtual:x", "/abs/path.js", "@ogx"]) {
      expect(admits(plugin.resolveId, request), request).toBe(false);
    }
  });
});

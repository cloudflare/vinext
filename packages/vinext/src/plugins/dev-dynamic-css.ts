import { readFile } from "node:fs/promises";
import {
  isCSSRequest,
  type DevEnvironment,
  type EnvironmentModuleNode,
  type Plugin,
  type ViteDevServer,
} from "vite";
import type { PluginApi } from "@vitejs/plugin-rsc";
import { resolveClientRuntimeModule } from "../entries/runtime-entry-module.js";
import { isForeignNodeModule } from "../utils/package-name.js";
import { stripViteModuleQuery } from "../utils/path.js";
import { parseProgram, scriptParserLanguage } from "./ast-utils.js";

export const DEV_DYNAMIC_CSS_VIRTUAL_PREFIX = "virtual:vinext-dynamic-css?id=";
const RESOLVED_DEV_DYNAMIC_CSS_PREFIX = `\0${DEV_DYNAMIC_CSS_VIRTUAL_PREFIX}`;
const DEV_DYNAMIC_CSS_PROBE_PREFIX = "virtual:vinext-dynamic-css-probe?id=";
const RESOLVED_DEV_DYNAMIC_CSS_PROBE_PREFIX = `\0${DEV_DYNAMIC_CSS_PROBE_PREFIX}`;
const CSS_LANGS_RE = /\.(?:css|less|sass|scss|styl|stylus|pcss|postcss|sss)(?:$|\?)/;
const SPECIAL_CSS_QUERY_RE = /[?&](?:worker|sharedworker|raw|url|inline|transform-only)\b/;
const VITE_UPDATE_STYLE_CALL_RE = /__vite__updateStyle\s*\(\s*__vite__id\s*,\s*__vite__css\s*\)/;

type RscPluginWithApi = Plugin & {
  api?: PluginApi;
};

function withBase(base: string, url: string): string {
  if (!base || base === "/") return url;
  const normalizedBase = base.endsWith("/") ? base.slice(0, -1) : base;
  return url.startsWith("/") ? `${normalizedBase}${url}` : `${normalizedBase}/${url}`;
}

async function hasUseClientDirectiveOnDisk(filePath: string): Promise<boolean> {
  let source: string;
  try {
    source = await readFile(filePath, "utf-8");
  } catch {
    return false;
  }
  if (!source.includes("use client")) return false;
  try {
    const ast = parseProgram(source, { lang: scriptParserLanguage(filePath) ?? "jsx" });
    for (const statement of ast.body) {
      if (statement.type !== "ExpressionStatement") break;
      const directive =
        "directive" in statement && typeof statement.directive === "string"
          ? statement.directive
          : statement.expression.type === "Literal" &&
              typeof statement.expression.value === "string"
            ? statement.expression.value
            : null;
      if (directive === null) break;
      if (directive === "use client") return true;
    }
  } catch {
    // Unparseable source cannot be confirmed as a `"use client"` boundary.
  }
  return false;
}

/**
 * Dev-only plugin that gives `DynamicPreloadChunks` the CSS URLs of each
 * `next/dynamic` boundary via a virtual module (`virtual:vinext-dynamic-css`)
 * and lets permanent React-owned `<link rel="stylesheet" data-precedence>`
 * stylesheets suppress Vite's duplicate `<style data-vite-dev-id>` injection
 * without any DOM observer or hand-ported Vite URL normalization.
 */
export function createDevDynamicCssPlugin(
  isAppRouterEnabled: () => boolean,
  getTranspiledPackages: () => readonly string[] = () => [],
): Plugin {
  let server: ViteDevServer | undefined;
  let rscApi: PluginApi | undefined;
  let base = "/";
  const devCssUpdatePath = resolveClientRuntimeModule("dev-css-update");
  type DevDynamicCssResult = {
    css: string[];
    sharedCss: string[];
    watchedFiles: Set<string>;
  };
  const inFlightCollections = new Map<string, Promise<DevDynamicCssResult>>();
  // Track files watched by each virtual module per environment manually rather
  // than calling `this.addWatchFile()` in `load()`: calling `addWatchFile()` on
  // client CSS files from an `rsc` virtual module adds those CSS files to the
  // RSC module graph, causing `@vitejs/plugin-rsc`'s `collectCss()` to hoist
  // client-only dynamic CSS into `vite-rsc/importer-resources`. Keying by
  // environment prevents an `rsc` load from wiping `ssr`/`client` watch entries.
  const watchedFilesByEnv = new Map<string, Map<string, Set<string>>>();
  // CSS files already seen in `rsc` so we invalidate cached dynamic-CSS virtual
  // modules the first time a CSS file enters `rsc` after a dynamic boundary
  // already cached `sharedCss: []` (lazy `rscModuleGraph` race).
  const rscSeenCssFiles = new Set<string>();

  function setWatchedFiles(envName: string, virtualId: string, watchedFiles: Set<string>): void {
    let envMap = watchedFilesByEnv.get(envName);
    if (!envMap) {
      envMap = new Map<string, Set<string>>();
      watchedFilesByEnv.set(envName, envMap);
    }
    envMap.set(virtualId, watchedFiles);
  }

  function invalidateVirtualModulesWatchingFile(file: string): void {
    if (!server || watchedFilesByEnv.size === 0) return;
    for (const [envName, envMap] of watchedFilesByEnv) {
      const env = server.environments[envName];
      if (!env) continue;
      for (const [virtualId, files] of envMap) {
        if (!files.has(file)) continue;
        const mod = env.moduleGraph.getModuleById(virtualId);
        if (mod) env.moduleGraph.invalidateModule(mod);
      }
    }
  }

  /**
   * Resolve a filesystem module ID to its canonical Vite `EnvironmentModuleNode`
   * in `clientEnv` using Vite's own import-analysis resolution (so Vite computes
   * the canonical root-relative or outside-root module URL instead of us
   * constructing `/@fs/` strings by hand or polluting `mod.url` with an absolute
   * path).
   */
  async function resolveClientEntryModule(
    clientEnv: DevEnvironment,
    resolvedId: string,
  ): Promise<EnvironmentModuleNode | null> {
    const existing = clientEnv.moduleGraph.getModuleById(resolvedId);
    if (existing) return existing;

    const probeUrl = `${DEV_DYNAMIC_CSS_PROBE_PREFIX}${encodeURIComponent(resolvedId)}`;
    const resolvedProbeId = `\0${probeUrl}`;
    try {
      await clientEnv.transformRequest(probeUrl);
    } catch {
      return null;
    }

    const probeMod = clientEnv.moduleGraph.getModuleById(resolvedProbeId);
    const entryMod =
      clientEnv.moduleGraph.getModuleById(resolvedId) ??
      (probeMod ? [...probeMod.importedModules][0] : undefined);

    if (probeMod) {
      for (const imported of probeMod.importedModules) {
        imported.importers.delete(probeMod);
      }
      probeMod.importedModules.clear();
      clientEnv.moduleGraph.invalidateModule(probeMod);
      clientEnv.moduleGraph.idToModuleMap.delete(resolvedProbeId);
      clientEnv.moduleGraph.urlToModuleMap.delete(probeMod.url);
      if (probeMod.file) {
        clientEnv.moduleGraph.fileToModulesMap.get(probeMod.file)?.delete(probeMod);
      }
    }

    return entryMod ?? null;
  }

  async function isServerComponentImportedFromRsc(
    resolvedId: string,
    watchedFiles: Set<string>,
  ): Promise<boolean> {
    const cleanFile = stripViteModuleQuery(resolvedId);
    if (cleanFile) watchedFiles.add(cleanFile);

    const clientRefMap = rscApi?.manager.clientReferenceMetaMap;
    if (clientRefMap && (resolvedId in clientRefMap || cleanFile in clientRefMap)) {
      return false;
    }

    if (!cleanFile || cleanFile.startsWith("\0")) return true;
    return !(await hasUseClientDirectiveOnDisk(cleanFile));
  }

  async function collectDevDynamicCss(
    resolvedId: string,
    fromRscEnvironment: boolean,
  ): Promise<DevDynamicCssResult> {
    if (!server) return { css: [], sharedCss: [], watchedFiles: new Set() };
    const clientEnv = server.environments.client;
    if (!clientEnv) return { css: [], sharedCss: [], watchedFiles: new Set() };

    const flightKey = `${fromRscEnvironment ? "rsc" : "client"}\0${resolvedId}`;
    const existing = inFlightCollections.get(flightKey);
    if (existing) return existing;

    const promise = (async (): Promise<DevDynamicCssResult> => {
      const watchedFiles = new Set<string>();
      // Never transform a Server Component in `clientEnv`: when an RSC module
      // calls `next/dynamic(() => import("./server-comp"))`, only crawl targets
      // that cross into the client graph (`"use client"`). Modules dynamically
      // imported by Client Components (`ssr`/`client` env) are already inside
      // the client boundary and don't need their own `"use client"` directive.
      if (
        fromRscEnvironment &&
        (await isServerComponentImportedFromRsc(resolvedId, watchedFiles))
      ) {
        return { css: [], sharedCss: [], watchedFiles };
      }

      const entryMod = await resolveClientEntryModule(clientEnv, resolvedId);
      if (!entryMod) return { css: [], sharedCss: [], watchedFiles };

      const transpiledPackages = getTranspiledPackages();
      const visited = new Set<string>();
      const cssUrls: string[] = [];
      const sharedCssUrls: string[] = [];
      const seenCss = new Set<string>();

      const visitUrl = async (url: string): Promise<void> => {
        if (visited.has(url)) return;
        visited.add(url);

        let mod = await clientEnv.moduleGraph.getModuleByUrl(url);
        if (!mod || (!mod.transformResult && !isCSSRequest(mod.id ?? url))) {
          try {
            await clientEnv.transformRequest(url);
          } catch {
            // If the target module cannot be transformed yet (e.g. broken user
            // code), leave CSS collection empty rather than crashing the route.
            return;
          }
          mod = await clientEnv.moduleGraph.getModuleByUrl(url);
        }
        if (!mod) return;
        if (mod.file) watchedFiles.add(mod.file);

        for (const imported of mod.importedModules) {
          const importedId = imported.id ?? imported.url;
          if (!importedId || importedId.startsWith("\0")) continue;
          if (isCSSRequest(importedId)) {
            if (imported.file) watchedFiles.add(imported.file);
            if (SPECIAL_CSS_QUERY_RE.test(importedId)) continue;
            const cssHref = withBase(base, imported.url);
            if (!seenCss.has(cssHref)) {
              seenCss.add(cssHref);
              cssUrls.push(cssHref);
              if (imported.file && rscSeenCssFiles.has(imported.file)) {
                sharedCssUrls.push(cssHref);
              }
            }
          } else if (!isForeignNodeModule(importedId, transpiledPackages)) {
            await visitUrl(imported.url);
          }
        }
      };

      await visitUrl(entryMod.url);
      return { css: cssUrls, sharedCss: sharedCssUrls, watchedFiles };
    })();

    inFlightCollections.set(flightKey, promise);
    try {
      return await promise;
    } finally {
      inFlightCollections.delete(flightKey);
    }
  }

  return {
    name: "vinext:dev-dynamic-css",
    apply: "serve",
    configResolved(config) {
      base = config.base;
      rscApi = (
        config.plugins.find((p) => p.name === "rsc:minimal") as RscPluginWithApi | undefined
      )?.api;
    },
    configureServer(devServer) {
      server = devServer;
    },
    hotUpdate({ file }) {
      invalidateVirtualModulesWatchingFile(file);
    },
    resolveId: {
      filter: { id: /^virtual:vinext-dynamic-css(?:-probe)?\?id=/ },
      handler(source) {
        if (
          source.startsWith(DEV_DYNAMIC_CSS_VIRTUAL_PREFIX) ||
          source.startsWith(DEV_DYNAMIC_CSS_PROBE_PREFIX)
        ) {
          return `\0${source}`;
        }
        return null;
      },
    },
    load: {
      filter: { id: /^\0virtual:vinext-dynamic-css(?:-probe)?\?id=/ },
      async handler(id) {
        if (id.startsWith(RESOLVED_DEV_DYNAMIC_CSS_PROBE_PREFIX)) {
          const targetId = decodeURIComponent(
            id.slice(RESOLVED_DEV_DYNAMIC_CSS_PROBE_PREFIX.length),
          );
          return `import ${JSON.stringify(targetId)};\n`;
        }
        if (!id.startsWith(RESOLVED_DEV_DYNAMIC_CSS_PREFIX)) return null;
        const encodedId = id.slice(RESOLVED_DEV_DYNAMIC_CSS_PREFIX.length);
        const resolvedId = decodeURIComponent(encodedId);
        const envName = this.environment?.name ?? "client";
        const { css, sharedCss, watchedFiles } = await collectDevDynamicCss(
          resolvedId,
          envName === "rsc",
        );
        setWatchedFiles(envName, id, new Set(watchedFiles));
        return `export const css = ${JSON.stringify(css)};\nexport const sharedCss = ${JSON.stringify(sharedCss)};\nexport default css;\n`;
      },
    },
    transform: {
      order: "post",
      filter: {
        id: CSS_LANGS_RE,
      },
      handler(code, id) {
        if (!isAppRouterEnabled()) return null;
        if (this.environment?.name === "rsc") {
          if (!SPECIAL_CSS_QUERY_RE.test(id)) {
            const mod =
              "moduleGraph" in this.environment
                ? this.environment.moduleGraph.getModuleById(id)
                : undefined;
            const file = mod?.file ?? stripViteModuleQuery(id);
            if (file && !rscSeenCssFiles.has(file)) {
              rscSeenCssFiles.add(file);
              invalidateVirtualModulesWatchingFile(file);
            }
          }
          return null;
        }
        if (this.environment?.name !== "client") return null;
        if (!VITE_UPDATE_STYLE_CALL_RE.test(code)) return null;
        if (!("moduleGraph" in this.environment)) return null;

        const mod = this.environment.moduleGraph.getModuleById(id);
        if (!mod?.url) return null;
        const cssUrl = withBase(base, mod.url);

        const wrapped = code.replace(
          VITE_UPDATE_STYLE_CALL_RE,
          [
            `const __vinext__isHmr = Boolean(import.meta.hot && import.meta.hot.data.__vinextCssInit);`,
            `if (import.meta.hot) import.meta.hot.data.__vinextCssInit = true;`,
            `__vinext__updateAppDevStyle(__vite__id, __vite__css, ${JSON.stringify(cssUrl)}, __vinext__isHmr, __vite__updateStyle)`,
          ].join("\n"),
        );

        return {
          code: `import { updateAppDevStyle as __vinext__updateAppDevStyle } from ${JSON.stringify(devCssUpdatePath)};\n${wrapped}`,
          map: null,
        };
      },
    },
  };
}

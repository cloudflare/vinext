import fs from "node:fs";
import path from "pathslash";
import type { ESTree, Plugin } from "vite";
import { packageNameFromSpecifier } from "../utils/package-name.js";
import { parseProgram, staticStringValue, walkAst } from "./ast-utils.js";
import { collectLiteralRequires } from "./require-condition-resolution.js";

/**
 * vinext:server-externals-manifest
 *
 * A `writeBundle` plugin that collects the packages left external by the
 * SSR/RSC bundler and writes them to `<outDir>/vinext-externals.json`.
 *
 * With `noExternal: true`, Vite bundles almost everything — only packages
 * explicitly listed in `ssr.external` / `resolve.external` remain as live
 * imports in the server bundle. Those packages are exactly what a standalone
 * deployment needs in `node_modules/`.
 *
 * The package list comes from the bundler's own import graph (`chunk.imports`
 * + `chunk.dynamicImports`), which is authoritative: no text parsing, no
 * regex, no guessing. Only the `unresolved` classification below also parses
 * an importing module, to check that its own import or `require()` names the
 * package.
 *
 * The written JSON lists the external package names, and the ones the bundler
 * couldn't resolve at all:
 *   { "packages": ["react", "react-dom", "@img/sharp-libvips-dev"],
 *     "unresolved": ["@img/sharp-libvips-dev"] }
 *
 * The bundler leaves external a `require()` it can't resolve inside a
 * try/catch, such as sharp's `require("@img/sharp-libvips-dev/include")` (an
 * unguarded one fails the build). Rolldown doesn't say which externals it
 * decided that way, so two `resolveId` observers bracket each resolution: one
 * runs first, one last. A plugin, Vite's `ssr.external` (which carries
 * `serverExternalPackages`) or the `external` option externalizes an import
 * before the last one, or, for a function `external`, once Rolldown can't
 * resolve it: an `options` hook wraps the final `external` option and records
 * the calls Rolldown makes to it that return true. A plugin can resolve an
 * import itself first with
 * `this.resolve(..., { skipSelf: true })`, which reaches both observers, then
 * still return `{ external: true }`: its own resolution then reaches the first
 * observer but not the last. An import is unresolved only when every
 * resolution of it that started also reached the end unresolved, and a package
 * is `unresolved` only when every import of it in the bundle is. When a
 * plugin of the environment's own (resolved) list can decide an import outside
 * the brackets (a `resolveId` with order "pre" before the first observer, a
 * `resolveId` or `options` hook with order "post" after the last, or any
 * `resolveDynamicImport`), every external of that environment stays resolved.
 *
 * `emitStandaloneOutput` reads this file and uses it as the seed list for the
 * BFS `node_modules/` copy, replacing the old regex-scan approach.
 */
export type ServerExternalsManifest = {
  packages: string[];
  unresolved: string[];
};

function isServerEnvironment(name: string | undefined): name is "rsc" | "ssr" {
  return name === "rsc" || name === "ssr";
}

type HookWithOrder = { order?: string | null } | ((...args: never[]) => unknown) | undefined;

function hookOrder(hook: HookWithOrder): string | null | undefined {
  return typeof hook === "object" ? hook.order : undefined;
}

/**
 * Whether `resolveStart` and `manifest` bracket every hook in an environment's
 * plugins (after `applyToEnvironment`) that can decide an import.
 */
function observersEncloseResolution(
  plugins: readonly Plugin[],
  startName: string,
  endName: string,
): boolean {
  const start = plugins.findIndex((plugin) => plugin.name === startName);
  const end = plugins.findIndex((plugin) => plugin.name === endName);
  if (start === -1 || end === -1) return false;
  return plugins.every((plugin, index) => {
    if (plugin.resolveDynamicImport) return false;
    const resolveIdOrder = hookOrder(plugin.resolveId as HookWithOrder);
    if (index < start) return resolveIdOrder !== "pre";
    if (index > end) {
      return resolveIdOrder !== "post" && hookOrder(plugin.options as HookWithOrder) !== "post";
    }
    return true;
  });
}

function importKey(importer: string, specifier: string): string {
  return `${importer}\0${specifier}`;
}

/** Whether the module's own import, export, `import()` or `require()` names `specifier`. */
function importsSpecifier(
  code: string | null | undefined,
  moduleId: string,
  specifier: string,
): boolean {
  if (code == null || !code.includes(specifier)) return false;
  // A call of a local `require` binding isn't an import.
  if (collectLiteralRequires(code, moduleId).some((call) => call.specifier === specifier)) {
    return true;
  }
  let program: ESTree.Program;
  try {
    program = parseProgram(code);
  } catch {
    // CommonJS grammar admits what a CommonJS file may have and ESM may not,
    // such as a top-level `return`.
    try {
      program = parseProgram(code, { sourceType: "commonjs" });
    } catch {
      // Code that doesn't parse can't show the import, so the package stays
      // required.
      return false;
    }
  }
  let found = false;
  walkAst(program, (node) => {
    if (found) return false;
    if (
      (node.type === "ImportDeclaration" ||
        node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        node.type === "ImportExpression") &&
      staticStringValue(node.source) === specifier
    ) {
      found = true;
    }
  });
  return found;
}

/**
 * `[resolveStart, manifest]`: `resolveStart` has to come before any plugin
 * that resolves bare imports; `manifest` writes the file.
 */
export function createServerExternalsManifestPlugins(): [Plugin, Plugin] {
  // Accumulate external specifiers across all server environments (rsc + ssr).
  // Both environments run writeBundle; we merge their results so Pages Router
  // builds (ssr only) and App Router builds (rsc + ssr) both produce a
  // complete manifest.
  const externals = new Set<string>();
  // Per server environment and import: how many resolutions started, and how
  // many reached the end unresolved.
  const startedResolutions = new Map<string, Map<string, number>>();
  const unresolvedResolutions = new Map<string, Map<string, number>>();
  // Per server environment: the packages some resolved import names ("all"
  // when every import resolved).
  const resolvedImportPackages = new Map<string, Set<string> | "all">();
  // Imports a call Rolldown made to the `external` option took.
  // Per server environment, reset for each build like the counts.
  const externalOptionImports = new Map<string, Set<string>>();
  // Per server environment: whether the brackets enclose every hook that can
  // decide an import.
  const enclosedEnvironments = new Set<string>();
  const unresolvedExternals = new Set<string>();
  const resolvedExternals = new Set<string>();
  let outDir: string | null = null;

  const count = (counts: Map<string, Map<string, number>>, envName: string, key: string) => {
    let envCounts = counts.get(envName);
    if (!envCounts) counts.set(envName, (envCounts = new Map()));
    envCounts.set(key, (envCounts.get(key) ?? 0) + 1);
  };

  const resolveStart: Plugin = {
    name: "vinext:server-externals-manifest:resolve-start",
    apply: "build",
    enforce: "pre",
    // Each build counts its own resolutions: the RSC pipeline reuses these
    // plugins for its scan builds.
    buildStart: {
      order: "pre",
      handler() {
        const envName = this.environment?.name;
        if (!isServerEnvironment(envName)) return;
        startedResolutions.delete(envName);
        unresolvedResolutions.delete(envName);
        externalOptionImports.delete(envName);
        if (
          observersEncloseResolution(this.environment.plugins, resolveStart.name, manifest.name)
        ) {
          enclosedEnvironments.add(envName);
        } else {
          enclosedEnvironments.delete(envName);
        }
      },
    },
    resolveId: {
      order: "pre",
      // Bare specifiers only: relative, absolute and virtual ids aren't packages.
      filter: { id: /^[^./\0]/ },
      handler(specifier, importer) {
        const envName = this.environment?.name;
        if (importer && isServerEnvironment(envName)) {
          count(startedResolutions, envName, importKey(importer, specifier));
        }
        return null;
      },
    },
  };

  const manifest: Plugin = {
    name: "vinext:server-externals-manifest",
    apply: "build",
    enforce: "post",

    options: {
      order: "post",
      handler(inputOptions) {
        const envName = this.environment?.name;
        const external = inputOptions.external;
        if (!isServerEnvironment(envName) || typeof external !== "function") return null;
        return {
          ...inputOptions,
          external(id, importer, isResolved) {
            const result = external(id, importer, isResolved);
            if (result && importer) {
              let imports = externalOptionImports.get(envName);
              if (!imports) externalOptionImports.set(envName, (imports = new Set()));
              imports.add(importKey(importer, id));
            }
            return result;
          },
        };
      },
    },

    resolveId: {
      order: "post",
      filter: { id: /^[^./\0]/ },
      handler(specifier, importer) {
        const envName = this.environment?.name;
        if (importer && isServerEnvironment(envName)) {
          count(unresolvedResolutions, envName, importKey(importer, specifier));
        }
        return null;
      },
    },

    generateBundle() {
      const envName = this.environment?.name;
      if (!isServerEnvironment(envName)) return;
      const unresolved = unresolvedResolutions.get(envName);
      if (!unresolved || !enclosedEnvironments.has(envName)) {
        resolvedImportPackages.set(envName, "all");
        return;
      }
      const started = startedResolutions.get(envName);
      const externalImports = externalOptionImports.get(envName);
      const imports = new Set(
        [...unresolved]
          .filter(([key, n]) => started?.get(key) === n && !externalImports?.has(key))
          .map(([key]) => key),
      );
      const packages = new Set<string>();
      for (const moduleId of this.getModuleIds()) {
        const info = this.getModuleInfo(moduleId);
        if (!info) continue;
        for (const imported of [...info.importedIds, ...info.dynamicallyImportedIds]) {
          const pkg = packageNameFromSpecifier(imported);
          if (!pkg) continue;
          // A plugin can probe a package with `this.resolve()`, then resolve
          // another import to it, so an unresolved resolution of the id only
          // counts when the module's own import, export, `import()` or
          // `require()` names it.
          const unresolvedImport =
            imports.has(importKey(moduleId, imported)) &&
            importsSpecifier(info.code, moduleId, imported);
          if (!unresolvedImport) packages.add(pkg);
        }
      }
      resolvedImportPackages.set(envName, packages);
    },

    writeBundle: {
      sequential: true,
      order: "post",
      handler(options, bundle) {
        const envName = this.environment?.name;
        // Only collect from server environments (rsc = App Router RSC build,
        // ssr = Pages Router SSR build or App Router SSR build).
        if (!isServerEnvironment(envName)) return;

        const dir = options.dir;
        if (!dir) return;

        // Use the first server env's outDir parent as the canonical server dir.
        // For Pages Router: options.dir IS dist/server.
        // For App Router RSC: options.dir is dist/server.
        // For App Router SSR: options.dir is dist/server/ssr.
        // We always want dist/server as the manifest location.
        if (!outDir) {
          // The server bundle outputs to dist/server for all environments except
          // App Router SSR, which outputs to dist/server/ssr. We always want
          // dist/server as the manifest location. Rather than hard-coding "ssr",
          // treat any sub-directory of dist/server (basename !== "server") as a
          // sub-env and walk up one level. This handles any future sub-directory
          // environments (e.g. "edge") without code changes.
          // Note: using basename rather than a walk-up avoids misfiring when a
          // user's project path contains a "server" segment above the dist output
          // (e.g. /home/user/server/my-app/).
          outDir = path.basename(dir) === "server" ? dir : path.dirname(dir);
        }

        const bundleFiles = new Set(Object.keys(bundle));
        for (const item of Object.values(bundle)) {
          if (item.type !== "chunk") continue;
          // In Rollup output, item.imports normally contains filenames of other
          // chunks in the bundle. But externalized packages remain as bare npm
          // specifiers (e.g. "react", "@mdx-js/react") since they were never
          // bundled into chunk files. packageNameFromSpecifier filters out chunk
          // filenames (relative/absolute paths) and extracts the package name from
          // bare specifiers — which is exactly what the standalone BFS needs.
          for (const specifier of [...item.imports, ...item.dynamicImports]) {
            if (bundleFiles.has(specifier)) {
              continue;
            }
            const pkg = packageNameFromSpecifier(specifier);
            if (!pkg) continue;
            externals.add(pkg);
            // Without the module graph, take every external as resolved.
            const resolvedPackages = resolvedImportPackages.get(envName);
            if (resolvedPackages instanceof Set && !resolvedPackages.has(pkg)) {
              unresolvedExternals.add(pkg);
            } else {
              resolvedExternals.add(pkg);
            }
          }
        }

        // After the last expected writeBundle call, flush to disk.
        // We flush on every call since we don't know ahead of time how many
        // environments will fire — overwriting with the accumulated set is safe.
        if (outDir && fs.existsSync(outDir)) {
          const manifestPath = path.join(outDir, "vinext-externals.json");
          const contents: ServerExternalsManifest = {
            packages: [...externals],
            unresolved: [...unresolvedExternals].filter((pkg) => !resolvedExternals.has(pkg)),
          };
          fs.writeFileSync(manifestPath, JSON.stringify(contents, null, 2) + "\n", "utf-8");
        }
      },
    },
  };

  return [resolveStart, manifest];
}

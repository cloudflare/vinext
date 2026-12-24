import fs from "node:fs";
import path from "pathslash";
import type { Plugin } from "vite";
import { packageNameFromSpecifier } from "../utils/package-name.js";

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
 * Using the bundler's own import graph (`chunk.imports` + `chunk.dynamicImports`)
 * is authoritative: no text parsing, no regex, no guessing.
 *
 * The written JSON lists the external package names, and the ones the bundler
 * couldn't resolve at all:
 *   { "packages": ["react", "react-dom", "@img/sharp-libvips-dev"],
 *     "unresolved": ["@img/sharp-libvips-dev"] }
 *
 * The bundler leaves external a `require()` it can't resolve inside a
 * try/catch, such as sharp's `require("@img/sharp-libvips-dev/include")` (an
 * unguarded one fails the build). Such an import reaches this plugin's
 * `resolveId`, which runs last, unresolved: a plugin, Vite's `ssr.external`
 * (which carries `serverExternalPackages`) or the `external` option externalizes
 * an import before that, or, for a function `external`, once Rolldown can't
 * resolve it. A package is `unresolved` only when every import of it in the
 * bundle came through that way.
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

type ExternalsConfig = {
  build?: { rolldownOptions?: { external?: unknown }; rollupOptions?: { external?: unknown } };
};

/**
 * Whether a function `external` option takes an import nothing resolved.
 * Rolldown asks it once more, with `isResolved` set and the same importer,
 * after it fails to resolve the import itself.
 */
function externalizesUnresolvedImport(
  config: ExternalsConfig | undefined,
  specifier: string,
  importer: string,
): boolean {
  const external =
    config?.build?.rolldownOptions?.external ?? config?.build?.rollupOptions?.external;
  if (typeof external !== "function") return false;
  try {
    return Boolean(external(specifier, importer, true));
  } catch {
    // Rolldown makes the same call, so the build reports the error itself.
    return false;
  }
}

function importKey(importer: string, specifier: string): string {
  return `${importer}\0${specifier}`;
}

export function createServerExternalsManifestPlugin(): Plugin {
  // Accumulate external specifiers across all server environments (rsc + ssr).
  // Both environments run writeBundle; we merge their results so Pages Router
  // builds (ssr only) and App Router builds (rsc + ssr) both produce a
  // complete manifest.
  const externals = new Set<string>();
  // Per server environment: the imports no plugin or `external` option
  // resolved, and the packages some other import names ("all" when every
  // import resolved).
  const unresolvedImports = new Map<string, Set<string>>();
  const resolvedImportPackages = new Map<string, Set<string> | "all">();
  const unresolvedExternals = new Set<string>();
  const resolvedExternals = new Set<string>();
  let outDir: string | null = null;

  return {
    name: "vinext:server-externals-manifest",
    apply: "build",
    enforce: "post",

    resolveId: {
      order: "post",
      // Bare specifiers only: relative, absolute and virtual ids aren't packages.
      filter: { id: /^[^./\0]/ },
      handler(specifier, importer) {
        const envName = this.environment?.name;
        if (!importer || !isServerEnvironment(envName)) return null;
        const config = (this.environment as { config?: ExternalsConfig }).config;
        if (externalizesUnresolvedImport(config, specifier, importer)) return null;
        let imports = unresolvedImports.get(envName);
        if (!imports) unresolvedImports.set(envName, (imports = new Set()));
        imports.add(importKey(importer, specifier));
        return null;
      },
    },

    generateBundle() {
      const envName = this.environment?.name;
      if (!isServerEnvironment(envName)) return;
      const imports = unresolvedImports.get(envName);
      if (!imports) {
        resolvedImportPackages.set(envName, "all");
        return;
      }
      const packages = new Set<string>();
      for (const moduleId of this.getModuleIds()) {
        const info = this.getModuleInfo(moduleId);
        if (!info) continue;
        for (const imported of [...info.importedIds, ...info.dynamicallyImportedIds]) {
          const pkg = packageNameFromSpecifier(imported);
          if (pkg && !imports.has(importKey(moduleId, imported))) packages.add(pkg);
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
          const manifest: ServerExternalsManifest = {
            packages: [...externals],
            unresolved: [...unresolvedExternals].filter((pkg) => !resolvedExternals.has(pkg)),
          };
          fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");
        }
      },
    },
  };
}

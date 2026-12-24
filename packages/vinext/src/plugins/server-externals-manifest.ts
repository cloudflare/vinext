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
 * The written JSON lists the external package names, and which of them the
 * config externalizes explicitly (`resolve.external`, which carries
 * `ssr.external` and `serverExternalPackages`, or `build.rolldownOptions.external`):
 *   { "packages": ["react", "react-dom", "@img/sharp-libvips-dev"],
 *     "explicit": ["react", "react-dom"] }
 *
 * The bundler also leaves external a `require()` it can't resolve inside a
 * try/catch, such as sharp's `require("@img/sharp-libvips-dev/include")`. An
 * unguarded import it can't resolve fails the build, so an external that is
 * neither explicit nor installed is one of those guarded requires.
 *
 * `emitStandaloneOutput` reads this file and uses it as the seed list for the
 * BFS `node_modules/` copy, replacing the old regex-scan approach.
 */
export type ServerExternalsManifest = {
  packages: string[];
  explicit: string[];
};

type ExternalOption =
  | boolean
  | string
  | RegExp
  | readonly (string | RegExp)[]
  | ((id: string, parentId: string | undefined, isResolved: boolean) => unknown)
  | undefined;

type ExternalsConfig = {
  resolve?: { external?: unknown };
  build?: { rolldownOptions?: { external?: unknown }; rollupOptions?: { external?: unknown } };
};

function matchesExternalOption(option: unknown, specifier: string, packageName: string): boolean {
  const external = option as ExternalOption;
  if (external === true) return true;
  if (typeof external === "string") {
    return external === specifier || packageNameFromSpecifier(external) === packageName;
  }
  if (external instanceof RegExp) return external.test(specifier);
  if (Array.isArray(external)) {
    return external.some((entry) => matchesExternalOption(entry, specifier, packageName));
  }
  if (typeof external === "function") {
    try {
      return Boolean(external(specifier, undefined, false));
    } catch {
      // A user external function that throws on this call shape decides
      // nothing about the specifier; treat it as not explicit.
      return false;
    }
  }
  return false;
}

function isExplicitExternal(
  config: ExternalsConfig | undefined,
  specifier: string,
  packageName: string,
): boolean {
  if (!config) return false;
  return (
    matchesExternalOption(config.resolve?.external, specifier, packageName) ||
    matchesExternalOption(
      config.build?.rolldownOptions?.external ?? config.build?.rollupOptions?.external,
      specifier,
      packageName,
    )
  );
}
export function createServerExternalsManifestPlugin(): Plugin {
  // Accumulate external specifiers across all server environments (rsc + ssr).
  // Both environments run writeBundle; we merge their results so Pages Router
  // builds (ssr only) and App Router builds (rsc + ssr) both produce a
  // complete manifest.
  const externals = new Set<string>();
  const explicit = new Set<string>();
  let outDir: string | null = null;

  return {
    name: "vinext:server-externals-manifest",
    apply: "build",
    enforce: "post",

    writeBundle: {
      sequential: true,
      order: "post",
      handler(options, bundle) {
        const envName = this.environment?.name;
        // Only collect from server environments (rsc = App Router RSC build,
        // ssr = Pages Router SSR build or App Router SSR build).
        if (envName !== "rsc" && envName !== "ssr") return;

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
            const config = (this.environment as { config?: ExternalsConfig } | undefined)?.config;
            if (isExplicitExternal(config, specifier, pkg)) explicit.add(pkg);
          }
        }

        // After the last expected writeBundle call, flush to disk.
        // We flush on every call since we don't know ahead of time how many
        // environments will fire — overwriting with the accumulated set is safe.
        if (outDir && fs.existsSync(outDir)) {
          const manifestPath = path.join(outDir, "vinext-externals.json");
          const manifest: ServerExternalsManifest = {
            packages: [...externals],
            explicit: [...explicit],
          };
          fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");
        }
      },
    },
  };
}

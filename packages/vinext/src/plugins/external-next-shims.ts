import fs from "node:fs";
import MagicString from "magic-string";
import path from "pathslash";
import { parseAst, type Plugin, type Rollup } from "vite";
import { EXTERNAL_NEXT_SHIMS_MANIFEST } from "../server/external-next-shims.js";
import { findPackageDir } from "../utils/installed-package.js";
import { VIRTUAL_PREFIX } from "../utils/virtual-module.js";
import { isServerEnvironment } from "./environment.js";

const VIRTUAL_EXTERNAL_NEXT_SHIMS = "virtual:vinext-external-next-shims";
const RESOLVED_EXTERNAL_NEXT_SHIMS = VIRTUAL_PREFIX + VIRTUAL_EXTERNAL_NEXT_SHIMS;

// A `next/...` string literal, quoted as in `require("next/image")`,
// `import ... from 'next/image'` or a compiled `import("next/image")`.
const NEXT_SPECIFIER_RE = /["'](next(?:\/[^"'\s]+)?)["']/g;
const SCANNED_EXTENSIONS = new Set([".js", ".cjs", ".mjs"]);
// Larger files are bundles of something else (a WASM blob, a minified
// browser build), not code that would require `next`.
const MAX_SCANNED_FILE_BYTES = 4 * 1024 * 1024;

type ExternalNextShimsPluginOptions = {
  getRoot: () => string;
  /** The app's `serverExternalPackages`: the packages Node loads natively. */
  getExternalPackages: () => readonly string[];
  /** Every specifier vinext's alias table sends to a shim. */
  getShimSpecifiers: () => Iterable<string>;
  /** Workers (Cloudflare, Nitro on workerd) bundle everything: no native externals. */
  isWorkerRuntime: () => boolean;
  /** The server entries that load the registry first. */
  entryIds: readonly string[];
  /** In dev, Pages Router modules load without an entry, so each loads it. */
  getPagesDir: () => string | null;
  /** server/external-next-shims, the runtime half. */
  runtimeModule: string;
  /**
   * Specifiers mapped for one environment besides the scanned `next/*` ones:
   * React, when the SSR environment bundles it, so a Pages Router dependency
   * loaded from node_modules renders with the bundle's copy.
   */
  getEnvironmentSpecifiers?: (environmentName: string, mode: string) => Iterable<string>;
  /**
   * Packages Node loads natively for one environment besides
   * `getExternalPackages`: the Pages Router dependencies the SSR build leaves
   * in node_modules (plugins/pages-node-externals.ts), whose `next/*`
   * imports are mapped the same way.
   */
  getEnvironmentExternalPackages?: (environmentName: string) => readonly string[];
};

function readDependencyNames(packageDir: string): string[] {
  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  return [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ];
}

function scanFiles(dir: string, visit: (file: string) => void): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) scanFiles(file, visit);
    else if (entry.isFile() && SCANNED_EXTENSIONS.has(path.extname(entry.name))) visit(file);
  }
}

/**
 * The shimmed `next/*` specifiers that the app's server externals, and the
 * packages they depend on (which Node loads natively too), reference. Only
 * those are mapped, so the server bundle carries no shim the app doesn't
 * otherwise reach.
 */
export function findExternalNextSpecifiers(
  root: string,
  externalPackages: readonly string[],
  shimSpecifiers: ReadonlySet<string>,
): string[] {
  const found = new Set<string>();
  const visited = new Set<string>();
  const queue = externalPackages.map((name) => ({ name, fromDir: root }));
  while (queue.length > 0) {
    const { name, fromDir } = queue.shift()!;
    // `next` keeps its own `next/*` imports; react has none.
    if (name === "next" || name === "react" || name === "react-dom") continue;
    const foundDir = findPackageDir(fromDir, name);
    if (!foundDir) continue;
    const packageDir = fs.realpathSync(foundDir);
    if (visited.has(packageDir)) continue;
    visited.add(packageDir);
    scanFiles(packageDir, (file) => {
      if (fs.statSync(file).size > MAX_SCANNED_FILE_BYTES) return;
      for (const match of fs.readFileSync(file, "utf8").matchAll(NEXT_SPECIFIER_RE)) {
        if (shimSpecifiers.has(match[1]!)) found.add(match[1]!);
      }
    });
    for (const dependency of readDependencyNames(packageDir)) {
      queue.push({ name: dependency, fromDir: packageDir });
    }
  }
  return [...found].sort();
}

/**
 * The registry module: imports each mapped specifier as this environment
 * resolves it (to vinext's shim) and hands the modules to the runtime, which
 * installs Node's resolution hooks (server/external-next-shims.ts).
 */
export function createExternalNextShimsRegistrySource(
  runtimeModule: string,
  environmentName: string,
  specifiers: readonly string[],
): string {
  return [
    `import { provideExternalNextShims } from ${JSON.stringify(runtimeModule)};`,
    ...specifiers.map(
      (specifier, index) => `import * as __vinext_shim_${index} from ${JSON.stringify(specifier)};`,
    ),
    `provideExternalNextShims(${JSON.stringify(environmentName)}, {`,
    ...specifiers.map(
      (specifier, index) => `  ${JSON.stringify(specifier)}: __vinext_shim_${index},`,
    ),
    `});`,
    "",
  ].join("\n");
}

export type ExportNamesContext = Pick<Rollup.PluginContext, "getModuleInfo" | "resolve">;

/**
 * Every name a bundled module exports. Rolldown's `ModuleInfo.exports`, like
 * Rollup's, lists the module's own names and one `"*"` per `export * from`,
 * without the names behind it (rolldown_common/src/module/normal_module.rs,
 * `to_module_info`, v1.2.9). So each star target is resolved and read in
 * turn; as in ES modules, a star re-export never carries `default`. `null`
 * when the module isn't in the graph.
 */
export async function collectExportNames(
  context: ExportNamesContext,
  id: string,
  seen: Set<string>,
): Promise<Set<string> | null> {
  const info = context.getModuleInfo(id);
  if (!info) return null;
  seen.add(id);
  const names = new Set(info.exports.filter((name) => name !== "*"));
  if (!info.exports.includes("*") || info.code === null) return names;
  for (const statement of parseAst(info.code, { lang: "js" }).body) {
    if (statement.type !== "ExportAllDeclaration" || statement.exported !== null) continue;
    const target = await context.resolve(statement.source.value, id);
    if (!target || target.external || seen.has(target.id)) continue;
    for (const name of (await collectExportNames(context, target.id, seen)) ?? []) {
      if (name !== "default") names.add(name);
    }
  }
  return names;
}

/**
 * Sends a server external's `next/*` imports to vinext's shims: the build
 * and dev half of server/external-next-shims.ts. Each Node server entry (and
 * in dev each Pages Router module) imports a registry module first, and each
 * server environment's build records the mapped specifiers and their export
 * names, which the prod server (and on Nitro a runtime plugin, see
 * build/nitro-external-next-shims.ts) registers before the entry links.
 */
export function createExternalNextShimsPlugin(options: ExternalNextShimsPluginOptions): Plugin {
  let specifiers: string[] | undefined;
  // The `next/*` specifiers each environment's own externals reference.
  const environmentSpecifiers = new Map<string, string[]>();
  const getSpecifiers = (environmentName: string, mode: string): string[] => {
    if (options.isWorkerRuntime()) return [];
    specifiers ??= findExternalNextSpecifiers(
      options.getRoot(),
      options.getExternalPackages(),
      new Set(options.getShimSpecifiers()),
    );
    let scanned = environmentSpecifiers.get(environmentName);
    if (!scanned) {
      const packages = options.getEnvironmentExternalPackages?.(environmentName) ?? [];
      scanned =
        packages.length > 0
          ? findExternalNextSpecifiers(
              options.getRoot(),
              packages,
              new Set(options.getShimSpecifiers()),
            )
          : [];
      environmentSpecifiers.set(environmentName, scanned);
    }
    const extra = options.getEnvironmentSpecifiers?.(environmentName, mode) ?? [];
    return [...new Set([...specifiers, ...scanned, ...extra])].sort();
  };
  // The shim each specifier resolved to, per environment, for the manifest.
  const resolvedShims = new Map<string, Map<string, string>>();

  return {
    name: "vinext:external-next-shims",
    applyToEnvironment: (environment) => isServerEnvironment(environment),
    buildStart() {
      specifiers = undefined;
      environmentSpecifiers.clear();
      // Rolldown hoists a chunk's external imports above the code it inlines,
      // so a registry inlined into the server entry would run after the
      // externals the entry imports: one that requires a mapped specifier
      // while it evaluates (a compiled component's
      // `_interopDefault(require("styled-jsx/style"))`) would read it before
      // it was provided. In its own chunk the registry is an import of the
      // entry, placed before the externals, so Node evaluates it first.
      if (
        this.environment.mode === "build" &&
        getSpecifiers(this.environment.name, this.environment.mode).length > 0
      ) {
        this.emitFile({
          type: "chunk",
          id: VIRTUAL_EXTERNAL_NEXT_SHIMS,
          name: "vinext-external-next-shims",
        });
      }
    },
    resolveId: {
      // A hook without a filter runs in JS for every resolution of the build.
      filter: { id: /^virtual:vinext-external-next-shims$/ },
      handler(id) {
        if (id === VIRTUAL_EXTERNAL_NEXT_SHIMS) return RESOLVED_EXTERNAL_NEXT_SHIMS;
      },
    },
    load: {
      // A hook without a filter runs in JS for every module load of the build.
      filter: { id: /^\0virtual:vinext-external-next-shims$/ },
      async handler(id) {
        if (id !== RESOLVED_EXTERNAL_NEXT_SHIMS) return;
        const mapped = getSpecifiers(this.environment.name, this.environment.mode);
        const resolved = new Map<string, string>();
        for (const specifier of mapped) {
          const shim = await this.resolve(specifier, RESOLVED_EXTERNAL_NEXT_SHIMS);
          if (shim && !shim.external) resolved.set(specifier, shim.id);
        }
        resolvedShims.set(this.environment.name, resolved);
        return createExternalNextShimsRegistrySource(
          options.runtimeModule,
          this.environment.name,
          mapped,
        );
      },
    },
    transform(code, id) {
      const pagesDir = this.environment.mode === "dev" ? options.getPagesDir() : null;
      const loadsRegistry =
        options.entryIds.includes(id) || (!!pagesDir && id.startsWith(`${pagesDir}/`));
      if (
        !loadsRegistry ||
        getSpecifiers(this.environment.name, this.environment.mode).length === 0
      ) {
        return;
      }
      const output = new MagicString(code);
      output.prepend(`import ${JSON.stringify(VIRTUAL_EXTERNAL_NEXT_SHIMS)};\n`);
      return { code: output.toString(), map: output.generateMap({ hires: "boundary" }) };
    },
    async generateBundle() {
      const resolved = resolvedShims.get(this.environment.name);
      if (!resolved || resolved.size === 0) return;
      const manifest: Record<string, string[]> = {};
      for (const [specifier, shimId] of resolved) {
        const exports = await collectExportNames(this, shimId, new Set());
        if (exports) manifest[specifier] = [...exports].sort();
      }
      this.emitFile({
        type: "asset",
        fileName: EXTERNAL_NEXT_SHIMS_MANIFEST,
        source: `${JSON.stringify(manifest, null, 2)}\n`,
      });
    },
  };
}

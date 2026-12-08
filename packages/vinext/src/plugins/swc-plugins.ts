/**
 * `experimental.swcPlugins`: SWC Wasm plugins that Next.js runs on every
 * app module it compiles.
 *
 * Next.js passes them to its SWC transform as `jsc.experimental.plugins`,
 * each name resolved from the project directory
 * (`getBaseSWCOptions`, packages/next/src/build/swc/options.ts:118-139):
 *
 *     require.resolve(name, configDir ? { paths: [configDir] } : undefined)
 *
 * so a package name resolves to the `.wasm` its package.json `main` names,
 * and `./plugin.wasm` resolves against the project directory. They run in
 * every layer, server and client alike, on app code and `transpilePackages`
 * (Turbopack applies them to non-foreign code). SWC gives a plugin the
 * environment name as its `Env` context; Next.js runs `next dev` with
 * `development` and `next build` with `production`
 * (test/e2e/swc-plugins-env).
 *
 * SWC compiles each Wasm plugin once and caches the module under
 * `jsc.experimental.cacheRoot`, which Next.js points at `<distDir>/cache/swc`
 * (build/swc/options.ts:139, build/webpack-config.ts:549). vinext's
 * `<distDir>/cache` is `.vinext/cache`, and `.vinext/dev/cache` in dev, as
 * Next.js's dev distDir is `<distDir>/dev` (see
 * build/server-actions-encryption-key.ts).
 *
 * vinext runs the installed Next.js SWC transform (plugins/next-swc.ts) with
 * those plugins before Vite's own compiler. The transform also compiles JSX
 * and TypeScript, as the emotion transform does; a `@jsxImportSource` pragma
 * the emotion plugin added before it is honoured by SWC's automatic runtime.
 */
import { createRequire } from "node:module";
import path, { toSlash } from "pathslash";
import type { Plugin } from "vite";
import { isForeignNodeModule } from "../utils/package-name.js";
import { stripViteModuleQuery } from "../utils/path.js";
import { SCRIPT_MODULE_ID_RE } from "./ast-utils.js";
import { nextSwcTransformOptions, type NextSwcLoader } from "./next-swc.js";

/** The SWC plugin cache directory, Next.js's `<distDir>/cache/swc`. */
export function swcPluginsCacheRoot(root: string, development: boolean): string {
  return development
    ? path.join(root, ".vinext", "dev", "cache", "swc")
    : path.join(root, ".vinext", "cache", "swc");
}

/**
 * Next.js's resolution of `experimental.swcPlugins`
 * (build/swc/options.ts:118-123): entries that aren't `[name, options]`
 * pairs are dropped, and each name is resolved with Node's resolver from the
 * directory that holds next.config. A name that doesn't resolve throws
 * Node's "Cannot find module" error, which fails the build as in Next.js.
 */
export function resolveSwcPlugins(
  swcPlugins: readonly unknown[],
  configDir: string,
): Array<[string, unknown]> {
  const require = createRequire(path.join(configDir, "package.json"));
  return swcPlugins
    .filter((entry): entry is [string, unknown] => Array.isArray(entry))
    .map(([name, options]) => [toSlash(require.resolve(name, { paths: [configDir] })), options]);
}

type SwcPluginsPluginOptions = {
  loader: NextSwcLoader;
  getSwcPlugins: () => ReadonlyArray<[string, unknown]>;
  /** `transpilePackages`, whose modules Next.js compiles as app code. */
  getTranspilePackages?: () => readonly string[];
  /** JSX runtime Next.js selects without a tsconfig `jsxImportSource`. */
  getImportSource?: (environmentName: string) => string | undefined;
  /** vinext's own package directory, whose shims are not app code. */
  vinextPackageRoot?: string;
};

export function createSwcPluginsPlugin(options: SwcPluginsPluginOptions): Plugin {
  let development = false;
  let root = "";
  // Resolved once per configured list: resolution reads the file system.
  let resolved: {
    source: ReadonlyArray<[string, unknown]>;
    plugins: Array<[string, unknown]>;
  } | null = null;
  const vinextRoot = options.vinextPackageRoot ? `${toSlash(options.vinextPackageRoot)}/` : null;

  function resolvedPlugins(): Array<[string, unknown]> {
    const source = options.getSwcPlugins();
    if (resolved?.source !== source) {
      resolved = { source, plugins: resolveSwcPlugins(source, root) };
    }
    return resolved.plugins;
  }

  return {
    name: "vinext:swc-plugins",
    enforce: "pre",
    configResolved(config) {
      development = config.command === "serve";
      root = config.root;
    },
    applyToEnvironment() {
      // Every layer: Next.js's SWC loader passes the plugins for server,
      // React Server Components and browser compiles alike.
      return options.getSwcPlugins().length > 0;
    },
    transform: {
      filter: { id: SCRIPT_MODULE_ID_RE },
      async handler(code, id) {
        if (id.startsWith("\0")) return null;
        const file = toSlash(stripViteModuleQuery(id));
        if (vinextRoot && file.startsWith(vinextRoot)) return null;
        if (isForeignNodeModule(file, options.getTranspilePackages?.() ?? [])) return null;
        const plugins = resolvedPlugins();
        if (plugins.length === 0) return null;
        const compiler = await options.loader.getCompiler("experimental.swcPlugins");
        const result = await compiler.transform(
          code,
          nextSwcTransformOptions({
            id,
            development,
            compilerOptions: options.loader.getCompilerOptions(),
            importSource: options.getImportSource?.(this.environment?.name ?? "client"),
            plugins,
            pluginsCacheRoot: swcPluginsCacheRoot(root, development),
          }),
        );
        return { code: result.code, map: result.map ?? null };
      },
    },
  };
}

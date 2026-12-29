import fs from "node:fs";
import { createRequire } from "node:module";
import path from "pathslash";
import { parse, type DevEnvironment, type Environment, type Plugin } from "vite";
import { canonicalizeFilePath, stripViteModuleQuery } from "../utils/path.js";
import { isUnknownRecord } from "../utils/record.js";
import { runsOnModuleRunner } from "./commonjs-module-runner.js";

/**
 * The loaders native addons use to find their compiled binary relative to
 * their own installed location. Turbopack models these same modules as
 * well-known functions and resolves the binary itself, which is why such
 * packages render in `next dev`: turbopack/crates/turbopack-ecmascript/src/utils.rs
 * (`NodeBindings`, `NodeGypBuild`, `NodePreGyp`) in Next.js.
 */
const NATIVE_ADDON_LOADERS = ["bindings", "node-gyp-build", "@mapbox/node-pre-gyp", "node-pre-gyp"];

// A `.js`, `.cjs` or `.jsx` file under node_modules, with no query or only
// Vite's `?v=` dep version: the files Node itself loads as CommonJS
// JavaScript (its `require` loads an unknown extension such as `.jsx` with
// its `.js` loader). TypeScript stays in Vite's pipeline: Node won't strip
// types in node_modules.
const NODE_MODULES_FILE_RE = /[\\/]node_modules[\\/][^?#]+\.(?:c?js|jsx)(?:\?v=[\w-]+)?$/;
// The real file must be one Node loads as JavaScript, too, behind a
// synthetic id that only ends in `.js`: a `.js`, `.cjs` or `.jsx` file, or,
// as an exports map's `require` target (`"require": "./main"`), a file
// without an extension, which Node loads as CommonJS.
const JAVASCRIPT_FILE_RE = /\.(?:c?js|jsx)$/;

/**
 * The installed package that owns `file`: its name, and its root, the
 * directory below the file's last `node_modules` segment (two for a scoped
 * package). Null for a file that isn't inside an installed package.
 */
function installedPackage(file: string): { name: string; root: string } | null {
  const marker = "/node_modules/";
  const index = file.lastIndexOf(marker);
  if (index === -1) return null;
  const segments = file.slice(index + marker.length).split("/");
  const nameLength = segments[0]?.startsWith("@") ? 2 : 1;
  if (segments.length <= nameLength) return null;
  const name = segments.slice(0, nameLength).join("/");
  return { name, root: file.slice(0, index + marker.length) + name };
}

/**
 * Whether the package at `packageRoot` loads a native addon: it ships a
 * `binding.gyp` (node-gyp's input), or depends on one of the loaders above.
 */
function isNativeAddonPackage(packageRoot: string): boolean {
  if (fs.existsSync(path.join(packageRoot, "binding.gyp"))) return true;
  let packageJson: unknown;
  try {
    const text = fs.readFileSync(path.join(packageRoot, "package.json"), "utf-8");
    // Node accepts a package.json that starts with a UTF-8 byte order mark.
    packageJson = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    // A package without a readable package.json declares no loader.
    return false;
  }
  if (!isUnknownRecord(packageJson)) return false;
  return ["dependencies", "optionalDependencies"].some((field) => {
    const dependencies = packageJson[field];
    return (
      isUnknownRecord(dependencies) &&
      NATIVE_ADDON_LOADERS.some((loader) => Object.hasOwn(dependencies, loader))
    );
  });
}

/**
 * Keeps a dependency that loads a native addon out of Vite's module runner in
 * dev, on Node targets.
 *
 * Dev server environments force `noExternal: true`, so the module runner
 * evaluates such a package. Its loader (`bindings` and the like) finds the
 * binary from the path of the file that calls it, read off the stack trace,
 * and under the module runner that lookup lands outside the package, so the
 * page fails to render. Externalizing the package, as `serverExternalPackages`
 * does, fixes it, but the dev server can't know these packages up front
 * without scanning dependencies at startup.
 *
 * So the check runs when the module runner first loads a CommonJS file of an
 * installed package: when the package loads a native addon, the file's code
 * becomes a one-line module that loads the file with Node's own `require`.
 * Node then loads the package, its loader and its binary from their installed
 * location, as it does for an external package, and the CommonJS conversion
 * gives importers its `module.exports` as it would the original file's.
 *
 * Vite's dev import analysis ignores `external: true` from `resolveId`, so a
 * plugin can't externalize a bare import found at request time there.
 */
/**
 * The real package roots the project root resolves `packageNames` to, the way
 * Node looks a bare name up. A configured name can be an alias (a pnpm
 * `npm:` alias) whose real directory carries a different name.
 */
function resolvePackageRoots(root: string, packageNames: ReadonlySet<string>): Set<string> {
  const roots = new Set<string>();
  if (packageNames.size === 0) return roots;
  const lookupPaths = createRequire(path.join(root, "package.json")).resolve.paths("package") ?? [];
  for (const name of packageNames) {
    for (const lookupPath of lookupPaths) {
      const candidate = path.join(lookupPath, name);
      if (fs.existsSync(candidate)) {
        roots.add(canonicalizeFilePath(candidate));
        break;
      }
    }
  }
  return roots;
}

export function createDevNativeAddonExternalsPlugin(options: {
  getRoot: () => string;
  isEnabled: () => boolean;
  /**
   * Packages the server must bundle (`transpilePackages`,
   * `optimizePackageImports`): they stay in Vite's pipeline, as
   * `mergeServerExternalPackages` keeps them out of the external defaults.
   */
  getBundledPackages: () => ReadonlySet<string>;
  /** Whether `id` is a dependency file Node loads as CommonJS. */
  isCommonJsDependency: (id: string) => boolean;
  /**
   * The file a synthetic `require`-condition id (`<file>.vinext-require.js`,
   * from vinext:require-condition-resolution) loads, or undefined for any
   * other id.
   */
  conditionalRequireTargetFile: (id: string) => string | undefined;
}): Plugin {
  // Package roots already checked, so each package's files cost one check.
  // Bounded by the installed packages the dev server loads.
  const nativeAddonPackages = new Map<string, boolean>();
  // The real roots of the bundled packages, by the set they were resolved
  // from, resolved only once a native-addon package is found.
  const bundledPackageRoots = new WeakMap<ReadonlySet<string>, Set<string>>();
  const isBundledPackage = (installed: { name: string; root: string }): boolean => {
    const bundled = options.getBundledPackages();
    if (bundled.has(installed.name)) return true;
    let roots = bundledPackageRoots.get(bundled);
    if (!roots) {
      roots = resolvePackageRoots(options.getRoot(), bundled);
      bundledPackageRoots.set(bundled, roots);
    }
    return roots.has(canonicalizeFilePath(installed.root));
  };

  return {
    name: "vinext:dev-native-addon-externals",
    apply: "serve",
    enforce: "pre",
    applyToEnvironment(environment) {
      return options.isEnabled() && runsOnModuleRunner(environment);
    },
    load: {
      filter: { id: NODE_MODULES_FILE_RE },
      async handler(id) {
        // A `require` of a package whose exports map has a distinct `require`
        // target loads that file under a synthetic id: use the real file,
        // which may have no extension.
        const targetFile = options.conditionalRequireTargetFile(id);
        const file = targetFile ?? stripViteModuleQuery(id);
        if (
          !JAVASCRIPT_FILE_RE.test(file) &&
          !(targetFile !== undefined && path.extname(file) === "")
        ) {
          return null;
        }
        if (!path.isAbsolute(file)) return null;
        // The dependency optimizer's output is bundled ESM, not the package.
        const environment: Environment = this.environment;
        if ((environment as DevEnvironment).depsOptimizer?.isOptimizedDepFile(id)) return null;
        const installed = installedPackage(file);
        if (!installed) return null;
        let isNative = nativeAddonPackages.get(installed.root);
        if (isNative === undefined) {
          isNative = isNativeAddonPackage(installed.root);
          nativeAddonPackages.set(installed.root, isNative);
        }
        // An ES module stays in the module runner: loading it with `require`
        // needs Node's require(esm), which not every supported Node has.
        if (!isNative || !options.isCommonJsDependency(id) || isBundledPackage(installed)) {
          return null;
        }
        // The package scope says CommonJS, but an old-style `module` entry (ESM
        // in a package without `"type": "module"`) is an ES module by Node's
        // syntax detection. As vinext:commonjs-module-runner does, only a file
        // that parses as CommonJS counts: ESM syntax doesn't. Nor does JSX
        // syntax, in a `.jsx` file: Node's `require` can't parse it, so Vite's
        // pipeline keeps transforming it.
        let code: string;
        try {
          code = await fs.promises.readFile(file, "utf-8");
        } catch {
          // An unreadable file is left to Vite's own load, which reports it.
          return null;
        }
        const parsed = await parse("file.js", code, {
          lang: "js",
          sourceType: "commonjs",
          preserveParens: false,
        });
        if (parsed.errors.length > 0) return null;
        const literal = JSON.stringify(file);
        return `module.exports = require("node:module").createRequire(${literal})(${literal});\n`;
      },
    },
  };
}

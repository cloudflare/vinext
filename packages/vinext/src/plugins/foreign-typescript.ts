import fs from "node:fs";
import path, { toSlash } from "pathslash";
import type { Plugin } from "vite";
import { isForeignNodeModule } from "../utils/package-name.js";
import { stripViteModuleQuery } from "../utils/path.js";
import { parseProgram } from "./ast-utils.js";

/** TypeScript sources (not declaration files) inside node_modules, by path (not query or hash). */
export const FOREIGN_TYPESCRIPT_ID_RE = /\/node_modules\/[^?#]+\.(?:[cm]?ts|tsx)(?:[?#].*)?$/;
const DECLARATION_FILE_RE = /^[^?#]*\.d\.[cm]?ts(?:[?#].*)?$/;

const NODE_MODULES_PACKAGE_RE = /\/node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*\/node_modules\/)/;

/** Whether a `turbopack.rules` glob can match a TypeScript file. */
function mayMatchTypeScript(glob: string): boolean {
  const extension = /^\*\.([^*/{}[\]?]+)$/.exec(glob)?.[1];
  // `*.worker.ts` has the extension `worker.ts`, which ends in `.ts`.
  return extension === undefined || /(?:^|\.)(?:[cm]?ts|tsx)$/.test(extension);
}

function isInNodeModules(filePath: string): boolean {
  try {
    return toSlash(fs.realpathSync(filePath)).includes("/node_modules/");
  } catch {
    return true;
  }
}

function packageNameOf(id: string): string | null {
  return NODE_MODULES_PACKAGE_RE.exec(id)?.[1] ?? null;
}

/**
 * Whether a TypeScript file is valid plain JavaScript. webpack parses a
 * foreign `.ts` file as JavaScript, so it only fails on TypeScript (or JSX)
 * syntax; Turbopack fails on any foreign TypeScript file.
 */
function parsesAsJavaScript(code: string): boolean {
  try {
    parseProgram(code, { lang: "js" });
    return true;
  } catch {
    // webpack parses `javascript/auto` as a module first and, when that
    // fails, retries as a script with `allowReturnOutsideFunction`
    // (webpack/lib/javascript/JavascriptParser.js). OXC's `commonjs` source
    // type is that script mode: it allows a top-level `return`.
    try {
      parseProgram(code, { lang: "js", sourceType: "commonjs" });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * The error `next build` reports for a foreign TypeScript file. Turbopack,
 * the default bundler, has no module type for it and prints
 * `emit_unknown_module_type_error` (turbopack-core/src/issue/module.rs): the
 * file, then the severity and title, then the description.
 */
function createUnknownModuleTypeError(root: string, filePath: string): Error {
  const relativePath = path.relative(root, filePath);
  return new Error(
    `${relativePath.startsWith(".") ? relativePath : `./${relativePath}`}\n` +
      "Error: Unknown module type\n" +
      "This module doesn't have an associated type. Use a known file extension, or register a loader for it.\n\n" +
      "Read more: https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopack#configuring-webpack-loaders",
  );
}

/**
 * webpack's loader rule only matches these TypeScript extensions
 * (`codeCondition` in build/webpack-config.ts), so `.mts`/`.cts` files never
 * reach its SWC loader.
 */
const WEBPACK_TYPESCRIPT_ID_RE = /\.tsx?(?:\?.*)?$/;

/**
 * node_modules paths webpack compiles anyway (`babelIncludeRegexes` in
 * build/webpack-config.ts).
 */
const WEBPACK_INCLUDED_PATH_RES = [
  /next\/dist\/(esm\/)?shared\/lib/,
  /next\/dist\/(esm\/)?client/,
  /next\/dist\/(esm\/)?pages/,
  /\/(strip-ansi|ansi-regex|styled-jsx)\//,
];

/**
 * Source text that makes Next's SWC loader compile a node_modules file in
 * App Router layers (FORCE_TRANSPILE_CONDITIONS in next-swc-loader.ts).
 * `import(` is added on the server, where Cache Components makes it count.
 */
const FORCE_TRANSPILE_RE = /next\/font|next\/dynamic|use server|use client|use cache/;
const SERVER_FORCE_TRANSPILE_RE =
  /next\/font|next\/dynamic|use server|use client|use cache|import\s*\(/;

/**
 * Fail the build on TypeScript in a dependency that isn't in
 * `transpilePackages`, like `next build`. Next.js only compiles TypeScript in
 * app code: Turbopack's foreign-code condition (next-core/src/util.rs)
 * leaves TypeScript in node_modules without a module type, and webpack's SWC
 * loader excludes node_modules, so its JavaScript parser fails on the
 * TypeScript syntax. Vite compiles TypeScript everywhere, so without this
 * check such an app builds on vinext but not on Next.js.
 *
 * Only cases both bundlers reject fail. A file passes when:
 * - Turbopack compiles it: its package is in `transpilePackages`;
 * - webpack compiles it: a `.ts`/`.tsx` file in an `optimizePackageImports`
 *   package (Next's defaults included) or a `babelIncludeRegexes` path, or
 *   one whose source matches the SWC loader's force-transpile conditions
 *   (App Router layers);
 * - it isn't compiled into a bundle Next.js builds: the `ssr` environment
 *   (Next.js externalizes Pages Router server dependencies, and App Router
 *   client components are also compiled for the client), or a server
 *   external package in the RSC environment;
 * - it parses as JavaScript (as a module, or as a script that may `return`);
 * - next.config has a `webpack` function, which may add a loader for it.
 * Dev is skipped as well.
 */
export function createForeignTypeScriptPlugin(options: {
  getTranspiledPackages: () => readonly string[];
  getOptimizedPackages: () => readonly string[];
  getServerExternalPackages: () => readonly string[];
  getTurbopackRuleGlobs: () => readonly string[];
  hasCustomWebpackConfig?: () => boolean;
}): Plugin {
  let root = "";
  return {
    name: "vinext:foreign-typescript",
    apply: "build",
    enforce: "pre",
    configResolved(config) {
      root = config.root;
    },
    transform: {
      filter: { id: { include: FOREIGN_TYPESCRIPT_ID_RE, exclude: DECLARATION_FILE_RE } },
      handler(code, id) {
        // A turbopack.rules entry can give a foreign file a module type, so
        // don't guess: skip the check when a rule might match TypeScript.
        if (options.getTurbopackRuleGlobs().some(mayMatchTypeScript)) return null;
        // Next runs the user's `webpack()` after building its own rules, so
        // it can append a loader that compiles dependency TypeScript under
        // `next build --webpack`. vinext doesn't keep those rules, so skip.
        if (options.hasCustomWebpackConfig?.()) return null;
        const environment = this.environment?.name;
        if (environment !== "client" && environment !== "rsc") return null;
        if (id.startsWith("\0")) return null;
        const filePath = stripViteModuleQuery(id);
        if (!isForeignNodeModule(filePath, options.getTranspiledPackages())) return null;
        if (WEBPACK_TYPESCRIPT_ID_RE.test(filePath)) {
          if (!isForeignNodeModule(filePath, options.getOptimizedPackages())) return null;
          if (WEBPACK_INCLUDED_PATH_RES.some((re) => re.test(filePath))) return null;
          if ((environment === "rsc" ? SERVER_FORCE_TRANSPILE_RE : FORCE_TRANSPILE_RE).test(code)) {
            return null;
          }
        }
        if (environment === "rsc") {
          const packageName = packageNameOf(filePath);
          if (packageName && options.getServerExternalPackages().includes(packageName)) return null;
        }
        if (parsesAsJavaScript(code)) return null;
        // Next resolves symlinks, so a linked workspace package
        // (`resolve.preserveSymlinks`) is app code there.
        if (!isInNodeModules(filePath)) return null;
        throw createUnknownModuleTypeError(root, filePath);
      },
    },
  };
}

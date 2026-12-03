import path from "pathslash";
import type { Plugin } from "vite";
import { isForeignNodeModule } from "../utils/package-name.js";
import { parseProgram } from "./ast-utils.js";

/** TypeScript sources (not declaration files) inside node_modules. */
export const FOREIGN_TYPESCRIPT_ID_RE = /\/node_modules\/.+\.(?:[cm]?ts|tsx)(?:\?.*)?$/;
const DECLARATION_FILE_RE = /\.d\.[cm]?ts(?:\?.*)?$/;

const NODE_MODULES_PACKAGE_RE = /\/node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*\/node_modules\/)/;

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
    return false;
  }
}

/**
 * The error `next build` reports for a foreign TypeScript file. Turbopack,
 * the default bundler, has no module type for it and prints
 * `emit_unknown_module_type_error` (turbopack-core/src/issue/module.rs): the
 * file, then the severity and title, then the description.
 */
export function createUnknownModuleTypeError(root: string, filePath: string): Error {
  const relativePath = path.relative(root, filePath);
  return new Error(
    `${relativePath.startsWith(".") ? relativePath : `./${relativePath}`}\n` +
      "Error: Unknown module type\n" +
      "This module doesn't have an associated type. Use a known file extension, or register a loader for it.\n\n" +
      "Read more: https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopack#configuring-webpack-loaders",
  );
}

/**
 * Fail the build on TypeScript in a dependency that isn't in
 * `transpilePackages`, like `next build`. Next.js only compiles TypeScript in
 * app code: Turbopack's foreign-code condition (next-core/src/util.rs)
 * leaves TypeScript in node_modules without a module type, and webpack's SWC
 * loader excludes node_modules, so its JavaScript parser fails on the
 * TypeScript syntax. Vite compiles TypeScript everywhere, so without this
 * check such an app builds on vinext but not on Next.js.
 *
 * Only cases both bundlers reject fail: the file must be foreign, compiled
 * into a bundle Next.js builds (the client, or the RSC environment for a
 * package that isn't a server external), and contain syntax that isn't
 * JavaScript. The `ssr` environment is skipped: Next.js externalizes Pages
 * Router server dependencies, and App Router client components are also
 * compiled for the client. Dev is skipped as well.
 */
export function createForeignTypeScriptPlugin(options: {
  getTranspiledPackages: () => readonly string[];
  getServerExternalPackages: () => readonly string[];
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
        const environment = this.environment?.name;
        if (environment !== "client" && environment !== "rsc") return null;
        if (id.startsWith("\0")) return null;
        const filePath = id.replace(/\?.*$/, "");
        if (!isForeignNodeModule(filePath, options.getTranspiledPackages())) return null;
        if (environment === "rsc") {
          const packageName = packageNameOf(filePath);
          if (packageName && options.getServerExternalPackages().includes(packageName)) return null;
        }
        if (parsesAsJavaScript(code)) return null;
        throw createUnknownModuleTypeError(root, filePath);
      },
    },
  };
}

import path from "pathslash";
import type { Plugin } from "vite";
import { getMetadataImageHandlerError } from "../server/metadata-image-handler.js";
import { stripViteModuleQuery } from "../utils/path.js";
import {
  getAstName,
  parseProgram,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
} from "./ast-utils.js";

/**
 * Whether a module has a default export, read without running it. `undefined`
 * means it can't be told: a module with no `import` or `export` statement may
 * be CommonJS, whose default only shows at runtime.
 *
 * Ported from Next.js `getLoaderModuleExports` in
 * packages/next/src/build/webpack/loaders/utils.ts (vercel/next.js#102835):
 * an ES module has a default from `export default`, `export { x as default }`
 * or `export { default } from "..."`; `export * from "..."` never re-exports
 * one.
 */
export function readModuleHasDefaultExport(code: string, id: string): boolean | undefined {
  const ast = parseProgram(code, { lang: scriptParserLanguage(id) ?? "jsx" });
  let isModule = false;
  for (const statement of ast.body) {
    // oxlint-disable-next-line typescript/switch-exhaustiveness-check
    switch (statement.type) {
      case "ExportDefaultDeclaration":
        return true;
      case "ExportNamedDeclaration":
        for (const specifier of statement.specifiers) {
          if (getAstName(specifier.exported) === "default") return true;
        }
        // TypeScript erases type-only statements, so they don't make the
        // compiled file an ES module.
        if (statement.exportKind !== "type") isModule = true;
        break;
      case "ExportAllDeclaration":
        if (getAstName(statement.exported) === "default") return true;
        if (statement.exportKind !== "type") isModule = true;
        break;
      case "ImportDeclaration":
        if (statement.importKind !== "type") isModule = true;
        break;
      // `export = value` is CommonJS once compiled: its default only shows
      // at runtime, as for a module without imports or exports.
    }
  }
  return isModule ? false : undefined;
}

/**
 * Fails a metadata image route (`icon`, `apple-icon`, `opengraph-image`,
 * `twitter-image` with a page extension) whose ES module has no default
 * export, as Next.js does since vercel/next.js#102835. Such a file is most
 * often a shared component named like a route (`app/components/icon.tsx`),
 * and without the check the app built and the URL answered 404.
 *
 * The build fails on the module, before any page data is collected. In dev
 * the RSC entry imports every metadata route module up front, so throwing
 * here would break every route; instead the module gets a default export that
 * throws the same error, and only the metadata route answers 500, as in
 * `next dev`.
 */
// The file names a metadata image route can have (`icon1.tsx`,
// `opengraph-image.page.tsx`), to skip every other module before the route
// lookup.
const METADATA_IMAGE_FILE_RE = /\/(?:icon|apple-icon|opengraph-image|twitter-image)\d?\.[^/]+$/;

export function createMetadataImageDefaultExportPlugin(options: {
  getRoot: () => string;
  isMetadataImageRouteFile: (filePath: string) => boolean;
}): Plugin {
  return {
    name: "vinext:metadata-image-default-export",
    enforce: "pre",
    applyToEnvironment(environment) {
      return environment.config.consumer === "server";
    },
    transform: {
      filter: { id: METADATA_IMAGE_FILE_RE },
      handler(code, id) {
        if (!SCRIPT_MODULE_ID_RE.test(id)) return null;
        const filePath = stripViteModuleQuery(id);
        if (!METADATA_IMAGE_FILE_RE.test(filePath)) return null;
        if (!options.isMetadataImageRouteFile(filePath)) return null;
        if (readModuleHasDefaultExport(code, filePath) !== false) return null;

        const displayPath = path.relative(options.getRoot(), filePath);
        const error = getMetadataImageHandlerError(displayPath);
        if (this.environment?.config?.command === "build") throw error;
        return {
          code: `${code}\nexport default function __vinextMissingMetadataImageDefault() {\n  throw new Error(${JSON.stringify(error.message)});\n}\n`,
          map: null,
        };
      },
    },
  };
}

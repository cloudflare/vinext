/**
 * `next-mdx-import-source-file`: the MDX provider import source `@next/mdx`
 * gives its loaders (`providerImportSource`), so compiled MDX imports
 * `useMDXComponents` from it. It resolves to the app's `mdx-components` file,
 * or a fallback when the app has none.
 *
 * `@next/mdx` (packages/next-mdx/index.js) aliases it for each bundler:
 * - Turbopack, with `TURBOPACK` set (as vinext loads next.config):
 *   `resolveAlias: { 'next-mdx-import-source-file':
 *   '@vercel/turbopack-next/mdx-import-source' }`. That target is a virtual
 *   package only Turbopack knows: next-core next_import_map.rs
 *   (`insert_next_shared_aliases`, `mdx_import_source_file`) maps it to the
 *   first of `./mdx-components`, `./src/mdx-components`, `@mdx-js/react` and
 *   `@next/mdx/mdx-components.js` that resolves from the project root.
 * - webpack: the same alternatives as an alias array, `src/` first.
 *
 * vinext loads next.config as Turbopack does, so it resolves both requests
 * with Turbopack's alternatives. The virtual target never reaches Vite's
 * resolver (config/next-config.ts leaves that alias out of `aliases`), where
 * it would fail as a package that isn't installed.
 */
import path from "pathslash";
import type { Plugin } from "vite";
import { escapeRegExp } from "../utils/regex.js";

export const MDX_IMPORT_SOURCE_FILE = "next-mdx-import-source-file";
export const TURBOPACK_MDX_IMPORT_SOURCE = "@vercel/turbopack-next/mdx-import-source";

/** next-core next_import_map.rs, `insert_next_shared_aliases`, in order. */
const MDX_IMPORT_SOURCE_ALTERNATIVES = [
  "./mdx-components",
  "./src/mdx-components",
  "@mdx-js/react",
  "@next/mdx/mdx-components.js",
];

export function createMdxImportSourcePlugin(getRoot: () => string): Plugin {
  return {
    name: "vinext:mdx-import-source",
    enforce: "pre",
    resolveId: {
      filter: {
        id: new RegExp(
          `^(?:${escapeRegExp(MDX_IMPORT_SOURCE_FILE)}|${escapeRegExp(TURBOPACK_MDX_IMPORT_SOURCE)})$`,
        ),
      },
      async handler(_source, _importer, options) {
        // Turbopack resolves each alternative from the project directory, not
        // from the importing MDX file.
        const projectImporter = path.join(getRoot(), "package.json");
        for (const request of MDX_IMPORT_SOURCE_ALTERNATIVES) {
          const resolved = await this.resolve(request, projectImporter, {
            ...options,
            skipSelf: true,
          });
          if (resolved) return resolved;
        }
        return null;
      },
    },
  };
}

import MagicString from "magic-string";
import path from "pathslash";

/**
 * Per-build server values (build ID, preview credentials, draft-mode,
 * prerender and revalidate secrets, RSC build identity) differ on every build
 * of identical source. Inlining them where they are read changes the bytes, and
 * so the content hash, of each chunk that reads one. Every chunk that imports such a chunk then changes its
 * import specifier and gets a new name too, so one build renames most of the
 * server output.
 *
 * Builds instead read them as properties of one binding, imported from a leaf
 * module with a fixed file name at the output root. Only that module changes
 * between builds, the way `@vitejs/plugin-rsc` keeps its encryption key in
 * `__vite_rsc_encryption_key.js`.
 */
export const BUILD_VALUES_MODULE = "__vinext_build_values.js";
const BUILD_VALUES_BINDING = "__vinext_build_values";
// The free name the defines read. No module declares it: only the import that
// renderChunk appends binds it, so a later bundler that inlines the leaf module
// (Nitro re-bundles vinext's server output) leaves no free reference behind.
const BUILD_VALUES_REFERENCE_NAME = "__vinextBuildValues";
const BUILD_VALUES_REFERENCE = new RegExp(`(?<![\\w$])${BUILD_VALUES_REFERENCE_NAME}(?![\\w$])`);
const BUILD_VALUES_IMPORT_BINDING = new RegExp(`\\bas\\s+${BUILD_VALUES_REFERENCE_NAME}(?![\\w$])`);

// Generated server entries read their per-build values through the same
// server defines, so no literal ends up in the entry's chunks.
export const BUILD_ID_REFERENCE = "process.env.__VINEXT_BUILD_ID";
export const DRAFT_MODE_SECRET_REFERENCE = "process.env.__VINEXT_DRAFT_MODE_SECRET";
export const PRERENDER_SECRET_REFERENCE = "process.env.__VINEXT_PRERENDER_SECRET";

/** `process.env.<name>` defines that read each value from the leaf module. */
export function createBuildValueDefines(
  values: Readonly<Record<string, string>>,
): Record<string, string> {
  const defines: Record<string, string> = {};
  for (const name of Object.keys(values)) {
    defines[`process.env.${name}`] = `${BUILD_VALUES_REFERENCE_NAME}.${name}`;
  }
  return defines;
}

export function buildValuesModuleSource(values: Readonly<Record<string, string>>): string {
  return `export const ${BUILD_VALUES_BINDING} = ${JSON.stringify(values)};\n`;
}

const BUILD_VALUES_SPECIFIER = new RegExp(
  `["'\`](?:\\.{1,2}/)+(?:[^"'\`]*/)?${BUILD_VALUES_MODULE.replace(".", "\\.")}["'\`]`,
);

/**
 * Whether a finished chunk imports the leaf module. Its specifier survives
 * minification, which may rename the imported binding.
 */
export function importsBuildValuesModule(code: string): boolean {
  return BUILD_VALUES_SPECIFIER.test(code);
}

/**
 * Import the leaf module into a rendered chunk that reads a build value. The
 * import goes at the end, where it shifts no source positions; ES imports are
 * hoisted, so the module is evaluated before the chunk's own code.
 */
export function importBuildValues(
  code: string,
  chunkFileName: string,
): { code: string; map: ReturnType<MagicString["generateMap"]> } | null {
  if (!BUILD_VALUES_REFERENCE.test(code) || BUILD_VALUES_IMPORT_BINDING.test(code)) return null;
  let specifier = path.posix.relative(path.posix.dirname(chunkFileName), BUILD_VALUES_MODULE);
  if (!specifier.startsWith(".")) specifier = `./${specifier}`;
  const output = new MagicString(code);
  output.append(
    `\nimport { ${BUILD_VALUES_BINDING} as ${BUILD_VALUES_REFERENCE_NAME} } from ${JSON.stringify(specifier)};\n`,
  );
  return { code: output.toString(), map: output.generateMap({ hires: "boundary" }) };
}

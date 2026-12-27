import MagicString from "magic-string";
import path from "pathslash";
import { parseModuleRecord } from "../plugins/ast-utils.js";
import {
  BUILD_VALUES_EXPORT as BUILD_VALUES_BINDING,
  BUILD_VALUES_MODULE,
} from "../server/build-values.js";

export { BUILD_VALUES_MODULE };

/**
 * Per-build server values (build ID, preview credentials, draft-mode,
 * prerender and revalidate secrets, RSC build identity) differ on every build
 * of identical source. Inlining them where they are read changes the bytes, and
 * so the content hash, of each chunk that reads one. Every chunk that imports
 * such a chunk then changes its import specifier and gets a new name too, so
 * one build renames most of the server output.
 *
 * Builds instead read them as properties of one binding, imported from a leaf
 * module with a fixed file name at the output root. Only that module changes
 * between builds, the way `@vitejs/plugin-rsc` keeps its encryption key in
 * `__vite_rsc_encryption_key.js`.
 *
 * The defines read the values from a property of `import.meta`, which no
 * module can shadow or declare. renderChunk then replaces each such read with
 * a binding of the leaf module's export, so no read of it is left in the
 * output, and a later bundler that inlines the leaf module (Nitro re-bundles
 * vinext's server output) finds nothing to rewrite.
 */
const BUILD_VALUES_META_PROPERTY = "__vinextBuildValues";
const BUILD_VALUES_READ = `import.meta.${BUILD_VALUES_META_PROPERTY}`;
// Sticky and Unicode-aware, so it reads the whole code point at lastIndex.
// Outside strings, a backslash after a name can only be a Unicode escape
// (`\u0061`, `\u{61}`) continuing it.
const IDENTIFIER_PART = /[$\\\u200c\u200d\p{ID_Continue}]/uy;

function continuesIdentifier(code: string, index: number): boolean {
  IDENTIFIER_PART.lastIndex = index;
  return IDENTIFIER_PART.test(code);
}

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
    defines[`process.env.${name}`] = `${BUILD_VALUES_READ}.${name}`;
  }
  return defines;
}

export function buildValuesModuleSource(values: Readonly<Record<string, string>>): string {
  return `export const ${BUILD_VALUES_BINDING} = ${JSON.stringify(values)};\n`;
}

/** A name that occurs nowhere in `code`, so binding it can shadow nothing. */
function unusedName(code: string): string {
  for (let index = 0; ; index++) {
    const name = index === 0 ? BUILD_VALUES_BINDING : `${BUILD_VALUES_BINDING}${index}`;
    if (!new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(code)) return name;
  }
}

/**
 * Bind the build-value reads of a rendered chunk to the leaf module. Each
 * `import.meta.__vinextBuildValues` the parser finds becomes a name unused in
 * the chunk, which an import of the leaf module binds. The import goes at the
 * end, where it shifts no source positions; ES imports are hoisted, so the
 * module is evaluated before the chunk's own code.
 */
export function importBuildValues(
  code: string,
  chunkFileName: string,
): { code: string; map: ReturnType<MagicString["generateMap"]> } | null {
  if (!code.includes(BUILD_VALUES_READ)) return null;
  const record = parseModuleRecord(code, "js");
  if (record === null) {
    throw new Error(`vinext: could not parse ${chunkFileName} to import its build values`);
  }
  const reads = record.importMetas.filter(
    ({ end }) =>
      code.startsWith(`.${BUILD_VALUES_META_PROPERTY}`, end) &&
      !continuesIdentifier(code, end + BUILD_VALUES_META_PROPERTY.length + 1),
  );
  if (reads.length === 0) return null;

  const local = unusedName(code);
  const output = new MagicString(code);
  for (const { start, end } of reads) {
    output.overwrite(start, end + BUILD_VALUES_META_PROPERTY.length + 1, local);
  }
  let specifier = path.posix.relative(path.posix.dirname(chunkFileName), BUILD_VALUES_MODULE);
  if (!specifier.startsWith(".")) specifier = `./${specifier}`;
  output.append(
    `\nimport { ${BUILD_VALUES_BINDING} as ${local} } from ${JSON.stringify(specifier)};\n`,
  );
  return { code: output.toString(), map: output.generateMap({ hires: "boundary" }) };
}

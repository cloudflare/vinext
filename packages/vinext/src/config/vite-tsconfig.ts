import fs from "node:fs";
import path, { toSlash } from "pathslash";
import { parseStaticObjectLiteral } from "../plugins/fonts.js";
import { isUnknownRecord as isRecord } from "../utils/record.js";
import {
  normalizeExtends,
  resolveTsconfigExtends,
  type NextTsconfig,
} from "./tsconfig-paths.js";

const CONFIG_DIR_TEMPLATE = "${configDir}";

/**
 * The tsconfig vinext passes as Vite's top-level `tsconfig` (Vite 8.3+), so
 * Rolldown and oxc read one project config for every file, like Next.js.
 *
 * Next.js resolves and compiles every file with the project config
 * (Turbopack's `TsConfigHandling::Fixed`, webpack's JsConfigPathsPlugin and
 * SWC options), so its `include` never limits `paths`/`baseUrl` and a nested
 * tsconfig never takes over. Without a configured `tsconfig`, oxc-resolver
 * picks the nearest tsconfig per file instead.
 *
 * Next.js also compiles class fields with [[Set]] semantics unless the config
 * sets `useDefineForClassFields` (webpack: `Boolean(useDefineForClassFields)`
 * in build/swc/options.ts; Turbopack ignores the option and keeps swc's
 * default). Rolldown derives the option from the tsconfig alone, defaulting to
 * define semantics for target ES2022+/ESNext. When the chain leaves it unset,
 * vinext passes a generated `.vinext/tsconfig.json` that `extends` the project
 * config and sets `useDefineForClassFields: false`. `paths` and `baseUrl`
 * stay relative to the config that declares them through `extends`; fields
 * that use `${configDir}` are declared again with absolute paths (see
 * configDirOverrides).
 *
 * Returns null when there is no project config.
 */
export function resolveViteTsconfig(root: string, selected: NextTsconfig): string | null {
  return syncViteTsconfig(root, selected).path;
}

/**
 * Write the tsconfig vinext passes to Vite for `selected` (see
 * resolveViteTsconfig), and return its path with a key of what in it decides
 * resolution and class fields: the path passed, and the `baseUrl`, `paths`
 * and `rootDirs` the wrapper declares (its `useDefineForClassFields` is always
 * false). The wrapper's `files`/`include`/`exclude`/`outDir`/`declarationDir`
 * are left out: with a configured tsconfig, oxc-resolver uses it for every
 * file whatever they say. A dev server restarts only when the key changes;
 * otherwise the rewritten file is enough.
 */
export function syncViteTsconfig(
  root: string,
  selected: NextTsconfig,
): { path: string | null; restartKey: string } {
  const configPath = selected.configPath;
  if (configPath === null) return { path: null, restartKey: JSON.stringify(null) };
  if (selected.swcCompilerOptions.useDefineForClassFields !== undefined) {
    return { path: configPath, restartKey: JSON.stringify({ path: configPath }) };
  }

  const wrapperDir = path.join(root, ".vinext");
  const wrapperPath = path.join(wrapperDir, "tsconfig.json");
  const relative = toSlash(path.relative(wrapperDir, configPath));
  // A bare specifier would be resolved as a package; a path on another
  // drive stays absolute.
  const extendsSpecifier =
    path.isAbsolute(relative) || relative.startsWith("../") ? relative : `./${relative}`;
  // Rolldown takes the class-field options from the tsconfig alone: its
  // tsconfig merge overwrites `assumptions.setPublicClassFields` and
  // `typescript.removeClassFieldsWithoutInitializer` whenever a tsconfig
  // applies (rolldown_common tsconfig_merge.rs), and Vite's `tsconfig` is a
  // path only. So the option is set through this wrapper.
  const { topLevel, compilerOptions } = configDirOverrides(configPath);
  const content =
    JSON.stringify(
      {
        extends: extendsSpecifier,
        ...topLevel,
        compilerOptions: { ...compilerOptions, useDefineForClassFields: false },
      },
      null,
      2,
    ) + "\n";
  let current: string | null = null;
  try {
    current = fs.readFileSync(wrapperPath, "utf8");
  } catch {
    // Not generated yet.
  }
  if (current !== content) {
    fs.mkdirSync(wrapperDir, { recursive: true });
    fs.writeFileSync(wrapperPath, content);
  }
  const { baseUrl, paths, rootDirs } = compilerOptions;
  return {
    path: wrapperPath,
    restartKey: JSON.stringify({ path: wrapperPath, baseUrl, paths, rootDirs }),
  };
}

// The path-valued fields TypeScript expands `${configDir}` in that oxc reads
// (oxc-resolver tsconfig.rs `build`): top-level `files`/`include`/`exclude`,
// and `baseUrl`, `paths`, `rootDirs`, `outDir`, `declarationDir`.
const TOP_LEVEL_PATH_FIELDS = ["files", "include", "exclude"] as const;
const COMPILER_PATH_FIELDS = ["baseUrl", "paths", "rootDirs", "outDir", "declarationDir"] as const;

type DeclaredField = {
  // `null` is an explicit reset, which stops inheritance like a value.
  value: unknown;
  // The directory of the config that declares it.
  dir: string;
};

type ChainFields = Partial<
  Record<
    (typeof TOP_LEVEL_PATH_FIELDS)[number] | (typeof COMPILER_PATH_FIELDS)[number],
    DeclaredField
  >
>;

/**
 * The effective path-valued fields of a tsconfig chain, each with the
 * directory of the config that declares it. `extends` entries apply in order,
 * later ones and then the config itself overriding.
 */
function readChainFields(configPath: string, active: Set<string>): ChainFields {
  if (active.has(configPath)) return {};
  active.add(configPath);
  try {
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = parseStaticObjectLiteral(fs.readFileSync(configPath, "utf-8"));
    } catch {
      return {};
    }
    if (!parsed) return {};
    let fields: ChainFields = {};
    for (const specifier of normalizeExtends(parsed.extends)) {
      const parentPath = resolveTsconfigExtends(configPath, specifier);
      if (parentPath) fields = { ...fields, ...readChainFields(parentPath, active) };
    }
    const dir = path.dirname(configPath);
    for (const key of TOP_LEVEL_PATH_FIELDS) {
      if (key in parsed) fields[key] = { value: parsed[key], dir };
    }
    const compilerOptions = isRecord(parsed.compilerOptions) ? parsed.compilerOptions : {};
    for (const key of COMPILER_PATH_FIELDS) {
      if (key in compilerOptions) fields[key] = { value: compilerOptions[key], dir };
    }
    return fields;
  } finally {
    active.delete(configPath);
  }
}

function isTemplate(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(CONFIG_DIR_TEMPLATE);
}

function hasTemplate(value: unknown): boolean {
  if (isTemplate(value)) return true;
  if (Array.isArray(value)) return value.some(isTemplate);
  if (isRecord(value)) return Object.values(value).some(hasTemplate);
  return false;
}

/**
 * The fields of the project chain that use `${configDir}`, rewritten to
 * absolute paths for the wrapper.
 *
 * TypeScript (and oxc-resolver) expand `${configDir}` to the directory of the
 * config a chain starts from. Through the wrapper that would become
 * `.vinext/`, so each field whose effective value uses the template is
 * declared again in the wrapper with every entry absolute: the template
 * expanded to the project config's directory, and the other entries anchored
 * where TypeScript anchors them (the declaring config's directory; `paths`
 * at the effective `baseUrl`, else the config declaring `paths`). Absolute
 * entries keep their meaning wherever the wrapper lives. Fields without the
 * template are inherited through `extends` unchanged.
 */
export function configDirOverrides(configPath: string): {
  topLevel: Record<string, unknown>;
  compilerOptions: Record<string, unknown>;
} {
  const topLevel: Record<string, unknown> = {};
  const compilerOptions: Record<string, unknown> = {};
  const fields = readChainFields(configPath, new Set());
  if (!Object.values(fields).some((field) => hasTemplate(field?.value))) {
    return { topLevel, compilerOptions };
  }

  const configDir = path.dirname(configPath);
  const absolute = (entry: string, dir: string): string =>
    isTemplate(entry)
      ? toSlash(path.join(configDir, entry.slice(CONFIG_DIR_TEMPLATE.length)))
      : toSlash(path.resolve(dir, entry));
  const absoluteList = (value: unknown, dir: string): unknown =>
    Array.isArray(value)
      ? value.map((entry) => (typeof entry === "string" ? absolute(entry, dir) : entry))
      : value;

  for (const key of TOP_LEVEL_PATH_FIELDS) {
    const field = fields[key];
    if (field && hasTemplate(field.value)) topLevel[key] = absoluteList(field.value, field.dir);
  }

  const baseUrl = fields.baseUrl;
  const effectiveBaseUrl =
    baseUrl && typeof baseUrl.value === "string" ? absolute(baseUrl.value, baseUrl.dir) : null;
  if (baseUrl && isTemplate(baseUrl.value)) compilerOptions.baseUrl = effectiveBaseUrl;

  const paths = fields.paths;
  if (paths && isRecord(paths.value) && hasTemplate(paths.value)) {
    const pathsBase = effectiveBaseUrl ?? paths.dir;
    compilerOptions.paths = Object.fromEntries(
      Object.entries(paths.value).map(([pattern, targets]) => [
        pattern,
        absoluteList(targets, pathsBase),
      ]),
    );
  }

  const rootDirs = fields.rootDirs;
  if (rootDirs && hasTemplate(rootDirs.value)) {
    compilerOptions.rootDirs = absoluteList(rootDirs.value, rootDirs.dir);
  }
  for (const key of ["outDir", "declarationDir"] as const) {
    const field = fields[key];
    if (field && isTemplate(field.value)) compilerOptions[key] = absolute(field.value, field.dir);
  }

  return { topLevel, compilerOptions };
}

import fs from "node:fs";
import path, { toSlash } from "pathslash";
import type { NextTsconfig } from "./tsconfig-paths.js";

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
 * config and sets only `useDefineForClassFields: false`. `paths` and `baseUrl`
 * stay relative to the config that declares them through `extends`.
 *
 * Returns null when there is no project config.
 */
export function resolveViteTsconfig(root: string, selected: NextTsconfig): string | null {
  const configPath = selected.configPath;
  if (configPath === null) return null;
  if (selected.swcCompilerOptions.useDefineForClassFields !== undefined) return configPath;
  // `${configDir}` is the directory of the config a chain starts from, which
  // a wrapper would move to `.vinext/`.
  if (usesConfigDirTemplate(selected.watchFiles)) return configPath;

  const wrapperDir = path.join(root, ".vinext");
  const wrapperPath = path.join(wrapperDir, "tsconfig.json");
  const relative = toSlash(path.relative(wrapperDir, configPath));
  // A bare specifier would be resolved as a package; a path on another
  // drive stays absolute.
  const extendsSpecifier =
    path.isAbsolute(relative) || relative.startsWith("../") ? relative : `./${relative}`;
  const content =
    JSON.stringify(
      { extends: extendsSpecifier, compilerOptions: { useDefineForClassFields: false } },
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
  return wrapperPath;
}

function usesConfigDirTemplate(files: readonly string[]): boolean {
  return files.some((file) => {
    try {
      return fs.readFileSync(file, "utf8").includes(CONFIG_DIR_TEMPLATE);
    } catch {
      return false;
    }
  });
}

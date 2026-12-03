/**
 * tsconfig.json `compilerOptions.paths` loader.
 *
 * Used to make tsconfig path aliases (e.g. `@/foo` mapping to `./src/foo`)
 * and `baseUrl` bare imports available when vinext loads `next.config.ts`
 * through Vite's `runnerImport`.
 *
 * Next.js's own `next.config.ts` loader (packages/next/src/build/next-config-ts/
 * transpile-config.ts) reads `compilerOptions.paths` and
 * `compilerOptions.baseUrl` from the project's `tsconfig.json` and passes them
 * to SWC so that imports like
 * `import { foo } from '@/foo'` and `import { bar } from 'bar'` resolve at
 * config load time. We do the same here with Vite resolver settings.
 *
 * The implementation is intentionally minimal:
 *   - Static JSON-style parse of tsconfig.json (handles trailing commas /
 *     comments via the shared `parseStaticObjectLiteral` helper)
 *   - `extends` is followed up to a small recursion depth, with cycle
 *     detection — matches the subset Next.js supports
 *   - Only the common `"@/*": ["./src/*"]` / `"@/*": ["src/*"]` pattern is
 *     supported; non-wildcard paths and exact aliases also work
 *   - Returned alias values are always absolute paths so they work with
 *     `runnerImport`'s inline environment (which has its own root).
 */
import fs from "node:fs";
import path, { toSlash } from "pathslash";
import { createRequire } from "node:module";
import { parseStaticObjectLiteral } from "../plugins/fonts.js";
import { isUnknownRecord as isRecord } from "../utils/record.js";

const TSCONFIG_FILES = ["tsconfig.json", "jsconfig.json"];

/**
 * The `compilerOptions` Next.js passes to its SWC transform
 * (packages/next/src/build/swc/options.ts), as tsconfig/jsconfig set them.
 */
export type SwcCompilerOptions = {
  jsxImportSource?: string;
  experimentalDecorators?: boolean;
  emitDecoratorMetadata?: boolean;
  useDefineForClassFields?: boolean;
};

const SWC_BOOLEAN_OPTIONS = [
  "experimentalDecorators",
  "emitDecoratorMetadata",
  "useDefineForClassFields",
] as const;

type TsconfigPathResolution = {
  aliases: Record<string, string>;
  baseUrl: string | null;
  swcCompilerOptions: SwcCompilerOptions;
};

function readSwcCompilerOptions(compilerOptions: Record<string, unknown>): SwcCompilerOptions {
  const options: SwcCompilerOptions = {};
  if (typeof compilerOptions.jsxImportSource === "string") {
    options.jsxImportSource = compilerOptions.jsxImportSource;
  }
  for (const key of SWC_BOOLEAN_OPTIONS) {
    const value = compilerOptions[key];
    if (typeof value === "boolean") options[key] = value;
  }
  return options;
}

function resolveTsconfigPathCandidate(candidate: string): string | null {
  const candidates = candidate.endsWith(".json")
    ? [candidate]
    : [candidate, `${candidate}.json`, path.join(candidate, "tsconfig.json")];

  for (const item of candidates) {
    if (fs.existsSync(item) && fs.statSync(item).isFile()) {
      return item;
    }
  }

  return null;
}

/**
 * Normalize a tsconfig `extends` field into a list of specifier strings.
 *
 * TypeScript 5.0+ allows `extends` to be either a string or an array of
 * strings. Matches Next.js's handling in
 * packages/next/src/build/next-config-ts/transpile-config.ts, where parents
 * are iterated in order and later entries override earlier ones.
 */
function normalizeExtends(extendsField: unknown): string[] {
  if (typeof extendsField === "string") return [extendsField];
  if (Array.isArray(extendsField)) {
    return extendsField.filter((value): value is string => typeof value === "string");
  }
  return [];
}

function resolveTsconfigExtends(configPath: string, specifier: string): string | null {
  const fromDir = path.dirname(configPath);
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("\\")) {
    return resolveTsconfigPathCandidate(path.resolve(fromDir, specifier));
  }

  const requireFromConfig = createRequire(configPath);
  const packageConfig = resolvePackageTsconfig(requireFromConfig, specifier);
  if (packageConfig) return packageConfig;

  try {
    const resolved = toSlash(requireFromConfig.resolve(specifier));
    if (resolved.endsWith(".json")) return resolved;
  } catch {}
  for (const item of [`${specifier}.json`, path.join(specifier, "tsconfig.json")]) {
    try {
      return toSlash(requireFromConfig.resolve(item));
    } catch {}
  }

  return null;
}

/**
 * A package named by `extends` (`"shared-config"`, `"@org/config"`): its
 * `exports` JSON entry, else its package.json `tsconfig` field, else its
 * `tsconfig.json`. Next.js's `resolvePackageTsConfig`
 * (packages/next/src/lib/typescript/loadTsConfig.ts).
 */
function resolvePackageTsconfig(
  requireFromConfig: NodeJS.Require,
  specifier: string,
): string | null {
  const parts = specifier.split("/");
  if (parts.length !== (specifier.startsWith("@") ? 2 : 1)) return null;
  try {
    const packageJsonPath = toSlash(requireFromConfig.resolve(`${specifier}/package.json`));
    const packageJson: unknown = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
    if (!isRecord(packageJson)) return null;
    if (packageJson.exports !== undefined) {
      try {
        const exported = toSlash(requireFromConfig.resolve(specifier));
        if (exported.endsWith(".json")) return exported;
      } catch {}
    }
    const packageDir = path.dirname(packageJsonPath);
    const candidate =
      typeof packageJson.tsconfig === "string"
        ? path.resolve(packageDir, packageJson.tsconfig)
        : path.join(packageDir, "tsconfig");
    for (const item of candidate.endsWith(".json")
      ? [candidate]
      : [candidate, `${candidate}.json`]) {
      if (fs.existsSync(item) && fs.statSync(item).isFile()) return item;
    }
  } catch {}
  return null;
}

function materializeAliases(
  pathsConfig: Record<string, unknown>,
  baseUrl: string,
): Record<string, string> {
  const aliases: Record<string, string> = {};

  for (const [find, rawTargets] of Object.entries(pathsConfig)) {
    const target = Array.isArray(rawTargets)
      ? rawTargets.find((value): value is string => typeof value === "string")
      : typeof rawTargets === "string"
        ? rawTargets
        : null;
    if (!target) continue;

    if (find.includes("*") || target.includes("*")) {
      // Only support trailing wildcard (the common `"@/*": ["./src/*"]` form).
      if (!find.endsWith("/*") || !target.endsWith("/*")) continue;
      if (find.indexOf("*") !== find.length - 1 || target.indexOf("*") !== target.length - 1) {
        continue;
      }

      const aliasKey = find.slice(0, -2);
      const targetDir = target.slice(0, -2);
      if (!aliasKey || !targetDir) continue;

      aliases[aliasKey] = path.resolve(baseUrl, targetDir);
      continue;
    }

    aliases[find] = path.resolve(baseUrl, target);
  }

  return aliases;
}

function emptyResolution(): TsconfigPathResolution {
  return { aliases: {}, baseUrl: null, swcCompilerOptions: {} };
}

function loadResolutionFromTsconfigFile(
  configPath: string,
  seen: Set<string>,
): TsconfigPathResolution {
  if (seen.has(configPath)) return emptyResolution();
  seen.add(configPath);

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = parseStaticObjectLiteral(fs.readFileSync(configPath, "utf-8"));
  } catch {
    return emptyResolution();
  }
  if (!parsed) return emptyResolution();

  let resolution = emptyResolution();
  // TypeScript 5.0+ allows `extends` to be an array of specifiers (later
  // entries override earlier ones). Normalize both forms to a string list.
  const extendsList = normalizeExtends(parsed.extends);

  for (const extendsSpecifier of extendsList) {
    const extendedPath = resolveTsconfigExtends(configPath, extendsSpecifier);
    if (extendedPath) {
      // Each parent tracks its own ancestors, so two parents that extend the
      // same base both inherit it (Next's `loadTsConfigOptionsRecursive`).
      const parent = loadResolutionFromTsconfigFile(extendedPath, new Set(seen));
      resolution = {
        aliases: { ...resolution.aliases, ...parent.aliases },
        baseUrl: parent.baseUrl ?? resolution.baseUrl,
        swcCompilerOptions: { ...resolution.swcCompilerOptions, ...parent.swcCompilerOptions },
      };
    }
  }

  const compilerOptions = isRecord(parsed.compilerOptions) ? parsed.compilerOptions : null;
  const ownBaseUrl =
    compilerOptions && typeof compilerOptions.baseUrl === "string"
      ? path.resolve(path.dirname(configPath), compilerOptions.baseUrl)
      : null;
  const baseUrl = ownBaseUrl ?? resolution.baseUrl;
  const swcCompilerOptions = {
    ...resolution.swcCompilerOptions,
    ...(compilerOptions ? readSwcCompilerOptions(compilerOptions) : {}),
  };

  const pathsConfig =
    compilerOptions && isRecord(compilerOptions.paths) ? compilerOptions.paths : null;
  if (!pathsConfig) {
    return {
      aliases: resolution.aliases,
      baseUrl,
      swcCompilerOptions,
    };
  }

  const pathsBaseUrl = baseUrl ?? path.dirname(configPath);

  return {
    aliases: {
      ...resolution.aliases,
      ...materializeAliases(pathsConfig, pathsBaseUrl),
    },
    baseUrl,
    swcCompilerOptions,
  };
}

/**
 * Read the project's tsconfig.json (or jsconfig.json) and return its
 * path-resolution settings as absolute paths.
 *
 * Returns an empty resolution if no config is found or no relevant compiler
 * options are configured.
 * Errors during parsing are swallowed — this is a best-effort helper that
 * must not break config loading.
 */
export function loadTsconfigResolutionForRoot(
  projectRoot: string,
  /** Next.js `typescript.tsconfigPath`, read in place of `tsconfig.json`. */
  tsconfigPath?: string,
): TsconfigPathResolution {
  for (const name of tsconfigPath ? [tsconfigPath, "jsconfig.json"] : TSCONFIG_FILES) {
    const candidate = path.join(projectRoot, name);
    if (!fs.existsSync(candidate)) continue;
    const resolution = loadResolutionFromTsconfigFile(candidate, new Set());
    return {
      // TypeScript matches `paths` by longest prefix regardless of declaration
      // order, while Vite's alias plugin picks the first matching entry. Order
      // overlapping patterns (e.g. `@/*` + `@/public/*`) longest-first so the
      // specific pattern is not shadowed by the general one.
      aliases: Object.fromEntries(
        Object.entries(resolution.aliases).sort((a, b) => b[0].length - a[0].length),
      ),
      baseUrl: resolution.baseUrl,
      swcCompilerOptions: resolution.swcCompilerOptions,
    };
  }
  return emptyResolution();
}

/**
 * Back-compat helper for call sites that only need `compilerOptions.paths`.
 */
export function loadTsconfigPathAliasesForRoot(projectRoot: string): Record<string, string> {
  return loadTsconfigResolutionForRoot(projectRoot).aliases;
}

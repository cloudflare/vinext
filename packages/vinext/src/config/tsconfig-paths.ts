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
const CONFIG_DIR_TEMPLATE_RE = /\$\{configDir\}/g;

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

/**
 * The `compilerOptions` Rolldown's transform reads from the tsconfig Vite
 * passes it (rolldown_common tsconfig_merge.rs, v1.2.9). A dev server only
 * reads them at startup, and Vite reloads only for files named
 * `tsconfig.json`, so the dev watcher compares them across the whole chain.
 */
const TRANSFORM_COMPILER_OPTIONS = [
  "target",
  "jsx",
  "jsxFactory",
  "jsxFragmentFactory",
  "jsxImportSource",
  "experimentalDecorators",
  "emitDecoratorMetadata",
  "useDefineForClassFields",
  "strict",
  "strictNullChecks",
  "verbatimModuleSyntax",
  "preserveValueImports",
  "importsNotUsedAsValues",
] as const;

type TsconfigPathResolution = {
  aliases: Record<string, string>;
  baseUrl: string | null;
  swcCompilerOptions: SwcCompilerOptions;
  // The effective TRANSFORM_COMPILER_OPTIONS (own or inherited), as written;
  // `null` is an explicit reset.
  transformCompilerOptions: Record<string, unknown>;
};

function readTransformCompilerOptions(
  compilerOptions: Record<string, unknown>,
): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  for (const key of TRANSFORM_COMPILER_OPTIONS) {
    if (key in compilerOptions) options[key] = compilerOptions[key];
  }
  return options;
}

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

function tsconfigPathCandidates(candidate: string): string[] {
  return candidate.endsWith(".json")
    ? [candidate]
    : [candidate, `${candidate}.json`, path.join(candidate, "tsconfig.json")];
}

function resolveTsconfigPathCandidate(candidate: string): string | null {
  for (const item of tsconfigPathCandidates(candidate)) {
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
export function normalizeExtends(extendsField: unknown): string[] {
  if (typeof extendsField === "string") return [extendsField];
  if (Array.isArray(extendsField)) {
    return extendsField.filter((value): value is string => typeof value === "string");
  }
  return [];
}

function isRelativeExtends(specifier: string): boolean {
  return specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("\\");
}

export function resolveTsconfigExtends(configPath: string, specifier: string): string | null {
  const fromDir = path.dirname(configPath);
  if (isRelativeExtends(specifier)) {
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
  rootConfigDir: string,
): Record<string, string> {
  const aliases: Record<string, string> = {};

  for (const [find, rawTargets] of Object.entries(pathsConfig)) {
    const declaredTarget = Array.isArray(rawTargets)
      ? rawTargets.find((value): value is string => typeof value === "string")
      : typeof rawTargets === "string"
        ? rawTargets
        : null;
    if (!declaredTarget) continue;
    // A leading `${configDir}` is the directory of the config the chain
    // starts from (TypeScript 5.5); the result is absolute, so `baseUrl` no
    // longer applies.
    const target = declaredTarget.startsWith("${configDir}")
      ? toSlash(path.join(rootConfigDir, declaredTarget.slice("${configDir}".length)))
      : declaredTarget;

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
  return { aliases: {}, baseUrl: null, swcCompilerOptions: {}, transformCompilerOptions: {} };
}

function loadResolutionFromTsconfigFile(
  configPath: string,
  activeConfigs: Set<string>,
  // Collects every config file read (and missing relative parents), for
  // watching.
  readConfigs?: Set<string>,
  // The directory of the config the chain starts from, for `${configDir}`.
  rootConfigDir = path.dirname(configPath),
): TsconfigPathResolution {
  // `activeConfigs` holds only the configs on the current `extends` chain, so
  // it breaks cycles while a config shared by several parents (`[B, C]` both
  // extending `D`) is still read through each of them.
  if (activeConfigs.has(configPath)) return emptyResolution();
  activeConfigs.add(configPath);
  readConfigs?.add(configPath);
  try {
    return readResolutionFromTsconfigFile(configPath, activeConfigs, readConfigs, rootConfigDir);
  } finally {
    activeConfigs.delete(configPath);
  }
}

function readResolutionFromTsconfigFile(
  configPath: string,
  activeConfigs: Set<string>,
  readConfigs: Set<string> | undefined,
  rootConfigDir: string,
): TsconfigPathResolution {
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
    if (readConfigs && (isRelativeExtends(extendsSpecifier) || path.isAbsolute(extendsSpecifier))) {
      // Watch every candidate of a relative or absolute (including
      // drive-letter) parent, so creating a missing or higher-priority one is
      // picked up.
      const parentPath = path.resolve(path.dirname(configPath), extendsSpecifier);
      for (const candidate of tsconfigPathCandidates(parentPath)) readConfigs.add(candidate);
    }
    if (extendedPath) {
      const parent = loadResolutionFromTsconfigFile(
        extendedPath,
        activeConfigs,
        readConfigs,
        rootConfigDir,
      );
      resolution = {
        aliases: { ...resolution.aliases, ...parent.aliases },
        baseUrl: parent.baseUrl ?? resolution.baseUrl,
        swcCompilerOptions: { ...resolution.swcCompilerOptions, ...parent.swcCompilerOptions },
        transformCompilerOptions: {
          ...resolution.transformCompilerOptions,
          ...parent.transformCompilerOptions,
        },
      };
    }
  }

  const compilerOptions = isRecord(parsed.compilerOptions) ? parsed.compilerOptions : null;
  const ownBaseUrl =
    compilerOptions && typeof compilerOptions.baseUrl === "string"
      ? // Like TypeScript and Next.js lib/typescript/loadTsConfig.ts,
        // `${configDir}` is the directory of the config the chain starts from.
        path.resolve(
          path.dirname(configPath),
          compilerOptions.baseUrl.replace(CONFIG_DIR_TEMPLATE_RE, () => rootConfigDir),
        )
      : null;
  const baseUrl = ownBaseUrl ?? resolution.baseUrl;
  const swcCompilerOptions = {
    ...resolution.swcCompilerOptions,
    ...(compilerOptions ? readSwcCompilerOptions(compilerOptions) : {}),
  };
  const transformCompilerOptions = {
    ...resolution.transformCompilerOptions,
    ...(compilerOptions ? readTransformCompilerOptions(compilerOptions) : {}),
  };

  const pathsConfig =
    compilerOptions && isRecord(compilerOptions.paths) ? compilerOptions.paths : null;
  if (!pathsConfig) {
    return {
      aliases: resolution.aliases,
      baseUrl,
      swcCompilerOptions,
      transformCompilerOptions,
    };
  }

  const pathsBaseUrl = baseUrl ?? path.dirname(configPath);

  return {
    aliases: {
      ...resolution.aliases,
      ...materializeAliases(pathsConfig, pathsBaseUrl, rootConfigDir),
    },
    baseUrl,
    swcCompilerOptions,
    transformCompilerOptions,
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
export function loadTsconfigResolutionForRoot(projectRoot: string): TsconfigPathResolution {
  for (const name of TSCONFIG_FILES) {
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
      transformCompilerOptions: resolution.transformCompilerOptions,
    };
  }
  return emptyResolution();
}

export type NextTsconfig = {
  // The config file Next.js reads compiler options from, or null for none.
  configPath: string | null;
  // Its explicit `compilerOptions.baseUrl` (own or inherited).
  baseUrl: string | null;
  // The compiler options Next.js passes to SWC (own or inherited).
  swcCompilerOptions: SwcCompilerOptions;
  // The compiler options Rolldown's transform reads (own or inherited), which
  // the dev watcher compares.
  transformCompilerOptions?: Record<string, unknown>;
  // The candidate configs and every config the selected one extends, including
  // missing relative parents.
  watchFiles: string[];
};

/**
 * Select the config file Next.js reads compiler options from, like Next.js
 * build/load-jsconfig.ts: `typescript.tsconfigPath` (else `tsconfig.json`)
 * when it exists, else `jsconfig.json`.
 */
export function loadNextTsconfig(projectRoot: string, configuredPath?: string): NextTsconfig {
  const candidates = [
    configuredPath
      ? path.resolve(projectRoot, configuredPath)
      : path.join(projectRoot, "tsconfig.json"),
    path.join(projectRoot, "jsconfig.json"),
  ];
  const readConfigs = new Set<string>();
  const configPath = candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
  const resolution = configPath
    ? loadResolutionFromTsconfigFile(configPath, new Set(), readConfigs)
    : emptyResolution();
  return {
    configPath,
    baseUrl: resolution.baseUrl,
    swcCompilerOptions: resolution.swcCompilerOptions,
    transformCompilerOptions: resolution.transformCompilerOptions,
    watchFiles: [...new Set([...candidates, ...readConfigs])],
  };
}

/**
 * Back-compat helper for call sites that only need `compilerOptions.paths`.
 */
export function loadTsconfigPathAliasesForRoot(projectRoot: string): Record<string, string> {
  return loadTsconfigResolutionForRoot(projectRoot).aliases;
}

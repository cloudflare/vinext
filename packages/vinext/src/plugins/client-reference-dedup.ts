import { readFile as readFileFromFs } from "node:fs/promises";
import path, { toSlash } from "pathslash";
import type { Plugin, Rollup } from "vite";
import { isUnknownRecord as isRecord } from "../utils/record.js";

type ReadPackageJson = (path: string) => Promise<string>;

type ClientReferenceDedupOptions = {
  readFile?: ReadPackageJson;
};

type PackageImportSpecifier = {
  packageName: string;
  specifier: string;
};

type PackagePath = {
  packageName: string;
  packageRoot: string;
  relativePath: string;
};

function defaultReadPackageJson(path: string): Promise<string> {
  return readFileFromFs(path, "utf8");
}

function parsePackagePath(absolutePath: string): PackagePath | null {
  const marker = "/node_modules/";
  const lastIdx = absolutePath.lastIndexOf(marker);
  if (lastIdx === -1) return null;

  const rest = absolutePath.slice(lastIdx + marker.length);
  const parts = rest.split("/");
  const packagePartCount = rest.startsWith("@") ? 2 : 1;
  const packageParts = parts.slice(0, packagePartCount);

  if (packageParts.length < packagePartCount || packageParts.some((part) => part === "")) {
    return null;
  }

  const packageName = packageParts.join("/");
  const relativeParts = parts.slice(packagePartCount);

  return {
    packageName,
    packageRoot: absolutePath.slice(0, lastIdx + marker.length + packageName.length),
    relativePath: relativeParts.join("/"),
  };
}

/**
 * Extract the bare package name from an absolute file path containing node_modules.
 *
 * Handles scoped packages (`@org/name`) and nested node_modules.
 * Returns `null` if the path doesn't contain `/node_modules/`.
 */
export function extractPackageName(absolutePath: string): string | null {
  return parsePackagePath(absolutePath)?.packageName ?? null;
}

function normalizeExportTarget(target: string): string {
  return target.startsWith("./") ? target.slice(2) : target;
}

function matchExportTarget(target: string, relativePath: string): string | null {
  const normalizedTarget = normalizeExportTarget(target);
  const wildcardIndex = normalizedTarget.indexOf("*");

  if (wildcardIndex === -1) {
    return normalizedTarget === relativePath ? "" : null;
  }

  const beforeWildcard = normalizedTarget.slice(0, wildcardIndex);
  const afterWildcard = normalizedTarget.slice(wildcardIndex + 1);

  if (!relativePath.startsWith(beforeWildcard) || !relativePath.endsWith(afterWildcard)) {
    return null;
  }

  return relativePath.slice(beforeWildcard.length, relativePath.length - afterWildcard.length);
}

function exportKeyToSpecifier(
  packageName: string,
  exportKey: string,
  wildcardMatch: string,
): string {
  if (exportKey === ".") return packageName;

  const subpath = exportKey.startsWith("./") ? exportKey.slice(2) : exportKey;
  const resolvedSubpath = subpath.includes("*") ? subpath.replace("*", wildcardMatch) : subpath;

  return `${packageName}/${resolvedSubpath}`;
}

function collectExportTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((entry) => collectExportTargets(entry));
  if (!isRecord(value)) return [];

  return Object.values(value).flatMap((entry) => collectExportTargets(entry));
}

function findExportSpecifier(
  packageName: string,
  exportsValue: unknown,
  relativePath: string,
): string | null {
  if (!isRecord(exportsValue)) {
    for (const target of collectExportTargets(exportsValue)) {
      const wildcardMatch = matchExportTarget(target, relativePath);
      if (wildcardMatch !== null) {
        return exportKeyToSpecifier(packageName, ".", wildcardMatch);
      }
    }
    return null;
  }

  const entries = Object.entries(exportsValue);
  const hasSubpathKeys = entries.some(([key]) => key === "." || key.startsWith("./"));
  if (!hasSubpathKeys) {
    for (const target of collectExportTargets(exportsValue)) {
      const wildcardMatch = matchExportTarget(target, relativePath);
      if (wildcardMatch !== null) {
        return exportKeyToSpecifier(packageName, ".", wildcardMatch);
      }
    }
    return null;
  }

  let bestMatch: { key: string; wildcard: string } | null = null;

  for (const [key, value] of entries) {
    if (key !== "." && !key.startsWith("./")) continue;

    for (const target of collectExportTargets(value)) {
      const wildcardMatch = matchExportTarget(target, relativePath);
      if (wildcardMatch === null) continue;

      if (!bestMatch || key.length > bestMatch.key.length) {
        bestMatch = { key, wildcard: wildcardMatch };
      }
    }
  }

  return bestMatch ? exportKeyToSpecifier(packageName, bestMatch.key, bestMatch.wildcard) : null;
}

/**
 * Whether `exports` lets the package be imported by its bare name: its root
 * entry (the whole value, unless it has subpath keys, then its "." entry)
 * holds at least one target. An empty object or array, or a null ".", exports
 * no root.
 */
function hasRootExport(exportsValue: unknown): boolean {
  let rootValue = exportsValue;
  if (isRecord(exportsValue)) {
    const hasSubpathKeys = Object.keys(exportsValue).some(
      (key) => key === "." || key.startsWith("./"),
    );
    if (hasSubpathKeys) rootValue = exportsValue["."];
  }

  return collectExportTargets(rootValue).length > 0;
}

function getLegacyEntry(packageJson: Record<string, unknown>): string {
  const browser = packageJson.browser;
  if (typeof browser === "string") return browser;

  const module = packageJson.module;
  if (typeof module === "string") return module;

  const main = packageJson.main;
  return typeof main === "string" ? main : "index.js";
}

function matchesLegacyEntry(legacyEntry: string, relativePath: string): boolean {
  const normalizedEntry = normalizeExportTarget(legacyEntry);
  return normalizedEntry === relativePath || `${normalizedEntry}.js` === relativePath;
}

/**
 * Convert an absolute package file path into the least lossy bare import
 * specifier that can be handed back to Vite's dependency optimizer.
 *
 * Returns `null` when the package exports no specifier that can stand in for
 * the file, so the caller keeps the original path.
 */
export async function extractPackageImportSpecifier(
  absolutePath: string,
  readPackageJson: ReadPackageJson = defaultReadPackageJson,
): Promise<PackageImportSpecifier | null> {
  const packagePath = parsePackagePath(absolutePath);
  if (!packagePath) return null;

  const { packageName, packageRoot, relativePath } = packagePath;
  if (relativePath === "") {
    return { packageName, specifier: packageName };
  }

  let packageJson: Record<string, unknown> | null = null;
  try {
    const rawPackageJson = await readPackageJson(`${packageRoot}/package.json`);
    const parsedPackageJson: unknown = JSON.parse(rawPackageJson);
    packageJson = isRecord(parsedPackageJson) ? parsedPackageJson : null;
  } catch {
    packageJson = null;
  }

  // Without package.json there is no way to tell which specifiers the package
  // exports, so leave the original path alone.
  if (!packageJson) return null;

  if ("exports" in packageJson) {
    const exportedSpecifier = findExportSpecifier(packageName, packageJson.exports, relativePath);
    if (exportedSpecifier) return { packageName, specifier: exportedSpecifier };

    // An internal file no export maps falls back to the package root, but only
    // when the package exports one: packages with subpath exports only (no ".")
    // can't be imported by their bare name, so redirecting there would fail.
    return hasRootExport(packageJson.exports) ? { packageName, specifier: packageName } : null;
  }

  const specifier = matchesLegacyEntry(getLegacyEntry(packageJson), relativePath)
    ? packageName
    : `${packageName}/${relativePath}`;

  return { packageName, specifier };
}

type ResolveContext = Pick<Rollup.PluginContext, "resolve">;

async function canResolveInClient(
  context: ResolveContext,
  specifier: string,
  importer: string,
): Promise<boolean> {
  try {
    // Vite throws `"." is not exported under the conditions [...]` when no
    // export matches the environment's conditions.
    const resolved = await context.resolve(specifier, importer, { skipSelf: true });
    return resolved != null;
  } catch {
    return false;
  }
}

const DEDUP_PREFIX = "\0vinext:dedup/";
// oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
const DEDUP_FILTER = /^\0vinext:dedup\//;
const PROXY_MARKER = "virtual:vite-rsc/client-in-server-package-proxy/";

/**
 * Intercepts absolute node_modules path imports originating from RSC
 * `client-in-server-package-proxy` virtual modules in the client environment
 * and redirects them through bare specifier imports. This ensures the browser
 * loads the pre-bundled version (from `.vite/deps/`) rather than the raw ESM
 * file, preventing module duplication and broken React contexts.
 *
 * Dev-only — production builds use the SSR manifest which handles this correctly.
 */
export function clientReferenceDedupPlugin(options: ClientReferenceDedupOptions = {}): Plugin {
  let excludeSet = new Set<string>();
  const readPackageJson = options.readFile ?? defaultReadPackageJson;
  const packageImportCache = new Map<string, Promise<PackageImportSpecifier | null>>();

  return {
    name: "vinext:client-reference-dedup",
    enforce: "pre",
    apply: "serve",

    configResolved(config) {
      // Capture client environment's optimizeDeps.exclude so we don't
      // redirect packages the user explicitly opted out of pre-bundling.
      const clientExclude =
        config.environments?.client?.optimizeDeps?.exclude ?? config.optimizeDeps?.exclude ?? [];
      excludeSet = new Set(clientExclude);
    },

    resolveId: {
      filter: { id: /node_modules/ },
      async handler(id, importer) {
        // Only operate in the client environment
        if (this.environment?.name !== "client") return;

        // Only intercept imports from client-in-server-package-proxy modules
        if (!importer || !importer.includes(PROXY_MARKER)) return;

        // Only handle absolute paths through node_modules
        const normalizedId = toSlash(id);
        if (!path.isAbsolute(normalizedId) || !normalizedId.includes("/node_modules/")) return;

        const packageName = extractPackageName(normalizedId);
        if (!packageName) return;

        // Respect user's optimizeDeps.exclude
        if (excludeSet.has(packageName)) return;

        let packageImportPromise = packageImportCache.get(normalizedId);
        if (!packageImportPromise) {
          packageImportPromise = extractPackageImportSpecifier(normalizedId, readPackageJson);
          packageImportCache.set(normalizedId, packageImportPromise);
        }

        const packageImport = await packageImportPromise;
        if (!packageImport) return;
        if (excludeSet.has(packageImport.specifier)) return;

        // The package.json analysis above doesn't evaluate export conditions,
        // so ask Vite's resolver whether the client can import the specifier
        // (e.g. a "." with only a "types" condition can't be). If it can't,
        // keep the original path instead of redirecting to a failing import.
        if (!(await canResolveInClient(this, packageImport.specifier, importer))) return;

        return `${DEDUP_PREFIX}${packageImport.specifier}`;
      },
    },

    load: {
      filter: { id: DEDUP_FILTER },
      handler(id) {
        if (!id.startsWith(DEDUP_PREFIX)) return;

        const pkgName = id.slice(DEDUP_PREFIX.length);
        // Re-export via bare specifier — Vite's import analysis will resolve
        // this to the pre-bundled version in .vite/deps/
        // Note: if the package has no default export, `__all__.default` is
        // undefined, so this produces `export default undefined` — which matches
        // the RSC client-in-server-package-proxy behavior.
        return [
          `export * from ${JSON.stringify(pkgName)};`,
          `import * as __all__ from ${JSON.stringify(pkgName)};`,
          `export default __all__.default;`,
        ].join("\n");
      },
    },
  };
}

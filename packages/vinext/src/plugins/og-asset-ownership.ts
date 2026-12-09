import fs from "node:fs";
import path, { toSlash } from "pathslash";
import { promisify } from "node:util";
import type { Alias } from "vite";
import { BARE_PACKAGE_SPECIFIER_RE, packageNameFromSpecifier } from "../utils/package-name.js";
import { escapeRegExp } from "../utils/regex.js";
import { isPathInsideOrEqual, stripViteModuleQuery } from "../utils/path.js";

const promisifiedRealpathNative = promisify(fs.realpath.native);
// fs.realpath.native reports native separators on Windows; keep results in slash space.
const realpathNative = async (target: string): Promise<string> =>
  toSlash(await promisifiedRealpathNative(target));

type IndexedAlias = Alias & { index: number };

export type OgAssetModuleBoundary = {
  assetRoot: string;
  moduleDir: string;
};

async function findPackageRoot(
  moduleDir: string,
  expectedPackageName?: string,
): Promise<string | null> {
  let currentDir = moduleDir;
  while (true) {
    try {
      const packageJsonPath = path.join(currentDir, "package.json");
      const packageJson = await fs.promises.stat(packageJsonPath);
      if (packageJson.isFile()) {
        const manifest = JSON.parse(await fs.promises.readFile(packageJsonPath, "utf8"));
        return expectedPackageName === undefined || manifest.name === expectedPackageName
          ? currentDir
          : null;
      }
    } catch {}

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) return null;
    currentDir = parentDir;
  }
}

function getAliasedPackageName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const alias = value.match(/^(?:npm:|workspace:)(@[^/]+\/[^@]+|[^@*~^]+)(?:@|$)/);
  return alias?.[1] ?? null;
}

function aliasMatches(find: string | RegExp, source: string): boolean {
  if (typeof find === "string") return source === find || source.startsWith(`${find}/`);
  find.lastIndex = 0;
  return find.test(source);
}

function applyAlias(find: string | RegExp, replacement: string, source: string): string {
  if (typeof find === "string") return replacement + source.slice(find.length);
  find.lastIndex = 0;
  return source.replace(find, replacement);
}

function getNodeModulesPackageRoot(
  logicalProjectRoot: string,
  logicalModulePath: string,
): string | null {
  const isProjectPath = isPathInsideOrEqual(logicalProjectRoot, logicalModulePath);
  const parsedPath = path.parse(logicalModulePath);
  const baseRoot = isProjectPath ? logicalProjectRoot : parsedPath.root;
  const relativePath = isProjectPath
    ? path.relative(logicalProjectRoot, logicalModulePath)
    : logicalModulePath.slice(parsedPath.root.length);
  const segments = relativePath.split("/");
  const nodeModulesIndex = segments.lastIndexOf("node_modules");
  if (nodeModulesIndex === -1) return null;

  const packageSegment = segments[nodeModulesIndex + 1];
  if (!packageSegment) return null;
  const packageSegmentCount = packageSegment.startsWith("@") ? 2 : 1;
  if (segments.length <= nodeModulesIndex + packageSegmentCount) return null;
  if (packageSegmentCount === 2 && !segments[nodeModulesIndex + 2]) return null;

  return path.join(baseRoot, ...segments.slice(0, nodeModulesIndex + 1 + packageSegmentCount));
}

async function readPackageName(packageRoot: string): Promise<string | null> {
  try {
    const manifest = JSON.parse(
      await fs.promises.readFile(path.join(packageRoot, "package.json"), "utf8"),
    );
    return typeof manifest.name === "string" ? manifest.name : null;
  } catch {
    return null;
  }
}

function collectPackageEntryTargets(value: unknown, targets: string[]): void {
  if (typeof value === "string") {
    if (value.startsWith("./")) targets.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectPackageEntryTargets(entry, targets);
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const entry of Object.values(value)) collectPackageEntryTargets(entry, targets);
}

function packageEntryTargets(manifest: Record<string, unknown>): string[] {
  const targets: string[] = [];
  for (const field of ["main", "module", "source", "browser"]) {
    const value = manifest[field];
    if (typeof value === "string") targets.push(value);
  }
  collectPackageEntryTargets(manifest.exports, targets);
  return targets;
}

function packageEntryTargetMatchesFile(
  packageRoot: string,
  target: string,
  aliasFile: string,
): boolean {
  const targetPath = path.resolve(packageRoot, target);
  if (!isPathInsideOrEqual(packageRoot, targetPath)) return false;

  const firstWildcard = targetPath.indexOf("*");
  if (firstWildcard === -1) return targetPath === aliasFile;
  // Package exports use one captured subpath for every `*`. Supporting a
  // single target wildcard covers the normal `./dist/*.js` form without
  // treating malformed or ambiguous patterns as broad filesystem ownership.
  if (targetPath.indexOf("*", firstWildcard + 1) !== -1) return false;
  const prefix = targetPath.slice(0, firstWildcard);
  const suffix = targetPath.slice(firstWildcard + 1);
  return (
    isPathInsideOrEqual(packageRoot, aliasFile) &&
    aliasFile.startsWith(prefix) &&
    aliasFile.endsWith(suffix) &&
    aliasFile.length >= prefix.length + suffix.length
  );
}

function packageEntryTargetIsWithinDirectory(
  packageRoot: string,
  target: string,
  aliasDirectory: string,
): boolean {
  const targetPath = path.resolve(packageRoot, target);
  if (!isPathInsideOrEqual(packageRoot, targetPath)) return false;
  const wildcard = targetPath.indexOf("*");
  const ownedPath = wildcard === -1 ? targetPath : targetPath.slice(0, wildcard);
  return isPathInsideOrEqual(aliasDirectory, ownedPath);
}

async function packageOwnsAliasFile(
  packageRoot: string,
  packageName: string | null,
  aliasFile: string,
): Promise<boolean> {
  try {
    const manifest = JSON.parse(
      await fs.promises.readFile(path.join(packageRoot, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    if (packageName !== null && manifest.name === packageName) return true;
    return packageEntryTargets(manifest).some((target) =>
      packageEntryTargetMatchesFile(packageRoot, target, aliasFile),
    );
  } catch {
    return false;
  }
}

async function packageOwnsAliasDirectory(
  packageRoot: string,
  packageName: string | null,
  aliasDirectory: string,
): Promise<boolean> {
  if (aliasDirectory === packageRoot) return true;
  try {
    const manifest = JSON.parse(
      await fs.promises.readFile(path.join(packageRoot, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    if (packageName !== null && manifest.name === packageName) return true;
    return packageEntryTargets(manifest).some((target) =>
      packageEntryTargetIsWithinDirectory(packageRoot, target, aliasDirectory),
    );
  } catch {
    return false;
  }
}

export class OgAssetOwnership {
  private projectRoot = toSlash(process.cwd());
  private readonly linkedPackageRoots = new Set<string>();
  private readonly dependencyPackageNames = new Map<string, string>();
  private readonly stringAliasesByFirstCharacter = new Map<string, IndexedAlias[]>();
  private regularExpressionAliases: IndexedAlias[] = [];
  private configuredAliases: IndexedAlias[] = [];
  // Package root lookups (realpath + package.json walk) by specifier and
  // resolved id. The same dependency import recurs across many importers, and
  // the lookup only depends on that pair and the configuration. Cleared with
  // the linked package roots on every reset and reconfigure.
  private readonly resolvedImportPackageRoots = new Map<string, Promise<string | null>>();

  configure(projectRoot: string, aliases: readonly Alias[]): void {
    this.projectRoot = path.resolve(projectRoot);
    this.resolvedImportPackageRoots.clear();
    this.dependencyPackageNames.clear();
    try {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(this.projectRoot, "package.json"), "utf8"),
      );
      for (const field of [
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
      ]) {
        const dependencies = manifest[field];
        if (dependencies === null || typeof dependencies !== "object") continue;
        for (const [packageName, value] of Object.entries(dependencies)) {
          this.dependencyPackageNames.set(packageName, getAliasedPackageName(value) ?? packageName);
        }
      }
    } catch {}

    this.stringAliasesByFirstCharacter.clear();
    this.regularExpressionAliases = [];
    this.configuredAliases = [];
    for (const [index, alias] of aliases.entries()) {
      const indexedAlias = { ...alias, index };
      this.configuredAliases.push(indexedAlias);
      if (typeof alias.find === "string") {
        const firstCharacter = alias.find[0];
        if (firstCharacter === undefined) continue;
        const matchingAliases = this.stringAliasesByFirstCharacter.get(firstCharacter) ?? [];
        matchingAliases.push(indexedAlias);
        this.stringAliasesByFirstCharacter.set(firstCharacter, matchingAliases);
      } else {
        this.regularExpressionAliases.push(indexedAlias);
      }
    }
  }

  reset(): void {
    this.linkedPackageRoots.clear();
    this.resolvedImportPackageRoots.clear();
  }

  /**
   * A resolveId hook filter admitting every request shouldTrackImport can
   * accept: a bare package specifier (a dependency's name is one), or one a
   * configured alias matches. Most requests are relative or virtual, and the
   * filter keeps them out of JS.
   */
  trackedImportFilter(): RegExp[] {
    return [
      BARE_PACKAGE_SPECIFIER_RE,
      ...this.configuredAliases.map(({ find }) =>
        typeof find === "string"
          ? new RegExp(`^${escapeRegExp(find)}(?:/|$)`)
          : new RegExp(find.source, find.flags.replace(/[gy]/g, "")),
      ),
    ];
  }

  shouldTrackImport(source: string): boolean {
    return (
      this.findAlias(source) !== undefined || this.getExpectedPackageName(source) !== undefined
    );
  }

  async recordResolvedImport(source: string, resolvedId: string): Promise<void> {
    const key = `${source}\0${resolvedId}`;
    let packageRoot = this.resolvedImportPackageRoots.get(key);
    if (packageRoot === undefined) {
      packageRoot = this.findResolvedImportPackageRoot(source, resolvedId);
      this.resolvedImportPackageRoots.set(key, packageRoot);
    }
    const root = await packageRoot;
    if (root !== null) this.linkedPackageRoots.add(root);
  }

  async resolveModuleBoundary(moduleId: string): Promise<OgAssetModuleBoundary | null> {
    const modulePath = path.resolve(stripViteModuleQuery(moduleId));
    let realProjectRoot: string;
    let realModulePath: string;
    try {
      [realProjectRoot, realModulePath] = await Promise.all([
        realpathNative(this.projectRoot),
        realpathNative(modulePath),
      ]);
    } catch {
      try {
        realProjectRoot = await realpathNative(this.projectRoot);
        const realModuleDir = await realpathNative(path.dirname(modulePath));
        realModulePath = path.join(realModuleDir, path.basename(modulePath));
      } catch {
        return null;
      }
    }

    const moduleDir = path.dirname(realModulePath);
    const logicalPackageRoot = getNodeModulesPackageRoot(this.projectRoot, modulePath);
    if (logicalPackageRoot !== null) {
      let realPackageRoot: string;
      try {
        realPackageRoot = await realpathNative(logicalPackageRoot);
      } catch {
        return null;
      }
      if (isPathInsideOrEqual(realPackageRoot, realModulePath)) {
        return { assetRoot: realPackageRoot, moduleDir };
      }

      const declaredPackageName = await readPackageName(logicalPackageRoot);
      if (declaredPackageName === null) return null;
      const logicalModuleRelativePath = path.relative(logicalPackageRoot, modulePath);
      if (
        path.isAbsolute(logicalModuleRelativePath) ||
        logicalModuleRelativePath === ".." ||
        logicalModuleRelativePath.startsWith("../")
      ) {
        return null;
      }
      const canonicalPackageRoot = await findPackageRoot(moduleDir, declaredPackageName);
      if (canonicalPackageRoot === null) return null;
      if (path.relative(canonicalPackageRoot, realModulePath) !== logicalModuleRelativePath) {
        return null;
      }
      return { assetRoot: canonicalPackageRoot, moduleDir };
    }

    if (isPathInsideOrEqual(realProjectRoot, realModulePath)) {
      return { assetRoot: realProjectRoot, moduleDir };
    }

    const linkedPackageRoot = [...this.linkedPackageRoots]
      .filter((root) => isPathInsideOrEqual(root, realModulePath))
      .sort((a, b) => b.length - a.length)[0];
    if (linkedPackageRoot !== undefined) {
      return { assetRoot: linkedPackageRoot, moduleDir };
    }

    const configuredAliasRoot = await this.resolveConfiguredAliasRoot(realModulePath);
    return configuredAliasRoot === null ? null : { assetRoot: configuredAliasRoot, moduleDir };
  }

  async resolveContainedAsset(assetRoot: string, assetPath: string): Promise<string | null> {
    try {
      const realPath = await realpathNative(assetPath);
      return isPathInsideOrEqual(assetRoot, realPath) ? realPath : null;
    } catch {
      return null;
    }
  }

  private findAlias(source: string): IndexedAlias | undefined {
    return [
      ...(this.stringAliasesByFirstCharacter.get(source[0] ?? "") ?? []),
      ...this.regularExpressionAliases,
    ]
      .filter((alias) => aliasMatches(alias.find, source))
      .sort((a, b) => a.index - b.index)[0];
  }

  private getExpectedPackageName(source: string): string | undefined {
    const packageName = packageNameFromSpecifier(source);
    return packageName === null ? undefined : this.dependencyPackageNames.get(packageName);
  }

  private async findResolvedImportPackageRoot(
    source: string,
    resolvedId: string,
  ): Promise<string | null> {
    const configuredAlias = this.findAlias(source);
    const sourcePackageName = packageNameFromSpecifier(source);
    const expectedPackageName = this.getExpectedPackageName(source);
    if (configuredAlias === undefined && expectedPackageName === undefined) return null;

    let realResolvedPath: string;
    try {
      realResolvedPath = await realpathNative(path.resolve(stripViteModuleQuery(resolvedId)));
    } catch {
      return null;
    }

    if (configuredAlias !== undefined) {
      return this.resolveAliasPackageRoot(
        configuredAlias,
        source,
        sourcePackageName,
        realResolvedPath,
      );
    }
    return findPackageRoot(path.dirname(realResolvedPath), expectedPackageName);
  }

  private async resolveAliasPackageRoot(
    alias: IndexedAlias,
    source: string,
    sourcePackageName: string | null,
    realResolvedPath: string,
  ): Promise<string | null> {
    const aliasTarget = applyAlias(alias.find, alias.replacement, source);
    if (!path.isAbsolute(aliasTarget)) return null;
    try {
      const realAliasTarget = await realpathNative(aliasTarget);
      const aliasTargetStat = await fs.promises.stat(realAliasTarget);
      const hasCapture = alias.find instanceof RegExp && alias.replacement.includes("$");
      let configuredDirectory: string | null = null;
      if (!hasCapture) {
        const realReplacement = await realpathNative(alias.replacement);
        const replacementStat = await fs.promises.stat(realReplacement);
        if (replacementStat.isDirectory()) configuredDirectory = realReplacement;
      }
      if (configuredDirectory !== null || aliasTargetStat.isDirectory()) {
        const aliasBoundary = configuredDirectory ?? realAliasTarget;
        const packageRoot = await findPackageRoot(path.dirname(realResolvedPath));
        if (
          packageRoot === null ||
          !isPathInsideOrEqual(aliasBoundary, packageRoot) ||
          !isPathInsideOrEqual(packageRoot, realResolvedPath)
        ) {
          return null;
        }
        return packageRoot;
      }

      const packageRoot = await findPackageRoot(path.dirname(realResolvedPath));
      if (
        packageRoot === null ||
        !(await packageOwnsAliasFile(packageRoot, sourcePackageName, realAliasTarget)) ||
        !isPathInsideOrEqual(packageRoot, realResolvedPath)
      ) {
        return null;
      }
      return packageRoot;
    } catch {
      return null;
    }
  }

  private async resolveConfiguredAliasRoot(realModulePath: string): Promise<string | null> {
    const packageRoot = await findPackageRoot(path.dirname(realModulePath));
    if (packageRoot === null || !isPathInsideOrEqual(packageRoot, realModulePath)) return null;

    for (const alias of this.configuredAliases) {
      if (!path.isAbsolute(alias.replacement)) continue;
      const packageName =
        typeof alias.find === "string" ? packageNameFromSpecifier(alias.find) : null;

      const captureIndex = alias.replacement.indexOf("$");
      if (captureIndex !== -1) {
        const packageManifestName = await readPackageName(packageRoot);
        if (packageManifestName === null || !aliasMatches(alias.find, packageManifestName))
          continue;
        const aliasTarget = applyAlias(alias.find, alias.replacement, packageManifestName);
        if (!path.isAbsolute(aliasTarget)) continue;
        try {
          const realAliasTarget = await realpathNative(aliasTarget);
          const aliasTargetStat = await fs.promises.stat(realAliasTarget);
          if (
            (aliasTargetStat.isDirectory() &&
              isPathInsideOrEqual(realAliasTarget, realModulePath)) ||
            (aliasTargetStat.isFile() && realAliasTarget === realModulePath)
          ) {
            return packageRoot;
          }
        } catch {}
        continue;
      }

      try {
        const realReplacement = await realpathNative(alias.replacement);
        const replacementStat = await fs.promises.stat(realReplacement);
        if (replacementStat.isDirectory()) {
          if (
            isPathInsideOrEqual(packageRoot, realReplacement) &&
            isPathInsideOrEqual(realReplacement, realModulePath) &&
            (await packageOwnsAliasDirectory(packageRoot, packageName, realReplacement))
          ) {
            return packageRoot;
          }
          continue;
        }

        if (
          realReplacement === realModulePath &&
          (await packageOwnsAliasFile(packageRoot, packageName, realReplacement))
        ) {
          return packageRoot;
        }
      } catch {}
    }

    return null;
  }
}

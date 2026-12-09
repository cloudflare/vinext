import { existsSync, type Dirent } from "node:fs";
import { glob } from "node:fs/promises";
import path, { toSlash } from "pathslash";
import { escapeRegExp } from "../utils/regex.js";

export const DEFAULT_PAGE_EXTENSIONS = ["tsx", "ts", "jsx", "js"] as const;
const DEFAULT_VINEXT_RESOLVE_EXTENSIONS = [
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
  ".mjs",
  ".mts",
  ".json",
] as const;

export function normalizePageExtensions(pageExtensions?: readonly string[] | null): string[] {
  if (!Array.isArray(pageExtensions) || pageExtensions.length === 0) {
    return [...DEFAULT_PAGE_EXTENSIONS];
  }

  const filtered = pageExtensions
    .filter((ext): ext is string => typeof ext === "string")
    .map((ext) => ext.trim().replace(/^\.+/, ""))
    .filter((ext) => ext.length > 0);
  return filtered.length > 0 ? [...filtered] : [...DEFAULT_PAGE_EXTENSIONS];
}

function buildExtensionGlob(stem: string, extensions: readonly string[]): string {
  if (extensions.length === 1) {
    return `${stem}.${extensions[0]}`;
  }
  return `${stem}.{${extensions.join(",")}}`;
}

function includeDotDirectoryMatches(pattern: string): string {
  if (!pattern.startsWith("**/")) return pattern;
  return `{**,**/.*/**}/${pattern.slice(3)}`;
}

export type ValidFileMatcher = {
  extensions: string[];
  dottedExtensions: string[];
  extensionRegex: RegExp;
  isPageFile(filePath: string): boolean;
  isAppRouterPage(filePath: string): boolean;
  isAppRouterRoute(filePath: string): boolean;
  isAppLayoutFile(filePath: string): boolean;
  isAppDefaultFile(filePath: string): boolean;
  stripExtension(filePath: string): string;
};

/**
 * Ported in spirit from Next.js createValidFileMatcher:
 * packages/next/src/server/lib/find-page-file.ts
 */
export function createValidFileMatcher(
  pageExtensions?: readonly string[] | null,
): ValidFileMatcher {
  const extensions = normalizePageExtensions(pageExtensions);
  const dottedExtensions = extensions.map((ext) => `.${ext}`);
  const extPattern = `(?:${extensions.map((ext) => escapeRegExp(ext)).join("|")})`;

  const extensionRegex = new RegExp(`\\.${extPattern}$`);
  const createLeafPattern = (fileNames: readonly string[]): RegExp => {
    const names = fileNames.length === 1 ? fileNames[0] : `(${fileNames.join("|")})`;
    return new RegExp(`(^${names}|[\\\\/]${names})\\.${extPattern}$`);
  };

  const appRouterPageRegex = createLeafPattern(["page", "route"]);
  const appRouterRouteRegex = createLeafPattern(["route"]);
  const appLayoutRegex = createLeafPattern(["layout"]);
  const appDefaultRegex = createLeafPattern(["default"]);

  return {
    extensions,
    dottedExtensions,
    extensionRegex,
    isPageFile(filePath: string) {
      return extensionRegex.test(filePath);
    },
    isAppRouterPage(filePath: string) {
      return appRouterPageRegex.test(filePath);
    },
    isAppRouterRoute(filePath: string) {
      return appRouterRouteRegex.test(filePath);
    },
    isAppLayoutFile(filePath: string) {
      return appLayoutRegex.test(filePath);
    },
    isAppDefaultFile(filePath: string) {
      return appDefaultRegex.test(filePath);
    },
    stripExtension(filePath: string) {
      return filePath.replace(extensionRegex, "");
    },
  };
}

/**
 * Find a file by basename and configured page extension in a directory.
 * Returns the first matching absolute path, or null if not found.
 */
export function findFileWithExts(
  dir: string,
  name: string,
  matcher: ValidFileMatcher,
): string | null {
  for (const ext of matcher.dottedExtensions) {
    const filePath = path.join(dir, name + ext);
    if (existsSync(filePath)) return filePath;
  }
  return null;
}

/**
 * `findFileWithExts` for page and route files, including the Pages Router's
 * `_app`, `_document`, `_error`, `404` and `500`: like `scanWithExtensions`, it
 * skips declaration files when `ts` is a page extension (Next.js
 * build/route-discovery.ts `createPagesMapping`).
 */
export function findRouteFileWithExts(
  dir: string,
  name: string,
  matcher: ValidFileMatcher,
): string | null {
  const skipDeclarations = skipsDeclarationFiles(matcher.extensions);
  for (const ext of matcher.dottedExtensions) {
    if (skipDeclarations && ext.endsWith(".d.ts")) continue;
    const filePath = path.join(dir, name + ext);
    if (existsSync(filePath)) return filePath;
  }
  return null;
}

/**
 * Add the config extensions produced by `vinext init` to vinext's resolver.
 *
 * `pageExtensions` is intentionally not part of module resolution. Next.js
 * uses it to discover route files; custom module extensions are configured
 * separately through `turbopack.resolveExtensions` or webpack
 * `resolve.extensions`.
 *
 * The default order preserves vinext's existing module-resolution behavior
 * and matches Next.js Turbopack for overlapping JavaScript and TypeScript
 * extensions.
 *
 * `.cjs`/`.cts` go last because `vinext init` renames CJS config files when it
 * adds `"type": "module"`, and app code may import those files extensionlessly.
 */
export function buildViteResolveExtensions(
  viteExtensions: readonly string[] = DEFAULT_VINEXT_RESOLVE_EXTENSIONS,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const ext of [...viteExtensions, ".cjs", ".cts"]) {
    if (seen.has(ext)) continue;
    seen.add(ext);
    result.push(ext);
  }
  return result;
}

/**
 * Normalize an explicit Next.js resolver extension list for Vite.
 *
 * Unlike `pageExtensions`, both Turbopack's `resolveExtensions` and webpack's
 * `resolve.extensions` replace their resolver defaults. The empty string is a
 * webpack/Turbopack convention for trying the import exactly as written; Vite
 * already does that before appending extensions, so it must be omitted here.
 */
export function normalizeViteResolveExtensions(extensions: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const extension of extensions) {
    const trimmed = extension.trim();
    if (!trimmed) continue;
    const dotted = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    if (seen.has(dotted)) continue;
    seen.add(dotted);
    result.push(dotted);
  }
  return result;
}

/**
 * Whether TypeScript declaration files are skipped as route candidates for the
 * given (normalized, undotted) page extensions.
 *
 * Next.js skips them in webpack only when `ts` is a page extension
 * (`build/route-discovery.ts` `createPagesMapping`), and always in Turbopack
 * (`pages_structure.rs` / `app_structure.rs`). vinext skips them where both
 * bundlers do, so an explicit `pageExtensions: ["d.ts"]` still routes them.
 */
export function skipsDeclarationFiles(extensions: readonly string[]): boolean {
  return extensions.includes("ts");
}

/**
 * Use function-form exclude for Node < 22.14 compatibility.
 *
 * Yields forward-slash relative paths: node's glob emits native (backslash)
 * separators on Windows, so each match goes through `toSlash` — this is the
 * boundary where external fs output enters the canonical forward-slash space.
 *
 * TypeScript declaration files are not page or route files when `ts` is a page
 * extension (see `skipsDeclarationFiles`). Layout scans keep them
 * (`keepDeclarationFiles`): webpack's app loader resolves `layout.d.ts`
 * through `pageExtensions`, so only Turbopack skips it.
 */
export async function* scanWithExtensions(
  stem: string,
  cwd: string,
  extensions: readonly string[],
  exclude?: (name: string) => boolean,
  options: { keepDeclarationFiles?: boolean } = {},
): AsyncGenerator<string> {
  const pattern = includeDotDirectoryMatches(buildExtensionGlob(stem, extensions));
  const skipDeclarations = !options.keepDeclarationFiles && skipsDeclarationFiles(extensions);
  for await (const file of glob(pattern, {
    cwd,
    ...(exclude ? { exclude } : {}),
  })) {
    if (skipDeclarations && file.endsWith(".d.ts")) continue;
    yield toSlash(file);
  }
}

/**
 * `scanWithExtensions` for several stems in one directory walk, grouped by
 * stem in the walk's order. node's glob walks the whole tree for each pattern,
 * and the walk dominates App Router discovery, so one walk for all stems
 * replaces one per stem. Each stem keeps the declaration-file rule its own scan
 * would apply.
 */
export async function scanStemsWithExtensions<Stem extends string>(
  stems: readonly Stem[],
  cwd: string,
  extensions: readonly string[],
  exclude?: (name: string) => boolean,
  options: { keepDeclarationFiles?: readonly Stem[] } = {},
): Promise<Map<Stem, string[]>> {
  const files = new Map<string, string[]>(stems.map((stem) => [stem, []]));
  const skipDeclarations = skipsDeclarationFiles(extensions);
  const stemGlob = stems.length === 1 ? `**/${stems[0]}` : `**/{${stems.join(",")}}`;
  const pattern = includeDotDirectoryMatches(buildExtensionGlob(stemGlob, extensions));
  for await (const file of glob(pattern, {
    cwd,
    ...(exclude ? { exclude } : {}),
  })) {
    const slashed = toSlash(file);
    // The glob matched `<stem>.<extension>`, and stems carry no dot.
    const basename = slashed.slice(slashed.lastIndexOf("/") + 1);
    const stem = basename.slice(0, basename.indexOf("."));
    const stemFiles = files.get(stem);
    if (!stemFiles) continue;
    if (
      skipDeclarations &&
      !options.keepDeclarationFiles?.some((kept) => kept === stem) &&
      slashed.endsWith(".d.ts")
    ) {
      continue;
    }
    stemFiles.push(slashed);
  }
  return files as Map<Stem, string[]>;
}

/**
 * `scanStemsWithExtensions` answered from the scan's folder listings instead
 * of a glob walk, so the walk that finds the files is the same one every
 * other lookup of the scan reads: each folder once.
 *
 * Same files, in the same order, as node's glob yields for the pattern
 * `scanStemsWithExtensions` builds (the stems and extensions under any
 * folder, dot folders included through `includeDotDirectoryMatches`; node
 * lib/internal/fs/glob.js `Glob#glob` and `#iterateSubpatterns`):
 * - A folder's matches come in pattern order (each stem, then each extension
 *   in configured order), whatever kind of entry holds the name; the first
 *   spelling of a duplicated extension wins (glob's result set).
 * - Folders are visited depth first from a stack: a folder's subfolders are
 *   pushed in listing order and popped last first. Outside dot folders, dot
 *   subfolders are pushed after the others, because only the `.*` branch of
 *   the pattern reaches them; under a dot folder that branch reaches every
 *   subfolder alike.
 * - Symlinked folders are not entered (glob's `followSymlinks` is off), and
 *   `exclude` drops any entry by name, files included.
 * - A folder that can't be read lists nothing, as glob's readdir does.
 */
export function listStemsWithExtensions<Stem extends string>(
  readDir: (dir: string) => readonly Dirent[],
  stems: readonly Stem[],
  cwd: string,
  extensions: readonly string[],
  exclude?: (name: string) => boolean,
  options: { keepDeclarationFiles?: readonly Stem[] } = {},
): Map<Stem, string[]> {
  const files = new Map<Stem, string[]>(stems.map((stem) => [stem, []]));
  const skipDeclarations = skipsDeclarationFiles(extensions);
  const candidates = new Map<string, Stem>();
  for (const stem of stems) {
    const keepDeclarations =
      !skipDeclarations || options.keepDeclarationFiles?.some((kept) => kept === stem);
    for (const extension of extensions) {
      const name = `${stem}.${extension}`;
      if (!keepDeclarations && name.endsWith(".d.ts")) continue;
      if (!candidates.has(name)) candidates.set(name, stem);
    }
  }

  const readOrNothing = (dir: string): readonly Dirent[] => {
    try {
      return readDir(dir);
    } catch {
      return [];
    }
  };

  const visit = (dir: string, relativeDir: string, insideDotFolder: boolean): void => {
    const entries = readOrNothing(dir);
    if (entries.length === 0) return;
    const names = new Set(entries.map((entry) => entry.name));
    for (const [name, stem] of candidates) {
      if (!names.has(name) || exclude?.(name)) continue;
      files.get(stem)!.push(relativeDir ? `${relativeDir}/${name}` : name);
    }
    const subfolders = entries.filter((entry) => entry.isDirectory() && !exclude?.(entry.name));
    const pushed = insideDotFolder
      ? subfolders
      : [
          ...subfolders.filter((entry) => !entry.name.startsWith(".")),
          ...subfolders.filter((entry) => entry.name.startsWith(".")),
        ];
    for (let index = pushed.length - 1; index >= 0; index--) {
      const name = pushed[index]!.name;
      visit(
        path.join(dir, name),
        relativeDir ? `${relativeDir}/${name}` : name,
        insideDotFolder || name.startsWith("."),
      );
    }
  };

  visit(cwd, "", false);
  return files;
}

// optimizeDeps.entries globs for the route source files under `dir`.
//
// The dependency scan can't parse every TypeScript declaration file as a
// module, so `.ts` leaves skip `*.d.ts`, even the ones a declaration page
// extension routes (those load on request; entries only seed the scan). A
// negated `!**/*.d.ts` entry would also prune directories named
// `*.d.ts`: tinyglobby expands ignores to their `/**` descendants. The leading
// negative extglob bypasses picomatch's dotfile guard, so it rejects `.*`
// basenames itself.
export function routeSourceOptimizeEntries(dir: string): string[] {
  return [`${dir}/**/*.{tsx,jsx,js}`, `${dir}/**/!(.*|*.d).ts`];
}

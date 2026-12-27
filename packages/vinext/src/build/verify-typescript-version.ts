import fs from "node:fs";
import { createRequire } from "node:module";
import path, { toSlash } from "pathslash";
import { isUnknownRecord } from "../utils/record.js";

const MINIMUM_TYPESCRIPT_VERSION: readonly [number, number, number] = [5, 1, 0];
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/;
const TYPESCRIPT_FILE_RE = /\.(ts|tsx)$/;
const EXCLUDED_RE = /(node_modules|.*\.d\.ts$)/;

export type TypeScriptVersionCheck = {
  root: string;
  /** `typescript.tsconfigPath` from next.config, relative to the root. */
  tsconfigPath?: string;
  /** The existing `app/` and `pages/` directories. */
  intentDirs: string[];
  /**
   * Whether a file has one of the configured `pageExtensions`. Next's dev
   * watcher skips other files before it checks for `.ts`/`.tsx`.
   */
  isPageFile?: (filePath: string) => boolean;
};

function installedTypeScriptVersion(root: string): string | null {
  let packageJsonPath: string;
  try {
    // Like Next's resolveFrom(), resolve from the real project directory.
    const realRoot = toSlash(fs.realpathSync(root));
    packageJsonPath = createRequire(path.join(realRoot, "package.json")).resolve(
      "typescript/package.json",
    );
  } catch {
    return null;
  }
  try {
    const pkg: unknown = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
    return isUnknownRecord(pkg) && typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/** `semver.lt(version, "5.1.0")`. A 5.1.0 prerelease is older than 5.1.0. */
export function isOlderThanMinimumTypeScript(version: string): boolean {
  const match = SEMVER_RE.exec(version);
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] !== MINIMUM_TYPESCRIPT_VERSION[i]) {
      return parts[i] < MINIMUM_TYPESCRIPT_VERSION[i];
    }
  }
  return match[4] !== undefined;
}

function hasTypeScriptFile(dir: string, visited = new Set<string>()): boolean {
  // Next's recursiveReadDir follows directory links; a cycle stops here.
  let realDir: string;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    return false;
  }
  if (visited.has(realDir)) return false;
  visited.add(realDir);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (EXCLUDED_RE.test(entryPath)) continue;
    let isDirectory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      // Like recursiveReadDir: a link is classified by its target, and a
      // dangling one is skipped.
      try {
        isDirectory = fs.statSync(entryPath).isDirectory();
      } catch {
        continue;
      }
    }
    if (isDirectory) {
      if (hasTypeScriptFile(entryPath, visited)) return true;
    } else if (TYPESCRIPT_FILE_RE.test(entry.name)) {
      return true;
    }
  }
  return false;
}

/**
 * Next.js treats a project as TypeScript when it has a tsconfig, or a `.ts` or
 * `.tsx` file in `app/` or `pages/` (lib/typescript/getTypeScriptIntent.ts).
 */
function usesTypeScript({ root, tsconfigPath, intentDirs }: TypeScriptVersionCheck): boolean {
  if (fs.existsSync(path.join(root, tsconfigPath || "tsconfig.json"))) return true;
  return intentDirs.some((dir) => hasTypeScriptFile(dir));
}

/**
 * Whether a file added while `next dev` runs makes Next check TypeScript
 * again (setup-dev-bundler.ts): a `.ts` or `.tsx` file in `app/` or `pages/`,
 * or the tsconfig. `watchedPath` comes from the dev watcher, which reports
 * native separators.
 */
export function isTypeScriptIntentFile(
  watchedPath: string,
  check: TypeScriptVersionCheck,
): boolean {
  const filePath = toSlash(watchedPath);
  if (filePath === path.join(check.root, check.tsconfigPath || "tsconfig.json")) return true;
  if (check.isPageFile && !check.isPageFile(filePath)) return false;
  if (!TYPESCRIPT_FILE_RE.test(filePath) || EXCLUDED_RE.test(filePath)) return false;
  return check.intentDirs.some((dir) => {
    const relative = path.relative(dir, filePath);
    return relative !== "" && !relative.startsWith("../") && !path.isAbsolute(relative);
  });
}

/**
 * The warning `next build` and `next dev` print for a TypeScript project whose
 * installed `typescript` is older than 5.1.0 (lib/verify-typescript-setup.ts),
 * or null when there's nothing to warn about.
 */
export function getTypeScriptVersionWarning(check: TypeScriptVersionCheck): string | null {
  // Read the installed version first: it's one resolve, and the intent scan
  // only has to run for the rare project with an old TypeScript.
  const version = installedTypeScriptVersion(check.root);
  if (!version || !isOlderThanMinimumTypeScript(version) || !usesTypeScript(check)) return null;
  return `Minimum recommended TypeScript version is v5.1.0, older versions can potentially be incompatible with Next.js. Detected: ${version}`;
}

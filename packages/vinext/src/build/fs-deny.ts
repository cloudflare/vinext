import fs from "node:fs";
import path from "pathslash";
import { resolveRealPath } from "../utils/path.js";
import { escapeRegExp } from "../utils/regex.js";
import type { ProtectedSourceDirs } from "./clean-output.js";

// Vite's default `server.fs.deny` (`_serverConfigDefaults` in
// vite/src/node/server/index.ts). A configured list replaces these defaults
// instead of extending them, so they are restated when none is configured.
const VITE_DEFAULT_FS_DENY = [
  ".env",
  ".env.*",
  "*.{crt,pem,key,p12,pfx,cer,der}",
  ".npmrc",
  ".yarnrc.yml",
  "**/.git/**",
];

/**
 * A copy of the configured `server.fs.deny` list, or of Vite's defaults when
 * none is configured, for a config hook to set and extend in place.
 */
export function copyFsDeny(configuredDeny: string[] | undefined): string[] {
  return [...(configuredDeny ?? VITE_DEFAULT_FS_DENY)];
}

/**
 * The `server.fs.deny` value a config hook returns to add `entries`:
 * mergeConfig appends it to a configured list, and Vite's defaults are
 * restated when none is configured.
 */
export function extendFsDeny(configuredDeny: string[] | undefined, entries: string[]): string[] {
  return configuredDeny ? entries : [...VITE_DEFAULT_FS_DENY, ...entries];
}

// picomatch syntax, and the backslash that escapes it. Vite matches deny globs
// against absolute paths, so each of these characters in a path is escaped to
// match only itself. picomatch reads a backslash in a pattern as an escape on
// Windows too, and Windows paths reach Vite with forward slashes.
const GLOB_SYNTAX_RE = /[*?[\]{}()!+@^$|\\]/g;

/** The path as given and its real path, so an alias of a directory is caught. */
function pathForms(dir: string): string[] {
  return [...new Set([dir, resolveRealPath(dir)])];
}

// Vite compiles deny globs with picomatch's `nocase` option, a regex `i` flag,
// so segments are compared the same way.
function sameIgnoringCase(a: string, b: string): boolean {
  return a.length === b.length && new RegExp(`^${escapeRegExp(a)}$`, "i").test(b);
}

/**
 * Whether the deny glob for `outputDir` matches `dir` or a path in it, or,
 * with `holdsOnly`, only `dir` or a directory holding it: their shared leading
 * segments are equal, ignoring case as Vite matches deny globs.
 */
function overlaps(outputDir: string, dir: string, holdsOnly = false): boolean {
  const outputSegments = outputDir.split("/");
  const dirSegments = dir.split("/");
  if (holdsOnly && outputSegments.length > dirSegments.length) return false;
  const shared = Math.min(outputSegments.length, dirSegments.length);
  return outputSegments
    .slice(0, shared)
    .every((segment, index) => sameIgnoringCase(segment, dirSegments[index]));
}

/** How many leading segments `a` and `b` share exactly. */
function sharedSegments(a: string, b: string): number {
  const aSegments = a.split("/");
  const bSegments = b.split("/");
  let index = 0;
  while (index < aSegments.length && aSegments[index] === bSegments[index]) index++;
  return index;
}

/**
 * Whether an existing entry differs from `dir` only in case at one of its
 * segments from `from` on, so the deny glob for `dir` would match that entry
 * too. A file system that tells case apart can hold both, e.g. `lib/` and `LIB/`.
 */
function hasCaseVariant(dir: string, from: number): boolean {
  const segments = dir.split("/");
  for (let index = Math.max(from, 1); index < segments.length; index++) {
    const parent = index === 1 ? `${segments[0]}/` : segments.slice(0, index).join("/");
    let entries: string[];
    try {
      entries = fs.readdirSync(parent);
    } catch {
      // Nothing deeper exists to match.
      return false;
    }
    const segment = segments[index];
    if (entries.some((entry) => entry !== segment && sameIgnoringCase(entry, segment))) return true;
  }
  return false;
}

/**
 * The `server.fs.deny` globs that keep the dev server, which serves the files
 * under the project root, from serving a previous build's output. A glob that
 * would match the project root or a path in one of `protectedDirs` (the app,
 * pages and public directories), ignoring case as Vite does, or another path
 * that differs from the directory only in case, is left out, so a
 * misconfigured outDir can't deny the app's own files.
 */
export function getBuildOutputFsDeny(options: {
  root: string;
  outputDirs: readonly string[];
  protectedDirs: ProtectedSourceDirs;
}): string[] {
  const roots = pathForms(path.resolve(options.root));
  const protectedDirs = Object.values(options.protectedDirs)
    .filter((dir): dir is string => typeof dir === "string" && dir !== "")
    .flatMap((dir) => pathForms(path.resolve(options.root, dir)));
  const patterns = new Set<string>();
  for (const outputDir of options.outputDirs) {
    // Static file serving checks the requested path, and module loading checks
    // the resolved id, so both forms are denied.
    for (const form of pathForms(path.resolve(options.root, outputDir))) {
      if (roots.some((root) => overlaps(form, root, true))) continue;
      if (protectedDirs.some((dir) => overlaps(form, dir))) continue;
      // Segments shared with the project root are its own path, not siblings.
      const from = Math.max(...roots.map((root) => sharedSegments(form, root)));
      if (hasCaseVariant(form, from)) continue;
      patterns.add(`${form.replace(GLOB_SYNTAX_RE, "\\$&")}/**`);
    }
  }
  return [...patterns];
}

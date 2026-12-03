import path from "pathslash";
import { resolveRealPath } from "../utils/path.js";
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

/**
 * Whether the deny glob for `outputDir` matches `dir` or a path in it, or,
 * with `holdsOnly`, only `dir` or a directory holding it: their shared leading
 * segments are equal, ignoring case as Vite matches deny globs.
 */
function overlaps(outputDir: string, dir: string, holdsOnly = false): boolean {
  const outputSegments = outputDir.toLowerCase().split("/");
  const dirSegments = dir.toLowerCase().split("/");
  if (holdsOnly && outputSegments.length > dirSegments.length) return false;
  const shared = Math.min(outputSegments.length, dirSegments.length);
  return outputSegments.slice(0, shared).every((segment, index) => segment === dirSegments[index]);
}

/**
 * The `server.fs.deny` globs that keep the dev server, which serves the files
 * under the project root, from serving a previous build's output. A glob that
 * would match the project root or a path in one of `protectedDirs` (the app,
 * pages and public directories), ignoring case as Vite does, is left out, so a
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
    // Vite checks the file it serves after resolving symlinks.
    for (const form of pathForms(path.resolve(options.root, outputDir))) {
      if (roots.some((root) => overlaps(form, root, true))) continue;
      if (protectedDirs.some((dir) => overlaps(form, dir))) continue;
      patterns.add(`${form.replace(GLOB_SYNTAX_RE, "\\$&")}/**`);
    }
  }
  return [...patterns];
}

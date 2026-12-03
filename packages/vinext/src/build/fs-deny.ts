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

// picomatch syntax, and the backslash it reads as an escape on POSIX. Vite
// matches deny globs against absolute paths, and a backslash escape is a path
// separator on Windows, so each of these characters in a path matches any one
// character (`?`) instead.
const GLOB_SYNTAX_RE = /[*?[\]{}()!+@^$|\\]/g;

/** The path as given and its real path, so an alias of a directory is caught. */
function pathForms(dir: string): string[] {
  return [...new Set([dir, resolveRealPath(dir)])];
}

// Whether a pattern segment matches a path segment as Vite matches deny globs:
// case-insensitively, with `?` matching any one character.
function matchesSegment(pattern: string, segment: string): boolean {
  if (pattern.length !== segment.length) return false;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char !== "?" && char.toLowerCase() !== segment[index]!.toLowerCase()) return false;
  }
  return true;
}

/**
 * Whether `${pattern}/**` matches a path that is `dir`'s or holds it: their
 * shared leading segments match. With `holdsOnly`, only a pattern no longer
 * than `dir` counts, one that matches `dir` or a directory holding it.
 */
function overlaps(pattern: string, dir: string, holdsOnly = false): boolean {
  const patternSegments = pattern.split("/");
  const dirSegments = dir.split("/");
  if (holdsOnly && patternSegments.length > dirSegments.length) return false;
  const shared = Math.min(patternSegments.length, dirSegments.length);
  for (let index = 0; index < shared; index++) {
    if (!matchesSegment(patternSegments[index]!, dirSegments[index]!)) return false;
  }
  return true;
}

/**
 * The `server.fs.deny` globs that keep the dev server, which serves the files
 * under the project root, from serving a previous build's output. A glob that
 * would match the project root or a path in one of `protectedDirs` (the app,
 * pages and public directories), as Vite matches it, is left out, so a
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
      const pattern = form.replace(GLOB_SYNTAX_RE, "?");
      if (roots.some((root) => overlaps(pattern, root, true))) continue;
      if (protectedDirs.some((dir) => overlaps(pattern, dir))) continue;
      patterns.add(`${pattern}/**`);
    }
  }
  return [...patterns];
}

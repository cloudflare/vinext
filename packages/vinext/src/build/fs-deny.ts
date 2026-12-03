import path from "pathslash";
import { resolveRealPath } from "../utils/path.js";
import { assertOutputDirIsSafe, type ProtectedSourceDirs } from "./clean-output.js";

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
// character instead. That can only deny more.
const GLOB_SYNTAX_RE = /[*?[\]{}()!+@^$|\\]/g;

/**
 * The `server.fs.deny` globs that keep the dev server, which serves the files
 * under the project root, from serving a previous build's output. Directories
 * the build itself would refuse (one holding the project or its sources) are
 * skipped, so a misconfigured outDir can't deny the app's own files.
 */
export function getBuildOutputFsDeny(options: {
  root: string;
  outputDirs: readonly string[];
  protectedDirs: ProtectedSourceDirs;
}): string[] {
  const patterns = new Set<string>();
  for (const outputDir of options.outputDirs) {
    const resolved = path.resolve(options.root, outputDir);
    try {
      assertOutputDirIsSafe("build output directory", resolved, options);
    } catch {
      continue;
    }
    // Vite checks the file it serves after resolving symlinks.
    for (const form of new Set([resolved, resolveRealPath(resolved)])) {
      patterns.add(`${form.replace(GLOB_SYNTAX_RE, "?")}/**`);
    }
  }
  return [...patterns];
}

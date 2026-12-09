import { toSlash } from "pathslash";
import { tryRealpathSync } from "../build/ssr-manifest.js";

/**
 * Canonical module paths, as Rolldown stores module ids: the native realpath
 * with forward slashes, or the path itself when it does not exist.
 *
 * A build asks for the same paths many times over (every route, layout and
 * module id the manifests walk), and each realpath costs a syscall per path
 * component, so results are kept until `clear()`. The owner clears it
 * whenever a path's target can have changed: a new build, a watched file
 * changing, a config resolved again.
 */
export function createCanonicalPathCache(): {
  canonicalize: (filePath: string) => string;
  clear: () => void;
} {
  const canonicalPaths = new Map<string, string>();
  return {
    canonicalize(filePath) {
      let canonicalPath = canonicalPaths.get(filePath);
      if (canonicalPath === undefined) {
        canonicalPath = toSlash(tryRealpathSync(filePath) ?? filePath);
        canonicalPaths.set(filePath, canonicalPath);
      }
      return canonicalPath;
    },
    clear() {
      canonicalPaths.clear();
    },
  };
}

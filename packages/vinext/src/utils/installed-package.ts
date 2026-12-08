import fs from "node:fs";
import path from "pathslash";
import { canonicalizeFilePath, NODE_MODULES_PATH_RE } from "./path.js";

/**
 * The first `node_modules/<packageName>` directory with a package.json found
 * from `directory` upward, as Node and Vite walk, without following links.
 */
export function findPackageDir(directory: string, packageName: string): string | null {
  for (let current = directory; ; current = path.dirname(current)) {
    const packageDir = path.join(current, "node_modules", packageName);
    if (fs.existsSync(path.join(packageDir, "package.json"))) return packageDir;
    if (path.dirname(current) === current) return null;
  }
}

/**
 * {@link findPackageDir}, resolved to the real package directory. Null unless
 * that directory is inside node_modules: a linked workspace package is source
 * the app owns, not an installed dependency.
 */
export function findInstalledPackageDir(directory: string, packageName: string): string | null {
  const packageDir = findPackageDir(directory, packageName);
  if (!packageDir) return null;
  const realPackageDir = canonicalizeFilePath(packageDir);
  return NODE_MODULES_PATH_RE.test(realPackageDir) ? realPackageDir : null;
}

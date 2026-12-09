import fs from "node:fs";
import { createRequire } from "node:module";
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

/**
 * Resolve `id` as a package the project at `from` installed: only the
 * `node_modules` directories at or above `from` are searched, never
 * NODE_PATH or Node's global folders.
 *
 * `require.resolve` also searches NODE_PATH, and pnpm's bin shims (the ones
 * that run `vite`, `vinext` and test runners) put node_modules/.pnpm/
 * node_modules on it. That exposes every package hoisted for any workspace
 * member, so a project would see dependencies it never installed. Throws like
 * `require.resolve` when the package is not installed or `id` does not
 * resolve.
 */
export function resolveInstalledPackage(from: string, id: string): string {
  const packageDir = findPackageDir(path.resolve(from), getPackageName(id));
  if (packageDir) {
    // Node searches the `node_modules` holding the package before any
    // NODE_PATH entry, so this reaches the copy found here.
    return createRequire(path.join(path.dirname(path.dirname(packageDir)), "package.json")).resolve(
      id,
    );
  }
  const error = new Error(`Cannot find module '${id}' from '${from}'`) as Error & {
    code: string;
  };
  error.code = "MODULE_NOT_FOUND";
  throw error;
}

/** The package name of a bare specifier: `@scope/name` or `name`. */
function getPackageName(id: string): string {
  const parts = id.split("/");
  return id.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

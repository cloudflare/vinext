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
 * The installed package directory a resolved, realpathed `file` is in: the
 * folder (two for a scope) under its last `node_modules`, or null outside
 * node_modules. Its name can differ from the requested package name: a
 * dependency installed under an alias (`"esm-package2": "npm:esm-package@2"`,
 * or a `file:` package named otherwise) realpaths to pnpm's store folder,
 * which is named for the package itself. So "is this installed?" is answered
 * from the path, never by matching `node_modules/<requested name>/`.
 * Turbopack likewise checks the package the request resolved into
 * (crates/next-core/src/next_server/resolve.rs:228).
 */
export function installedPackageDir(file: string): string | null {
  const marker = "/node_modules/";
  const index = file.lastIndexOf(marker);
  if (index === -1) return null;
  const start = index + marker.length;
  const parts = file.slice(start).split("/");
  const depth = parts[0]?.startsWith("@") ? 2 : 1;
  // The file itself has to be inside the package directory.
  if (parts.length <= depth) return null;
  return file.slice(0, start) + parts.slice(0, depth).join("/");
}

/**
 * Whether `packageName`, as found from `directory`, is a linked workspace
 * package: its `node_modules/<packageName>` entry exists but its real
 * directory is outside every node_modules. Next.js keeps such a package
 * bundled because it only opts out a request whose resolved real path is in
 * node_modules (build/handle-externals.ts, optOutBundlingPackageRegex). A
 * pnpm store copy (`node_modules/.pnpm/<name>@<version>/node_modules/<name>`)
 * is installed, also under an alias whose store folder has another name
 * ({@link installedPackageDir}). False when the package isn't found at all.
 */
export function isLinkedWorkspacePackage(directory: string, packageName: string): boolean {
  const packageDir = findPackageDir(directory, packageName);
  if (!packageDir) return false;
  return installedPackageDir(`${canonicalizeFilePath(packageDir)}/package.json`) === null;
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

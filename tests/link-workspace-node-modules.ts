import fs from "node:fs";
import path from "node:path";
import { symlinkDir } from "./symlink-dir.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

/**
 * Gives a temporary project the workspace's installed packages plus vinext
 * itself, as an app that depends on vinext has them.
 *
 * Linking the workspace's `node_modules` whole leaves `vinext` out (it is a
 * workspace package, not a dependency of the root), so the project's
 * `next-env.d.ts` (`import "vinext/types"`) resolves nothing. The build type
 * checks the app like `next build`, and without those types the app loses the
 * globals Next.js's own types bring (`process` through @types/node,
 * `NodeJS.ProcessEnv`, CSS modules). TypeScript 7 adds no @types package to a
 * program by itself (`types` defaults to []), so nothing else supplies them.
 */
export function linkWorkspaceNodeModules(root: string): void {
  const source = path.join(REPO_ROOT, "node_modules");
  const target = path.join(root, "node_modules");
  fs.mkdirSync(target);
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    // Package links and scope directories; pnpm's state files aren't needed.
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name === "vinext") continue;
    symlinkDir(path.join(source, entry.name), path.join(target, entry.name));
  }
  symlinkDir(path.join(REPO_ROOT, "packages/vinext"), path.join(target, "vinext"));
}

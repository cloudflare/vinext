import fs from "node:fs";
import path from "pathslash";
import { resolveInstalledPackage } from "./installed-package.js";

/**
 * Path of the project's Wrangler entry: the app's own dependency, or the one
 * the Cloudflare Vite plugin brings as its peer. `undefined` when neither is
 * installed.
 *
 * The plugin's `exports` has only an `import` condition (and no
 * `./package.json`), so `require.resolve("@cloudflare/vite-plugin")` always
 * throws. Its directory is found in the project's `node_modules` instead, and
 * Wrangler is resolved from the plugin's real location, which under pnpm is
 * where its peer is linked.
 *
 * Only `node_modules` directories count, not NODE_PATH (see
 * resolveInstalledPackage).
 */
export function resolveProjectWranglerPath(root: string): string | undefined {
  const own = tryResolveInstalled(root, "wrangler");
  if (own) return own;
  const pluginDir = findInstalledPackage(root, path.join("@cloudflare", "vite-plugin"));
  if (!pluginDir) return undefined;
  return tryResolveInstalled(fs.realpathSync(pluginDir), "wrangler");
}

function tryResolveInstalled(from: string, id: string): string | undefined {
  try {
    return resolveInstalledPackage(from, id);
  } catch {
    return undefined;
  }
}

/** The directory of `name` in the nearest `node_modules` at or above `from`. */
function findInstalledPackage(from: string, name: string): string | undefined {
  let dir = path.resolve(from);
  for (;;) {
    const candidate = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

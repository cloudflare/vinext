import fs from "node:fs";
import path from "pathslash";
import { createRequire } from "node:module";

/**
 * Path of the project's Wrangler entry: the app's own dependency, or the one
 * the Cloudflare Vite plugin brings as its peer. `undefined` when neither is
 * installed.
 *
 * The plugin's `exports` has only an `import` condition (and no
 * `./package.json`), so `require.resolve("@cloudflare/vite-plugin")` always
 * throws. Its directory is found on the project's lookup paths instead, and
 * Wrangler is resolved from the plugin's real location, which under pnpm is
 * where its peer is linked.
 */
export function resolveProjectWranglerPath(root: string): string | undefined {
  const projectRequire = createRequire(path.join(root, "package.json"));
  try {
    return projectRequire.resolve("wrangler");
  } catch {}
  const pluginDir = (projectRequire.resolve.paths("@cloudflare/vite-plugin") ?? [])
    .map((dir) => path.join(dir, "@cloudflare", "vite-plugin"))
    .find((dir) => fs.existsSync(path.join(dir, "package.json")));
  if (!pluginDir) return undefined;
  try {
    return createRequire(path.join(fs.realpathSync(pluginDir), "package.json")).resolve(
      "wrangler",
    );
  } catch {
    return undefined;
  }
}

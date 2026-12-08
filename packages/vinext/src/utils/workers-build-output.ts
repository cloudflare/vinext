import fs from "node:fs";
import path from "pathslash";

/**
 * The Wrangler config a Cloudflare Workers build wrote under `outDir`, or
 * undefined for a Node build. @cloudflare/vite-plugin emits the Worker with a
 * generated `wrangler.json` next to it: in `<outDir>/server/` when the Worker
 * is pinned to the `rsc` (App Router) or `ssr` (Pages Router) environment, as
 * `vinext init` configures it, and in `<outDir>/<worker-name>/` for a bare
 * `cloudflare()`. A Node build never writes a `wrangler.json`.
 *
 * The App Router Worker also lands at `<outDir>/server/index.js`, the path the
 * Node production server loads, so the entry file alone cannot tell the two
 * builds apart.
 */
export function findWorkersBuildConfig(outDir: string): string | undefined {
  const pinned = path.join(outDir, "server", "wrangler.json");
  if (fs.existsSync(pinned)) return pinned;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(outDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(outDir, entry.name, "wrangler.json");
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

import fs from "node:fs";
import path from "pathslash";
import { resolveBuiltViteManifestPath } from "./server-manifest.js";

const RSC_ENTRY_MANIFEST_KEY = "virtual:vinext-rsc-entry";

/**
 * Pages builds emit entry.js in Node, or index.js when the host owns the
 * Worker entry. Vite names a host-owned entry index.mjs when the project's
 * package.json isn't `"type": "module"`.
 */
export function resolveBuiltPagesEntryPath(serverDir: string): string {
  const nodeEntryPath = path.join(serverDir, "entry.js");
  if (fs.existsSync(nodeEntryPath)) return nodeEntryPath;
  for (const workerEntry of ["index.js", "index.mjs"]) {
    const workerEntryPath = path.join(serverDir, workerEntry);
    if (fs.existsSync(workerEntryPath)) return workerEntryPath;
  }
  return nodeEntryPath;
}

/**
 * Resolve the built App handler even when a deployment host owns index.js.
 * A host-owned entry is index.mjs when the project's package.json isn't
 * `"type": "module"`.
 */
export function resolveBuiltRscEntryPath(serverDir: string): string {
  const indexPath = path.join(serverDir, "index.js");
  const moduleIndexPath = path.join(serverDir, "index.mjs");
  const fallbackPath =
    !fs.existsSync(indexPath) && fs.existsSync(moduleIndexPath) ? moduleIndexPath : indexPath;
  const manifestPath = resolveBuiltViteManifestPath(serverDir);
  let manifest: unknown;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return fallbackPath;
    }
    if (error instanceof SyntaxError) return fallbackPath;
    throw error;
  }

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return fallbackPath;
  const entry = Reflect.get(manifest, RSC_ENTRY_MANIFEST_KEY);
  if (!entry || typeof entry !== "object") return fallbackPath;
  const file = Reflect.get(entry, "file");
  if (typeof file !== "string") return fallbackPath;

  const entryPath = path.resolve(serverDir, file);
  const relativePath = path.relative(serverDir, entryPath);
  if (relativePath.startsWith("../") || path.isAbsolute(relativePath)) return fallbackPath;
  return fs.existsSync(entryPath) ? entryPath : fallbackPath;
}

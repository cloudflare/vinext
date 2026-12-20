/**
 * Shared utilities for reading/writing vinext-server.json.
 *
 * Kept in a separate file so both build-time code (prerender.ts) and
 * runtime code (prod-server.ts) can import it without creating a circular
 * dependency.
 */

import path, { toSlash } from "pathslash";
import { isUnknownRecord } from "../utils/record.js";
import { readJsonFile } from "../utils/safe-json-file.js";

/**
 * Read the prerender secret from `vinext-server.json` in `serverDir`.
 *
 * Returns `undefined` if the file does not exist or cannot be parsed.
 * Callers that require a secret (i.e. the prerender phase itself) should
 * warn when this returns `undefined`.
 */
export function readPrerenderSecret(serverDir: string): string | undefined {
  const manifestPath = path.join(serverDir, "vinext-server.json");
  const manifest = readJsonFile(manifestPath);
  if (!isUnknownRecord(manifest) || typeof manifest.prerenderSecret !== "string") return undefined;
  return manifest.prerenderSecret;
}

/**
 * Read next.config `compress` from `vinext-server.json` in `serverDir`.
 *
 * Like `next start`, compression stays on unless the build recorded an
 * explicit `compress: false`, so builds without the field keep compressing.
 */
export function readServerCompress(serverDir: string): boolean {
  const manifestPath = path.join(serverDir, "vinext-server.json");
  const manifest = readJsonFile(manifestPath);
  return !isUnknownRecord(manifest) || manifest.compress !== false;
}

/**
 * Read every server output root that contains a deployable response-stage
 * graph. Paths are stored relative to the project root so build artifacts stay
 * relocatable, then resolved for post-build sidecar updates.
 */
export function readServerRuntimeOutputDirs(serverDir: string, root: string): string[] {
  const manifestPath = path.join(serverDir, "vinext-server.json");
  const manifest = readJsonFile(manifestPath);
  if (!isUnknownRecord(manifest) || !Array.isArray(manifest.runtimeOutputDirs)) return [];
  return manifest.runtimeOutputDirs
    .filter((outputDir): outputDir is string => typeof outputDir === "string")
    .map((outputDir) => path.resolve(root, outputDir));
}

/** vinext's own metadata file in a server environment's output directory. */
const SERVER_MANIFEST_FILE = "vinext-server.json";

/** Where Vite writes an environment's manifest when `build.manifest` is `true`. */
const DEFAULT_VITE_MANIFEST_FILE = ".vite/manifest.json";

/**
 * The `vinext-server.json` field for a server environment's `build.manifest`
 * when it is a custom path: the path Vite wrote the manifest to, relative to
 * the environment's output directory. Omitted for the default location.
 */
export function serverManifestViteManifestField(manifest: boolean | string | undefined): {
  viteManifest?: string;
} {
  if (typeof manifest !== "string") return {};
  const file = path.normalize(manifest);
  // vinext writes vinext-server.json into the same directory after Vite emits
  // the manifest, so a manifest at that path would be overwritten, and one
  // under a `vinext-server.json/` directory would make the write fail. Every
  // prefix of the path as written is checked, not only the normalized path:
  // writing `vinext-server.json/../manifest.json` still creates a
  // `vinext-server.json/` directory on the way. Compared case-insensitively,
  // since macOS and Windows file systems are.
  const segments = toSlash(manifest).split("/");
  const collides = segments.some(
    (_, index) =>
      path
        .normalize(segments.slice(0, index + 1).join("/"))
        .split("/")[0]
        .toLowerCase() === SERVER_MANIFEST_FILE,
  );
  if (collides) {
    throw new Error(
      `[vinext] The server environment's \`build.manifest\` is set to "${manifest}", which collides with vinext's own ${SERVER_MANIFEST_FILE}. Set \`build.manifest\` to \`true\` or another path.`,
    );
  }
  return file === DEFAULT_VITE_MANIFEST_FILE ? {} : { viteManifest: file };
}

/**
 * Resolve the Vite manifest of the server build in `serverDir`: the custom
 * `build.manifest` path the build recorded in `vinext-server.json`, or Vite's
 * default `<serverDir>/.vite/manifest.json`. A recorded path that leaves
 * `serverDir` is ignored.
 */
export function resolveBuiltViteManifestPath(serverDir: string): string {
  const defaultPath = path.join(serverDir, DEFAULT_VITE_MANIFEST_FILE);
  const manifest = readJsonFile(path.join(serverDir, SERVER_MANIFEST_FILE));
  const recorded = isUnknownRecord(manifest) ? manifest.viteManifest : undefined;
  if (typeof recorded !== "string" || recorded.length === 0) return defaultPath;
  const manifestPath = path.resolve(serverDir, recorded);
  const relativePath = path.relative(serverDir, manifestPath);
  if (
    relativePath === "" ||
    relativePath === ".." ||
    relativePath.startsWith("../") ||
    path.isAbsolute(relativePath)
  ) {
    return defaultPath;
  }
  return manifestPath;
}

import fs from "node:fs";
import path from "node:path";
import { Buffer } from "node:buffer";
import {
  CACHEABILITY_MANIFEST_MODULE,
  CACHEABILITY_REQUEST_PROJECTION_MODULE,
  projectCacheabilityManifestForRequestStage,
  type CacheabilityManifest,
} from "vinext/internal/server/cacheability-manifest";
import { resolveBuiltViteManifestPath } from "vinext/internal/build/server-manifest";
import { resolveBuildOutputDefaultWorkerConfigPath } from "./build-output.js";
import {
  cacheabilityManifestByteLimitError,
  MAX_CACHEABILITY_MANIFEST_BYTES,
} from "./cacheability-manifest-limits.js";

type JavaScriptToken = {
  kind: "identifier" | "punctuator" | "string";
  value: string;
};

export type CloudflareDeploymentTool = "cf" | "wrangler";

type GeneratedWorkerArtifact = {
  configPath: string;
  main: string;
  serverDirectory: string;
};

function tokenizeStaticImports(source: string): JavaScriptToken[] {
  const tokens: JavaScriptToken[] = [];
  let index = 0;

  const canStartRegularExpression = (): boolean => {
    const previous = tokens.at(-1);
    if (!previous) return true;
    if (previous.kind === "punctuator" && "({[=,:;!?&|+-*%^~<>".includes(previous.value)) {
      return true;
    }
    return (
      previous.kind === "identifier" &&
      /^(?:await|case|delete|do|else|in|instanceof|of|return|throw|typeof|void|yield)$/.test(
        previous.value,
      )
    );
  };

  while (index < source.length) {
    const character = source[index];
    if (/\s/.test(character)) {
      index++;
      continue;
    }
    if (character === "/" && source[index + 1] === "/") {
      index = source.indexOf("\n", index + 2);
      if (index === -1) break;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (character === "/" && canStartRegularExpression()) {
      let inCharacterClass = false;
      index++;
      while (index < source.length) {
        if (source[index] === "\\") {
          index += 2;
          continue;
        }
        if (source[index] === "[") inCharacterClass = true;
        if (source[index] === "]") inCharacterClass = false;
        if (source[index++] === "/" && !inCharacterClass) break;
      }
      while (index < source.length && /[A-Za-z]/.test(source[index])) index++;
      continue;
    }
    if (character === "`") {
      index++;
      while (index < source.length) {
        if (source[index] === "\\") {
          index += 2;
        } else if (source[index++] === "`") {
          break;
        }
      }
      continue;
    }
    if (character === '"' || character === "'") {
      const quote = character;
      const start = ++index;
      while (index < source.length && source[index] !== quote) {
        index += source[index] === "\\" ? 2 : 1;
      }
      tokens.push({ kind: "string", value: source.slice(start, index) });
      index++;
      continue;
    }
    if (/[A-Za-z_$]/.test(character)) {
      const start = index++;
      while (index < source.length && /[\w$]/.test(source[index])) index++;
      tokens.push({ kind: "identifier", value: source.slice(start, index) });
      continue;
    }
    tokens.push({ kind: "punctuator", value: character });
    index++;
  }

  return tokens;
}

/**
 * Check only the generated entry module's static dependency declarations. This
 * deliberately avoids an AST parse or module-graph walk on the deploy path,
 * while rejecting comments, strings, templates, and dynamic imports that only
 * happen to mention the manifest filename.
 */
function hasStaticModuleSpecifier(source: string, expected: string): boolean {
  const tokens = tokenizeStaticImports(source);
  let braceDepth = 0;

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.value === "{") {
      braceDepth++;
      continue;
    }
    if (token.value === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (braceDepth !== 0 || token.kind !== "identifier") continue;

    if (token.value === "import") {
      const next = tokens[index + 1];
      if (next?.kind === "string" && next.value === expected) return true;
      if (next?.value === "(" || next?.value === ".") continue;
    } else if (token.value !== "export") {
      continue;
    }

    for (let cursor = index + 1; cursor < tokens.length; cursor++) {
      const candidate = tokens[cursor];
      if (candidate.value === ";") break;
      if (candidate.kind === "identifier" && candidate.value === "from") {
        const specifier = tokens[cursor + 1];
        if (specifier?.kind === "string" && specifier.value === expected) return true;
        break;
      }
    }
  }
  return false;
}

function resolveGeneratedWranglerArtifact(
  root: string,
  configuredPath: string | undefined,
  outDir = "dist",
): GeneratedWorkerArtifact {
  const distDirectory = path.resolve(root, outDir);
  const defaultConfigPath = path.join(distDirectory, "server", "wrangler.json");
  const configPath = configuredPath ? path.resolve(root, configuredPath) : defaultConfigPath;
  const relativeConfigPath = path.relative(distDirectory, configPath);
  if (relativeConfigPath.startsWith("..") || path.isAbsolute(relativeConfigPath)) {
    const shownDistDirectory = path.relative(root, distDirectory) || ".";
    throw new Error(
      `Two-stage CDN warming requires a generated Wrangler config under ${shownDistDirectory}/. Pass --config ${path.relative(root, defaultConfigPath)} (or another generated config there).`,
    );
  }
  if (!fs.existsSync(configPath) || !fs.lstatSync(configPath).isFile()) {
    throw new Error(
      `Two-stage CDN warming requires the generated Wrangler config at ${path.relative(root, configPath)}. Rebuild the app before deploying.`,
    );
  }
  let config: unknown;
  try {
    config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (cause) {
    throw new Error("Two-stage CDN warming could not parse the generated Wrangler config.", {
      cause,
    });
  }
  const main =
    config && typeof config === "object" && !Array.isArray(config)
      ? (config as Record<string, unknown>).main
      : undefined;
  if (typeof main !== "string" || main.length === 0) {
    throw new Error("Two-stage CDN warming requires a generated Wrangler main module.");
  }
  return { configPath, main, serverDirectory: path.dirname(configPath) };
}

function resolveBuildOutputArtifact(root: string): GeneratedWorkerArtifact {
  const configPath = resolveBuildOutputDefaultWorkerConfigPath(root);
  if (!fs.existsSync(configPath) || !fs.lstatSync(configPath).isFile()) {
    throw new Error(
      "Two-stage CDN warming requires a default Worker Build Output config under .cloudflare/output/. Rebuild the app before deploying.",
    );
  }
  let config: unknown;
  try {
    config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (cause) {
    throw new Error("Two-stage CDN warming could not parse the generated Build Output config.", {
      cause,
    });
  }
  const manifest =
    config && typeof config === "object" && !Array.isArray(config)
      ? (config as Record<string, unknown>).manifest
      : undefined;
  const main =
    manifest && typeof manifest === "object" && !Array.isArray(manifest)
      ? (manifest as Record<string, unknown>).mainModule
      : undefined;
  if (typeof main !== "string" || main.length === 0) {
    throw new Error("Two-stage CDN warming requires a generated Build Output main module.");
  }
  return { configPath, main, serverDirectory: path.join(path.dirname(configPath), "bundle") };
}

/**
 * Where to look when the Worker's Vite manifest is missing. vinext enables
 * `build.manifest` on the Worker environment unless the user or a plugin set
 * it, and records a custom path in vinext-server.json, so a missing file means
 * it was turned off or removed.
 */
const WORKER_VITE_MANIFEST_HINT =
  "It is emitted by `build.manifest` on the Worker environment (`environments.rsc.build.manifest` for the App Router, `environments.<worker>.build.manifest` for the Worker environment the Cloudflare plugin names for the Pages Router). Leave that setting unset, or set it to `true` or a path, make sure no plugin removes the file, and rebuild the app before deploying.";

function assertModuleReachable(
  root: string,
  artifact: GeneratedWorkerArtifact,
  moduleName: string,
): void {
  const { main, serverDirectory } = artifact;
  const mainPath = path.resolve(serverDirectory, main);
  if (!fs.existsSync(mainPath) || !fs.lstatSync(mainPath).isFile()) {
    throw new Error("Two-stage CDN warming could not find the generated Worker main module.");
  }
  // The build records a custom `build.manifest` path next to the Worker.
  const viteManifestPath = resolveBuiltViteManifestPath(serverDirectory);
  const shownViteManifestPath = path.relative(root, viteManifestPath);
  let viteManifestSource: string;
  try {
    viteManifestSource = fs.readFileSync(viteManifestPath, "utf8");
  } catch (cause) {
    const missing =
      cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT";
    throw new Error(
      missing
        ? `Two-stage CDN warming requires the Worker's Vite manifest at ${shownViteManifestPath}, which the build did not emit. ${WORKER_VITE_MANIFEST_HINT}`
        : `Two-stage CDN warming could not read the Worker's Vite manifest at ${shownViteManifestPath}.`,
      { cause },
    );
  }
  let viteManifest: Record<string, { dynamicImports?: unknown; file?: unknown; imports?: unknown }>;
  try {
    viteManifest = JSON.parse(viteManifestSource);
  } catch (cause) {
    throw new Error(
      `Two-stage CDN warming could not parse the Worker's Vite manifest at ${shownViteManifestPath}. Rebuild the app before deploying.`,
      { cause },
    );
  }
  const normalizedMain = main.replace(/^\.\//, "");
  const entryKey = Object.entries(viteManifest).find(
    ([, entry]) => entry?.file === normalizedMain,
  )?.[0];
  const queue = entryKey ? [entryKey] : [];
  const visited = new Set<string>();
  let reachable = false;
  while (queue.length > 0 && !reachable) {
    const key = queue.shift()!;
    if (visited.has(key)) continue;
    visited.add(key);
    const entry = viteManifest[key];
    if (!entry || typeof entry.file !== "string") continue;
    const modulePath = path.resolve(serverDirectory, entry.file);
    if (fs.existsSync(modulePath) && fs.lstatSync(modulePath).isFile()) {
      const relativeModule = path
        .relative(path.dirname(modulePath), path.join(serverDirectory, moduleName))
        .split(path.sep)
        .join("/");
      const specifier = relativeModule.startsWith(".") ? relativeModule : `./${relativeModule}`;
      reachable = hasStaticModuleSpecifier(fs.readFileSync(modulePath, "utf8"), specifier);
    }
    for (const references of [entry.imports, entry.dynamicImports]) {
      if (Array.isArray(references)) {
        queue.push(...references.filter((value): value is string => typeof value === "string"));
      }
    }
  }
  if (!reachable) {
    throw new Error(
      `Two-stage CDN warming requires the generated Worker graph to statically import ${moduleName}.`,
    );
  }
}

function writeStringModule(modulePath: string, value: string): void {
  const source = `export default ${JSON.stringify(value)};\n`;
  const pendingPath = `${modulePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(pendingPath, source, "utf8");
    fs.renameSync(pendingPath, modulePath);
  } finally {
    if (fs.existsSync(pendingPath)) fs.unlinkSync(pendingPath);
  }
}

/**
 * Write the version-specific manifest into the built Worker artifact.
 * The application build already imports this stable module asset, so the
 * completed dist directory remains the exact input to the final upload.
 *
 * App Router builds also emit the request stage's projection module. It
 * carries the App page routes that can admit a query-free entry, so the
 * request stage can strip the query from those dispatches without loading the
 * full manifest.
 */
function resolveCacheabilityManifestArtifact(
  root: string,
  configuredPath: string | undefined,
  deploymentTool: CloudflareDeploymentTool,
  outDir: string | undefined,
): GeneratedWorkerArtifact {
  const artifact =
    deploymentTool === "cf"
      ? resolveBuildOutputArtifact(root)
      : resolveGeneratedWranglerArtifact(root, configuredPath, outDir);
  assertModuleReachable(root, artifact, CACHEABILITY_MANIFEST_MODULE);
  const manifestPath = path.join(artifact.serverDirectory, CACHEABILITY_MANIFEST_MODULE);
  if (!fs.existsSync(manifestPath) || !fs.lstatSync(manifestPath).isFile()) {
    throw new Error(
      `Two-stage CDN warming requires ${CACHEABILITY_MANIFEST_MODULE} in the generated Worker artifact. Rebuild the app before deploying.`,
    );
  }
  return artifact;
}

/**
 * Check, before anything is uploaded, that the built Worker artifact can take
 * the cacheability manifest: the checks `writeCacheabilityManifestArtifact`
 * runs first, so a missing Worker Vite manifest fails before the probe upload.
 */
export function assertCacheabilityManifestArtifact(
  root: string,
  configuredPath: string | undefined,
  deploymentTool: CloudflareDeploymentTool = "wrangler",
  /** Vite's `build.outDir`, "dist" by default. */
  outDir?: string,
): void {
  resolveCacheabilityManifestArtifact(root, configuredPath, deploymentTool, outDir);
}

export function writeCacheabilityManifestArtifact(
  root: string,
  configuredPath: string | undefined,
  manifest: CacheabilityManifest,
  deploymentTool: CloudflareDeploymentTool = "wrangler",
  /** Vite's `build.outDir`, "dist" by default. */
  outDir?: string,
): string {
  const artifact = resolveCacheabilityManifestArtifact(
    root,
    configuredPath,
    deploymentTool,
    outDir,
  );
  const { configPath, serverDirectory } = artifact;
  const manifestPath = path.join(serverDirectory, CACHEABILITY_MANIFEST_MODULE);
  const serializedManifest = JSON.stringify(manifest);
  const manifestBytes = Buffer.byteLength(serializedManifest);
  if (manifestBytes > MAX_CACHEABILITY_MANIFEST_BYTES) {
    throw cacheabilityManifestByteLimitError(manifestBytes);
  }

  const projectionPath = path.join(serverDirectory, CACHEABILITY_REQUEST_PROJECTION_MODULE);
  const hasProjectionModule =
    fs.existsSync(projectionPath) && fs.lstatSync(projectionPath).isFile();
  // Without the projection, the request stage would never drop the query for
  // the App page paths this manifest certifies.
  if (Object.values(manifest.routes).some((route) => route.kind === "app-page")) {
    if (!hasProjectionModule) {
      throw new Error(
        `Two-stage CDN warming requires ${CACHEABILITY_REQUEST_PROJECTION_MODULE} in the generated Worker artifact. Rebuild the app before deploying.`,
      );
    }
    assertModuleReachable(root, artifact, CACHEABILITY_REQUEST_PROJECTION_MODULE);
  }

  writeStringModule(manifestPath, serializedManifest);
  if (hasProjectionModule) {
    writeStringModule(
      projectionPath,
      JSON.stringify(projectCacheabilityManifestForRequestStage(manifest)),
    );
  }
  return path.relative(root, configPath);
}

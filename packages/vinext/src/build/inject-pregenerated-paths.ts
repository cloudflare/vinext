import fs from "node:fs";
import path from "pathslash";
import {
  getPrerenderedAppRoutePatterns,
  readPrerenderManifest,
} from "../server/prerender-manifest.js";
import { PREGENERATED_CONCRETE_PATHS_MODULE } from "../server/pregenerated-concrete-paths.js";
import { readServerRuntimeOutputDirs } from "./server-manifest.js";

declare global {
  var __VINEXT_PREGENERATED_CONCRETE_PATHS: unknown;
  var __VINEXT_PRERENDERED_APP_ROUTES: unknown;
}

export function injectPregeneratedConcretePaths(
  root: string,
  applicationEntry = path.resolve(root, "dist", "server", "index.js"),
  serverOutputDir = path.resolve(root, "dist", "server"),
  additionalRuntimeDirs: readonly string[] = [],
): void {
  const manifest = readPrerenderManifest(path.join(serverOutputDir, "vinext-prerender.json"));
  const table = manifest?.pregeneratedConcretePaths ?? [];

  // Response-stage entries can be deployed independently of index.js. Keep the
  // table in a stable side-effect module imported by every generated App
  // response graph so those deployments retain the same PPR fallback guard.
  // The file is emitted during the server build; writing it after prerendering
  // updates the artifact without rebuilding or coupling core to a host
  // transport.
  // The segment prefetch hints measured at build time ride in the same module:
  // like Next.js's prefetch-hints.json, they are fixed for the deployment, and
  // the route tree prefetch serves them instead of its runtime estimate.
  // Frozen, so no request can change what later requests are told.
  const prefetchHints = manifest?.prefetchHints ?? {};
  const prefetchHintsCode =
    Object.keys(prefetchHints).length > 0
      ? `globalThis.__VINEXT_PREFETCH_HINTS__ = (() => { const f = (x) => { if (typeof x !== "object" || x === null || Object.isFrozen(x)) return x; for (const y of Object.values(x)) f(y); return Object.freeze(x); }; return f(${JSON.stringify(prefetchHints)}); })();\n`
      : "";
  // The App routes the build generated statically, written whenever there is a
  // manifest, even an empty one: the render buffers a MISS only for a listed
  // route, as Next.js reads its prerender manifest for `isSSG`, and keeps its
  // policy-based gate without one.
  const prerenderedAppRoutes = manifest ? getPrerenderedAppRoutePatterns(manifest) : null;
  const prerenderedAppRoutesCode = prerenderedAppRoutes
    ? `globalThis.__VINEXT_PRERENDERED_APP_ROUTES = ${JSON.stringify(prerenderedAppRoutes)};\n`
    : "delete globalThis.__VINEXT_PRERENDERED_APP_ROUTES;\n";
  const runtimeModuleCode =
    (table.length > 0
      ? `globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS = ${JSON.stringify(table)};\n`
      : "delete globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS;\n") +
    prerenderedAppRoutesCode +
    prefetchHintsCode;
  for (const outputDir of new Set([
    serverOutputDir,
    path.dirname(applicationEntry),
    ...additionalRuntimeDirs,
    ...readServerRuntimeOutputDirs(serverOutputDir, root),
  ])) {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, PREGENERATED_CONCRETE_PATHS_MODULE), runtimeModuleCode);
  }

  if (table.length > 0) {
    globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS = table;
  } else {
    delete globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS;
  }
  if (prerenderedAppRoutes) {
    globalThis.__VINEXT_PRERENDERED_APP_ROUTES = prerenderedAppRoutes;
  } else {
    delete globalThis.__VINEXT_PRERENDERED_APP_ROUTES;
  }
  if (Object.keys(prefetchHints).length > 0) {
    globalThis.__VINEXT_PREFETCH_HINTS__ = deepFreeze(prefetchHints);
  } else {
    delete globalThis.__VINEXT_PREFETCH_HINTS__;
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

import fs from "node:fs";
import path from "pathslash";
import { gzipSync } from "node:zlib";
import { resolveRouteClientReferences } from "../server/app-client-reference-preloader.js";
import { readClientBuildManifest } from "../utils/client-build-manifest.js";
import {
  readClientEntryManifest,
  readClientReferenceRoutes,
} from "../utils/client-entry-manifest.js";
import { SSR_MANIFEST_SHARED_CHUNKS_KEY } from "../utils/manifest-paths.js";

export type RouteSize = { size: number; firstLoad: number };
export type RouteSizeReport = { byRoute: Map<string, RouteSize>; shared: number };

/** Gzip the initial JS graph, excluding chunks only loaded by dynamic imports. */
export function collectRouteSizes(options: {
  root: string;
  clientDir: string;
  router: "app" | "pages";
  routes: readonly { pattern: string; filePath?: string }[];
}): RouteSizeReport | undefined {
  const entry = readClientEntryManifest(options.clientDir);
  const build = readClientBuildManifest(path.join(options.clientDir, ".vite/manifest.json"));
  if (!entry || !build) return undefined;

  try {
    const chunksByFile = new Map(Object.values(build).map((chunk) => [chunk.file, chunk]));
    const closure = (files: readonly string[]) => {
      const result = new Set<string>();
      const visit = (file: string) => {
        if (!file.endsWith(".js") || result.has(file)) return;
        result.add(file);
        for (const id of chunksByFile.get(file)?.imports ?? []) {
          const imported = build[id]?.file;
          if (!imported) throw new Error(`Missing client chunk: ${id}`);
          visit(imported);
        }
      };
      for (const file of files) visit(file);
      return result;
    };
    const gzipSizes = new Map<string, number>();
    const measure = (files: ReadonlySet<string>) => {
      let total = 0;
      for (const file of files) {
        let bytes = gzipSizes.get(file);
        if (bytes === undefined) {
          bytes = gzipSync(fs.readFileSync(path.join(options.clientDir, file))).byteLength;
          gzipSizes.set(file, bytes);
        }
        total += bytes;
      }
      return total;
    };

    let sharedFiles: Set<string>;
    let routeFiles: (pattern: string, filePath?: string) => Set<string> | undefined;
    if (options.router === "pages") {
      const ssrManifest = JSON.parse(
        fs.readFileSync(path.join(options.clientDir, ".vite/ssr-manifest.json"), "utf8"),
      ) as Record<string, string[]>;
      const appEntry = Object.keys(ssrManifest).find((key) =>
        /(^|\/)pages\/_app\.[^/]+$/.test(key),
      );
      sharedFiles = closure([
        ...(ssrManifest[SSR_MANIFEST_SHARED_CHUNKS_KEY] ?? []),
        ...(appEntry ? (ssrManifest[appEntry] ?? []) : []),
      ]);
      routeFiles = (_pattern, filePath) =>
        filePath
          ? closure(ssrManifest[path.relative(options.root, filePath)] ?? [])
          : new Set();
    } else {
      const plan = readClientReferenceRoutes(options.clientDir);
      const references = entry.appClientReferenceChunks;
      if (!entry.appBrowserEntry || !plan || !references) return undefined;
      const filesFor = (keys: readonly string[]) =>
        keys.flatMap((key) => {
          const module = references.modules[references.references[key]!];
          if (!module) throw new Error(`Missing client reference: ${key}`);
          return [module.file, ...(module.host ? [module.host.file] : [])];
        });
      sharedFiles = closure([
        entry.appBrowserEntry,
        ...(entry.appBrowserRuntime ? [entry.appBrowserRuntime] : []),
        ...(entry.appRouteManifest ? [entry.appRouteManifest] : []),
        ...filesFor(plan.always.map((index) => plan.references[index]!)),
      ]);
      routeFiles = (pattern) => {
        const resolved = resolveRouteClientReferences({ ...plan, async: [] }, pattern);
        return resolved ? closure(filesFor(resolved.linked)) : undefined;
      };
    }
    if (sharedFiles.size === 0) return undefined;

    const shared = measure(sharedFiles);
    const byRoute = new Map<string, RouteSize>();
    for (const route of options.routes) {
      const files = routeFiles(route.pattern, route.filePath);
      if (!files) return undefined;
      for (const file of sharedFiles) files.delete(file);
      byRoute.set(route.pattern, {
        size: measure(files),
        firstLoad: shared + measure(files),
      });
    }
    return { byRoute, shared };
  } catch {
    // Missing or incomplete client metadata must not hide the normal route report.
    return undefined;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Number((bytes / 1000).toFixed(1))} kB`;
  return `${Number((bytes / 1_000_000).toFixed(1))} MB`;
}

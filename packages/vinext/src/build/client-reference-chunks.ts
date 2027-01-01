import type { ResolvedConfig, Rollup } from "vite";
import { toManifestModuleId } from "../plugins/dynamic-preload-metadata.js";
import {
  getClientReferenceHostModuleIds,
  RESOLVED_CLIENT_REFERENCE_CHUNKS_ID,
  RESOLVED_CLIENT_REFERENCE_MODULE_PREFIX,
  type SharedRouteClientReferences,
} from "../plugins/rsc-client-reference-loaders.js";
import type { ClientReferenceChunks } from "../utils/client-reference-chunks.js";

/** As Vite's preload helper tells a stylesheet: by its URL's path. */
function isStylesheet(file: string): boolean {
  return new URL(file, "http://vinext.local/").pathname.endsWith(".css");
}

/**
 * Collect what each App Router client reference loads in the browser from the
 * client bundle: the chunk holding the module that registers it (see
 * plugins/rsc-client-reference-loaders.ts), and the JS chunks and stylesheets
 * that chunk needs, as Vite's preload helper would load them for a dynamic
 * import. JS chunks the App browser entry imports statically have loaded
 * before any Flight row decodes, so they are left out.
 *
 * Importing a chunk runs only its facade module for sure. With Rolldown's
 * `strictExecutionOrder`, a chunk that holds a registering module other
 * chunks import from wraps that module in an init function only the bundler's
 * own import call sites run. A registering module that isn't its chunk's
 * facade therefore loads through the host chunk's import of it.
 *
 * @param moduleKeys Client reference modules by resolved id, with the keys of
 *   the references each registers.
 * @param modulePreload The client build's `build.modulePreload`, which picks
 *   the JS chunks to modulepreload, as it does for Vite's preload helper. Its
 *   `resolveDependencies` sees the chunk that dynamically imports each
 *   registering module as the host, as Vite passes it.
 * @param sharedRouteReferences The references the same routes reach, in the
 *   order the routes import them, for each set with references without
 *   rendered exports (see plugins/rsc-client-reference-loaders.ts). No Flight
 *   row names a reference without rendered exports, so the chunk of each other
 *   reference of its set (its carrier) links the stylesheets of the whole set,
 *   in import order. They load whenever a carrier's row does, a client
 *   navigation's included, while the code without rendered exports never runs.
 */
export function collectClientReferenceChunks(
  bundle: Rollup.OutputBundle,
  moduleKeys: ReadonlyMap<string, readonly string[]>,
  appBrowserEntry: Rollup.OutputChunk | undefined,
  modulePreload?: ResolvedConfig["build"]["modulePreload"],
  sharedRouteReferences?: SharedRouteClientReferences,
  crossEnvCssAssets?: ReadonlySet<string>,
): ClientReferenceChunks | undefined {
  const chunks = new Map<string, Rollup.OutputChunk>();
  let host: Rollup.OutputChunk | undefined;
  for (const output of Object.values(bundle)) {
    if (output.type !== "chunk") continue;
    chunks.set(output.fileName, output);
    if (output.facadeModuleId === RESOLVED_CLIENT_REFERENCE_CHUNKS_ID) host = output;
  }
  const staticImports = (chunk: Rollup.OutputChunk): Rollup.OutputChunk[] => {
    const seen = new Set<string>([chunk.fileName]);
    const order = [chunk];
    for (let i = 0; i < order.length; i++) {
      for (const file of order[i]!.imports) {
        const imported = chunks.get(file);
        if (!imported || seen.has(file)) continue;
        seen.add(file);
        order.push(imported);
      }
    }
    return order;
  };
  const eager = new Set(
    appBrowserEntry ? staticImports(appBrowserEntry).map((chunk) => chunk.fileName) : [],
  );

  const hostIndices = new Map(
    getClientReferenceHostModuleIds(moduleKeys).map((moduleId, index) => [moduleId, index]),
  );
  // The host's own imports load before it runs the import of a module.
  const hostImports = host ? staticImports(host).map((chunk) => chunk.fileName) : [];

  const result: ClientReferenceChunks = { references: {}, modules: [] };
  for (const chunk of chunks.values()) {
    // The keys the chunk registers as it loads, then each module it holds
    // without running it.
    const keys: string[] = [];
    const hosted: { keys: readonly string[]; index: number }[] = [];
    for (const moduleId of chunk.moduleIds) {
      const moduleKeysOf = moduleKeys.get(moduleId);
      if (!moduleKeysOf) continue;
      const index = hostIndices.get(moduleId);
      if (host && moduleId !== chunk.facadeModuleId && index !== undefined) {
        hosted.push({ keys: moduleKeysOf, index });
      } else {
        keys.push(...moduleKeysOf);
      }
    }
    if (keys.length === 0 && hosted.length === 0) continue;
    const imports: string[] = [];
    const css = new Set<string>();
    // As in Vite's preload helper, a chunk's imports come before its own
    // stylesheets, so stylesheets load in import order.
    const visited = new Set<string>();
    const addDeps = (loaded: Rollup.OutputChunk) => {
      if (visited.has(loaded.fileName)) return;
      visited.add(loaded.fileName);
      if (loaded !== chunk) imports.push(loaded.fileName);
      for (const file of loaded.imports) {
        const imported = chunks.get(file);
        if (imported) addDeps(imported);
      }
      for (const file of loaded.viteMetadata?.importedCss ?? []) css.add(file);
    };
    addDeps(chunk);
    // As in Vite, a chunk that needs anything else preloads with its
    // dependencies, and `build.modulePreload` picks the JS among them. A
    // stylesheet `resolveDependencies` adds is linked before the chunk's own.
    let preloads = imports.length + css.size > 0 ? [chunk.fileName, ...imports] : [];
    let stylesheets = [...css];
    if (modulePreload === false) {
      preloads = [];
    } else if (modulePreload?.resolveDependencies && host) {
      const resolved = modulePreload.resolveDependencies(chunk.fileName, preloads, {
        hostId: host.fileName,
        hostType: "js",
      });
      preloads = resolved.filter((file) => !isStylesheet(file));
      stylesheets = [...new Set([...resolved.filter(isStylesheet), ...css])];
    }
    // The browser entry's static imports have loaded before any Flight row
    // decodes. The loader imports the chunk once its stylesheets load, so
    // preloading it only helps while it waits for them.
    const notEager = (file: string) => !eager.has(file);
    const sharedStylesheets =
      crossEnvCssAssets && crossEnvCssAssets.size > 0
        ? stylesheets.filter((file) => crossEnvCssAssets.has(file))
        : [];
    if (keys.length > 0) {
      const index =
        result.modules.push({
          file: chunk.fileName,
          imports: [...new Set(preloads)].filter(
            (file) => notEager(file) && (file !== chunk.fileName || stylesheets.length > 0),
          ),
          css: stylesheets,
          ...(sharedStylesheets.length > 0 ? { sharedCss: sharedStylesheets } : {}),
        }) - 1;
      for (const key of keys) result.references[key] = index;
    }
    // A hosted module's chunk loads only once the host has, so the chunk
    // preloads with the host's imports, unless `resolveDependencies` left it
    // out. As with a module chunk, the host preloads while stylesheets load.
    const hostedPreloads =
      modulePreload === false
        ? []
        : [
            ...new Set([
              ...hostImports.filter((file) => file !== host!.fileName || stylesheets.length > 0),
              ...(modulePreload?.resolveDependencies ? [] : [chunk.fileName]),
              ...preloads,
            ]),
          ].filter(notEager);
    for (const { keys: hostedKeys, index: hostIndex } of hosted) {
      const index =
        result.modules.push({
          file: chunk.fileName,
          imports: hostedPreloads,
          css: stylesheets,
          ...(sharedStylesheets.length > 0 ? { sharedCss: sharedStylesheets } : {}),
          host: { file: host!.fileName, index: hostIndex },
        }) - 1;
      for (const key of hostedKeys) result.references[key] = index;
    }
  }
  // Each carrier links the stylesheets of every reference of its set, in the
  // order its routes import them, as a document request links them. Route
  // groups end a group at a reference without rendered exports (see
  // planClientReferenceGroups), so its stylesheets keep their place between
  // those of the carriers before and after it, whichever carrier's row loads
  // first. Each carrier's chunk registers references of one signature only.
  const merged = new Map<ClientReferenceChunks["modules"][number], string[]>();
  for (const members of sharedRouteReferences ?? []) {
    const modules = members.map(({ key }) => {
      const index = result.references[key];
      return index === undefined ? undefined : result.modules[index];
    });
    // A stylesheet links once, where the first module to import it does.
    const css = [...new Set(modules.flatMap((module) => module?.css ?? []))];
    members.forEach(({ exportless }, index) => {
      const carrier = exportless ? undefined : modules[index];
      if (carrier && !merged.has(carrier)) merged.set(carrier, css);
    });
  }
  for (const [module, css] of merged) {
    module.css = css;
    if (crossEnvCssAssets && crossEnvCssAssets.size > 0) {
      const mergedShared = css.filter((file) => crossEnvCssAssets.has(file));
      if (mergedShared.length > 0) module.sharedCss = mergedShared;
    }
  }
  return result.modules.length > 0 ? result : undefined;
}

/**
 * Vite's build manifest keys a dynamic import by the module it imports, and
 * next/dynamic's SSR preloads look up the module a boundary imports (see
 * shims/dynamic-preload-chunks.tsx). The client build imports a client
 * reference outside every group through the module that registers it, not
 * the reference's own module, so map the reference's module to the chunk of
 * the module that registers it, keyed as Vite keys a manifest entry.
 *
 * @param getImportedIds A module's static imports, as the bundler resolved
 *   them.
 */
export function collectClientReferenceSources(
  bundle: Rollup.OutputBundle,
  getImportedIds: (moduleId: string) => readonly string[] | undefined,
  root: string,
): Record<string, string> | undefined {
  const sources: Record<string, string> = {};
  for (const output of Object.values(bundle)) {
    if (output.type !== "chunk") continue;
    for (const moduleId of output.moduleIds) {
      if (!moduleId.startsWith(RESOLVED_CLIENT_REFERENCE_MODULE_PREFIX)) continue;
      // The reference's module is the registering module's last import.
      const source = getImportedIds(moduleId)?.at(-1);
      if (source === undefined || source.startsWith("\0")) continue;
      // Keyed as next/dynamic's metadata keys the module it looks up.
      const key = toManifestModuleId(root, source);
      if (key) sources[key] = output.fileName;
    }
  }
  return Object.keys(sources).length > 0 ? sources : undefined;
}

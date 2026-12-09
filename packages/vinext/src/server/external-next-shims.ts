/**
 * `next/*` imports of server externals, the packages Node loads natively
 * (`serverExternalPackages`), resolved to vinext's shims.
 *
 * Next.js keeps a single `next` in the process: its bundles leave
 * `next/dist/*` external (build/handle-externals.ts), so an external that
 * requires `next/image` loads the same package Next.js renders with, and its
 * require hook points the context modules such a package reaches
 * (`*.shared-runtime`) at the ones the renderer provides
 * (server/require-hook.ts, `mod.prototype.require`, whose comment names this
 * case: "a dependency that uses next/image").
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/require-hook.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/handle-externals.ts
 *
 * vinext renders with its shims, compiled into the server bundle with the
 * app's build-time config (the image config, for one). An external that loads
 * the real `next` gets none of that, and a second set of React contexts. So
 * the server bundle hands its own shim modules to this registry, and Node's
 * resolution gives them to externals:
 *
 * - `require()` from a CommonJS external: `Module._load` returns a view of
 *   the bundle's module, marked `__esModule` as compiled `next` is, so
 *   Babel's and tsc's interop helpers read its `default`.
 * - `import` from an ES module external: a resolve hook sends the specifier
 *   to a bridge module whose exports are live bindings to the bundle's.
 *
 * Only the specifiers vinext shims and the build found in the app's server
 * externals are mapped, and only for importers inside `node_modules` other
 * than `next` and vinext. The state lives on `globalThis`, since the server
 * bundle and vinext's prod server each load a copy of this module. Workers
 * have no native externals, so nothing here runs there.
 */

import Module from "node:module";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "pathslash";

/** The build's list of mapped specifiers and their export names, per server environment. */
export const EXTERNAL_NEXT_SHIMS_MANIFEST = "vinext-external-next-shims.json";

const STATE_KEY_NAME = "vinext.externalNextShims";
const STATE_KEY = Symbol.for(STATE_KEY_NAME);
const BRIDGE_SCHEME = "vinext-external-next-shim:";

type ShimNamespace = Record<string, unknown>;

type ExternalNextShimState = {
  /** Export names by specifier: what the bridges export. */
  names: Map<string, Set<string>>;
  /**
   * The server bundle's modules, by specifier, with the entry that provided
   * them. The first entry keeps a specifier (in an App Router build, the RSC
   * entry, which Node loads before the SSR one); only that entry replaces
   * it, when the dev server reloads it.
   */
  modules: Map<string, { namespace: ShimNamespace; provider: string }>;
  /** The bridges' bindings, reassigned whenever their module is replaced. */
  subscribers: Map<string, ((namespace: ShimNamespace) => void)[]>;
  /** Undoes the hooks, once installed. */
  uninstall: (() => void) | null;
};

type ModuleWithLoad = typeof Module & {
  // A function property, called with `Module` as `this` and restored as is.
  _load: (
    request: string,
    parent: { filename?: string | null } | undefined,
    isMain: boolean,
  ) => unknown;
};

function getState(): ExternalNextShimState {
  const global = globalThis as typeof globalThis & {
    [STATE_KEY]?: ExternalNextShimState;
  };
  return (global[STATE_KEY] ??= {
    names: new Map(),
    modules: new Map(),
    subscribers: new Map(),
    uninstall: null,
  });
}

/**
 * Whether `file` is a module Node loads natively for the app: one in
 * `node_modules`, except `next`'s own files, which keep their package, and
 * vinext's.
 */
export function isNativeExternalImporter(file: string): boolean {
  const normalized = file.replace(/\\/g, "/");
  return (
    normalized.includes("/node_modules/") && !/\/node_modules\/(?:next|vinext)\//.test(normalized)
  );
}

function addNames(specifier: string, names: Iterable<string>): void {
  const state = getState();
  let known = state.names.get(specifier);
  if (!known) state.names.set(specifier, (known = new Set()));
  for (const name of names) known.add(name);
}

/** The module an external receives for `specifier`, read on each access. */
function commonJsView(specifier: string): ShimNamespace {
  const state = getState();
  const view: ShimNamespace = {};
  Object.defineProperty(view, "__esModule", { value: true });
  for (const name of state.names.get(specifier) ?? []) {
    Object.defineProperty(view, name, {
      enumerable: true,
      get() {
        const namespace = state.modules.get(specifier)?.namespace;
        if (!namespace) {
          throw new Error(
            `[vinext] A server external read "${name}" from ${specifier} before vinext's server bundle provided its shim.`,
          );
        }
        return namespace[name];
      },
    });
  }
  return view;
}

/**
 * The source of the bridge module an ES module external imports for
 * `specifier`: each export is a live binding, assigned when the server
 * bundle provides its module, and again if the dev server reloads it.
 */
export function createExternalNextShimBridgeSource(
  specifier: string,
  names: readonly string[],
): string {
  const locals = names.map((_, index) => `__vinext_${index}`);
  return [
    `const __state = globalThis[Symbol.for(${JSON.stringify(STATE_KEY_NAME)})];`,
    ...(locals.length > 0 ? [`let ${locals.join(", ")};`] : []),
    `export { ${locals.map((local, index) => `${local} as ${JSON.stringify(names[index])}`).join(", ")} };`,
    `__state.whenProvided(${JSON.stringify(specifier)}, (namespace) => {`,
    ...names.map((name, index) => `  ${locals[index]} = namespace[${JSON.stringify(name)}];`),
    `});`,
    "",
  ].join("\n");
}

function whenProvided(specifier: string, apply: (namespace: ShimNamespace) => void): void {
  const state = getState();
  const subscribers = state.subscribers.get(specifier) ?? [];
  subscribers.push(apply);
  state.subscribers.set(specifier, subscribers);
  const provided = state.modules.get(specifier);
  if (provided) apply(provided.namespace);
}

function isMapped(specifier: string): boolean {
  return getState().names.has(specifier);
}

/**
 * Install the hooks, once per process. `module.registerHooks` (Node 22.15+)
 * runs in the importing thread, so the bridge's names are read when it
 * loads. On older Node the `module.register` loader thread receives the
 * bridges for the names known now.
 */
function installHooks(): void {
  const state = getState();
  if (state.uninstall) return;
  Object.assign(state, { whenProvided });

  const moduleWithLoad = Module as ModuleWithLoad;
  const originalLoad = moduleWithLoad._load;
  moduleWithLoad._load = function load(this: unknown, request, parent, isMain) {
    if (isMapped(request) && parent?.filename && isNativeExternalImporter(parent.filename)) {
      return commonJsView(request);
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const resolveBridge = (specifier: string, parentURL: string | undefined): string | null =>
    isMapped(specifier) &&
    parentURL?.startsWith("file:") &&
    isNativeExternalImporter(fileURLToPath(parentURL))
      ? BRIDGE_SCHEME + encodeURIComponent(specifier)
      : null;

  let deregister: (() => void) | null = null;
  const registerHooks = (Module as unknown as { registerHooks?: RegisterHooks }).registerHooks;
  if (registerHooks) {
    const handle = registerHooks({
      resolve(specifier, context, nextResolve) {
        const url = resolveBridge(specifier, context.parentURL);
        return url
          ? { url, format: "module", shortCircuit: true }
          : nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (!url.startsWith(BRIDGE_SCHEME)) return nextLoad(url, context);
        const specifier = decodeURIComponent(url.slice(BRIDGE_SCHEME.length));
        return {
          format: "module",
          source: createExternalNextShimBridgeSource(specifier, [
            ...(state.names.get(specifier) ?? []),
          ]),
          shortCircuit: true,
        };
      },
    });
    deregister = () => handle.deregister();
  } else {
    const sources = Object.fromEntries(
      [...state.names].map(([specifier, known]) => [
        specifier,
        createExternalNextShimBridgeSource(specifier, [...known]),
      ]),
    );
    Module.register(
      `data:text/javascript,${encodeURIComponent(LOADER_THREAD_SOURCE)}`,
      import.meta.url,
      { data: { sources } },
    );
  }

  state.uninstall = () => {
    moduleWithLoad._load = originalLoad;
    deregister?.();
  };
}

type RegisterHooks = (hooks: {
  resolve(
    specifier: string,
    context: { parentURL?: string },
    nextResolve: (specifier: string, context: { parentURL?: string }) => unknown,
  ): unknown;
  load(
    url: string,
    context: unknown,
    nextLoad: (url: string, context: unknown) => unknown,
  ): unknown;
}) => { deregister(): void };

// The `module.register` loader for Node before 22.15, which has no in-thread
// hooks: the same resolution, serving the bridges built when it was
// registered (the thread shares no memory with this one).
const LOADER_THREAD_SOURCE = `
import { fileURLToPath } from "node:url";
const SCHEME = ${JSON.stringify(BRIDGE_SCHEME)};
let sources = {};
export function initialize(data) { sources = data.sources; }
function isNativeExternalImporter(file) {
  const normalized = file.replace(/\\\\/g, "/");
  return normalized.includes("/node_modules/") &&
    !/\\/node_modules\\/(?:next|vinext)\\//.test(normalized);
}
export async function resolve(specifier, context, nextResolve) {
  if (
    Object.hasOwn(sources, specifier) &&
    context.parentURL?.startsWith("file:") &&
    isNativeExternalImporter(fileURLToPath(context.parentURL))
  ) {
    return { url: SCHEME + encodeURIComponent(specifier), format: "module", shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (!url.startsWith(SCHEME)) return nextLoad(url, context);
  return { format: "module", source: sources[decodeURIComponent(url.slice(SCHEME.length))], shortCircuit: true };
}
`;

/**
 * Map each specifier for server externals to the server bundle's module for
 * it, installing the hooks if they aren't yet. Called by the module vinext
 * adds to each Node server entry (`provider` names the environment), with
 * every mapped specifier at once, so the hooks start out knowing all of them.
 */
export function provideExternalNextShims(
  provider: string,
  namespaces: Record<string, ShimNamespace>,
): void {
  const state = getState();
  for (const [specifier, namespace] of Object.entries(namespaces)) {
    addNames(specifier, Object.keys(namespace));
  }
  installHooks();
  for (const [specifier, namespace] of Object.entries(namespaces)) {
    const provided = state.modules.get(specifier);
    if (provided && provided.provider !== provider) continue;
    state.modules.set(specifier, { namespace, provider });
    for (const apply of state.subscribers.get(specifier) ?? []) apply(namespace);
  }
}

/** A build's record of the mapped specifiers and their export names. */
export type ExternalNextShimsManifest = Record<string, readonly string[]>;

/** Read the manifests a build wrote in `dirs`, the server environments' output dirs. */
export function readExternalNextShimsManifests(dirs: readonly string[]): ExternalNextShimsManifest {
  const merged: Record<string, string[]> = {};
  for (const dir of dirs) {
    const file = path.join(dir, EXTERNAL_NEXT_SHIMS_MANIFEST);
    if (!fs.existsSync(file)) continue;
    const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string[]>;
    for (const [specifier, names] of Object.entries(manifest)) {
      merged[specifier] = [...new Set([...(merged[specifier] ?? []), ...names])];
    }
  }
  return merged;
}

/**
 * Install the hooks for the specifiers a build recorded, before its server
 * entry is linked, so an external that entry imports statically already
 * resolves to the shims.
 */
export function registerExternalNextShims(manifest: ExternalNextShimsManifest): void {
  const entries = Object.entries(manifest);
  if (entries.length === 0) return;
  for (const [specifier, names] of entries) addNames(specifier, names);
  installHooks();
}

/** {@link registerExternalNextShims} for the manifests in `dirs`. */
export function registerExternalNextShimsFromDirs(dirs: readonly string[]): void {
  registerExternalNextShims(readExternalNextShimsManifests(dirs));
}

/** Undo the hooks and forget every mapping. For tests. */
export function resetExternalNextShims(): void {
  const state = getState();
  state.uninstall?.();
  state.uninstall = null;
  state.names.clear();
  state.modules.clear();
  state.subscribers.clear();
}

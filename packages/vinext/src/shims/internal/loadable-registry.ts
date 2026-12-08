/**
 * The next/dynamic preload registry (shims/dynamic.ts), kept off the public
 * `next/dynamic` module so its internals aren't part of what apps import.
 */

export type Initializer = (ids: readonly (string | number)[] | undefined) => unknown;

type LoadableRegistry = {
  all: Set<Initializer>;
  ready: Initializer[];
  /** Set once the browser has hydrated: later dynamic() calls load on render. */
  initialized: boolean;
  /**
   * Server preloads (see trackPreload()) still in flight. A request that
   * starts while another request is preloading waits for them too, instead
   * of rendering their loading state (Next.js renders it, then mismatches on
   * hydration). So a preload that never settles holds every request, where
   * Next.js holds only the one that started it.
   */
  inFlight: Set<Promise<unknown>>;
};

function createLoadableRegistry(): LoadableRegistry {
  return { all: new Set(), ready: [], initialized: false, inFlight: new Set() };
}

// In the browser, on a global symbol like LoadableContext, so duplicate
// module instances share one registry and the single `__NEXT_PRELOADREADY`
// hook flushes it. The server loads this module once per module runner, and
// each keeps its own, so one dev server (or one before a restart) never
// flushes another's loaders.
const LOADABLE_REGISTRY_KEY = Symbol.for("vinext.loadableRegistry");
export const loadableRegistry: LoadableRegistry =
  typeof window === "undefined"
    ? createLoadableRegistry()
    : ((globalThis as typeof globalThis & { [LOADABLE_REGISTRY_KEY]?: LoadableRegistry })[
        LOADABLE_REGISTRY_KEY
      ] ??= createLoadableRegistry());

/** Server preloads registered and not yet started. */
export function pendingServerPreloadCount(): number {
  return loadableRegistry.all.size;
}

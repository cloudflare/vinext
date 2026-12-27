import { shareIsolatePromise } from "./isolate-shared-promise.js";

type ClientReferenceRequire = (id: string) => Promise<unknown>;

type ClientReferenceMap = Readonly<Record<string, unknown>>;

type ClientReferencePreloaderOptions = {
  getReferences: () => ClientReferenceMap | undefined;
  getClientRequire: () => ClientReferenceRequire | undefined;
  onPreloadError?: (id: string, error: unknown) => void;
};

type ClientReferencePreloader = {
  /**
   * Load `referenceIds` in order, or every reference without them. The
   * returned promise doesn't wait for those in `streamedIds`.
   */
  preload: (referenceIds?: Iterable<string>, streamedIds?: ReadonlySet<string>) => Promise<void>;
};

const resolvedPreload = Promise.resolve();

/** A promise carrying React's thenable status fields. */
type TrackedThenable = Promise<unknown> & {
  status?: "fulfilled" | "rejected";
  value?: unknown;
  reason?: unknown;
};

/**
 * The client references each App Router route preloads before SSR, generated
 * by plugins/rsc-client-reference-loaders.ts from the RSC build's module graph.
 * Each list holds indices into `references`, or for routes into `files`.
 */
export type RouteClientReferences = {
  /** Client reference keys. */
  references: readonly string[];
  /** References any render may use, whatever its route. */
  always: readonly number[];
  /** The references each route file reaches. */
  files: readonly (readonly number[])[];
  /** Each route pattern's files. */
  routes: Readonly<Record<string, readonly number[]>>;
  /**
   * Each route pattern's files that render whatever its render does: its
   * page, layouts and templates and its slots', not its boundaries.
   */
  rendered: Readonly<Record<string, readonly number[]>>;
  /**
   * The id of the App Router element that renders each of `rendered`'s
   * files, aligned with it; `ROUTE_PAGE_ELEMENT_KEY` for the route's page.
   */
  renderedElements: Readonly<Record<string, readonly string[]>>;
  /**
   * The references each file in `rendered` reaches through static imports
   * alone, by its index in `files`; empty for the other files.
   */
  staticFiles: readonly (readonly number[])[];
  /** The files of a render without a route, such as a route-miss 404. */
  routeless: readonly number[];
  /**
   * References whose SSR modules evaluate asynchronously (top-level await),
   * which a render streams instead of waiting for.
   */
  async: readonly number[];
};

/** The client references a render loads, and those it streams instead of waiting for. */
export type RouteClientReferenceSet = {
  /**
   * In import order: the `always` set, then each route file's references in
   * the order its route files render.
   */
  references: string[];
  streamed: string[];
  /**
   * The references the route's rendered files import statically, in the
   * order they render and import them, which may differ from `references`'.
   * A render links their stylesheets whether or not their components render,
   * as Next.js links each segment's CSS (see `linkedElements`).
   */
  linked: string[];
  /**
   * Each of `linked`, by the elements (see `elementKey`) rendering the files
   * that import it. A render links one's stylesheets in its shell once one of
   * them renders before the shell flushes, as Next.js links a segment's CSS
   * beside it: below a layout still pending then, they wait for the boundary
   * to reveal instead. A streamed reference a boundary file reaches too has
   * none, and is linked in the shell.
   */
  linkedElements: Map<string, string[]>;
};

/**
 * The key `RouteClientReferences.renderedElements` gives a route's page,
 * whose element id names the request's path rather than the route's.
 */
export const ROUTE_PAGE_ELEMENT_KEY = "page:";

/** The key `RouteClientReferences.renderedElements` gives an element id. */
export function elementKey(elementId: string): string {
  return elementId.startsWith(ROUTE_PAGE_ELEMENT_KEY) ? ROUTE_PAGE_ELEMENT_KEY : elementId;
}

const SLOT_SEGMENT_KEY_PREFIX = "slot-segment:";

/**
 * The key of a segment inside parallel slot `slotId`'s element: its page, or
 * its layout at `treePosition` from the slot's root. A slot's element holds
 * its layouts and its page, so a marker beside each below the outermost
 * layout (see `app-page-route-wiring.tsx`) reports when the render reaches
 * it, which may be after its slot's element, below a layout still pending.
 */
export function slotSegmentElementKey(slotId: string, segment: "page" | number): string {
  return `${SLOT_SEGMENT_KEY_PREFIX}${segment}:${slotId}`;
}

/**
 * The key of the payload element holding the element `key` names: a slot
 * segment's slot, or the element itself.
 */
export function payloadElementKey(key: string): string {
  if (!key.startsWith(SLOT_SEGMENT_KEY_PREFIX)) return key;
  return key.slice(key.indexOf(":", SLOT_SEGMENT_KEY_PREFIX.length) + 1);
}

/**
 * The client references a render of `routePattern` preloads, or of no route
 * when it is null, and those it streams.
 * Undefined, meaning every reference, without a plan or a route to look up,
 * or for a pattern the plan doesn't know.
 */
export function resolveRouteClientReferences(
  plan: RouteClientReferences | null,
  routePattern: string | null | undefined,
): RouteClientReferenceSet | undefined {
  if (!plan || routePattern === undefined) return undefined;
  let files: readonly number[];
  let renderedFiles: readonly number[] = [];
  let renderedElements: readonly string[] = [];
  if (routePattern === null) {
    files = plan.routeless;
  } else if (Object.hasOwn(plan.routes, routePattern)) {
    files = plan.routes[routePattern]!;
    if (Object.hasOwn(plan.rendered, routePattern)) renderedFiles = plan.rendered[routePattern]!;
    if (Object.hasOwn(plan.renderedElements, routePattern)) {
      renderedElements = plan.renderedElements[routePattern]!;
    }
  } else {
    return undefined;
  }
  const indices = new Set(plan.always);
  for (const file of files) {
    for (const index of plan.files[file]!) indices.add(index);
  }
  const asyncIndices = new Set(plan.async);
  const references: string[] = [];
  const streamed: string[] = [];
  for (const index of indices) {
    const id = plan.references[index]!;
    references.push(id);
    if (asyncIndices.has(index)) streamed.push(id);
  }
  // A streamed reference a boundary (a loading.js fallback, say) reaches
  // may render outside every element, and links its stylesheets only as the
  // render orders them, so it's linked in the shell whatever renders.
  const renderedFileSet = new Set(renderedFiles);
  const boundaryStreamed = new Set<number>();
  for (const file of files) {
    if (renderedFileSet.has(file)) continue;
    for (const index of plan.files[file]!) {
      if (asyncIndices.has(index)) boundaryStreamed.add(index);
    }
  }
  // In the rendered files' own import order, which a boundary preloading one
  // of them first doesn't change.
  const linkedIndices = new Set<number>();
  const linkedElements = new Map<string, string[]>();
  for (const [position, file] of renderedFiles.entries()) {
    for (const index of plan.staticFiles[file] ?? []) {
      if (!indices.has(index)) continue;
      linkedIndices.add(index);
      const element = renderedElements[position];
      if (element === undefined || boundaryStreamed.has(index)) continue;
      const id = plan.references[index]!;
      const elements = linkedElements.get(id);
      if (!elements) linkedElements.set(id, [element]);
      else if (!elements.includes(element)) elements.push(element);
    }
  }
  const linked = Array.from(linkedIndices, (index) => plan.references[index]!);
  return { references, streamed, linked, linkedElements };
}

export function createClientReferencePreloader(
  options: ClientReferencePreloaderOptions,
): ClientReferencePreloader {
  let allReferencesPreloaded = false;
  let allReferencesPreloadPromise: Promise<void> | null = null;
  const preloadedReferences = new Set<string>();
  const referencePreloadPromises = new Map<string, Promise<void>>();

  function preloadReference(id: string, clientRequire: ClientReferenceRequire): Promise<void> {
    const existing = referencePreloadPromises.get(id);
    if (existing) {
      return existing;
    }

    const loading: TrackedThenable = clientRequire(id);
    const preloadPromise = shareIsolatePromise(
      loading
        .then(
          (value) => {
            // React's Flight client waits a tick for a module whose promise
            // doesn't report itself settled, as React marks the promises it
            // has seen. Mark it the same way, so the first render after this
            // load resolves the module's elements as a warm render does.
            loading.status = "fulfilled";
            loading.value = value;
          },
          (error: unknown) => {
            loading.status = "rejected";
            loading.reason = error;
            throw error;
          },
        )
        .catch((error) => {
          options.onPreloadError?.(id, error);
        })
        .then(() => {
          preloadedReferences.add(id);
        })
        .finally(() => {
          referencePreloadPromises.delete(id);
        }),
    );

    referencePreloadPromises.set(id, preloadPromise);
    return preloadPromise;
  }

  function preloadReferenceSet(
    referenceIds: Iterable<string>,
    refs: ClientReferenceMap,
    clientRequire: ClientReferenceRequire,
    streamedIds?: ReadonlySet<string>,
  ): Promise<void> {
    const pending: Promise<void>[] = [];

    // Loads start in order, so modules evaluate as the route imports them.
    for (const id of referenceIds) {
      // A warm render's references are all loaded: skip awaiting them.
      if (Object.hasOwn(refs, id) && !preloadedReferences.has(id)) {
        const loading = preloadReference(id, clientRequire);
        if (!streamedIds?.has(id)) pending.push(loading);
      }
    }

    if (pending.length === 0) {
      return resolvedPreload;
    }

    return Promise.all(pending).then(() => {});
  }

  return {
    preload(referenceIds, streamedIds) {
      const refs = options.getReferences();
      const clientRequire = options.getClientRequire();
      if (!refs || !clientRequire) {
        return resolvedPreload;
      }

      if (referenceIds) {
        return preloadReferenceSet(referenceIds, refs, clientRequire, streamedIds);
      }

      if (allReferencesPreloaded) {
        return resolvedPreload;
      }
      if (allReferencesPreloadPromise) {
        return allReferencesPreloadPromise;
      }

      allReferencesPreloadPromise = shareIsolatePromise(
        preloadReferenceSet(Object.keys(refs), refs, clientRequire)
          .then(() => {
            allReferencesPreloaded = true;
          })
          .finally(() => {
            allReferencesPreloadPromise = null;
          }),
      );

      return allReferencesPreloadPromise;
    },
  };
}

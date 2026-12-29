import {
  APP_BFCACHE_SEGMENT_IDENTITIES_KEY,
  APP_INTERCEPTION_CONTEXT_KEY,
  APP_INTERCEPTION_KEY,
  APP_ROUTE_FALLBACK_ID_PREFIX,
  APP_ROUTE_HEAD_ID_PREFIX,
  APP_SLOT_BINDINGS_KEY,
  APP_STREAMING_METADATA_BODY_ID_PREFIX,
  AppElementsWire,
  normalizeAppElementsSlotBindings,
  type AppElements,
  type AppElementsSlotBinding,
} from "./app-elements.js";
import { rendersSiblingIntercept, type AppRouterState } from "./app-browser-state.js";
import {
  readHistoryStateTraversalSlotPaths,
  resolveActiveSlotPaths,
  type ActiveSlotPath,
} from "./app-history-state.js";
import { isRouteMissInterceptionSource } from "./app-interception-context-header.js";
import { isNestedBfcacheSlotSegmentIdFor } from "./bfcache-identity.js";
import type {
  BrowserRouteManifest,
  BrowserRouteManifestInterception,
} from "../routing/browser-route-manifest.js";
import { matchRoutePattern } from "../routing/route-pattern.js";
import { normalizePathnameForRouteMatch, splitPathnameForRouteMatch } from "../routing/utils.js";
import { removeTrailingSlash, restoreBasePath, stripBasePath } from "../utils/base-path.js";
import { normalizePath } from "./normalize-path.js";

const SUPPLEMENTAL_REFRESH_TIMEOUT_MS = 10_000;

export type SupplementalRefreshDegradedReason = "aborted" | "failed" | "timeout";

export type SupplementalRefreshResult<T> =
  | { degraded: false; value: Awaited<T> }
  | {
      degraded: true;
      reason: SupplementalRefreshDegradedReason;
      value: Awaited<T>;
    };

export class SupplementalRefreshError extends Error {
  readonly reason: SupplementalRefreshDegradedReason;

  constructor(reason: SupplementalRefreshDegradedReason) {
    super(`[vinext] Supplemental parallel-route refresh ${reason}`);
    this.name = "SupplementalRefreshError";
    this.reason = reason;
  }
}

export function requireCompleteSupplementalRefresh<T>(
  result: SupplementalRefreshResult<T>,
): Awaited<T> {
  if (result.degraded) throw new SupplementalRefreshError(result.reason);
  return result.value;
}

export function resolveServerActionSupplementalRefresh<T>(
  result: SupplementalRefreshResult<T>,
  currentValue: Awaited<T>,
): { retry: boolean; value: Awaited<T> } {
  return result.degraded
    ? { retry: result.reason !== "aborted", value: currentValue }
    : { retry: false, value: result.value };
}

export type SupplementalRefreshHandle = {
  finish(): void;
  signal: AbortSignal;
};

/**
 * Whether a payload renders the whole intercepting route, which Next.js renders
 * alone: it keeps nothing of its source or of any other render but the mounted
 * slots it left out, filled from the render of the URL the client kept each from.
 */
function rendersWholeInterceptingRoute(elements: AppElements): boolean {
  return AppElementsWire.readMetadata(elements).wholeInterceptionSource !== null;
}

// The slots a payload left out for the client to keep: mounted slots that have
// only a default in the tree it renders.
function leftMountedSlotIds(elements: AppElements): string[] {
  return AppElementsWire.readMetadata(elements)
    .slotBindings.filter(
      (binding) => binding.state === "default" && !Object.hasOwn(elements, binding.slotId),
    )
    .map((binding) => binding.slotId);
}

/**
 * Whether a payload takes a fan-out's renders. The whole intercepting route
 * takes only the slots it left for the client to keep, which Next.js refetches
 * from the URL each was rendered at, as it does for any reused segment.
 */
export function takesSupplementalRefreshes(elements: AppElements): boolean {
  return !rendersWholeInterceptingRoute(elements) || leftMountedSlotIds(elements).length > 0;
}

/**
 * What an active slot of a state shows: the URL it was rendered at, the one a
 * fan-out refetches it from, and whether that render was an intercept. A slot
 * showing a page and one showing an intercept can share a URL, and each is
 * filled only from its own render of it.
 */
type KeptSlot = {
  intercepted: boolean;
  /** The path and search, without basePath, it was rendered at. */
  pathAndSearch: string;
};

/**
 * The slots a state keeps, each with the URL it was rendered at: a page's own
 * URL, or the URL a slot showing an intercept was intercepted at (see
 * resolvePersistedRefreshInterceptions).
 */
export function resolveKeptSlots(
  slotBindings: readonly AppElementsSlotBinding[],
): ReadonlyMap<string, KeptSlot> {
  const keptSlots = new Map<string, KeptSlot>();
  for (const binding of slotBindings) {
    if (binding.state !== "active" || binding.activeRouteId == null) continue;
    const route = AppElementsWire.parseElementKey(binding.activeRouteId);
    if (route?.kind === "route") {
      keptSlots.set(binding.slotId, {
        intercepted: binding.interceptionId != null,
        pathAndSearch: binding.refreshPathAndSearch ?? route.path,
      });
    }
  }
  return keptSlots;
}

/**
 * A state's bindings as of the URL it is shown at. A shallow history write (a
 * raw pushState or replaceState) moves the URL without a render, as Next.js'
 * ACTION_RESTORE moves its canonical URL and keeps the tree, so the slots the
 * state's page rendered still carry the URL it was committed at. They move to
 * the shown URL, which a refresh or a server action's revalidation requests
 * itself, as Next.js refreshes a segment with no refresh URL of its own at the
 * canonical URL. A slot an earlier page left keeps the URL it was rendered at.
 */
export function withShownUrlSlotBindings<
  T extends Pick<AppRouterState, "navigationSnapshot" | "slotBindings">,
>(state: T, shownUrl: URL, basePath: string): T {
  const committedPathAndSearch =
    state.navigationSnapshot.pathname + state.navigationSnapshot.search;
  const shownPathAndSearch = `${stripBasePath(shownUrl.pathname, basePath)}${shownUrl.search}`;
  if (committedPathAndSearch === shownPathAndSearch) return state;
  let changed = false;
  const slotBindings = state.slotBindings.map((binding) => {
    if (binding.state !== "active" || binding.refreshPathAndSearch !== committedPathAndSearch) {
      return binding;
    }
    changed = true;
    return { ...binding, refreshPathAndSearch: shownPathAndSearch };
  });
  return changed ? { ...state, slotBindings } : state;
}

/**
 * The slots a traversal keeps from the history entry it goes to, each with the
 * URL it is refetched at, or null when the entry names none. The entry
 * records each slot with the URL it was rendered at, and the URL its page
 * rendered its own slots at: the entry's own URL, or, for an entry a raw
 * history write created, the URL of the tree the write copied
 * (readHistoryStateTraversalSlotPaths). The page's own slots come from the
 * request the traversal makes, for the entry's URL or a redirect hop's, as
 * Next.js fills the segments with no refresh URL of their own from its
 * primary request (see withShownUrlSlotBindings). The others keep their URL.
 * Ref: packages/next/src/client/components/router-reducer/reducers/restore-reducer.ts
 */
export function resolveHistoryTraversalSlotPaths(options: {
  basePath: string;
  entryUrl: URL;
  historyState: unknown;
  requestedUrl: URL;
}): readonly ActiveSlotPath[] | null {
  const traversalSlotPaths = readHistoryStateTraversalSlotPaths(options.historyState);
  if (traversalSlotPaths === null) return null;
  const { renderedAt, slotPaths } = traversalSlotPaths;
  const renderedUrl =
    renderedAt === null ? options.entryUrl : new URL(renderedAt, options.entryUrl);
  const renderedPathAndSearch = `${stripBasePath(renderedUrl.pathname, options.basePath)}${renderedUrl.search}`;
  const requestedPathAndSearch = `${stripBasePath(options.requestedUrl.pathname, options.basePath)}${options.requestedUrl.search}`;
  if (renderedPathAndSearch === requestedPathAndSearch) return slotPaths;
  return slotPaths.map((slotPath) =>
    slotPath.pathAndSearch === renderedPathAndSearch
      ? { ...slotPath, pathAndSearch: requestedPathAndSearch }
      : slotPath,
  );
}

/**
 * The slots a history entry's state kept, each with the URL it was rendered
 * at, for a traversal that starts from another entry; null when the entry names
 * none.
 */
export function resolveHistoryKeptSlots(
  activeSlotPaths: readonly ActiveSlotPath[] | null,
): ReadonlyMap<string, KeptSlot> | null {
  if (activeSlotPaths === null) return null;
  return new Map(
    activeSlotPaths.map(({ intercepted, pathAndSearch, slotId }) => [
      slotId,
      { intercepted, pathAndSearch },
    ]),
  );
}

function keptFrom(
  keptSlots: ReadonlyMap<string, KeptSlot>,
  slotId: string,
  pathAndSearch: string,
  intercepted: boolean,
): boolean {
  const keptSlot = keptSlots.get(slotId);
  return keptSlot?.pathAndSearch === pathAndSearch && keptSlot.intercepted === intercepted;
}

// The whole intercepting route keeps nothing of another render but the slots
// it left for the client to keep, each from the render of the URL the client
// kept it from, when the state names one: another URL may render the same slot
// for other params. An intercepted render supplies only the slot it intercepts,
// and only when that slot showed the intercept; a page's render, only a slot
// that showed a page.
function mergeLeftMountedSlots(
  currentElements: AppElements,
  refreshedElements: AppElements,
  keptSlots: ReadonlyMap<string, KeptSlot> | null,
): AppElements {
  const refreshedMetadata = AppElementsWire.readMetadata(refreshedElements);
  const leftSlotIds = new Set(leftMountedSlotIds(currentElements));
  const interceptedSlotId = refreshedMetadata.interception?.slotId ?? null;
  const refreshedBindings = refreshedMetadata.slotBindings.filter(
    (binding) =>
      binding.state === "active" &&
      leftSlotIds.has(binding.slotId) &&
      (interceptedSlotId === null || binding.slotId === interceptedSlotId) &&
      (keptSlots === null ||
        (binding.refreshPathAndSearch !== undefined &&
          keptFrom(
            keptSlots,
            binding.slotId,
            binding.refreshPathAndSearch,
            interceptedSlotId !== null,
          ))) &&
      Object.hasOwn(refreshedElements, binding.slotId),
  );
  if (refreshedBindings.length === 0) return currentElements;

  const currentMetadata = AppElementsWire.readMetadata(currentElements);
  const refreshedSlotIds = refreshedBindings.map((binding) => binding.slotId);
  const slotBindings = currentMetadata.slotBindings.filter(
    (binding) => !refreshedSlotIds.includes(binding.slotId),
  );
  slotBindings.push(...refreshedBindings);
  const merged: Record<string, AppElements[keyof AppElements]> = {
    ...currentElements,
    [APP_SLOT_BINDINGS_KEY]: normalizeAppElementsSlotBindings(slotBindings, {
      layoutIds: currentMetadata.layoutIds,
    }),
  };
  for (const slotId of refreshedSlotIds) merged[slotId] = refreshedElements[slotId];
  copySlotIdentities(merged, currentElements, refreshedElements, refreshedSlotIds);
  return merged;
}

function slotTreePath(slotId: string): string | null {
  const parsedSlot = AppElementsWire.parseElementKey(slotId);
  return parsedSlot?.kind === "slot" ? parsedSlot.treePath : null;
}

function isChildrenSlotId(slotId: string): boolean {
  const parsedSlot = AppElementsWire.parseElementKey(slotId);
  return parsedSlot?.kind === "slot" && parsedSlot.name === "children";
}

/**
 * A source tree's children carrier and the unmatched children slot of the
 * current render it fills.
 */
type ChildrenPromotion = {
  carrierSlotId: string;
  destinationSlotId: string;
};

/**
 * The promotion mergeRefreshedParallelSlot makes when the state names the URL
 * each slot was kept from: the refreshed render's one children carrier
 * rendered at the URL the client kept the current render's one unmatched
 * children slot from. Null when there is none, or it is ambiguous; then
 * nothing is promoted.
 */
function findKeptChildrenPromotion(
  currentMetadata: ReturnType<typeof AppElementsWire.readMetadata>,
  refreshedMetadata: ReturnType<typeof AppElementsWire.readMetadata>,
  keptSlots: ReadonlyMap<string, KeptSlot>,
): ChildrenPromotion | null {
  const interceptedSlotId = currentMetadata.interception?.slotId ?? null;
  const refreshedChildrenBindings = refreshedMetadata.slotBindings.filter(
    (binding) =>
      binding.state === "active" &&
      binding.slotId !== interceptedSlotId &&
      isChildrenSlotId(binding.slotId),
  );
  const destinationSlotIds = currentMetadata.slotBindings
    .filter(
      (binding) =>
        binding.state === "unmatched" &&
        isChildrenSlotId(binding.slotId) &&
        !refreshedChildrenBindings.some((refreshed) => refreshed.slotId === binding.slotId),
    )
    .map((binding) => binding.slotId);
  if (destinationSlotIds.length !== 1) return null;
  const destinationSlotId = destinationSlotIds[0];
  // The carrier holds the page at a shallower children address than the
  // slot it fills, so a children slot at the same or a deeper address is
  // filled from its own render, never promoted. The carrier's own slot can be
  // kept from the same URL: a promotion keeps both.
  const destinationTreePath = slotTreePath(destinationSlotId);
  const carriers = refreshedChildrenBindings.filter((binding) => {
    const carrierTreePath = slotTreePath(binding.slotId);
    return (
      binding.refreshPathAndSearch !== undefined &&
      destinationTreePath !== null &&
      carrierTreePath !== null &&
      isDescendantPathname(destinationTreePath, carrierTreePath) &&
      keptFrom(keptSlots, destinationSlotId, binding.refreshPathAndSearch, false)
    );
  });
  return carriers.length === 1 ? { carrierSlotId: carriers[0].slotId, destinationSlotId } : null;
}

export function mergeRefreshedParallelSlot(
  currentElements: AppElements,
  refreshedElements: AppElements,
  keptSlots: ReadonlyMap<string, KeptSlot> | null = null,
): AppElements {
  if (rendersWholeInterceptingRoute(currentElements)) {
    return mergeLeftMountedSlots(currentElements, refreshedElements, keptSlots);
  }
  const refreshedMetadata = AppElementsWire.readMetadata(refreshedElements);
  const interception = refreshedMetadata.interception;
  if (interception === null) {
    const currentMetadata = AppElementsWire.readMetadata(currentElements);
    // The slot an intercepted payload shows its intercept in stays its own,
    // whatever the source matches there from its own URL. When the state names
    // the URL each slot was kept from, a render fills only the slots kept from
    // the URL it was fetched from: the slots the refreshed URL rendered stay
    // its own, as Next.js fills only the segments it reused from that URL.
    // Ref: packages/next/src/client/components/render-tree.ts
    // (accumulateRefreshUrl)
    const interceptedSlotId = currentMetadata.interception?.slotId ?? null;
    // A source tree's children carrier fills the one unmatched children slot
    // of the current render it is promoted into (see below), so it is kept
    // from the URL that slot was kept from.
    const keptPromotion =
      keptSlots === null
        ? null
        : findKeptChildrenPromotion(currentMetadata, refreshedMetadata, keptSlots);
    const refreshedBindings = refreshedMetadata.slotBindings.filter(
      (binding) =>
        binding.state === "active" &&
        binding.slotId !== interceptedSlotId &&
        (keptSlots === null ||
          binding.slotId === keptPromotion?.carrierSlotId ||
          (binding.refreshPathAndSearch !== undefined &&
            keptFrom(keptSlots, binding.slotId, binding.refreshPathAndSearch, false))) &&
        Object.hasOwn(refreshedElements, binding.slotId),
    );
    if (refreshedBindings.length === 0) {
      return supplyRetainedElements(currentElements, refreshedElements);
    }

    const suppliesSourceTree = refreshedBindings.some((binding) => {
      const parsedSlot = AppElementsWire.parseElementKey(binding.slotId);
      return parsedSlot?.kind === "slot" && parsedSlot.name === "children";
    });
    if (suppliesSourceTree) {
      const refreshedSlotIds = new Set(refreshedBindings.map((binding) => binding.slotId));
      const refreshedChildrenBindings = refreshedBindings.filter((binding) => {
        const parsedSlot = AppElementsWire.parseElementKey(binding.slotId);
        return parsedSlot?.kind === "slot" && parsedSlot.name === "children";
      });
      // When the state names the URL each slot was kept from, a slot the
      // source tree renders but the client did not keep from its URL stays as
      // the current payload shows it, whatever its state, as above: only the
      // promoted destination takes the carrier. So does a slot of the current
      // render the state names as kept, which the source tree leaves.
      const rejectedSlotIds =
        keptSlots === null
          ? null
          : new Set(
              [
                ...refreshedMetadata.slotBindings.map((binding) => binding.slotId),
                ...currentMetadata.slotBindings
                  .map((binding) => binding.slotId)
                  .filter((slotId) => keptSlots.has(slotId)),
              ].filter(
                (slotId) =>
                  !refreshedSlotIds.has(slotId) && slotId !== keptPromotion?.destinationSlotId,
              ),
            );
      // A rejected slot keeps its current binding even when the current
      // payload left its element out, as it does for a default slot already
      // mounted: the merge then leaves the element out too, so the commit
      // keeps the slot the client shows.
      const retainedBindings = currentMetadata.slotBindings.filter((binding) => {
        const parsedSlot = AppElementsWire.parseElementKey(binding.slotId);
        const rejected = rejectedSlotIds?.has(binding.slotId) === true;
        return (
          (binding.state === "active" || rejected) &&
          parsedSlot?.kind === "slot" &&
          !refreshedSlotIds.has(binding.slotId) &&
          (rejected || Object.hasOwn(currentElements, binding.slotId))
        );
      });
      // A route reached through a named parallel slot can describe its source
      // page as an unmatched children slot at a deeper layout address, while
      // the supplemental source response carries the same page at the root
      // children address. Promote that single unambiguous carrier so the
      // mounted layout reads the fresh source page rather than the unmatched
      // marker. When the state names the URL each slot was kept from, only the
      // carrier rendered at the URL that slot was kept from is promoted.
      let promotion: {
        carrier: AppElementsSlotBinding;
        destination: AppElementsSlotBinding;
      } | null = null;
      if (keptSlots === null) {
        const promotableChildrenBindings = currentMetadata.slotBindings.filter(
          (binding) =>
            binding.state === "unmatched" &&
            isChildrenSlotId(binding.slotId) &&
            !refreshedSlotIds.has(binding.slotId),
        );
        if (refreshedChildrenBindings.length === 1 && promotableChildrenBindings.length === 1) {
          promotion = {
            carrier: refreshedChildrenBindings[0],
            destination: promotableChildrenBindings[0],
          };
        }
      } else if (keptPromotion !== null) {
        const carrier = refreshedChildrenBindings.find(
          (binding) => binding.slotId === keptPromotion.carrierSlotId,
        );
        const destination = currentMetadata.slotBindings.find(
          (binding) => binding.slotId === keptPromotion.destinationSlotId,
        );
        if (carrier !== undefined && destination !== undefined) {
          promotion = { carrier, destination };
        }
      }
      const promotedBindings: AppElementsSlotBinding[] =
        promotion === null
          ? []
          : [
              {
                ...promotion.destination,
                activeRouteId: promotion.carrier.activeRouteId,
                ...(promotion.carrier.refreshPathAndSearch !== undefined
                  ? { refreshPathAndSearch: promotion.carrier.refreshPathAndSearch }
                  : {}),
                state: "active",
              },
            ];
      const retainedSlotIds = new Set(
        [...retainedBindings, ...promotedBindings].map((binding) => binding.slotId),
      );
      const slotBindings = refreshedMetadata.slotBindings.filter(
        (binding) => !retainedSlotIds.has(binding.slotId),
      );
      slotBindings.push(...retainedBindings, ...promotedBindings);
      const merged: Record<string, AppElements[keyof AppElements]> = {
        ...refreshedElements,
        ...(currentMetadata.interception === null
          ? {}
          : {
              [APP_INTERCEPTION_KEY]: currentMetadata.interception,
              [APP_INTERCEPTION_CONTEXT_KEY]: currentMetadata.interceptionContext,
              [AppElementsWire.keys.retainedElementIds]: currentMetadata.retainedElementIds,
            }),
        [APP_SLOT_BINDINGS_KEY]: normalizeAppElementsSlotBindings(slotBindings, {
          layoutIds: refreshedMetadata.layoutIds,
        }),
      };
      for (const binding of retainedBindings) {
        if (Object.hasOwn(currentElements, binding.slotId)) {
          merged[binding.slotId] = currentElements[binding.slotId];
        } else {
          delete merged[binding.slotId];
        }
      }
      copySlotIdentities(
        merged,
        refreshedElements,
        currentElements,
        retainedBindings.map((binding) => binding.slotId),
      );
      if (promotion !== null) {
        merged[promotion.destination.slotId] = refreshedElements[promotion.carrier.slotId];
      }
      // The layouts and templates the refreshed URL rendered stay its own, as
      // they would on a hard load of that URL: the source's render fills only
      // the ones it left out.
      keepRenderedLayoutElements(merged, currentElements);
      copyRefreshedBranchElements(merged, currentElements, {
        overwrite: currentMetadata.retainedElementIds.length > 0,
      });
      return merged;
    }

    const refreshedSlotIds = new Set(refreshedBindings.map((binding) => binding.slotId));
    const slotBindings = currentMetadata.slotBindings.filter(
      (binding) => !refreshedSlotIds.has(binding.slotId),
    );
    slotBindings.push(...refreshedBindings);
    const merged: Record<string, AppElements[keyof AppElements]> = {
      ...currentElements,
      [APP_SLOT_BINDINGS_KEY]: normalizeAppElementsSlotBindings(slotBindings, {
        layoutIds: currentMetadata.layoutIds,
      }),
    };
    for (const binding of refreshedBindings) {
      merged[binding.slotId] = refreshedElements[binding.slotId];
    }
    copySlotIdentities(
      merged,
      currentElements,
      refreshedElements,
      refreshedBindings.map((binding) => binding.slotId),
    );
    // An intercepted payload's own entries stay its own: the source's render
    // fills only the ones it left out. So do the current route's: a render of
    // the same route at another URL, a retained slot's search, fills only the
    // slots kept from that URL, never the page the current URL rendered.
    copyRefreshedBranchElements(merged, refreshedElements, {
      overwrite:
        currentMetadata.retainedElementIds.length === 0 &&
        (currentMetadata.interception !== null ||
          refreshedMetadata.routeId !== currentMetadata.routeId),
    });
    return supplyRetainedElements(merged, refreshedElements);
  }

  const refreshedSlot = refreshedElements[interception.slotId];
  if (refreshedSlot === undefined) return currentElements;

  const currentMetadata = AppElementsWire.readMetadata(currentElements);
  const refreshedBinding = refreshedMetadata.slotBindings.find(
    (binding) => binding.slotId === interception.slotId,
  );
  const slotBindings: AppElementsSlotBinding[] = currentMetadata.slotBindings.filter(
    (binding) => binding.slotId !== interception.slotId,
  );
  if (refreshedBinding) slotBindings.push(refreshedBinding);

  const merged: Record<string, AppElements[keyof AppElements]> = {
    ...currentElements,
    [interception.slotId]: refreshedSlot,
    [APP_SLOT_BINDINGS_KEY]: normalizeAppElementsSlotBindings(slotBindings, {
      layoutIds: currentMetadata.layoutIds,
    }),
  };
  copySlotIdentities(merged, currentElements, refreshedElements, [interception.slotId]);
  copyRefreshedBranchElements(merged, refreshedElements);
  return merged;
}

// Whether `sourceElements` is the render, from its own URL, of the source page
// the server proved the intercepted payload `currentElements` for.
function isInterceptionSourceRender(
  currentElements: AppElements,
  sourceElements: AppElements,
): boolean {
  const interception = AppElementsWire.readMetadata(currentElements).interception;
  const sourceMetadata = AppElementsWire.readMetadata(sourceElements);
  // The source render names its matched URL in its own route id, which renders
  // without an interception context.
  const sourceRoute = AppElementsWire.parseElementKey(sourceMetadata.routeId);
  return (
    interception !== null &&
    sourceMetadata.interception === null &&
    sourceRoute?.kind === "route" &&
    sourceRoute.interceptionContext === null &&
    sourceMetadata.routeId === interception.sourceRouteId &&
    sourceRoute.path === interception.sourceMatchedUrl
  );
}

// A refresh, traversal or server-action re-render of an intercepted state
// renders its source page from that page's own URL. The render goes beneath the
// intercept the server proved for that source only: a payload the server
// rendered without one, or for another source, commits as it was rendered.
export function mergeInterceptionSourceRefresh(
  currentElements: AppElements,
  sourceElements: AppElements,
  keptSlots: ReadonlyMap<string, KeptSlot> | null = null,
): AppElements {
  if (rendersWholeInterceptingRoute(currentElements)) {
    return mergeLeftMountedSlots(currentElements, sourceElements, keptSlots);
  }
  // The source page goes beneath the intercept whole, but for the slots the
  // client kept from another URL.
  return isInterceptionSourceRender(currentElements, sourceElements)
    ? mergeRefreshedParallelSlot(
        currentElements,
        sourceElements,
        keptSlotsWithSourceTree(currentElements, sourceElements, keptSlots),
      )
    : currentElements;
}

// The slots an intercepted state kept, with the source tree its payload left
// for the client to keep without binding it, as kept from the source's URL.
// The source's render fills that tree, and is promoted into an unmatched
// children slot the state names no URL for, as before. A slot the state names
// as kept from another URL, or from an intercept, stays as the current payload
// shows it, as Next.js refreshes each reused segment from its own refresh URL.
// Ref: packages/next/src/client/components/render-tree.ts
// (accumulateRefreshUrl)
function keptSlotsWithSourceTree(
  currentElements: AppElements,
  sourceElements: AppElements,
  keptSlots: ReadonlyMap<string, KeptSlot> | null,
): ReadonlyMap<string, KeptSlot> | null {
  if (keptSlots === null) return null;
  const withSourceTree = new Map(keptSlots);
  let sourcePathAndSearch: string | undefined;
  for (const binding of AppElementsWire.readMetadata(sourceElements).slotBindings) {
    if (binding.state !== "active" || binding.refreshPathAndSearch === undefined) continue;
    sourcePathAndSearch ??= binding.refreshPathAndSearch;
    if (!withSourceTree.has(binding.slotId)) {
      withSourceTree.set(binding.slotId, {
        intercepted: false,
        pathAndSearch: binding.refreshPathAndSearch,
      });
    }
  }
  if (sourcePathAndSearch === undefined) return withSourceTree;
  for (const binding of AppElementsWire.readMetadata(currentElements).slotBindings) {
    if (
      binding.state === "unmatched" &&
      isChildrenSlotId(binding.slotId) &&
      !withSourceTree.has(binding.slotId)
    ) {
      withSourceTree.set(binding.slotId, {
        intercepted: false,
        pathAndSearch: sourcePathAndSearch,
      });
    }
  }
  return withSourceTree;
}

/**
 * The merge for a fan-out that renders the source page an intercepted state
 * names, its previousNextUrl, beside the other branches it keeps. That page's
 * render goes through mergeInterceptionSourceRefresh, every other branch
 * through mergeRefreshedParallelSlot. `track` marks a branch's render by the
 * path and search it was fetched from.
 */
export function createInterceptionSourceRefreshMerge(options: {
  basePath?: string;
  /**
   * The slots of the state the fan-out refreshes, each with the URL it was kept
   * from and whether it showed an intercept (see resolveKeptSlots and, for a
   * traversal, resolveHistoryKeptSlots), or null when the fan-out starts from
   * an entry whose history state names none.
   */
  keptSlots?: ReadonlyMap<string, KeptSlot> | null;
  previousNextUrl: string | null;
  refreshUrl: URL;
}): {
  merge: (current: AppElements, refreshed: AppElements) => AppElements;
  /**
   * Whether a payload takes the render fetched from this path. The source
   * page's goes beneath an intercept the server proved only, so a payload
   * without one, as a sibling intercept's, never waits for it. The whole
   * intercepting route takes only a render that can fill a slot it left.
   */
  takes: (pathAndSearch: string, primary: AppElements) => boolean;
  track: (pathAndSearch: string, elements: AppElements) => AppElements;
  /**
   * The fan-out's load of the branch fetched from this path, started beside
   * the payload. A payload that doesn't take it cancels that request and
   * merges nothing from it.
   */
  load: (
    pathAndSearch: string,
    primary: Promise<AppElements>,
    fetch: (signal: AbortSignal) => Promise<AppElements>,
  ) => (signal: AbortSignal) => Promise<AppElements>;
  /**
   * The load of a persisted intercept's render, fetched from the URL it was
   * intercepted at. The whole intercepting route takes it only when it left
   * the slot that shows that intercept, kept from that URL.
   */
  loadIntercepted: (
    interception: Pick<PersistedRefreshInterception, "slotId" | "targetPathname">,
    primary: Promise<AppElements>,
    fetch: (signal: AbortSignal) => Promise<AppElements>,
  ) => (signal: AbortSignal) => Promise<AppElements>;
  /**
   * The load of a page's render from a URL a persisted intercept is refreshed
   * from as well. Any other payload takes that intercept's render alone, so only
   * the whole intercepting route takes this one, for a slot it left that showed
   * a page from that URL, and it is fetched only once the payload asks for it.
   */
  loadLeftSlots: (
    pathAndSearch: string,
    primary: Promise<AppElements>,
    fetch: (signal: AbortSignal) => Promise<AppElements>,
  ) => (signal: AbortSignal) => Promise<AppElements>;
} {
  const sourceUrl =
    options.previousNextUrl === null ? null : new URL(options.previousNextUrl, options.refreshUrl);
  const sourcePathAndSearch =
    sourceUrl === null ? null : `${sourceUrl.pathname}${sourceUrl.search}`;
  const basePath = options.basePath ?? "";
  const keptSlots = options.keptSlots ?? null;
  const sourceRenders = new WeakSet<AppElements>();
  // A load the payload doesn't take resolves to the payload, which merges as
  // nothing.
  const untakenPayloads = new WeakSet<AppElements>();
  // Whether the render fetched from this path can fill a slot the whole
  // intercepting route left: the render of the URL the client kept the slot
  // from or, for a fan-out that starts from an entry that names no such URL,
  // the render of the source's.
  const fillsLeftSlot = (
    pathAndSearch: string,
    primary: AppElements,
    interceptedSlotId: string | null = null,
  ): boolean => {
    const leftSlotIds = leftMountedSlotIds(primary).filter(
      (slotId) => interceptedSlotId === null || slotId === interceptedSlotId,
    );
    if (leftSlotIds.length === 0) return false;
    if (keptSlots === null) {
      return interceptedSlotId === null && pathAndSearch === sourcePathAndSearch;
    }
    const url = new URL(pathAndSearch, options.refreshUrl);
    const keptPathAndSearch = `${stripBasePath(url.pathname, basePath)}${url.search}`;
    return leftSlotIds.some((slotId) =>
      keptFrom(keptSlots, slotId, keptPathAndSearch, interceptedSlotId !== null),
    );
  };
  const takes = (pathAndSearch: string, primary: AppElements): boolean =>
    rendersWholeInterceptingRoute(primary)
      ? fillsLeftSlot(pathAndSearch, primary)
      : pathAndSearch !== sourcePathAndSearch ||
        AppElementsWire.readMetadata(primary).interception !== null;
  const track = (pathAndSearch: string, elements: AppElements): AppElements => {
    if (pathAndSearch === sourcePathAndSearch) sourceRenders.add(elements);
    return elements;
  };
  const loadIf =
    (
      takesPayload: (payload: AppElements) => boolean,
      finish: (elements: AppElements) => AppElements,
      primary: Promise<AppElements>,
      fetch: (signal: AbortSignal) => Promise<AppElements>,
      startsBesidePayload = true,
    ) =>
    async (signal: AbortSignal): Promise<AppElements> => {
      const controller = new AbortController();
      const abort = () => controller.abort(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      const request = startsBesidePayload ? fetch(controller.signal) : null;
      void request?.catch(() => {});
      try {
        let payload: AppElements;
        try {
          payload = await primary;
        } catch (error) {
          controller.abort();
          throw error;
        }
        if (!takesPayload(payload)) {
          controller.abort();
          untakenPayloads.add(payload);
          return payload;
        }
        return finish(await (request ?? fetch(controller.signal)));
      } finally {
        signal.removeEventListener("abort", abort);
      }
    };
  return {
    load: (pathAndSearch, primary, fetch) =>
      loadIf(
        (payload) => takes(pathAndSearch, payload),
        (elements) => track(pathAndSearch, elements),
        primary,
        fetch,
      ),
    loadIntercepted: (interception, primary, fetch) =>
      loadIf(
        (payload) =>
          !rendersWholeInterceptingRoute(payload) ||
          fillsLeftSlot(interception.targetPathname, payload, interception.slotId),
        (elements) => elements,
        primary,
        fetch,
      ),
    loadLeftSlots: (pathAndSearch, primary, fetch) =>
      loadIf(
        (payload) =>
          rendersWholeInterceptingRoute(payload) && fillsLeftSlot(pathAndSearch, payload),
        (elements) => track(pathAndSearch, elements),
        primary,
        fetch,
        false,
      ),
    merge: (current, refreshed) =>
      untakenPayloads.has(refreshed)
        ? current
        : sourceRenders.has(refreshed)
          ? mergeInterceptionSourceRefresh(current, refreshed, keptSlots)
          : keptSlots === null && rendersWholeInterceptingRoute(current)
            ? current
            : mergeRefreshedParallelSlot(current, refreshed, keptSlots),
    takes,
    track,
  };
}

// A payload for an intercepted route can leave the source page beneath it for
// the client to keep. A render of that page from its own URL supplies them,
// and nothing else: the intercepted payload's own entries stay its own.
export function supplyRetainedElements(
  currentElements: AppElements,
  refreshedElements: AppElements,
): AppElements {
  const currentMetadata = AppElementsWire.readMetadata(currentElements);
  if (currentMetadata.retainedElementIds.length === 0) return currentElements;
  const refreshedMetadata = AppElementsWire.readMetadata(refreshedElements);
  if (refreshedMetadata.routeId !== currentMetadata.routeId) return currentElements;
  // A streamed metadata body belongs to the head its render placed it beside,
  // so a payload that carries its own head takes no other render's body.
  const carriesHead = Object.hasOwn(
    currentElements,
    APP_ROUTE_HEAD_ID_PREFIX + currentMetadata.routeId,
  );
  const metadataBodyId = APP_STREAMING_METADATA_BODY_ID_PREFIX + currentMetadata.routeId;
  const suppliedIds = currentMetadata.retainedElementIds.filter(
    (id) =>
      !Object.hasOwn(currentElements, id) &&
      Object.hasOwn(refreshedElements, id) &&
      (id !== metadataBodyId || !carriesHead),
  );
  if (suppliedIds.length === 0) return currentElements;

  const merged: Record<string, AppElements[keyof AppElements]> = { ...currentElements };
  for (const id of suppliedIds) merged[id] = refreshedElements[id];
  const suppliedSlotIds = new Set(suppliedIds.filter((id) => AppElementsWire.isSlotId(id)));
  if (suppliedSlotIds.size > 0) {
    const slotBindings = currentMetadata.slotBindings.filter(
      (binding) => !suppliedSlotIds.has(binding.slotId),
    );
    slotBindings.push(
      ...refreshedMetadata.slotBindings.filter((binding) => suppliedSlotIds.has(binding.slotId)),
    );
    merged[APP_SLOT_BINDINGS_KEY] = normalizeAppElementsSlotBindings(slotBindings, {
      layoutIds: currentMetadata.layoutIds,
    });
  }
  copySlotIdentities(merged, currentElements, refreshedElements, suppliedIds);
  return merged;
}

// A slot's content and its BFCache segment entries are one unit. Keeping the
// base payload's entries (a default slot's, say) beside the slot's content
// would re-mint its ids and remount the client state a refresh keeps. The
// listed slots take their entries from slotElements, every other segment keeps
// baseElements' entries.
function copySlotIdentities(
  target: Record<string, AppElements[keyof AppElements]>,
  baseElements: AppElements,
  slotElements: AppElements,
  slotIds: readonly string[],
): void {
  const isSlotSegment = (id: string) =>
    slotIds.some((slotId) => id === slotId || isNestedBfcacheSlotSegmentIdFor(id, slotId));
  const isNestedSegment = (id: string) => !slotIds.includes(id) && isSlotSegment(id);
  for (const id of Object.keys(baseElements)) {
    if (isNestedSegment(id)) delete target[id];
  }
  for (const [id, element] of Object.entries(slotElements)) {
    if (isNestedSegment(id)) target[id] = element;
  }
  const identities: Record<string, string> = {};
  for (const [id, identity] of Object.entries(
    AppElementsWire.readMetadata(baseElements).bfcacheSegmentIdentities,
  )) {
    if (!isSlotSegment(id)) identities[id] = identity;
  }
  for (const [id, identity] of Object.entries(
    AppElementsWire.readMetadata(slotElements).bfcacheSegmentIdentities,
  )) {
    if (isSlotSegment(id)) identities[id] = identity;
  }
  if (Object.keys(identities).length > 0) target[APP_BFCACHE_SEGMENT_IDENTITIES_KEY] = identities;
  else delete target[APP_BFCACHE_SEGMENT_IDENTITIES_KEY];
}

// A layout or template and its BFCache segment entry are one unit, so the
// rendered payload's identity travels with its element.
function keepRenderedLayoutElements(
  target: Record<string, AppElements[keyof AppElements]>,
  renderedElements: AppElements,
): void {
  const renderedIdentities =
    AppElementsWire.readMetadata(renderedElements).bfcacheSegmentIdentities;
  const identities: Record<string, string> = {
    ...AppElementsWire.readMetadata(target).bfcacheSegmentIdentities,
  };
  for (const [elementId, element] of Object.entries(renderedElements)) {
    const kind = AppElementsWire.parseElementKey(elementId)?.kind;
    if (kind !== "layout" && kind !== "template") continue;
    target[elementId] = element;
    if (Object.hasOwn(renderedIdentities, elementId)) {
      identities[elementId] = renderedIdentities[elementId];
    } else {
      delete identities[elementId];
    }
  }
  if (Object.keys(identities).length > 0) target[APP_BFCACHE_SEGMENT_IDENTITIES_KEY] = identities;
  else delete target[APP_BFCACHE_SEGMENT_IDENTITIES_KEY];
}

function copyRefreshedBranchElements(
  target: Record<string, AppElements[keyof AppElements]>,
  refreshedElements: AppElements,
  options: { overwrite?: boolean } = {},
): void {
  for (const [elementId, element] of Object.entries(refreshedElements)) {
    const parsed = AppElementsWire.parseElementKey(elementId);
    // A route's head and its boundary fallbacks are their own entries, so
    // they travel with the route.
    const isHead = elementId.startsWith(APP_ROUTE_HEAD_ID_PREFIX);
    if (
      (parsed?.kind === "page" ||
        parsed?.kind === "route" ||
        isHead ||
        elementId.startsWith(APP_ROUTE_FALLBACK_ID_PREFIX)) &&
      (options.overwrite !== false || !Object.hasOwn(target, elementId))
    ) {
      target[elementId] = element;
      // The head's streamed body goes with it, or none when its render
      // placed none.
      if (isHead) {
        const bodyId =
          APP_STREAMING_METADATA_BODY_ID_PREFIX + elementId.slice(APP_ROUTE_HEAD_ID_PREFIX.length);
        if (Object.hasOwn(refreshedElements, bodyId)) target[bodyId] = refreshedElements[bodyId];
        else delete target[bodyId];
      }
    }
  }
}

export function resolvePersistedSourcePageRefreshes(options: {
  activeSlotPaths?: readonly Pick<ActiveSlotPath, "pathAndSearch">[];
  basePath: string;
  refreshUrl: URL;
  state: Pick<AppRouterState, "previousNextUrl" | "slotBindings"> &
    Partial<Pick<AppRouterState, "elements">>;
}): string[] {
  // Each unique URL is refetched once, as Next.js accumulates a set of the
  // canonical URLs it refetches reused segments from.
  const sourceUrls = new Set<string>();
  const refreshRoutePathname = removeTrailingSlash(
    normalizePath(
      normalizePathnameForRouteMatch(stripBasePath(options.refreshUrl.pathname, options.basePath)),
    ),
  );
  // A state showing the whole intercepting route holds nothing of its source,
  // nor does one opened from an unmatched URL's not-found page, which renders
  // that route whole, nor a sibling intercept's, the intercepting route's own
  // page.
  if (
    options.state.previousNextUrl !== null &&
    !isRouteMissInterceptionSource(options.state.previousNextUrl, options.basePath) &&
    (options.state.elements === undefined ||
      (!rendersWholeInterceptingRoute(options.state.elements) &&
        !rendersSiblingIntercept(AppElementsWire.readMetadata(options.state.elements))))
  ) {
    const sourceUrl = new URL(options.state.previousNextUrl, options.refreshUrl);
    sourceUrls.add(`${sourceUrl.pathname}${sourceUrl.search}`);
  }

  // The browser pathname of the refresh, compared as it is with the refresh
  // pathnames bindings record, which are browser pathnames too.
  const refreshRequestPathname = removeTrailingSlash(
    stripBasePath(options.refreshUrl.pathname, options.basePath),
  );

  // Each path is a binding's refresh path and search, the URL of the
  // navigation that rendered the slot, or its route path when it has none.
  // A retained slot is refetched with the search it was rendered with, never
  // the current URL's, as Next.js refetches a reused segment at the canonical
  // URL of the route it came from. The slots the current page rendered carry
  // the refresh URL itself, so the last filter below leaves them to the
  // refresh request, as Next.js refetches only a reused segment's URL that
  // differs from the current one.
  const activeSlotPaths =
    options.activeSlotPaths ?? resolveActiveSlotPaths(options.state.slotBindings);
  const activeRoutePaths = new Set(activeSlotPaths.map((slotPath) => slotPath.pathAndSearch));
  for (const activeRoutePathAndSearch of activeRoutePaths) {
    const searchIndex = activeRoutePathAndSearch.indexOf("?");
    const activeRoutePath =
      searchIndex === -1
        ? activeRoutePathAndSearch
        : activeRoutePathAndSearch.slice(0, searchIndex);
    // A deeper children route can remain in the merged client tree after the
    // user navigates back to its ancestor for cache reuse. It is not a visible
    // parallel branch of that ancestor, so refreshing it would hold the real
    // refresh open and repeatedly replace the ancestor DOM. Persisted visible
    // branches are ancestors or siblings of the current route instead.
    if (
      isDescendantPathname(activeRoutePath, refreshRequestPathname) ||
      isDescendantPathname(activeRoutePath, refreshRoutePathname)
    ) {
      continue;
    }
    const sourceUrl = new URL(
      restoreBasePath(activeRoutePath, options.basePath),
      options.refreshUrl,
    );
    // History state is page-writable: never refetch another origin.
    if (sourceUrl.origin !== options.refreshUrl.origin) continue;
    sourceUrl.search = searchIndex === -1 ? "" : activeRoutePathAndSearch.slice(searchIndex);
    sourceUrls.add(`${sourceUrl.pathname}${sourceUrl.search}`);
  }

  const refreshPathAndSearch = `${options.refreshUrl.pathname}${options.refreshUrl.search}`;
  return [...sourceUrls].filter((pathAndSearch) => pathAndSearch !== refreshPathAndSearch);
}

function isDescendantPathname(pathname: string, ancestor: string): boolean {
  return pathname !== ancestor && (ancestor === "/" || pathname.startsWith(ancestor + "/"));
}

export type PersistedRefreshInterception = {
  interception: BrowserRouteManifestInterception;
  interceptionContext: string;
  /** The slot of the state that shows the intercept. */
  slotId: string;
  targetPathname: string;
};

function getMatchedUrlPathname(matchedUrl: string): string {
  return new URL(matchedUrl, "https://vinext.local").pathname;
}

export function resolvePersistedRefreshInterceptions(options: {
  basePath: string;
  refreshUrl: URL;
  requestInterceptionContext: string | null;
  routeManifest: BrowserRouteManifest | null;
  state: Pick<AppRouterState, "interception" | "slotBindings">;
}): PersistedRefreshInterception[] {
  const { basePath, refreshUrl, requestInterceptionContext, routeManifest, state } = options;
  if (routeManifest === null) return [];

  const refreshPathname = stripBasePath(refreshUrl.pathname, basePath);
  const refreshPathParts = splitPathnameForRouteMatch(refreshPathname);
  const resolved: PersistedRefreshInterception[] = [];

  for (const binding of state.slotBindings) {
    if (binding.state !== "active" || !binding.activeRouteId) continue;
    if (!binding.interceptionId || !binding.interceptionSourceMatchedUrl) continue;
    const activeRoute = AppElementsWire.parseElementKey(binding.activeRouteId);
    if (activeRoute?.kind !== "route") continue;
    const match = routeManifest.segmentGraph.interceptions.get(binding.interceptionId);
    if (!match) continue;

    const retainedInterception =
      state.interception?.slotId === binding.slotId &&
      matchRoutePattern(
        splitPathnameForRouteMatch(getMatchedUrlPathname(state.interception.targetMatchedUrl)),
        match.targetPatternParts,
      ) !== null
        ? state.interception
        : null;
    // The URL the slot was intercepted at, search included, which the refresh
    // asks for again with the same interception context, as
    // resolvePersistedSourcePageRefreshes names the same slot. A matched or
    // route path would be rewritten again, or decoded once more.
    const targetPathAndSearch =
      binding.refreshPathAndSearch ?? retainedInterception?.targetMatchedUrl ?? activeRoute.path;
    const targetParts = splitPathnameForRouteMatch(getMatchedUrlPathname(targetPathAndSearch));
    const isPrimaryRefreshInterception =
      requestInterceptionContext !== null &&
      state.interception?.slotId === binding.slotId &&
      matchRoutePattern(refreshPathParts, match.targetPatternParts) !== null &&
      matchRoutePattern(targetParts, match.targetPatternParts) !== null;
    if (isPrimaryRefreshInterception) continue;

    const targetUrl = new URL(targetPathAndSearch, refreshUrl);
    targetUrl.pathname = restoreBasePath(targetUrl.pathname, basePath);
    resolved.push({
      interception: match,
      interceptionContext:
        retainedInterception?.sourceMatchedUrl ?? binding.interceptionSourceMatchedUrl,
      slotId: binding.slotId,
      targetPathname: `${targetUrl.pathname}${targetUrl.search}`,
    });
  }

  return resolved;
}

export function createSupplementalRefreshCoordinator(): {
  abortAll(): void;
  begin(options: {
    activeNavigationId: number;
    startedNavigationId: number;
  }): SupplementalRefreshHandle;
} {
  const controllers = new Set<AbortController>();
  return {
    abortAll() {
      for (const controller of controllers) controller.abort();
    },
    begin(options) {
      const controller = new AbortController();
      controllers.add(controller);
      if (options.activeNavigationId !== options.startedNavigationId) controller.abort();
      return {
        finish() {
          controllers.delete(controller);
        },
        signal: controller.signal,
      };
    },
  };
}

export async function resolveSupplementalRefreshes<T>(options: {
  merge: (current: Awaited<T>, supplemental: Awaited<T>) => Awaited<T>;
  /** Whether the primary takes the supplemental renders at all. */
  mergesInto?: (primary: Awaited<T>) => boolean;
  primary: Promise<T>;
  signal: AbortSignal;
  supplemental: ReadonlyArray<(signal: AbortSignal) => Promise<T>>;
  timeoutMs?: number;
}): Promise<SupplementalRefreshResult<T>> {
  if (options.supplemental.length === 0) {
    return { degraded: false, value: await options.primary };
  }

  const controller = new AbortController();
  const abort = () => controller.abort(options.signal.reason);
  if (options.signal.aborted) {
    abort();
  } else {
    options.signal.addEventListener("abort", abort, { once: true });
  }
  const timeout = setTimeout(
    () => controller.abort(new DOMException("Supplemental refresh timed out", "TimeoutError")),
    options.timeoutMs ?? SUPPLEMENTAL_REFRESH_TIMEOUT_MS,
  );

  try {
    if (controller.signal.aborted) {
      return { degraded: true, reason: "aborted", value: await options.primary };
    }
    const supplemental = Promise.all(options.supplemental.map((load) => load(controller.signal)));
    if (options.mergesInto) {
      // The primary decides first, so a supplemental render it doesn't take
      // can neither fail nor delay it.
      void supplemental.catch(() => {});
      const primary = await options.primary;
      if (!options.mergesInto(primary)) {
        controller.abort();
        return { degraded: false, value: primary };
      }
    }
    const [primary, supplementalValues] = await Promise.all([options.primary, supplemental]);
    let value = primary;
    for (const supplementalValue of supplementalValues) {
      value = options.merge(value, supplementalValue);
    }
    return { degraded: false, value };
  } catch {
    const reason: SupplementalRefreshDegradedReason = options.signal.aborted
      ? "aborted"
      : controller.signal.reason instanceof DOMException &&
          controller.signal.reason.name === "TimeoutError"
        ? "timeout"
        : "failed";
    controller.abort();
    return { degraded: true, reason, value: await options.primary };
  } finally {
    clearTimeout(timeout);
    options.signal.removeEventListener("abort", abort);
  }
}

import { AppElementsWire, isSameOriginRefreshPathAndSearch } from "./app-elements.js";
import type { TraverseDirection } from "./navigation-planner.js";
import { isNonNegativeSafeInteger } from "../utils/number.js";
import { isBfcacheSegmentId } from "./app-bfcache-identity.js";

const VINEXT_PREVIOUS_NEXT_URL_HISTORY_STATE_KEY = "__vinext_previousNextUrl";
const VINEXT_HISTORY_INDEX_HISTORY_STATE_KEY = "__vinext_historyIndex";
const VINEXT_BFCACHE_IDS_HISTORY_STATE_KEY = "__vinext_bfcacheIds";
const VINEXT_BFCACHE_VERSION_HISTORY_STATE_KEY = "__vinext_bfcacheVersion";
const VINEXT_EXTERNAL_HISTORY_STATE_KEY = "__vinext_externalHistoryState";
const VINEXT_TREE_SNAPSHOT_ID_HISTORY_STATE_KEY = "__vinext_treeSnapshotId";
const VINEXT_TREE_SNAPSHOT_CLAIMED_HISTORY_STATE_KEY = "__vinext_treeSnapshotClaimed";
const VINEXT_ACTIVE_SLOT_PATHS_HISTORY_STATE_KEY = "__vinext_activeSlotPaths";
const VINEXT_COPIED_TREE_URL_HISTORY_STATE_KEY = "__vinext_copiedTreeUrl";

type HistoryStateRecord = {
  [key: string]: unknown;
};

export type BfcacheIdMap = Readonly<Record<string, string>>;

/**
 * An active slot of a committed state with the URL a refresh or traversal
 * refetches it from: the path and search, without basePath, of the navigation
 * that rendered it, and whether it showed an intercept. History keeps each slot
 * with its URL, as Next.js keeps a reused segment's refresh URL in the router
 * tree it stores on the history entry, so a traversal fills each slot only from
 * the render of the URL it was kept from.
 * Ref: packages/next/src/client/components/render-tree.ts
 * (reuseActiveSegmentInDefaultSlot)
 */
export type ActiveSlotPath = Readonly<{
  intercepted: boolean;
  pathAndSearch: string;
  slotId: string;
}>;

export type HistoryTraversalIntent = {
  direction: TraverseDirection;
  historyState: unknown;
  targetHistoryIndex: number | null;
};

type HistoryStateSnapshot<TState> = {
  bfcacheVersion: number;
  state: TState;
};

type HistoryStateSnapshotRestoreDecision<TState> =
  | {
      kind: "restore";
      state: TState;
      targetHistoryIndex: number;
    }
  | {
      kind: "skip";
      reason: "guarded" | "missing-history-index" | "missing-snapshot" | "stale-bfcache-version";
      targetHistoryIndex: number | null;
    };

export class HistoryStateSnapshotCache<TState> {
  readonly #maxEntries: number;
  readonly #snapshots = new Map<number, HistoryStateSnapshot<TState>>();

  constructor(options: { maxEntries: number }) {
    this.#maxEntries = options.maxEntries;
  }

  clear(): void {
    this.#snapshots.clear();
  }

  remember(options: { bfcacheVersion: number; historyIndex: number | null; state: TState }): void {
    if (options.historyIndex === null) return;

    this.#snapshots.delete(options.historyIndex);
    this.#snapshots.set(options.historyIndex, {
      bfcacheVersion: options.bfcacheVersion,
      state: options.state,
    });

    if (this.#snapshots.size <= this.#maxEntries) return;

    const oldestIndex = this.#snapshots.keys().next().value;
    if (typeof oldestIndex === "number") {
      this.#snapshots.delete(oldestIndex);
    }
  }

  /** Point every entry that remembered `previous` at `next` instead. */
  replaceState(previous: TState, next: TState): void {
    for (const snapshot of this.#snapshots.values()) {
      if (snapshot.state === previous) snapshot.state = next;
    }
  }

  resolveRestore(options: {
    currentBfcacheVersion: number;
    guarded: boolean;
    historyState: unknown;
  }): HistoryStateSnapshotRestoreDecision<TState> {
    const targetHistoryIndex = readHistoryStateTraversalIndex(options.historyState);
    if (targetHistoryIndex === null) {
      return { kind: "skip", reason: "missing-history-index", targetHistoryIndex };
    }

    const snapshot = this.#snapshots.get(targetHistoryIndex);
    if (!snapshot) {
      return { kind: "skip", reason: "missing-snapshot", targetHistoryIndex };
    }
    if (options.guarded) {
      return { kind: "skip", reason: "guarded", targetHistoryIndex };
    }
    if (snapshot.bfcacheVersion !== options.currentBfcacheVersion) {
      this.#snapshots.delete(targetHistoryIndex);
      return { kind: "skip", reason: "stale-bfcache-version", targetHistoryIndex };
    }

    return { kind: "restore", state: snapshot.state, targetHistoryIndex };
  }
}

export class RestorableClientStateController<TState> {
  #currentBfcacheVersion: number;
  #pendingCacheInvalidationGuards = 0;
  readonly #snapshots: HistoryStateSnapshotCache<TState>;

  constructor(options: { initialHistoryState: unknown; maxHistoryStateSnapshots: number }) {
    const initialHistoryBfcacheVersion = readHistoryStateBfcacheVersion(
      options.initialHistoryState,
    );
    // A new browser document does not retain Next's in-memory BFCache entries.
    // Treat bfcache ids persisted by an older document as stale so a hard
    // reload cannot restore/collide with pre-reload route identities.
    this.#currentBfcacheVersion =
      initialHistoryBfcacheVersion === null ? 0 : initialHistoryBfcacheVersion + 1;
    this.#snapshots = new HistoryStateSnapshotCache<TState>({
      maxEntries: options.maxHistoryStateSnapshots,
    });
  }

  get currentBfcacheVersion(): number {
    return this.#currentBfcacheVersion;
  }

  beginCacheInvalidationGuard(): () => void {
    this.#pendingCacheInvalidationGuards += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#pendingCacheInvalidationGuards = Math.max(0, this.#pendingCacheInvalidationGuards - 1);
    };
  }

  isCacheInvalidationGuarded(): boolean {
    return this.#pendingCacheInvalidationGuards > 0;
  }

  isCurrentBfcacheVersion(historyState: unknown): boolean {
    return isHistoryStateBfcacheVersionCurrent(historyState, this.#currentBfcacheVersion);
  }

  readCurrentBfcacheVersionHistoryIds(historyState: unknown): BfcacheIdMap | null {
    if (this.isCacheInvalidationGuarded()) return null;
    const ids = readHistoryStateBfcacheIds(historyState);
    if (ids === null) return null;
    return this.isCurrentBfcacheVersion(historyState) ? ids : null;
  }

  #invalidateBfcacheIds(): void {
    this.#currentBfcacheVersion += 1;
  }

  invalidateClientState(): void {
    this.#snapshots.clear();
    this.#invalidateBfcacheIds();
  }

  rememberHistoryStateSnapshot(options: { historyIndex: number | null; state: TState }): void {
    this.#snapshots.remember({
      bfcacheVersion: this.#currentBfcacheVersion,
      historyIndex: options.historyIndex,
      state: options.state,
    });
  }

  replaceHistoryStateSnapshots(previous: TState, next: TState): void {
    this.#snapshots.replaceState(previous, next);
  }

  resolveHistoryStateSnapshotRestore(
    historyState: unknown,
  ): HistoryStateSnapshotRestoreDecision<TState> {
    return this.#snapshots.resolveRestore({
      currentBfcacheVersion: this.#currentBfcacheVersion,
      guarded: this.isCacheInvalidationGuarded(),
      historyState,
    });
  }
}

function cloneHistoryState(state: unknown): HistoryStateRecord {
  if (!state || typeof state !== "object") {
    return {};
  }

  const nextState: HistoryStateRecord = {};
  for (const [key, value] of Object.entries(state)) {
    nextState[key] = value;
  }
  return nextState;
}

function readHistoryStateRecord(state: unknown): Record<string, unknown> | null {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    return null;
  }
  return state as Record<string, unknown>;
}

export function createHistoryStateWithPreviousNextUrl(
  state: unknown,
  previousNextUrl: string | null,
): HistoryStateRecord | null {
  return createHistoryStateWithNavigationMetadata(state, { previousNextUrl });
}

export function createHistoryStateWithNavigationMetadata(
  state: unknown,
  metadata: {
    activeSlotPaths?: readonly ActiveSlotPath[] | null;
    bfcacheIds?: BfcacheIdMap | null;
    bfcacheVersion?: number | null;
    previousNextUrl: string | null;
    traversalIndex?: number | null;
  },
): HistoryStateRecord | null {
  const nextState = cloneHistoryState(state);
  const bfcacheIdsWereCleared =
    metadata.bfcacheIds !== undefined &&
    (metadata.bfcacheIds === null || Object.keys(metadata.bfcacheIds).length === 0);

  if (metadata.activeSlotPaths !== undefined) {
    if (metadata.activeSlotPaths === null || metadata.activeSlotPaths.length === 0) {
      delete nextState[VINEXT_ACTIVE_SLOT_PATHS_HISTORY_STATE_KEY];
    } else {
      nextState[VINEXT_ACTIVE_SLOT_PATHS_HISTORY_STATE_KEY] = metadata.activeSlotPaths.map(
        (slotPath) => ({ ...slotPath }),
      );
    }
  }

  if (metadata.previousNextUrl === null) {
    delete nextState[VINEXT_PREVIOUS_NEXT_URL_HISTORY_STATE_KEY];
  } else {
    nextState[VINEXT_PREVIOUS_NEXT_URL_HISTORY_STATE_KEY] = metadata.previousNextUrl;
  }

  if (metadata.traversalIndex !== undefined) {
    if (isNonNegativeSafeInteger(metadata.traversalIndex)) {
      nextState[VINEXT_HISTORY_INDEX_HISTORY_STATE_KEY] = metadata.traversalIndex;
    } else {
      delete nextState[VINEXT_HISTORY_INDEX_HISTORY_STATE_KEY];
    }
  }

  if (metadata.bfcacheIds !== undefined) {
    if (bfcacheIdsWereCleared) {
      delete nextState[VINEXT_BFCACHE_IDS_HISTORY_STATE_KEY];
      delete nextState[VINEXT_BFCACHE_VERSION_HISTORY_STATE_KEY];
    } else {
      nextState[VINEXT_BFCACHE_IDS_HISTORY_STATE_KEY] = { ...metadata.bfcacheIds };
    }
  }

  if (metadata.bfcacheVersion !== undefined) {
    if (bfcacheIdsWereCleared) {
      delete nextState[VINEXT_BFCACHE_VERSION_HISTORY_STATE_KEY];
    } else if (isNonNegativeSafeInteger(metadata.bfcacheVersion)) {
      nextState[VINEXT_BFCACHE_VERSION_HISTORY_STATE_KEY] = metadata.bfcacheVersion;
    } else {
      delete nextState[VINEXT_BFCACHE_VERSION_HISTORY_STATE_KEY];
    }
  }

  return Object.keys(nextState).length > 0 ? nextState : null;
}

/**
 * The history state of an entry a raw `pushState`/`replaceState` writes: the
 * caller's state with the current entry's router metadata copied onto it, as
 * Next.js copies its router tree, refresh URLs included, onto such an entry.
 * `currentHref` is the URL the current entry shows. The copied slot paths keep
 * the URL each slot was rendered at; the entry also records the URL the copied
 * tree's page was rendered at, so a traversal back to it can tell the slots
 * that page rendered (which Next.js leaves without a refresh URL of their own
 * and fills from the request for the entry's URL) from slots kept from an
 * earlier page. An entry copied from another raw-write entry keeps the URL
 * that entry recorded.
 * Ref: packages/next/src/client/components/app-router.tsx
 * (copyNextJsInternalHistoryState)
 */
export function createExternalHistoryStatePreservingMetadata(
  callerState: unknown,
  currentHistoryState: unknown,
  currentHref?: string,
): unknown {
  const previousNextUrl = readHistoryStatePreviousNextUrl(currentHistoryState);
  const traversalIndex = readHistoryStateTraversalIndex(currentHistoryState);
  const bfcacheIds = readHistoryStateBfcacheIds(currentHistoryState);
  const bfcacheVersion = readHistoryStateBfcacheVersion(currentHistoryState);
  const treeSnapshotId = readHistoryStateTreeSnapshotId(currentHistoryState);
  const activeSlotPaths = readHistoryStateActiveSlotPaths(currentHistoryState);
  const copiedTreeUrl = isExternalHistoryState(currentHistoryState)
    ? readHistoryStateCopiedTreeUrl(currentHistoryState)
    : currentHref === undefined
      ? null
      : toHistoryPathAndSearch(currentHref);

  const state = createHistoryStateWithNavigationMetadata(callerState, {
    activeSlotPaths,
    bfcacheIds,
    bfcacheVersion: bfcacheIds === null ? undefined : bfcacheVersion,
    previousNextUrl,
    traversalIndex,
  });
  // Like Next.js' copied router tree, this identifies an entry whose browser
  // URL may differ while its rendered App Router tree remains the copied one.
  if (state !== null) delete state[VINEXT_COPIED_TREE_URL_HISTORY_STATE_KEY];
  return {
    ...state,
    ...createExternalHistoryStateMarker(),
    ...(copiedTreeUrl === null
      ? {}
      : { [VINEXT_COPIED_TREE_URL_HISTORY_STATE_KEY]: copiedTreeUrl }),
    ...(treeSnapshotId === null
      ? {}
      : {
          [VINEXT_TREE_SNAPSHOT_CLAIMED_HISTORY_STATE_KEY]: true,
          [VINEXT_TREE_SNAPSHOT_ID_HISTORY_STATE_KEY]: treeSnapshotId,
        }),
  };
}

function createExternalHistoryStateMarker(): Record<string, true> {
  return { [VINEXT_EXTERNAL_HISTORY_STATE_KEY]: true };
}

export function isExternalHistoryState(state: unknown): boolean {
  return readHistoryStateRecord(state)?.[VINEXT_EXTERNAL_HISTORY_STATE_KEY] === true;
}

/**
 * Mirrors Next.js' `data?.__NA` guard in its patched History API. Passing a
 * previously captured App Router history entry back to pushState/replaceState
 * is an internal traversal write, not a new shallow-routing entry. App-owned
 * entries always carry a traversal index after bootstrap; externally patched
 * entries are distinguished by their explicit external marker.
 */
export function isAppOwnedHistoryState(state: unknown): boolean {
  return !isExternalHistoryState(state) && readHistoryStateTraversalIndex(state) !== null;
}

export function createAppOwnedHistoryState(state: unknown): unknown {
  const nextState = cloneHistoryState(state);
  delete nextState[VINEXT_EXTERNAL_HISTORY_STATE_KEY];
  // An app-owned entry's tree is rendered at the entry's own URL.
  delete nextState[VINEXT_COPIED_TREE_URL_HISTORY_STATE_KEY];
  return Object.keys(nextState).length > 0 ? nextState : null;
}

export function createHistoryStateWithTreeSnapshotId(
  state: unknown,
  treeSnapshotId: string | null,
): unknown {
  const nextState = cloneHistoryState(state);
  const previousTreeSnapshotId = readHistoryStateTreeSnapshotId(nextState);
  if (isTreeSnapshotId(treeSnapshotId)) {
    nextState[VINEXT_TREE_SNAPSHOT_ID_HISTORY_STATE_KEY] = treeSnapshotId;
    if (previousTreeSnapshotId !== treeSnapshotId) {
      delete nextState[VINEXT_TREE_SNAPSHOT_CLAIMED_HISTORY_STATE_KEY];
    }
  } else {
    delete nextState[VINEXT_TREE_SNAPSHOT_ID_HISTORY_STATE_KEY];
    delete nextState[VINEXT_TREE_SNAPSHOT_CLAIMED_HISTORY_STATE_KEY];
  }
  return Object.keys(nextState).length > 0 ? nextState : null;
}

export function createHistoryStateWithTreeSnapshotClaim(state: unknown, claimed: boolean): unknown {
  const nextState = cloneHistoryState(state);
  if (claimed && readHistoryStateTreeSnapshotId(nextState) !== null) {
    nextState[VINEXT_TREE_SNAPSHOT_CLAIMED_HISTORY_STATE_KEY] = true;
  } else {
    delete nextState[VINEXT_TREE_SNAPSHOT_CLAIMED_HISTORY_STATE_KEY];
  }
  return Object.keys(nextState).length > 0 ? nextState : null;
}

export function isHistoryStateTreeSnapshotClaimed(state: unknown): boolean {
  return readHistoryStateRecord(state)?.[VINEXT_TREE_SNAPSHOT_CLAIMED_HISTORY_STATE_KEY] === true;
}

export function clearHistoryStateTreeSnapshotId(state: unknown): unknown {
  return createHistoryStateWithTreeSnapshotId(state, null);
}

export function readHistoryStateTreeSnapshotId(state: unknown): string | null {
  const value = readHistoryStateRecord(state)?.[VINEXT_TREE_SNAPSHOT_ID_HISTORY_STATE_KEY];
  return isTreeSnapshotId(value) ? value : null;
}

function isTreeSnapshotId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function toHistoryPathAndSearch(href: string): string | null {
  try {
    const url = new URL(href, "http://n");
    const pathAndSearch = `${url.pathname}${url.search}`;
    return isSameOriginRefreshPathAndSearch(pathAndSearch) ? pathAndSearch : null;
  } catch {
    return null;
  }
}

/**
 * A render that commits on a raw-write entry without making it app-owned (a
 * refresh, a traversal or a same-URL server action, which keep the entry's
 * URL) replaces the tree the write copied: the entry now shows the render's
 * tree, whose page rendered its own slots at `renderedHref`. Next.js likewise
 * writes the committed tree onto the current entry. Other entries are
 * returned unchanged.
 * Ref: packages/next/src/client/components/app-router.tsx (HistoryUpdater)
 */
export function createHistoryStateWithRenderedTreeUrl(
  state: unknown,
  renderedHref: string,
): unknown {
  if (!isExternalHistoryState(state)) return state;
  const renderedTreeUrl = toHistoryPathAndSearch(renderedHref);
  const nextState = cloneHistoryState(state);
  if (renderedTreeUrl === null) {
    delete nextState[VINEXT_COPIED_TREE_URL_HISTORY_STATE_KEY];
  } else {
    nextState[VINEXT_COPIED_TREE_URL_HISTORY_STATE_KEY] = renderedTreeUrl;
  }
  return nextState;
}

export function isHistoryStateRenderedTreeUrlInSync(state: unknown, renderedHref: string): boolean {
  return (
    !isExternalHistoryState(state) ||
    readHistoryStateCopiedTreeUrl(state) === toHistoryPathAndSearch(renderedHref)
  );
}

function readHistoryStateCopiedTreeUrl(state: unknown): string | null {
  const value = readHistoryStateRecord(state)?.[VINEXT_COPIED_TREE_URL_HISTORY_STATE_KEY];
  // History state is page-writable: it must be a path and search on the
  // current origin.
  return isSameOriginRefreshPathAndSearch(value) ? value : null;
}

/**
 * The slots a traversal to an entry keeps, each with the URL it was rendered
 * at, and the URL, as the browser showed it (path and search, basePath
 * included), at which the entry's page rendered its own slots: null for an
 * entry the router wrote, whose page rendered them at the entry's own URL. An
 * entry a raw history write created shows the tree it copied, whose page was
 * rendered at the URL the write recorded; its own slots are refetched at the
 * entry's URL, as Next.js fills the segments with no refresh URL of their own
 * from its request for the restored URL, and the others at the URL they were
 * kept from. Null when the entry names no slots, or is a raw-write entry that
 * doesn't name the URL its tree was rendered at.
 * Ref: packages/next/src/client/components/router-reducer/reducers/restore-reducer.ts,
 * packages/next/src/client/components/render-tree.ts (createRouterStateForSegment)
 */
export function readHistoryStateTraversalSlotPaths(state: unknown): {
  renderedAt: string | null;
  slotPaths: readonly ActiveSlotPath[];
} | null {
  const slotPaths = readHistoryStateActiveSlotPaths(state);
  if (slotPaths === null) return null;
  if (!isExternalHistoryState(state)) return { renderedAt: null, slotPaths };
  const renderedAt = readHistoryStateCopiedTreeUrl(state);
  return renderedAt === null ? null : { renderedAt, slotPaths };
}

export function readHistoryStateActiveSlotPaths(state: unknown): readonly ActiveSlotPath[] | null {
  const value = readHistoryStateRecord(state)?.[VINEXT_ACTIVE_SLOT_PATHS_HISTORY_STATE_KEY];
  if (!Array.isArray(value)) return null;
  const slotPaths: ActiveSlotPath[] = [];
  const slotIds = new Set<string>();
  // History state is page-writable: every entry must name a slot once and a
  // URL on the current origin.
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const { intercepted, pathAndSearch, slotId } = entry as Record<string, unknown>;
    if (
      typeof intercepted !== "boolean" ||
      !isSameOriginRefreshPathAndSearch(pathAndSearch) ||
      typeof slotId !== "string" ||
      !AppElementsWire.isSlotId(slotId) ||
      slotIds.has(slotId)
    ) {
      return null;
    }
    slotIds.add(slotId);
    slotPaths.push({ intercepted, pathAndSearch, slotId });
  }
  return slotPaths.length > 0 ? slotPaths : null;
}

export function areActiveSlotPathsEqual(
  a: readonly ActiveSlotPath[] | null,
  b: readonly ActiveSlotPath[] | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.length !== b.length) return false;
  return a.every(
    (slotPath, index) =>
      slotPath.slotId === b[index].slotId &&
      slotPath.pathAndSearch === b[index].pathAndSearch &&
      slotPath.intercepted === b[index].intercepted,
  );
}

/**
 * The active slots a refresh or traversal refetches, each with the path and
 * search, without basePath, it is refetched at: the URL of the navigation that
 * rendered the slot, which the client records on its binding. The slots the
 * current page rendered carry its own URL, which the refresh request already
 * covers. A binding without one falls back to its route path.
 */
export function resolveActiveSlotPaths(
  slotBindings: readonly {
    activeRouteId?: string | null;
    interceptionId?: string | null;
    refreshPathAndSearch?: string;
    slotId: string;
    state: string;
  }[],
): ActiveSlotPath[] {
  const slotPaths: ActiveSlotPath[] = [];
  for (const binding of slotBindings) {
    if (binding.state !== "active" || binding.activeRouteId == null) continue;
    const route = AppElementsWire.parseElementKey(binding.activeRouteId);
    if (route?.kind === "route" && route.interceptionContext === null) {
      slotPaths.push({
        intercepted: binding.interceptionId != null,
        pathAndSearch: binding.refreshPathAndSearch ?? route.path,
        slotId: binding.slotId,
      });
    }
  }
  return slotPaths;
}

export function readHistoryStatePreviousNextUrl(state: unknown): string | null {
  const value = readHistoryStateRecord(state)?.[VINEXT_PREVIOUS_NEXT_URL_HISTORY_STATE_KEY];
  return typeof value === "string" ? value : null;
}

export function readHistoryStateBfcacheIds(state: unknown): BfcacheIdMap | null {
  const value = readHistoryStateRecord(state)?.[VINEXT_BFCACHE_IDS_HISTORY_STATE_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const ids: Record<string, string> = {};
  for (const [key, id] of Object.entries(value)) {
    if (!isBfcacheSegmentId(key) || typeof id !== "string") {
      return null;
    }
    ids[key] = id;
  }
  return ids;
}

export function readHistoryStateBfcacheVersion(state: unknown): number | null {
  const value = readHistoryStateRecord(state)?.[VINEXT_BFCACHE_VERSION_HISTORY_STATE_KEY];
  return isNonNegativeSafeInteger(value) ? value : null;
}

/**
 * Whether a history entry's stored bfcache version matches the document's
 * current version. A missing/invalid stored version (null) is NEVER current:
 * coercing it to 0 would let un-versioned entries (older builds / external
 * pushState) pass the gate on a fresh document whose current version is 0,
 * defeating the document-scoped stale-id rejection. App-written entries always
 * carry an explicit version, so the legitimate first-document path (0 === 0)
 * still matches.
 */
export function isHistoryStateBfcacheVersionCurrent(
  state: unknown,
  currentVersion: number,
): boolean {
  const version = readHistoryStateBfcacheVersion(state);
  return version !== null && version === currentVersion;
}

export function createHashOnlyHistoryStatePreservingNavigationMetadata(state: unknown): unknown {
  const previousNextUrl = readHistoryStatePreviousNextUrl(state);
  const bfcacheIds = readHistoryStateBfcacheIds(state);
  const bfcacheVersion = readHistoryStateBfcacheVersion(state);
  const activeSlotPaths = readHistoryStateActiveSlotPaths(state);

  if (previousNextUrl === null && bfcacheIds === null && activeSlotPaths === null) {
    return null;
  }

  // Traversal indices are assigned by the App Router browser entry's
  // commitHashOnlyNavigation path. This shim fallback only preserves metadata
  // that can be safely transported without the browser router runtime.
  return createHistoryStateWithNavigationMetadata(null, {
    activeSlotPaths,
    bfcacheIds,
    bfcacheVersion: bfcacheIds === null ? undefined : bfcacheVersion,
    previousNextUrl,
  });
}

export function readHistoryStateTraversalIndex(state: unknown): number | null {
  const value = readHistoryStateRecord(state)?.[VINEXT_HISTORY_INDEX_HISTORY_STATE_KEY];
  return isNonNegativeSafeInteger(value) ? value : null;
}

export function resolveHistoryTraversalIntent(options: {
  currentHistoryIndex: number | null;
  historyState: unknown;
}): HistoryTraversalIntent {
  const targetHistoryIndex = readHistoryStateTraversalIndex(options.historyState);
  let direction: TraverseDirection = "unknown";

  if (options.currentHistoryIndex !== null && targetHistoryIndex !== null) {
    if (targetHistoryIndex < options.currentHistoryIndex) {
      direction = "back";
    } else if (targetHistoryIndex > options.currentHistoryIndex) {
      direction = "forward";
    }
  }

  return {
    direction,
    historyState: options.historyState,
    targetHistoryIndex,
  };
}

import { getDocumentGlobal } from "../utils/document-global.js";

export type AppRouterScrollIntent = Readonly<{
  commitId: number | null;
  hash: string | null;
  id: number;
  // The route has been scrolled into view while the hash target is still
  // pending: Next.js' `scrollRef.current === false` with `hashFragment` set.
  routeScrolled: boolean;
  // A scroll target found nothing to measure (an empty loading fallback) while
  // the page that may hold the hash target is still suspended. Like Next.js on
  // `NoClientRects`, the hash stays pending for the page instead of going to
  // the post-navigation fallback.
  heldForPage: boolean;
}>;

// A scroll intent is staged by `navigateClientSide` (app-router-navigation.ts) before an
// RSC navigation and consumed by the committed `AppRouterScrollTarget`. Both run
// in the browser, but next/navigation and this module can be loaded through
// separate Vite module instances (see the Symbol.for navigation state in
// navigation.ts and AGENTS.md "RSC and SSR Are Separate Vite Environments"). If
// the writer and consumer held different module-level copies, the staged intent
// would be invisible to the consumer and scrolling would silently no-op.
// Store the single pending intent and the id counter on a Symbol.for global so
// every instance shares one slot, matching the rest of the navigation state.
const _SCROLL_INTENT_KEY = Symbol.for("vinext.appRouterScrollIntent");

type ScrollIntentStore = {
  nextId: number;
  pending: AppRouterScrollIntent | null;
};

type ScrollIntentGlobal = typeof globalThis & {
  [_SCROLL_INTENT_KEY]?: ScrollIntentStore;
};

function getScrollIntentStore(): ScrollIntentStore {
  const globalState = getDocumentGlobal() as ScrollIntentGlobal;
  globalState[_SCROLL_INTENT_KEY] ??= { nextId: 0, pending: null };
  return globalState[_SCROLL_INTENT_KEY]!;
}

export function beginAppRouterScrollIntent(hash: string | null): AppRouterScrollIntent {
  const store = getScrollIntentStore();
  store.nextId += 1;
  const intent = {
    commitId: null,
    hash,
    id: store.nextId,
    routeScrolled: false,
    heldForPage: false,
  };
  store.pending = intent;
  return intent;
}

export function clearAppRouterScrollIntent(): void {
  const store = getScrollIntentStore();
  // Clearing is itself a newer scroll decision (including `scroll: false`).
  // Advance ownership so deferred work from the prior intent cannot run after
  // the pending slot becomes empty.
  store.nextId += 1;
  store.pending = null;
}

export function getPendingAppRouterScrollIntent(): AppRouterScrollIntent | null {
  return getScrollIntentStore().pending;
}

// Deferred post-commit work must remain invalidatable after its intent has
// already been consumed. The monotonic id records newer ownership even when
// the newer intent is also consumed before the deferred callback runs.
export function isLatestAppRouterScrollIntent(
  expected: AppRouterScrollIntent | null | undefined,
): boolean {
  return (
    expected !== null && expected !== undefined && getScrollIntentStore().nextId === expected.id
  );
}

export function claimAppRouterScrollIntentForCommit(
  expected: AppRouterScrollIntent | null | undefined,
  commitId: number,
): void {
  const store = getScrollIntentStore();
  const intent = store.pending;
  if (expected === null || expected === undefined || intent === null) return;
  if (intent.id !== expected.id) return;

  store.pending = {
    ...intent,
    commitId,
  };
}

export function consumeAppRouterScrollIntent(
  expected: AppRouterScrollIntent | null | undefined,
  commitId?: number,
): AppRouterScrollIntent | null {
  if (expected === null || expected === undefined) return null;
  const store = getScrollIntentStore();
  const intent = store.pending;
  if (intent === null) return null;
  if (intent.id !== expected.id) return null;
  if (commitId !== undefined && intent.commitId !== commitId) return null;

  store.pending = null;
  return intent;
}

function updatePendingAppRouterScrollIntent(
  expected: AppRouterScrollIntent | null | undefined,
  commitId: number,
  update: Partial<Pick<AppRouterScrollIntent, "heldForPage" | "routeScrolled">>,
): boolean {
  if (expected === null || expected === undefined) return false;
  const store = getScrollIntentStore();
  const intent = store.pending;
  if (intent === null) return false;
  if (intent.id !== expected.id || intent.commitId !== commitId) return false;

  store.pending = {
    ...intent,
    ...update,
  };
  return true;
}

// An ancestor of a still-suspended page scrolled the route into view. Keep the
// hash pending on the same intent until the page mounts, as Next.js keeps it
// on its shared ScrollRef.
export function markAppRouterScrollIntentRouteScrolled(
  expected: AppRouterScrollIntent | null | undefined,
  commitId: number,
): boolean {
  return updatePendingAppRouterScrollIntent(expected, commitId, { routeScrolled: true });
}

// An ancestor of a still-suspended page had no client rects to scroll. Keep
// the hash pending for the page, without marking the route as scrolled.
export function markAppRouterScrollIntentHeldForPage(
  expected: AppRouterScrollIntent | null | undefined,
  commitId: number,
): boolean {
  return updatePendingAppRouterScrollIntent(expected, commitId, { heldForPage: true });
}

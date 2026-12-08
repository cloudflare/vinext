"use client";

import { checkOfflineError, getOffline, subscribeToOnline } from "./offline.js";

const APP_PREFETCH_FETCH_SLOT_RELEASE_KEY = Symbol.for("vinext.appPrefetchFetchSlotRelease");

const MAX_DEFAULT_APP_PREFETCH_REQUESTS = 4;
/**
 * The most recently hovered link may exceed the default limit, so a hover
 * always has bandwidth for a new request (hasNetworkBandwidth in Next.js's
 * client/components/segment-cache/scheduler.ts). In-flight requests aren't
 * aborted, so links hovered in quick succession can still use it up.
 */
const MAX_INTENT_APP_PREFETCH_REQUESTS = 12;
/** Requests waiting for a slot, of both priorities; see `takeNextQueuedAppPrefetch`. */
const defaultAppPrefetchQueue: Array<() => void> = [];
/**
 * Which stage of a prefetch a request is, as Next.js's scheduler phases its
 * tasks (`PrefetchPhase`, client/components/segment-cache/scheduler.ts:244-248):
 * a route tree before an App Shell, and an App Shell before the rest.
 */
export const APP_PREFETCH_PHASE_ROUTE_TREE = 2;
export const APP_PREFETCH_PHASE_SHELL = 1;
export const APP_PREFETCH_PHASE_SPECULATIVE = 0;
export type AppPrefetchPhase =
  | typeof APP_PREFETCH_PHASE_ROUTE_TREE
  | typeof APP_PREFETCH_PHASE_SHELL
  | typeof APP_PREFETCH_PHASE_SPECULATIVE;

/**
 * Each queued request's place in the queue, as Next.js's prefetch scheduler
 * orders its tasks (compareQueuePriority, scheduler.ts:2695-2716): the most
 * recently hovered link's first, then the earlier phase (a route tree ahead of
 * segment data), then the highest sort ID, i.e. the most recently scheduled or
 * rescheduled.
 */
type AppPrefetchQueueOrder = { intent: boolean; phase: AppPrefetchPhase; sortId: number };
const appPrefetchQueueOrders = new WeakMap<() => void, AppPrefetchQueueOrder>();
let appPrefetchSortIdCounter = 0;
/** Only one queued request keeps the hover priority: the latest hovered link's. */
let mostRecentIntentRunner: (() => void) | null = null;
type AppPrefetchFetchControl = {
  cancel: () => void;
  cancelQueued?: () => void;
  runner?: (promoted?: boolean) => void;
};
/** Lets a consumer promote or cancel the request behind a promise it already holds. */
const appPrefetchFetchControls = new WeakMap<Promise<Response>, AppPrefetchFetchControl>();
/**
 * Navigations waiting on a promise, each live while it is current, with the
 * sequence number it was claimed at.
 */
const appPrefetchFetchClaims = new WeakMap<Promise<Response>, Map<() => boolean, number>>();
let appPrefetchFetchClaimSequence = 0;
let activeDefaultAppPrefetchRequests = 0;
let defaultAppPrefetchDrainScheduled = false;

// Next.js holds prefetch requests that haven't been sent yet for 300ms after a
// revalidating Server Action so the revalidation can propagate through CDN
// caches (REVALIDATION_COOLDOWN_MS in client/components/segment-cache/scheduler.ts).
// Requests already in flight are left alone.
const REVALIDATION_COOLDOWN_MS = 300;
let revalidationCooldownTimer: ReturnType<typeof setTimeout> | null = null;
/** High-priority requests held by the cooldown, which skip the queue's cap. */
const cooldownHighPriorityQueue: Array<() => void> = [];
const cooldownWaiters: Array<() => void> = [];
const cooldownStartListeners = new Set<() => void>();

/**
 * Hold prefetch requests for the revalidation cooldown. A later call restarts
 * the window. Navigations are never held: one that finds its prefetch held
 * fetches its own response instead.
 */
export function startAppPrefetchRevalidationCooldown(): void {
  if (revalidationCooldownTimer !== null) clearTimeout(revalidationCooldownTimer);
  for (const listener of cooldownStartListeners) listener();
  revalidationCooldownTimer = setTimeout(() => {
    revalidationCooldownTimer = null;
    for (const run of cooldownHighPriorityQueue.splice(0)) run();
    for (const resume of cooldownWaiters.splice(0)) resume();
    drainDefaultAppPrefetchQueue();
  }, REVALIDATION_COOLDOWN_MS);
}

/**
 * Prefetches that send their payload request only after another request, e.g.
 * a route tree or loading shell. Promoting the outer promise can't start the
 * request the cooldown holds, so a navigation shouldn't wait on one.
 */
const gatedAppPrefetchFetches = new WeakSet<Promise<Response>>();

export function markGatedAppPrefetchFetch(promise: Promise<Response>): Promise<Response> {
  gatedAppPrefetchFetches.add(promise);
  return promise;
}

/**
 * Whether the revalidation cooldown holds the request behind `promise`: it is
 * still queued, or it is a gated prefetch. A gated prefetch's payload stage
 * isn't tracked, so one counts as held even once its payload request is sent,
 * and a navigation fetches its own response instead of waiting on it.
 */
export function isAppPrefetchFetchHeldByRevalidationCooldown(
  promise: Promise<Response> | undefined,
): boolean {
  if (promise === undefined || revalidationCooldownTimer === null) return false;
  if (gatedAppPrefetchFetches.has(promise)) return true;
  const runner = appPrefetchFetchControls.get(promise)?.runner;
  return (
    runner !== undefined &&
    (cooldownHighPriorityQueue.includes(runner) || defaultAppPrefetchQueue.includes(runner))
  );
}

/** Whether the request behind `promise` is still queued, not yet sent. */
export function isAppPrefetchFetchQueued(promise: Promise<Response> | undefined): boolean {
  if (promise === undefined) return false;
  const runner = appPrefetchFetchControls.get(promise)?.runner;
  return (
    runner !== undefined &&
    (cooldownHighPriorityQueue.includes(runner) || defaultAppPrefetchQueue.includes(runner))
  );
}

/**
 * Wait for `pending`, the settled state of the prefetch request behind
 * `promise`, unless the revalidation cooldown starts during the wait and holds
 * it: a gated prefetch sends its payload request only later. Next.js
 * navigations never wait on a held prefetch, so this resolves false and the
 * navigation fetches its own response.
 */
export async function waitForAppPrefetchUnlessHeldByRevalidationCooldown(
  promise: Promise<Response> | undefined,
  pending: Promise<unknown>,
): Promise<boolean> {
  const settled = pending.then(
    () => true,
    () => true,
  );
  if (promise === undefined || !gatedAppPrefetchFetches.has(promise)) return settled;
  if (isAppPrefetchFetchHeldByRevalidationCooldown(promise)) return false;
  let unsubscribe = () => {};
  const held = new Promise<boolean>((resolve) => {
    const listener = () => resolve(false);
    cooldownStartListeners.add(listener);
    unsubscribe = () => cooldownStartListeners.delete(listener);
  });
  try {
    return await Promise.race([settled, held]);
  } finally {
    unsubscribe();
  }
}

/**
 * Run `send`, which issues a prefetch request outside the queue, once no
 * revalidation cooldown holds prefetches. It runs in the same task as the check,
 * so a cooldown can't start between the two.
 */
export function runAfterAppPrefetchRevalidationCooldown<T>(send: () => T | Promise<T>): Promise<T> {
  if (revalidationCooldownTimer !== null) {
    return new Promise((resolve) =>
      cooldownWaiters.push(() => resolve(runAfterAppPrefetchRevalidationCooldown(send))),
    );
  }
  try {
    return Promise.resolve(send());
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * A new sort ID, higher than every one before it. A caller that schedules
 * several prefetches at once, e.g. the links that entered the viewport in one
 * IntersectionObserver callback, can take IDs up front to order them.
 */
export function allocateAppPrefetchSortId(): number {
  appPrefetchSortIdCounter += 1;
  return appPrefetchSortIdCounter;
}

/**
 * Give a queued request the hover priority, and move the previously hovered
 * link's request back to the default priority. It keeps its sort ID, so it
 * still runs ahead of the requests scheduled before its hover
 * (trackMostRecentlyHoveredLink in Next.js's scheduler.ts).
 */
function markMostRecentIntent(runner: () => void, order: AppPrefetchQueueOrder): void {
  if (mostRecentIntentRunner !== null && mostRecentIntentRunner !== runner) {
    const previous = appPrefetchQueueOrders.get(mostRecentIntentRunner);
    if (previous) previous.intent = false;
  }
  mostRecentIntentRunner = runner;
  order.intent = true;
}

/**
 * Take the queued request that runs next, if it has bandwidth. Only the first
 * in order is considered: when it has none, a later one at the same or a lower
 * priority has none either.
 */
function takeNextQueuedAppPrefetch(): (() => void) | undefined {
  let bestIndex = -1;
  let best: AppPrefetchQueueOrder | undefined;
  for (let index = 0; index < defaultAppPrefetchQueue.length; index += 1) {
    const order = appPrefetchQueueOrders.get(defaultAppPrefetchQueue[index]!);
    if (order === undefined) continue;
    if (
      best === undefined ||
      (order.intent && !best.intent) ||
      (order.intent === best.intent && order.phase > best.phase) ||
      (order.intent === best.intent &&
        order.phase === best.phase &&
        order.sortId > best.sortId)
    ) {
      best = order;
      bestIndex = index;
    }
  }
  if (best === undefined) return undefined;
  const limit = best.intent ? MAX_INTENT_APP_PREFETCH_REQUESTS : MAX_DEFAULT_APP_PREFETCH_REQUESTS;
  if (activeDefaultAppPrefetchRequests >= limit) return undefined;
  return defaultAppPrefetchQueue.splice(bestIndex, 1)[0];
}

/**
 * Move a still-queued request ahead of the others at its priority, as if it
 * were scheduled now, and give a "high" one the hover priority. Ported from
 * bumpPrefetchTask in Next.js's scheduler.ts, which a Link's hover calls on
 * its viewport prefetch. No-op once the request has started.
 */
export function bumpAppPrefetchFetch(
  promise: Promise<Response> | undefined,
  priority: "low" | "high",
  sortId: number = allocateAppPrefetchSortId(),
): void {
  const runner = promise && appPrefetchFetchControls.get(promise)?.runner;
  if (runner === undefined || !defaultAppPrefetchQueue.includes(runner)) return;
  const order = appPrefetchQueueOrders.get(runner);
  if (order === undefined) return;
  order.sortId = Math.max(order.sortId, sortId);
  if (priority === "high") markMostRecentIntent(runner, order);
  scheduleDefaultAppPrefetchDrain();
}

let resumesWhenOnline = false;

function drainDefaultAppPrefetchQueue(): void {
  defaultAppPrefetchDrainScheduled = false;
  // While offline, no prefetch is sent; the queue resumes when the connection
  // returns (Next.js's scheduler `hasNetworkBandwidth`, re-pinged by
  // `notifyOnline`). A navigation that promotes a queued prefetch still sends
  // it, and waits like any navigation.
  if (process.env.__NEXT_USE_OFFLINE && getOffline() !== null) {
    if (!resumesWhenOnline) {
      resumesWhenOnline = true;
      subscribeToOnline(scheduleDefaultAppPrefetchDrain);
    }
    return;
  }
  while (revalidationCooldownTimer === null) {
    const run = takeNextQueuedAppPrefetch();
    if (!run) return;
    activeDefaultAppPrefetchRequests += 1;
    run();
  }
}

function scheduleDefaultAppPrefetchDrain(): void {
  if (defaultAppPrefetchDrainScheduled) return;
  defaultAppPrefetchDrainScheduled = true;
  queueMicrotask(drainDefaultAppPrefetchQueue);
}

export function releaseAppPrefetchFetchSlot(response: Response): void {
  const release = (response as Response & Record<symbol, (() => void) | undefined>)[
    APP_PREFETCH_FETCH_SLOT_RELEASE_KEY
  ];
  if (release === undefined) return;

  (response as Response & Record<symbol, (() => void) | undefined>)[
    APP_PREFETCH_FETCH_SLOT_RELEASE_KEY
  ] = undefined;
  release();
}

/**
 * App Router prefetches share a small request queue, ordered like Next.js's
 * prefetch scheduler. The consumer must either snapshot the returned Response
 * with snapshotRscResponse() or call releaseAppPrefetchFetchSlot() when it
 * drops the response without consuming it.
 *
 * A "high" request is a hovered link's: it takes the hover priority and the
 * larger hover bandwidth, and starts at once when that has room. A "low" one
 * waits for one of the default slots. Among queued requests of a priority, the
 * one in the earliest `phase` runs first, then the one with the highest
 * `sortId`; by default each request gets a new one, so the most recently
 * scheduled runs first.
 *
 * `isWanted` is checked when a queued request reaches a free slot. Returning
 * false drops it without fetching, like a cancelled Next.js prefetch task. A
 * navigation that promotes the request skips the check.
 */
export function scheduleAppPrefetchFetch(
  fetcher: (signal: AbortSignal) => Promise<Response>,
  priority: "low" | "high",
  isWanted?: () => boolean,
  sortId: number = allocateAppPrefetchSortId(),
  phase: AppPrefetchPhase = APP_PREFETCH_PHASE_SPECULATIVE,
): Promise<Response> {
  const controller = new AbortController();
  if (priority === "high" && revalidationCooldownTimer !== null) {
    return scheduleCooldownHighPriorityFetch(fetcher, controller, isWanted);
  }

  let runner!: (promoted?: boolean) => void;
  let rejectPromise!: (reason?: unknown) => void;
  let started = false;
  const promise = new Promise<Response>((resolve, reject) => {
    rejectPromise = reject;
    runner = (promoted = false) => {
      if (!promoted && isWanted?.() === false) {
        // Only the drain loop reaches here; it moves on to the next request.
        appPrefetchFetchControls.delete(promise);
        activeDefaultAppPrefetchRequests -= 1;
        reject(new DOMException("Prefetch is no longer wanted", "AbortError"));
        return;
      }
      started = true;
      let didRelease = false;
      const release = () => {
        if (didRelease) return;
        didRelease = true;
        appPrefetchFetchControls.delete(promise);
        activeDefaultAppPrefetchRequests -= 1;
        drainDefaultAppPrefetchQueue();
      };

      try {
        fetcher(controller.signal).then(
          (response) => {
            (response as Response & Record<symbol, (() => void) | undefined>)[
              APP_PREFETCH_FETCH_SLOT_RELEASE_KEY
            ] = release;
            resolve(response);
          },
          (error: unknown) => {
            // A prefetch that lost the network goes back to the queue in its
            // place (its order is kept), still pending, and is sent again when the connection
            // returns, unless it is no longer wanted by then. In Next.js the
            // failed entry is stale at once, so its task fetches it again once
            // the scheduler is pinged on reconnect.
            if (
              process.env.__NEXT_USE_OFFLINE &&
              !controller.signal.aborted &&
              checkOfflineError(error)
            ) {
              started = false;
              if (!didRelease) {
                didRelease = true;
                activeDefaultAppPrefetchRequests -= 1;
              }
              defaultAppPrefetchQueue.unshift(runner);
              scheduleDefaultAppPrefetchDrain();
              return;
            }
            appPrefetchFetchControls.delete(promise);
            release();
            reject(error);
          },
        );
      } catch (error) {
        appPrefetchFetchControls.delete(promise);
        release();
        reject(error);
      }
    };
  });

  const cancelQueued = () => {
    if (started) return;
    const index = defaultAppPrefetchQueue.indexOf(runner);
    if (index === -1) return;
    defaultAppPrefetchQueue.splice(index, 1);
    appPrefetchFetchControls.delete(promise);
    controller.abort();
    rejectPromise(controller.signal.reason);
  };
  const order: AppPrefetchQueueOrder = { intent: false, phase, sortId };
  appPrefetchQueueOrders.set(runner, order);
  defaultAppPrefetchQueue.push(runner);
  appPrefetchFetchControls.set(promise, {
    runner,
    cancelQueued,
    cancel: () => {
      if (started) controller.abort();
      else cancelQueued();
    },
  });
  if (priority === "high") {
    markMostRecentIntent(runner, order);
    // A hover's request starts in the same task when the hover bandwidth has
    // room, as before any queued request; it was wanted a moment ago.
    if (
      activeDefaultAppPrefetchRequests < MAX_INTENT_APP_PREFETCH_REQUESTS &&
      !(process.env.__NEXT_USE_OFFLINE && getOffline() !== null)
    ) {
      defaultAppPrefetchQueue.splice(defaultAppPrefetchQueue.indexOf(runner), 1);
      activeDefaultAppPrefetchRequests += 1;
      runner(true);
      return promise;
    }
  }
  scheduleDefaultAppPrefetchDrain();
  return promise;
}

function scheduleCooldownHighPriorityFetch(
  fetcher: (signal: AbortSignal) => Promise<Response>,
  controller: AbortController,
  isWanted: (() => boolean) | undefined,
): Promise<Response> {
  let runner!: () => void;
  let rejectPromise!: (reason?: unknown) => void;
  let started = false;
  const promise = new Promise<Response>((resolve, reject) => {
    rejectPromise = reject;
    runner = () => {
      if (isWanted?.() === false) {
        appPrefetchFetchControls.delete(promise);
        reject(new DOMException("Prefetch is no longer wanted", "AbortError"));
        return;
      }
      started = true;
      try {
        fetcher(controller.signal).then(
          (response) => {
            (response as Response & Record<symbol, (() => void) | undefined>)[
              APP_PREFETCH_FETCH_SLOT_RELEASE_KEY
            ] = () => appPrefetchFetchControls.delete(promise);
            resolve(response);
          },
          (error: unknown) => {
            appPrefetchFetchControls.delete(promise);
            // Same as an uncooled high-priority prefetch: a network error
            // enters the offline state.
            if (process.env.__NEXT_USE_OFFLINE && !controller.signal.aborted) {
              checkOfflineError(error);
            }
            reject(error);
          },
        );
      } catch (error) {
        appPrefetchFetchControls.delete(promise);
        reject(error);
      }
    };
  });

  const cancelQueued = () => {
    if (started) return;
    const index = cooldownHighPriorityQueue.indexOf(runner);
    if (index === -1) return;
    cooldownHighPriorityQueue.splice(index, 1);
    appPrefetchFetchControls.delete(promise);
    controller.abort();
    rejectPromise(controller.signal.reason);
  };
  cooldownHighPriorityQueue.push(runner);
  appPrefetchFetchControls.set(promise, {
    runner,
    cancelQueued,
    cancel: () => {
      if (started) controller.abort();
      else cancelQueued();
    },
  });
  return promise;
}

/** Cancel a prefetch request that is still waiting for a slot; never aborts one in flight. */
export function cancelQueuedAppPrefetchFetch(promise: Promise<Response>): void {
  appPrefetchFetchControls.get(promise)?.cancelQueued?.();
}

/** Cancel a queued or in-flight prefetch request. No-op once it has settled. */
export function cancelAppPrefetchFetch(promise: Promise<Response> | undefined): void {
  if (promise === undefined) return;
  appPrefetchFetchControls.get(promise)?.cancel();
}

/**
 * Start a still-queued prefetch request immediately.
 *
 * A navigation that reuses an in-flight prefetch awaits that prefetch's
 * promise. When the request is only queued, the navigation would otherwise wait
 * for unrelated prefetch response bodies to finish before its own request even
 * starts — indefinitely if one of those streams stalls. A promoted request is
 * no longer a prefetch, it is the navigation, so it bypasses the concurrency
 * cap instead of waiting for a slot.
 *
 * No-op when the request has already started, was never queued, or is held by
 * the revalidation cooldown (see isAppPrefetchFetchHeldByRevalidationCooldown).
 *
 * Also records a claim, live while `isCurrent` returns true, until the returned
 * function releases it; see `isAppPrefetchFetchClaimed`.
 */
export function promoteAppPrefetchFetch(
  promise: Promise<Response> | undefined,
  isCurrent: () => boolean = () => true,
): () => void {
  if (promise === undefined) return () => {};
  let claims = appPrefetchFetchClaims.get(promise);
  if (claims === undefined) {
    claims = new Map();
    appPrefetchFetchClaims.set(promise, claims);
  }
  claims.set(isCurrent, ++appPrefetchFetchClaimSequence);
  const release = () => {
    claims.delete(isCurrent);
  };

  if (revalidationCooldownTimer !== null) return release;
  const control = appPrefetchFetchControls.get(promise);
  const runner = control?.runner;
  if (runner === undefined) return release;

  const index = defaultAppPrefetchQueue.indexOf(runner);
  if (index === -1) return release;
  defaultAppPrefetchQueue.splice(index, 1);

  activeDefaultAppPrefetchRequests += 1;
  runner(true);
  return release;
}

/**
 * Whether a current navigation is waiting on this prefetch. A staged prefetch
 * (route tree, then payload) hands navigation a promise that wraps its queued
 * requests, so promotion cannot reach them; they check this instead before
 * dropping themselves.
 *
 * `claimedBy` limits this to claims made up to that `getAppPrefetchFetchClaimSequence()`.
 */
export function isAppPrefetchFetchClaimed(
  promise: Promise<Response> | undefined,
  claimedBy = Infinity,
): boolean {
  const claims = promise && appPrefetchFetchClaims.get(promise);
  if (!claims) return false;
  for (const [isCurrent, sequence] of claims) {
    if (sequence <= claimedBy && isCurrent()) return true;
  }
  return false;
}

/** The sequence number of the latest claim on any prefetch. */
export function getAppPrefetchFetchClaimSequence(): number {
  return appPrefetchFetchClaimSequence;
}

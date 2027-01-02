import {
  workUnitAsyncStorage,
  type PrerenderStore,
} from "vinext/shims/internal/work-unit-async-storage";
import {
  getActiveDraftModeState,
  isRenderDynamicLatched,
  onRenderDynamicLatched,
} from "vinext/shims/headers";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import {
  getRequestContext,
  runWithDetachableRequestContext,
  type DetachRequestContextOptions,
} from "vinext/shims/unified-request-context";
import { copyLinkHeaderProvenance } from "./app-response-header-provenance.js";
import { preserveFullyBufferedBodyMetadata } from "./fully-buffered-response.js";
import { isReactLargeShellError } from "./react-large-shell-error.js";
import { waitForImmediateThenTimer } from "./prerender-work-unit-setup.js";
import {
  runWhenPrerenderAttemptKept,
  runWithPrerenderAttemptErrors,
  type PrerenderAttemptErrors,
} from "./prerender-attempt-errors.js";
import {
  isBuildDebugLoggingEnabled,
  printDebugThrownValueForProspectiveRender,
} from "./prospective-render-errors.js";

export type RenderAppPagePrerenderWithRetryOptions = {
  render: () => Promise<Response>;
  /** Puts back the request state a discarded attempt changed. */
  resetRenderState: () => void;
  routePattern: string;
};

type PrerenderAttemptRead =
  | { kind: "response"; response: Response; body: ArrayBuffer | null; bodyError?: undefined }
  | { kind: "response"; response: Response; body: null; bodyError: { error: unknown } }
  | { kind: "error"; error: unknown };

type PrerenderAttemptResult =
  | PrerenderAttemptRead
  /** A request API read ended the attempt, whose read is still under way. */
  | { kind: "bailout"; rest: Promise<PrerenderAttemptRead> };

/** What an attempt reported to its own work unit instead of the owner's. */
type PrerenderAttemptWork = {
  /** The request API read that ended the attempt, held back from the owner. */
  bailout?: { expression: string; onBailout?: (ended: boolean) => void };
  /** Its `"use cache"` reads that haven't settled yet. */
  cacheReads: Set<Promise<void>>;
  /**
   * Set once a discarded attempt's cache reads have settled, before the page
   * renders again. Its `"use cache"` calls from then on neither keep the
   * owner's prerender open nor fail it, as Next.js's prospective render
   * tracks them on its own cache signal.
   */
  detached?: boolean;
};

/**
 * Waits for a discarded attempt's `"use cache"` reads, such as one its page
 * didn't wait on, as Next.js awaits `cacheSignal.cacheReady()` before its
 * final render, so the next render finds what they fill. Like the owner's
 * wait, a read started by work a settled one resumes still counts. Each fill
 * settles by its timeout at the latest. What the attempt does later, such as
 * by work React chains across immediates, can't reach the next render: its
 * request context is detached by then.
 */
async function waitForAttemptCacheReads(reads: Set<Promise<void>>): Promise<void> {
  for (;;) {
    if (reads.size > 0) {
      await Promise.all(reads);
      continue;
    }
    await waitForImmediateThenTimer();
    if (reads.size === 0) return;
  }
}

async function readResponse(
  render: () => Promise<Response>,
  onResponse: () => void,
): Promise<PrerenderAttemptRead> {
  let response: Response;
  try {
    response = await render();
  } catch (error) {
    return { kind: "error", error };
  } finally {
    onResponse();
  }
  if (!response.body) return { kind: "response", response, body: null };
  try {
    return { kind: "response", response, body: await response.arrayBuffer() };
  } catch (error) {
    return { kind: "response", response, body: null, bodyError: { error } };
  }
}

/**
 * The owner's prerender store, recording the attempt's `"use cache"` reads in
 * `work` as they still reach the owner. Once a discarded attempt is detached,
 * its `"use cache"` calls neither keep the owner's prerender open nor fail it.
 */
function createAttemptCacheStore(
  store: PrerenderStore,
  work: PrerenderAttemptWork,
): PrerenderStore {
  return {
    ...store,
    trackPrerenderCacheRead(settled) {
      if (work.detached) return;
      work.cacheReads.add(settled);
      void settled.then(() => work.cacheReads.delete(settled));
      store.trackPrerenderCacheRead?.(settled);
    },
    trackPrerenderCacheLookup(settled) {
      if (!work.detached) store.trackPrerenderCacheLookup?.(settled);
    },
    signalPrerenderError(error) {
      if (!work.detached) store.signalPrerenderError?.(error);
    },
  };
}

/**
 * Runs an attempt the way the prerender's work unit owner runs a render: its
 * dynamic APIs hang until the response is ready, then reject, so reading its
 * whole body never waits on them. A request API read in the attempt ends the
 * attempt, not the owner's prerender, as Next.js's prospective render tracks
 * no dynamic usage: the read is recorded in `work`, and the owner hears of
 * it only if the attempt is kept. An attempt the read still holds a task later
 * ends with a `bailout` result, while its read goes on. Its `"use cache"`
 * reads are recorded too, and still reach the owner.
 */
async function readAttempt(
  store: PrerenderStore | undefined,
  render: () => Promise<Response>,
  work: PrerenderAttemptWork,
): Promise<PrerenderAttemptResult> {
  if (!store) return readResponse(render, () => {});
  const controller = new AbortController();
  let endAttempt!: () => void;
  const ended = new Promise<"bailout">((resolve) => {
    endAttempt = () => resolve("bailout");
  });
  const attemptStore: PrerenderStore = {
    ...createAttemptCacheStore(store, work),
    renderSignal: controller.signal,
    signalPrerenderBailout(expression, onBailout) {
      if (work.bailout) return;
      work.bailout = { expression, onBailout };
      // A task later, as the owner ends its prerender, so an error the render
      // already has under way still counts.
      setTimeout(endAttempt, 0);
    },
  };
  const read = workUnitAsyncStorage.run(attemptStore, () =>
    readResponse(render, () => controller.abort()),
  );
  const result = await Promise.race([read, ended]);
  if (result !== "bailout") return result;
  controller.abort();
  return { kind: "bailout", rest: read };
}

/**
 * Holds back the special error the attempt records for the prerender server,
 * which trusts any recorded marker whose status matches the response it gets,
 * so that only a kept attempt's marker reaches it: a pending attempt's waits
 * until it is kept, and a discarded attempt's is dropped, even one its late
 * work records while the next render runs. A marker recorded outside the
 * attempt, such as by the next render, reaches the server at once. Returns
 * the restore.
 */
function deferPrerenderSpecialErrorMarker(): () => void {
  const ctx = getRequestExecutionContext();
  const record = ctx?.recordPrerenderSpecialError;
  if (!ctx || !record) return () => {};
  ctx.recordPrerenderSpecialError = (marker) => {
    runWhenPrerenderAttemptKept(() => record(marker));
  };
  return () => {
    ctx.recordPrerenderSpecialError = record;
  };
}

/**
 * Keeps the attempt once it may have read the live request. Outside a
 * prerender work unit, as in an on-demand revalidation at runtime, request
 * APIs resolve with the request's own values and mark the render dynamic,
 * where Next.js's prerender would hang them. Rendering again after a reset
 * would let the next render return what the attempt read, such as a header
 * it kept in module state, without reading it again, and be stored as
 * static. Such an attempt is kept from its read on, a single render as
 * before: its dynamic usage keeps it out of the cache, and what it held back
 * is logged, reported and recorded on its span while that is still open.
 * The watch lasts until the keep-or-discard decision, which follows the
 * attempt's settling with no await between; a discarded attempt is detached
 * with the request hidden, so its later work can't read it either. Returns
 * the unsubscribe.
 */
function keepAttemptOnLiveRequestRead(
  attempt: PrerenderAttemptErrors,
  store: PrerenderStore | undefined,
): () => void {
  if (store) return () => {};
  if (isRenderDynamicLatched()) {
    keepAttempt(attempt);
    return () => {};
  }
  return onRenderDynamicLatched(() => keepAttempt(attempt));
}

/** Whether the attempt was kept, or read the live request (see above). */
function isAttemptKept(attempt: PrerenderAttemptErrors, store: PrerenderStore | undefined) {
  return attempt.kept === true || (store === undefined && isRenderDynamicLatched());
}

function rebuildResponse(result: Extract<PrerenderAttemptRead, { kind: "response" }>): Response {
  const { bodyError, response } = result;
  const body = bodyError
    ? new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(bodyError.error);
        },
      })
    : result.body;
  const rebuilt = new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
  // The renderer's Link header stays marked as its own, as config headers
  // merge with it rather than replace it.
  copyLinkHeaderProvenance(response.headers, rebuilt.headers);
  return preserveFullyBufferedBodyMetadata(response, rebuilt);
}

function createAttempt(): PrerenderAttemptErrors {
  return { deferredLogs: [], hasRenderError: false, keptEffects: [] };
}

/**
 * Keeps an attempt: runs what it does only once kept, such as its request
 * error reports, and prints its held-back logs. What it reports from here on
 * is logged and reported at once.
 */
function keepAttempt(attempt: PrerenderAttemptErrors): void {
  if (attempt.kept) return;
  attempt.kept = true;
  for (const effect of attempt.keptEffects) effect();
  for (const entry of attempt.deferredLogs) entry.log();
}

/**
 * Discards an attempt: drops its held-back logs and effects, forgetting its
 * errors so the next attempt logs them again, and drops what it reports from
 * here on too. With build debugging on, its errors are printed as Next.js
 * prints a prospective render's.
 */
function discardAttempt(
  attempt: PrerenderAttemptErrors,
  routePattern: string,
  failure?: { error: unknown },
): void {
  const printsDiscardedErrors = isBuildDebugLoggingEnabled();
  const printDiscarded = (error: unknown) => {
    // Like Next.js's prospective render, React's large-document warning is
    // printed in any build.
    if (isReactLargeShellError(error)) {
      console.error(error);
    } else if (printsDiscardedErrors) {
      printDebugThrownValueForProspectiveRender(error, routePattern);
    }
  };
  attempt.discarded = printDiscarded;
  for (const entry of attempt.deferredLogs) {
    entry.release?.();
    printDiscarded(entry.error);
  }
  if (
    failure &&
    printsDiscardedErrors &&
    !attempt.deferredLogs.some((entry) => entry.error === failure.error)
  ) {
    printDebugThrownValueForProspectiveRender(failure.error, routePattern);
  }
}

/**
 * Outside a prerender work unit, a discarded attempt's later work can no
 * longer read the live request, but stays in its draft mode, so its cache
 * calls still skip the shared cache.
 */
function discardedAttemptDetachOptions(
  store: PrerenderStore | undefined,
): DetachRequestContextOptions | undefined {
  if (store) return undefined;
  return { hideRequest: { draftModeEnabled: getActiveDraftModeState() === true } };
}

/**
 * Prerenders a Cache Components page, rendering it again when its first RSC
 * render reports an error. Next.js prerenders such a page after a prospective
 * render whose errors it ignores, so an error only the first render throws
 * never reaches the build's output or log. The first attempt is read whole,
 * as the build reads the whole document anyway, and its error logs are held
 * back until it is known whether the attempt is kept.
 *
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx
 */
export async function renderAppPagePrerenderWithRetry(
  options: RenderAppPagePrerenderWithRetryOptions,
): Promise<Response> {
  const attempt = createAttempt();
  const workUnit = workUnitAsyncStorage.getStore();
  const store = workUnit?.type === "prerender" ? workUnit : undefined;
  const work: PrerenderAttemptWork = { cacheReads: new Set() };
  const restoreMarker = deferPrerenderSpecialErrorMarker();
  const stopWatchingLiveReads = keepAttemptOnLiveRequestRead(attempt, store);
  let result: PrerenderAttemptResult;
  // The attempt reads and writes the request's state until it is discarded.
  let detachAttempt: (options?: DetachRequestContextOptions) => void = () => {};
  let readAttemptUncachedFetches: () => readonly string[] = () => [];
  try {
    const attemptRun = runWithDetachableRequestContext(
      () => runWithPrerenderAttemptErrors(attempt, () => readAttempt(store, options.render, work)),
      { ownUncachedFetchUrls: true },
    );
    detachAttempt = attemptRun.detach;
    readAttemptUncachedFetches = attemptRun.uncachedFetchUrls;
    result = await attemptRun.result;
  } catch (error) {
    restoreMarker();
    throw error;
  } finally {
    stopWatchingLiveReads();
  }
  // An attempt a request API read still holds may record a marker until its
  // read settles, so it records through the attempt until then.
  if (result.kind === "bailout") void result.rest.then(restoreMarker);
  else restoreMarker();

  // A render that rejected or a document that failed is dropped too, as
  // Next.js ignores a prospective render's rejected result.
  const failure =
    result.kind === "error" ? result : result.kind === "response" ? result.bodyError : undefined;
  if ((!attempt.hasRenderError && !failure) || isAttemptKept(attempt, store)) {
    recordAttemptUncachedFetches(readAttemptUncachedFetches());
    // What the attempt reports from here on, such as a sibling's error after
    // a request API read ended it, is logged and reported at once.
    keepAttempt(attempt);
    // The kept attempt's request API read ends the prerender, as a single
    // render's read would.
    const { bailout } = work;
    if (bailout) store?.signalPrerenderBailout?.(bailout.expression, bailout.onBailout);
    const read = result.kind === "bailout" ? await result.rest : result;
    if (read.kind === "error") throw read.error;
    return rebuildResponse(read);
  }

  // Next.js renders its prospective and final renders with separate
  // prerender stores. What the discarded attempt's work still does from here
  // on, such as a late `fetch()`, request API read or `"use cache"` call,
  // leaves the request's state, which the next render starts from, alone.
  // An attempt a request API read still holds goes on running beside the
  // next render (React's render takes no signal), with its read held back
  // from the owner, as Next.js ignores its prospective render's dynamic usage.
  // Outside a prerender work unit, it can no longer read the live request.
  detachAttempt(discardedAttemptDetachOptions(store));
  discardAttempt(attempt, options.routePattern, failure);
  await waitForAttemptCacheReads(work.cacheReads);
  // Its `"use cache"` calls from here on stay apart from the next render's.
  work.detached = true;
  // Read once the wait is over, so what the attempt's queued work consumed
  // during it counts too.
  const attemptUncachedFetches = readAttemptUncachedFetches();
  options.resetRenderState();
  // Next.js leaves a fetch with no cache config hanging in the prospective
  // render, so the page can't return its value as static: the next render
  // counts the attempt's such fetches as its own, whatever it fetches itself.
  recordAttemptUncachedFetches(attemptUncachedFetches);
  return options.render();
}

/**
 * Records the fetches with no cache config an attempt consumed as the
 * request's. An attempt records them in a set of its own
 * (`ownUncachedFetchUrls`): the request records each URL once, so a URL an
 * earlier phase of the request, such as middleware, fetched wouldn't show the
 * attempt's fetch, and work the request runs beside the attempt, such as
 * middleware's `waitUntil` work, would count as the attempt's.
 */
function recordAttemptUncachedFetches(urls: readonly string[]): void {
  if (urls.length === 0) return;
  const requestUncachedFetches = getRequestContext().uncachedFetchUrls;
  for (const url of urls) requestUncachedFetches.add(url);
}

/**
 * Renders once more when a render's first attempt rejects or reports a render
 * error, for a render that returns a whole result rather than a streamed
 * document: a Cache Components page's regeneration, and a metadata route,
 * which Next.js prerenders as an App Route. Under Cache Components, Next.js
 * runs a prospective pass before either's final pass and ignores its errors
 * (`prerenderToStream` in app-render.tsx, `prerenderToResponse` in
 * route-modules/app-route/module.ts). An attempt that succeeds is kept, so a
 * render that doesn't error runs once.
 *
 * As for a page prerender's attempt, a discarded attempt's late work leaves
 * the request's state alone, and its `"use cache"` reads are waited for
 * before the next render. A request API read in the attempt still reaches
 * the owner: Next.js treats a route whose prospective pass used one as
 * dynamic, without a final pass. Outside a prerender work unit, an attempt
 * that read the live request is kept (`keepAttemptOnLiveRequestRead`).
 */
export async function renderWithPrerenderRetry<T>(options: {
  render: () => Promise<T>;
  /** Puts back the request state a discarded attempt changed. */
  resetRenderState: () => void;
  routePattern: string;
  /**
   * Keeps an attempt that used a dynamic API, such as a request read or an
   * uncached fetch, inside a prerender work unit too, for an App Route: in
   * Next.js that use aborts the prospective pass, and the route is dynamic
   * without a final pass (`prerenderToResponse` in
   * route-modules/app-route/module.ts).
   */
  keepOnDynamicUsage?: boolean;
  /**
   * Whether an attempt's value is one the caller rejects afterwards, such as
   * an App Route handler's invalid return. Such an attempt is discarded
   * without printing, as Next.js ignores its prospective pass's result, and
   * only the kept attempt's value is checked (`prerenderToResponse` in
   * route-modules/app-route/module.ts).
   */
  isRejectedValue?: (value: T) => boolean;
}): Promise<T> {
  const attempt = createAttempt();
  const workUnit = workUnitAsyncStorage.getStore();
  const store = workUnit?.type === "prerender" ? workUnit : undefined;
  const work: PrerenderAttemptWork = { cacheReads: new Set() };
  const runRender = store
    ? () => workUnitAsyncStorage.run(createAttemptCacheStore(store, work), options.render)
    : options.render;
  // An App Route's attempt is kept on any dynamic API use, as an attempt
  // outside a prerender work unit is.
  const keepOnDynamicStore = options.keepOnDynamicUsage === true ? undefined : store;
  const stopWatchingLiveReads = keepAttemptOnLiveRequestRead(attempt, keepOnDynamicStore);
  // A consumed fetch with no cache config is recorded as uncached rather than
  // marked dynamic. Next.js leaves it hanging in the prospective pass, so an
  // App Route's attempt that made one is kept too. The attempt records its
  // own (see `recordAttemptUncachedFetches`).
  const attemptRun = runWithDetachableRequestContext(
    async (): Promise<{ value: T } | { error: unknown }> => {
      try {
        return { value: await runWithPrerenderAttemptErrors(attempt, runRender) };
      } catch (error) {
        return { error };
      }
    },
    { ownUncachedFetchUrls: options.keepOnDynamicUsage === true },
  );
  let result: { value: T } | { error: unknown };
  try {
    result = await attemptRun.result;
  } finally {
    stopWatchingLiveReads();
  }
  const attemptUncachedFetches = attemptRun.uncachedFetchUrls();
  if (
    ("value" in result && !attempt.hasRenderError && !options.isRejectedValue?.(result.value)) ||
    isAttemptKept(attempt, keepOnDynamicStore) ||
    attemptUncachedFetches.length > 0
  ) {
    recordAttemptUncachedFetches(attemptUncachedFetches);
    keepAttempt(attempt);
    if ("error" in result) throw result.error;
    return result.value;
  }

  // An App Route's discarded attempt can't read the request from here on,
  // inside a prerender work unit too: Next.js's prerender throws on a request
  // read, so its later work never gets request data for the next call to
  // return.
  attemptRun.detach(discardedAttemptDetachOptions(keepOnDynamicStore));
  discardAttempt(attempt, options.routePattern, "error" in result ? result : undefined);
  await waitForAttemptCacheReads(work.cacheReads);
  work.detached = true;
  options.resetRenderState();
  return options.render();
}

import {
  workUnitAsyncStorage,
  type PrerenderStore,
} from "vinext/shims/internal/work-unit-async-storage";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import { runWithDetachableRequestContext } from "vinext/shims/unified-request-context";
import { copyLinkHeaderProvenance } from "./app-response-header-provenance.js";
import { preserveFullyBufferedBodyMetadata } from "./fully-buffered-response.js";
import { isReactLargeShellError } from "./react-large-shell-error.js";
import { waitForImmediateThenTimer } from "./prerender-work-unit-setup.js";
import {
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
    ...store,
    renderSignal: controller.signal,
    signalPrerenderBailout(expression, onBailout) {
      if (work.bailout) return;
      work.bailout = { expression, onBailout };
      // A task later, as the owner ends its prerender, so an error the render
      // already has under way still counts.
      setTimeout(endAttempt, 0);
    },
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
 * so that only a kept attempt's marker reaches it. Returns the restore.
 */
function deferPrerenderSpecialErrorMarker(attempt: PrerenderAttemptErrors): () => void {
  const ctx = getRequestExecutionContext();
  const record = ctx?.recordPrerenderSpecialError;
  if (!ctx || !record) return () => {};
  ctx.recordPrerenderSpecialError = (marker) => {
    attempt.keptEffects.push(() => record(marker));
  };
  return () => {
    ctx.recordPrerenderSpecialError = record;
  };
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
  const attempt: PrerenderAttemptErrors = {
    deferredLogs: [],
    hasRenderError: false,
    keptEffects: [],
  };
  const workUnit = workUnitAsyncStorage.getStore();
  const store = workUnit?.type === "prerender" ? workUnit : undefined;
  const work: PrerenderAttemptWork = { cacheReads: new Set() };
  const restoreMarker = deferPrerenderSpecialErrorMarker(attempt);
  let result: PrerenderAttemptResult;
  // The attempt reads and writes the request's state until it is discarded.
  let detachAttempt = () => {};
  try {
    const attemptRun = runWithDetachableRequestContext(() =>
      runWithPrerenderAttemptErrors(attempt, () => readAttempt(store, options.render, work)),
    );
    detachAttempt = attemptRun.detach;
    result = await attemptRun.result;
  } finally {
    restoreMarker();
  }

  // A render that rejected or a document that failed is dropped too, as
  // Next.js ignores a prospective render's rejected result.
  const failure =
    result.kind === "error" ? result : result.kind === "response" ? result.bodyError : undefined;
  // Only an attempt that settled is rendered again. One a request API read
  // still holds can't be cancelled (React's render takes no signal), so it is
  // kept rather than left to change the request's state under the next render.
  if (result.kind === "bailout" || (!attempt.hasRenderError && !failure)) {
    // What the attempt reports from here on, such as a sibling's error after
    // a request API read ended it, is logged and reported at once.
    attempt.kept = true;
    for (const effect of attempt.keptEffects) effect();
    for (const entry of attempt.deferredLogs) entry.log();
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
  detachAttempt();
  const printsDiscardedErrors = isBuildDebugLoggingEnabled();
  for (const entry of attempt.deferredLogs) {
    entry.release?.();
    // Like Next.js's prospective render, React's large-document warning is
    // printed in any build.
    if (isReactLargeShellError(entry.error)) {
      console.error(entry.error);
    } else if (printsDiscardedErrors) {
      printDebugThrownValueForProspectiveRender(entry.error, options.routePattern);
    }
  }
  if (
    failure &&
    printsDiscardedErrors &&
    !attempt.deferredLogs.some((entry) => entry.error === failure.error)
  ) {
    printDebugThrownValueForProspectiveRender(failure.error, options.routePattern);
  }
  await waitForAttemptCacheReads(work.cacheReads);
  // Its `"use cache"` calls from here on stay apart from the next render's.
  work.detached = true;
  options.resetRenderState();
  return options.render();
}

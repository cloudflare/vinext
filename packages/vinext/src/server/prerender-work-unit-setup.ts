/**
 * Sets up the work unit async storage for App Router rendering.
 *
 * During ordinary Cache Components requests, wraps execution in a RequestStore.
 * During build prerendering and authenticated cacheability probes, wraps
 * execution in a PrerenderStore so dynamic APIs can suspend and the render
 * owner can interrupt the attempt without exposing catchable framework errors
 * to user code.
 *
 * Used by: app-rsc-entry.ts handler template.
 *
 */
import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";
import { runInWorkStoreScope } from "vinext/shims/internal/work-store-scope";
import {
  getRouteCacheabilityCaptureOptions,
  isRouteCacheabilityProbe,
  PROBE_BODY_DEADLINE_FAILURE,
} from "vinext/shims/cacheability-classification";
import { NO_STORE_CACHE_CONTROL } from "./cache-control.js";
import { applyPrerenderCacheLifeHeader } from "./prerender-cache-life-header.js";
import { VINEXT_PRERENDER_RENDER_ERROR_HEADER } from "./headers.js";

export function runWithPrerenderWorkUnit(
  fn: () => Promise<Response>,
  options?: { cacheComponents?: boolean; route?: string | (() => string) },
): Promise<Response> {
  // Like Next.js's work store, the scope covers App Router work and middleware.
  // The Pages fallback leaves it.
  return runInWorkStoreScope(() => runWithWorkUnit(fn, options));
}

/**
 * Waits an immediate, then a zero-delay timer, as Next.js's `CacheSignal` does
 * before it reports the cache ready (`scheduleImmediateAndTimeoutWithCleanup`
 * in cache-signal.ts, without an immediate tracker). A timer alone can run
 * before an immediate queued alongside it.
 */
function waitForImmediateThenTimer(): Promise<void> {
  return new Promise((resolve) => {
    const scheduleTimer = () => setTimeout(resolve, 0);
    if (typeof setImmediate === "function") setImmediate(scheduleTimer);
    else scheduleTimer();
  });
}

function nextTick(callback: () => void): void {
  if (typeof process !== "undefined" && typeof process.nextTick === "function") {
    process.nextTick(callback);
  } else {
    queueMicrotask(callback);
  }
}

/**
 * A body that never ends: a probe's read of it fails at its deadline, as a
 * streamed render's did, with a retryable result.
 */
function probeDeadlineResponse(failed = false): Response {
  // A failed body is classified as the failure it is, even next to a request
  // API read that would make a body left unfinished dynamic.
  const body = new ReadableStream<Uint8Array>(
    failed
      ? { start: (controller) => controller.error(new Error(PROBE_BODY_DEADLINE_FAILURE)) }
      : {},
  );
  return new Response(body, { headers: { "Cache-Control": NO_STORE_CACHE_CONTROL } });
}

function runWithWorkUnit(
  fn: () => Promise<Response>,
  options?: { cacheComponents?: boolean; route?: string | (() => string) },
): Promise<Response> {
  if (process.env.VINEXT_PRERENDER === "1" || isRouteCacheabilityProbe()) {
    if (options?.cacheComponents !== true) {
      return workUnitAsyncStorage.run({ type: "prerender-legacy" }, fn);
    }
    return runWithPrerenderWorkUnitOwner(fn, options);
  }
  if (options?.cacheComponents === true) {
    return workUnitAsyncStorage.run({ type: "request" }, fn);
  }
  return fn();
}

async function runWithPrerenderWorkUnitOwner(
  fn: () => Promise<Response>,
  options?: { route?: string | (() => string) },
): Promise<Response> {
  const controller = new AbortController();
  const route = typeof options?.route === "function" ? options.route() : options?.route;
  let signalBailout!: (expression: string, onBailout?: (ended: boolean) => void) => void;
  let onBailoutWon: ((ended: boolean) => void) | undefined;
  let bailoutSignaled = false;
  // Set when a Route Handler answers after a request API read already
  // signaled the bailout: it completed despite the read, so the bailout waits
  // for the response it is still building (a probe for its deadline at most).
  let answeredAfterBailout = false;
  // Set once a Route Handler answered: a request API read after that, such as
  // its body's while the handler completes it, can't end the prerender.
  let answered = false;
  // Set once the route answers with an error, even after a Response whose
  // body then failed.
  let answeringError = false;
  const markPrerenderAnswer = (answer: "response" | "error") => {
    if (answer === "error" && !answeringError) {
      answeringError = true;
      // The render resolves once its 500 is built.
      holdForErrorAnswer(render);
    }
    if (answered) return;
    answered = true;
    if (!bailoutSignaled) return;
    answeredAfterBailout = true;
    // The read still counts if the Response turns out unfinished. An error
    // the handler threw is answered with its own status instead.
    if (answer === "response") onBailoutWon?.(false);
    onBailoutWon = undefined;
    holdPrerenderBailout(render);
  };
  // Set once the owner hands back a response that isn't a failure.
  let lateReadsRecordDynamic = false;
  // Work the render holds a bailout for, such as a Route Handler reporting
  // the error it answers with a 500.
  const bailoutHolds = new Set<Promise<unknown>>();
  const holdPrerenderBailout = (settled: Promise<unknown>) => {
    const held: Promise<void> = settled.then(
      () => void bailoutHolds.delete(held),
      () => void bailoutHolds.delete(held),
    );
    bailoutHolds.add(held);
  };
  // Route Handler errors still being answered: the render is building a 500,
  // so a deadline that comes first fails the probe.
  let pendingErrorAnswers = 0;
  const holdForErrorAnswer = (settled: Promise<unknown>) => {
    pendingErrorAnswers += 1;
    const settle = () => void (pendingErrorAnswers -= 1);
    void settled.then(settle, settle);
    holdPrerenderBailout(settled);
  };
  const waitForBailoutHolds = async () => {
    while (bailoutHolds.size > 0) await Promise.all(bailoutHolds);
  };
  const bailout = new Promise<{ kind: "bailout" }>((resolve) => {
    // A task later, so an error the render already has under way (such as a
    // sibling rejection next to the request API in a `Promise.all`) still
    // fails the render first, as it fails Next.js's prerender.
    signalBailout = (_expression, onBailout) => {
      // A read after the owner handed back a whole response, from a body that
      // still streams (such as a Route Handler's past its bounded completion),
      // or after a Route Handler answered despite an earlier read, can't end
      // the prerender any more. The read stays suspended, and a probe records
      // the route dynamic, which it reports once the body's read reaches its
      // deadline.
      if (lateReadsRecordDynamic || answered) {
        onBailout?.(false);
        return;
      }
      if (bailoutSignaled) return;
      bailoutSignaled = true;
      onBailoutWon = onBailout;
      setTimeout(() => void waitForBailoutHolds().then(() => resolve({ kind: "bailout" })), 0);
    };
  });
  let signalError!: (error: Error) => void;
  let failedWith: { kind: "error"; error: Error } | undefined;
  const failure = new Promise<{ kind: "error"; error: Error }>((resolve) => {
    signalError = (error) => {
      failedWith ??= { kind: "error", error };
      resolve(failedWith);
    };
  });
  // `"use cache"` calls that can time out and haven't settled yet, from the
  // start of their lookup.
  const pendingReads = new Set<Promise<void>>();
  const trackPrerenderCacheRead = (settled: Promise<void>) => {
    pendingReads.add(settled);
    void settled.then(() => pendingReads.delete(settled));
  };
  // The reads of calls whose key is built, for `prerenderCacheInputReady`.
  // Ported from Next.js: `inputReady()` and `noMorePendingCaches()` in
  // packages/next/src/server/app-render/cache-signal.ts.
  let pendingLookups = 0;
  const inputReadyListeners: Array<() => void> = [];
  let inputCheckPending = false;
  const checkInputReady = () => {
    if (inputCheckPending) return;
    inputCheckPending = true;
    queueMicrotask(() =>
      nextTick(() => {
        inputCheckPending = false;
        if (pendingLookups !== 0) return;
        for (const listener of inputReadyListeners.splice(0)) listener();
      }),
    );
  };
  const trackPrerenderCacheLookup = (settled: Promise<void>) => {
    pendingLookups++;
    void settled.then(() => {
      pendingLookups--;
      if (pendingLookups === 0) checkInputReady();
    });
  };
  const prerenderCacheInputReady = () =>
    new Promise<void>((resolve) => {
      inputReadyListeners.push(resolve);
      if (pendingLookups === 0) checkInputReady();
    });
  const render = workUnitAsyncStorage.run(
    {
      type: "prerender",
      renderSignal: controller.signal,
      route,
      signalPrerenderBailout: signalBailout,
      signalPrerenderError: signalError,
      holdPrerenderBailout: holdForErrorAnswer,
      markPrerenderAnswer,
      trackPrerenderCacheRead,
      trackPrerenderCacheLookup,
      prerenderCacheInputReady,
    },
    fn,
  );
  // A probe waits for the whole render (see app-page-render.ts), so it stops
  // at its capture deadline: a Suspense child that never settles must not
  // hold it open.
  const probeDeadlineAt = isRouteCacheabilityProbe()
    ? getRouteCacheabilityCaptureOptions()?.captureDeadlineAt
    : undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline =
    probeDeadlineAt === undefined
      ? null
      : new Promise<{ kind: "deadline" }>((resolve) => {
          deadlineTimer = setTimeout(
            () => resolve({ kind: "deadline" }),
            Math.max(0, probeDeadlineAt - Date.now()),
          );
        });
  // Past the deadline, a probe waits one more task at most for a bailout,
  // which a render can hold (see `holdPrerenderBailout`).
  const lastTask = deadline?.then(
    () =>
      new Promise<{ kind: "deadline" }>((resolve) =>
        setTimeout(() => resolve({ kind: "deadline" }), 0),
      ),
  );
  const renderResponse = render.then((response) => ({ kind: "response" as const, response }));
  try {
    let result = await Promise.race([
      renderResponse,
      bailout,
      failure,
      ...(deadline ? [deadline] : []),
    ]);
    if (result.kind === "deadline" && !failedWith && bailoutSignaled) {
      // A request API read just before the deadline already ended the
      // prerender: its bailout only waits its task, and a render that answers
      // meanwhile still keeps its answer.
      result = await Promise.race([
        renderResponse,
        bailout,
        failure,
        ...(lastTask ? [lastTask] : []),
      ]);
    } else if (result.kind === "deadline" && failedWith) {
      result = failedWith;
    }
    if (result.kind === "response") {
      // Like Next.js, which awaits `cacheSignal.cacheReady()` before it
      // accepts a prerender, wait for the cache calls still running, such as
      // one the page started without awaiting it, even while its lookup runs:
      // one whose fill times out fails the page. Each fill settles by its
      // timeout at the latest. Like `cacheReady()`, which waits an immediate
      // and then a timer once no read is pending, a call started by the work
      // a settled one resumes, or by rendering React schedules with
      // `setImmediate`, still counts. A request API read meanwhile, such as by
      // work React schedules once the shell is out, still ends the prerender.
      // (An App page's prerender resolves its response only once its RSC
      // render is done, so its Server Components read request APIs before.)
      // A probe still stops at its deadline, even for a cache fill whose own
      // timeout is later.
      let deadlinePassed = false;
      const stopAtDeadline = deadline?.then(() => {
        deadlinePassed = true;
      });
      const stops = [failure, bailout, ...(stopAtDeadline ? [stopAtDeadline] : [])];
      while (!failedWith && !bailoutSignaled && !deadlinePassed) {
        if (pendingReads.size > 0) {
          await Promise.race([Promise.all(pendingReads), ...stops]);
          continue;
        }
        await Promise.race([waitForImmediateThenTimer(), ...stops]);
        if (pendingReads.size === 0) break;
      }
      // A render that already answered keeps it, as Next.js keeps a Route
      // Handler's response completed in its prerender task: a Route Handler
      // that answered despite a request API read (such as one that caught a
      // sibling rejection, `redirect()` or `notFound()`), or a redirect, an
      // access fallback or a server error. Neither the deadline nor the
      // bailout may hide it.
      const answered = answeredAfterBailout || result.response.status >= 300;
      if (deadlinePassed && !failedWith && !bailoutSignaled && !answered) {
        void result.response.body?.cancel().catch(() => {});
        return probeDeadlineResponse();
      }
      if (!failedWith && (!bailoutSignaled || answered)) {
        lateReadsRecordDynamic = !bailoutSignaled && result.response.status < 500;
        return result.response;
      }
      const response = result.response;
      void response.body?.cancel().catch(() => {});
      // A bailout waits its task, so a render error under way still wins.
      result =
        failedWith ?? (await Promise.race([bailout, failure, ...(lastTask ? [lastTask] : [])]));
    }

    if (result.kind === "deadline") {
      void render.then((response) => response.body?.cancel()).catch(() => {});
      return probeDeadlineResponse(pendingErrorAnswers > 0);
    }

    if (result.kind === "error") {
      // Like Next.js, which throws `workStore.invalidDynamicUsageError` once
      // the prerender settles, the page fails even if user code caught the
      // error. The render is abandoned as on a bailout.
      void render.then((response) => response.body?.cancel()).catch(() => {});
      console.error(result.error);
      const headers = new Headers({ "Cache-Control": NO_STORE_CACHE_CONTROL });
      if (process.env.VINEXT_PRERENDER === "1") {
        headers.set(VINEXT_PRERENDER_RENDER_ERROR_HEADER, "1");
      }
      return new Response("Internal Server Error", { status: 500, headers });
    }

    onBailoutWon?.(true);
    // The suspended render is deliberately abandoned. It must remain pending
    // so user try/catch blocks cannot execute a probe-only fallback. If another
    // renderer branch happens to settle, dispose its body without extending
    // the request lifetime.
    void render.then((response) => response.body?.cancel()).catch(() => {});
    const headers = new Headers({ "Cache-Control": NO_STORE_CACHE_CONTROL });
    // The build reads a metadata route's dynamic usage from its cacheLife
    // header, not Cache-Control, so a bailout must not store the empty body.
    if (process.env.VINEXT_PRERENDER === "1") {
      applyPrerenderCacheLifeHeader(headers, { revalidate: 0 });
    }
    return new Response(null, { headers });
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    controller.abort();
  }
}

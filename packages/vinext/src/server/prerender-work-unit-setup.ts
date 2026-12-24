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
} from "vinext/shims/cacheability-classification";
import { NO_STORE_CACHE_CONTROL } from "./cache-control.js";
import {
  CACHEABILITY_ADMISSION_RESPONSE_BODY_LIMIT,
  CACHEABILITY_PROBE_TIMEOUT_MS,
} from "./cacheability-limits.js";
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
 * Reads `body` until it ends ("complete"), `stop` settles or `shouldStop()`
 * turns true ("stopped"), or it passes `limit` bytes, the deadline or errors
 * ("incomplete"). Flags and the clock are checked on every chunk, so a body
 * that is always ready can't starve the timers.
 */
async function drainBody(
  body: ReadableStream<Uint8Array>,
  options: { deadlineAt: number; limit: number; shouldStop: () => boolean; stop: Promise<unknown> },
): Promise<"complete" | "incomplete" | "stopped"> {
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"incomplete">((resolve) => {
    timer = setTimeout(() => resolve("incomplete"), Math.max(0, options.deadlineAt - Date.now()));
  });
  const stopped = options.stop.then(() => "stopped" as const);
  let bytes = 0;
  try {
    while (true) {
      if (options.shouldStop()) return "stopped";
      if (bytes > options.limit || Date.now() >= options.deadlineAt) return "incomplete";
      const next = await Promise.race([reader.read(), stopped, deadline]);
      if (typeof next === "string") return next;
      if (next.done) return "complete";
      bytes += next.value.byteLength;
    }
  } catch {
    // The response's own branch of the stream carries the same error to its
    // consumer, which handles it as without this read.
    return "incomplete";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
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
  let signalBailout!: (expression: string, onBailout?: () => void) => boolean;
  let onBailoutWon: (() => void) | undefined;
  let bailoutSignaled = false;
  // Set when the response is handed back before its body was read to the end.
  let unobservedBody = false;
  const bailout = new Promise<{ kind: "bailout" }>((resolve) => {
    // A task later, so an error the render already has under way (such as a
    // sibling rejection next to the request API in a `Promise.all`) still
    // fails the render first, as it fails Next.js's prerender.
    signalBailout = (_expression, onBailout) => {
      if (unobservedBody) return false;
      if (bailoutSignaled) return true;
      bailoutSignaled = true;
      onBailoutWon = onBailout;
      setTimeout(() => resolve({ kind: "bailout" }), 0);
      return true;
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
      trackPrerenderCacheRead,
      trackPrerenderCacheLookup,
      prerenderCacheInputReady,
    },
    fn,
  );
  try {
    let result = await Promise.race([
      render.then((response) => ({ kind: "response" as const, response })),
      bailout,
      failure,
    ]);
    if (result.kind === "response") {
      // A response resolves once its body starts streaming, while the render
      // goes on, such as in a Suspense child that streams after the shell.
      // Like Next.js, which prerenders a whole page and buffers a route
      // handler's body inside its prerender store (app-route/module.ts), read
      // the body before handing the response back, so a request API read in it
      // still ends the prerender. The read goes through a clone, so the
      // response keeps its identity and its own branch of the body, which
      // holds what was read. Like a route handler's completion, it reads at
      // most 16 MiB within the probe's capture deadline (or the probe timeout
      // at build); a request API read past that fails the render instead.
      const replay = result.response.body ? result.response.clone().body : null;
      const drained = replay
        ? await drainBody(replay, {
            deadlineAt:
              getRouteCacheabilityCaptureOptions()?.captureDeadlineAt ??
              Date.now() + CACHEABILITY_PROBE_TIMEOUT_MS,
            limit: CACHEABILITY_ADMISSION_RESPONSE_BODY_LIMIT,
            shouldStop: () => failedWith !== undefined || bailoutSignaled,
            stop: Promise.race([failure, bailout]),
          })
        : "complete";
      // Like Next.js, which awaits `cacheSignal.cacheReady()` before it
      // accepts a prerender, wait for the cache calls still running, such as
      // one the page started without awaiting it, even while its lookup runs:
      // one whose fill times out fails the page. Each fill settles by its
      // timeout at the latest. Like `cacheReady()`, which waits an immediate
      // and then a timer once no read is pending, a call started by the work
      // a settled one resumes, or by rendering React schedules with
      // `setImmediate`, still counts.
      while (!failedWith && !bailoutSignaled) {
        if (pendingReads.size > 0) {
          await Promise.race([Promise.all(pendingReads), failure, bailout]);
          continue;
        }
        await Promise.race([waitForImmediateThenTimer(), failure, bailout]);
        if (pendingReads.size === 0) break;
      }
      if (!failedWith && !bailoutSignaled) {
        unobservedBody = drained === "incomplete";
        return result.response;
      }
      const response = result.response;
      void response.body?.cancel().catch(() => {});
      // A bailout waits its task, so a render error under way still wins.
      result = failedWith ?? (await Promise.race([bailout, failure]));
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

    onBailoutWon?.();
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
    controller.abort();
  }
}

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
import { isRouteCacheabilityProbe } from "vinext/shims/cacheability-classification";
import {
  disposePrerenderStaticShellOwner,
  runWithPrerenderStaticShellOwner,
  type PrerenderStaticShellOwner,
} from "vinext/shims/prerender-static-shell";
import { NO_STORE_CACHE_CONTROL } from "./cache-control.js";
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
  let signalBailout!: (expression: string) => void;
  const bailout = new Promise<{ kind: "bailout" }>((resolve) => {
    signalBailout = () => resolve({ kind: "bailout" });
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
  // The build's own page renders validate their static shell. A cacheability
  // probe only classifies the route.
  let failStaticShell: (error: Error) => void = () => {};
  const staticShellFailure = new Promise<{ kind: "static-shell-error"; error: Error }>(
    (resolve) => {
      failStaticShell = (error) => resolve({ kind: "static-shell-error", error });
    },
  );
  const staticShellOwner: PrerenderStaticShellOwner | null =
    process.env.VINEXT_PRERENDER === "1" && !isRouteCacheabilityProbe()
      ? { render: null, fail: (error) => failStaticShell(error) }
      : null;
  const runRender = () =>
    workUnitAsyncStorage.run(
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
  const render = staticShellOwner
    ? runWithPrerenderStaticShellOwner(staticShellOwner, runRender)
    : runRender();
  try {
    let result = await Promise.race([
      render.then((response) => ({ kind: "response" as const, response })),
      bailout,
      failure,
      staticShellFailure,
    ]);
    if (result.kind === "response") {
      // Like Next.js, which awaits `cacheSignal.cacheReady()` before it
      // accepts a prerender, wait for the cache calls still running, such as
      // one the page started without awaiting it, even while its lookup runs:
      // one whose fill times out fails the page. Each fill settles by its
      // timeout at the latest. Like `cacheReady()`, which waits an immediate
      // and then a timer once no read is pending, a call started by the work
      // a settled one resumes, or by rendering React schedules with
      // `setImmediate`, still counts.
      while (!failedWith) {
        if (pendingReads.size > 0) {
          await Promise.race([Promise.all(pendingReads), failure]);
          continue;
        }
        await Promise.race([waitForImmediateThenTimer(), failure]);
        if (pendingReads.size === 0) break;
      }
      if (!failedWith) return result.response;
      const response = result.response;
      void response.body?.cancel().catch(() => {});
      result = failedWith;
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

    if (result.kind === "static-shell-error") {
      // Like Next.js's build, the route's error is logged and fails the build.
      void render.then((response) => response.body?.cancel()).catch(() => {});
      console.error(result.error.message);
      return new Response(null, {
        status: 500,
        headers: {
          "Cache-Control": NO_STORE_CACHE_CONTROL,
          [VINEXT_PRERENDER_RENDER_ERROR_HEADER]: "1",
        },
      });
    }

    // The suspended render is deliberately abandoned. It must remain pending
    // so user try/catch blocks cannot execute a probe-only fallback. If another
    // renderer branch happens to settle, dispose its body without extending
    // the request lifetime.
    void render.then((response) => response.body?.cancel()).catch(() => {});
    return new Response(null, {
      headers: { "Cache-Control": NO_STORE_CACHE_CONTROL },
    });
  } finally {
    if (staticShellOwner) disposePrerenderStaticShellOwner(staticShellOwner);
    // Settle the race's losing branch so it doesn't keep this request's async
    // context reachable (see runWithConnectionProbe in shims/headers.ts).
    failStaticShell(new Error("The prerender already answered."));
    controller.abort();
  }
}

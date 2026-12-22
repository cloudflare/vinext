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
      },
      fn,
    );
  const render = staticShellOwner
    ? runWithPrerenderStaticShellOwner(staticShellOwner, runRender)
    : runRender();
  try {
    const result = await Promise.race([
      render.then((response) => ({ kind: "response" as const, response })),
      bailout,
      staticShellFailure,
    ]);
    if (result.kind === "response") {
      return result.response;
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

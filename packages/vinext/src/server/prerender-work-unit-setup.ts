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
import { NO_STORE_CACHE_CONTROL } from "./cache-control.js";
import { applyPrerenderCacheLifeHeader } from "./prerender-cache-life-header.js";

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
    // A task later, so an error the render already has under way (such as a
    // sibling rejection next to the request API in a `Promise.all`) still
    // fails the render first, as it fails Next.js's prerender.
    signalBailout = () => {
      setTimeout(() => resolve({ kind: "bailout" }), 0);
    };
  });
  const render = workUnitAsyncStorage.run(
    {
      type: "prerender",
      renderSignal: controller.signal,
      route,
      signalPrerenderBailout: signalBailout,
    },
    fn,
  );
  try {
    const result = await Promise.race([
      render.then((response) => ({ kind: "response" as const, response })),
      bailout,
    ]);
    if (result.kind === "response") {
      return result.response;
    }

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

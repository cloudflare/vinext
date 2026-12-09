/**
 * Request ExecutionContext — AsyncLocalStorage-backed accessor.
 *
 * Makes the Cloudflare Workers `ExecutionContext` (which provides
 * `waitUntil`) available to any code on the call stack during a request
 * without requiring it to be threaded through every function signature.
 *
 * Usage:
 *
 *   // In the worker entry, wrap the handler:
 *   import { runWithExecutionContext } from "vinext/shims/request-context";
 *   export default {
 *     fetch(request, env, ctx) {
 *       return runWithExecutionContext(ctx, () => handler.fetch(request, env, ctx));
 *     }
 *   };
 *
 *   // Anywhere downstream:
 *   import { getRequestExecutionContext } from "vinext/shims/request-context";
 *   const ctx = getRequestExecutionContext(); // null on Node.js dev
 *   ctx?.waitUntil(somePromise);
 */

import { getOrCreateAls } from "./internal/als-registry.js";
import {
  isInsideUnifiedScope,
  getRequestContext,
  runWithUnifiedStateMutation,
} from "./unified-request-context.js";

// ---------------------------------------------------------------------------
// ExecutionContext interface
// ---------------------------------------------------------------------------

/**
 * Minimal structural ExecutionContext interface, kept free of any host-runtime
 * dependency.
 */
export type ExecutionContextLike = {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
  /** Host runtime executing the current request. */
  hostRuntime?: "node" | "worker";
  /**
   * Set by the Node production server. A Pages API handler that outlives its
   * response is not registered with waitUntil, so, as in `next start`, a
   * graceful shutdown does not wait for it.
   */
  skipsPagesApiHandlerWaitUntil?: boolean;
  /**
   * Optional host-provided cache handle that some runtimes expose on the
   * execution context. Typed as `unknown` to keep this module runtime-agnostic;
   * CDN cache adapters that know the concrete shape narrow it themselves.
   */
  cache?: unknown;
  /** Server-owned origin for credential-bearing Pages revalidation loopbacks. */
  trustedRevalidateOrigin?: string;
  /**
   * Node production server signal that aborts when the client disconnects
   * before the response finishes. Its Request only follows this signal, so the
   * App RSC handler takes it from here (UnifiedRequestContext.requestSignal).
   */
  requestSignal?: AbortSignal;
  /**
   * Server-owned origin middleware runs against. Set by the Node production
   * server and by entries that srvx serves on Node (Nitro's Node presets,
   * @vitejs/plugin-rsc's dev and preview handlers), whose request URL comes
   * from the client's Host header. Without it
   * middleware uses the request URL's origin, which Workers can trust because
   * the platform routes by hostname.
   */
  middlewareOrigin?: string;
  /** Worker-owned in-process dispatcher for authenticated Pages revalidation. */
  dispatchPagesRevalidate?: (request: Request) => Promise<Response>;
  /** Marks a request currently executing through the internal revalidation dispatcher. */
  isInternalPagesRevalidation?: boolean;
  /** Marks a build-secret-authorized Worker request that may run prerender discovery hooks. */
  isPrerenderPathDiscovery?: boolean;
  /**
   * Installed only by the prerender server: this request renders a filesystem
   * path for the build. Like Next.js static generation, it runs no middleware;
   * middleware decides at request time which URL serves the prerendered page.
   */
  isBuildPrerender?: boolean;
  /** Marks an adapter-invoked regeneration of an entry stored for this build. */
  isStoredEntryRegeneration?: boolean;
  /**
   * Installed only by the prerender server: records the page's special error
   * that escaped the shell, with the headers to store, for the build.
   */
  recordPrerenderSpecialError?: (marker: PrerenderSpecialErrorMarker) => void;
};

export type PrerenderSpecialErrorMarker = {
  headers: Record<string, string>;
  status: number;
};

// ---------------------------------------------------------------------------
// ALS setup — stored on globalThis so all Vite environments (RSC/SSR/client)
// share the same instance and see the same per-request context.
// ---------------------------------------------------------------------------

const _als = getOrCreateAls<ExecutionContextLike | null>("vinext.requestContext.als");

/** The Worker's bindings and the incoming request's `cf`, for the current request. */
export type CloudflarePlatformLike = { env: unknown; cf: unknown };

// Separate from the ExecutionContext store: vinext rewraps the context it
// threads through a request (prerender discovery, probes), but the bindings
// and `cf` are the Worker's and the client request's, fixed for the request.
const _platformAls = getOrCreateAls<CloudflarePlatformLike | null>(
  "vinext.requestContext.cloudflarePlatform.als",
);
const OPEN_NEXT_CLOUDFLARE_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");
let openNextCloudflareContextFallback: unknown;

function installOpenNextCloudflareContextBridge(): void {
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    OPEN_NEXT_CLOUDFLARE_CONTEXT_SYMBOL,
  );
  if (descriptor && !descriptor.configurable) return;
  openNextCloudflareContextFallback =
    descriptor && "value" in descriptor ? descriptor.value : descriptor?.get?.call(globalThis);

  Object.defineProperty(globalThis, OPEN_NEXT_CLOUDFLARE_CONTEXT_SYMBOL, {
    configurable: true,
    get() {
      const ctx = getRequestExecutionContext();
      if (!ctx) return openNextCloudflareContextFallback;
      // OpenNext's shape (@opennextjs/cloudflare, src/api/cloudflare-context.ts,
      // `CloudflareContext`): the bindings, the request's `cf` and the
      // ExecutionContext. On a Node host there are no bindings. `cf` stays an
      // accessor: a staged response keeps out of the shared cache only once
      // the application reads the client's `cf` (see worker-cloudflare-platform.ts).
      const platform = getCloudflarePlatform();
      if (!platform) return { ctx };
      return {
        env: platform.env,
        get cf() {
          return platform.cf;
        },
        ctx,
      };
    },
    set(value: unknown) {
      openNextCloudflareContextFallback = value;
    },
  });
}

installOpenNextCloudflareContextBridge();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Run `fn` with the given `ExecutionContext` available via
 * `getRequestExecutionContext()` for the duration of the call (including
 * all async continuations, such as RSC streaming).
 *
 * Call this at the top of your Worker's `fetch` handler, wrapping the
 * delegation to vinext so the context propagates through the entire
 * request pipeline.
 */
export function runWithExecutionContext<T>(
  ctx: ExecutionContextLike,
  fn: () => Promise<T>,
): Promise<T>;
export function runWithExecutionContext<T>(
  ctx: ExecutionContextLike,
  fn: () => T | Promise<T>,
): T | Promise<T>;
export function runWithExecutionContext<T>(
  ctx: ExecutionContextLike,
  fn: () => T | Promise<T>,
): T | Promise<T> {
  if (isInsideUnifiedScope()) {
    return runWithUnifiedStateMutation((uCtx) => {
      uCtx.executionContext = ctx;
    }, fn);
  }
  return _als.run(ctx, fn);
}

/**
 * Run `fn` with the Worker's bindings and the request's `cf` available via
 * `getCloudflarePlatform()`. The Worker entries call it with the arguments
 * of their `fetch` handler.
 */
export function runWithCloudflarePlatform<T>(platform: CloudflarePlatformLike, fn: () => T): T {
  return _platformAls.run(platform, fn);
}

/** The Worker's bindings and the request's `cf`, or `null` outside a Worker request. */
export function getCloudflarePlatform(): CloudflarePlatformLike | null {
  return _platformAls.getStore() ?? null;
}

/**
 * Get the `ExecutionContext` for the current request, or `null` when called
 * outside a `runWithExecutionContext()` scope (e.g. on Node.js dev server).
 *
 * Use `ctx?.waitUntil(promise)` to schedule background work that must
 * complete before the Worker isolate is torn down.
 */
export function getRequestExecutionContext(): ExecutionContextLike | null {
  const ctx = isInsideUnifiedScope()
    ? getRequestContext().executionContext
    : // getStore() returns undefined when called outside an ALS scope;
      // normalise to null for a consistent return type.
      (_als.getStore() ?? null);
  return ctx ?? getBuiltinRequestExecutionContext();
}

const NEXT_REQUEST_CONTEXT_SYMBOL = Symbol.for("@next/request-context");

type NextBuiltinRequestContext = { get(): { waitUntil?: unknown } | undefined };

/**
 * The `waitUntil` a host provides through Next.js's builtin request context,
 * for a request that reached the handler without an ExecutionContext: an
 * embedding that calls a built handler itself. Next.js takes `waitUntil` from
 * `globalThis[Symbol.for("@next/request-context")].get()` before anything
 * else (server/base-server.ts getWaitUntil; server/web/adapter.ts, v16.2.7),
 * so a host that owns the request's lifetime can settle its background work
 * (ISR writes, segment-data collection, after()) before it tears the build
 * down. Without one, that work runs detached, as in Next.js.
 */
function getBuiltinRequestExecutionContext(): ExecutionContextLike | null {
  const provider = Reflect.get(globalThis, NEXT_REQUEST_CONTEXT_SYMBOL) as
    | NextBuiltinRequestContext
    | undefined;
  if (typeof provider?.get !== "function") return null;
  const builtin = provider.get();
  const waitUntil = builtin?.waitUntil;
  if (typeof waitUntil !== "function") return null;
  return {
    waitUntil(promise: Promise<unknown>) {
      Reflect.apply(waitUntil, builtin, [promise]);
    },
  };
}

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
import type { PrerenderRouteParamsPayload } from "../server/prerender-route-params.js";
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
  /** Marks an adapter-invoked regeneration of an entry stored for this build. */
  isStoredEntryRegeneration?: boolean;
  /**
   * Set only by the prerender server and by the Pages and App response stages:
   * the page and params the build's prerender names for a getStaticPaths path,
   * verified against the build's prerender secret before its header was
   * stripped.
   */
  prerenderRouteParams?: PrerenderRouteParamsPayload;
  /**
   * Set only by the prerender server, on a request carrying the build's
   * prerender secret, and by the App response stage, on a full request whose
   * prerender state the request stage authenticated. Like Next.js's export
   * worker, the build renders the page itself, so userland middleware does not
   * run for it.
   */
  isBuildPrerender?: boolean;
  /**
   * Installed only by the prerender server: records the page's special error
   * that escaped the shell, with the headers to store, for the build.
   */
  recordPrerenderSpecialError?: (marker: PrerenderSpecialErrorMarker) => void;
  /**
   * Installed only by the prerender server: records the Cache Components Route
   * Handler response the server would store, with its lifetime and tags, for
   * the build.
   */
  recordPrerenderRouteHandler?: (marker: PrerenderRouteHandlerMarker) => void;
  /**
   * Installed only by the prerender server: records that a Cache Components
   * Route Handler threw within the task, which fails Next.js's build
   * (`exportAppRoute` rethrows all but dynamic-usage errors).
   */
  recordPrerenderRouteHandlerError?: () => void;
};

export type PrerenderSpecialErrorMarker = {
  headers: Record<string, string>;
  status: number;
};

export type PrerenderRouteHandlerMarker = {
  /** The headers its APP_ROUTE cache value stores. */
  headers: Record<string, string | string[]>;
  status: number;
  /** Finite revalidate seconds; absent for `revalidate: false`. */
  revalidate?: number;
  expire?: number;
  /** The tags the handler collected, without the route's implicit ones. */
  tags: string[];
};

// ---------------------------------------------------------------------------
// ALS setup — stored on globalThis so all Vite environments (RSC/SSR/client)
// share the same instance and see the same per-request context.
// ---------------------------------------------------------------------------

const _als = getOrCreateAls<ExecutionContextLike | null>("vinext.requestContext.als");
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
      return ctx ? { ctx } : openNextCloudflareContextFallback;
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
 * Get the `ExecutionContext` for the current request, or `null` when called
 * outside a `runWithExecutionContext()` scope (e.g. on Node.js dev server).
 *
 * Use `ctx?.waitUntil(promise)` to schedule background work that must
 * complete before the Worker isolate is torn down.
 */
export function getRequestExecutionContext(): ExecutionContextLike | null {
  if (isInsideUnifiedScope()) {
    return getRequestContext().executionContext;
  }
  // getStore() returns undefined when called outside an ALS scope;
  // normalise to null for a consistent return type.
  return _als.getStore() ?? null;
}

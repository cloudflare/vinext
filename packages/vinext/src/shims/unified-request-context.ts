/**
 * Unified per-request context backed by a single AsyncLocalStorage.
 *
 * Consolidates the 5–6 nested ALS scopes that previously wrapped every
 * App Router request (headers, navigation, cache-state, private-cache,
 * fetch-cache, execution-context) into one flat store.
 *
 * Each shim module checks `isInsideUnifiedScope()` and reads its sub-fields
 * from the unified store, falling back to its own standalone ALS when
 * outside (SSR environment, Pages Router, tests).
 */

import type { AsyncLocalStorage } from "node:async_hooks";
import { getOrCreateAls } from "./internal/als-registry.js";
import {
  isFullyBufferedBody,
  markFullyBufferedBody,
  preserveFullyBufferedBodyMetadata,
} from "../server/fully-buffered-response.js";
import { deferUntilStreamConsumed } from "../server/defer-until-stream-consumed.js";

import type {
  CacheState,
  ExecutionContextLike,
  FetchCacheState,
  HeadState,
  I18nState,
  NavigationState,
  PrivateCacheState,
  RouterState,
  RootParamsState,
  VinextHeadersShimState,
} from "./request-state-types.js";
import type { FetchDedupeEntry } from "./fetch-cache-state.js";

export { markFullyBufferedBody, preserveFullyBufferedBodyMetadata };

// ---------------------------------------------------------------------------
// Unified context shape
// ---------------------------------------------------------------------------

/**
 * Flat union of all per-request state previously spread across
 * VinextHeadersShimState, NavigationState, CacheState, PrivateCacheState,
 * FetchCacheState, and ExecutionContextLike.
 *
 * Each field group is documented with its source shim module.
 */
export type UnifiedRequestContext = {
  // ── request-context.ts ─────────────────────────────────────────────
  /** Cloudflare Workers ExecutionContext, or null on Node.js dev. */
  executionContext: ExecutionContextLike | null;
  /**
   * The host's client-connection signal for the incoming request, before any
   * clone follows it. Null for requests vinext creates itself (regeneration).
   */
  requestSignal: AbortSignal | null;

  // ── cache-for-request.ts ──────────────────────────────────────────
  /** Per-request cache for cacheForRequest(). Keyed by factory function reference. */
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  requestCache: WeakMap<(...args: any[]) => any, unknown>;

  // ── server/app-page-route-head-ref.ts ─────────────────────────────
  /** The page heads this request's route trees render, by the id in their props. */
  appPageRouteHeads: Map<string, () => unknown>;

  // ── next/server after() ───────────────────────────────────────────
  /** Shared lifecycle state for work deferred until the response closes. */
  afterContext: AfterRequestContext;

  // ── headers.ts ────────────────────────────────────────────────────
  /**
   * Draft-mode state of the headers context this request last cleared. The
   * render can outlive its headers context (cleared once the response body
   * closes), and so do after() callbacks; cache bypasses keep reading this.
   */
  draftModeAtHeadersClear: boolean;
} & VinextHeadersShimState &
  I18nState &
  NavigationState &
  CacheState &
  PrivateCacheState &
  FetchCacheState &
  RouterState &
  HeadState &
  RootParamsState;

export type AfterRequestContext = {
  callbacks: Array<() => unknown>;
  responseClosed: boolean;
  pendingCallbacks: number;
  pendingPromises: number;
  completion: Promise<void> | null;
  resolveCompletion: (() => void) | null;
  /** Where promise-form `after()` work goes instead of the request's `waitUntil`. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Reports a failed `after()` task, besides logging it. */
  onTaskError?: (error: unknown) => void;
  /** Discards `after()` callbacks registered from now on. */
  cancelled?: boolean;
  /**
   * The fetch dedupe maps this request's renders used, including those of
   * nested scopes, released once the response closes. `null` once released:
   * fetches from then on are not memoized.
   */
  fetchDedupeMaps?: Set<Map<string, FetchDedupeEntry[]>> | null;
};

// ---------------------------------------------------------------------------
// ALS setup — stored on globalThis via Symbol.for so all Vite environments
// (RSC/SSR/client) share the same instance.
// ---------------------------------------------------------------------------

const _REQUEST_CONTEXT_ALS_KEY = Symbol.for("vinext.requestContext.als");
const _g = globalThis as unknown as Record<PropertyKey, unknown>;
const _als = getOrCreateAls<UnifiedRequestContext>("vinext.unifiedRequestContext.als");

function _getInheritedExecutionContext(): ExecutionContextLike | null {
  const unifiedStore = _als.getStore();
  if (unifiedStore) return unifiedStore.executionContext;

  const executionContextAls = _g[_REQUEST_CONTEXT_ALS_KEY] as
    | AsyncLocalStorage<ExecutionContextLike | null>
    | undefined;
  return executionContextAls?.getStore() ?? null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Create a fresh `UnifiedRequestContext` with defaults for all fields.
 * Pass partial overrides for the fields you need to pre-populate.
 */
export function createRequestContext(opts?: Partial<UnifiedRequestContext>): UnifiedRequestContext {
  return {
    headersContext: null,
    actionRevalidationKind: 0,
    isOnDemandRevalidate: false,
    pendingCdnTagInvalidations: [],
    pendingRevalidatedTags: new Set<string>(),
    pendingRevalidations: new Set<Promise<void>>(),
    dynamicUsageDetected: false,
    // Seed from a pre-populated dynamicUsageDetected, since `...opts` below only
    // overrides the flag; an explicitly passed latch still wins.
    renderDynamicLatch: { dynamic: opts?.dynamicUsageDetected === true, listeners: new Set() },
    renderRequestApiUsage: new Set(),
    connectionProbe: null,
    invalidDynamicUsageError: null,
    pendingSetCookies: [],
    draftModeCookieHeader: null,
    phase: "render",
    routePattern: null,
    i18nContext: null,
    serverContext: null,
    serverInsertedHTMLCallbacks: [],
    requestScopedCacheLife: null,
    cacheRevalidationMode: null,
    _privateCache: null,
    currentRequestTags: [],
    currentFetchSoftTags: [],
    currentFetchCacheMode: null,
    currentFetchRevalidate: null,
    currentForceDynamicFetchDefault: false,
    isDraftMode: false,
    dynamicFetchUrls: new Set<string>(),
    uncachedFetchUrls: new Set<string>(),
    isFetchDedupeActive: false,
    pendingForegroundFetchRefreshes: new Map(),
    currentFetchDedupeEntries: new Map(),
    nextFetchId: 1,
    executionContext: _getInheritedExecutionContext(), // inherits from standalone ALS if present
    requestSignal: null,
    requestCache: new WeakMap(),
    appPageRouteHeads: new Map(),
    draftModeAtHeadersClear: false,
    afterContext: {
      callbacks: [],
      responseClosed: false,
      pendingCallbacks: 0,
      pendingPromises: 0,
      completion: null,
      resolveCompletion: null,
    },
    ssrContext: null,
    ssrHeadChildren: [],
    documentInitialHead: [],
    rootParams: null,
    ...opts,
  };
}

function ensureAfterCompletion(ctx: UnifiedRequestContext): void {
  const state = ctx.afterContext;
  if (state.resolveCompletion && state.completion) return;

  let resolveCompletion!: () => void;
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });
  state.completion = completion;
  state.resolveCompletion = resolveCompletion;
  ctx.executionContext?.waitUntil(completion);
}

function finishAfterCallbacksIfIdle(ctx: UnifiedRequestContext): void {
  const state = ctx.afterContext;
  if (
    !state.responseClosed ||
    state.pendingCallbacks !== 0 ||
    state.callbacks.length !== 0 ||
    !state.resolveCompletion
  ) {
    return;
  }

  const resolveCompletion = state.resolveCompletion;
  state.resolveCompletion = null;
  resolveCompletion();
}

function startAfterCallback(ctx: UnifiedRequestContext, callback: () => unknown): void {
  const state = ctx.afterContext;
  ensureAfterCompletion(ctx);
  state.pendingCallbacks += 1;
  void Promise.resolve()
    .then(callback)
    .catch((error) => {
      console.error("[vinext] after() task failed:", error);
      state.onTaskError?.(error);
    })
    .finally(() => {
      state.pendingCallbacks -= 1;
      finishAfterCallbacksIfIdle(ctx);
    });
}

/** Queue a callback until response close, or start it immediately once closed. */
export function queueAfterCallback(ctx: UnifiedRequestContext, callback: () => unknown): void {
  if (ctx.afterContext.cancelled) return;
  ensureAfterCompletion(ctx);
  if (ctx.afterContext.responseClosed) {
    startAfterCallback(ctx, callback);
  } else {
    ctx.afterContext.callbacks.push(callback);
  }
}

/** Track promise-form after() work that can register a callback before settling. */
export function trackAfterPromise<T>(ctx: UnifiedRequestContext, promise: Promise<T>): Promise<T> {
  ctx.afterContext.pendingPromises += 1;
  return promise.finally(() => {
    ctx.afterContext.pendingPromises -= 1;
  });
}

/** Bind a callback to every AsyncLocalStorage context active at registration. */
export function bindRequestContextSnapshot<T>(
  ctx: UnifiedRequestContext,
  callback: () => T,
): () => T {
  const constructor = _als.constructor as {
    snapshot?: () => <TResult>(callback: () => TResult) => TResult;
  };
  try {
    const runInSnapshot = constructor.snapshot?.();
    if (runInSnapshot) return () => runInSnapshot(callback);
  } catch {
    // Runtimes with partial AsyncLocalStorage implementations may not support snapshots.
  }
  return () => _als.run(ctx, callback);
}

/**
 * Drop the request's fetch dedupe entries once its response is done. Each entry
 * keeps an unread branch of a fetch response, and on workerd that branch's
 * stream holds the request's async context frame, whose storage holds this
 * context through a strong handle: left in place, the entries would keep the
 * context and its responses alive for the life of the isolate.
 */
function releaseFetchDedupeEntries(ctx: UnifiedRequestContext): void {
  const maps = ctx.afterContext.fetchDedupeMaps;
  ctx.afterContext.fetchDedupeMaps = null;
  if (!maps) return;
  for (const entriesByUrl of maps) {
    for (const entries of entriesByUrl.values()) {
      for (const entry of entries) {
        // Callers that joined before the release still share the response;
        // the last of them takes the kept branch (see dedupeFetch).
        if (entry.waiters > 0) continue;
        const body = entry.response?.body;
        if (body && !body.locked) body.cancel().catch(() => {});
        entry.response = null;
      }
    }
    entriesByUrl.clear();
  }
}

/**
 * Release function-form `after()` work once the response body has closed.
 * All queued callbacks start together, matching Next.js' unbounded PromiseQueue.
 */
export async function closeAfterResponse(ctx: UnifiedRequestContext): Promise<void> {
  const state = ctx.afterContext;
  if (!state.responseClosed) {
    state.responseClosed = true;
    releaseFetchDedupeEntries(ctx);
    const callbacks = state.callbacks.splice(0);
    for (const callback of callbacks) startAfterCallback(ctx, callback);
    finishAfterCallbacksIfIdle(ctx);
  }
  return state.completion ?? Promise.resolve();
}

/**
 * Whether this request has function-form `after()` work that still needs to
 * observe the response body closing.
 *
 * Promise-form `after(promise)` is included because its continuation can
 * register a function-form `after()` before the promise settles. Function-form
 * work needs the body's close observed because its contract is "run once the
 * response has been sent". `resolveCompletion` stays non-null for as long as
 * any callback is queued or in flight, so checking it alongside the explicit
 * counters keeps this correct on re-entry after callbacks have started.
 */
export function requiresResponseCloseTracking(ctx: UnifiedRequestContext): boolean {
  const state = ctx.afterContext;
  return (
    state.callbacks.length > 0 ||
    state.pendingCallbacks > 0 ||
    state.pendingPromises > 0 ||
    state.resolveCompletion !== null
  );
}

/**
 * Wrap a response so deferred `after()` callbacks start on stream completion
 * or cancellation. Skipped only when the body is marked fully buffered (see
 * `markFullyBufferedBody`) and nothing is currently registered — that lets
 * the runtime send it with an accurate `Content-Length` instead of chunked
 * transfer encoding.
 */
export function closeAfterResponseWithBody(
  response: Response,
  ctx: UnifiedRequestContext,
): Response {
  if (!response.body) {
    // Resolve the after-lifecycle now (a no-op if nothing is queued) so a
    // callback registered after this call returns doesn't wait forever on a
    // responseClosed flag nothing else will set.
    queueMicrotask(() => void closeAfterResponse(ctx));
    return response;
  }

  if (isFullyBufferedBody(response) && !requiresResponseCloseTracking(ctx)) {
    // The body is complete, so the render is done with its fetches.
    releaseFetchDedupeEntries(ctx);
    return response;
  }

  const body = deferUntilStreamConsumed(response.body, () => void closeAfterResponse(ctx));
  const wrapped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  (wrapped as { __vinextStreamedHtmlResponse?: boolean }).__vinextStreamedHtmlResponse = (
    response as { __vinextStreamedHtmlResponse?: boolean }
  ).__vinextStreamedHtmlResponse;
  (wrapped as { __vinextStreamedApiResponse?: boolean }).__vinextStreamedApiResponse = (
    response as { __vinextStreamedApiResponse?: boolean }
  ).__vinextStreamedApiResponse;
  return wrapped;
}

/**
 * Run `fn` within a unified request context scope.
 * All shim modules will read/write their state from `ctx` for the
 * duration of the call, including async continuations.
 */
export function runWithRequestContext<T>(
  ctx: UnifiedRequestContext,
  fn: () => Promise<T>,
): Promise<T>;
export function runWithRequestContext<T>(
  ctx: UnifiedRequestContext,
  fn: () => T | Promise<T>,
): T | Promise<T>;
export function runWithRequestContext<T>(
  ctx: UnifiedRequestContext,
  fn: () => T | Promise<T>,
): T | Promise<T> {
  return _als.run(ctx, fn);
}

/**
 * Return the state's render dynamic latch. A state created before an HMR update
 * (a unified context, or the headers shim's fallback state, which persists on
 * globalThis) may predate the latch, so create it on first access, starting it
 * latched if the state has already recorded dynamic usage so that usage isn't
 * lost. Scopes cloned from a state must call this on the parent first so the
 * child shares the latch.
 *
 * @internal
 */
export function ensureRenderDynamicLatch(
  state: Pick<VinextHeadersShimState, "dynamicUsageDetected" | "renderDynamicLatch">,
): VinextHeadersShimState["renderDynamicLatch"] {
  return (state.renderDynamicLatch ??= {
    dynamic: state.dynamicUsageDetected,
    listeners: new Set(),
  });
}

/**
 * Run `fn` in a nested unified scope derived from the current request context.
 * Used by legacy runWith* wrappers to reset or override one sub-state while
 * preserving proper async isolation for continuations created inside `fn`.
 * The child scope is a shallow clone of the parent store, so untouched fields
 * keep sharing their existing references while overridden slices can be reset.
 *
 * @internal
 */
export function runWithUnifiedStateMutation<T>(
  mutate: (ctx: UnifiedRequestContext) => void,
  fn: () => Promise<T>,
): Promise<T>;
export function runWithUnifiedStateMutation<T>(
  mutate: (ctx: UnifiedRequestContext) => void,
  fn: () => T | Promise<T>,
): T | Promise<T>;
export function runWithUnifiedStateMutation<T>(
  mutate: (ctx: UnifiedRequestContext) => void,
  fn: () => T | Promise<T>,
): T | Promise<T> {
  const parentCtx = _als.getStore();
  if (!parentCtx) return fn();

  // A context created before an HMR update may predate the latch. Create it on
  // the parent so the child shares it instead of latching a copy of its own.
  ensureRenderDynamicLatch(parentCtx);
  const childCtx = { ...parentCtx };
  const detachable = _detachableScopes.get(parentCtx);
  const beforeMutate = detachable ? pickDetachedFields(childCtx) : null;
  // NOTE: This is a shallow clone. Object/array fields (afterContext, pendingSetCookies,
  // serverInsertedHTMLCallbacks, currentRequestTags, ssrHeadChildren,
  // pendingCdnTagInvalidations), Set
  // fields (renderRequestApiUsage, pendingRevalidatedTags, pendingRevalidations,
  // dynamicFetchUrls, uncachedFetchUrls),
  // Map fields (_privateCache, appPageRouteHeads),
  // requestCache WeakMap, and object fields (headersContext,
  // i18nContext, serverContext, ssrContext, executionContext,
  // requestScopedCacheLife, renderDynamicLatch) still share references with
  // the parent until replaced. requestCache is intentionally shared — nested
  // scopes within the same request should see the same cached values.
  // renderDynamicLatch must stay shared: dynamic usage in an isolated child
  // scope has to reach gates issued later in the same render. The mutate
  // callback must replace those reference-typed slices (for example
  // `ctx.currentRequestTags = []` or `ctx.renderRequestApiUsage = new Set()`)
  // rather than mutating them in-place (for
  // example `ctx.currentRequestTags.push(...)`) or the parent scope will
  // observe those changes too. Keep this enumeration in sync with
  // UnifiedRequestContext: when adding a new reference-typed field, add it
  // here too and verify callers still follow the replace-not-mutate rule.
  mutate(childCtx);
  if (!detachable || !beforeMutate) return _als.run(childCtx, fn);
  // In a detachable context, the nested scope follows its detachment. A
  // field it inherited from the detachable context and still holds, it reads
  // from the detached copy, even when the context replaced or cleared that
  // field before it was detached. Other references the copy replaced, it
  // reads from the copy too.
  const inherited = new Map<string, unknown>();
  for (const field of _detachedFields) {
    const parentInherits =
      detachable.inherited === null ||
      (detachable.inherited.has(field) && detachable.inherited.get(field) === beforeMutate[field]);
    if (parentInherits && childCtx[field] === beforeMutate[field]) {
      inherited.set(field, childCtx[field]);
    }
  }
  const { detachments } = detachable;
  const followingCtx = new Proxy(childCtx, {
    get: (child, key) => {
      const value: unknown = Reflect.get(child, key);
      const detached = detachments[0]?.detached;
      if (
        detached &&
        typeof key === "string" &&
        inherited.has(key) &&
        inherited.get(key) === value
      ) {
        return Reflect.get(detached, key);
      }
      return followDetachedReference(value, detachments);
    },
  });
  _detachableScopes.set(followingCtx, { detachments, inherited });
  return _als.run(followingCtx, fn);
}

function pickDetachedFields(ctx: UnifiedRequestContext): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const field of _detachedFields) picked[field] = ctx[field];
  return picked;
}

/**
 * A detachable context's detachment: the detached copy, and each reference of
 * the request's context that the copy replaced, mapped to the copy's. `null`
 * until then.
 */
type RequestContextDetachment = {
  detached: UnifiedRequestContext | null;
  replaced: Map<unknown, unknown> | null;
};

/**
 * A context inside a detachable one: a detachable context itself, or one of
 * its nested scopes.
 */
type DetachableScope = {
  /** The detachments of the detachable contexts it runs in, innermost first. */
  detachments: readonly RequestContextDetachment[];
  /**
   * For a nested scope, the detached fields it inherited from the innermost
   * detachable context, with their values then. `null` for the detachable
   * context, which reads them live.
   */
  inherited: ReadonlyMap<string, unknown> | null;
};

/**
 * The detachable scopes, by context. On `globalThis`, like the ALS, so that
 * every module instance (the RSC and SSR environments load their own) sees
 * what another registered.
 */
const _DETACHABLE_SCOPES_KEY = Symbol.for("vinext.unifiedRequestContext.detachableScopes");
const _detachableScopes = (_g[_DETACHABLE_SCOPES_KEY] ??= new WeakMap<
  UnifiedRequestContext,
  DetachableScope
>()) as WeakMap<UnifiedRequestContext, DetachableScope>;

function followDetachedReference(
  value: unknown,
  detachments: readonly RequestContextDetachment[],
): unknown {
  if (typeof value !== "object" || value === null) return value;
  let current = value;
  // A replacement is always newer than what it replaces, so this ends.
  for (let i = 0; i < detachments.length; i++) {
    const replacement = detachments[i].replaced?.get(current);
    if (replacement !== undefined) {
      current = replacement as object;
      i = -1;
    }
  }
  return current;
}

/**
 * The fields a detached copy replaces with copies of its own, and the
 * draft-mode state recorded when the headers context is cleared, which a
 * nested scope follows with it.
 */
const _detachedFields = [
  "headersContext",
  "draftModeAtHeadersClear",
  "currentRequestTags",
  "dynamicFetchUrls",
  "uncachedFetchUrls",
  "renderRequestApiUsage",
  "renderDynamicLatch",
  "pendingSetCookies",
  "serverInsertedHTMLCallbacks",
  "ssrHeadChildren",
  "documentInitialHead",
] as const satisfies readonly (keyof UnifiedRequestContext)[];

/** @internal */
export type DetachableRequestContextOptions = {
  /**
   * Gives the context a record of its own of the fetches with no cache config
   * it consumes, while it reads and writes the current one. Work the request
   * runs beside it, and what the request recorded before, stay out of it.
   * Once detached, its work records into the detached copy, which counts too.
   */
  ownUncachedFetchUrls?: boolean;
};

/** @internal */
export type DetachRequestContextOptions = {
  /** Hides the request from the detached work, which stays in this draft mode. */
  hideRequest?: { draftModeEnabled: boolean };
};

/**
 * Run `fn` in a request context that reads and writes the current one until
 * `detach()` is called. From then on, the work `fn` started still runs, but
 * reads and writes a copy taken then, with its own request tags, fetch URLs,
 * request API usage, dynamic usage latch, cookies and head content, so
 * nothing it does reaches the request any more. With `hideRequest`, its
 * `headers()` and `cookies()` reject from then on, while it stays in the
 * draft mode given, so its cache calls keep their draft-mode bypass. Nested
 * scopes `fn` opened follow it: once detached, what they inherited is the
 * copy's. Without a request context, `detach()` does nothing.
 *
 * For a page prerender's first attempt, which may be discarded and rendered
 * again: Next.js renders its prospective and final renders with separate
 * prerender stores (`prerenderToStream` in app-render.tsx).
 *
 * @internal
 */
export function runWithDetachableRequestContext<T>(
  fn: () => T,
  contextOptions?: DetachableRequestContextOptions,
): {
  result: T;
  detach: (options?: DetachRequestContextOptions) => void;
  /**
   * With `ownUncachedFetchUrls`, the URLs it has recorded so far, including
   * observations consumed since and what it recorded once detached.
   */
  uncachedFetchUrls: () => readonly string[];
} {
  const parentCtx = _als.getStore();
  if (!parentCtx) return { result: fn(), detach() {}, uncachedFetchUrls: () => [] };
  ensureRenderDynamicLatch(parentCtx);
  let target: UnifiedRequestContext = parentCtx;
  const outer = _detachableScopes.get(parentCtx)?.detachments ?? [];
  const detachment: RequestContextDetachment = { detached: null, replaced: null };
  // Until it is detached, when the detached copy has a copy of its own.
  let ownUncachedFetchUrls =
    contextOptions?.ownUncachedFetchUrls === true ? new Set<string>() : undefined;
  // Every set it had, the detached copy's too: consuming the observations, as
  // a page render does, replaces the set, and what it recorded before still
  // counts.
  const tracksOwnUncachedFetchUrls = ownUncachedFetchUrls !== undefined;
  const ownUncachedFetchUrlSets = ownUncachedFetchUrls ? [ownUncachedFetchUrls] : [];
  const isOwn = (key: string | symbol) =>
    key === "uncachedFetchUrls" && ownUncachedFetchUrls !== undefined && target === parentCtx;
  const ctx = new Proxy(parentCtx, {
    get: (_parent, key) =>
      isOwn(key) ? ownUncachedFetchUrls : followDetachedReference(Reflect.get(target, key), outer),
    set: (_parent, key, value) => {
      if (tracksOwnUncachedFetchUrls && key === "uncachedFetchUrls") {
        ownUncachedFetchUrlSets.push(value as Set<string>);
      }
      if (!isOwn(key)) return Reflect.set(target, key, value);
      ownUncachedFetchUrls = value as Set<string>;
      return true;
    },
    has: (_parent, key) => Reflect.has(target, key),
    deleteProperty: (_parent, key) => Reflect.deleteProperty(target, key),
    defineProperty: (_parent, key, descriptor) => Reflect.defineProperty(target, key, descriptor),
    ownKeys: () => Reflect.ownKeys(target),
    getOwnPropertyDescriptor: (_parent, key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      return descriptor && isOwn(key) ? { ...descriptor, value: ownUncachedFetchUrls } : descriptor;
    },
  });
  const detach = (options?: DetachRequestContextOptions) => {
    if (target !== parentCtx) return;
    const attemptUncachedFetchUrls = ownUncachedFetchUrls ?? parentCtx.uncachedFetchUrls;
    const hideRequest = options?.hideRequest;
    const detached: UnifiedRequestContext = {
      ...parentCtx,
      // A discarded attempt outside a prerender work unit would read the live
      // request, whose values the next render could then use without reading
      // them itself. Its `headers()` and `cookies()` reject instead. It keeps
      // the request's draft mode, so its `"use cache"` and `unstable_cache`
      // calls still bypass the shared cache.
      ...(hideRequest && parentCtx.headersContext
        ? {
            headersContext: {
              headers: new Headers(),
              cookies: new Map(),
              accessError: new Error("The request is not available to a discarded render."),
              draftModeEnabled: hideRequest.draftModeEnabled,
            },
          }
        : {}),
      currentRequestTags: [...parentCtx.currentRequestTags],
      dynamicFetchUrls: new Set(parentCtx.dynamicFetchUrls),
      uncachedFetchUrls: new Set(attemptUncachedFetchUrls),
      renderRequestApiUsage: new Set(parentCtx.renderRequestApiUsage),
      renderDynamicLatch: { dynamic: parentCtx.dynamicUsageDetected, listeners: new Set() },
      pendingSetCookies: [...parentCtx.pendingSetCookies],
      serverInsertedHTMLCallbacks: [...parentCtx.serverInsertedHTMLCallbacks],
      ssrHeadChildren: [...parentCtx.ssrHeadChildren],
      documentInitialHead: [...parentCtx.documentInitialHead],
    };
    const replaced = new Map<unknown, unknown>();
    for (const field of _detachedFields) {
      const original: unknown =
        field === "uncachedFetchUrls" ? attemptUncachedFetchUrls : parentCtx[field];
      if (typeof original === "object" && original !== null && original !== detached[field]) {
        replaced.set(original, detached[field]);
      }
    }
    detachment.replaced = replaced;
    detachment.detached = detached;
    target = detached;
    if (tracksOwnUncachedFetchUrls) ownUncachedFetchUrlSets.push(detached.uncachedFetchUrls);
  };
  _detachableScopes.set(ctx, { detachments: [detachment, ...outer], inherited: null });
  return {
    result: _als.run(ctx, fn),
    detach,
    uncachedFetchUrls: () => [...new Set(ownUncachedFetchUrlSets.flatMap((urls) => [...urls]))],
  };
}

/**
 * Bind `fn` to the current request context, so it reads this request's state
 * even when it's called from another async context, such as a response
 * stream's pull.
 */
export function bindRequestContext<T>(fn: () => T): () => T {
  const ctx = _als.getStore();
  if (!ctx) return fn;
  return () => _als.run(ctx, fn);
}

/**
 * Get the current unified request context.
 * Returns the ALS store when inside a `runWithRequestContext()` scope,
 * or a fresh detached context otherwise. Unlike the legacy per-shim fallback
 * singletons, this detached value is ephemeral — mutations do not persist
 * across calls. This is intentional to prevent state leakage outside request
 * scopes.
 *
 * Only direct callers observe this detached fallback. Shim `_getState()`
 * helpers should continue to gate on `isInsideUnifiedScope()` and fall back
 * to their standalone ALS/fallback singletons outside the unified scope.
 * If called inside a standalone `runWithExecutionContext()` scope, the
 * detached context still reflects that inherited `executionContext`.
 */
export function getRequestContext(): UnifiedRequestContext {
  return _als.getStore() ?? createRequestContext();
}

/**
 * Check whether the current execution is inside a `runWithRequestContext()` scope.
 * Shim modules use this to decide whether to read from the unified store
 * or fall back to their own standalone ALS.
 */
export function isInsideUnifiedScope(): boolean {
  return _als.getStore() != null;
}

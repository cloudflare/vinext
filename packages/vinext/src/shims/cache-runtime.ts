/**
 * "use cache" runtime
 *
 * This module provides the runtime for "use cache" directive support.
 * Functions marked with "use cache" are transformed by the vinext:use-cache
 * Vite plugin to wrap them with `registerCachedFunction()`.
 *
 * The runtime:
 * 1. Generates a cache key from deployment/build ID + function identity + serialized arguments
 * 2. Checks the CacheHandler for a cached value
 * 3. On HIT: returns the cached value (deserialized via RSC stream)
 * 4. On MISS: creates an AsyncLocalStorage context for cacheLife/cacheTag,
 *    calls the original function, serializes the result via RSC stream,
 *    collects metadata, stores the result
 *
 * Serialization uses the RSC protocol (renderToReadableStream /
 * createFromReadableStream / encodeReply) from @vitejs/plugin-rsc.
 * This correctly handles React elements, client references, Promises,
 * and all RSC-serializable types — unlike JSON.stringify which silently
 * drops $$typeof Symbols and function values.
 *
 * Cache variants:
 * - "use cache"           — shared cache (default profile)
 * - "use cache: remote"   — shared cache (explicit)
 * - "use cache: private"  — per-request cache (not shared across requests); in
 *                           development also persisted, scoped by the request's
 *                           cookies and headers
 */

import { cache as reactCache } from "react";
import {
  getUseCacheHandler,
  isBuiltInUseCacheHandler,
  type CacheHandler,
  type CachedFetchValue,
  type CacheControlMetadata,
  type CacheHandlerValue,
} from "./cache-handler.js";
import {
  cacheLifeProfiles,
  _hasPendingRevalidatedTag,
  _isOnDemandRevalidate,
  _getRevalidationOrder,
  _isRevalidatedSince,
  _setRequestScopedCacheLife,
  _registerCacheContextAccessor,
  runWithDetachedCacheObservations,
  shouldServeStaleCacheEntry,
  type CacheLifeConfig,
} from "./cache-request-state.js";
import { VINEXT_RSC_MARKER_HEADER } from "../server/headers.js";
import {
  addCollectedRequestTags,
  getCurrentFetchSoftTags,
  runWithDetachedFetchObservations,
} from "./fetch-cache.js";
import { getOrCreateAls } from "./internal/als-registry.js";
import { isWellKnownProperty } from "./internal/thenable-well-known-properties.js";
import {
  createUseCacheAccessError,
  isRenderDynamicLatched,
  recordInvalidDynamicUsageError,
} from "./internal/headers-state.js";
import {
  isInsideUnifiedScope,
  getRequestContext,
  runWithUnifiedStateMutation,
} from "./unified-request-context.js";
import { getRequestHeadersAndCookies, isDraftModeEnabled, markDynamicUsage } from "./headers.js";
import { getDevPrivateCacheHandler } from "./internal/dev-private-cache-handler.js";
import { getDevHmrGeneration } from "./internal/dev-hmr-generation.js";
import { getFallbackParamsSnapshot, restoreThenableParams } from "./thenable-params.js";
import {
  createPprFallbackShellSuspensePromise,
  getPprFallbackShellState,
  trackPprFallbackShellCacheTask,
} from "./ppr-fallback-shell.js";
import {
  hasUseCachePageMarker,
  hasUseCacheLayoutMarker,
  isUseCacheFunctionReference,
  withoutUseCacheSegmentMarker,
} from "./internal/app-page-props-cache-key.js";
import { getCurrentRootParams, type RootParams } from "./root-params.js";
import {
  isRouteCacheabilityProbe,
  recordRouteCacheabilityProbeBailout,
} from "./cacheability-classification.js";
import { workUnitAsyncStorage } from "./internal/work-unit-async-storage.js";
import { suppressHangingPromiseAbortRejections } from "./internal/make-hanging-promise.js";
import type { VinextCacheFunctionInvocation } from "../server/multi-stage.js";
import { shareIsolatePromise } from "../server/isolate-shared-promise.js";
import { isInsideWorkStoreScope } from "./internal/work-store-scope.js";

import {
  snapshotFlightReply,
  restoreFlightReply,
  flightArgumentsKey,
  type CacheFlightArguments,
} from "./cache-flight-arguments.js";

const replayableFunctions = new WeakMap<object, (args: CacheFlightArguments) => Promise<unknown>>();

export function replayCachedFunction(fn: object, args: CacheFlightArguments): Promise<unknown> {
  const replay = replayableFunctions.get(fn);
  if (!replay || args.version !== 1) throw new Error("Invalid cache function arguments");
  return replay(args);
}

// ---------------------------------------------------------------------------
// Constants for nested-dynamic cache life detection
// ---------------------------------------------------------------------------

/** Threshold below which expire is considered "dynamic" (5 minutes in seconds). */
const DYNAMIC_EXPIRE = 300;

/**
 * Stale time (seconds) below which an entry is not worth prefetching, so it is
 * excluded from every prerender.
 *
 * Ported from Next.js: packages/next/src/server/use-cache/constants.ts
 * (`MIN_PREFETCHABLE_STALE`).
 */
const MIN_PREFETCHABLE_STALE = 30;

/**
 * Like Next.js (use-cache-wrapper.ts, `stale < MIN_PREFETCHABLE_STALE` sends
 * `prerender` and `prerender-runtime` to a dynamic hanging promise), an
 * outermost entry whose stale time is below `MIN_PREFETCHABLE_STALE` is left
 * out of static and runtime prerenders alike: it is a dynamic hole, and the
 * route is not fully static. Only Cache Components renders have these work
 * units; an enclosing cache runs in a `cache` work unit and takes the short
 * stale into its own entry instead, which is checked when it is read.
 *
 * vinext has no partial shell for such a route, so the entry makes the render
 * dynamic, like `cookies()`, and suspends in a PPR fallback shell.
 */
function excludeUnprefetchableEntry<T>(stale: number | undefined, value: T): T | Promise<T> {
  if (!isUnprefetchableInRender(stale)) return value;
  markDynamicUsage();
  return suspendInPprFallbackShell<T>('dynamic "use cache"') ?? value;
}

function isUnprefetchableInRender(stale: number | undefined): boolean {
  if (stale === undefined || stale >= MIN_PREFETCHABLE_STALE) return false;
  const workUnitStore = workUnitAsyncStorage.getStore();
  if (!workUnitStore) return false;
  switch (workUnitStore.type) {
    case "prerender":
    case "prerender-client":
    case "prerender-runtime":
    case "request":
      return true;
    case "cache":
    case "private-cache":
    case "unstable-cache":
    case "generate-static-params":
    case "prerender-legacy":
      return false;
    default:
      workUnitStore satisfies never;
      return false;
  }
}

/**
 * Whether the current render leaves out an entry with this stale time: a PPR
 * fallback shell suspends on it instead of using it (see
 * `excludeUnprefetchableEntry`). Like Next.js, which defers a prerender's
 * entry metadata until the entry passes this check
 * (`maybePropagateCacheEntryMetadata`, then `propagateCacheEntryMetadata`
 * after the short-stale early return), an omitted entry's life and tags must
 * not reach the request: the shell would inherit them. An enclosing cache
 * scope runs in a `cache` work unit, where nothing is omitted, so it still
 * collects them.
 */
function isOmittedFromRender(stale: number | undefined): boolean {
  return isUnprefetchableInRender(stale) && getPprFallbackShellState() !== null;
}

/**
 * Runs an outermost cache's function for the current render. Next.js stores a
 * rejected function's errored stream as an entry with the life it resolved,
 * and leaves it out of prerenders like any other short-stale entry. So a
 * rejection whose life has `stale < MIN_PREFETCHABLE_STALE` still makes the
 * render dynamic before it reaches the caller (or suspends in a PPR fallback
 * shell): a caller that catches it and renders fallback content must not leave
 * the page static.
 */
async function excludeUnprefetchableRejection<R>(
  run: (onRejected: (life: CacheLifeConfig) => void) => Promise<R>,
): Promise<R> {
  let rejectedLife = undefined as CacheLifeConfig | undefined;
  try {
    return await run((life) => {
      rejectedLife = life;
    });
  } catch (error) {
    if (rejectedLife && isUnprefetchableInRender(rejectedLife.stale)) {
      markDynamicUsage();
      const suspended = suspendInPprFallbackShell<R>('dynamic "use cache"');
      if (suspended) return suspended;
    }
    throw error;
  }
}

/**
 * Used purely as `cause` for the nested-dynamic cache error: its captured stack
 * points at the inner "use cache" invocation that propagated a dynamic cache
 * life up to the outer cache. Constructed eagerly while the caller is still on
 * the synchronous stack.
 */
export class NestedDynamicUseCacheError extends Error {
  constructor() {
    super('This "use cache" has a dynamic cache life that was propagated to its parent.');
    this.name = 'Nested dynamic "use cache"';
  }
}

/**
 * Returns the human-readable phrase describing the current context for use in
 * nested-dynamic error messages. The throw is gated to fire only during the
 * build's prerender phase (`VINEXT_PRERENDER=1`) or development; this phrase
 * tells the user which one they're in so the message isn't misleading.
 *
 * `VINEXT_PRERENDER` takes priority over `NODE_ENV=development`: if the
 * prerender flag is set, the user really is prerendering regardless of
 * NODE_ENV (this matters for scenarios like a dev-config prerender). Defaults
 * to "during prerendering" to match Next.js wording when called from a
 * context we don't recognize (the throw also wouldn't fire in that case).
 */
function nestedCacheContextPhrase(): string {
  if (typeof process === "undefined") return "during prerendering";
  if (process.env.VINEXT_PRERENDER === "1") return "during prerendering";
  if (process.env.NODE_ENV === "development") return "in development";
  return "during prerendering";
}

function getNestedCacheZeroRevalidateErrorMessage(): string {
  const phrase = nestedCacheContextPhrase();
  return (
    `A "use cache" with zero \`revalidate\` is nested inside another "use cache" ` +
    `that has no explicit \`cacheLife\`, which is not allowed ${phrase}. ` +
    `Add \`cacheLife()\` to the outer "use cache" to choose ` +
    `whether it should be prerendered (with non-zero \`revalidate\`) or remain ` +
    `dynamic (with zero \`revalidate\`). Read more: ` +
    `https://nextjs.org/docs/messages/nested-use-cache-no-explicit-cachelife`
  );
}

function getNestedCacheShortExpireErrorMessage(): string {
  const phrase = nestedCacheContextPhrase();
  return (
    `A "use cache" with short \`expire\` (under 5 minutes) is nested inside ` +
    `another "use cache" that has no explicit \`cacheLife\`, which is not ` +
    `allowed ${phrase}. Add \`cacheLife()\` to the outer "use cache" ` +
    `to choose whether it should be prerendered (with longer \`expire\`) or remain ` +
    `dynamic (with short \`expire\`). Read more: ` +
    `https://nextjs.org/docs/messages/nested-use-cache-no-explicit-cachelife`
  );
}

// ---------------------------------------------------------------------------
// "use cache" fill timeout
// ---------------------------------------------------------------------------

/**
 * Thrown when a `"use cache"` fill runs past its timeout.
 *
 * Ported from Next.js: packages/next/src/server/use-cache/use-cache-errors.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/use-cache/use-cache-errors.ts
 */
export class UseCacheTimeoutError extends Error {
  constructor(route: string) {
    super(
      `Route "${route}": ` +
        'A `"use cache"` function took too long during prerendering. The most common cause is passing unresolved request-specific arguments, such as `params` or `searchParams`, into the cached function. Resolve the data before calling the function and pass only the values you need.\nLearn more: https://nextjs.org/docs/messages/next-request-in-use-cache',
    );
  }
}

// The define holds the resolved config value as a string, which may be
// `"Infinity"`: like Next.js, any configured number is used as is.
function readSecondsDefine(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  // The plugin writes the resolved config value, which may be NaN, as
  // Next.js keeps a configured NaN.
  return Number(value);
}

function getStaticPageGenerationTimeoutSeconds(): number {
  try {
    // Keep this direct reference so Vite's define transform can inline it for
    // Worker bundles where the process global might not exist at runtime.
    return readSecondsDefine(process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT) ?? 60;
  } catch (error) {
    if (error instanceof ReferenceError) return 60;
    throw error;
  }
}

function getUseCacheTimeoutSeconds(): number {
  try {
    // Keep this direct reference so Vite's define transform can inline it for
    // Worker bundles where the process global might not exist at runtime.
    const configured = readSecondsDefine(process.env.__VINEXT_USE_CACHE_TIMEOUT);
    if (configured !== undefined) return configured;
  } catch (error) {
    if (!(error instanceof ReferenceError)) throw error;
  }
  return getStaticPageGenerationTimeoutSeconds() * 0.9;
}

/**
 * The time a prerender's `"use cache"` fill may run:
 * `experimental.useCacheTimeout`, clamped to 90% of
 * `staticPageGenerationTimeout`, so the fill fails before the page would.
 *
 * Ported from Next.js: `getUseCacheFillTimeoutMs` in
 * packages/next/src/server/use-cache/use-cache-wrapper.ts (its prerender
 * branch; vinext arms no dev request timeout yet).
 */
function getUseCacheFillTimeoutMs(): number {
  const effectiveTimeout = Math.min(
    getUseCacheTimeoutSeconds(),
    getStaticPageGenerationTimeoutSeconds() * 0.9,
  );
  return effectiveTimeout * 1000;
}

/**
 * The fill timeout a `"use cache"` call can hit, decided when the call starts:
 * the error it fails with, and where that error is recorded.
 */
type UseCacheFillTimeoutCall = {
  error: UseCacheTimeoutError;
  record: (error: Error) => void;
  /** Keeps the owning prerender open until the armed fill settles. */
  track?: (settled: Promise<void>) => void;
  /**
   * Ends the call's read of the owning prerender, once its lookup opened it
   * (`beginPrerenderCacheRead`).
   */
  endRead?: () => void;
  /** Resolves when the call's read of the owning prerender ends. */
  readSettled?: Promise<void>;
  /** Counts the call's read for the prerender's `inputReady`, once its key is built. */
  trackLookup?: (settled: Promise<void>) => void;
  /** Set once `trackLookup` counted the call's read. */
  lookupTracked?: boolean;
  /** Resolves once no call whose key is built is still reading. */
  inputReady?: () => Promise<void>;
  /** Set once the call's fill arms it: a nested fill doesn't arm it again. */
  armed: boolean;
};

/**
 * The fill timeout of the `"use cache"` call whose lookup and fill run here.
 * A nested call made inside its fill sees it armed, and arms none of its own:
 * the parent's timer covers it.
 */
const useCacheFillTimeoutStorage = getOrCreateAls<UseCacheFillTimeoutCall>(
  "vinext.cacheRuntime.useCacheFillTimeout",
);

/**
 * Decides, when a `"use cache"` function is called, whether its fill can time
 * out: a call made directly by a prerender, as in Next.js
 * (`canCacheFillTimeOut` in use-cache-wrapper.ts). Requests, nested calls and
 * legacy prerenders have none. Next.js also times dev page renders, whose
 * staged render vinext doesn't have yet.
 *
 * Like Next.js's `createErrorAtCacheCallSite`, the error is created here, while
 * the call is still on the synchronous stack, so its stack starts at the
 * caller of the cached function, not at the lookup that later finds a miss.
 */
function prepareUseCacheFillTimeout(
  caller: (...args: never[]) => unknown,
): UseCacheFillTimeoutCall | undefined {
  const workUnit = workUnitAsyncStorage.getStore();
  let route: string | undefined;
  let record: (error: Error) => void;
  let track: ((settled: Promise<void>) => void) | undefined;
  let trackLookup: ((settled: Promise<void>) => void) | undefined;
  let inputReady: (() => Promise<void>) | undefined;
  switch (workUnit?.type) {
    case "prerender":
    case "prerender-runtime": {
      // Next.js leaves a prerender's code after a dynamic API suspended, so it
      // never runs a fill there. vinext's prerender carries on, and skips the
      // page as dynamic: a fill started once the render turned dynamic is
      // one Next.js doesn't run, and gets no timeout.
      if (isRenderDynamicLatched()) return undefined;
      route = workUnit.route;
      record = (error) => workUnit.signalPrerenderError?.(error);
      track = workUnit.trackPrerenderCacheRead;
      trackLookup = workUnit.trackPrerenderCacheLookup;
      inputReady = workUnit.prerenderCacheInputReady;
      break;
    }
    case "request":
    case "prerender-client":
    case "prerender-legacy":
    case "cache":
    case "private-cache":
    case "unstable-cache":
    case "generate-static-params":
    case undefined:
      return undefined;
    default:
      workUnit satisfies never;
      return undefined;
  }

  // Capturing the stack is the costly part of creating an error, and the one
  // the constructor captures would be replaced at once: capture only the one
  // that starts at the caller.
  let error: UseCacheTimeoutError;
  if (typeof Error.captureStackTrace === "function") {
    const stackTraceLimit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    try {
      error = new UseCacheTimeoutError(route ?? "unknown route");
    } finally {
      Error.stackTraceLimit = stackTraceLimit;
    }
    Error.captureStackTrace(error, caller);
  } else {
    error = new UseCacheTimeoutError(route ?? "unknown route");
  }
  return { error, record, track, trackLookup, inputReady, armed: false };
}

/**
 * Opens the call's read of the owning prerender before its lookup, like
 * Next.js's `cacheSignal.beginRead()` before `cacheHandler.get()`
 * (use-cache-wrapper.ts): the prerender waits for the call from here, not only
 * once its fill arms the timer, so a page that doesn't wait on the call can't
 * settle while the lookup still runs. A call that builds its key opens it
 * before that (`startUseCacheInputTimeout`), since vinext doesn't cut off a
 * hanging input within a tick as Next.js's final render does. The read ends
 * when the call settles or suspends.
 */
function beginPrerenderCacheRead(timeout: UseCacheFillTimeoutCall | undefined): void {
  if (!timeout?.track || timeout.endRead) return;
  timeout.readSettled = new Promise<void>((resolve) => {
    timeout.endRead = resolve;
  });
  timeout.track(timeout.readSettled);
}

/**
 * Once the call's key is built, counts its read for the prerender's
 * `inputReady`, like the `cacheSignal.beginRead()` Next.js makes after
 * `encodeReply` of the key: the inputs of other calls aren't cut off while it
 * runs (`startUseCacheInputTimeout`).
 */
function beginPrerenderCacheLookup(timeout: UseCacheFillTimeoutCall | undefined): void {
  beginPrerenderCacheRead(timeout);
  if (!timeout?.readSettled || timeout.lookupTracked) return;
  timeout.lookupTracked = true;
  timeout.trackLookup?.(timeout.readSettled);
}

function boundUseCacheInput<T>(
  timeout: UseCacheInputTimeout | undefined,
  input: Promise<T>,
): Promise<T> {
  return timeout ? timeout.bound(input) : input;
}

type UseCacheInputTimeout = {
  /** Aborts the serialization of the call's arguments when the timer fires. */
  signal: AbortSignal;
  /** Rejects with the call's timeout error if `input` hasn't settled in time. */
  bound: <T>(input: Promise<T>) => Promise<T>;
  clear: () => void;
};

/**
 * Bounds the building of a prerender call's key, before its fill can start.
 * Its arguments and closure captures can be promises that never resolve, and
 * then serializing them never ends. Next.js aborts that serialization
 * (`createHangingInputAbortSignal` in dynamic-rendering.ts, passed to
 * `encodeReply`) once its final render reaches its last stage, and the fill
 * then times out on the missing input. vinext has no prospective render that
 * fills the caches an input waits on first, so it can't cut inputs off early
 * without failing pages whose inputs are other cache calls. The input gets the
 * fill's timeout instead, and fails with the same error. Like Next.js's
 * prospective render, which aborts only once `cacheSignal.inputReady()`
 * resolves, the timer starts once no other call whose key is built is still
 * reading, so an input backed by another cache call can settle first. The
 * call's read of the owning prerender opens here, so a page that doesn't wait
 * on the call still fails.
 */
function startUseCacheInputTimeout(
  timeout: UseCacheFillTimeoutCall | undefined,
): UseCacheInputTimeout | undefined {
  if (!timeout) return undefined;
  beginPrerenderCacheRead(timeout);
  const { error, record, inputReady } = timeout;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleared = false;
  const timedOut = new Promise<never>((_, reject) => {
    const arm = () => {
      if (cleared) return;
      timer = setTimeout(() => {
        record(error);
        reject(error);
        controller.abort(error);
      }, getUseCacheFillTimeoutMs());
    };
    if (inputReady) void inputReady().then(arm);
    else arm();
  });
  // Only a race that is still pending observes the rejection.
  timedOut.catch(() => {});
  return {
    signal: controller.signal,
    bound: (input) => Promise.race([input, timedOut]),
    clear: () => {
      cleared = true;
      clearTimeout(timer);
    },
  };
}

/**
 * Like Next.js, which ends the call's cache read before it returns a hanging
 * promise, a call that suspends in a PPR fallback shell stops holding the
 * owning prerender open.
 */
function suspendInPprFallbackShell<T>(expression: string): Promise<T> | null {
  const suspended = createPprFallbackShellSuspensePromise<T>(expression);
  if (suspended) useCacheFillTimeoutStorage.getStore()?.endRead?.();
  return suspended;
}

/** Runs a call's lookup and fill with the fill timeout decided at its start. */
function runWithUseCacheFillTimeout<T>(
  timeout: UseCacheFillTimeoutCall | undefined,
  fn: () => T,
): T {
  return timeout ? useCacheFillTimeoutStorage.run(timeout, fn) : fn();
}

type UseCacheFillTimeout = {
  promise: Promise<never>;
  /** Aborted with the timeout error when the timer fires. */
  signal: AbortSignal;
  clear: () => void;
};

/**
 * Arms the timer of the fill timeout its call decided on, when the call's fill
 * starts. When it fires, the call's error is recorded where user code that
 * catches it can't hide it (the prerender, which then fails), and the fill
 * rejects with it.
 */
function startUseCacheFillTimeout(): UseCacheFillTimeout | undefined {
  const timeout = useCacheFillTimeoutStorage.getStore();
  if (!timeout || timeout.armed) return undefined;
  timeout.armed = true;
  const { error, record, track } = timeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Like Next.js, which passes a timeout abort signal to the Flight render of
  // the fill (`timeoutAbortController` in use-cache-wrapper.ts), a timed-out
  // fill stops rendering, not only loses the race.
  const controller = new AbortController();
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      record(error);
      reject(error);
      controller.abort(error);
    }, getUseCacheFillTimeoutMs());
  });
  // The call clears the timer once its fill settles or times out.
  let settle: (() => void) | undefined;
  if (track) {
    track(
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
  }
  return {
    promise,
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      settle?.();
    },
  };
}

// ---------------------------------------------------------------------------
// Cache execution context — AsyncLocalStorage for cacheLife/cacheTag
// ---------------------------------------------------------------------------

export type CacheContext = {
  /** Tags collected via cacheTag() during execution */
  tags: string[];
  /** Cache life configs collected via cacheLife() — minimum-wins rule applies */
  lifeConfigs: CacheLifeConfig[];
  /** Resolved lives of nested caches; they only constrain fields cacheLife() left unset */
  nestedLifeConfigs: CacheLifeConfig[];
  /** Cache variant: "default" | "remote" | "private" */
  variant: string;
  /** Root params observed while producing this cache entry. */
  readRootParamNames?: Set<string>;
  /** Whether cacheLife() was called with an explicit revalidate value */
  hasExplicitRevalidate: boolean;
  /** Whether cacheLife() was called with an explicit expire value */
  hasExplicitExpire: boolean;
  /**
   * The first nested public "use cache" invocation with a dynamic cache life
   * (revalidate === 0 or expire < DYNAMIC_EXPIRE) that propagated up to this
   * cache. Used as `cause` for the nested-dynamic cache error.
   */
  dynamicNestedCacheError: Error | undefined;
  /**
   * Dynamic request API error recorded inside this cache scope. This persists
   * even if user code catches the original throw, so the wrapper can avoid
   * storing request-specific output under a shared cache key.
   */
  invalidDynamicUsageError?: unknown;
  /**
   * A "use cache: private" scope's request cookies, copied when its invocation
   * began. `cookies()` reads them there, like Next.js's private-cache work
   * unit with its fresh copy of the request's cookies.
   */
  requestCookies?: Map<string, string>;
  /**
   * Its request headers, as `headers()` reads them, taken with the cookies.
   * `headers()` reads them there, like Next.js's private-cache work unit with
   * `HeadersAdapter.fresh(outerWorkUnitStore.headers)`.
   */
  requestHeaders?: Headers;
};

// Store on globalThis via Symbol so headers.ts can detect "use cache" scope
// without a direct import (avoiding circular dependencies).
export const cacheContextStorage = getOrCreateAls<CacheContext>("vinext.cacheRuntime.contextAls");
// `unstable_cache()` owns a separate scope in cache.ts. Use the shared ALS
// registry directly here so checking the parent does not pull the full
// `next/cache` implementation into the use-cache runtime chunk.
const unstableCacheContextStorage = getOrCreateAls<boolean>("vinext.unstableCache.als");

// Register the context accessor so cacheLife()/cacheTag() in cache.ts can
// access the context without a circular import.
_registerCacheContextAccessor(() => cacheContextStorage.getStore() ?? null);

/**
 * Get the current cache context. Returns null if not inside a "use cache" function.
 */
export function getCacheContext(): CacheContext | null {
  return cacheContextStorage.getStore() ?? null;
}

// ---------------------------------------------------------------------------
// Lazy RSC module loading
// ---------------------------------------------------------------------------

/**
 * RSC serialization APIs from @vitejs/plugin-rsc/react/rsc.
 * Lazily loaded because they require the `react-server` condition, which only
 * the Vite RSC environment has; other environments may import this module.
 */
type RscModule = {
  renderToReadableStream: (
    data: unknown,
    options?: {
      onError?: (error: unknown) => string | undefined;
      temporaryReferences?: unknown;
      signal?: AbortSignal;
    },
  ) => ReadableStream<Uint8Array>;
  createFromReadableStream: <T>(
    stream: ReadableStream<Uint8Array>,
    options?: object,
    context?: { preserveServerReferences?: boolean },
  ) => Promise<T>;
  encodeReply: (v: unknown[], options?: unknown) => Promise<string | FormData>;
  createTemporaryReferenceSet: () => unknown;
  createClientTemporaryReferenceSet: () => unknown;
  decodeReply: (body: string | FormData, options?: unknown) => Promise<unknown[]>;
};

type SerializedCacheResult<TResult = unknown> = {
  result: TResult;
  cacheEntry: {
    body: string;
    headers: Record<string, string>;
  } | null;
};

function getUseCacheDeploymentIdDefine(): string | undefined {
  try {
    // Keep this direct reference so Vite's define transform can inline it for
    // Worker bundles where the process global might not exist at runtime.
    return process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
  } catch (error) {
    if (error instanceof ReferenceError) return undefined;
    throw error;
  }
}

function getUseCacheBuildIdDefine(): string | undefined {
  try {
    // Keep this direct reference so Vite's define transform can inline it for
    // Worker bundles where the process global might not exist at runtime.
    return process.env.__VINEXT_BUILD_ID;
  } catch (error) {
    if (error instanceof ReferenceError) return undefined;
    throw error;
  }
}

function getUseCacheKeySeed(): string | undefined {
  return getUseCacheDeploymentIdDefine() || getUseCacheBuildIdDefine();
}

/**
 * Build the shared-cache key for a "use cache" function from its build-scoped
 * identity and serialized arguments.
 *
 * This is a logical handler key, not a storage key. Backend-specific adapters
 * are responsible for mapping it to their physical key constraints after
 * applying any storage prefixes.
 *
 * Exported for testing.
 */
export function buildUseCacheKey(
  id: string,
  keySeed: string | undefined,
  argsKey?: string,
): string {
  const scopedId = keySeed ? `build:${encodeURIComponent(keySeed)}:${id}` : id;
  return argsKey === undefined ? `use-cache:${scopedId}` : `use-cache:${scopedId}:${argsKey}`;
}

let _rscModule: Promise<RscModule> | undefined;

function getRscModule(): Promise<RscModule> {
  return (_rscModule ??= shareIsolatePromise(
    import("@vitejs/plugin-rsc/react/rsc") as Promise<RscModule>,
  ));
}

// ---------------------------------------------------------------------------
// RSC stream helpers
// ---------------------------------------------------------------------------

/** Collect a ReadableStream<Uint8Array> into a single Uint8Array. */
async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    totalLength += value.length;
  }
  if (chunks.length === 1) return chunks[0];
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/** Encode a Uint8Array as a base64 string for storage. Uses Node Buffer. */
function uint8ToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/** Decode a base64 string back to Uint8Array. Uses Node Buffer. */
function base64ToUint8(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64, "base64"));
}

/** Create a ReadableStream from a Uint8Array. */
function uint8ToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function serializeCacheResult<TResult>(
  result: PromiseLike<TResult>,
  rsc: RscModule,
  // Aborts the Flight render when the fill times out.
  signal?: AbortSignal,
): Promise<SerializedCacheResult<TResult>> {
  let serializationError: { value: unknown } | undefined;
  const stream = rsc.renderToReadableStream(result, {
    onError(error) {
      serializationError ??= { value: error };
      return undefined;
    },
    signal,
  });
  const [returnStream, savedStream] = stream.tee();

  try {
    // Decode the value that the caller receives from the same Flight stream
    // whose other branch is persisted. This matches Next.js and ensures an
    // errored Flight row rejects the callable-cache invocation instead of
    // returning the original, unserializable object.
    const [deserializedResult, bytes] = await Promise.all([
      rsc.createFromReadableStream<TResult>(returnStream, {}, { preserveServerReferences: true }),
      // Draining the saved branch is part of cache entry generation: lazy
      // Server Components may execute here and contribute tags, cache life,
      // or root param dependencies to the active cache scope.
      collectStream(savedStream),
    ]);
    return {
      result: deserializedResult,
      cacheEntry: serializationError
        ? null
        : {
            body: uint8ToBase64(bytes),
            headers: { [VINEXT_RSC_MARKER_HEADER]: "1" },
          },
    };
  } catch (error) {
    throw serializationError?.value ?? error;
  }
}

// ---------------------------------------------------------------------------
// Cache life resolution
// ---------------------------------------------------------------------------

const CACHE_LIFE_FIELDS = ["stale", "revalidate", "expire"] as const;

/** Per field, the smallest value any config sets. */
function minimumCacheLife(configs: readonly CacheLifeConfig[]): CacheLifeConfig {
  const result: CacheLifeConfig = {};
  for (const config of configs) {
    for (const field of CACHE_LIFE_FIELDS) {
      const value = config[field];
      const current = result[field];
      if (value !== undefined && (current === undefined || value < current)) {
        result[field] = value;
      }
    }
  }
  return result;
}

/**
 * Resolve a cache scope's effective life, like Next.js's `collectResult`
 * (use-cache-wrapper.ts). A field set by `cacheLife()` takes the minimum
 * across those calls and wins over nested caches. Any other field takes the
 * minimum of the default profile and the nested caches' lives.
 */
function resolveCacheLife(ctx: CacheContext): CacheLifeConfig {
  const explicit = minimumCacheLife(ctx.lifeConfigs);
  const collected = minimumCacheLife([cacheLifeProfiles.default, ...ctx.nestedLifeConfigs]);
  const result: CacheLifeConfig = {};
  for (const field of CACHE_LIFE_FIELDS) {
    const value = explicit[field] ?? collected[field];
    if (value !== undefined) result[field] = value;
  }
  return result;
}

/**
 * Hand a finished cache scope's life to what encloses it, like Next.js's
 * `propagateCacheEntryMetadata`: an enclosing cache collects it as a nested
 * life, and only an outermost cache reaches the request.
 */
function propagateCacheLife(parentCtx: CacheContext | undefined, life: CacheLifeConfig): void {
  if (parentCtx) {
    parentCtx.nestedLifeConfigs.push(life);
  } else {
    _setRequestScopedCacheLife(life);
  }
}

// ---------------------------------------------------------------------------
// Private per-request cache for "use cache: private"
// Uses AsyncLocalStorage for request isolation so concurrent requests
// on Workers don't share private cache entries.
// ---------------------------------------------------------------------------
export type PrivateCacheState = {
  _privateCache: Map<string, unknown> | null;
};

const _PRIVATE_FALLBACK_KEY = Symbol.for("vinext.cacheRuntime.privateFallback");
const _g = globalThis as unknown as Record<PropertyKey, unknown>;
const _privateAls = getOrCreateAls<PrivateCacheState>("vinext.cacheRuntime.privateAls");

const _privateFallbackState = (_g[_PRIVATE_FALLBACK_KEY] ??= {
  _privateCache: new Map<string, unknown>(),
} satisfies PrivateCacheState) as PrivateCacheState;

function _getPrivateState(): PrivateCacheState {
  if (isInsideUnifiedScope()) {
    const ctx = getRequestContext();
    if (ctx._privateCache === null) {
      ctx._privateCache = new Map();
    }
    return ctx;
  }
  return _privateAls.getStore() ?? _privateFallbackState;
}

/**
 * Run a function within a private cache ALS scope.
 * Ensures per-request isolation for "use cache: private" entries
 * on concurrent runtimes.
 */
export function runWithPrivateCache<T>(fn: () => Promise<T>): Promise<T>;
export function runWithPrivateCache<T>(fn: () => T | Promise<T>): T | Promise<T>;
export function runWithPrivateCache<T>(fn: () => T | Promise<T>): T | Promise<T> {
  if (isInsideUnifiedScope()) {
    return runWithUnifiedStateMutation((uCtx) => {
      uCtx._privateCache = new Map();
    }, fn);
  }
  const state: PrivateCacheState = {
    _privateCache: new Map(),
  };
  return _privateAls.run(state, fn);
}

/**
 * Clear the private per-request cache. Should be called at the start of each request.
 * Only needed when not using runWithPrivateCache() (legacy path).
 */
export function clearPrivateCache(): void {
  if (isInsideUnifiedScope()) {
    getRequestContext()._privateCache = new Map();
    return;
  }
  const state = _privateAls.getStore();
  if (state) {
    state._privateCache = new Map();
  } else {
    _privateFallbackState._privateCache = new Map();
  }
}

/**
 * A "use cache: private" result retained for the rest of the request, with the
 * metadata collected alongside it.
 */
type PrivateCacheEntry<TResult> = {
  result: TResult;
  serialized?: SerializedCacheResult["cacheEntry"];
  tags: readonly string[];
  readRootParamNames?: ReadonlySet<string>;
  life?: CacheLifeConfig;
};

/**
 * What a "use cache: private" invocation left in the request's private cache:
 * its entry, or, while it is still shared with concurrent callers, its error
 * with the life it resolved before failing.
 */
type PrivateCacheOutcome<TResult> =
  | { entry: PrivateCacheEntry<TResult> }
  | { error: unknown; life: CacheLifeConfig | undefined };

/**
 * A request's private cache slot. `settled` tells a completed entry, which a
 * forced revalidation bypasses, from a pending invocation, which every
 * concurrent caller joins, like Next.js's separate pending and completed
 * invocation maps.
 */
type PrivateCacheSlot<TResult> = {
  outcome: Promise<PrivateCacheOutcome<TResult>>;
  settled: boolean;
  /** The settled entry's tags, which decide whether a revalidation drops it. */
  tags: readonly string[];
  /**
   * The result's date on the revalidation clock (`_getRevalidationOrder()`),
   * taken before it was generated, as Next.js dates an entry from its
   * generation start, or the date of the hit or joined fill that served it.
   */
  revalidationOrder: number;
};

/**
 * Hand a joined or retained private result's metadata to the caller's own
 * scope, like Next.js's `serveJoinedCacheEntry`: a private parent that reuses
 * it then records the tags, root params and life its own execution would
 * have. At the top level its life still reaches the request, since the
 * invocation that produced it may have run inside a parent whose explicit
 * `cacheLife()` overrode it.
 */
function replayPrivateCacheMetadata(entry: PrivateCacheEntry<unknown>): void {
  const parentCtx = cacheContextStorage.getStore();
  if (parentCtx) {
    for (const tag of entry.tags) {
      if (!parentCtx.tags.includes(tag)) parentCtx.tags.push(tag);
    }
    propagateRootParamNamesToParent(entry.readRootParamNames);
  }
  if (entry.life) propagateCacheLife(parentCtx, entry.life);
}

// ---------------------------------------------------------------------------
// Development persistence for "use cache: private"
// ---------------------------------------------------------------------------

/**
 * Whether this request was sent with `cache-control: no-cache` (as a hard
 * reload is), which in dev bypasses persisted private entries, like Next.js's
 * `shouldForceRevalidate`.
 */
function isDevNoCacheRequest(): boolean {
  return getRequestHeadersAndCookies()?.headers.get("cache-control") === "no-cache";
}

/**
 * The headers and cookies a private scope starting here reads. Like Next.js,
 * which creates a nested private store from `outerWorkUnitStore.cookies` and
 * `.headers`, a private scope inside a private parent takes the parent's
 * copies, not the live request's, whose cookies a Server Action may have
 * changed since.
 */
function getPrivateScopeRequest(): ReturnType<typeof getRequestHeadersAndCookies> {
  const parent = cacheContextStorage.getStore();
  if (parent?.variant === "private" && parent.requestCookies && parent.requestHeaders) {
    return { headers: parent.requestHeaders, cookies: parent.requestCookies };
  }
  return getRequestHeadersAndCookies();
}

// Ported from Next.js (server/use-cache/use-cache-wrapper.ts). Next-internal
// cookies that must not vary the private cache key, since they're not part of
// the application's own cookie state.
const COOKIES_EXCLUDED_FROM_PRIVATE_CACHE_KEY = new Set<string>([
  "next-instant-navigation-testing",
]);

// Request and transport headers that must not vary the private cache key: they
// differ between otherwise-equivalent requests (a reload adds `cache-control`,
// `accept` and `sec-fetch-*` differ between an HTML and an RSC request) or are
// connection- and proxy-level. `cookie` is keyed separately, through the cookie
// exclusions above. Flight headers are already gone from what `headers()` reads.
const HEADERS_EXCLUDED_FROM_PRIVATE_CACHE_KEY = new Set<string>([
  "accept",
  "accept-encoding",
  "cache-control",
  "connection",
  "cookie",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "keep-alive",
  "pragma",
  "priority",
  "purpose",
  "range",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "sec-fetch-user",
  "sec-purpose",
  "te",
  "upgrade",
  "upgrade-insecure-requests",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-proto",
]);

function compareEntryNames(
  [nameA]: readonly [string, string],
  [nameB]: readonly [string, string],
): number {
  return nameA < nameB ? -1 : nameA > nameB ? 1 : 0;
}

/**
 * Scope a development private cache key by the request's cookies and headers,
 * like Next.js's `computePrivateCacheKeyRequestSuffix`, so entries for distinct
 * requests don't collide. Like Next.js it over-keys: a cache that reads one
 * cookie still varies by all of them.
 */
function computePrivateCacheKeyRequestSuffix(
  request: ReturnType<typeof getRequestHeadersAndCookies>,
): string {
  if (!request) return "";
  const relevantCookies = [...request.cookies]
    .filter(([name]) => !COOKIES_EXCLUDED_FROM_PRIVATE_CACHE_KEY.has(name))
    .sort(compareEntryNames);
  const relevantHeaders = [...request.headers.entries()]
    .filter(([name]) => !HEADERS_EXCLUDED_FROM_PRIVATE_CACHE_KEY.has(name))
    .sort(compareEntryNames);
  if (relevantCookies.length === 0 && relevantHeaders.length === 0) return "";
  return JSON.stringify({ cookies: relevantCookies, headers: relevantHeaders });
}

// Next.js keeps a persisted dev entry from outliving a code edit with the HMR
// refresh hash in every cache key. Vinext keys dev private entries by the
// dev-server-wide HMR generation, which the RSC entry bumps on every server
// edit (see dev-hmr-generation.ts), and by a registration number: an edit
// makes Vite re-evaluate the edited module and its importers, which registers
// their cache functions again. Each registration takes a new number from this
// counter (on globalThis, so it survives the re-evaluated runtime).
const _DEV_REGISTRATION_COUNTER_KEY = Symbol.for("vinext.cacheRuntime.devRegistrationCounter");

function nextDevRegistrationId(): number {
  const next = ((_g[_DEV_REGISTRATION_COUNTER_KEY] as number | undefined) ?? 0) + 1;
  _g[_DEV_REGISTRATION_COUNTER_KEY] = next;
  return next;
}

function isDevelopment(): boolean {
  return typeof process !== "undefined" && process.env.NODE_ENV === "development";
}

// ---------------------------------------------------------------------------
// Shared entries reused for the rest of a request
// ---------------------------------------------------------------------------

/**
 * A shared entry this request already read or produced, unless it may no longer
 * be served. Like Next.js's `completedCacheInvocations` (use-cache-wrapper.ts),
 * a stored entry is reused only when the request doesn't bypass caches
 * (`shouldForceRevalidate`: an on-demand revalidation; draft mode never reaches
 * the shared cache), and is dropped once a tag it carries, or one of the
 * request's soft tags, was revalidated after it was kept
 * (`shouldDiscardCacheEntry`). The call then reads the handler as if nothing
 * were kept.
 */
function readCompletedCacheInvocation(
  handler: CacheHandler,
  key: string,
  softTags: readonly string[],
): CacheHandlerValue | undefined {
  if (!isInsideUnifiedScope()) return undefined;
  const completed = getRequestContext().completedCacheInvocations;
  const invocation = completed.get(key);
  if (invocation === undefined || _isOnDemandRevalidate()) return undefined;
  // A lazy adapter proxy kept the entry while it was loading, as the configured
  // adapter it stands for. One that resolved to vinext's fallback memory handler
  // since is built in, and keeps nothing for the request.
  if (isBuiltInUseCacheHandler(handler)) {
    completed.delete(key);
    return undefined;
  }
  const { entry, revalidationOrder } = invocation;
  const tags = entry.value?.kind === "FETCH" ? (entry.value.tags ?? []) : [];
  if (_isRevalidatedSince([...tags, ...softTags], revalidationOrder)) {
    completed.delete(key);
    return undefined;
  }
  return entry;
}

/**
 * What a "use cache: private" invocation this request started left for a later
 * call with the same key, like Next.js's pending and completed invocations
 * (use-cache-wrapper.ts). A pending invocation is joined unconditionally. A
 * completed one is treated as a retained shared entry above: it is bypassed
 * when the request bypasses caches (`shouldForceRevalidate`: an on-demand
 * revalidation, draft mode, or a dev `cache-control: no-cache` request), and
 * dropped once a tag it carries, or one of the request's soft tags, was
 * revalidated after its generation started (`shouldDiscardCacheEntry`). The
 * call then executes again and retains its new result.
 */
function readPrivateCacheSlot<TResult>(
  privateCache: Map<string, unknown>,
  key: string,
  forceRevalidateDevPrivate: boolean,
): Promise<PrivateCacheOutcome<TResult>> | undefined {
  // Decided synchronously, so a call that misses registers its own pending
  // invocation before a concurrent call looks.
  const slot = privateCache.get(key) as PrivateCacheSlot<TResult> | undefined;
  if (slot === undefined) return undefined;
  if (!slot.settled) return slot.outcome;
  if (forceRevalidateDevPrivate || _isOnDemandRevalidate() || isDraftModeEnabled()) {
    return undefined;
  }
  if (_isRevalidatedSince([...slot.tags, ...getCurrentFetchSoftTags()], slot.revalidationOrder)) {
    privateCache.delete(key);
    return undefined;
  }
  return slot.outcome;
}

/**
 * The key a request retains an entry under: the coarse key plus every root
 * param of the current scope. Root params are fixed for a page render, but
 * generateStaticParams calls in one request run with each parent's root
 * params, and an entry read for one must not answer another.
 */
function completedCacheInvocationKey(
  coarseCacheKey: string,
  rootParams: RootParams | null,
): string {
  return rootParams
    ? coarseCacheKey + computeRootParamsCacheKeySuffix(rootParams, new Set(Object.keys(rootParams)))
    : coarseCacheKey;
}

/**
 * Keep a shared entry for the rest of the request where a later call would
 * otherwise read the handler again. Like Next.js, which retains completed
 * invocations only for kinds whose handler isn't built in
 * (`isBuiltInCacheHandler`): a data cache adapter's read can be a network round
 * trip, while a read from vinext's own memory handler is a map lookup. Keyed by
 * `completedCacheInvocationKey`. `revalidationOrder` is `_getRevalidationOrder()`
 * taken before the entry was read or generated.
 */
function retainCompletedCacheInvocation(
  handler: CacheHandler,
  key: string,
  entry: CacheHandlerValue,
  revalidationOrder: number,
): void {
  if (!isInsideUnifiedScope() || isBuiltInUseCacheHandler(handler)) return;
  // A stale entry already started its background regeneration.
  getRequestContext().completedCacheInvocations.set(key, {
    entry: { ...entry, cacheState: undefined },
    revalidationOrder,
  });
}

// ---------------------------------------------------------------------------
// Root-param-aware shared cache keys
// ---------------------------------------------------------------------------

const ROOT_PARAM_REDIRECT_HEADER = "x-vinext-use-cache-root-params";
const ROOT_PARAM_TAG_PREFIX = "__vinext_use_cache_root_param__:";
const _KNOWN_ROOT_PARAMS_KEY = Symbol.for("vinext.cacheRuntime.knownRootParamsByFunctionId");

const knownRootParamsByFunctionId = (_g[_KNOWN_ROOT_PARAMS_KEY] ??= new Map<
  string,
  Set<string>
>()) as Map<string, Set<string>>;

function addKnownRootParamNames(id: string, names: ReadonlySet<string>): Set<string> {
  const known = knownRootParamsByFunctionId.get(id);
  if (known) {
    for (const name of names) known.add(name);
    return known;
  }
  const created = new Set(names);
  knownRootParamsByFunctionId.set(id, created);
  return created;
}

function computeRootParamsCacheKeySuffix(
  rootParams: RootParams,
  paramNames: ReadonlySet<string>,
): string {
  if (paramNames.size === 0) return "";
  return `:root-params:${JSON.stringify(
    [...paramNames].sort().map((name) => [name, rootParams[name]]),
  )}`;
}

function rootParamNamesFromTags(tags: readonly string[] | undefined): Set<string> {
  const names = new Set<string>();
  for (const tag of tags ?? []) {
    if (tag.startsWith(ROOT_PARAM_TAG_PREFIX)) {
      names.add(tag.slice(ROOT_PARAM_TAG_PREFIX.length));
    }
  }
  return names;
}

function isRootParamRedirect(entry: CacheHandlerValue | null): boolean {
  return (
    entry?.value?.kind === "FETCH" && entry.value.data.headers[ROOT_PARAM_REDIRECT_HEADER] === "1"
  );
}

function propagateRootParamNamesToParent(names: ReadonlySet<string> | undefined): void {
  if (!names || names.size === 0) return;
  const parent = cacheContextStorage.getStore();
  if (!parent) return;
  for (const name of names) parent.readRootParamNames?.add(name);
}

// ---------------------------------------------------------------------------
// Core runtime: registerCachedFunction
// ---------------------------------------------------------------------------

export type RegisterCachedFunctionOptions = {
  /**
   * Whether the original function declaration accepts a second argument.
   * Function.length cannot represent default or rest parameters, so the
   * transform records this separately for metadata parent resolution.
   */
  acceptsSecondArgument?: boolean;
  /** Number of declared arguments supplied by the directive transform. */
  argumentCount?: number;
  /**
   * Set only for an inline function that closes over values. It decrypts the
   * capture envelope bound ahead of the call arguments and must reject any
   * other first argument.
   */
  decryptCaptures?: (value: unknown) => Promise<unknown[]>;
  encodeInvocation?: (args: CacheFlightArguments) => Promise<string>;
  serverReferenceId?: string;
};

// Like Next.js, an entry past its `expire` is a miss: it is regenerated, never served. A
// stale entry is served only to a dynamic render outside any cache scope, which regenerates
// it in the background; static generation (a prerender, a cacheability probe, an ISR
// regeneration) and an enclosing "use cache" or unstable_cache, which would persist it,
// regenerate it first. The request's revalidation mode is set before its prerender work unit, so check
// the prerender conditions too.
function isServableCacheState(cacheState: string | undefined): boolean {
  if (cacheState === "expired") return false;
  if (cacheState !== "stale") return true;
  return (
    shouldServeStaleCacheEntry() &&
    process.env.VINEXT_PRERENDER !== "1" &&
    !isRouteCacheabilityProbe()
  );
}

const _BACKGROUND_REVALIDATIONS_KEY = Symbol.for("vinext.cacheRuntime.backgroundRevalidations");

// Ported from Next.js's `backgroundRevalidations` (use-cache-wrapper.ts): the background
// regeneration in flight for each resolved cache key, from before its generation starts
// until its cache write settles, so a request that reads the same stale entry meanwhile
// serves it without starting another.
const backgroundRevalidations = (_g[_BACKGROUND_REVALIDATIONS_KEY] ??= new Map<
  string,
  Promise<void>
>()) as Map<string, Promise<void>>;

// Like Next.js, the background regeneration feeds neither its cache life nor its tags (its
// own or its fetches') back into the request, or an enclosing cache, that served the stale
// value.
function regenerateInBackground(
  id: string,
  cacheKey: string,
  regenerate: () => Promise<unknown>,
): void {
  const regeneration: Promise<void> = runWithDetachedCacheObservations(() =>
    runWithDetachedFetchObservations(() =>
      // Deferred, like Next.js, so the task is registered before generation starts.
      cacheContextStorage.exit(() => Promise.resolve().then(regenerate)),
    ),
  )
    .then(
      () => undefined,
      (error: unknown) => {
        console.error(`[vinext] use cache: background regeneration failed for ${id}:`, error);
      },
    )
    .finally(() => {
      if (backgroundRevalidations.get(cacheKey) === regeneration) {
        backgroundRevalidations.delete(cacheKey);
      }
    });
  backgroundRevalidations.set(cacheKey, regeneration);
  if (isInsideUnifiedScope()) getRequestContext().executionContext?.waitUntil(regeneration);
}

/**
 * The date on the revalidation clock of an entry read from a handler. Next.js
 * dates a hit with the timestamp of its generation, which can be long before
 * the lookup, and the clock can't place that. So a hit counts as older than
 * every revalidation: any revalidation of one of its tags in the request that
 * keeps it drops it, as the handler hit path's own check does. The request that
 * read it already checked that none was made before the read.
 */
const HANDLER_HIT_REVALIDATION_ORDER = 0;

/** What a pending fill shares with the requests that join it. */
type SharedCacheFill = {
  serialized: NonNullable<SerializedCacheResult["cacheEntry"]>;
  tags: readonly string[];
  /**
   * The entry's date on the revalidation clock: when the leader's generation
   * started, or `HANDLER_HIT_REVALIDATION_ORDER` for a handler hit. A joiner
   * keeps the entry with this date, as Next.js's joiner keeps the shared
   * entry's timestamp, so a revalidation the joiner made after the entry was
   * generated still drops it.
   */
  revalidationOrder: number;
  readRootParamNames?: ReadonlySet<string>;
  cacheControl?: CacheControlMetadata;
};

/**
 * How a failed fill rejects for its joiners: the leader's error, with the
 * life its function resolved, which a joiner applies as the leader does.
 */
class SharedCacheFillRejection {
  constructor(
    readonly error: unknown,
    readonly metadata: SharedCacheFillFailure,
  ) {}
}

/** What a joiner of a failed fill needs to fail as the leader did. */
type SharedCacheFillFailure = {
  /** The key the failed entry resolved to, with the root params it read. */
  cacheKey: string;
  /** The life the leader's function resolved, when it settled. */
  cacheControl?: CacheControlMetadata;
  /** Whether the function itself rejected, which a short-stale render leaves out. */
  rejected: boolean;
  /**
   * The tags and root params the leader handed its enclosing cache before a
   * check after its function settled failed it.
   */
  parentContribution?: { tags: readonly string[]; readRootParamNames?: ReadonlySet<string> };
};

const _PENDING_CACHE_FILLS_KEY = Symbol.for("vinext.cacheRuntime.pendingCacheFills");

// Ported from Next.js's `crossRequestPendingCacheInvocations`: concurrent
// requests for the same cache key share one lookup and, on a miss, one fill.
// Like Next.js's `skipCrossRequestDedupe`, production private caches and draft
// mode requests never share one (both return before the shared cache path). A
// dev private key carries the request's cookies and headers, so only requests
// with the same ones share. An entry lives until the leader's write settles, so
// a joiner that then misses still finds the entry.
function getPendingCacheFills(): Map<string, Promise<SharedCacheFill | null>> {
  return (_g[_PENDING_CACHE_FILLS_KEY] ??= new Map<
    string,
    Promise<SharedCacheFill | null>
  >()) as Map<string, Promise<SharedCacheFill | null>>;
}

type CacheFillLeader = {
  /**
   * Settle the fill with the entry to share, or null when the result is not
   * cacheable, so a joiner runs its own fill. Only the first `settle` or
   * `fail` counts.
   */
  settle: (fill: SharedCacheFill | null | Promise<SharedCacheFill | null>) => void;
  /**
   * Fail the fill with the leader's error and the life its function resolved,
   * so its joiners fail with it too.
   */
  fail: (error: unknown, metadata: SharedCacheFillFailure) => void;
  /**
   * Also register the fill under `key`: the root-param-specific key, once the
   * fill shows which root params it read. A request that computes that key
   * before the leader's write lands then joins instead of filling again.
   */
  alias: (key: string) => void;
};

/** Register this invocation as the leader of the pending fill for `key`. */
function leadCacheFill(key: string): CacheFillLeader {
  const fills = getPendingCacheFills();
  let settle!: CacheFillLeader["settle"];
  let fail!: CacheFillLeader["fail"];
  const settled = new Promise<SharedCacheFill | null>((resolve, reject) => {
    settle = resolve;
    fail = (error, metadata) => reject(new SharedCacheFillRejection(error, metadata));
  });
  // A joiner may await this from another request, which in workerd needs the
  // leader's request kept alive and the promise tagged with it.
  const shared = shareIsolatePromise(settled);
  // Without a joiner, the leader's own error surfaces in its render instead.
  shared.catch(() => {});
  const keys = [key];
  let done = false;
  const cleanup = () => {
    done = true;
    for (const registered of keys) {
      if (fills.get(registered) === shared) fills.delete(registered);
    }
  };
  shared.then(cleanup, cleanup);
  fills.set(key, shared);
  return {
    settle,
    fail,
    alias(aliasKey) {
      if (done || fills.has(aliasKey)) return;
      keys.push(aliasKey);
      fills.set(aliasKey, shared);
    },
  };
}

/**
 * Register a function as a cached function. This is called by the Vite
 * transform for each "use cache" function.
 *
 * @param fn - The original async function
 * @param id - A stable identifier for the function (module path + export name)
 * @param variant - Cache variant: "" (default/shared), "remote", "private"
 * @returns A wrapper function that checks cache before calling the original
 */
export function registerCachedFunction<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
  id: string,
  variant?: string,
  options: RegisterCachedFunctionOptions = {},
): (...args: TArgs) => Promise<TResult> {
  const cacheVariant = variant ?? "";
  // Next.js omits page searchParams only from public caches. A private cache
  // may read them, so they stay in its cache key (use-cache-wrapper.ts restores
  // `outerSearchParams` when `isPrivate`).
  const omitAppPageSearchParams = cacheVariant !== "private";
  // A replayable entry stores this reference ID for Response Store
  // regeneration. Keep entries produced with an older build's opaque alias
  // unreachable if a stable deployment/build ID is reused.
  const cacheFunctionId = options.serverReferenceId
    ? JSON.stringify([id, options.serverReferenceId])
    : id;

  // In dev mode, skip the shared cache so code changes are immediately
  // visible after HMR. Without this, the MemoryCacheHandler returns stale
  // results because the cache key (module path + export name) doesn't
  // change when the file is edited — only the function body changes.
  const isDev = isDevelopment();
  // "use cache: private" is persisted in dev, like Next.js, in a store of its
  // own that a data cache adapter can't replace. Its keys carry this
  // registration's id and the dev HMR generation, so a server edit misses.
  const isDevPrivate = isDev && cacheVariant === "private";
  const devRegistrationKey = isDevPrivate ? `:dev-registration:${nextDevRegistrationId()}` : "";

  const invoke = (
    args: TArgs,
    // The function the call came through, where the timeout error's stack starts.
    caller: (...args: never[]) => unknown,
    replay?: CacheFlightArguments,
  ): Promise<TResult> => {
    if (cacheVariant === "private") {
      const parentCtx = cacheContextStorage.getStore();
      if (parentCtx && parentCtx.variant !== "private") {
        throwPrivateUseCacheInsidePublicUseCacheError();
      }
      if (unstableCacheContextStorage.getStore() === true) {
        throwPrivateUseCacheInsideUnstableCacheError();
      }
      if (workUnitAsyncStorage.getStore()?.type === "generate-static-params") {
        throwPrivateUseCacheOutsideRequestError();
      }
      // Next.js decides that a private cache requires request-time execution at
      // the cache boundary, before key serialization or any private user code.
      markDynamicUsage();
      const expression = '"use cache: private"';
      const workUnit = workUnitAsyncStorage.getStore();
      const isPrerenderWorkUnit =
        workUnit?.type === "prerender" ||
        workUnit?.type === "prerender-client" ||
        workUnit?.type === "prerender-runtime";
      if (isPrerenderWorkUnit) {
        if (isRouteCacheabilityProbe()) {
          recordRouteCacheabilityProbeBailout("private-cache", {
            cacheable: false,
            dynamicUsage: true,
            reason: `${expression} requires request-time execution`,
          });
        }
        suppressHangingPromiseAbortRejections(workUnit.renderSignal);
        workUnit.signalPrerenderBailout?.(expression);
        return new Promise<TResult>(() => {});
      }
      const fallbackShellPromise = createPprFallbackShellSuspensePromise<TResult>(expression);
      if (fallbackShellPromise) return fallbackShellPromise;
      if (isRouteCacheabilityProbe()) {
        recordRouteCacheabilityProbeBailout("private-cache", {
          cacheable: false,
          dynamicUsage: true,
          classificationFailure: true,
          reason: `${expression} probe was not running in a prerender work unit`,
        });
        return new Promise<TResult>(() => {});
      }
    }

    // Decided while the caller is still on the synchronous stack.
    const fillTimeout = prepareUseCacheFillTimeout(caller);

    // The fill this call leads, once it registers one: whatever fails the call
    // before the fill settles must still settle it, or later requests for the
    // key would wait on it forever.
    let registeredFillLeader: CacheFillLeader | undefined;
    const lookupAndFill = async (
      inputTimeout: UseCacheInputTimeout | undefined,
    ): Promise<TResult> => {
      const codec = await getRscModule();
      const clientReferences = codec.createClientTemporaryReferenceSet();
      const serverReferences = codec.createTemporaryReferenceSet();
      const rsc: RscModule = {
        ...codec,
        renderToReadableStream: (value, options) =>
          codec.renderToReadableStream(value, {
            ...options,
            temporaryReferences: serverReferences,
          }),
        createFromReadableStream: (stream, options, context) =>
          codec.createFromReadableStream(
            stream,
            {
              ...options,
              temporaryReferences: clientReferences,
            },
            context,
          ),
      };
      const keySeed = getUseCacheKeySeed();
      const captures =
        !replay && options.decryptCaptures
          ? await boundUseCacheInput(inputTimeout, options.decryptCaptures(args[0]))
          : undefined;
      const hasCaptureEnvelope = captures !== undefined;
      // Like Next.js (use-cache-wrapper.ts, `isPageSegmentFunction`), page
      // semantics come only from the invocation: the page component, page
      // probe and page metadata/viewport call sites mark a cache function's
      // props with `$$isPage`, and Response Store replay args keep it. Where
      // the function is defined does not matter, and a direct user call is an
      // ordinary cache call. Read and remove the marker here.
      //
      // The call site passes the props as its first argument, but arguments
      // bound ahead of it arrive first: a capture envelope, or values bound by
      // user code with `.bind(null, ...)`. So locate the marked props instead
      // of assuming an index. Positions are the same in `args`/`admittedArgs`
      // (envelope) and `executionArgs` (captures).
      // Discard unused props before locating framework markers. A zero-argument
      // cached page/layout must neither serialize nor reconstruct its props.
      const limitedArgs =
        options.argumentCount === undefined
          ? args
          : hasCaptureEnvelope
            ? [args[0], ...args.slice(1, 1 + options.argumentCount)]
            : args.slice(0, options.argumentCount);
      const pagePropsArgIndex =
        replay?.pagePropsIndex ?? limitedArgs.findIndex(hasUseCachePageMarker);
      const layoutPropsArgIndex =
        replay?.layoutPropsIndex ?? limitedArgs.findIndex(hasUseCacheLayoutMarker);
      const isPageInvocation = pagePropsArgIndex !== -1;
      const segmentPropsIndex = isPageInvocation ? pagePropsArgIndex : layoutPropsArgIndex;
      const admittedArgs =
        segmentPropsIndex !== -1 && !replay
          ? replaceArgument(
              limitedArgs,
              segmentPropsIndex,
              withoutUseCacheSegmentMarker(
                limitedArgs[segmentPropsIndex] as Record<string, unknown>,
                isPageInvocation,
              ),
            )
          : limitedArgs;
      const executionArgs = hasCaptureEnvelope
        ? [captures, ...admittedArgs.slice(1)]
        : admittedArgs;
      const outerParams =
        !replay && segmentPropsIndex !== -1
          ? (executionArgs[segmentPropsIndex] as Record<string, unknown>).params
          : undefined;
      const fallbackParams = getFallbackParamsSnapshot(outerParams);
      const serializationArgs = fallbackParams
        ? replaceArgument(executionArgs, segmentPropsIndex, {
            ...(executionArgs[segmentPropsIndex] as Record<string, unknown>),
            params: fallbackParams,
          })
        : executionArgs;
      const pagePropsIndex =
        omitAppPageSearchParams && isPageInvocation ? pagePropsArgIndex : undefined;
      // React owns argument semantics. Execute and persist exactly the same
      // multipart snapshot, including native File metadata; key it like Next.js.
      const keyArgs =
        pagePropsIndex === undefined
          ? serializationArgs
          : toReplayablePageArgs(serializationArgs, pagePropsIndex);
      const flightArguments =
        replay ??
        (await snapshotFlightReply(
          await boundUseCacheInput(
            inputTimeout,
            rsc.encodeReply(keyArgs, {
              temporaryReferences: clientReferences,
              signal: inputTimeout?.signal,
            }),
          ),
          isPageInvocation ? pagePropsArgIndex : undefined,
        ));
      // The key is built: from here the fill's own timer bounds the call.
      inputTimeout?.clear();
      if (!replay && layoutPropsArgIndex !== -1) {
        flightArguments.layoutPropsIndex = layoutPropsArgIndex;
      }
      let cacheKey = buildUseCacheKey(
        cacheFunctionId,
        keySeed,
        flightArgumentsKey(flightArguments),
      );
      beginPrerenderCacheLookup(fillTimeout);
      let callArgs = (await rsc.decodeReply(restoreFlightReply(flightArguments), {
        temporaryReferences: serverReferences,
      })) as TArgs;

      if (segmentPropsIndex !== -1) {
        const props = callArgs[segmentPropsIndex] as Record<string, unknown>;
        callArgs = replaceArgument(callArgs, segmentPropsIndex, {
          ...props,
          params: restoreThenableParams(
            (await props.params) as Record<string, string | string[]>,
            outerParams,
          ),
        }) as TArgs;
      }
      // The encoded args omit a public page's searchParams. Access must still
      // fail like Next's erroring searchParams, including on a replay.
      const callFn =
        segmentPropsIndex !== -1 && pagePropsIndex !== undefined
          ? withErroringPageSearchParams(fn, pagePropsIndex)
          : fn;

      if (fallbackParams) {
        // Speculative shell params are incomplete: a placeholder must not hit
        // a concrete route's entry or become an unguarded persisted replay.
        // Keep decoded values plus lazy framework suspension for execution;
        // concrete params still follow the normal cache path below.
        const execution = await excludeUnprefetchableRejection((onRejected) =>
          executeWithContext(callFn, callArgs, cacheVariant, rsc, onRejected),
        );
        return excludeUnprefetchableEntry(execution.stale, execution.result);
      }

      // "use cache: private" uses per-request in-memory cache. In dev, a miss
      // there reads through the persisted private store below, and what it
      // serves is retained for the rest of the request.
      // `revalidationOrder` dates the result: from its generation start for a
      // result it generated, the leader's date for a joined fill, and
      // `HANDLER_HIT_REVALIDATION_ORDER` for a hit.
      let retainPrivateResult:
        | ((entry: PrivateCacheEntry<TResult>, revalidationOrder: number) => void)
        | undefined;
      // Like Next.js's `shouldForceRevalidate`, a dev request sent with
      // `cache-control: no-cache` bypasses both the value retained earlier in
      // the request and the dev store, but still joins a pending invocation.
      // It still executes and stores.
      const forceRevalidateDevPrivate = isDevPrivate && isDevNoCacheRequest();
      if (cacheVariant === "private") {
        // Each entry is the invocation's promise, registered before it runs,
        // so a concurrent call with the same key in this request joins the
        // pending invocation and a later one reuses the completed entry, like
        // Next.js's request-scoped pending and completed invocation maps
        // (use-cache-wrapper.ts, ResolvableSharedCacheResult).
        const privateCache = _getPrivateState()._privateCache!;
        const privateKey = cacheKey;
        const privateSlot = readPrivateCacheSlot<TResult>(
          privateCache,
          privateKey,
          forceRevalidateDevPrivate,
        );
        if (privateSlot !== undefined) {
          const outcome = await privateSlot;
          if ("error" in outcome) {
            // A failed invocation still hands its life to the enclosing scope
            // (runCachedFunctionWithContext's `finally`), so a joiner records
            // the life its own execution would have: in its private parent, or
            // at the top level in the request.
            if (outcome.life) {
              propagateCacheLife(cacheContextStorage.getStore(), outcome.life);
            }
            throw outcome.error;
          }
          const privateHit = outcome.entry;
          replayPrivateCacheMetadata(privateHit);
          // The private cache is heterogeneous across cached functions; the key
          // includes this function's stable id, so a hit belongs to this TResult.
          if (privateHit.serialized) {
            return rsc.createFromReadableStream<TResult>(
              uint8ToStream(base64ToUint8(privateHit.serialized.body)),
              {},
              { preserveServerReferences: true },
            );
          }
          return privateHit.result;
        }

        // Like Next.js, the result is dated from before its generation starts.
        const revalidationOrder = _getRevalidationOrder();
        // Like Next.js, a draft mode request neither reads nor writes the dev store.
        if (!isDevPrivate || isDraftModeEnabled()) {
          let rejectedLife: CacheLifeConfig | undefined;
          const pending = executeWithContext(callFn, callArgs, cacheVariant, rsc, (life) => {
            rejectedLife = life;
          });
          const outcome: Promise<PrivateCacheOutcome<TResult>> = pending.then(
            (execution) => ({
              entry: {
                result: execution.result,
                serialized: execution.serialized,
                tags: execution.ctx.tags,
                readRootParamNames: execution.ctx.readRootParamNames,
                life: execution.effectiveLife,
              },
            }),
            (error: unknown) => ({ error, life: rejectedLife }),
          );
          const slot: PrivateCacheSlot<TResult> = {
            outcome,
            settled: false,
            tags: [],
            revalidationOrder,
          };
          privateCache.set(privateKey, slot);
          // A failed or unserializable invocation leaves nothing for a later
          // call to reuse: drop it so the next call runs again. Callers that
          // joined while it was pending share its outcome.
          const dropPending = () => {
            if (privateCache.get(privateKey) === slot) privateCache.delete(privateKey);
          };
          pending.then(
            (execution) => {
              slot.settled = true;
              slot.tags = execution.ctx.tags;
              if (!execution.cacheable) dropPending();
            },
            () => {
              slot.settled = true;
              dropPending();
            },
          );
          return (await pending).result;
        }
        retainPrivateResult = (entry, entryRevalidationOrder) => {
          if (entry.serialized) {
            privateCache.set(privateKey, {
              outcome: Promise.resolve({ entry }),
              settled: true,
              tags: entry.tags,
              revalidationOrder: entryRevalidationOrder,
            } satisfies PrivateCacheSlot<TResult>);
          }
        };
      }

      // Draft mode joins dev in skipping shared cache lookup/storage: the key
      // covers function id, build seed and arguments but not draft state, so a
      // preview request would otherwise seed unpublished content into an entry
      // later served to public requests. Mirrors Next.js's `isDraftMode` guard.
      if (!isDevPrivate && (isDev || isDraftModeEnabled())) {
        const execution = await excludeUnprefetchableRejection((onRejected) =>
          executeWithContext(callFn, callArgs, cacheVariant, rsc, onRejected),
        );
        return excludeUnprefetchableEntry(execution.stale, execution.result);
      }

      // Shared cache: plain "use cache" in this isolate's memory, "use cache:
      // remote" (and other named kinds) in the configured data cache adapter.
      // A dev private entry goes to the dev-only private store, scoped by the
      // request's cookies and headers.
      const handler = isDevPrivate ? getDevPrivateCacheHandler() : getUseCacheHandler(cacheVariant);
      // Like Next.js's default "use cache" handler in production, plain "use
      // cache" treats an entry past its revalidate time as a miss, and doesn't
      // store an `expire: 0` entry, even in a memory handler it shares with
      // `unstable_cache` and `fetch` (which keep stale-while-revalidate). So
      // does "use cache: remote" without an adapter, where it lands in vinext's
      // own memory handler, as Next's `remote` falls back to that default
      // handler: the handler decides, as a lazy adapter proxy may resolve to it.
      const missPastRevalidateCtx = isDevPrivate
        ? {}
        : cacheVariant === "" || cacheVariant === "default"
          ? { missPastRevalidate: true }
          : { builtInMissPastRevalidate: true };
      const rootParams = getCurrentRootParams();
      const knownRootParamNames = knownRootParamsByFunctionId.get(id);
      // The request's cookies, copied once (or a private parent's copy): the
      // key is built from them, and the private function (a background
      // regeneration too) reads them.
      const devPrivateRequest = isDevPrivate ? getPrivateScopeRequest() : null;
      if (isDevPrivate) {
        cacheKey +=
          `${devRegistrationKey}:dev-hmr:${getDevHmrGeneration()}` +
          computePrivateCacheKeyRequestSuffix(devPrivateRequest);
      }
      const coarseCacheKey = cacheKey;
      if (knownRootParamNames && rootParams) {
        cacheKey += computeRootParamsCacheKeySuffix(rootParams, knownRootParamNames);
      }

      // A private cache is never left out of a render as a short-stale entry,
      // including a dev private entry, which is the only private one here.
      const excludesShortStale = !isDevPrivate;

      const softTags = getCurrentFetchSoftTags();
      // Like Next.js, an entry this request already read or produced is checked
      // first, before another request's pending fill, and reused without a
      // read. A dev private entry is retained in the private cache above
      // instead.
      const completedKey = completedCacheInvocationKey(coarseCacheKey, rootParams);
      const completed = isDevPrivate
        ? undefined
        : readCompletedCacheInvocation(handler, completedKey, softTags);

      // Like Next.js, join a concurrent request's pending lookup and fill for
      // the same key, or lead one. Production private caches and draft mode
      // requests (Next.js's `skipCrossRequestDedupe`) never reach this point.
      //
      // A Response Store replay is the regeneration of its key, like a
      // background regeneration, which shares no fill either: it must run and
      // rewrite the entry. Joining could also wait on the very request whose
      // lookup is waiting on this regeneration.
      for (;;) {
        if (replay || completed) break;
        const pendingFill = getPendingCacheFills().get(cacheKey);
        if (!pendingFill) break;
        // Like Next.js, which shares a failed entry with its metadata, a
        // joiner of a failed fill goes through the same root-param check as
        // a successful one before it fails.
        let fill: SharedCacheFill | null;
        let rejection: SharedCacheFillRejection | undefined;
        try {
          fill = await pendingFill;
          if (!fill) break;
        } catch (error) {
          if (!(error instanceof SharedCacheFillRejection)) throw error;
          fill = null;
          rejection = error;
        }
        // Like Next.js, a joiner checks the root params the fill read against
        // its own and, when they differ, retries with the key they select.
        const fillRootParamNames = knownRootParamsByFunctionId.get(id);
        if (fillRootParamNames && fillRootParamNames.size > 0) {
          if (!rootParams) break;
          const rootParamsCacheKey =
            coarseCacheKey + computeRootParamsCacheKeySuffix(rootParams, fillRootParamNames);
          // A failed entry is shared under the key it resolved to: a joiner
          // with the same root params fails with it, as in Next.js, and one
          // with other root params retries under its own key.
          if (rootParamsCacheKey !== (rejection ? rejection.metadata.cacheKey : cacheKey)) {
            cacheKey = rootParamsCacheKey;
            continue;
          }
        }
        if (rejection) {
          // The joiner applies the failed entry's life as the leader does
          // (`runCachedFunctionWithContext`, `excludeUnprefetchableRejection`),
          // with the claim a hit makes, nested-dynamic marker included. Only a
          // rejection of the function itself is left out of a short-stale render.
          const { cacheControl, rejected, parentContribution } = rejection.metadata;
          const parentCtx = cacheContextStorage.getStore();
          if (parentContribution && parentCtx) {
            for (const tag of parentContribution.tags) {
              if (!parentCtx.tags.includes(tag)) parentCtx.tags.push(tag);
            }
            propagateRootParamNamesToParent(parentContribution.readRootParamNames);
          }
          if (cacheControl) {
            if (!(excludesShortStale && isOmittedFromRender(cacheControl.stale))) {
              recordRequestScopedCacheControl(cacheControl);
            }
            if (rejected && excludesShortStale && isUnprefetchableInRender(cacheControl.stale)) {
              markDynamicUsage();
              const suspended = suspendInPprFallbackShell<TResult>('dynamic "use cache"');
              if (suspended) return suspended;
            }
          }
          throw rejection.error;
        }
        if (!fill) break;
        propagateRootParamNamesToParent(fill.readRootParamNames);
        // As on a hit, an entry the render leaves out contributes neither tags
        // nor life.
        const omitted = excludesShortStale && isOmittedFromRender(fill.cacheControl?.stale);
        if (!omitted) propagateCacheTagsToRequest(fill.tags);
        const result = await rsc.createFromReadableStream<TResult>(
          uint8ToStream(base64ToUint8(fill.serialized.body)),
          {},
          { preserveServerReferences: true },
        );
        if (!omitted) recordRequestScopedCacheControl(fill.cacheControl);
        if (!isDevPrivate) {
          // Like Next.js, whose joiner resolves its own intra-request invocation
          // with the joined result, the request keeps it as a completed entry.
          retainCompletedCacheInvocation(
            handler,
            completedKey,
            {
              lastModified: Date.now(),
              value: {
                kind: "FETCH",
                data: {
                  headers: fill.serialized.headers,
                  body: fill.serialized.body,
                  url: cacheKey,
                },
                tags: [...fill.tags],
                revalidate: fill.cacheControl?.revalidate ?? false,
                expire: fill.cacheControl?.expire,
                stale: fill.cacheControl?.stale,
              },
              cacheControl: fill.cacheControl,
            },
            fill.revalidationOrder,
          );
        }
        retainPrivateResult?.(
          {
            result,
            serialized: fill.serialized,
            tags: fill.tags,
            readRootParamNames: fill.readRootParamNames,
            life: fill.cacheControl && cacheControlToLife(fill.cacheControl),
          },
          fill.revalidationOrder,
        );
        return excludesShortStale
          ? excludeUnprefetchableEntry(fill.cacheControl?.stale, result)
          : result;
      }
      // A completed entry is this request's own: other requests don't join it.
      const fillLeader = replay || completed ? undefined : leadCacheFill(cacheKey);
      registeredFillLeader = fillLeader;

      // Check cache — deserialize via RSC stream when available, JSON otherwise.
      // Pass soft tags so that revalidatePath() / revalidateTag() invalidation
      // applies to "use cache" entries even when the entry carries no hard tags.
      // The soft tags are path-derived implicit tags set by the enclosing route
      // handler or page dispatch — see setCurrentFetchSoftTags in fetch-cache.ts
      // (`softTags`, above).
      //
      // A handler failure (e.g. a transient KV error, or a key the store
      // rejects) must not surface as a render error: fall through to fresh
      // execution so control-flow signals like notFound()/redirect() thrown by
      // `fn` still propagate with their digest intact instead of being masked
      // by the handler's own exception.
      //
      // Like Next.js's `shouldForceRevalidate`, an on-demand revalidation
      // (`res.revalidate()`) ignores the existing entry but still executes and
      // stores the fresh result below.
      //
      // An entry this request already read or produced (`completed`, above) is
      // reused without a read.
      let existing: CacheHandlerValue | null = completed ?? null;
      // Passed to these reads and the writes below, so a handler can tell a write
      // filling what a read missed.
      const cacheRead = {};
      // Like Next.js, a background regeneration in flight when the lookup starts is
      // recorded first: it may finish, and leave the map, before a slow read returns the
      // entry it was refreshing, which must not start another.
      let observedRevalidation: Promise<void> | undefined;
      if (
        !completed &&
        !_hasPendingRevalidatedTag(softTags) &&
        !_isOnDemandRevalidate() &&
        !forceRevalidateDevPrivate
      ) {
        try {
          observedRevalidation = backgroundRevalidations.get(cacheKey);
          existing = await handler.get(cacheKey, {
            kind: "FETCH",
            softTags,
            cacheRead,
            ...missPastRevalidateCtx,
          });
        } catch (error) {
          console.error("[vinext] use cache: handler.get failed; treating as a cache miss:", error);
        }
      }
      const redirectValue = existing?.value;
      // A redirect read stale and followed, which the redirect's own write refreshes.
      let staleRedirect: CacheHandlerValue | undefined;
      if (
        isRootParamRedirect(existing) &&
        isServableCacheState(existing?.cacheState) &&
        rootParams &&
        redirectValue?.kind === "FETCH" &&
        !_hasPendingRevalidatedTag([...(redirectValue.tags ?? []), ...softTags])
      ) {
        const redirectNames = rootParamNamesFromTags(redirectValue.tags);
        const combinedNames = addKnownRootParamNames(id, redirectNames);
        cacheKey = coarseCacheKey + computeRootParamsCacheKeySuffix(rootParams, combinedNames);
        if (existing?.cacheState) staleRedirect = existing;
        try {
          observedRevalidation = backgroundRevalidations.get(cacheKey);
          existing = await handler.get(cacheKey, {
            kind: "FETCH",
            softTags,
            cacheRead,
            ...missPastRevalidateCtx,
          });
        } catch (error) {
          console.error("[vinext] use cache: handler.get failed; treating as a cache miss:", error);
          existing = null;
        }
      }
      // Execute the function and store its result. A background regeneration doesn't
      // propagate: the request already used the stale value, which it passes as staleEntry.
      const generate = async (
        propagate: boolean,
        staleEntry?: CacheHandlerValue,
      ): Promise<TResult> => {
        // Like Next.js, an entry is dated from when its generation started, so a tag
        // invalidated while it ran still covers it.
        const timestamp = Date.now();
        // Workers keeps the clock fixed between I/O, so a fill a request keeps is
        // ordered against its revalidations by the revalidation clock instead.
        const generationRevalidationOrder = _getRevalidationOrder();
        const run = (onRejected?: (life: CacheLifeConfig) => void) => {
          let rejected = false;
          let settledCacheControl: CacheControlMetadata | undefined;
          let settledRootParamNames: ReadonlySet<string> | undefined;
          let settledContext: CacheContext | undefined;
          const running = runCachedFunctionWithContext(
            callFn,
            callArgs,
            cacheVariant,
            (value, _ctx, signal) => serializeCacheResult(value, rsc, signal),
            (life) => {
              rejected = true;
              onRejected?.(life);
            },
            devPrivateRequest ?? undefined,
            (life, settledCtx) => {
              settledContext = settledCtx;
              // Like Next.js, whose failed entry keeps the root params it read,
              // a joiner selects its key from them before it fails.
              settledRootParamNames =
                settledCtx.readRootParamNames && settledCtx.readRootParamNames.size > 0
                  ? addKnownRootParamNames(id, settledCtx.readRootParamNames)
                  : knownRootParamsByFunctionId.get(id);
              settledCacheControl = {
                revalidate: life.revalidate ?? cacheLifeProfiles.default.revalidate ?? 900,
                expire: life.expire,
                stale: life.stale,
              };
            },
          );
          // Like Next.js, the joiners of a failed fill fail with the leader's
          // error and its metadata, even when the leader's own render suspends
          // on it instead, and when a check after the function settled failed.
          if (propagate && fillLeader) {
            running.catch((error: unknown) =>
              fillLeader.fail(error, {
                cacheKey:
                  settledRootParamNames && settledRootParamNames.size > 0 && rootParams
                    ? coarseCacheKey +
                      computeRootParamsCacheKeySuffix(rootParams, settledRootParamNames)
                    : cacheKey,
                cacheControl: settledCacheControl,
                rejected,
                // `runCachedFunctionWithContext` hands a resolved function's tags
                // and root params to the enclosing cache after the invalid
                // dynamic usage check, before the nested-dynamic check.
                ...(!rejected && settledContext && error !== settledContext.invalidDynamicUsageError
                  ? {
                      parentContribution: {
                        tags: [...settledContext.tags],
                        readRootParamNames: settledContext.readRootParamNames,
                      },
                    }
                  : {}),
              }),
            );
          }
          return running;
        };
        // A background regeneration doesn't feed the request that served the stale value.
        const { result, ctx, effectiveLife, collectedResult } = await (propagate &&
        excludesShortStale
          ? excludeUnprefetchableRejection(run)
          : run());

        const rootParamNames =
          ctx.readRootParamNames && ctx.readRootParamNames.size > 0
            ? addKnownRootParamNames(id, ctx.readRootParamNames)
            : knownRootParamsByFunctionId.get(id);
        // Now that the root params are known, a same-root request computes the
        // specific key: it must find this fill there until the write lands.
        if (propagate && rootParamNames && rootParams) {
          fillLeader?.alias(
            coarseCacheKey + computeRootParamsCacheKeySuffix(rootParams, rootParamNames),
          );
        }

        if (propagate && !(excludesShortStale && isOmittedFromRender(effectiveLife.stale))) {
          // Bubble the cache scope's tags up to the surrounding request so the
          // enclosing page / route-handler ISR entry is tagged for on-demand
          // revalidation (issue #1453). `ctx.tags` already includes any nested
          // child cache's tags via `runCachedFunctionWithContext`.
          propagateCacheTagsToRequest(ctx.tags);
        }
        const revalidateSeconds =
          effectiveLife.revalidate ?? cacheLifeProfiles.default.revalidate ?? 900;

        // Settles once the write below does: a joiner of a fill that then
        // misses in the store must find the entry (Next.js's
        // `saveToCacheHandler` ordering).
        let written: Promise<unknown> | undefined;
        // Serialization ran while the cache ALS was active so lazy Server
        // Component work is reflected in `ctx` before selecting the final key.
        if (collectedResult?.cacheEntry) {
          try {
            let cacheFunctionInvocation: VinextCacheFunctionInvocation | undefined;
            if (!isDevPrivate && options.serverReferenceId && options.encodeInvocation) {
              try {
                cacheFunctionInvocation = {
                  // Like the cache key, a public page cache replays without the
                  // page's searchParams: encoding them would read search params
                  // and turn every cached page render dynamic.
                  encryptedArgs: await options.encodeInvocation(flightArguments),
                  referenceId: options.serverReferenceId,
                  rootParams: Object.fromEntries(
                    Object.entries(rootParams ?? {}).filter((entry) => entry[1] !== undefined),
                  ) as Record<string, string | string[]>,
                  softTags,
                };
              } catch {
                // Some request-local values cannot be replayed after this render.
              }
            }
            const serialized = collectedResult.cacheEntry;
            const cacheValue = {
              kind: "FETCH",
              data: {
                headers: serialized.headers,
                body: serialized.body,
                url: cacheKey,
              },
              tags: ctx.tags,
              revalidate: revalidateSeconds,
              // Every handler round-trips the value, not always `cacheControl`.
              expire: effectiveLife.expire,
              stale: effectiveLife.stale,
            } satisfies CachedFetchValue;
            if (propagate && !isDevPrivate) {
              // Like Next.js, a write failure still leaves the entry for this request.
              retainCompletedCacheInvocation(
                handler,
                completedKey,
                {
                  lastModified: timestamp,
                  value: cacheValue,
                  cacheControl: {
                    revalidate: revalidateSeconds,
                    expire: effectiveLife.expire,
                    stale: effectiveLife.stale,
                  },
                },
                generationRevalidationOrder,
              );
            }
            const cacheContext = {
              fetchCache: true,
              tags: ctx.tags,
              timestamp,
              cacheRead,
              ...missPastRevalidateCtx,
              ...(cacheFunctionInvocation ? { cacheFunctionInvocation } : {}),
              cacheControl: {
                revalidate: revalidateSeconds,
                expire: effectiveLife.expire,
                // Persisted so a later hit re-registers the same claim; otherwise
                // the enclosing render's minimum depends on cache temperature.
                stale: effectiveLife.stale,
              },
            };

            let write: Promise<unknown>;
            if (rootParamNames && rootParamNames.size > 0 && rootParams) {
              const specificCacheKey =
                coarseCacheKey + computeRootParamsCacheKeySuffix(rootParams, rootParamNames);
              const redirectTags = [
                ...ctx.tags,
                ...[...rootParamNames].map((name) => ROOT_PARAM_TAG_PREFIX + name),
              ];
              // Write the useful entry last, once the redirect's write settles. A
              // bounded LRU that can retain only one of the pair must keep the
              // specific value, not the redirect. A failed redirect write still
              // stores the specific value.
              try {
                await handler.set(
                  coarseCacheKey,
                  {
                    kind: "FETCH",
                    data: {
                      headers: { [ROOT_PARAM_REDIRECT_HEADER]: "1" },
                      body: "",
                      url: coarseCacheKey,
                    },
                    tags: redirectTags,
                    revalidate: revalidateSeconds,
                  },
                  {
                    ...cacheContext,
                    tags: redirectTags,
                    // A cold isolate reads the coarse key first.
                    ...(coarseCacheKey === cacheKey
                      ? staleEntry && { staleEntry }
                      : staleRedirect && { staleEntry: staleRedirect }),
                  },
                );
              } catch {
                // The specific entry is still worth storing.
              }
              cacheValue.data.url = specificCacheKey;
              // Like Next.js's `saveToCacheHandler`, a `set()` that throws
              // synchronously is a rejected write.
              write = new Promise((resolve) => {
                resolve(
                  handler.set(specificCacheKey, cacheValue, {
                    ...cacheContext,
                    // The stale entry this write refreshes, so a handler can tell a refresh
                    // from a write.
                    ...(staleEntry && specificCacheKey === cacheKey ? { staleEntry } : {}),
                  }),
                );
              });
            } else {
              write = new Promise((resolve) => {
                resolve(
                  handler.set(cacheKey, cacheValue, {
                    ...cacheContext,
                    ...(staleEntry ? { staleEntry } : {}),
                  }),
                );
              });
            }
            const stored = write.then(
              () => undefined,
              () => {
                // A handler failure skips caching but must not fail the render.
              },
            );
            written = stored;
            // Like Next.js, which queues the write on the work store, a call in a
            // render, Server Action or route handler returns once the (specific
            // entry's) write has started, and the request keeps it alive. A
            // background regeneration is the write, so it waits.
            if (propagate && isInsideWorkStoreScope()) {
              if (isInsideUnifiedScope()) getRequestContext().executionContext?.waitUntil(stored);
            } else {
              await stored;
            }
          } catch {
            // A handler failure skips caching but must not fail the render.
          }
        }

        const finalResult = collectedResult ? collectedResult.result : result;
        if (propagate) {
          const serialized = collectedResult?.cacheEntry;
          // Like Next.js, joiners share the entry whether or not its write
          // succeeds; they only wait for a write that started to settle.
          const fill: SharedCacheFill | null = serialized
            ? {
                serialized,
                tags: ctx.tags,
                revalidationOrder: generationRevalidationOrder,
                readRootParamNames: rootParamNames,
                cacheControl: {
                  revalidate: revalidateSeconds,
                  expire: effectiveLife.expire,
                  stale: effectiveLife.stale,
                },
              }
            : null;
          fillLeader?.settle(written ? written.then(() => fill) : fill);
          retainPrivateResult?.(
            {
              result: finalResult,
              serialized: collectedResult?.cacheEntry ?? null,
              tags: ctx.tags,
              readRootParamNames: rootParamNames,
              life: effectiveLife,
            },
            generationRevalidationOrder,
          );
        }
        // A background regeneration doesn't feed the request that served the stale value.
        return propagate && excludesShortStale
          ? excludeUnprefetchableEntry(effectiveLife.stale, finalResult)
          : finalResult;
      };

      if (
        existing?.value &&
        existing.value.kind === "FETCH" &&
        existing.value.data.headers[VINEXT_RSC_MARKER_HEADER] === "1" &&
        isServableCacheState(existing.cacheState) &&
        // A kept entry was already checked against the revalidations made since
        // it was kept, by readCompletedCacheInvocation.
        (existing === completed ||
          !_hasPendingRevalidatedTag([...(existing.value.tags ?? []), ...softTags]))
      ) {
        try {
          propagateRootParamNamesToParent(knownRootParamsByFunctionId.get(id));
          // A custom handler may return the value without `cacheControl`, or
          // with only part of it; the value carries the same lifetime claim.
          const cacheControl = hitCacheControl(existing.cacheControl, existing.value);
          // An entry the render leaves out contributes neither tags nor life.
          const omitted = excludesShortStale && isOmittedFromRender(cacheControl.stale);
          // Surface the cached entry's tags to the surrounding request so the
          // enclosing page / route-handler ISR entry carries them even on a data
          // cache HIT — otherwise `revalidateTag()` could not evict the rendered
          // output that embeds this cached value (issue #1453).
          if (!omitted) propagateCacheTagsToRequest(existing.value.tags);
          const result = await rsc.createFromReadableStream<TResult>(
            uint8ToStream(base64ToUint8(existing.value.data.body)),
            {},
            { preserveServerReferences: true },
          );
          if (!omitted) recordRequestScopedCacheControl(cacheControl);
          if (!completed && !isDevPrivate) {
            retainCompletedCacheInvocation(
              handler,
              completedKey,
              existing,
              HANDLER_HIT_REVALIDATION_ORDER,
            );
          }
          const hit = {
            serialized: {
              body: existing.value.data.body,
              headers: existing.value.data.headers,
            },
            tags: existing.value.tags ?? [],
            revalidationOrder: HANDLER_HIT_REVALIDATION_ORDER,
            readRootParamNames: knownRootParamsByFunctionId.get(id),
            cacheControl,
          } satisfies SharedCacheFill;
          fillLeader?.settle(hit);
          retainPrivateResult?.(
            {
              ...hit,
              result,
              life: hit.cacheControl && cacheControlToLife(hit.cacheControl),
            },
            HANDLER_HIT_REVALIDATION_ORDER,
          );
          if (
            existing.cacheState === "stale" &&
            // The regeneration observed before the lookup may have finished since.
            observedRevalidation === undefined &&
            // Another may have started since the lookup began.
            !backgroundRevalidations.has(cacheKey)
          ) {
            const staleEntry = existing;
            regenerateInBackground(id, cacheKey, () => generate(false, staleEntry));
          }
          return excludesShortStale
            ? excludeUnprefetchableEntry(cacheControl.stale, result)
            : result;
        } catch {
          // Corrupted entry, fall through to re-execute
        }
      }

      const generation = generate(true, existing?.cacheState ? existing : undefined);
      // Like Next.js, the joiners of a failed fill fail with the leader's error.
      if (fillLeader) {
        generation.catch((error: unknown) => fillLeader.fail(error, { cacheKey, rejected: false }));
      }
      return generation;
    };
    return runWithUseCacheFillTimeout(fillTimeout, () =>
      trackPprFallbackShellCacheTask(() => {
        const inputTimeout = replay ? undefined : startUseCacheInputTimeout(fillTimeout);
        const lookup = lookupAndFill(inputTimeout);
        if (inputTimeout) lookup.then(inputTimeout.clear, inputTimeout.clear);
        // A failed function has already failed the fill (only the first
        // settlement counts); any other failure lets joiners run their own lookup.
        lookup.catch(() => registeredFillLeader?.settle(null));
        // The call's read of the owning prerender ends when it settles.
        if (fillTimeout?.track) {
          const endRead = () => fillTimeout.endRead?.();
          lookup.then(endRead, endRead);
        }
        return lookup;
      }, cacheVariant),
    );
  };

  // The caller's call to `cachedFn` reaches `invoke` synchronously, so a stack
  // captured from `cachedFn` starts at the caller.
  const cachedFn: (...args: TArgs) => Promise<TResult> = memoizeInCacheScope((...args: TArgs) =>
    invoke(args, cachedFn),
  );
  const replayFn = (data: CacheFlightArguments) => invoke([] as unknown as TArgs, replayFn, data);
  replayableFunctions.set(cachedFn, replayFn);

  // Preserve the original function's arity on the wrapper. The wrapper is
  // declared as `(...args)` (arity 0), which hides the original signature.
  // Callers like `resolveModuleMetadata` rely on `fn.length` to decide whether
  // to pass optional arguments (e.g. the `parent` metadata) — matching Next.js,
  // which omits the `parent` argument when a cached `generateMetadata` does not
  // declare/use it, so non-serializable parent values (like a `URL`
  // `metadataBase`) never reach the cache-key encoder.
  // Function `length` is always `configurable: true` per spec, so this is safe.
  Object.defineProperty(cachedFn, "length", { value: fn.length, configurable: true });

  // Tag the wrapper so callers (e.g. the OTel tracer extension) can detect
  // that this is a "use cache" function without relying on React server
  // reference internals.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (cachedFn as any)[USE_CACHE_FUNCTION_SYMBOL] = true;

  if (options.acceptsSecondArgument !== undefined) {
    Reflect.set(cachedFn, USE_CACHE_ACCEPTS_SECOND_ARGUMENT_SYMBOL, options.acceptsSecondArgument);
  }

  return cachedFn;
}

/** Memoize in one React render without skipping cache guards or scoped serialization. */
export function memoizeInCacheScope<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => TResult,
): (...args: TArgs) => TResult {
  const memoized = reactCache(
    (
      _parent: CacheContext | undefined,
      _workUnit: ReturnType<typeof workUnitAsyncStorage.getStore>,
      _unstable: boolean,
      ...args: TArgs
    ) => fn(...args),
  );
  return (...args) =>
    memoized(
      cacheContextStorage.getStore(),
      workUnitAsyncStorage.getStore(),
      unstableCacheContextStorage.getStore() === true,
      ...args,
    );
}

/** @internal Symbol used to identify "use cache" wrapper functions. */
const USE_CACHE_FUNCTION_SYMBOL = Symbol.for("vinext.useCacheFunction");
/** @internal Symbol carrying transform-derived cached function argument metadata. */
const USE_CACHE_ACCEPTS_SECOND_ARGUMENT_SYMBOL = Symbol.for("vinext.useCacheAcceptsSecondArgument");

/** Whether a loaded server reference is a transformed `"use cache"` function. */
export function isUseCacheFunction(
  value: unknown,
): value is (...args: unknown[]) => Promise<unknown> {
  return isUseCacheFunctionReference(value);
}

function throwPrivateUseCacheInsidePublicUseCacheError(): never {
  const error = new Error(
    '"use cache: private" must not be used within "use cache". It can only be nested inside of another "use cache: private".',
  );
  const ctx = getRequestContext();
  if (ctx) ctx.invalidDynamicUsageError = error;
  throw error;
}

function throwPrivateUseCacheInsideUnstableCacheError(): never {
  const error = new Error('"use cache: private" must not be used within `unstable_cache()`.');
  const ctx = getRequestContext();
  if (ctx) ctx.invalidDynamicUsageError = error;
  throw error;
}

function throwPrivateUseCacheOutsideRequestError(): never {
  const error = new Error('"use cache: private" cannot be used outside of a request context.');
  const ctx = getRequestContext();
  if (ctx) ctx.invalidDynamicUsageError = error;
  throw error;
}

/**
 * A `"use cache"` hit's lifetime claim: each field the handler's `cacheControl`
 * defines, else the one stored in the value. A handler that serializes the
 * value as JSON turns an infinite lifetime into `null`, which reads as no
 * claim: like `Infinity`, it doesn't lower the enclosing minimum.
 */
function hitCacheControl(
  cacheControl: CacheControlMetadata | undefined,
  value: CachedFetchValue,
): CacheControlMetadata {
  const seconds = (field: unknown) => (typeof field === "number" ? field : undefined);
  return {
    revalidate: cacheControl?.revalidate ?? seconds(value.revalidate) ?? false,
    expire: cacheControl?.expire ?? seconds(value.expire),
    stale: cacheControl?.stale ?? seconds(value.stale),
  };
}

function cacheControlToLife(cacheControl: CacheControlMetadata): CacheLifeConfig {
  return {
    // `false` is an indefinite lifetime and does not constrain the enclosing
    // scope's finite revalidation window.
    revalidate: cacheControl.revalidate === false ? undefined : cacheControl.revalidate,
    expire: cacheControl.expire,
    stale: cacheControl.stale,
  };
}

function recordRequestScopedCacheControl(cacheControl: CacheControlMetadata | undefined): void {
  if (cacheControl === undefined) return;
  // A hit must contribute the same claim its producing execution did — to the
  // enclosing cache scope when nested, else to the request (like the MISS
  // path's `propagateCacheLife`); otherwise the inner claim vanishes once the
  // outer entry goes warm.
  const parentCtx = cacheContextStorage.getStore();
  propagateCacheLife(parentCtx, cacheControlToLife(cacheControl));

  // A warm nested HIT must preserve the same dynamic-cache validation as the
  // MISS that produced it. The persisted cache-control fields already contain
  // the values Next.js checks at the cache read site, so derive the signal
  // from them instead of extending the stored payload. Capture the current
  // inner-cache call site while it is still on the stack; the enclosing scope
  // later applies its explicit cacheLife suppression exactly as on a MISS.
  if (
    parentCtx &&
    parentCtx.variant !== "private" &&
    (cacheControl.revalidate === 0 ||
      (cacheControl.expire !== undefined && cacheControl.expire < DYNAMIC_EXPIRE))
  ) {
    const error = new NestedDynamicUseCacheError();
    if (typeof Error.captureStackTrace === "function") {
      Error.captureStackTrace(error, recordRequestScopedCacheControl);
    }
    parentCtx.dynamicNestedCacheError ??= error;
  }
}

/**
 * Bubble a `"use cache"` scope's tags toward where they can drive invalidation.
 *
 * When this cache is nested inside another (`parentCtx` present), the tags flow
 * into the parent scope so they end up on the outer cache entry — mirroring
 * Next.js's `propagateCacheLifeAndTagsToRevalidateStore`. The outermost scope
 * (no parent) instead records onto the surrounding request's collected tags, so
 * the enclosing page / route-handler ISR entry carries them and `revalidateTag`
 * can evict the rendered output (issue #1453).
 *
 * Used by both the data cache HIT and MISS paths. On MISS the parent-bubble for
 * the *executed* scope also happens in `runCachedFunctionWithContext`; this keeps
 * the HIT path (where that function never runs) correct without dropping a nested
 * inner entry's stored tags. Deduped to keep tag lists tidy.
 */
function propagateCacheTagsToRequest(tags: readonly string[] | undefined): void {
  if (!tags || tags.length === 0) return;
  const parentCtx = cacheContextStorage.getStore();
  if (parentCtx) {
    for (const tag of tags) {
      if (!parentCtx.tags.includes(tag)) {
        parentCtx.tags.push(tag);
      }
    }
    return;
  }
  addCollectedRequestTags(tags);
}

// ---------------------------------------------------------------------------
// Helper: execute function within cache context
// ---------------------------------------------------------------------------

// oxlint-disable-next-line @typescript-eslint/no-explicit-any
async function executeWithContext<T extends (...args: any[]) => Promise<any>>(
  fn: T,
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  args: any[],
  variant: string,
  rsc: RscModule,
  onRejected?: (life: CacheLifeConfig) => void,
): Promise<{
  result: Awaited<ReturnType<T>>;
  cacheable: boolean;
  serialized?: SerializedCacheResult["cacheEntry"];
  ctx: CacheContext;
  effectiveLife: CacheLifeConfig;
  stale: number | undefined;
}> {
  const { result, collectedResult, ctx, effectiveLife } = await runCachedFunctionWithContext<
    T,
    SerializedCacheResult<Awaited<ReturnType<T>>> | null
  >(
    fn,
    args,
    variant,
    (value, _ctx, signal) => serializeCacheResult(value, rsc, signal),
    onRejected,
  );
  return {
    result: collectedResult ? collectedResult.result : result,
    cacheable: collectedResult?.cacheEntry !== null,
    serialized: collectedResult?.cacheEntry,
    ctx,
    effectiveLife,
    stale: effectiveLife.stale,
  };
}

/**
 * Core helper that runs a cached function with context, handles nested-dynamic
 * cache-life error propagation, and calls an optional post-execution callback.
 *
 * When the current execution is nested inside another public "use cache",
 * we eagerly capture a NestedDynamicUseCacheError at the entry point. After
 * execution, if the inner resolved a dynamic cache life (revalidate === 0 or
 * expire < DYNAMIC_EXPIRE), we propagate the captured error to the outer
 * context. If this (outer) cache itself lacks an explicit cacheLife for the
 * relevant dynamic field, we throw the appropriate nested-dynamic error with
 * the inner's stack as `cause`.
 *
 * Callers and propagation paths:
 * - Shared cache MISS (`registerCachedFunction`, production): allocates the
 *   eager error only when the inner is nested inside a public parent, and
 *   propagates its cache life/dynamicNestedCacheError up to the parent.
 * - Private variant (`"use cache: private"`): always reaches here via
 *   `executeWithContext`. The variant is excluded from being a *parent* that
 *   throws (see the `parentCtx.variant !== "private"` guard below). Entry into
 *   a private cache from a public parent is rejected earlier to prevent request
 *   data from flowing into a shared cache entry.
 * - Dev mode (`registerCachedFunction`, NODE_ENV=development): skips the
 *   shared cache and always reaches here via `executeWithContext`.
 *
 * In all three paths, this helper propagates the resolved life to the
 * enclosing cache scope, or to the request when there is none and the render
 * doesn't leave the entry out (`isOmittedFromRender`). The
 * request-scoped store uses minimum-wins accumulation, so the order of
 * sibling caches does not affect correctness.
 */
type CachedFunctionResult<T, TCollected> = {
  result: T;
  ctx: CacheContext;
  effectiveLife: CacheLifeConfig;
  collectedResult: TCollected | undefined;
};

async function runCachedFunctionWithContext<
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  T extends (...args: any[]) => Promise<any>,
  TCollected = never,
>(
  fn: T,
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  args: any[],
  variant: string,
  collectResult?: (
    result: PromiseLike<Awaited<ReturnType<T>>>,
    context: CacheContext,
    /** Aborted when the fill times out, to stop the render collecting it. */
    signal?: AbortSignal,
  ) => Promise<TCollected>,
  /** Called with the resolved life when `fn` rejects, before the rejection propagates. */
  onRejected?: (life: CacheLifeConfig) => void,
  // A private scope's request headers and cookies, when the caller already took them.
  privateRequest?: ReturnType<typeof getRequestHeadersAndCookies>,
  /**
   * Called with the resolved life and the scope's context once `fn` settles,
   * before any check that can still fail the call.
   */
  onSettled?: (life: CacheLifeConfig, ctx: CacheContext) => void,
): Promise<CachedFunctionResult<Awaited<ReturnType<T>>, TCollected>> {
  const parentCtx = cacheContextStorage.getStore();

  // Eagerly capture an error at the call site if we're inside a public cache.
  // Private parents are intentionally excluded — "use cache: private" is
  // dynamic-by-definition and never triggers the throw upstream.
  //
  // `Error.captureStackTrace` is a V8-specific API (Node.js, Cloudflare
  // Workers, Chrome). It is guarded for robustness in case vinext is ever
  // run under a non-V8 runtime (e.g. JavaScriptCore in Bun); the `super()`
  // call in the `Error` constructor already captures a stack — the
  // captureStackTrace call just trims the constructor frame.
  //
  // Performance note: this allocation runs for every nested public cache
  // call, including those where the inner ultimately resolves a non-dynamic
  // cache life — in which case the error is silently discarded later. This
  // matches Next.js, which captures eagerly so the resulting `cause` points
  // at the original `"use cache"` call site rather than the post-execution
  // detection point. If a future profile ever shows this as a hot-path
  // bottleneck for cache-heavy workloads, switching to a lazy capture would
  // be the optimization — at the cost of less useful stack frames.
  let eagerError: Error | undefined;
  if (parentCtx && parentCtx.variant !== "private") {
    eagerError = new NestedDynamicUseCacheError();
    if (typeof Error.captureStackTrace === "function") {
      Error.captureStackTrace(eagerError, runCachedFunctionWithContext);
    }
  }

  const ctx: CacheContext = {
    tags: [],
    lifeConfigs: [],
    nestedLifeConfigs: [],
    variant: variant || "default",
    readRootParamNames: new Set(),
    hasExplicitRevalidate: false,
    hasExplicitExpire: false,
    dynamicNestedCacheError: undefined,
    invalidDynamicUsageError: undefined,
  };
  if (variant === "private") {
    const request = privateRequest ?? getPrivateScopeRequest();
    ctx.requestCookies = request?.cookies;
    ctx.requestHeaders = request?.headers;
  }

  let collectedResult: TCollected | undefined;
  const workUnitType: "cache" | "private-cache" = variant === "private" ? "private-cache" : "cache";
  let result: Awaited<ReturnType<T>>;
  let effectiveLife: CacheLifeConfig;
  let rejected = false;
  const fillTimeout = startUseCacheFillTimeout();
  try {
    const execution = workUnitAsyncStorage.run({ type: workUnitType }, () =>
      cacheContextStorage.run(ctx, async () => {
        if (!collectResult) return await fn(...args);
        // Like Next.js's `createLazyResult`, the function only runs once the
        // collector awaits it. Serialization awaits it inside its Flight render,
        // so the function body and the components it returns share that
        // render's React.cache scope.
        let value: Promise<Awaited<ReturnType<T>>> | undefined;
        const lazyValue: PromiseLike<Awaited<ReturnType<T>>> = {
          // oxlint-disable-next-line unicorn/no-thenable
          then: (onFulfilled, onRejected) =>
            (value ??= new Promise((resolve) => resolve(fn(...args)))).then(
              onFulfilled,
              onRejected,
            ),
        };
        collectedResult = await collectResult(lazyValue, ctx, fillTimeout?.signal);
        return await lazyValue;
      }),
    );
    // A fill that times out is abandoned: like Next.js, the call fails with
    // the timeout error even if the function never settles.
    result = await (fillTimeout ? Promise.race([execution, fillTimeout.promise]) : execution);
  } catch (error) {
    rejected = true;
    throw error;
  } finally {
    fillTimeout?.clear();
    // Sequencing invariant: this must run after `fn(...args)` settles. By
    // then every nested cache has finished and pushed its own life into
    // `ctx.nestedLifeConfigs` (it sees `ctx` as its `parentCtx`). Like
    // Next.js, whose `collectResult` also reads an errored stream, a failed
    // function still propagates: a cached page that calls `cacheLife()` and
    // then `notFound()` keeps its lifetime.
    effectiveLife = resolveCacheLife(ctx);
    // Like Next.js, a private cache in dev is forced to `revalidate: 0` and a
    // 5-minute `expire`, so its persisted entry is always served stale while a
    // fresh one is warmed in the background.
    if (ctx.variant === "private" && isDevelopment()) {
      effectiveLife = { ...effectiveLife, revalidate: 0, expire: DYNAMIC_EXPIRE };
    }
    // An outermost entry the render leaves out doesn't reach the request
    // (`isOmittedFromRender`). A private cache is never left out.
    if (variant === "private" || !isOmittedFromRender(effectiveLife.stale)) {
      propagateCacheLife(parentCtx, effectiveLife);
    }
    // Propagate the eager error to the parent if this inner cache resolved
    // dynamic, alongside the life it explains. `??=` keeps the first dynamic
    // child as the cause, matching Next.js: see `dynamicNestedCacheError ??=`
    // in packages/next/src/server/use-cache/use-cache-wrapper.ts.
    if (
      parentCtx &&
      eagerError &&
      (effectiveLife.revalidate === 0 ||
        (effectiveLife.expire !== undefined && effectiveLife.expire < DYNAMIC_EXPIRE))
    ) {
      parentCtx.dynamicNestedCacheError ??= eagerError;
    }
    onSettled?.(effectiveLife, ctx);
    if (rejected) onRejected?.(effectiveLife);
  }

  if (ctx.invalidDynamicUsageError) {
    throw ctx.invalidDynamicUsageError;
  }

  // Like the sequencing invariant above, this holds for both sequential inner
  // calls (`await innerA(); await innerB()`) and parallel ones
  // (`await Promise.all([innerA(), innerB()])`): `fn`'s returned promise only
  // settles once every nested call it awaits has propagated.
  if (parentCtx) {
    // Bubble this inner cache's tags into the parent cache scope so the
    // outer entry (and ultimately the request) is invalidated when a tag
    // declared by a nested `"use cache"` is revalidated. Matches Next.js's
    // `propagateCacheLifeAndTagsToRevalidateStore`. Deduped to keep the
    // parent's tag list tidy across many nested calls (issue #1453).
    for (const tag of ctx.tags) {
      if (!parentCtx.tags.includes(tag)) {
        parentCtx.tags.push(tag);
      }
    }
    // Like Next.js, a private parent tracks root params too: in dev its
    // persisted entry is keyed by them.
    for (const name of ctx.readRootParamNames ?? []) {
      parentCtx.readRootParamNames?.add(name);
    }
  }

  // If a nested inner cache propagated a dynamic life into this context,
  // and this outer cache lacks an explicit cacheLife for the relevant field,
  // throw the nested-dynamic error now.
  //
  // Like Next.js, this checks the entry's resolved `revalidate`/`expire`
  // together with `hasExplicitRevalidate`/`hasExplicitExpire`, per field. An
  // explicit field is the entry's value (it wins over nested lives), so a
  // dynamic value without one can only come from a nested cache, while an
  // outer that explicitly chose a dynamic value itself is allowed.
  //
  // If both `revalidate === 0` and `expire < DYNAMIC_EXPIRE` are true,
  // only the revalidate error is thrown (the expire branch is unreachable),
  // matching Next.js which surfaces `revalidate: 0` first.
  //
  // Like Next.js (`shouldReportNestedCacheError` in use-cache-wrapper.ts),
  // the error is only reported when the app's `default` profile is itself
  // prerenderable. When next.config makes it dynamic (`revalidate: 0` or an
  // `expire` under 5 minutes), Next.js already leaves every cache out of the
  // static shell by default, so a nested short-lived cache is just a dynamic
  // hole there. vinext has no static shell with holes to store yet, so it
  // still prerenders such an entry; this gate only stops the error.
  //
  // The throw is gated on either the build's prerender phase
  // (`VINEXT_PRERENDER=1`, set by build/prerender.ts when running prerender)
  // or development mode. This matches Next.js, which only throws when the
  // work unit type is `prerender` or `request` in development (see
  // use-cache-wrapper.ts cases 'prerender'/'request' at the read site).
  // Production dynamic SSR is not subject to the throw — a runtime request
  // that nests a dynamic cache inside a non-cacheLife() outer will just run
  // both functions; the outer simply won't be cached (its effective
  // revalidate resolves to the nested 0). The error messages explicitly say "not
  // allowed during prerendering" — outside prerendering/dev, surfacing the
  // throw would be misleading and would diverge from Next.js.
  //
  const shouldThrow =
    typeof process !== "undefined" &&
    (process.env.VINEXT_PRERENDER === "1" || process.env.NODE_ENV === "development");
  const defaultCacheLife = cacheLifeProfiles.default;
  const shouldReportNestedCacheError =
    ctx.dynamicNestedCacheError !== undefined &&
    defaultCacheLife.revalidate !== 0 &&
    (defaultCacheLife.expire === undefined || defaultCacheLife.expire >= DYNAMIC_EXPIRE);
  if (shouldThrow && shouldReportNestedCacheError) {
    if (effectiveLife.revalidate === 0 && !ctx.hasExplicitRevalidate) {
      throw new Error(getNestedCacheZeroRevalidateErrorMessage(), {
        cause: ctx.dynamicNestedCacheError,
      });
    }
    if (
      effectiveLife.expire !== undefined &&
      effectiveLife.expire < DYNAMIC_EXPIRE &&
      !ctx.hasExplicitExpire
    ) {
      throw new Error(getNestedCacheShortExpireErrorMessage(), {
        cause: ctx.dynamicNestedCacheError,
      });
    }
  }

  return { result, ctx, effectiveLife, collectedResult };
}

function isPagePropsObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function replaceArgument(args: readonly unknown[], index: number, value: unknown): unknown[] {
  const result = [...args];
  result[index] = value;
  return result;
}

/**
 * Response Store replay args for a public page cache: drop `searchParams` from
 * the page props at `index` (after a capture envelope, if any), as Next.js does
 * for the serialized arguments (use-cache-wrapper.ts, `isPageSegmentFunction`).
 * The replay regains page semantics from `CacheFlightArguments.pagePropsIndex`.
 */
function toReplayablePageArgs(args: readonly unknown[], index: number): unknown[] {
  const props = args[index];
  if (!isPagePropsObject(props)) return [...args];
  const { searchParams: _searchParams, ...pageProps } = props;
  return replaceArgument(args, index, pageProps);
}

/**
 * Run `fn` with an erroring `searchParams` in the page props at `index` when
 * they have none (they are omitted from a public page cache's arguments, and
 * from a Response Store replay of them), instead of `undefined`.
 */
function withErroringPageSearchParams<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
  index: number,
): (...args: TArgs) => Promise<TResult> {
  return (...args) => {
    const props = args[index];
    if (!isPagePropsObject(props) || "searchParams" in props) return fn(...args);
    // Made inside the cache scope, so it can record an access on this scope.
    return fn(
      ...(replaceArgument(args, index, {
        ...props,
        searchParams: makeErroringPageSearchParams(),
      }) as TArgs),
    );
  };
}

// Next.js's `wellKnownProperties` (shared/lib/utils/reflect-utils.ts). Unlike
// `isWellKnownProperty`, `value` and `error` aren't reserved, so reading them
// throws unless React wrote them onto the promise.
function isNextWellKnownProperty(prop: string): boolean {
  return prop !== "value" && prop !== "error" && isWellKnownProperty(prop);
}

/**
 * Ported from Next.js's `makeErroringSearchParamsForUseCache`
 * (server/request/search-params.ts): reading `then` or a param throws, and
 * everything else reads the underlying promise, with methods bound to it.
 */
function makeErroringPageSearchParams(): Promise<Record<string, never>> {
  // Like Next.js, which closes over the workStore, an access records the
  // invalid use on the cache scope and request the value was made for, even
  // after it escapes the cache function.
  const cacheContext = cacheContextStorage.getStore() ?? null;
  const requestContext = isInsideUnifiedScope() ? getRequestContext() : null;
  const promise = Promise.resolve({});
  return new Proxy(promise, {
    get(target, prop, receiver) {
      if (
        !Object.hasOwn(target, prop) &&
        typeof prop === "string" &&
        (prop === "then" || !isNextWellKnownProperty(prop))
      ) {
        const error = createUseCacheAccessError("searchParams");
        if (cacheContext) cacheContext.invalidDynamicUsageError ??= error;
        // A cache the value escaped into must not store a result either.
        const activeCacheContext = cacheContextStorage.getStore();
        if (activeCacheContext && activeCacheContext !== cacheContext) {
          activeCacheContext.invalidDynamicUsageError ??= error;
        }
        if (requestContext) recordInvalidDynamicUsageError(requestContext, error);
        throw error;
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

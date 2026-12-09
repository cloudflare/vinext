import {
  createPprFallbackShellSuspensePromiseForState,
  getPprFallbackShellState,
  recordPprFallbackShellVaryParams,
  registerPprFallbackShellVaryElement,
  type PprFallbackShellState,
} from "./ppr-fallback-shell.js";
import {
  isOwnPropertyCheck,
  isWellKnownProperty,
  type WellKnownProperty,
} from "./internal/thenable-well-known-properties.js";
import {
  RENDER_STAGES_BY_DATA_KIND,
  type StagedRenderingController,
} from "./internal/staged-rendering.js";
import { workUnitAsyncStorage } from "./internal/work-unit-async-storage.js";
import { getCurrentRootParams } from "./root-params.js";

function hasParamProperty<T extends Record<string, unknown>>(obj: T, prop: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, prop);
}

export type ThenableParams<T extends Record<string, unknown>> = Promise<T> &
  Omit<T, WellKnownProperty>;

export type ThenableParamsObserver = Readonly<{
  observeParamAccess: (keys: readonly string[]) => void;
  /**
   * Runs when `then` is read, and when `catch` or `finally` is called (they
   * read `then` on a native promise). Throwing here fails the read itself
   * before React counts any pending work, as Next.js does.
   */
  observeThenRead?: () => void;
  /**
   * Runs a continuation's work on the promise it returns instead: the params
   * resolve once `continueWith` runs, which observes them. Called on every
   * continuation, so it returns the same promise each time. A Proxy over the
   * params Proxy can't do this, as it would count React's `status`/`reason`
   * bookkeeping as reads.
   */
  deferContinuation?: (continueWith: () => Promise<unknown>) => Promise<unknown>;
}>;

/** Whether the thenable holds search params, whose reads vary on `?`. */
export type ThenableParamsOptions = Readonly<{
  /**
   * The element the params are given to: a layout, template or slot wire id,
   * or `__PAGE__` / `__HEAD__` for the page and its metadata. A shell that
   * records vary params records this thenable's reads under it too
   * (`PprFallbackShellState.varyParamsByElement`).
   */
  elementId?: string;
  isSearchParams?: boolean;
}>;

const paramsState = new WeakMap<
  object,
  {
    plain: Record<string, unknown>;
    observer: ThenableParamsObserver | undefined;
    fallbackShellState: PprFallbackShellState | null;
    options: ThenableParamsOptions | undefined;
    varyShellState: PprFallbackShellState | null;
  }
>();

function getParamsState(value: unknown) {
  return value !== null && typeof value === "object" ? paramsState.get(value) : undefined;
}

/** Serialize backing values without reading a framework fallback-key proxy. */
export function getFallbackParamsSnapshot(
  value: unknown,
): Promise<Record<string, unknown>> | undefined {
  const state = getParamsState(value);
  return state?.fallbackShellState ? Promise.resolve(state.plain) : undefined;
}

/** Reattach only framework metadata; argument values always come from the decoder. */
export function restoreThenableParams<T extends Record<string, unknown>>(
  decoded: T,
  original: unknown,
): ThenableParams<T> {
  const state = getParamsState(original);
  return createThenableParams(
    decoded,
    state?.observer,
    state?.fallbackShellState ?? null,
    state?.options,
    state?.varyShellState ?? null,
  );
}

function observeParamKeys(
  observer: ThenableParamsObserver | undefined,
  keys: readonly string[],
): void {
  if (observer) {
    observer.observeParamAccess(keys);
  }
}

function observeAllParamKeys<T extends Record<string, unknown>>(
  observer: ThenableParamsObserver | undefined,
  plain: T,
): void {
  observeParamKeys(observer, Object.keys(plain));
}

function observeReadableParamKeys<T extends Record<string, unknown>>(
  observer: ThenableParamsObserver | undefined,
  plain: T,
): void {
  const keys = Object.keys(plain).filter((key) => !isWellKnownProperty(key));
  observeParamKeys(observer, keys);
}

function isPromiseContinuation(prop: PropertyKey): boolean {
  return prop === "then" || prop === "catch" || prop === "finally";
}

/**
 * Wrap a `Promise<T>` with a proxy that also exposes param properties for
 * synchronous access. TypeScript cannot prove this hybrid shape statically,
 * so the single `as ThenableParams<T>` cast is isolated here.
 */
function createThenableParamsProxy<T extends Record<string, unknown>>(
  promise: Promise<T>,
  handler: ProxyHandler<Promise<T>>,
): ThenableParams<T> {
  return new Proxy(promise, handler) as ThenableParams<T>;
}

export function makeThenableParams<T extends Record<string, unknown>>(
  obj: T,
  observer?: ThenableParamsObserver,
  options?: ThenableParamsOptions,
): ThenableParams<T> {
  const shellState = getPprFallbackShellState();
  return createThenableParams(obj, observer, shellState, options, shellState);
}

/** The optional catch-all params of a route pattern, such as `slug` in `/:slug*`. */
function getOptionalCatchAllParamNames(routePattern: string): string[] {
  return routePattern
    .split("/")
    .filter((part) => part.startsWith(":") && part.endsWith("*"))
    .map((part) => part.slice(1, -1));
}

/**
 * The values `then` resolves to while a shell records its vary params: reading
 * a key records it, and enumerating the keys records them all, the route's
 * optional catch-alls included, since which keys are present varies too. Like
 * Next.js's `createVaryingParams`.
 */
function createVaryingParams<T extends Record<string, unknown>>(
  plain: T,
  recordRead: (key: string) => void,
  recordEnumeration: () => void,
): T {
  return new Proxy(plain, {
    get(target, prop, receiver) {
      if (typeof prop === "string") recordRead(prop);
      return Reflect.get(target, prop, receiver);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === "string") recordRead(prop);
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    has(target, prop) {
      if (typeof prop === "string") recordRead(prop);
      return Reflect.has(target, prop);
    },
    ownKeys(target) {
      recordEnumeration();
      return Reflect.ownKeys(target);
    },
  });
}

/**
 * In a staged navigation render, awaiting params or search params resolves at
 * their data kind's stage, as Next.js's `createStagedRenderParamsImpl`
 * (server/request/params.ts:546-590, v16.4.6) and
 * `createStagedRenderSearchParams` (server/request/search-params.ts:324-345)
 * do: search params, and params the build left to the route's fallback
 * shell for this path (`stagedFallbackParams`), at `runtimeUrlData`, after the
 * static stage the client caches; other params at `staticUrlData.static`,
 * inside it; no params at once. Null when nothing waits. Synchronous access
 * still reads the values at once.
 */
function createStagedParamsPromise<T extends Record<string, unknown>>(
  stagedRendering: StagedRenderingController,
  value: T,
  /** The plain values: `value` may be a vary proxy, whose enumeration records. */
  plain: Record<string, unknown>,
  options: ThenableParamsOptions | undefined,
  /** Whether the render is a runtime prerender (a runtime prefetch). */
  isRuntimePrerender = false,
  /** The request store's `stagedFallbackParams`. */
  stagedFallbackParams: ReadonlySet<string> | null = null,
): Promise<T> | null {
  if (isRuntimePrerender) {
    return createRuntimePrerenderParamsPromise(stagedRendering, value, plain, options);
  }
  if (options?.isSearchParams) {
    return stagedRendering.delayUntilStage(
      RENDER_STAGES_BY_DATA_KIND.runtimeUrlData,
      "searchParams",
      value,
    );
  }
  const names = Object.keys(plain);
  if (names.length === 0) return null;
  if (stagedFallbackParams && names.some((name) => stagedFallbackParams.has(name))) {
    return stagedRendering.delayUntilStage(
      RENDER_STAGES_BY_DATA_KIND.runtimeUrlData,
      "params",
      value,
    );
  }
  // Root params may be in a shell, so when every param is one they resolve
  // at once (Next.js's createStagedRenderParamsImpl, server/request/params.ts:567-604).
  const rootParams = getCurrentRootParams();
  if (rootParams && names.every((name) => Object.hasOwn(rootParams, name))) return null;
  return stagedRendering.delayUntilStage(
    RENDER_STAGES_BY_DATA_KIND.staticUrlData.static,
    "params",
    value,
  );
}

/**
 * In a runtime prerender, as Next.js's `createRuntimePrerenderParams`
 * (server/request/params.ts:410-459, v16.4.6) and
 * `createRuntimePrerenderSearchParams` (search-params.ts:237-274): params
 * and search params resolve at `runtimeUrlData`, so the session shell before
 * it is the same for every URL of the route. Root params, which a shell may
 * hold, and no params resolve at once. A render that ends before
 * `runtimeUrlData` (an App Shell) leaves them to a hole.
 */
function createRuntimePrerenderParamsPromise<T extends Record<string, unknown>>(
  stagedRendering: StagedRenderingController,
  value: T,
  plain: Record<string, unknown>,
  options: ThenableParamsOptions | undefined,
): Promise<T> | null {
  const isSearchParams = options?.isSearchParams === true;
  if (!isSearchParams) {
    const names = Object.keys(plain);
    if (names.length === 0) return null;
    const rootParams = getCurrentRootParams();
    if (rootParams && names.every((name) => Object.hasOwn(rootParams, name))) return null;
  }
  const stage = RENDER_STAGES_BY_DATA_KIND.runtimeUrlData;
  if (stagedRendering.finalStage !== null && stagedRendering.finalStage < stage) {
    const shellState = getPprFallbackShellState();
    const expression = isSearchParams ? "`searchParams`" : "`params`";
    return shellState
      ? createPprFallbackShellSuspensePromiseForState<T>(shellState, expression)
      : new Promise<T>(() => {});
  }
  return stagedRendering.delayUntilStage(stage, isSearchParams ? "searchParams" : "params", value);
}

function createThenableParams<T extends Record<string, unknown>>(
  obj: T,
  observer: ThenableParamsObserver | undefined,
  fallbackShellState: PprFallbackShellState | null,
  options: ThenableParamsOptions | undefined,
  varyShellState: PprFallbackShellState | null,
): ThenableParams<T> {
  const plain = { ...obj };
  // A shell that records its vary params records each read: search params as
  // `?`, as Next.js's `createVaryingSearchParams` does.
  const varyShell = varyShellState?.varyParams ? varyShellState : null;
  if (varyShell && options?.elementId !== undefined) {
    registerPprFallbackShellVaryElement(varyShell, options.elementId);
  }
  // A well-known key reads the promise, unless the resolved values hold it.
  const recordVaryRead = (key: string) => {
    if (varyShell === null || (isWellKnownProperty(key) && !hasParamProperty(plain, key))) return;
    recordPprFallbackShellVaryParams(
      varyShell,
      [options?.isSearchParams ? "?" : key],
      options?.elementId,
    );
  };
  const recordVaryEnumeration = () => {
    if (varyShell === null) return;
    recordPprFallbackShellVaryParams(
      varyShell,
      options?.isSearchParams
        ? ["?"]
        : [...Object.keys(plain), ...getOptionalCatchAllParamNames(varyShell.routePattern)],
      options?.elementId,
    );
  };
  const fallbackParamNames =
    fallbackShellState &&
    Object.keys(plain).some((key) => fallbackShellState.fallbackParamNames.has(key))
      ? fallbackShellState.fallbackParamNames
      : null;
  // Like Next.js's prerender (`makeHangingSearchParams`), a document shell or
  // a static shell prefetch leaves its search params to holes, so every query
  // string shares it. A runtime prefetch renders them.
  const isShellSearchParams =
    options?.isSearchParams === true &&
    fallbackShellState !== null &&
    !fallbackShellState.isRuntimePrefetch;
  // Its reads are holes, not dynamic reads of the shell.
  if (isShellSearchParams) observer = undefined;
  let fallbackShellPromise: Promise<T> | null = null;
  let fallbackShellPromiseController: AbortController | null = null;

  function getFallbackShellPromise(): Promise<T> | null {
    // `fallbackParamNames` is non-null only when this params object was built
    // inside a fallback-shell scope that owns one of these keys, so the
    // originating `fallbackShellState` is captured here rather than re-read
    // lazily from the ALS store. Capturing keeps fallback-key access suspending
    // against the shell that produced this object even if the object escapes
    // the ALS scope before the key is read — without it, an out-of-scope read
    // would return `null` and silently leak the raw `[slug]` placeholder (and
    // diverge between the `get` and `getOwnPropertyDescriptor` traps).
    // Promise creation stays lazy so the dynamic-boundary side effects only
    // fire on the first continuation or fallback-key access.
    if ((!fallbackParamNames && !isShellSearchParams) || !fallbackShellState) return null;
    // `preparePprFallbackShellFinalRender` swaps in a fresh `AbortController`
    // on the warmup->final transition. Re-derive the hanging promise whenever
    // the live controller has changed so suspension always tracks the
    // controller the lifecycle will actually abort, instead of a stale signal
    // from a prior phase. This also re-applies the dynamic-boundary side
    // effects against the current phase.
    if (
      fallbackShellPromise &&
      fallbackShellPromiseController === fallbackShellState.abortController
    ) {
      return fallbackShellPromise;
    }
    fallbackShellPromiseController = fallbackShellState.abortController;
    // URL data the shell leaves to a hole (Next.js's `UrlData`).
    fallbackShellState.hasUrlDataAccess = true;
    fallbackShellPromise = createPprFallbackShellSuspensePromiseForState<T>(
      fallbackShellState,
      isShellSearchParams ? "`searchParams`" : "`params`",
    );
    return fallbackShellPromise;
  }

  const resolvedParams =
    varyShell === null ? plain : createVaryingParams(plain, recordVaryRead, recordVaryEnumeration);
  const promise = Promise.resolve(resolvedParams);
  // The params are built before the render runs, so the staged render is
  // looked up when the render awaits them, not here.
  let stagedPromise: { controller: object; promise: Promise<T> | null } | null = null;
  function getAwaitedPromise(): Promise<T> {
    const store = workUnitAsyncStorage.getStore();
    const stagedRendering =
      store?.type === "request" || store?.type === "prerender-runtime"
        ? store.stagedRendering
        : null;
    if (!stagedRendering) return promise;
    if (stagedPromise?.controller !== stagedRendering) {
      stagedPromise = {
        controller: stagedRendering,
        promise: createStagedParamsPromise(
          stagedRendering,
          resolvedParams,
          plain,
          options,
          store?.type === "prerender-runtime",
          store?.type === "request" ? (store.stagedFallbackParams ?? null) : null,
        ),
      };
    }
    return stagedPromise.promise ?? promise;
  }

  function isFallbackParam(prop: PropertyKey): boolean {
    if (typeof prop !== "string") return false;
    return isShellSearchParams
      ? !isWellKnownProperty(prop)
      : (fallbackParamNames?.has(prop) ?? false);
  }

  const handler: ProxyHandler<Promise<T>> = {
    get(target, prop, receiver) {
      if (isPromiseContinuation(prop)) {
        if (prop === "then") observer?.observeThenRead?.();
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (prop !== "then") observer?.observeThenRead?.();
          // Like Next.js's `makeHangingParams`, awaiting params that hold a
          // fallback key never resolves while the shell prerenders, so a
          // continuation (`params.then(p => p.slug)`, or an async helper that
          // awaits them) stays pending instead of rejecting with the
          // suspension.
          const hangingParams = getFallbackShellPromise();
          if (hangingParams) return Reflect.apply(value, hangingParams, args);
          if (observer?.deferContinuation) {
            const deferred = observer.deferContinuation(() => {
              observeAllParamKeys(observer, plain);
              return getAwaitedPromise();
            });
            return Reflect.apply(value, deferred, args);
          }
          try {
            observeAllParamKeys(observer, plain);
          } catch (error) {
            // Reject like a native promise instead of throwing. React counts
            // a pending chunk before it calls `then` (when it serializes a
            // promise prop, and when its dev build serializes component
            // props), so a synchronous throw leaves that chunk open and the
            // stream never closes.
            return Reflect.apply(value, Promise.reject(error), args);
          }
          return Reflect.apply(value, getAwaitedPromise(), args);
        };
      }

      if (prop === "reason" && Object.hasOwn(target, prop)) {
        // React writes a rejected thenable's `reason` onto it and reads it back
        // after counting a pending chunk. Like Next.js, return what React
        // wrote without counting a param access.
        return Reflect.get(target, prop);
      }

      if (typeof prop === "string" && !isWellKnownProperty(prop)) {
        observeParamKeys(observer, [prop]);
        recordVaryRead(prop);
      }

      if (isShellSearchParams && isFallbackParam(prop)) {
        const p = getFallbackShellPromise();
        if (p) throw p;
      }
      if (!isWellKnownProperty(prop) && hasParamProperty(plain, prop)) {
        if (isFallbackParam(prop)) {
          const p = getFallbackShellPromise();
          if (p) throw p;
        }
        return Reflect.get(plain, prop);
      }

      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      // Own-property checks answer through the traps below, so they see (and
      // observe) the param keys, as `Object.prototype.hasOwnProperty.call`
      // does.
      return value.bind(isOwnPropertyCheck(prop) ? receiver : target);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === "string" && !isWellKnownProperty(prop)) {
        observeParamKeys(observer, [prop]);
        recordVaryRead(prop);
      }

      // An own-property check of shell search params suspends like a read,
      // so the shell never commits an empty query's answer to every query
      // string that shares it.
      if (isShellSearchParams && isFallbackParam(prop)) {
        const p = getFallbackShellPromise();
        if (p) throw p;
      }
      if (!isWellKnownProperty(prop) && hasParamProperty(plain, prop)) {
        if (isFallbackParam(prop)) {
          return {
            configurable: true,
            enumerable: true,
            get() {
              const p = getFallbackShellPromise();
              if (p) throw p;
            },
          };
        }

        return {
          configurable: true,
          enumerable: true,
          value: Reflect.get(plain, prop),
          writable: true,
        };
      }

      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    has(target, prop) {
      if (typeof prop === "string" && !isWellKnownProperty(prop)) {
        observeParamKeys(observer, [prop]);
        recordVaryRead(prop);
      }

      // `'q' in searchParams` suspends like `searchParams.q`, for the same
      // reason.
      if (isShellSearchParams && isFallbackParam(prop)) {
        const p = getFallbackShellPromise();
        if (p) throw p;
      }
      return (
        Reflect.has(target, prop) || (!isWellKnownProperty(prop) && hasParamProperty(plain, prop))
      );
    },
    ownKeys() {
      observeReadableParamKeys(observer, plain);
      recordVaryEnumeration();
      // Enumerating shell search params leaves a hole rather than suspending
      // (`console.log` enumerates too), so the shell isn't complete.
      if (isShellSearchParams) void getFallbackShellPromise();
      return Reflect.ownKeys(plain).filter((prop) => !isWellKnownProperty(prop));
    },
    set(target, prop, value) {
      // Write straight to the promise. Without this trap, a write such as
      // React's `thenable.reason = error` reads the descriptor through the
      // getOwnPropertyDescriptor trap and counts as a param access, which can
      // throw inside React's settle callback.
      return Reflect.set(target, prop, value);
    },
  };

  const params = createThenableParamsProxy(promise, handler);
  paramsState.set(params, {
    plain,
    observer,
    fallbackShellState: fallbackParamNames ? fallbackShellState : null,
    options,
    varyShellState: varyShell,
  });
  return params;
}

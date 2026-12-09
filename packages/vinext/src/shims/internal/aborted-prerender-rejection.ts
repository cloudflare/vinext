/**
 * Tells whether an unhandled rejection comes from an intentionally aborted
 * prerender, as Next.js's unhandled-rejection filter does
 * (server/node-environment-extensions/unhandled-rejection.external.tsx).
 *
 * Aborting a prerender rejects its hanging promises (`params`, `cookies()`,
 * `connection()`, ...). React handles the ones it rendered, but a promise
 * user code derived from them (`params.then(...)`, an async helper awaiting
 * `cookies()`) can be left with nobody listening. That rejection is expected
 * and must not be reported or fail the build.
 *
 * Node emits `unhandledRejection` in the async context the promise was
 * created in, so the work unit store read here is the render's.
 *
 * The listener mechanism is Next's (unhandled-rejection.external.tsx:201-535):
 * one filtering listener is the only `unhandledRejection` listener on the
 * process, and `process.on` / `addListener` / `once` / `prependListener` /
 * `prependOnceListener` / `removeListener` / `off` / `removeAllListeners` /
 * `listeners` are patched so every other listener (vinext's own backstop, a
 * test runner's, the app's) goes into a private queue the filter delegates
 * to (:589-662). `NEXT_UNHANDLED_REJECTION_FILTER` (:24-63) selects the mode.
 */

import { getOrCreateAls } from "./als-registry.js";
import type { WorkUnitStore } from "./work-unit-async-storage.js";

type FallbackShellAbortState = {
  abortController: AbortController;
  reactAbortController: AbortController;
};

// The same global slots work-unit-async-storage.ts and ppr-fallback-shell.ts
// register; read here without importing the render modules.
const workUnitAls = getOrCreateAls<WorkUnitStore>("vinext.workUnitAsyncStorage.als");
const fallbackShellAls = getOrCreateAls<FallbackShellAbortState>("vinext.pprFallbackShell.als");

// make-hanging-promise.ts installs the filter, so its error is matched by
// digest here rather than imported.
function isHangingPromiseRejection(reason: unknown): boolean {
  return (
    typeof reason === "object" &&
    reason !== null &&
    "digest" in reason &&
    (reason as { digest: unknown }).digest === "HANGING_PROMISE_REJECTION"
  );
}

export function isRejectionFromAbortedPrerender(reason: unknown): boolean {
  const workUnitStore = workUnitAls.getStore();
  if (workUnitStore) {
    switch (workUnitStore.type) {
      case "prerender":
      case "prerender-client":
      case "prerender-runtime":
        if (workUnitStore.renderSignal.aborted) return true;
        break;
      case "request":
        if (workUnitStore.controller?.signal.aborted) return true;
        break;
      case "cache":
      case "private-cache":
      case "unstable-cache":
      case "generate-static-params":
      case "prerender-legacy":
        break;
    }
  }

  const fallbackShellState = fallbackShellAls.getStore();
  if (fallbackShellState) {
    if (
      fallbackShellState.abortController.signal.aborted ||
      fallbackShellState.reactAbortController.signal.aborted
    ) {
      return true;
    }
    // The shell renders a warmup and then a final render, each with its own
    // controller, so the warmup's aborted controller is gone by the time a
    // rejection it caused is reported. A hanging promise only rejects once
    // its render was aborted, so one reported inside the shell is from it.
    if (isHangingPromiseRejection(reason)) return true;
  }

  return false;
}

type Listener = (...args: unknown[]) => unknown;
type ListenerMetadata = { listener: Listener; once: boolean };
type EventMethod = (this: unknown, event: string | symbol, listener: Listener) => unknown;
// The process's listener methods with the loose signature the patch works
// with; Node's typed overloads are only read and restored through it.
type ProcessMethods = {
  addListener: EventMethod;
  removeListener: EventMethod;
  on: EventMethod;
  off: EventMethod;
  prependListener: EventMethod;
  once: EventMethod;
  prependOnceListener: EventMethod;
  removeAllListeners: (this: unknown, event?: string | symbol) => unknown;
  listeners: (this: unknown, event: string | symbol) => Listener[];
};

function patchableProcess(): ProcessMethods {
  return process as unknown as ProcessMethods;
}

const UNHANDLED_REJECTION = "unhandledRejection";
// Next keys on a global symbol so two evaluations of the module never capture
// each other's filter as an underlying listener (:119-123).
const FILTER_INSTALLED_KEY = Symbol.for("vinext.abortedPrerenderRejectionFilter");
const MACGUFFIN_EVENT = "Vinext.UnhandledRejectionFilter.MacguffinEvent";

type FilterMode = { enabled: boolean; warn: boolean; debug: boolean };

function readFilterMode(): FilterMode {
  const mode = typeof process !== "undefined" ? process.env.NEXT_UNHANDLED_REJECTION_FILTER : "";
  switch (mode) {
    case "silent":
      return { enabled: true, warn: false, debug: false };
    case "debug":
      return { enabled: true, warn: true, debug: true };
    case "false":
    case "disabled":
    case "0":
      return { enabled: false, warn: false, debug: false };
    case "":
    case undefined:
    case "enabled":
    case "true":
    case "1":
      return { enabled: true, warn: true, debug: false };
    default:
      console.error(
        `NEXT_UNHANDLED_REJECTION_FILTER has an unrecognized value: ${JSON.stringify(mode)}. Use "enabled", "disabled", "silent", or "debug", or omit the environment variable altogether`,
      );
      return { enabled: true, warn: true, debug: false };
  }
}

let filterMode: FilterMode | null = null;
let filterInstalled = false;
let didWarnUninstalled = false;
let bypassPatch = false;
let handlingRejection = false;
let underlyingListeners: Listener[] = [];
let listenerMetadata: ListenerMetadata[] = [];
let originals: ProcessMethods | null = null;

function debug(message: string): void {
  if (filterMode?.debug) console.log(`[Next.js Unhandled Rejection Filter]: ${message}`);
}

function warnUninstalledOnce(call: string): void {
  if (didWarnUninstalled || !filterMode?.warn) return;
  didWarnUninstalled = true;
  console.warn(
    `[Next.js Unhandled Rejection Filter]: Uninstalling filter because \`${call}\` was called. Uninstalling this filter is not recommended and will cause you to observe 'unhandledRejection' events related to intentionally aborted prerenders.

You can silence warnings related to this behavior by running Next.js with \`NEXT_UNHANDLED_REJECTION_FILTER=silent\` environment variable.

You can debug event listener operations by running Next.js with \`NEXT_UNHANDLED_REJECTION_FILTER=debug\` environment variable.`,
  );
}

/**
 * Next's patchWithoutReentrancy (:162-191): a base method that calls another
 * (removeAllListeners calls removeListener) reaches the original, not the
 * private queue.
 */
function patchWithoutReentrancy<T extends (this: unknown, ...args: never[]) => unknown>(
  original: T,
  impl: T,
): T {
  const patched = {
    [original.name]: function (...args: unknown[]) {
      if (bypassPatch) return Reflect.apply(original, process, args);
      const previous = bypassPatch;
      bypassPatch = true;
      try {
        return Reflect.apply(impl, process, args);
      } finally {
        bypassPatch = previous;
      }
    },
  }[original.name] as unknown as T;
  Object.defineProperty(patched, "toString", {
    value: original.toString.bind(original),
    writable: true,
    configurable: true,
  });
  return patched;
}

// A listener is registered on a dummy event first, so the process's own
// argument validation still throws for a non-function, as in Next.
function validateListener(original: EventMethod, listener: Listener): void {
  try {
    original.call(process, MACGUFFIN_EVENT, listener);
  } finally {
    originals?.removeAllListeners.call(process, MACGUFFIN_EVENT);
  }
}

function filteringUnhandledRejectionHandler(reason: unknown, promise?: unknown): void {
  // An underlying listener re-emitting synchronously would recurse (:593-597).
  if (handlingRejection) return;
  const captured = Array.from(listenerMetadata);

  if (isRejectionFromAbortedPrerender(reason)) {
    debug("Suppressed a rejection from an aborted prerender.");
    return;
  }

  if (captured.length === 0) {
    // With the filter installed Node always sees a listener, so log what its
    // default handling would otherwise have reported (:630-637).
    console.error("Unhandled Rejection:", reason);
    return;
  }

  handlingRejection = true;
  try {
    for (const meta of captured) {
      if (meta.once) {
        const index = listenerMetadata.indexOf(meta);
        if (index !== -1) {
          underlyingListeners.splice(index, 1);
          listenerMetadata.splice(index, 1);
        }
      }
      meta.listener(reason, promise);
    }
  } catch (error) {
    setImmediate(() => {
      throw error;
    });
  } finally {
    handlingRejection = false;
  }
}

const filterListener: Listener = filteringUnhandledRejectionHandler;

function addUnderlying(listener: Listener, once: boolean, prepend: boolean): void {
  const meta = { listener, once };
  if (prepend) {
    underlyingListeners.unshift(listener);
    listenerMetadata.unshift(meta);
  } else {
    underlyingListeners.push(listener);
    listenerMetadata.push(meta);
  }
}

function removeUnderlying(listener: Listener): void {
  const index = underlyingListeners.lastIndexOf(listener);
  if (index > -1) {
    underlyingListeners.splice(index, 1);
    listenerMetadata.splice(index, 1);
  }
}

function uninstallAbortedPrerenderRejectionFilter(): void {
  if (!filterInstalled || !originals) return;
  debug("Uninstalling Filter");
  const restored = originals;
  const queued = Array.from(listenerMetadata);
  Object.assign(patchableProcess(), restored);
  restored.removeListener.call(process, UNHANDLED_REJECTION, filterListener);
  for (const meta of queued) {
    if (meta.once) restored.once.call(process, UNHANDLED_REJECTION, meta.listener);
    else restored.addListener.call(process, UNHANDLED_REJECTION, meta.listener);
  }
  filterInstalled = false;
  originals = null;
  underlyingListeners = [];
  listenerMetadata = [];
}

/**
 * Installs the filter once per process. Called when the first hanging promise
 * is made, so it's in place wherever a prerender can be aborted.
 */
export function installAbortedPrerenderRejectionFilter(): void {
  if (
    typeof process === "undefined" ||
    typeof process.listeners !== "function" ||
    typeof process.addListener !== "function" ||
    typeof process.removeAllListeners !== "function"
  ) {
    return;
  }
  const g = globalThis as unknown as Record<PropertyKey, unknown>;
  if (g[FILTER_INSTALLED_KEY] || filterInstalled) return;
  filterMode ??= readFilterMode();
  if (!filterMode.enabled) return;
  debug("Installing Filter");

  const proc = patchableProcess();
  const o: ProcessMethods = {
    addListener: proc.addListener,
    removeListener: proc.removeListener,
    on: proc.on,
    off: proc.off,
    prependListener: proc.prependListener,
    once: proc.once,
    prependOnceListener: proc.prependOnceListener,
    removeAllListeners: proc.removeAllListeners,
    listeners: proc.listeners,
  };

  // Existing listeners move into the private queue, assumed not "once".
  underlyingListeners = Array.from(o.listeners.call(process, UNHANDLED_REJECTION));
  listenerMetadata = underlyingListeners.map((listener) => ({ listener, once: false }));
  o.removeAllListeners.call(process, UNHANDLED_REJECTION);
  o.addListener.call(process, UNHANDLED_REJECTION, filterListener);
  originals = o;

  const register = (original: EventMethod, once: boolean, prepend: boolean): EventMethod =>
    patchWithoutReentrancy<EventMethod>(original, function (event, listener) {
      if (event !== UNHANDLED_REJECTION) return original.call(process, event, listener);
      debug(`Adding 'unhandledRejection' listener with name \`${listener.name}\`.`);
      validateListener(original, listener);
      addUnderlying(listener, once, prepend);
      return process;
    });

  const unregister = (original: EventMethod, call: string): EventMethod =>
    patchWithoutReentrancy<EventMethod>(original, function (event, listener) {
      if (event !== UNHANDLED_REJECTION) return original.call(process, event, listener);
      if (listener === filterListener) {
        warnUninstalledOnce(call);
        uninstallAbortedPrerenderRejectionFilter();
        return process;
      }
      debug(`Removing 'unhandledRejection' listener with name \`${listener.name}\`.`);
      original.call(process, MACGUFFIN_EVENT, listener);
      removeUnderlying(listener);
      return process;
    });

  proc.addListener = register(o.addListener, false, false);
  proc.removeListener = unregister(
    o.removeListener,
    "process.removeListener('unhandledRejection', listener)",
  );
  // Shared when they're the same function on the process, as in Next.
  proc.on = o.on === o.addListener ? proc.addListener : register(o.on, false, false);
  proc.off =
    o.off === o.removeListener
      ? proc.removeListener
      : unregister(o.off, "process.off('unhandledRejection', listener)");
  proc.prependListener = register(o.prependListener, false, true);
  proc.once = register(o.once, true, false);
  proc.prependOnceListener = register(o.prependOnceListener, true, true);
  proc.removeAllListeners = patchWithoutReentrancy<ProcessMethods["removeAllListeners"]>(
    o.removeAllListeners,
    function (event) {
      if (event === UNHANDLED_REJECTION) {
        // Everything but the filter (:483-500).
        underlyingListeners.length = 0;
        listenerMetadata.length = 0;
        return process;
      }
      if (event !== undefined) return o.removeAllListeners.call(process, event);
      warnUninstalledOnce("process.removeAllListeners()");
      uninstallAbortedPrerenderRejectionFilter();
      return o.removeAllListeners.call(process);
    },
  );
  proc.listeners = patchWithoutReentrancy<ProcessMethods["listeners"]>(
    o.listeners,
    function (event) {
      if (event === UNHANDLED_REJECTION) return [filterListener, ...underlyingListeners];
      return o.listeners.call(process, event);
    },
  );

  filterInstalled = true;
  g[FILTER_INSTALLED_KEY] = true;
}

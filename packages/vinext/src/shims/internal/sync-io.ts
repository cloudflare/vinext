/**
 * Sync IO tracking for Cache Components: the current time, randomness and
 * random bytes resolve synchronously, but they are IO, so a prerender must not
 * observe them outside a cache. The platform functions are extended to report
 * the access; they never throw nor change what they return.
 *
 * - In a final prerender (a `prerender` / `prerender-runtime` store with a
 *   `controller`), sync IO aborts the render and records the error the build
 *   fails with (Next.js's `abortOnSynchronousPlatformIOAccess` +
 *   `throwIfSyncIOUsed`).
 * - In its SSR (`prerender-client`), it aborts the HTML render, so the nearest
 *   Suspense boundary becomes a client-rendered hole.
 * - In a staged request render (`request` with `stagedRendering`), it
 *   interrupts the current stage.
 *
 * A prospective render's store has no `controller`, so it is not tracked, as
 * Next.js gives that render a throwaway one.
 *
 * Ported from Next.js: packages/next/src/server/node-environment-extensions/
 * io-utils.tsx, random.tsx, date.tsx, web-crypto.tsx and node-crypto.tsx, with
 * the messages of server/app-render/sync-io-messages.ts.
 * https://github.com/vercel/next.js/tree/v16.4.6/packages/next/src/server/node-environment-extensions
 *
 * Like Next.js, which installs these in the Node.js server only, they are
 * installed only in Node.js.
 */
import { getOrCreateAls } from "./als-registry.js";
import { isInsideAnyCacheScope } from "./headers-state.js";
import { RenderStage } from "./staged-rendering.js";
import { workUnitAsyncStorage } from "./work-unit-async-storage.js";
import { getWorkStoreRoute, isInsideWorkStoreScope } from "./work-store-scope.js";

/** See untracked-clock.ts, which reads the clock `installDate` keeps here. */
export { untrackedDateNow } from "./untracked-clock.js";

export type SyncIOApiType = "time" | "random" | "crypto";

const SYNC_IO_DOCS: Record<SyncIOApiType, string> = {
  time: "https://nextjs.org/docs/messages/blocking-prerender-current-time",
  random: "https://nextjs.org/docs/messages/blocking-prerender-random",
  crypto: "https://nextjs.org/docs/messages/blocking-prerender-crypto",
};

const SYNC_IO_CLIENT_DOCS: Record<SyncIOApiType, string> = {
  time: "https://nextjs.org/docs/messages/blocking-prerender-current-time-client",
  random: "https://nextjs.org/docs/messages/blocking-prerender-random-client",
  crypto: "https://nextjs.org/docs/messages/blocking-prerender-crypto-client",
};

function elapsedTimeBullet(type: SyncIOApiType): string {
  return type === "time"
    ? "\n  - [measure] If the value is for telemetry, use a timing API such as `performance.now()`"
    : "";
}

export function createSyncIOError(route: string, expression: string, type: SyncIOApiType): Error {
  return new Error(
    `Route "${route}": Next.js encountered the unstable value ${expression} while prerendering.\n\n` +
      "This value can change between renders, so it must be either prerendered or computed later.\n\n" +
      "Ways to fix this:\n" +
      "  - [dynamic] Render at request time by adding a dynamic data access (e.g. `await connection()`) before this call\n" +
      '  - [cache] Prerender and cache the value with `"use cache"`\n' +
      '  - [client] Render the value on the client with `"use client"`' +
      elapsedTimeBullet(type) +
      `\n\nLearn more: ${SYNC_IO_DOCS[type]}`,
  );
}

/** Same as `createSyncIOError`; Next.js keeps a separate name for runtime stages. */
export const createSyncIORuntimeError = createSyncIOError;

export function createSyncIOClientError(
  route: string,
  expression: string,
  type: SyncIOApiType,
): Error {
  return new Error(
    `Route "${route}": Next.js encountered the unstable value ${expression} in a Client Component.\n\n` +
      "This value would be evaluated during the prerender, instead of recomputed on each visit.\n\n" +
      "Ways to fix this:\n" +
      "  - [stream] Wrap the Client Component in `<Suspense fallback={...}>`\n" +
      "  - [defer] Move the read into a `useEffect` or event handler" +
      elapsedTimeBullet(type) +
      `\n\nLearn more: ${SYNC_IO_CLIENT_DOCS[type]}`,
  );
}

const NEXT_PRERENDER_INTERRUPTED = "NEXT_PRERENDER_INTERRUPTED";

/** The abort reason of a prerender cut short by sync IO (dynamic-rendering.ts). */
export function createPrerenderInterruptedError(message: string): Error {
  const error = new Error(message) as Error & { digest: string };
  error.digest = NEXT_PRERENDER_INTERRUPTED;
  return error;
}

export function isPrerenderInterruptedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as Error & { digest?: unknown }).digest === NEXT_PRERENDER_INTERRUPTED
  );
}

// Framework work that reads the clock for its own bookkeeping (cache entry
// ages, tag revalidation times) runs untracked: Next.js keeps such reads out
// of the render, and vinext reads cache handlers during it.
const untrackedAls = getOrCreateAls<true>("vinext.syncIO.untracked.als");

/** Run framework bookkeeping without reporting its clock or random reads. */
export function runWithoutSyncIOTracking<T>(fn: () => T): T {
  return untrackedAls.run(true, fn);
}

const untrackedProxies = new WeakMap<object, object>();

/**
 * `target` with every method running untracked: a cache handler called
 * during a render reads the clock for entry ages and revalidation times,
 * which isn't the page's sync IO. Next.js's own handlers read
 * `performance.timeOrigin + performance.now()` for the same reason.
 */
export function withoutSyncIOTracking<T extends object>(target: T): T {
  const existing = untrackedProxies.get(target);
  if (existing) return existing as T;
  const proxy = new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver);
      // The class stays itself: callers tell handlers apart by it
      // (`handler.constructor !== MemoryCacheHandler` in cache-runtime.ts).
      if (typeof value !== "function" || property === "constructor") return value;
      return function (this: unknown, ...args: unknown[]) {
        return untrackedAls.run(true, () =>
          Reflect.apply(value, this === proxy ? object : this, args),
        );
      };
    },
  });
  untrackedProxies.set(target, proxy);
  return proxy;
}

/**
 * Report a sync IO access. Exported for tests and for platform functions
 * vinext can't extend; the extended ones call it themselves.
 */
export function trackSyncIO(expression: string, type: SyncIOApiType): void {
  const workUnitStore = workUnitAsyncStorage.getStore();
  // Like Next.js's io-utils, only work with both a work store and a work unit
  // store is tracked: a Pages Router render under a mixed app's prerender
  // work unit runs outside the work store.
  if (!workUnitStore || !isInsideWorkStoreScope()) return;
  if (untrackedAls.getStore() === true) return;
  // vinext's cache scopes don't replace the work unit store, so a cache
  // inside a prerender is recognised here, as Next.js's `cache` store is.
  if (isInsideAnyCacheScope()) return;

  switch (workUnitStore.type) {
    case "prerender":
    case "prerender-runtime": {
      const controller = workUnitStore.controller;
      // A render that already aborted (sync IO earlier, or its end) needs no
      // second error.
      if (!controller || controller.signal.aborted) return;
      if (workUnitStore.isSyncIOTracked && !workUnitStore.isSyncIOTracked()) return;
      const stage = workUnitStore.stagedRendering;
      if (stage && !stage.shouldTrackSyncInterrupt()) return;
      const route = getSyncIORoute(workUnitStore.route);
      const error = createSyncIOError(route, expression, type);
      workUnitStore.onSyncIO?.(error);
      stage?.syncInterruptCurrentStageWithReason(error);
      controller.abort(
        createPrerenderInterruptedError(
          `Route ${route} needs to bail out of prerendering at this point because it used ${expression}.`,
        ),
      );
      return;
    }
    case "prerender-client": {
      const controller = workUnitStore.controller;
      if (!controller || controller.signal.aborted) return;
      const route = getSyncIORoute(workUnitStore.route);
      const error = createSyncIOClientError(route, expression, type);
      workUnitStore.onSyncIO?.(error);
      controller.abort(
        createPrerenderInterruptedError(
          `Route ${route} needs to bail out of prerendering at this point because it used ${expression}.`,
        ),
      );
      return;
    }
    case "request": {
      const stageController = workUnitStore.stagedRendering;
      if (!stageController || !stageController.shouldTrackSyncInterrupt()) return;
      const route = getSyncIORoute();
      let syncIOError: Error;
      switch (stageController.currentStage) {
        case RenderStage.ShellStatic:
        case RenderStage.PrefetchStatic_prefetchApi:
        case RenderStage.PrefetchStatic:
        case RenderStage.NavigationStatic:
        case RenderStage.Static:
          syncIOError = createSyncIOError(route, expression, type);
          break;
        case RenderStage.ShellRuntime:
        case RenderStage.PrefetchRuntime_prefetchApi:
        case RenderStage.PrefetchRuntime:
        case RenderStage.NavigationRuntime:
          // Runtime stages only track sync IO with partialPrefetching.
          syncIOError = createSyncIORuntimeError(route, expression, type);
          break;
        case RenderStage.Before:
        case RenderStage.Dynamic:
        case RenderStage.Abandoned:
          // shouldTrackSyncInterrupt never allows these.
          return;
      }
      stageController.syncInterruptCurrentStageWithReason(syncIOError);
      // A validation render is a request store that may be abortable: with
      // filled caches, sync IO is an error and aborts it.
      const controller = workUnitStore.controller;
      if (controller && !controller.signal.aborted) controller.abort(syncIOError);
      return;
    }
    case "cache":
    case "private-cache":
    case "unstable-cache":
    case "generate-static-params":
    case "prerender-legacy":
      return;
  }
}

/** The route errors name: the work store's, as Next.js's `workStore.route`. */
function getSyncIORoute(storeRoute?: string): string {
  return getWorkStoreRoute() ?? storeRoute ?? "unknown";
}

// ── Platform extensions ─────────────────────────────────────────────────────

const INSTALLED_KEY = Symbol.for("vinext.syncIO.installed");
const UNTRACKED_CLOCK_KEY = Symbol.for("vinext.syncIO.untrackedDateNow");

type SyncIOGlobals = {
  [INSTALLED_KEY]?: boolean;
  [UNTRACKED_CLOCK_KEY]?: () => number;
};
const syncIOGlobals = globalThis as unknown as SyncIOGlobals;

function isNodeRuntime(): boolean {
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") {
    return false;
  }
  return typeof process !== "undefined" && typeof process.versions?.node === "string";
}

function installMathRandom(): void {
  const expression = "`Math.random()`";
  try {
    const original = Math.random;
    Math.random = function random() {
      trackSyncIO(expression, "random");
      return original.apply(null, arguments as unknown as []);
    }.bind(null);
    Object.defineProperty(Math.random, "name", { value: "random" });
  } catch {
    console.error(
      `Failed to install ${expression} extension. When using \`cacheComponents\` calling this function will not correctly trigger dynamic behavior.`,
    );
  }
}

function installDate(): void {
  try {
    const originalConstructor = Date;
    const originalNow = originalConstructor.now;
    syncIOGlobals[UNTRACKED_CLOCK_KEY] = originalNow.bind(originalConstructor);
    const properties = Object.getOwnPropertyDescriptors(originalConstructor);
    properties.now.value = {
      now: function now() {
        trackSyncIO("`Date.now()`", "time");
        return originalNow();
      },
    }["now".slice() as "now"].bind(null);

    const apply = Reflect.apply;
    const construct = Reflect.construct;
    const newConstructor = Object.defineProperties(function Date(this: unknown) {
      if (new.target === undefined) {
        trackSyncIO("`Date()`", "time");
        return apply(originalConstructor, undefined, arguments as unknown as []);
      }
      if (arguments.length === 0) {
        trackSyncIO("`new Date()`", "time");
      }
      return construct(originalConstructor, arguments as unknown as [], new.target);
    }, properties);
    Object.defineProperty(originalConstructor.prototype, "constructor", {
      value: newConstructor,
    });
    (globalThis as { Date: DateConstructor }).Date = newConstructor as unknown as DateConstructor;
  } catch {
    console.error(
      "Failed to install `Date` class extension. When using `cacheComponents`, APIs that read the current time will not correctly trigger dynamic behavior.",
    );
  }
}

function installWebCrypto(): void {
  const webCrypto = globalThis.crypto;
  if (!webCrypto) return;
  const getRandomValuesExpression = "`crypto.getRandomValues()`";
  try {
    const original = webCrypto.getRandomValues.bind(webCrypto);
    webCrypto.getRandomValues = function getRandomValues() {
      trackSyncIO(getRandomValuesExpression, "crypto");
      return original.apply(webCrypto, arguments as unknown as [never]);
    } as typeof original;
  } catch {
    console.error(
      `Failed to install ${getRandomValuesExpression} extension. When using \`cacheComponents\` calling this function will not correctly trigger dynamic behavior.`,
    );
  }
  const randomUUIDExpression = "`crypto.randomUUID()`";
  try {
    const original = webCrypto.randomUUID.bind(webCrypto);
    webCrypto.randomUUID = function randomUUID() {
      trackSyncIO(randomUUIDExpression, "crypto");
      return original.apply(webCrypto);
    } as typeof original;
  } catch {
    console.error(
      `Failed to install ${randomUUIDExpression} extension. When using \`cacheComponents\` calling this function will not correctly trigger dynamic behavior.`,
    );
  }
}

type NodeCryptoModule = typeof import("node:crypto");

function installNodeCrypto(): void {
  const getBuiltinModule = (process as unknown as { getBuiltinModule?: (id: string) => unknown })
    .getBuiltinModule;
  if (typeof getBuiltinModule !== "function") return;
  const nodeCrypto = getBuiltinModule("node:crypto") as NodeCryptoModule | undefined;
  if (!nodeCrypto) return;
  const mutable = nodeCrypto as unknown as Record<string, unknown>;

  // require('node:crypto').getRandomValues aliases crypto.getRandomValues,
  // extended above; randomUUID is not an alias.
  const extend = (
    name: keyof NodeCryptoModule,
    expression: string,
    isSync: (args: IArguments) => boolean = () => true,
  ) => {
    try {
      const original = mutable[name] as (...args: unknown[]) => unknown;
      if (typeof original !== "function") return;
      mutable[name] = function (this: unknown) {
        if (isSync(arguments)) trackSyncIO(expression, "random");
        return original.apply(this, arguments as unknown as unknown[]);
      };
    } catch {
      console.error(
        `Failed to install ${expression} extension. When using \`cacheComponents\` calling this function will not correctly trigger dynamic behavior.`,
      );
    }
  };
  extend("randomUUID", "`require('node:crypto').randomUUID()`");
  // randomBytes and randomInt are sync without their callback argument.
  extend(
    "randomBytes",
    "`require('node:crypto').randomBytes(size)`",
    (args) => typeof args[1] !== "function",
  );
  extend("randomFillSync", "`require('node:crypto').randomFillSync(...)`");
  extend(
    "randomInt",
    "`require('node:crypto').randomInt(min, max)`",
    (args) => typeof args[2] !== "function",
  );
  extend("generatePrimeSync", "`require('node:crypto').generatePrimeSync(...)`");
  extend("generateKeyPairSync", "`require('node:crypto').generateKeyPairSync(...)`");
  extend("generateKeySync", "`require('node:crypto').generateKeySync(...)`");

  // ES module named imports of a builtin read its exports through this sync.
  const nodeModule = getBuiltinModule("node:module") as
    | { syncBuiltinESMExports?: () => void }
    | undefined;
  nodeModule?.syncBuiltinESMExports?.();
}

/**
 * Install the extensions once per process. Like Next.js, only in Node.js:
 * the edge runtime has no sync IO tracking.
 */
export function installSyncIOTracking(): void {
  if (syncIOGlobals[INSTALLED_KEY] === true || !isNodeRuntime()) return;
  syncIOGlobals[INSTALLED_KEY] = true;
  installMathRandom();
  installDate();
  installWebCrypto();
  installNodeCrypto();
}

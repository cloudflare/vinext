/**
 * Synchronous platform I/O tracking for Cache Components prerenders.
 *
 * The current time, randomness and random bytes are I/O even though they
 * resolve synchronously: a prerender that reads them would freeze one value
 * into a stored document. Like Next.js, vinext extends `Date`, `Math.random()`
 * and the Web Crypto random APIs so that a read inside a prerender work unit
 * interrupts that prerender. The extensions never throw, and never change the
 * values they return.
 *
 * The SSR entry installs them as it loads, before any Client Component module
 * evaluates, so a reference a module captures (`const now = Date.now`) is
 * tracked too. Only an app with `cacheComponents` on installs them.
 *
 * Ported from Next.js:
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/node-environment-extensions/date.tsx
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/node-environment-extensions/random.tsx
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/node-environment-extensions/web-crypto.tsx
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/node-environment-extensions/io-utils.tsx
 */
import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";

const NEXT_PRERENDER_INTERRUPTED = "NEXT_PRERENDER_INTERRUPTED";

type SyncPlatformIOHandler = (expression: string) => void;

type SyncPlatformIOState = {
  handlers: Set<SyncPlatformIOHandler>;
};

// One set of extensions per realm, shared by every module instance (the RSC
// and SSR environments each load their own copy of this module), each of
// which tracks the reads against its own work unit storage.
const STATE_KEY = Symbol.for("vinext.syncPlatformIO");

// Ported from Next.js: `isPrerenderInterruptedError` in
// packages/next/src/server/app-render/dynamic-rendering.ts.
export function isPrerenderInterruptedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "digest" in error &&
    error.digest === NEXT_PRERENDER_INTERRUPTED &&
    "name" in error &&
    "message" in error &&
    error instanceof Error
  );
}

function createPrerenderInterruptedError(message: string): Error {
  return Object.assign(new Error(message), { digest: NEXT_PRERENDER_INTERRUPTED });
}

/**
 * Ported from Next.js's `io()` (io-utils.tsx) and
 * `abortOnSynchronousPlatformIOAccess` (app-render/dynamic-rendering.ts): a
 * read during the client prerender aborts it at that point, which leaves the
 * Suspense boundaries that haven't completed on their fallbacks.
 *
 * Server Components' reads during the `prerender` work unit are not tracked
 * yet.
 */
function trackSyncPlatformIO(expression: string): void {
  const workUnitStore = workUnitAsyncStorage.getStore();
  if (workUnitStore?.type !== "prerender-client") return;
  const controller = workUnitStore.controller;
  if (!controller || controller.signal.aborted) return;
  const route = workUnitStore.route ?? "unknown";
  controller.abort(
    createPrerenderInterruptedError(
      `Route ${route} needs to bail out of prerendering at this point because it used ${expression}.`,
    ),
  );
}

export function installSyncPlatformIOTracking(): void {
  const globalSlots = globalThis as unknown as Record<PropertyKey, SyncPlatformIOState | undefined>;
  let state = globalSlots[STATE_KEY];
  if (!state) {
    state = { handlers: new Set() };
    globalSlots[STATE_KEY] = state;
    installExtensions(state.handlers);
  }
  state.handlers.add(trackSyncPlatformIO);
}

function installExtensions(handlers: Set<SyncPlatformIOHandler>): void {
  const io = (expression: string): void => {
    for (const handler of handlers) handler(expression);
  };

  try {
    globalThis.Date = createDate(globalThis.Date, io);
  } catch {
    console.error(
      "[vinext] Failed to install the `Date` extension. With `cacheComponents`, APIs that read the current time will not correctly trigger dynamic behavior.",
    );
  }

  const randomExpression = "`Math.random()`";
  try {
    const originalRandom = Math.random;
    // Bound, so its `toString` prints like the native function's.
    // oxlint-disable-next-line no-extra-bind -- see the comment above
    Math.random = function random(): number {
      io(randomExpression);
      return originalRandom();
    }.bind(null);
    Object.defineProperty(Math.random, "name", { value: "random" });
  } catch {
    console.error(
      `[vinext] Failed to install the ${randomExpression} extension. With \`cacheComponents\`, calling it will not correctly trigger dynamic behavior.`,
    );
  }

  const webCrypto = globalThis.crypto;
  if (!webCrypto) return;
  const getRandomValuesExpression = "`crypto.getRandomValues()`";
  try {
    const originalGetRandomValues = webCrypto.getRandomValues.bind(webCrypto);
    webCrypto.getRandomValues = function getRandomValues(
      ...args: Parameters<typeof originalGetRandomValues>
    ) {
      io(getRandomValuesExpression);
      return originalGetRandomValues(...args);
    } as Crypto["getRandomValues"];
  } catch {
    console.error(
      `[vinext] Failed to install the ${getRandomValuesExpression} extension. With \`cacheComponents\`, calling it will not correctly trigger dynamic behavior.`,
    );
  }
  const randomUUIDExpression = "`crypto.randomUUID()`";
  try {
    const originalRandomUUID = webCrypto.randomUUID.bind(webCrypto);
    webCrypto.randomUUID = function randomUUID() {
      io(randomUUIDExpression);
      return originalRandomUUID();
    } as Crypto["randomUUID"];
  } catch {
    console.error(
      `[vinext] Failed to install the ${randomUUIDExpression} extension. With \`cacheComponents\`, calling it will not correctly trigger dynamic behavior.`,
    );
  }
}

function createDate(
  originalConstructor: DateConstructor,
  io: (expression: string) => void,
): DateConstructor {
  const properties = Object.getOwnPropertyDescriptors(originalConstructor);
  const originalNow = originalConstructor.now;
  // Bound, as Next.js's `createNow` is, so it has no own `prototype` and
  // doesn't show its source, like the native `Date.now`.
  properties.now.value = {
    now: function now(): number {
      io("`Date.now()`");
      return originalNow();
    },
  }["now".slice() as "now"].bind(null);

  const newConstructor = Object.defineProperties(function Date(this: unknown, ...args: unknown[]) {
    if (new.target === undefined) {
      io("`Date()`");
      return Reflect.apply(originalConstructor, undefined, args);
    }
    if (args.length === 0) {
      io("`new Date()`");
    }
    return Reflect.construct(originalConstructor, args, new.target);
  }, properties);
  Object.defineProperty(originalConstructor.prototype, "constructor", {
    value: newConstructor,
  });
  return newConstructor as unknown as DateConstructor;
}

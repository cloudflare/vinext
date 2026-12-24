/**
 * Static shell validation for Cache Components build prerenders.
 *
 * With `cacheComponents`, `next build` requires each route to produce a static
 * shell: uncached data (`connection()`, a fetch with no cache config or one
 * that resolves to revalidate 0) or runtime data (`cookies()`, `headers()`,
 * `searchParams`) read outside a `<Suspense>` boundary fails the route with
 * "Next.js encountered uncached or runtime data during prerendering", unless
 * the route is allowed to block (`export const instant = false`, see
 * `isAppPageAllowedToBlock`).
 *
 * Like Next.js's prerender, the build's page render suspends at each such
 * access (a "hole") instead of reading request data. Once the render has gone
 * quiet (no tracked `"use cache"` or `fetch` work in flight, and no new Flight
 * output for a short window), the page's Flight render is aborted in one step,
 * as Next.js's prerender stops at its abort signal. Holes inside a
 * `<Suspense>` boundary leave the HTML shell intact: the route is dynamic, as
 * before. A hole outside one rejects the shell, which the SSR render reports
 * here, and the build fails the route.
 *
 * Only the page's own Flight render suspends: middleware, route handlers and
 * everything a request runs before the render read request data as before.
 *
 * Ported from Next.js:
 * - packages/next/src/server/app-render/blocking-route-messages.ts
 *   (`createDynamicOrRuntimeBodyError`)
 * - packages/next/src/server/app-render/dynamic-rendering-validation.ts
 *   (`trackAllowedDynamicAccess`, which the build's prerender reports holes
 *   outside Suspense with)
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/blocking-route-messages.ts
 */
import { getOrCreateAls } from "./internal/als-registry.js";
import { makeHangingPromise } from "./internal/make-hanging-promise.js";

/** The digest of the abort's error as it crosses from Flight to SSR. */
const HOLE_DIGEST = "VINEXT_PRERENDER_STATIC_SHELL_HOLE";

/**
 * How long the render must make no progress, with a hole open, before the
 * Flight render is aborted. Flight renders a resolved child in a later
 * macrotask, so a fixed number of tasks isn't enough for a deep tree.
 */
const QUIET_WINDOW_MS = 50;

export type PrerenderStaticShellRender = {
  readonly route: string;
  readonly abortController: AbortController;
  /**
   * Whether the render's request is done. The render stops validating, also
   * in work that outlives it with its async context (an `after()` callback).
   */
  ended: boolean;
  /**
   * Aborted once the render's request is done and React has finished
   * aborting it: its holes and the fetches it left unissued reject.
   */
  readonly lifetime: AbortController;
  /** Whether a request data access has suspended the render. */
  hasHole: boolean;
  activity: number;
  pendingTasks: number;
  abortTimer: ReturnType<typeof setTimeout> | null;
  /**
   * The HTML renders' own validations (see `beginPrerenderStaticShellHtml`),
   * which end with this render's request.
   */
  readonly htmlRenders: PrerenderStaticShellRender[];
};

export type PrerenderStaticShellOwner = {
  render: PrerenderStaticShellRender | null;
  /** Fails the owning prerender with the route's blocking-route error. */
  readonly fail: (error: Error) => void;
};

const ownerAls = getOrCreateAls<PrerenderStaticShellOwner>("vinext.prerenderStaticShell.owner.als");
const renderAls = getOrCreateAls<PrerenderStaticShellRender>(
  "vinext.prerenderStaticShell.render.als",
);
// The page's SSR render, where Client Components' request data accesses (a
// page's `searchParams`, a fetch) suspend too.
const ssrAls = getOrCreateAls<PrerenderStaticShellRender>("vinext.prerenderStaticShell.ssr.als");
// The tracked tasks the caller runs inside: a hole opened in one (a no-store
// fetch) releases it, as the task never settles.
const taskStackAls = getOrCreateAls<readonly PrerenderStaticShellTask[]>(
  "vinext.prerenderStaticShell.tasks.als",
);

type PrerenderStaticShellTask = { settle: () => void };

function isRenderValidating(render: PrerenderStaticShellRender): boolean {
  return !render.abortController.signal.aborted && !render.ended;
}

function activeRender(): PrerenderStaticShellRender | null {
  const render = renderAls.getStore() ?? ssrAls.getStore();
  return render && isRenderValidating(render) ? render : null;
}

/**
 * The reason the validating Flight render is aborted with. Every task still
 * waiting, on a hole or on anything else, fails with it at once, so nothing
 * the application does afterwards can complete the shell.
 */
class PrerenderStaticShellAbort extends Error {
  readonly digest = HOLE_DIGEST;
  constructor() {
    super("The prerender was aborted to validate its static shell.");
    this.name = "PrerenderStaticShellAbort";
  }
}

/** Runs a build prerender request whose page render validates its static shell. */
export function runWithPrerenderStaticShellOwner<T>(
  owner: PrerenderStaticShellOwner,
  fn: () => T,
): T {
  return ownerAls.run(owner, fn);
}

// React reports the tasks it aborted in a later macrotask (`setImmediate` on
// Node); a thenable that rejects before then is reported with its own error.
const afterReactAbort: (fn: () => void) => void =
  typeof setImmediate === "function" ? (fn) => setImmediate(fn) : (fn) => setTimeout(fn, 0);

/**
 * Ends the owner's render once its request is done. A render still waiting on
 * a hole is aborted first, in one step. Its holes reject once React has
 * finished that abort, so neither the Flight nor the HTML render sees them
 * settle.
 */
export function disposePrerenderStaticShellOwner(owner: PrerenderStaticShellOwner): void {
  const render = owner.render;
  if (!render) return;
  for (const html of render.htmlRenders) endRender(html);
  endRender(render);
}

function endRender(render: PrerenderStaticShellRender): void {
  moduleLoads.subscribers.delete(render);
  if (render.abortTimer) {
    clearTimeout(render.abortTimer);
    render.abortTimer = null;
  }
  if (render.ended) return;
  if (render.hasHole && isRenderValidating(render)) {
    render.abortController.abort(new PrerenderStaticShellAbort());
  }
  render.ended = true;
  afterReactAbort(() => render.lifetime.abort());
}

/**
 * Starts static shell validation for the page render of the current build
 * prerender request, or returns null outside one.
 */
export function beginPrerenderStaticShellRender(route: string): PrerenderStaticShellRender | null {
  const owner = ownerAls.getStore();
  if (!owner) return null;
  if (owner.render) disposePrerenderStaticShellOwner(owner);
  const render = createRender(route);
  owner.render = render;
  return render;
}

function createRender(route: string): PrerenderStaticShellRender {
  return {
    route,
    abortController: new AbortController(),
    ended: false,
    lifetime: new AbortController(),
    hasHole: false,
    activity: 0,
    pendingTasks: 0,
    abortTimer: null,
    htmlRenders: [],
  };
}

/**
 * Starts validation for a fallback document the request renders in place of
 * the page (a `not-found.tsx`, `forbidden.tsx` or error boundary with the
 * layouts above it), when the page's own render validated. Next.js renders
 * that boundary inside the same prerender, so its request data accesses
 * outside `<Suspense>` leave the route without a static shell too. Returns
 * null when the request doesn't validate.
 */
export function continuePrerenderStaticShellRender(): PrerenderStaticShellRender | null {
  const previous = ownerAls.getStore()?.render;
  // Work that outlives the request, such as an abandoned render reaching a
  // boundary, doesn't start validating again.
  if (!previous || previous.ended) return null;
  return beginPrerenderStaticShellRender(previous.route);
}

type PrerenderStaticShellFlightOnError = (
  error: unknown,
  requestInfo: unknown,
  errorContext: unknown,
) => unknown;

/**
 * Runs a Flight render that validates its static shell: request data accesses
 * in it suspend, the validation's abort stops it, and its output counts as
 * progress, so the abort waits until the render goes quiet.
 */
export function renderPrerenderStaticShellFlight(
  render: PrerenderStaticShellRender,
  onError: PrerenderStaticShellFlightOnError,
  renderStream: (options: {
    onError: PrerenderStaticShellFlightOnError;
    signal: AbortSignal;
  }) => ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const stream = runInPrerenderStaticShellRender(render, () =>
    renderStream({
      onError: (error, requestInfo, errorContext) =>
        getPrerenderStaticShellDigest(error) ?? onError(error, requestInfo, errorContext),
      signal: render.abortController.signal,
    }),
  );
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        notePrerenderStaticShellActivity(render);
        controller.enqueue(chunk);
      },
    }),
  );
}

/** Runs the page's Flight render, where request data accesses suspend. */
export function runInPrerenderStaticShellRender<T>(
  render: PrerenderStaticShellRender,
  fn: () => T,
): T {
  return renderAls.run(render, fn);
}

/** Records render progress, such as Flight output, that postpones the abort. */
export function notePrerenderStaticShellActivity(render: PrerenderStaticShellRender): void {
  render.activity++;
}

function scheduleAbortCheck(render: PrerenderStaticShellRender): void {
  if (
    !render.hasHole ||
    render.pendingTasks > 0 ||
    render.abortTimer !== null ||
    !isRenderValidating(render)
  ) {
    return;
  }
  const activity = render.activity;
  render.abortTimer = setTimeout(() => {
    render.abortTimer = null;
    // A task that settles schedules its own check.
    if (render.pendingTasks > 0 || !isRenderValidating(render)) return;
    if (render.activity !== activity) {
      scheduleAbortCheck(render);
      return;
    }
    // Like Next.js's prerender, which stops at its abort signal, the render
    // ends here in one step: React marks every waiting task aborted at once.
    render.abortController.abort(new PrerenderStaticShellAbort());
  }, QUIET_WINDOW_MS);
}

/** Whether the caller runs in a page render that validates its static shell. */
export function isInPrerenderStaticShellRender(): boolean {
  return activeRender() !== null;
}

/**
 * A promise that stays pending while the caller's page render validates its
 * static shell, and rejects once that render's request is done, like
 * Next.js's `makeHangingPromise` on its prerender's signal. Returns null
 * outside such a render. A fetch the render leaves unissued settles as this
 * does, so a consumer that outlives the render, such as a later request
 * awaiting it through module scope, doesn't wait forever.
 */
export function makePrerenderStaticShellHangingPromise<T>(expression: string): Promise<T> | null {
  const render = activeRender();
  return render ? makeHangingPromise<T>(render.lifetime.signal, render.route, expression) : null;
}

/**
 * Suspends a request data access in the page render of a build prerender that
 * validates its static shell, as Next.js's prerender does. Returns null
 * anywhere else, where the caller reads the request as usual.
 *
 * The hole stays pending while the render validates, so no application code
 * can catch it and complete the shell. Like Next.js's hanging promises on
 * their prerender's signal, it rejects once the render's request is done,
 * after the Flight render was aborted: a promise kept past the render, such
 * as one a later request awaits through module scope, doesn't hang forever.
 */
export function suspendForPrerenderStaticShell<T>(expression: string): Promise<T> | null {
  const render = activeRender();
  if (!render) return null;
  render.hasHole = true;
  for (const task of taskStackAls.getStore() ?? []) task.settle();
  scheduleAbortCheck(render);
  return makeHangingPromise<T>(render.lifetime.signal, render.route, expression);
}

export type PrerenderStaticShellHtml = {
  /**
   * Runs SSR's setup, such as loading the route's client references, outside
   * the validation: a client module's top-level code reads data as it does
   * outside a prerender, so its load always finishes. The HTML render waits
   * for loads still in flight when it starts (see
   * `trackPrerenderStaticShellModuleLoad`).
   */
  readonly load: <T>(fn: () => T) => T;
  /**
   * Runs an HTML render of the page, or a caught not-found document's
   * re-render, in the validation, with its abort signal.
   */
  readonly render: <T>(
    signal: AbortSignal | undefined,
    renderHtml: (signal: AbortSignal | undefined) => T,
  ) => T;
};

/**
 * Starts validating the page's HTML render, like Next.js's `prerender-client`
 * work unit: a Client Component's request data access (a page's
 * `searchParams`, a fetch) suspends there as it does in the Flight render.
 * Returns null when the request doesn't validate.
 *
 * While the Flight render still validates, the HTML render gets its abort
 * signal, so React aborts both in the same step, before any hole rejects.
 *
 * The Flight render may have gone quiet and been aborted before the HTML
 * render starts, as SSR first loads the route's client references. Its output
 * is then complete, and the HTML render validates on its own, with an abort
 * and a quiet window of its own, like Next.js's final client prerender, which
 * runs after the server prerender with its own `finalClientReactController`
 * (app-render/app-render.tsx). Once the request is done, the HTML render runs
 * as before.
 *
 * Either way, the validation the HTML render runs in waits for every client
 * module load in flight, as Next.js's client prerender does through
 * `trackPendingModules` (app-render/module-loading/track-module-loading.instance.ts).
 */
export function beginPrerenderStaticShellHtml(): PrerenderStaticShellHtml | null {
  const flight = ownerAls.getStore()?.render;
  if (!flight || flight.ended) return null;
  return {
    load: (fn) => renderAls.exit(() => ssrAls.exit(fn)),
    render(signal, renderHtml) {
      if (flight.ended) return renderHtml(signal);
      let render: PrerenderStaticShellRender;
      if (isRenderValidating(flight)) {
        render = flight;
      } else {
        // The HTML render, or a caught not-found document's re-render, after
        // the Flight render was aborted: a fresh validation of its own.
        render = createRender(flight.route);
        flight.htmlRenders.push(render);
      }
      subscribeToModuleLoads(render);
      scheduleAbortCheck(render);
      const abortSignal = render.abortController.signal;
      return ssrAls.run(render, () =>
        renderHtml(signal ? AbortSignal.any([signal, abortSignal]) : abortSignal),
      );
    },
  };
}

/**
 * The client module loads in flight in build prerenders, and the validations
 * waiting for them, like Next.js's module loading signal
 * (app-render/module-loading/track-module-loading.instance.ts). Kept on
 * `globalThis`, as SSR's copy of this module tracks the loads and starts the
 * validations it shares with Flight's.
 */
type ModuleLoads = { count: number; readonly subscribers: Set<PrerenderStaticShellRender> };

const MODULE_LOADS_KEY = Symbol.for("vinext.prerenderStaticShell.moduleLoads");
const moduleLoads: ModuleLoads = ((globalThis as Record<symbol, unknown>)[MODULE_LOADS_KEY] ??= {
  count: 0,
  subscribers: new Set(),
}) as ModuleLoads;

/**
 * Makes `render` wait for every client module load in flight, those already
 * started included, as Next.js's `trackPendingModules` subscribes its cache
 * signal to the module loading signal.
 */
function subscribeToModuleLoads(render: PrerenderStaticShellRender): void {
  if (moduleLoads.subscribers.has(render)) return;
  moduleLoads.subscribers.add(render);
  render.pendingTasks += moduleLoads.count;
}

/**
 * Tracks a client module load started in a build prerender, like Next.js's
 * `trackPendingImport`: the HTML render's validation waits for it as for a
 * fetch, so a module whose top-level `await` takes a while doesn't leave the
 * shell suspended when the render is aborted. Returns `loading`.
 */
export function trackPrerenderStaticShellModuleLoad<T>(loading: Promise<T>): Promise<T> {
  if (!ownerAls.getStore()) return loading;
  moduleLoads.count++;
  for (const render of moduleLoads.subscribers) {
    render.pendingTasks++;
    render.activity++;
    if (render.abortTimer !== null) {
      clearTimeout(render.abortTimer);
      render.abortTimer = null;
    }
  }
  const settle = () => {
    moduleLoads.count--;
    for (const render of moduleLoads.subscribers) {
      render.pendingTasks--;
      render.activity++;
      scheduleAbortCheck(render);
    }
  };
  loading.then(settle, settle);
  return loading;
}

/**
 * Tracks work the render waits on (a `"use cache"` fill, a fetch), so the
 * render isn't aborted while it's in flight.
 *
 * With `waitsForInput`, the render waits for the work only once `fn` calls
 * its `inputReady` callback. A `"use cache"` call starts being waited for
 * once its arguments are encoded, as Next.js's `use-cache-wrapper.ts` begins
 * the cache read after `encodeReply`: an argument that waits on a hole
 * never resolves, and mustn't keep the render from going quiet.
 */
export function trackPrerenderStaticShellTask<T>(
  fn: (inputReady: () => void) => Promise<T>,
  options?: { waitsForInput?: boolean },
): Promise<T> {
  const render = activeRender();
  if (!render) return fn(() => {});
  // A task counts in `pendingTasks` only between starting and settling.
  let state: "input" | "pending" | "settled" = "input";
  const start = () => {
    if (state !== "input" || !isRenderValidating(render)) return;
    state = "pending";
    render.pendingTasks++;
    render.activity++;
    if (render.abortTimer !== null) {
      clearTimeout(render.abortTimer);
      render.abortTimer = null;
    }
  };
  const task: PrerenderStaticShellTask = {
    settle() {
      const wasPending = state === "pending";
      state = "settled";
      if (!wasPending) return;
      render.pendingTasks--;
      render.activity++;
      scheduleAbortCheck(render);
    },
  };
  if (options?.waitsForInput !== true) start();
  let promise: Promise<T>;
  try {
    promise = taskStackAls.run([...(taskStackAls.getStore() ?? []), task], () => fn(start));
  } catch (error) {
    task.settle();
    throw error;
  }
  return promise.finally(task.settle);
}

/**
 * Runs `generateMetadata()` or `generateViewport()` outside the static shell
 * validation: their request data reads don't suspend, as Next.js validates
 * them by rules of its own. The render still waits for them.
 */
export function runOutsidePrerenderStaticShellRender<T>(fn: () => Promise<T>): Promise<T> {
  if (!activeRender()) return fn();
  return trackPrerenderStaticShellTask(() => renderAls.exit(fn));
}

/**
 * The digest the Flight render gives the validation's abort, which SSR
 * recognizes, or null for any other error. Read from the digest, as the abort
 * can come from the SSR environment's copy of this module.
 */
export function getPrerenderStaticShellDigest(error: unknown): string | null {
  return isPrerenderStaticShellHoleError(error) ? HOLE_DIGEST : null;
}

/** Whether an error, as SSR sees it, is a hole the validation's abort left. */
export function isPrerenderStaticShellHoleError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (error as { digest?: unknown }).digest === HOLE_DIGEST;
}

/**
 * Called when the page's HTML shell failed on a hole: no static shell exists,
 * so the owning prerender fails with Next.js's blocking-route error. Like
 * `next build`, which reports a hole outside Suspense through
 * `trackAllowedDynamicAccess` with `DynamicHoleKind.RuntimeOrDynamic`, the
 * message doesn't name the kind of data. (Next.js names it only in dev and
 * in build-time instant validation at `level: 'experimental-error'`.)
 */
export function reportPrerenderStaticShellMissing(): void {
  const owner = ownerAls.getStore();
  const render = owner?.render;
  if (!owner || !render) return;
  owner.fail(createDynamicOrRuntimeBodyError(render.route));
}

// Ported from Next.js: packages/next/src/server/app-render/blocking-route-messages.ts
export function createDynamicOrRuntimeBodyError(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached or runtime data during prerendering.\n\n` +
      `\`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.\n\n` +
      `Ways to fix this:\n` +
      `  - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access\n` +
      `  - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)\n` +
      `  - [block] Set \`export const instant = false\` to allow a blocking route\n\n` +
      `Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic`,
  );
}

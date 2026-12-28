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
 * access (a "hole") instead of reading request data. A hole counts once the
 * application reads its promise: an access nobody awaits holds nothing up, as
 * a hanging promise nothing awaits doesn't in Next.js. Once the render has gone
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
import { trackPromiseUse } from "./internal/track-promise-use.js";
import { isInsideAnyCacheScope } from "./internal/headers-state.js";
import { getStaticPageGenerationTimeoutSeconds } from "./internal/static-page-generation-timeout.js";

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
  /** The build prerender request the render validates for. */
  readonly owner: PrerenderStaticShellOwner;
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
  /** Fails the owning prerender (see `PrerenderStaticShellOwner.fail`). */
  readonly fail: (error: Error) => void;
};

/**
 * A `generateMetadata()` or `generateViewport()` call running beside the
 * page's Flight render (see `runOutsidePrerenderStaticShellRender`).
 */
type PrerenderStaticShellOutsideWork = {
  readonly owner: PrerenderStaticShellOwner;
  /** The tracked task the render waits on the call with. */
  readonly task: PrerenderStaticShellTask | undefined;
  /** Whether the call read request data. */
  readRequestData: boolean;
  done: boolean;
};

export type PrerenderStaticShellOwner = {
  render: PrerenderStaticShellRender | null;
  /** Fails the owning prerender with the route's blocking-route error. */
  readonly fail: (error: Error) => void;
  /**
   * Whether the validation has started bounding the request (see
   * `startDeadline`). Set by the validation.
   */
  deadlineStarted?: boolean;
  /** The request's one deadline, while it runs. Set by the validation. */
  deadlineTimer?: ReturnType<typeof setTimeout> | null;
  /**
   * The deadline's length once it passed, while it still bounds the request:
   * a validation that starts afterwards, such as the HTML render's own, fails
   * at once. Set by the validation.
   */
  deadlineExpiredSeconds?: number | null;
  /**
   * `generateMetadata()` or `generateViewport()` calls still pending after
   * reading request data (see `deferPrerenderStaticShellRequestApiBailout`).
   * Held by the request, not a render: a boundary document that replaces the
   * page's render inherits them. Set by the validation.
   */
  requestDataWaits?: Set<PrerenderStaticShellOutsideWork>;
  /**
   * The prerender's bailout for the first request data read in
   * `generateMetadata()` or `generateViewport()`, which the validation holds.
   * Set by the validation.
   */
  requestDataBailout?: (() => void) | null;
};

function requestDataWaitCount(owner: PrerenderStaticShellOwner): number {
  return owner.requestDataWaits?.size ?? 0;
}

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
const outsideWorkAls = getOrCreateAls<PrerenderStaticShellOutsideWork>(
  "vinext.prerenderStaticShell.outside.als",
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
  clearDeadline(owner);
  endOwnerRenders(owner);
}

function endOwnerRenders(owner: PrerenderStaticShellOwner): void {
  const render = owner.render;
  if (!render) return;
  for (const html of render.htmlRenders) endRender(html);
  endRender(render);
}

function endRender(render: PrerenderStaticShellRender): void {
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
  // A boundary document replaces the page's render, inside the same request
  // and its deadline.
  if (owner.render) endOwnerRenders(owner);
  const render = createRender(route, owner);
  owner.render = render;
  // It also inherits a metadata read's held bailout, which it runs once it
  // goes quiet or at the deadline, as the page's render would have.
  scheduleAbortCheck(render);
  failIfPastDeadline(render);
  return render;
}

function createRender(route: string, owner: PrerenderStaticShellOwner): PrerenderStaticShellRender {
  return {
    route,
    owner,
    fail: owner.fail,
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

/**
 * The `generateMetadata()` or `generateViewport()` calls that read request
 * data and still hold the render up. Only the request's current Flight render
 * holds them: the HTML render's own validation doesn't.
 */
function heldRequestDataWaits(render: PrerenderStaticShellRender): number {
  return render.owner.render === render ? requestDataWaitCount(render.owner) : 0;
}

function scheduleAbortCheck(render: PrerenderStaticShellRender): void {
  if (
    (!render.hasHole && heldRequestDataWaits(render) === 0) ||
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
    // A `generateMetadata()` or `generateViewport()` call that read request
    // data still holds the render up: its read ends the prerender as dynamic,
    // as it does outside the validation.
    if (heldRequestDataWaits(render) > 0) {
      runRequestDataBailout(render.owner);
      return;
    }
    if (!render.hasHole) return;
    // The deadline keeps running: it also bounds a validation that starts
    // after this one, such as the HTML render's own.
    // Like Next.js's prerender, which stops at its abort signal, the render
    // ends here in one step: React marks every waiting task aborted at once.
    render.abortController.abort(new PrerenderStaticShellAbort());
  }, QUIET_WINDOW_MS);
}

/**
 * Bounds the request's validation once the page's render waits to abort (it
 * opened a hole) or holds a metadata read's bailout: tracked work that never
 * settles (a fetch, an `unstable_cache()` call, a client module load), or
 * output that never stops, would otherwise keep it from aborting forever.
 * Like Next.js, which races each page's export against one
 * `staticPageGenerationTimeout` timer (`export/worker.ts`), the deadline is
 * absolute: it starts once per request, is never restarted, and also bounds
 * the validations that follow the page's render (the HTML render's own, a
 * boundary document's). A render still validating when it passes fails the
 * route, and so does one that starts validating afterwards (see
 * `failIfPastDeadline`). vinext bounds nothing else in a prerender, so the
 * deadline starts only once the validation could hold the build. Returns
 * whether a deadline is running.
 */
function startDeadline(render: PrerenderStaticShellRender): boolean {
  const owner = render.owner;
  if (owner.deadlineStarted) return owner.deadlineTimer != null;
  if (!isRenderValidating(render)) return false;
  owner.deadlineStarted = true;
  const seconds = getStaticPageGenerationTimeoutSeconds();
  const ms = seconds * 1000;
  // `setTimeout` fires at once for a delay it can't hold, such as Infinity.
  if (!(ms >= 0 && ms <= 2_147_483_647)) return false;
  owner.deadlineTimer = setTimeout(() => {
    owner.deadlineTimer = null;
    owner.deadlineExpiredSeconds = seconds;
    expireDeadline(owner, seconds);
  }, ms);
  return true;
}

/**
 * Fails a validation that starts after the request's deadline passed, such as
 * the HTML render's own once the Flight render was aborted: Next.js's timer
 * bounds the whole page export, so nothing that follows waits again.
 */
function failIfPastDeadline(render: PrerenderStaticShellRender): void {
  const seconds = render.owner.deadlineExpiredSeconds;
  if (seconds != null) expireDeadline(render.owner, seconds);
}

function expireDeadline(owner: PrerenderStaticShellOwner, seconds: number): void {
  const current = owner.render;
  if (!current) return;
  const validating = [current, ...current.htmlRenders].filter(isRenderValidating);
  if (validating.length === 0) return;
  // A request data read in `generateMetadata()` or `generateViewport()`
  // ends the prerender as dynamic, as it does outside the validation, when
  // that call still holds the render up or no hole opened. This holds
  // whatever the body waits on, tracked work or work the render can't see,
  // such as a promise that never settles, which leaves no task pending.
  if (
    isRenderValidating(current) &&
    owner.requestDataBailout &&
    (requestDataWaitCount(owner) > 0 || !current.hasHole)
  ) {
    runRequestDataBailout(owner);
    return;
  }
  current.fail(createStaticShellTimeoutError(current.route, seconds));
  for (const render of validating) render.abortController.abort(new PrerenderStaticShellAbort());
}

/** Runs the held bailout of a request data read in metadata (see `deferPrerenderStaticShellRequestApiBailout`). */
function runRequestDataBailout(owner: PrerenderStaticShellOwner): void {
  const bailout = owner.requestDataBailout;
  owner.requestDataBailout = null;
  owner.requestDataWaits?.clear();
  // The prerender ends as dynamic: nothing is left to bound.
  clearDeadline(owner);
  bailout?.();
}

function clearDeadline(owner: PrerenderStaticShellOwner): void {
  owner.deadlineExpiredSeconds = null;
  if (owner.deadlineTimer == null) return;
  clearTimeout(owner.deadlineTimer);
  owner.deadlineTimer = null;
}

function createStaticShellTimeoutError(route: string, seconds: number): Error {
  return new Error(
    `Failed to build ${route} because it took more than ${seconds} seconds: the prerender was still waiting for work it started, such as a fetch or an \`unstable_cache()\` call, to settle, or for its render to finish.`,
  );
}

/**
 * Whether the current build prerender request's page render still validates
 * its static shell, wherever the caller runs in the request (such as in
 * `generateMetadata()`, outside the render).
 */
export function isPrerenderStaticShellValidating(): boolean {
  const render = ownerAls.getStore()?.render;
  return render !== null && render !== undefined && isRenderValidating(render);
}

/** Whether the caller runs in a page render that validates its static shell. */
export function isInPrerenderStaticShellRender(): boolean {
  return activeRender() !== null;
}

/** The page render, validating its static shell, that the caller runs in, or null. */
export function getPrerenderStaticShellRender(): PrerenderStaticShellRender | null {
  return activeRender();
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
 * A request data access that suspends the page render of a build prerender
 * validating its static shell.
 */
export type PrerenderStaticShellHole<T> = {
  /**
   * Pending while the render validates, rejected once its request is done.
   * Reading it opens nothing: whoever hands it to the application opens the
   * hole once the application reads it.
   */
  readonly promise: Promise<T>;
  /**
   * The render now waits on the hole: once it goes quiet, it is aborted.
   * Like Next.js's prerender, where a hanging promise nothing awaits holds
   * no part of the shell up, an access the application never reads leaves
   * the render as it was.
   */
  readonly open: () => void;
};

function openHole(render: PrerenderStaticShellRender): void {
  if (!isRenderValidating(render)) return;
  render.hasHole = true;
  startDeadline(render);
  scheduleAbortCheck(render);
}

/**
 * Creates the hole a request data access leaves in the page render of a build
 * prerender that validates its static shell, as Next.js's prerender does.
 * Returns null anywhere else, where the caller reads the request as usual.
 *
 * The hole stays pending while the render validates, so no application code
 * can catch it and complete the shell. Like Next.js's hanging promises on
 * their prerender's signal, it rejects once the render's request is done,
 * after the Flight render was aborted: a promise kept past the render, such
 * as one a later request awaits through module scope, doesn't hang forever.
 */
export function createPrerenderStaticShellHole<T>(
  expression: string,
): PrerenderStaticShellHole<T> | null {
  const render = activeRender();
  if (!render) return null;
  // The tracked tasks the hole is created in (a no-store fetch) return it and
  // never settle, read or not: they hold nothing off.
  for (const task of taskStackAls.getStore() ?? []) task.settle();
  return {
    promise: makeHangingPromise<T>(render.lifetime.signal, render.route, expression),
    open: () => openHole(render),
  };
}

/**
 * Suspends a request data access in the page render of a build prerender that
 * validates its static shell (see `createPrerenderStaticShellHole`). The hole
 * opens once the application reads the returned promise (`await`, `then`,
 * `catch`, `finally`, or React's `use()` and Flight serialization, which go
 * through `then`), as Next.js tracks a hanging promise's use
 * (`trackPromiseUsed` in server/dynamic-rendering-utils.ts). Returns null
 * outside such a render.
 */
export function suspendForPrerenderStaticShell<T>(expression: string): Promise<T> | null {
  const hole = createPrerenderStaticShellHole<T>(expression);
  return hole ? trackPromiseUse(hole.promise, hole.open) : null;
}

/**
 * The application's read of the promise a request data API hands it, when
 * the API leaves its hole on the way, after work of its own (an explicit
 * `no-store` fetch, a `"use cache"` call): the API's own code waits on the
 * hole, which mustn't count as the application reading it.
 */
type PrerenderStaticShellCallerRead = { read: boolean; readonly holes: (() => void)[] };

const callerReadAls = getOrCreateAls<PrerenderStaticShellCallerRead>(
  "vinext.prerenderStaticShell.callerRead.als",
);

/**
 * Runs a request data API's work for its caller. A hole the work leaves with
 * `suspendForPrerenderStaticShellOnCallerRead` opens only once `read` is
 * called, when the application reads the promise the API returns. Returns
 * null for `read` outside a render that validates its static shell.
 */
export function runForPrerenderStaticShellCaller<T>(fn: () => T): {
  result: T;
  read: (() => void) | null;
} {
  if (!activeRender()) return { result: fn(), read: null };
  const caller: PrerenderStaticShellCallerRead = { read: false, holes: [] };
  const result = callerReadAls.run(caller, fn);
  return {
    result,
    read: () => {
      if (caller.read) return;
      caller.read = true;
      for (const open of caller.holes.splice(0)) open();
    },
  };
}

/**
 * `runForPrerenderStaticShellCaller` for an API that returns its promise as
 * is: the hole opens once the application reads the returned promise.
 */
export function trackPrerenderStaticShellCallerRead<T>(fn: () => Promise<T>): Promise<T> {
  const { result, read } = runForPrerenderStaticShellCaller(fn);
  return read ? trackPromiseUse(result, read) : result;
}

/**
 * Suspends a request data access that a request data API's own code returns
 * through its caller's promise (see `runForPrerenderStaticShellCaller`): the
 * hole opens once the application reads that promise. Without a caller, it
 * opens at once. Returns null outside a render that validates its static
 * shell.
 */
export function suspendForPrerenderStaticShellOnCallerRead<T>(
  expression: string,
): Promise<T> | null {
  const hole = createPrerenderStaticShellHole<T>(expression);
  if (!hole) return null;
  const caller = callerReadAls.getStore();
  if (caller && !caller.read) caller.holes.push(hole.open);
  else hole.open();
  return hole.promise;
}

export type PrerenderStaticShellHtml = {
  /**
   * Runs SSR's setup, such as loading the route's client references, outside
   * the validation: a client module's top-level code reads data as it does
   * outside a prerender, so its load always finishes. The HTML render waits
   * for a load still in flight once it asks for the module (see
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
 * Either way, the validation waits for each client module load the HTML
 * render asks for (see `trackPrerenderStaticShellModuleLoad`).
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
        render = createRender(flight.route, flight.owner);
        flight.htmlRenders.push(render);
        failIfPastDeadline(render);
      }
      scheduleAbortCheck(render);
      const abortSignal = render.abortController.signal;
      return ssrAls.run(render, () =>
        renderHtml(signal ? AbortSignal.any([signal, abortSignal]) : abortSignal),
      );
    },
  };
}

/**
 * Tracks the load of a client module the HTML render asks for, like Next.js's
 * `__next_require__` in a prerender (`trackPendingImport` in
 * app-render/install-global-module-loading-handlers.ts): the render's
 * validation waits for it as for a fetch, so a module whose top-level `await`
 * takes a while doesn't leave the shell suspended when the render is aborted.
 * Only the render that asks for the module waits: a module SSR started
 * loading but no render reaches holds nothing off.
 */
export function trackPrerenderStaticShellModuleLoad(loading: Promise<unknown>): void {
  if (!activeRender()) return;
  void trackPrerenderStaticShellTask(() => loading).catch(() => {});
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
  // Inside a cache scope (`"use cache"`, `"use cache: private"`,
  // `unstable_cache`), the work is part of the enclosing cache call, which the
  // render already waits for. Like Next.js's `getCacheSignal()`, which returns
  // null in `cache`, `private-cache` and `unstable-cache` work units, nothing
  // is tracked there: a detached call that never settles mustn't hold the
  // render's abort off.
  if (!render || isInsideAnyCacheScope()) return fn(() => {});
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
  const render = activeRender();
  if (!render) return fn();
  // Inside a cache scope, nothing is tracked (see `trackPrerenderStaticShellTask`).
  if (isInsideAnyCacheScope()) return renderAls.exit(fn);
  return trackPrerenderStaticShellTask(() => {
    const owner = render.owner;
    const work: PrerenderStaticShellOutsideWork = {
      owner,
      task: taskStackAls.getStore()?.at(-1),
      readRequestData: false,
      done: false,
    };
    return renderAls
      .exit(() => outsideWorkAls.run(work, fn))
      .finally(() => {
        work.done = true;
        // The request's current render, which may have replaced the one the
        // call started beside (a boundary document).
        const current = owner.render;
        if (owner.requestDataWaits?.delete(work) && current) {
          current.activity++;
          scheduleAbortCheck(current);
        }
      });
  });
}

/**
 * Holds the prerender's request data bailout for a `cookies()`, `headers()`
 * or `connection()` call in `generateMetadata()` or `generateViewport()`,
 * which reads the request while the page render validates its static shell:
 * ending the prerender at once would skip the route before the validation
 * finds a hole the page leaves outside `<Suspense>`. The call no longer holds
 * the render's abort off. If it is still pending once the render goes quiet,
 * such as one that waits on work that never settles beside a fully static
 * body, the bailout runs then, and the route is dynamic, as it is outside the
 * validation. The read also bounds the request by `staticPageGenerationTimeout`
 * (see `startDeadline`): a body that opens no hole but waits on work that never
 * settles ends the prerender as dynamic then, instead of holding the build.
 *
 * The deadline is the held bailout's only wakeup while other tracked work
 * stays pending, such as a `generateViewport()` call that never settles. When
 * no deadline can run (`staticPageGenerationTimeout` set to a delay a timer
 * can't hold, such as Infinity), nothing is held: the bailout is returned for
 * the caller to run, as outside the validation.
 *
 * Returns the bailout the caller runs, or null when the validation holds it
 * or the read isn't in `generateMetadata()` or `generateViewport()` (the
 * route is then only marked dynamic). The caller reads the request either way.
 */
export function deferPrerenderStaticShellRequestApiBailout(
  bailout: () => void,
): (() => void) | null {
  const work = outsideWorkAls.getStore();
  // The request's current render holds the bailout: a boundary document may
  // have replaced the render the call started beside.
  const owner = work?.owner;
  const render = owner?.render;
  if (!work || !owner || !render || work.done || !isRenderValidating(render)) return null;
  if (work.readRequestData) return null;
  if (!startDeadline(render)) return bailout;
  work.readRequestData = true;
  owner.requestDataBailout ??= bailout;
  (owner.requestDataWaits ??= new Set()).add(work);
  work.task?.settle();
  scheduleAbortCheck(render);
  return null;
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

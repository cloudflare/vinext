/**
 * Static shell validation for Cache Components build prerenders.
 *
 * With `cacheComponents`, `next build` requires each route to produce a static
 * shell: uncached data (`connection()`, a fetch with no cache config or one
 * that resolves to revalidate 0) or runtime data (`cookies()`, `headers()`)
 * read outside a `<Suspense>` boundary fails the route with
 * "Next.js encountered uncached data during prerendering" (or "runtime data"),
 * unless the route is allowed to block (`export const instant = false`, see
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
 *   (`createDynamicBodyError`, `createRuntimeBodyError`)
 * - packages/next/src/server/app-render/dynamic-rendering-validation.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/blocking-route-messages.ts
 */
import { getOrCreateAls } from "./internal/als-registry.js";

export type PrerenderStaticShellHoleKind = "dynamic" | "runtime";

/**
 * The digest prefix of the abort's error as it crosses from Flight to SSR.
 * The kind of the render's holes follows it: `dynamic`, `runtime`, or `mixed`
 * when the render has both and the hole that rejected the shell can't be told.
 */
const HOLE_DIGEST_PREFIX = "VINEXT_PRERENDER_STATIC_SHELL_HOLE:";

type HoleDigestKind = PrerenderStaticShellHoleKind | "mixed";

/**
 * How long the render must make no progress, with a hole open, before the
 * Flight render is aborted. Flight renders a resolved child in a later
 * macrotask, so a fixed number of tasks isn't enough for a deep tree.
 */
const QUIET_WINDOW_MS = 50;

export type PrerenderStaticShellRender = {
  readonly route: string;
  readonly abortController: AbortController;
  readonly holeKinds: Set<PrerenderStaticShellHoleKind>;
  activity: number;
  pendingTasks: number;
  abortTimer: ReturnType<typeof setTimeout> | null;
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
// The tracked tasks the caller runs inside: a hole opened in one (a no-store
// fetch) releases it, as the task never settles.
const taskStackAls = getOrCreateAls<readonly PrerenderStaticShellTask[]>(
  "vinext.prerenderStaticShell.tasks.als",
);

type PrerenderStaticShellTask = { settle: () => void };

/**
 * The reason the validating Flight render is aborted with. Every task still
 * waiting, on a hole or on anything else, fails with it at once, so nothing
 * the application does afterwards can complete the shell.
 */
class PrerenderStaticShellAbort extends Error {
  readonly digest: string;
  constructor(kind: HoleDigestKind) {
    super("The prerender was aborted to validate its static shell.");
    this.name = "PrerenderStaticShellAbort";
    this.digest = HOLE_DIGEST_PREFIX + kind;
  }
}

function holeDigestKind(render: PrerenderStaticShellRender): HoleDigestKind {
  if (render.holeKinds.size > 1) return "mixed";
  return render.holeKinds.has("runtime") ? "runtime" : "dynamic";
}

/** Runs a build prerender request whose page render validates its static shell. */
export function runWithPrerenderStaticShellOwner<T>(
  owner: PrerenderStaticShellOwner,
  fn: () => T,
): T {
  return ownerAls.run(owner, fn);
}

/** Stops the owner's pending abort check once its request is done. */
export function disposePrerenderStaticShellOwner(owner: PrerenderStaticShellOwner): void {
  const render = owner.render;
  if (render?.abortTimer) {
    clearTimeout(render.abortTimer);
    render.abortTimer = null;
  }
}

/**
 * Starts static shell validation for the page render of the current build
 * prerender request, or returns null outside one.
 */
export function beginPrerenderStaticShellRender(route: string): PrerenderStaticShellRender | null {
  const owner = ownerAls.getStore();
  if (!owner) return null;
  if (owner.render) disposePrerenderStaticShellOwner(owner);
  const render: PrerenderStaticShellRender = {
    route,
    abortController: new AbortController(),
    holeKinds: new Set(),
    activity: 0,
    pendingTasks: 0,
    abortTimer: null,
  };
  owner.render = render;
  return render;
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
    render.holeKinds.size === 0 ||
    render.pendingTasks > 0 ||
    render.abortTimer !== null ||
    render.abortController.signal.aborted
  ) {
    return;
  }
  const activity = render.activity;
  render.abortTimer = setTimeout(() => {
    render.abortTimer = null;
    // A task that settles schedules its own check.
    if (render.pendingTasks > 0) return;
    if (render.activity !== activity) {
      scheduleAbortCheck(render);
      return;
    }
    // Like Next.js's prerender, which stops at its abort signal, the render
    // ends here in one step: React marks every waiting task aborted at once.
    render.abortController.abort(new PrerenderStaticShellAbort(holeDigestKind(render)));
  }, QUIET_WINDOW_MS);
}

/** Whether the caller runs in a page render that validates its static shell. */
export function isInPrerenderStaticShellRender(): boolean {
  const render = renderAls.getStore();
  return render !== undefined && !render.abortController.signal.aborted;
}

/**
 * Suspends a request data access in the page render of a build prerender that
 * validates its static shell, as Next.js's prerender does. Returns null
 * anywhere else, where the caller reads the request as usual.
 */
export function suspendForPrerenderStaticShell<T>(
  kind: PrerenderStaticShellHoleKind,
): Promise<T> | null {
  const render = renderAls.getStore();
  if (!render || render.abortController.signal.aborted) return null;
  render.holeKinds.add(kind);
  for (const task of taskStackAls.getStore() ?? []) task.settle();
  scheduleAbortCheck(render);
  // Never settles, so no application code can catch it and go on: the code
  // after the access must not run in the prerender, and the abandoned
  // continuation is collected with the request.
  return new Promise<T>(() => {});
}

/**
 * Tracks work the render waits on (a `"use cache"` fill, a fetch), so the
 * render isn't aborted while it's in flight.
 */
export function trackPrerenderStaticShellTask<T>(fn: () => Promise<T>): Promise<T> {
  const render = renderAls.getStore();
  if (!render || render.abortController.signal.aborted) return fn();
  render.pendingTasks++;
  render.activity++;
  if (render.abortTimer !== null) {
    clearTimeout(render.abortTimer);
    render.abortTimer = null;
  }
  let settled = false;
  const task: PrerenderStaticShellTask = {
    settle() {
      if (settled) return;
      settled = true;
      render.pendingTasks--;
      render.activity++;
      scheduleAbortCheck(render);
    },
  };
  let promise: Promise<T>;
  try {
    promise = taskStackAls.run([...(taskStackAls.getStore() ?? []), task], fn);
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
  if (!renderAls.getStore()) return fn();
  return trackPrerenderStaticShellTask(() => renderAls.exit(fn));
}

/**
 * The digest the Flight render gives the validation's abort, which SSR
 * recognizes, or null for any other error.
 */
export function getPrerenderStaticShellDigest(error: unknown): string | null {
  return error instanceof PrerenderStaticShellAbort ? error.digest : null;
}

function readHoleDigest(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const digest = (error as { digest?: unknown }).digest;
  return typeof digest === "string" && digest.startsWith(HOLE_DIGEST_PREFIX) ? digest : null;
}

/** Whether an error, as SSR sees it, is a hole the validation's abort left. */
export function isPrerenderStaticShellHoleError(error: unknown): boolean {
  return readHoleDigest(error) !== null;
}

/**
 * Called when the page's HTML shell failed on a hole: no static shell exists,
 * so the owning prerender fails with Next.js's blocking-route error. A render
 * with both kinds of hole gets Next.js's message for when the reason can't be
 * pinpointed.
 */
export function reportPrerenderStaticShellMissing(error: unknown): void {
  const owner = ownerAls.getStore();
  const render = owner?.render;
  if (!owner || !render) return;
  const kind = readHoleDigest(error)?.slice(HOLE_DIGEST_PREFIX.length);
  owner.fail(
    kind === "runtime"
      ? createRuntimeBodyError(render.route)
      : kind === "mixed"
        ? createDynamicOrRuntimeBodyError(render.route)
        : createDynamicBodyError(render.route),
  );
}

// Ported from Next.js: packages/next/src/server/app-render/blocking-route-messages.ts
export function createRuntimeBodyError(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered runtime data during prerendering.\n\n` +
      `\`cookies()\`, \`headers()\`, \`params\`, or \`searchParams\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.\n\n` +
      `Ways to fix this:\n` +
      `  - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access\n` +
      `  - [block] Set \`export const instant = false\` to allow a blocking route\n\n` +
      `Learn more: https://nextjs.org/docs/messages/blocking-prerender-runtime`,
  );
}

// Ported from Next.js: packages/next/src/server/app-render/blocking-route-messages.ts
export function createDynamicBodyError(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached data during prerendering.\n\n` +
      `\`fetch(...)\` or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.\n\n` +
      `Ways to fix this:\n` +
      `  - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access\n` +
      `  - [cache] Cache the data access with \`"use cache"\` (does not apply to \`connection()\`)\n` +
      `  - [block] Set \`export const instant = false\` to allow a blocking route\n\n` +
      `Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic`,
  );
}

// Ported from Next.js: packages/next/src/server/app-render/blocking-route-messages.ts
// Next.js keeps this message for build-time validation that can't pinpoint the reason.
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

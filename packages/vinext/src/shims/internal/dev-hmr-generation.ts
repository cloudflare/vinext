// A dev-server-wide count of server code updates, the counterpart of Next.js's
// server components HMR refresh hash. The App Router RSC entry bumps it when it
// is evaluated and before and after every update the RSC runner applies,
// whatever module accepts the update. Development's persisted "use cache:
// private" entries are keyed by it, so any server edit invalidates them all,
// including edits outside the cached function's own imports (a route it
// fetches, say). On globalThis so it survives re-evaluated modules and server
// restarts.

const DEV_HMR_GENERATION_KEY = Symbol.for("vinext.devHmrGeneration");
const _g = globalThis as unknown as Record<PropertyKey, number | undefined>;

/** Record a server code update. */
function bumpDevHmrGeneration(): void {
  _g[DEV_HMR_GENERATION_KEY] = (_g[DEV_HMR_GENERATION_KEY] ?? 0) + 1;
}

/** The current server code generation, 0 before the RSC entry first loads. */
export function getDevHmrGeneration(): number {
  return _g[DEV_HMR_GENERATION_KEY] ?? 0;
}

type HotContext = { on(event: string, listener: () => void): void };

/**
 * Advance the generation now, when the RSC entry is evaluated (startup, a full
 * reload, an update that reaches it), and around every update the RSC runner
 * applies, wherever its HMR boundary is. Vite's module runner notifies
 * `vite:beforeUpdate`, applies the update, then notifies `vite:afterUpdate`. A
 * fill that starts in between still runs the old code, so the generation
 * advances again once the update is applied, and no later request finds it.
 */
export function trackDevHmrGeneration(hot: HotContext): void {
  bumpDevHmrGeneration();
  hot.on("vite:beforeUpdate", () => bumpDevHmrGeneration());
  hot.on("vite:afterUpdate", () => bumpDevHmrGeneration());
}

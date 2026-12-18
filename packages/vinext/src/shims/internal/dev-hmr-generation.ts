// A dev-server-wide count of server code updates, the counterpart of Next.js's
// server components HMR refresh hash. The App Router RSC entry bumps it when it
// is evaluated and on every `vite:beforeUpdate` the RSC runner receives,
// whatever module accepts the update. Development's persisted "use cache:
// private" entries are keyed by it, so any server edit invalidates them all,
// including edits outside the cached function's own imports (a route it
// fetches, say). On globalThis so it survives re-evaluated modules and server
// restarts.

const DEV_HMR_GENERATION_KEY = Symbol.for("vinext.devHmrGeneration");
const _g = globalThis as unknown as Record<PropertyKey, number | undefined>;

/** Record a server code update. Called by the RSC entry in development. */
export function bumpDevHmrGeneration(): void {
  _g[DEV_HMR_GENERATION_KEY] = (_g[DEV_HMR_GENERATION_KEY] ?? 0) + 1;
}

/** The current server code generation, 0 before the RSC entry first loads. */
export function getDevHmrGeneration(): number {
  return _g[DEV_HMR_GENERATION_KEY] ?? 0;
}

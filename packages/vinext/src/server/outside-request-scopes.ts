/**
 * Run `fn` — and every async continuation it starts — outside every
 * request-scoped AsyncLocalStorage vinext installs, so the callback observes no
 * request at all.
 *
 * For one-time module evaluation whose result is cached for the isolate's
 * lifetime: a dynamic `import()` propagates ALS into the imported module's
 * top-level evaluation, so without this the first request to reach a route
 * leaks into module scope and stays there for every request after it.
 *
 * Exiting a single store is not enough. The stores are entered at different
 * depths — the Cloudflare entry enters the standalone execution-context ALS
 * *outside* the unified request context, and prerendering enters the work-unit
 * store *inside* it — so anything left entered stays visible. `after()` in
 * particular takes its `getRequestExecutionContext()` fallback precisely when
 * the unified store is absent, so a partial exit would enable that path rather
 * than close it.
 *
 * The work-unit store is module-local rather than a `getOrCreateAls` store, so
 * it is exited here by the same specifier the server modules that enter it
 * import. Enrolling it in the `globalThis` registry instead would add a new
 * store on every evaluation of its module (each dev program reload), and the
 * registry outlives the reload.
 */
import { runOutsideRegisteredAls } from "vinext/shims/internal/als-registry";
import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";

export function runOutsideRequestScopes<T>(fn: () => T): T {
  return workUnitAsyncStorage.exit(() => runOutsideRegisteredAls(fn));
}

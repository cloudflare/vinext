/**
 * The HTML side of a Cache Components prerender, as Next.js's final client
 * prerender (`prerender-client` in server/app-render/app-render.tsx,
 * v16.4.6): a Client Component reading the clock or randomness
 * (`new Date()`, `Math.random()`) aborts the HTML render
 * (shims/internal/sync-io.ts), so its Suspense boundary is left for the
 * browser to render instead of baking a build-time value into the page.
 *
 * Outside a Cache Components prerender (a request, a legacy prerender) the
 * render runs as it is.
 */
import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";
import { installSyncIOTracking } from "vinext/shims/internal/sync-io";
import { anyAbortSignal } from "../utils/any-abort-signal.js";

/** Whether this render is a Cache Components prerender's HTML side. */
export function isClientSyncIOTracked(): boolean {
  return workUnitAsyncStorage.getStore()?.type === "prerender";
}

/**
 * Runs `render` under a `prerender-client` store whose sync IO aborts
 * `controller`. `render` gets the signal its React render must follow:
 * `signal` and the controller's together.
 */
export function runWithClientSyncIOTracking<T>(
  controller: AbortController,
  signal: AbortSignal | undefined,
  render: (signal: AbortSignal | undefined) => T,
  /**
   * Gets the error of the sync IO that aborted the render, which dev's shell
   * validation reports as Next.js's `syncDynamicErrorWithStack`.
   */
  onSyncIO?: (error: Error) => void,
  /** See PrerenderStore.onHangingInput. */
  onHangingInput?: () => void,
): T {
  const outerStore = workUnitAsyncStorage.getStore();
  if (outerStore?.type !== "prerender") return render(signal);
  installSyncIOTracking();
  const renderSignal = signal ? anyAbortSignal(signal, controller.signal) : controller.signal;
  return workUnitAsyncStorage.run(
    {
      type: "prerender-client",
      renderSignal,
      route: outerStore.route,
      controller,
      ...(onSyncIO ? { onSyncIO } : {}),
      ...(onHangingInput ? { onHangingInput } : {}),
    },
    () => render(renderSignal),
  );
}

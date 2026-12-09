/**
 * The App Router's queue seam: the sequential side, the default.
 *
 * Next.js 16.4.6 forks its router at two entry modules, the navigator
 * (client/components/navigator.ts: navigate, push, replace, traverse, restore,
 * refresh, hmrRefresh) and the Server Action door (client/app-call-server.ts).
 * With `experimental.concurrentRouterQueue` the bundler resolves both to the
 * concurrent implementations instead (build/create-compiler-aliases.ts:205-221),
 * which are stubs today: every operation throws.
 *
 * vinext's entry points (Link, the public router's push, replace and refresh,
 * Form, popstate and callServer) enter through this module. With the flag on,
 * the vinext:concurrent-router-queue plugin resolves it, in the browser bundle
 * only, to ./app-router-queue-concurrent.js, which has the same surface. Both
 * must stay free of side effects at module scope.
 */

/**
 * Called first by every navigator operation, synchronously within the
 * originating event and before any router state, pending link or URL
 * bookkeeping. The sequential router lets it proceed.
 */
export function enterNavigatorOperation(): void {}

/** Invokes a Server Action: the sequential router runs it. */
export function callServerThroughRouterQueue<T>(run: () => Promise<T>): Promise<T> {
  return run();
}

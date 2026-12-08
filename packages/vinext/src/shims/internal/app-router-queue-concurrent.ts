/**
 * The App Router's queue seam: the concurrent side, used in the browser bundle
 * when `experimental.concurrentRouterQueue` is on. Never import it directly:
 * the vinext:concurrent-router-queue plugin resolves ./app-router-queue.js
 * here. Like Next.js 16.4.6's client/components/concurrent-router-queue.ts and
 * client/concurrent-call-server.ts, it is a stub, so enabling the flag fails
 * loudly instead of silently running the sequential router.
 */

export const CONCURRENT_ROUTER_QUEUE_NOT_IMPLEMENTED_MESSAGE =
  "Not implemented: this behavior is not yet supported when " +
  "`experimental.concurrentRouterQueue` is enabled.";

function notImplemented(): never {
  throw new Error(CONCURRENT_ROUTER_QUEUE_NOT_IMPLEMENTED_MESSAGE);
}

export function enterNavigatorOperation(): void {
  notImplemented();
}

// Next.js's callServer is async, so the error reaches the action caller as a
// rejection; the action never runs.
export async function callServerThroughRouterQueue<T>(_run: () => Promise<T>): Promise<T> {
  notImplemented();
}

// Type-only conformance check: both sides expose the same surface.
const _conformance: typeof import("./app-router-queue.js") =
  null as unknown as typeof import("./app-router-queue-concurrent.js");
void _conformance;

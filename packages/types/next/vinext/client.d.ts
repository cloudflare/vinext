import type { Router } from "./router";

export { emitter, hydrate, initialize, version } from "../upstream/client";

/**
 * The Pages Router instance, assigned during hydration as in Next.js
 * (packages/next/src/client/index.tsx:953).
 *
 * Next.js types it as its own Router class, whose declaration also exposes
 * implementation internals (PageLoader, route-info caches). vinext's instance
 * is the documented Router surface it implements, the `Router` of next/router
 * (./router.d.ts).
 */
export declare let router: Router;

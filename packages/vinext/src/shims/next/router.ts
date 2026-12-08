/**
 * Public `next/router` (packages/next/router.js → dist/client/router).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/router`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 *
 * `createRouter` and `makePublicRouterInstance` are `@internal` in Next.js
 * but exported at runtime (packages/next/src/client/router.ts). vinext keeps
 * one browser router runtime, which its Pages client entry starts, so
 * `createRouter` returns a `Router` that delegates to it.
 */

import singletonRouter, { Router, type NextRouter, useRouter, withRouter } from "../router.js";

export { Router, useRouter, withRouter };
export default singletonRouter;

/** packages/next/src/client/router.ts `createRouter`. */
export function createRouter(...args: unknown[]): Router {
  return new Router(...args);
}

// packages/next/src/client/router.ts: `urlPropertyFields` and `coreMethodFields`.
const urlPropertyFields = [
  "pathname",
  "route",
  "query",
  "asPath",
  "components",
  "isFallback",
  "basePath",
  "locale",
  "locales",
  "defaultLocale",
  "isReady",
  "isPreview",
  "isLocaleDomain",
  "domainLocales",
] as const;
const coreMethodFields = [
  "push",
  "replace",
  "reload",
  "back",
  "prefetch",
  "beforePopState",
] as const;

/**
 * packages/next/src/client/router.ts `makePublicRouterInstance`: a snapshot
 * of the router's URL fields (objects copied, so `query` isn't shared), the
 * static `Router.events`, and its core methods bound to the router.
 */
export function makePublicRouterInstance(router: Router | NextRouter): Omit<NextRouter, "forward"> {
  const instance: Record<string, unknown> = {};
  for (const field of urlPropertyFields) {
    const value: unknown = Reflect.get(router, field);
    instance[field] =
      typeof value === "object" ? Object.assign(Array.isArray(value) ? [] : {}, value) : value;
  }
  instance.events = Router.events;
  for (const field of coreMethodFields) {
    instance[field] = (...args: unknown[]) =>
      Reflect.apply(Reflect.get(router, field), router, args);
  }
  return instance as Omit<NextRouter, "forward">;
}

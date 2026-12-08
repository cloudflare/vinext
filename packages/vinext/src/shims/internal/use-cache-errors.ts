/**
 * Errors for a `"use cache"` fill that never settles.
 *
 * Ported from Next.js: packages/next/src/server/use-cache/use-cache-errors.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/use-cache/use-cache-errors.ts
 *
 * Next.js prefixes the messages with `Route "<route>": ` from its work store.
 * vinext knows the route only in a prerender work unit, so the prefix is left
 * out when it is unknown, as in `cache-scope-messages.ts`.
 */

const NEXT_REQUEST_IN_USE_CACHE = "https://nextjs.org/docs/messages/next-request-in-use-cache";

function routePrefix(route: string | undefined): string {
  return route === undefined ? "" : `Route "${route}": `;
}

export class UseCacheTimeoutError extends Error {
  constructor(route?: string) {
    super(
      routePrefix(route) +
        `A \`"use cache"\` function took too long during prerendering. The most common cause is passing unresolved request-specific arguments, such as \`params\` or \`searchParams\`, into the cached function. Resolve the data before calling the function and pass only the values you need.\nLearn more: ${NEXT_REQUEST_IN_USE_CACHE}`,
    );
  }
}

export class UseCacheDeadlockError extends Error {
  constructor(route?: string) {
    super(
      routePrefix(route) +
        `A \`"use cache"\` function is awaiting a promise created outside it. The same call completed when run in isolation, so a module-scoped value (often a top-level \`Map\` used to dedupe fetches) is most likely blocking it. \`"use cache"\` already dedupes calls with the same arguments. Remove the surrounding dedupe layer.\nLearn more: ${NEXT_REQUEST_IN_USE_CACHE}`,
    );
  }
}

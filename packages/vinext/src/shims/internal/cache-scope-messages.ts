/**
 * The errors cached functions and revalidation throw when misused, built in
 * one place so every path words them the same. Each names the route, the
 * scope and the constraint, gives the immediate fix, then links to the docs.
 *
 * Ported from Next.js: packages/next/src/server/use-cache/use-cache-messages.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/use-cache/use-cache-messages.ts
 *
 * Next.js always knows the route its work store renders. Vinext names it when
 * an App Router route or a `generateStaticParams` route is known, and leaves
 * the `Route "…": ` prefix out otherwise.
 */

const NEXT_REQUEST_IN_USE_CACHE = "https://nextjs.org/docs/messages/next-request-in-use-cache";

const UNSTABLE_CACHE_API_DOCS =
  "https://nextjs.org/docs/app/api-reference/functions/unstable_cache";

const USE_CACHE_PRIVATE_API_DOCS =
  "https://nextjs.org/docs/app/api-reference/directives/use-cache-private";

const USE_CACHE_PRIVATE_COMPOSITION =
  "https://nextjs.org/docs/messages/use-cache-private-composition";

const REVALIDATE_IN_USE_CACHE = "https://nextjs.org/docs/messages/revalidate-in-use-cache";

const CACHE_TAG_OUTSIDE_USE_CACHE = "https://nextjs.org/docs/messages/cache-tag-outside-use-cache";

const CACHE_LIFE_OUTSIDE_USE_CACHE =
  "https://nextjs.org/docs/messages/cache-life-outside-use-cache";

const NESTED_USE_CACHE_NO_EXPLICIT_CACHELIFE =
  "https://nextjs.org/docs/messages/nested-use-cache-no-explicit-cachelife";

/** The build-time functions that run without a request. */
export type BuildTimeGeneratorName = "generateStaticParams";

function routePrefix(route: string | undefined): string {
  return route === undefined ? "" : `Route "${route}": `;
}

// Request data accessed in caches

function createCookiesInUseCacheError(route: string | undefined): Error {
  return new Error(
    `${routePrefix(route)}\`cookies()\` can't be read inside \`"use cache"\`. Read it outside the cached function and pass what you need as an argument.\nLearn more: ${NEXT_REQUEST_IN_USE_CACHE}`,
  );
}

function createCookiesInUnstableCacheError(route: string | undefined): Error {
  return new Error(
    `${routePrefix(route)}\`cookies()\` can't be read inside \`unstable_cache()\`. Read it outside the cached function and pass what you need as an argument.\nLearn more: ${UNSTABLE_CACHE_API_DOCS}`,
  );
}

function createHeadersInUseCacheError(route: string | undefined): Error {
  return new Error(
    `${routePrefix(route)}\`headers()\` can't be read inside \`"use cache"\`. Read it outside the cached function and pass what you need as an argument.\nLearn more: ${NEXT_REQUEST_IN_USE_CACHE}`,
  );
}

function createHeadersInUnstableCacheError(route: string | undefined): Error {
  return new Error(
    `${routePrefix(route)}\`headers()\` can't be read inside \`unstable_cache()\`. Read it outside the cached function and pass what you need as an argument.\nLearn more: ${UNSTABLE_CACHE_API_DOCS}`,
  );
}

export function createSearchParamsInUseCacheError(route: string | undefined): Error {
  return new Error(
    `${routePrefix(route)}\`searchParams\` can't be read inside \`"use cache"\`. Await it outside the cached function and pass what you need as an argument.\nLearn more: ${NEXT_REQUEST_IN_USE_CACHE}`,
  );
}

function createConnectionInPublicUseCacheError(route: string | undefined): Error {
  return new Error(
    `${routePrefix(route)}\`connection()\` can't be called inside \`"use cache"\` because cached functions may run during prerendering, without an incoming request. Call it outside the cached function.\nLearn more: ${NEXT_REQUEST_IN_USE_CACHE}`,
  );
}

function createConnectionInPrivateUseCacheError(route: string | undefined): Error {
  return new Error(
    `${routePrefix(route)}\`connection()\` can't be called inside \`"use cache: private"\` because private cached functions may run during prefetching, without a navigation request. Call it outside the cached function.\nLearn more: ${USE_CACHE_PRIVATE_API_DOCS}`,
  );
}

function createConnectionInUnstableCacheError(route: string | undefined): Error {
  return new Error(
    `${routePrefix(route)}\`connection()\` can't be called inside \`unstable_cache()\` because cached functions may run during prerendering, without an incoming request. Call it outside the cached function.\nLearn more: ${UNSTABLE_CACHE_API_DOCS}`,
  );
}

export function createRouteHandlerRequestInUseCacheError(
  route: string | undefined,
  expression: string,
): Error {
  return new Error(
    `${routePrefix(route)}\`${expression}\` can't be read inside \`"use cache"\`. Read it outside the cached function and pass what you need as an argument.\nLearn more: ${NEXT_REQUEST_IN_USE_CACHE}`,
  );
}

export function createRouteHandlerRequestInUnstableCacheError(
  route: string | undefined,
  expression: string,
): Error {
  return new Error(
    `${routePrefix(route)}\`${expression}\` can't be read inside \`unstable_cache()\`. Read it outside the cached function and pass what you need as an argument.\nLearn more: ${UNSTABLE_CACHE_API_DOCS}`,
  );
}

// Mutations inside caches and render

/**
 * Used when `draftMode().enable()` or `.disable()` is called inside
 * `"use cache"` or `"use cache: private"`. Reading `draftMode()` is fine
 * inside a cached function, but toggling it is not.
 */
function createDraftModeMutationInUseCacheError(
  route: string | undefined,
  expression: string,
): Error {
  return new Error(
    `${routePrefix(route)}\`${expression}\` can't be called inside \`"use cache"\`. Draft mode can be read inside a cached function, but enabling or disabling it must happen outside.\nLearn more: ${NEXT_REQUEST_IN_USE_CACHE}`,
  );
}

function createDraftModeMutationInUnstableCacheError(
  route: string | undefined,
  expression: string,
): Error {
  return new Error(
    `${routePrefix(route)}\`${expression}\` can't be called inside \`unstable_cache()\`. Draft mode can be read inside a cached function, but enabling or disabling it must happen outside.\nLearn more: ${UNSTABLE_CACHE_API_DOCS}`,
  );
}

export function createRevalidateDuringRenderError(
  route: string | undefined,
  expression: string,
): Error {
  return new Error(
    `${routePrefix(route)}\`${expression}\` can't be called during render. Call it from a Server Action or Route Handler instead.\nLearn more: ${REVALIDATE_IN_USE_CACHE}`,
  );
}

export function createRevalidateInCachedFunctionError(
  route: string | undefined,
  expression: string,
): Error {
  return new Error(
    `${routePrefix(route)}\`${expression}\` can't be called inside a cached function. Call it from a Server Action or Route Handler instead.\nLearn more: ${REVALIDATE_IN_USE_CACHE}`,
  );
}

export function createRevalidateInBuildTimeGeneratorError(
  route: string | undefined,
  expression: string,
  generatorName: BuildTimeGeneratorName,
): Error {
  return new Error(
    `${routePrefix(route)}\`${expression}\` can't be called inside \`${generatorName}\`. Call it from a Server Action or Route Handler instead.\nLearn more: ${REVALIDATE_IN_USE_CACHE}`,
  );
}

// Cache configuration and nesting

export function createCacheTagOutsideUseCacheError(route: string | undefined): Error {
  return new Error(
    `${routePrefix(route)}\`cacheTag()\` can only be called inside a \`"use cache"\` or \`"use cache: private"\` function.\nLearn more: ${CACHE_TAG_OUTSIDE_USE_CACHE}`,
  );
}

export function createCacheLifeOutsideUseCacheError(route: string | undefined): Error {
  return new Error(
    `${routePrefix(route)}\`cacheLife()\` can only be called inside a \`"use cache"\` or \`"use cache: private"\` function.\nLearn more: ${CACHE_LIFE_OUTSIDE_USE_CACHE}`,
  );
}

export function createNestedCacheZeroRevalidateError(
  route: string | undefined,
  cause: Error | undefined,
): Error {
  return new Error(
    `${routePrefix(route)}A nested \`"use cache"\` with \`revalidate: 0\` is inside an outer \`"use cache"\` that has no \`cacheLife()\`. Add \`cacheLife()\` to the outer one to choose whether to prerender it with a non-zero \`revalidate\` or keep it dynamic with \`revalidate: 0\`.\nLearn more: ${NESTED_USE_CACHE_NO_EXPLICIT_CACHELIFE}`,
    { cause },
  );
}

export function createNestedCacheShortExpireError(
  route: string | undefined,
  cause: Error | undefined,
): Error {
  return new Error(
    `${routePrefix(route)}A nested \`"use cache"\` with a short \`expire\` (under 5 minutes) is inside an outer \`"use cache"\` that has no \`cacheLife()\`. Add \`cacheLife()\` to the outer one to choose whether to prerender it with a longer \`expire\` or keep it dynamic with a short \`expire\`.\nLearn more: ${NESTED_USE_CACHE_NO_EXPLICIT_CACHELIFE}`,
    { cause },
  );
}

// Private cache composition and request context

export function createUseCachePrivateInsidePublicUseCacheError(route: string | undefined): Error {
  return new Error(
    `${routePrefix(route)}\`"use cache: private"\` can't be nested inside \`"use cache"\` because a shared cached function can't depend on private request data. Nest it only inside another \`"use cache: private"\`.\nLearn more: ${USE_CACHE_PRIVATE_COMPOSITION}`,
  );
}

export function createUseCachePrivateInsideUnstableCacheError(route: string | undefined): Error {
  return new Error(
    `${routePrefix(route)}\`"use cache: private"\` can't be used inside \`unstable_cache()\` because \`unstable_cache()\` uses a shared cache that can't contain private request data. Call the private cached function outside \`unstable_cache()\`.\nLearn more: ${USE_CACHE_PRIVATE_COMPOSITION}`,
  );
}

export function createUseCachePrivateOutsideRequestContextError(
  route: string | undefined,
  functionName: BuildTimeGeneratorName,
): Error {
  return new Error(
    `${routePrefix(route)}\`"use cache: private"\` needs an active request, so it can't be used during \`${functionName}\` or other build-time contexts. Move it to a request-time component or function.\nLearn more: ${USE_CACHE_PRIVATE_COMPOSITION}`,
  );
}

// The request APIs vinext guards with one call, mapped to Next.js's errors.

/** A request API that a cache scope rejects, named as its error names it. */
export type CacheScopeRequestApi =
  | "headers()"
  | "cookies()"
  | "connection()"
  | "searchParams"
  | "draftMode().enable()"
  | "draftMode().disable()";

/** The error `api` throws inside a public `"use cache"`. */
export function createRequestApiInUseCacheError(
  api: CacheScopeRequestApi,
  route: string | undefined,
): Error {
  switch (api) {
    case "headers()":
      return createHeadersInUseCacheError(route);
    case "cookies()":
      return createCookiesInUseCacheError(route);
    case "connection()":
      return createConnectionInPublicUseCacheError(route);
    case "searchParams":
      return createSearchParamsInUseCacheError(route);
    case "draftMode().enable()":
    case "draftMode().disable()":
      return createDraftModeMutationInUseCacheError(route, api);
  }
}

/** The error `api` throws inside `unstable_cache()`. */
export function createRequestApiInUnstableCacheError(
  api: CacheScopeRequestApi,
  route: string | undefined,
): Error {
  switch (api) {
    case "headers()":
      return createHeadersInUnstableCacheError(route);
    case "cookies()":
      return createCookiesInUnstableCacheError(route);
    case "connection()":
      return createConnectionInUnstableCacheError(route);
    case "searchParams":
      // Next.js has no `searchParams` error of its own for unstable_cache();
      // this is its wording for request data read there.
      return createRouteHandlerRequestInUnstableCacheError(route, api);
    case "draftMode().enable()":
    case "draftMode().disable()":
      return createDraftModeMutationInUnstableCacheError(route, api);
  }
}

/**
 * The error `api` throws inside `"use cache: private"`, or null when a private
 * cache may use it. Like Next.js, a private cache reads request headers,
 * cookies and searchParams, but can't call `connection()` or toggle draft mode.
 */
export function createRequestApiInPrivateUseCacheError(
  api: CacheScopeRequestApi,
  route: string | undefined,
): Error | null {
  switch (api) {
    case "connection()":
      return createConnectionInPrivateUseCacheError(route);
    case "draftMode().enable()":
    case "draftMode().disable()":
      return createDraftModeMutationInUseCacheError(route, api);
    case "headers()":
    case "cookies()":
    case "searchParams":
      return null;
  }
}

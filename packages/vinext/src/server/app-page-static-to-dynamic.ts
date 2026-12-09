/**
 * Next.js's check that a page its build generated statically stays static
 * when it renders at runtime: an on-demand render of a path the build didn't
 * prerender, or a regeneration of one it did. A render that turned dynamic
 * fails with a 500, nothing is stored, and Next.js reports the error.
 *
 * Ported from Next.js 16.4.6:
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/templates/app-page-runtime.ts
 * (lines 1142-1163: `isSSG && cacheControl?.revalidate === 0 && !isDev &&
 * !isRoutePPREnabled`)
 *
 * The Node server's MISS (app-page-render.ts), its regeneration
 * (app-page-cache.ts) and the Workers Cache admission (cacheability-request.ts)
 * share it.
 */

/**
 * Whether a production render of a page the build generated statically fails
 * once it turns dynamic. Development guesses which page is static, so Next.js
 * never fails there, and a PPR route's shell expects dynamic holes. A
 * prerender reports its dynamic usage to the build instead. A draft mode
 * request and a server action's render are request-specific: Next.js renders
 * them with `renderOperation: 'render'` (`supportsDynamicResponse ||
 * isPossibleServerAction`, app-page-runtime.ts:1710-1720), not as a
 * prerender, so they carry no revalidate of 0 to fail on (app-render.tsx,
 * `applyMetadataFromPrerenderResult`).
 */
export function failsAppPageWhenTurnedDynamic(options: {
  isDraftMode?: boolean;
  isPrerender?: boolean;
  isProgressiveActionRender?: boolean;
  isProduction: boolean;
  isRoutePPREnabled?: boolean;
  staticGeneration: "static" | "dynamic" | undefined;
}): boolean {
  return (
    options.isProduction &&
    options.isDraftMode !== true &&
    options.isPrerender !== true &&
    options.isProgressiveActionRender !== true &&
    options.isRoutePPREnabled !== true &&
    options.staticGeneration === "static"
  );
}

/**
 * Whether a render turned dynamic as Next.js reads it: an effective revalidate
 * of 0, which a dynamic API use, a no-store fetch or a zero cacheLife gives.
 */
export function appPageRenderTurnedDynamic(options: {
  revalidate?: number | false | null;
  usedDynamicApi: boolean;
}): boolean {
  return options.usedDynamicApi || options.revalidate === 0;
}

/** Next.js's error, for the request's pathname. */
export function createAppPageStaticToDynamicError(pathname: string): Error {
  return new Error(
    `Page changed from static to dynamic at runtime ${pathname}` +
      "\nsee more here https://nextjs.org/docs/messages/app-static-to-dynamic-error",
  );
}

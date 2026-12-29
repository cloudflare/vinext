import { patternToNextRoute } from "../routing/route-pattern.js";
import { createAppPrerenderStaticParamsResolver } from "./app-prerender-static-params.js";

/** Next.js's error for a Cache Components generateStaticParams that returns no params. */
export const EMPTY_CACHE_COMPONENTS_STATIC_PARAMS_MESSAGE =
  "When using Cache Components, all `generateStaticParams` functions must return at least one result. " +
  "This is to ensure that we can perform build-time validation that there is no other dynamic accesses that would cause a runtime error.\n\n" +
  "Learn more: https://nextjs.org/docs/messages/empty-generate-static-params";

/**
 * Under partial prerendering (Cache Components), Next.js fails an App page
 * under a dynamic root layout unless its composed generateStaticParams sets
 * give at least one value for every root param. It drops each set missing a
 * root param (build/static-paths/app.ts generateAllParamCombinations), then
 * throws when none is left (validateParams). The error names the route in
 * Next.js's page form (`/[lang]/blog/[slug]`). Returns that error's message,
 * or `null` when the sets provide the root params.
 */
export function missingRootParamsMessage(
  route: { pattern: string; rootParamNames?: readonly string[] | null },
  paramSets: readonly Record<string, unknown>[],
): string | null {
  const rootParamNames = route.rootParamNames ?? [];
  if (rootParamNames.length === 0) return null;
  const provided = paramSets.some((params) =>
    rootParamNames.every((name) => Object.hasOwn(params, name) && params[name] !== undefined),
  );
  if (provided) return null;
  const page = patternToNextRoute(route.pattern);
  if (rootParamNames.length === 1) {
    return `A required root parameter (${rootParamNames[0]}) was not provided in generateStaticParams for ${page}, please provide at least one value.`;
  }
  return `Required root params (${rootParamNames.join(", ")}) were not provided in generateStaticParams for ${page}, please provide at least one value for each.`;
}

/**
 * `next dev` runs a dynamic App page's static paths on each request
 * (server/dev/static-paths-worker.ts), with partial prerendering under Cache
 * Components, so the request fails with the build's error when no
 * generateStaticParams set gives every root param a value.
 *
 * `generators` are the route's generateStaticParams functions in the order
 * Next.js's build calls them (appPageStaticParamsTreeModules), chained as in
 * its generateRouteStaticParams, where an empty result fails.
 */
export async function assertAppPageRootParams(options: {
  generators: readonly ((input: { params: Record<string, unknown> }) => unknown)[];
  rootParamNames: readonly string[];
  routePattern: string;
}): Promise<void> {
  const route = { pattern: options.routePattern, rootParamNames: options.rootParamNames };
  const resolve = createAppPrerenderStaticParamsResolver(
    options.generators,
    options.rootParamNames,
  );
  const result = resolve
    ? await resolve({ params: {}, rejectEmptyResults: true, route: options.routePattern })
    : null;
  const paramSets = Array.isArray(result) ? (result as Record<string, unknown>[]) : [];
  // The resolver returns no sets only when a generator returned none.
  if (options.generators.length > 0 && paramSets.length === 0) {
    throw new Error(EMPTY_CACHE_COMPONENTS_STATIC_PARAMS_MESSAGE);
  }
  const message = missingRootParamsMessage(route, paramSets);
  if (message) throw new Error(message);
}

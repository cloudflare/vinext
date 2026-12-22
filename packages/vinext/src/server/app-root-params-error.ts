import { patternToNextRoute } from "../routing/route-pattern.js";

/**
 * Next.js's Cache Components root param error for an App page under a dynamic
 * root layout, or `null` when its composed generateStaticParams sets give
 * every root param a value. Next.js drops each set missing a root param
 * (build/static-paths/app.ts generateAllParamCombinations), then throws when
 * none is left (validateParams). The error names the route in Next.js's page
 * form (`/[lang]/blog/[slug]`).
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

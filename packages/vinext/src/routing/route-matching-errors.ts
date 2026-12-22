/**
 * The errors Next.js reports for an app strict route matching can't route
 * completely. `next build` fails with them; `next dev` logs them.
 *
 * Ported from Next.js:
 * - packages/next/src/shared/lib/errors/unmatched-app-pages-error.ts
 * - packages/next/src/shared/lib/errors/incompatible-parallel-route-slots-error.ts
 * - packages/next/src/server/lib/router-utils/strict-route-matching-config.ts
 * - packages/next/src/build/entries.ts (createEntrypoints)
 */
import path, { toSlash } from "pathslash";
import type { AppRouteMatchingIssues } from "./app-route-graph.js";

export const STRICT_ROUTE_MATCHING_DEFAULT_WARNING =
  "Strict route matching is enabled by default. This validation indicates a bug in your app's route structure, but you can temporarily restore loose route matching by setting `deprecated.looseRouteMatching` to `true` in your Next.js config.";

export class UnmatchedAppPagesError extends Error {
  constructor(pagePaths: readonly string[]) {
    const formattedPagePaths = pagePaths.map((pagePath) => `- ${pagePath}`).join("\n");
    super(
      `The following page files do not match any complete route:\n${formattedPagePaths}\n\nEvery page must be part of at least one complete route. Add matching pages or default files for the sibling parallel route slots, or remove the unreachable pages.`,
    );
    this.name = "UnmatchedAppPagesError";
    this.stack = undefined;
  }
}

export type IncompatibleParallelRouteSlots = {
  layoutFile: string;
  route: string;
  missingSlots: readonly string[];
};

export class IncompatibleParallelRouteSlotsError extends Error {
  constructor(routes: readonly IncompatibleParallelRouteSlots[]) {
    const routesByLayout = new Map<string, IncompatibleParallelRouteSlots[]>();
    for (const route of routes) {
      const layoutRoutes = routesByLayout.get(route.layoutFile);
      if (layoutRoutes) layoutRoutes.push(route);
      else routesByLayout.set(route.layoutFile, [route]);
    }

    const formattedLayouts = [...routesByLayout]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([layoutFile, layoutRoutes]) => {
        const formattedRoutes = layoutRoutes
          .sort((a, b) => a.route.localeCompare(b.route))
          .map(
            ({ route, missingSlots }) =>
              `- ${route} is missing a matching page or default.tsx in ${missingSlots.join(", ")}`,
          )
          .join("\n");
        return `${layoutFile}\n${formattedRoutes}`;
      })
      .join("\n\n");

    super(
      `The following layouts have parallel route slots that cannot render the same URLs:\n${formattedLayouts}\n\nEvery URL matched by one slot must have a matching page or default.tsx in every sibling slot.`,
    );
    this.name = "IncompatibleParallelRouteSlotsError";
    this.stack = undefined;
  }
}

/**
 * The errors for a route graph's matching issues, in the order Next.js
 * reports them, with file paths relative to the project root.
 */
export function createRouteMatchingErrors(issues: AppRouteMatchingIssues, root: string): Error[] {
  const errors: Error[] = [];
  if (issues.incompatibleParallelRouteSlots.length > 0) {
    errors.push(
      new IncompatibleParallelRouteSlotsError(
        issues.incompatibleParallelRouteSlots.map((incompatible) => ({
          ...incompatible,
          layoutFile: toSlash(path.relative(root, incompatible.layoutFile)),
        })),
      ),
    );
  }
  if (issues.unmatchedAppPages.length > 0) {
    errors.push(
      new UnmatchedAppPagesError(
        issues.unmatchedAppPages.map((pagePath) => toSlash(path.relative(root, pagePath))),
      ),
    );
  }
  return errors;
}

/**
 * The one error `next build` throws for these errors: the error itself when
 * there's one, their messages joined when there are more.
 */
export function combineRouteMatchingErrors(errors: readonly Error[]): Error | null {
  if (errors.length === 0) return null;
  if (errors.length === 1) return errors[0];
  return new Error(errors.map((error) => error.message).join("\n\n"));
}

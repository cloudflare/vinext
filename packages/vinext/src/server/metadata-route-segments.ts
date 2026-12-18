import type { MetadataFileRoute } from "./metadata-routes.js";

export function routeSegmentsApply(
  routeSegments: readonly string[],
  routePrefixSegments: readonly string[],
): boolean {
  if (routePrefixSegments.length > routeSegments.length) {
    return false;
  }

  for (let index = 0; index < routePrefixSegments.length; index++) {
    if (routeSegments[index] !== routePrefixSegments[index]) {
      return false;
    }
  }

  return true;
}

/**
 * Whether a file's directory is on the rendered branch, including the
 * `@children` folder whose `page` the route renders: a page route's segments
 * leave out a trailing `@children` (`app/foo/@children/page.tsx` is `["foo"]`),
 * so that folder is on the branch only when it holds a page and the route ends
 * at its parent. `app/foo/page.tsx` is `["foo"]` too, but next-app-loader then
 * skips the `@children` folder, and a sibling route below the parent
 * (`app/foo/[...rest]`) doesn't render it. Named slots still don't apply.
 */
export function routeSegmentsApplyThroughChildren(
  routeSegments: readonly string[],
  routePrefixSegments: readonly string[],
  childrenFolderHasPage: boolean | undefined,
): boolean {
  if (routeSegmentsApply(routeSegments, routePrefixSegments)) return true;
  const parentLength = routePrefixSegments.length - 1;
  return (
    childrenFolderHasPage === true &&
    routePrefixSegments[parentLength] === "@children" &&
    routeSegments.length === parentLength &&
    routeSegmentsApply(routeSegments, routePrefixSegments.slice(0, parentLength))
  );
}

function removeParallelRouteSegments(routeSegments: readonly string[]): string[] {
  return routeSegments.filter((segment) => !segment.startsWith("@"));
}

export function routeSegmentsApplyWithParallelSlots(
  routeSegments: readonly string[],
  routePrefixSegments: readonly string[],
): boolean {
  if (routeSegmentsApply(routeSegments, routePrefixSegments)) {
    return true;
  }

  const visiblePrefixSegments = removeParallelRouteSegments(routePrefixSegments);
  return (
    visiblePrefixSegments.length !== routePrefixSegments.length &&
    routeSegmentsApply(routeSegments, visiblePrefixSegments)
  );
}

/**
 * The metadata files of the segments along `routeSegments` itself: a parallel
 * slot's files apply only when that slot is on the branch. One whose segments
 * aren't known applies wherever its prefix does.
 */
export function filterMetadataRoutesForSegments(
  metadataRoutes: readonly MetadataFileRoute[],
  routeSegments: readonly string[],
): MetadataFileRoute[] {
  return metadataRoutes.filter(
    (route) => !route.routeSegments || routeSegmentsApply(routeSegments, route.routeSegments),
  );
}

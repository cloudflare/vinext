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
 * Whether a file's directory is on the rendered branch, with `@children`
 * folders transparent: one is its parent's `children` branch, which a page
 * route's segments leave out. Named slots still don't apply.
 */
export function routeSegmentsApplyThroughChildren(
  routeSegments: readonly string[],
  routePrefixSegments: readonly string[],
): boolean {
  const isChildrenFolder = (segment: string) => segment === "@children";
  if (!routePrefixSegments.some(isChildrenFolder) && !routeSegments.some(isChildrenFolder)) {
    return routeSegmentsApply(routeSegments, routePrefixSegments);
  }
  return routeSegmentsApply(
    routeSegments.filter((segment) => !isChildrenFolder(segment)),
    routePrefixSegments.filter((segment) => !isChildrenFolder(segment)),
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

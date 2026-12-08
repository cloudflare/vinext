import { readRouteCacheabilityState } from "vinext/shims/cacheability-classification";
import {
  cacheabilityManifestPageState,
  type CacheabilityManifest,
  type CacheabilityManifestRouteState,
  type CacheabilityRepresentation,
} from "./cacheability-manifest.js";
import { isPrerenderedAppRoutePattern } from "./pregenerated-concrete-paths.js";

/** Whether the build generated an App page route statically. */
export type AppPageStaticGeneration = "static" | "dynamic";

/** The deploy manifest's state for the request's path, or `undefined` without one. */
export function readManifestAdmissionState(
  routePattern: string,
): CacheabilityManifestRouteState | null | undefined {
  const admission = readRouteCacheabilityState()?.admission;
  if (
    admission?.policy !== "manifest" ||
    admission.representation === undefined ||
    admission.routePathname === undefined
  ) {
    return undefined;
  }
  return cacheabilityManifestPageState(
    admission.manifest as CacheabilityManifest,
    { kind: "app-page", pattern: routePattern },
    admission.representation as CacheabilityRepresentation,
    admission.routePathname,
  );
}

/**
 * Whether the build generated the route statically, as Next.js reads its
 * prerender manifest for `isSSG` (build/templates/app-page-runtime.ts): a
 * route listed in `routes`, or in `dynamicRoutes` by its pattern. vinext's
 * prerender manifest is keyed by the same route pattern, its fallback shell and
 * empty `generateStaticParams` included. A deployment without one (a Worker
 * deployed without local prerendering) can still have the cacheability
 * manifest its deploy probe wrote, whose `static-candidate` state marks the
 * paths it found static. With neither, the build's classification is unknown,
 * and the render keeps its route policy.
 *
 * Kept apart from the dispatch so the Workers Cache admission, which runs in
 * the same isolate, reads the same classification without loading it.
 */
export function resolveAppPageStaticGeneration(
  routePattern: string,
): AppPageStaticGeneration | undefined {
  const prerendered = isPrerenderedAppRoutePattern(routePattern);
  if (prerendered !== undefined) return prerendered ? "static" : "dynamic";
  const manifestState = readManifestAdmissionState(routePattern);
  if (manifestState === undefined) return undefined;
  return manifestState === "static-candidate" ? "static" : "dynamic";
}

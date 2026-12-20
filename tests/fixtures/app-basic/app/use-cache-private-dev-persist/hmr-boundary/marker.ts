// Only ./marker/route.ts imports this, and that route accepts this module's hot
// updates, so an edit here stops at the route: the RSC entry isn't
// re-evaluated. The cached function in ./cached.ts reads the value it sets.
export const marker = "initial";
(globalThis as { __vinextPrivateDevBoundaryMarker?: string }).__vinextPrivateDevBoundaryMarker =
  marker;

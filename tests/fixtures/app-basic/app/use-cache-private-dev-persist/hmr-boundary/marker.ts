// Only ./marker/route.ts imports this, and it accepts its own hot updates, so
// an edit here stops at this module: neither the route nor the RSC entry is
// re-evaluated. The cached function in ./cached.ts reads the value it sets.
export const marker = "initial";
(globalThis as { __vinextPrivateDevBoundaryMarker?: string }).__vinextPrivateDevBoundaryMarker =
  marker;

if (import.meta.hot) {
  import.meta.hot.accept();
}

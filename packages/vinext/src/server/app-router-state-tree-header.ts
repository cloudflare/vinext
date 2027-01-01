/**
 * Validation of the `Next-Router-State-Tree` request header, ported from
 * Next.js: packages/next/src/server/app-render/parse-and-validate-flight-router-state.tsx
 * and the `flightRouterStateSchema` superstruct schema in
 * packages/next/src/server/app-render/types.ts.
 *
 * Next.js parses the header when an RSC request renders an App Router page and
 * fails that render (500) when it can't. vinext's client sends its own
 * `{ pathAndSearch, routeId }` prefetch state in the same header, which stays
 * valid here.
 */

// '{"children":["",{}]}'.length === 20, times ~2,000 route segment states.
const MAX_ROUTER_STATE_TREE_HEADER_LENGTH = 20 * 2000;

const DYNAMIC_PARAM_TYPES = new Set([
  "c",
  "ci(..)(..)",
  "ci(.)",
  "ci(..)",
  "ci(...)",
  "oc",
  "d",
  "di(..)(..)",
  "di(.)",
  "di(..)",
  "di(...)",
]);

const REFRESH_MARKERS = new Set(["refetch", "inside-shared-layout", "metadata-only"]);

// superstruct's `object`/`record` check: arrays count as objects too.
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSegment(value: unknown): boolean {
  if (typeof value === "string") return true;
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    typeof value[0] === "string" &&
    typeof value[1] === "string" &&
    typeof value[2] === "string" &&
    DYNAMIC_PARAM_TYPES.has(value[2]) &&
    (value[3] === null ||
      (Array.isArray(value[3]) && value[3].every((sibling) => typeof sibling === "string")))
  );
}

function isFlightRouterState(value: unknown): boolean {
  // superstruct's tuple rejects elements past the schema's last position.
  if (!Array.isArray(value) || value.length < 2 || value.length > 6) return false;
  const [segment, parallelRoutes, url, refresh, hasLoading, extra] = value;
  return (
    isSegment(segment) &&
    isObject(parallelRoutes) &&
    Object.values(parallelRoutes).every(isFlightRouterState) &&
    (url === undefined ||
      url === null ||
      (Array.isArray(url) &&
        url.length === 2 &&
        typeof url[0] === "string" &&
        typeof url[1] === "string")) &&
    (refresh === undefined ||
      refresh === null ||
      (typeof refresh === "string" && REFRESH_MARKERS.has(refresh))) &&
    (hasLoading === undefined ||
      hasLoading === null ||
      (typeof hasLoading === "number" && !Number.isNaN(hasLoading))) &&
    (extra === undefined || typeof extra === "string")
  );
}

/** vinext's prefetch router state (createRscRequestHeaders). */
function isVinextPrefetchRouterState(value: unknown): boolean {
  if (!isObject(value) || Array.isArray(value)) return false;
  const pathAndSearch = Reflect.get(value, "pathAndSearch");
  const routeId = Reflect.get(value, "routeId");
  return (
    typeof pathAndSearch === "string" &&
    pathAndSearch.startsWith("/") &&
    typeof routeId === "string" &&
    routeId.length > 0
  );
}

/**
 * Returns the error Next.js throws for an invalid `Next-Router-State-Tree`
 * header, or null when the header is absent or valid.
 */
export function validateRouterStateTreeHeader(value: string | null): Error | null {
  if (value === null) return null;
  if (value.length > MAX_ROUTER_STATE_TREE_HEADER_LENGTH) {
    return new Error("The router state header was too large.");
  }
  try {
    const state: unknown = JSON.parse(decodeURIComponent(value));
    if (isFlightRouterState(state) || isVinextPrefetchRouterState(state)) return null;
  } catch {
    // Reported below with Next.js's message.
  }
  return new Error("The router state header was sent but could not be parsed.");
}

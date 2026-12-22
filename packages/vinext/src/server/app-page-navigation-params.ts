import { matchRoutePattern, matchRoutePatternRaw } from "../routing/route-pattern.js";
import type { AppPageParams } from "./app-page-boundary.js";
import { SIBLING_PAGE_INTERCEPT_SLOT_KEY } from "./app-rsc-route-matching.js";

type AppPageNavigationParamModule = {
  default?: unknown;
};

/**
 * A nested slot (the `@slot` of a layout inside a slot) as far as its params
 * go: a page matched by another pattern than the URL below its owner carries
 * both (see `NestedParallelSlot` in app-route-graph.ts).
 */
export type AppPageNavigationParamNestedSlot = {
  patternParts?: readonly string[] | null;
  ownerUrlParts?: readonly string[] | null;
  nestedSlots?: readonly AppPageNavigationParamNestedSlot[] | null;
};

export type AppPageNavigationParamSlot = {
  __loadDefault?: unknown;
  __loadPage?: unknown;
  default?: unknown;
  page?: unknown;
  slotPatternParts?: readonly string[] | null;
  slotParamNames?: readonly string[] | null;
  nestedSlots?: readonly AppPageNavigationParamNestedSlot[] | null;
};

type AppPageNavigationParamRoute = {
  params?: readonly string[] | null;
  slots?: Readonly<Record<string, AppPageNavigationParamSlot>> | null;
};

type AppPageNavigationParamInterceptOptions = {
  interceptPage?: unknown;
  interceptParams?: AppPageParams | null;
  interceptSlotKey?: string | null;
  /** The intercepting route's own slots, which take the intercepted slot's place. */
  interceptBranchSlots?: {
    nestedSlots?: readonly AppPageNavigationParamNestedSlot[] | null;
  } | null;
};

/**
 * Merge the params of each nested slot page matched by another pattern into
 * `target`, recursively. Next.js's useParams() reads the params of every
 * segment of the router state tree, parallel routes at any depth included
 * (getSelectedParams). `branchParams` holds the enclosing branch's values,
 * in the param names its `ownerUrlParts` use.
 */
function mergeNestedSlotParams(
  target: AppPageParams,
  nestedSlots: readonly AppPageNavigationParamNestedSlot[] | null | undefined,
  branchParams: AppPageParams,
): void {
  for (const nestedSlot of nestedSlots ?? []) {
    let nestedParams = branchParams;
    if (nestedSlot.patternParts && nestedSlot.ownerUrlParts) {
      const urlParts = nestedSlot.ownerUrlParts.flatMap((part) => {
        if (!part.startsWith(":")) return [part];
        const isCatchAll = part.endsWith("+") || part.endsWith("*");
        const value = branchParams[isCatchAll ? part.slice(1, -1) : part.slice(1)];
        return Array.isArray(value) ? value : value === undefined ? [] : [value];
      });
      const matched = matchRoutePatternRaw(urlParts, nestedSlot.patternParts);
      if (matched) {
        mergeAppPageParams(target, matched);
        nestedParams = { ...branchParams, ...matched };
      }
    }
    mergeNestedSlotParams(target, nestedSlot.nestedSlots, nestedParams);
  }
}

export function resolveSlotParamOverrides(
  route: AppPageNavigationParamRoute,
  routePath: string,
): Readonly<Record<string, AppPageParams>> | null {
  const overrides: Record<string, AppPageParams> = {};
  const slots = route.slots;
  if (slots) {
    let urlParts: string[] | null = null;
    const routeParamSet = collectParamNameSet(route.params);
    for (const [slotKey, slot] of Object.entries(slots)) {
      const patternParts = slot.slotPatternParts;
      const paramNames = slot.slotParamNames;
      if (!patternParts || patternParts.length === 0) continue;
      // Skip when every slot param is already a route param — the route's
      // matched params already carry the values the slot page expects.
      // Empty `paramNames` (slot pattern has no dynamic markers) also skips:
      // there's nothing to extract, so the route's matched params suffice.
      if (paramNames && paramNames.every((name) => routeParamSet.has(name))) continue;

      if (urlParts === null) {
        urlParts = routePath.split("/").filter(Boolean);
      }
      const matched = matchRoutePattern(urlParts, patternParts);
      if (!matched) continue;

      overrides[slotKey] = matched;
    }
  }

  return Object.keys(overrides).length > 0 ? overrides : null;
}

function mergeAppPageParams(target: AppPageParams, source: AppPageParams): void {
  for (const [key, value] of Object.entries(source)) {
    target[key] = value;
  }
}

function isDefaultExportModule(module: unknown): module is AppPageNavigationParamModule {
  return typeof module === "object" && module !== null;
}

function hasDefaultExport(module: unknown): boolean {
  if (!isDefaultExportModule(module)) return false;
  return module?.default !== null && module?.default !== undefined;
}

export function resolveAppPageNavigationParams(
  route: AppPageNavigationParamRoute,
  routeParams: AppPageParams,
  routePath: string,
  opts?: AppPageNavigationParamInterceptOptions | null,
): AppPageParams {
  const navigationParams: AppPageParams = { ...routeParams };
  const slotParamOverrides = resolveSlotParamOverrides(route, routePath);

  for (const [slotKey, slot] of Object.entries(route.slots ?? {})) {
    const isInterceptedSlot =
      opts?.interceptSlotKey === slotKey &&
      opts.interceptSlotKey !== SIBLING_PAGE_INTERCEPT_SLOT_KEY &&
      hasDefaultExport(opts.interceptPage);
    // A slot is considered active here if it exports a default component (page or fallback).
    // This is distinct from the optimistic-routing path (which keys off manifest bindings)
    // and the route graph (which keys off pagePath existence), but functionally equivalent
    // for param extraction today since default-only slots do not specify pattern parts.
    // The request stage of a staged deployment never loads slot modules, so a
    // lazy loader stands in for the module it would load.
    if (
      !isInterceptedSlot &&
      !hasDefaultExport(slot.page) &&
      !hasDefaultExport(slot.default) &&
      !slot.__loadPage &&
      !slot.__loadDefault
    ) {
      continue;
    }

    const slotParams = isInterceptedSlot
      ? (opts?.interceptParams ?? routeParams)
      : // Fallback to routeParams when slotParamOverrides missing — the slot
        // is active but contributes no new params (all its param names are
        // already route params, or the slot has no pattern parts). Merging
        // routeParams here is a deliberate no-op that keeps the loop uniform.
        (slotParamOverrides?.[slotKey] ?? routeParams);
    mergeAppPageParams(navigationParams, slotParams);
    mergeNestedSlotParams(
      navigationParams,
      isInterceptedSlot ? opts?.interceptBranchSlots?.nestedSlots : slot.nestedSlots,
      { ...routeParams, ...slotParams },
    );
  }

  return navigationParams;
}

function collectParamNameSet(params: readonly string[] | undefined | null): Set<string> {
  const set = new Set<string>();
  if (params) {
    for (const name of params) set.add(name);
  }
  return set;
}

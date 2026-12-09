import { cloneElement, createElement, isValidElement, Suspense, type ReactNode } from "react";
import {
  ErrorBoundary,
  ForbiddenBoundary,
  NotFoundBoundary,
  RedirectBoundary,
  UnauthorizedBoundary,
} from "vinext/shims/error-boundary";
import { LayoutSegmentProvider } from "vinext/shims/layout-segment-context";
import { SegmentKeyBoundary } from "vinext/shims/slot";
import {
  getSegmentCache,
  type RouteEntry,
  type RouteEntryKey,
  type SegmentCache,
} from "vinext/shims/internal/app-segment-cache";
import { predictRouteEntry } from "vinext/shims/internal/app-segment-navigation";
import { isUnknownRecord } from "../utils/record.js";
import { stripBasePath } from "../utils/base-path.js";
import { decodeMatchedParams, splitPathnameForRouteMatch } from "../routing/utils.js";
import {
  buildOptimisticRouteTrie,
  matchOptimisticRouteTrie,
  type OptimisticRouteTrieMatch,
  type OptimisticRouteTrieNode as TrieNode,
} from "../routing/optimistic-route-trie.js";
import type { RouteManifestSlotBinding } from "../routing/app-route-graph.js";
import type {
  BrowserRouteManifest,
  BrowserRouteManifestRoute,
} from "../routing/browser-route-manifest.js";
import { extractRawRoutePatternParams, matchRoutePattern } from "../routing/route-pattern.js";
import {
  createNestedBfcacheSlotSegmentId,
  deriveBfcacheSegmentIdentity,
  isNestedBfcacheSlotSegmentId,
} from "./bfcache-identity.js";
import { stripRscCacheBustingSearchParam } from "./app-rsc-cache-busting.js";
import {
  AppElementsWire,
  APP_BFCACHE_SEGMENT_IDENTITIES_KEY,
  APP_PREFETCH_LOADING_SHELL_MARKER_KEY,
  APP_PREFETCH_LOADING_SHELL_ROUTE_STATE_KEY,
  APP_PREFETCH_LOADING_SHELL_SLOT_IDS_KEY,
  APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY,
  APP_STREAMING_METADATA_BODY_ID_PREFIX,
  setOptimisticStateKeyRebinder,
  type AppElementValue,
  type AppElements,
} from "./app-elements.js";
import {
  APP_PAGE_DEFAULT_SEGMENT_KEY,
  APP_PAGE_SEGMENT_KEY,
  canonicalizeAppPageParams,
  createAppPageSegmentStateKeyRebinder,
  createAppPageSourcePage,
  resolveAppPagePatternStateKey,
  resolveAppPageSemanticSegmentStateKey,
  resolveAppPageTemplateStateKey,
} from "./app-page-segment-state.js";

type OptimisticRouteTrieNode = TrieNode<BrowserRouteManifestRoute>;
type OptimisticRouteMatch = OptimisticRouteTrieMatch<BrowserRouteManifestRoute>;

export type OptimisticRouteTemplate = {
  /**
   * The params the learned payload advertised as closed (see
   * `AppElementsWire.keys.closedParamNames`). Absent means none.
   */
  closedParamNames?: readonly string[];
  elements: AppElements;
  /**
   * Tree position of the children loading boundary a loading shell stops at,
   * or null when the template is not a loading shell or the shell stops only
   * at a slot's loading.
   */
  loadingTreePosition: number | null;
  mountedSlotsHeader: string | null;
  omittedBfcacheSegmentIds: readonly string[];
  omittedLayoutIds: readonly string[];
  pageElementIds: readonly string[];
  /** The navigation params of the URL the template was learned from. */
  params: Readonly<Record<string, string | string[]>>;
  routeId: string;
  /**
   * Route state key a loading shell that mirrors the route's own boundaries
   * keys them by, as the server rendered them for the URL the template was
   * learned from. Null when the shell does not mirror them.
   */
  routeStateKey: string | null;
  /** Slot entries in which such a shell renders the route's loading boundary. */
  shellSlotIds: readonly string[];
  /** Route state key of the URL the template was learned from. */
  urlRouteStateKey: string;
};

type OptimisticNavigationPayload = {
  elements: AppElements;
  params: Record<string, string | string[]>;
  routeParams: Record<string, string | string[]>;
  template: OptimisticRouteTemplate;
  urlParts: readonly string[];
};

const routeTrieCache = new WeakMap<BrowserRouteManifest, OptimisticRouteTrieNode>();
// Shared never-settling thenable used to suspend optimistic page segments until
// the real RSC payload replaces them.
const OPTIMISTIC_ROUTE_SEGMENT_SUSPENSE_TRIGGER = new Promise<never>(() => {});
const REACT_LAZY_TYPE = Symbol.for("react.lazy");

/**
 * With `urlRouteStateKey`, keys the template learned from that URL. Without
 * it, keys the route's latest template, which other URLs of the route reuse.
 */
export function getOptimisticRouteTemplateKey(options: {
  interceptionContext: string | null;
  mountedSlotsHeader: string | null;
  routeId: string;
  urlRouteStateKey?: string | null;
}): string {
  const key = `${options.routeId}\0${options.interceptionContext ?? ""}\0${options.mountedSlotsHeader ?? ""}`;
  return options.urlRouteStateKey == null ? key : `${key}\0${options.urlRouteStateKey}`;
}

export function getOptimisticPrefetchSourceKey(options: {
  cacheKey: string;
  interceptionContext: string | null;
  mountedSlotsHeader: string | null;
}): string {
  return `${options.cacheKey}\0${options.interceptionContext ?? ""}\0${options.mountedSlotsHeader ?? ""}`;
}

function buildRouteTrie(routeManifest: BrowserRouteManifest): OptimisticRouteTrieNode {
  return buildOptimisticRouteTrie(
    routeManifest.segmentGraph.routes.values(),
    process.env.NODE_ENV !== "production"
      ? (existingParamName, part) =>
          console.warn(
            `[vinext] Optimistic route trie found conflicting dynamic segments at the same level: :${existingParamName} vs ${part}`,
          )
      : undefined,
  );
}

function getRouteTrie(routeManifest: BrowserRouteManifest): OptimisticRouteTrieNode {
  const existing = routeTrieCache.get(routeManifest);
  if (existing) return existing;

  const trie = buildRouteTrie(routeManifest);
  routeTrieCache.set(routeManifest, trie);
  return trie;
}

function hrefToRouteParts(
  href: string,
  basePath: string,
): { normalized: string[]; raw: string[] } | null {
  let url: URL;
  try {
    url = new URL(href, "https://vinext.local");
  } catch {
    return null;
  }

  stripRscCacheBustingSearchParam(url);
  const appPathname = stripBasePath(url.pathname, basePath);
  const pathname = appPathname === "" ? "/" : appPathname;
  return {
    normalized: splitPathnameForRouteMatch(pathname),
    raw: pathname.split("/").filter(Boolean),
  };
}

export function matchOptimisticRouteManifestRoute(options: {
  basePath: string;
  href: string;
  routeManifest: BrowserRouteManifest;
}): OptimisticRouteMatch | null {
  const urlParts = hrefToRouteParts(options.href, options.basePath);
  if (urlParts === null) return null;

  const match = matchOptimisticRouteTrie(getRouteTrie(options.routeManifest), urlParts.normalized);
  if (match === null) return null;

  decodeMatchedParams(match.params);
  return match;
}

/**
 * Whether a navigation's payload proves the template it predicted from wrong:
 * the server rendered another route for the URL, as when middleware rewrites
 * it. Like Next.js's dispatchRetryDueToTreeMismatch, which marks the predicted
 * pattern with hasDynamicRewrite. The payload names the route the server
 * matched (`routeGraphId`, #4734); one that doesn't says nothing.
 */
export function isOptimisticRoutePredictionMismatch(options: {
  elements: AppElements;
  predictedRouteId: string;
}): boolean {
  const renderedRouteId = AppElementsWire.readMetadata(options.elements).routeGraphId;
  return renderedRouteId !== null && renderedRouteId !== options.predictedRouteId;
}

/**
 * The segment cache's route entry for `key` predicted from a cached entry of
 * another URL the manifest matches to the same route, most recently used
 * first, with the route it predicts (design §4.4), as Next.js's `readRouteCacheEntry` falls back to
 * `matchKnownRoute`. `predictRouteEntry` refuses a source that can't stand
 * for the target; one whose payload names another route (a rewrite) is
 * refused here too.
 *
 * The same pathname with another query string is another URL too: Next.js
 * keys a route entry by its search string (vary-path.ts `getRouteVaryPath`),
 * yet `matchKnownRoute` matches the pathname alone and reifies the tree with
 * the target's search (optimistic-routes.ts:738-830, v16.4.6). Only what
 * read the search string varies on it: the segments are still looked up by
 * the target's own vary paths, so a page that renders search params misses.
 */
export function predictSegmentCacheRouteEntry(options: {
  basePath: string;
  key: RouteEntryKey;
  routeManifest: BrowserRouteManifest;
  /** A route a navigation proved rewritten (the template store's `isRetired`). */
  isRetired?: (routeId: string) => boolean;
  cache?: SegmentCache;
  now?: number;
}): { entry: RouteEntry; routeId: string } | null {
  const { basePath, key, routeManifest } = options;
  const target = matchOptimisticRouteManifestRoute({ basePath, href: key.pathname, routeManifest });
  if (target === null || options.isRetired?.(target.route.id) === true) return null;
  const now = options.now ?? Date.now();
  for (const source of (options.cache ?? getSegmentCache()).routes.valuesByRecency()) {
    if (
      source.status !== "fulfilled" ||
      source.staleAt <= now ||
      source.skeleton === null ||
      // The URL's own entry. One read under another interception context
      // (`nextUrl`) is refused by `predictRouteEntry`, its tree depending on
      // the page navigated from.
      (source.key.pathname === key.pathname &&
        source.key.search === key.search &&
        source.key.nextUrl === key.nextUrl)
    ) {
      continue;
    }
    const match = matchOptimisticRouteManifestRoute({
      basePath,
      href: source.key.pathname,
      routeManifest,
    });
    if (match?.route.id !== target.route.id) continue;
    if (
      isOptimisticRoutePredictionMismatch({
        elements: source.skeleton,
        predictedRouteId: target.route.id,
      })
    ) {
      continue;
    }
    const predicted = predictRouteEntry(source, key);
    if (predicted !== null) return { entry: predicted, routeId: target.route.id };
  }
  return null;
}
function mergeParams(
  target: Record<string, string | string[]>,
  source: Record<string, string | string[]>,
): void {
  for (const [key, value] of Object.entries(source)) {
    target[key] = value;
  }
}

// The route state key of a URL, as the server keys the route's boundaries for
// it (segmentPlan.routeResetKey): route groups left out, params canonical.
function resolveUrlRouteStateKey(
  match: OptimisticRouteMatch,
  rawUrlParts: readonly string[],
): string {
  const routeParams = extractRawRoutePatternParams(match.route.patternParts, rawUrlParts);
  canonicalizeAppPageParams(routeParams);
  return resolveAppPagePatternStateKey(match.route.patternParts, routeParams);
}

function resolveOptimisticNavigationParams(options: {
  match: OptimisticRouteMatch;
  rawUrlParts: readonly string[];
  routeManifest: BrowserRouteManifest;
  urlParts: readonly string[];
}): {
  navigationParams: Record<string, string | string[]>;
  routeParams: Record<string, string | string[]>;
  /** Whether an active slot's own pattern matches the URL (see below). */
  slotsMatch: boolean;
} {
  const routeParams = extractRawRoutePatternParams(
    options.match.route.patternParts,
    options.rawUrlParts,
  );
  canonicalizeAppPageParams(routeParams);
  const navigationParams: Record<string, string | string[]> = { ...routeParams };
  const routeParamNames = new Set(options.match.route.paramNames);
  let slotsMatch = true;

  for (const binding of options.routeManifest.segmentGraph.slotBindings.values()) {
    if (binding.routeId !== options.match.route.id || binding.state !== "active") {
      continue;
    }

    const patternParts = binding.slotPatternParts;
    if (!patternParts) {
      continue;
    }
    if (binding.slotParamNames?.every((name) => routeParamNames.has(name))) {
      continue;
    }

    const matched = matchRoutePattern(options.urlParts, patternParts);
    if (matched) {
      mergeParams(navigationParams, matched);
    } else {
      slotsMatch = false;
    }
  }

  return { navigationParams, routeParams, slotsMatch };
}

export function resolveOptimisticNavigationParamsForHref(options: {
  basePath: string;
  href: string;
  routeManifest: BrowserRouteManifest;
}): Record<string, string | string[]> | null {
  const urlParts = hrefToRouteParts(options.href, options.basePath);
  if (urlParts === null) return null;

  const match = matchOptimisticRouteManifestRoute(options);
  if (match === null) return null;

  return resolveOptimisticNavigationParams({
    match,
    rawUrlParts: urlParts.raw,
    routeManifest: options.routeManifest,
    urlParts: urlParts.normalized,
  }).navigationParams;
}

function collectRenderedBfcacheSegmentIds(
  value: unknown,
  candidates: ReadonlySet<string>,
  rendered: Set<string>,
  depth = 0,
): void {
  if (depth > 100) return;
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectRenderedBfcacheSegmentIds(entry, candidates, rendered, depth + 1);
    }
    return;
  }
  if (!isValidElement(value)) return;

  const props = Reflect.get(value, "props");
  if (!isUnknownRecord(props)) return;
  const id = Reflect.get(props, "id");
  if (typeof id === "string" && candidates.has(id)) {
    rendered.add(id);
  }
  for (const prop of Object.values(props)) {
    collectRenderedBfcacheSegmentIds(prop, candidates, rendered, depth + 1);
  }
}

function getOmittedBfcacheSegmentIds(elements: AppElements): string[] {
  const identities = AppElementsWire.readMetadata(elements).bfcacheSegmentIdentities;
  const candidates = new Set(
    Object.keys(identities).filter(
      (id) => isNestedBfcacheSlotSegmentId(id) && Object.hasOwn(elements, id),
    ),
  );
  if (candidates.size === 0) return [];

  const rendered = new Set<string>();
  for (const value of Object.values(elements)) {
    collectRenderedBfcacheSegmentIds(value, candidates, rendered);
  }
  return [...candidates].filter((id) => !rendered.has(id));
}

function resolveTargetBfcacheSegmentIdentity(options: {
  routeId: string;
  routeManifest: BrowserRouteManifest;
  segmentId: string;
  targetRouteParams: Readonly<Record<string, string | string[]>>;
  targetUrlParts: readonly string[];
}): string | undefined {
  const route = options.routeManifest.segmentGraph.routes.get(options.routeId);
  if (!route) return undefined;
  const routeParamNames = new Set(route.paramNames);

  for (const binding of options.routeManifest.segmentGraph.slotBindings.values()) {
    if (binding.routeId !== options.routeId) continue;

    const needsSlotParamOverride =
      binding.state === "active" &&
      binding.slotPatternParts !== undefined &&
      binding.slotPatternParts.length > 0 &&
      !binding.slotParamNames?.every((name) => routeParamNames.has(name));
    const segmentParams = needsSlotParamOverride
      ? (matchRoutePattern(options.targetUrlParts, binding.slotPatternParts!) ??
        options.targetRouteParams)
      : options.targetRouteParams;

    const ownerLayout = binding.ownerLayoutId
      ? options.routeManifest.segmentGraph.layouts.get(binding.ownerLayoutId)
      : undefined;
    const ownerStateKey = ownerLayout
      ? resolveAppPagePatternStateKey(ownerLayout.patternParts, options.targetRouteParams)
      : "";
    const deriveLevelIdentity = (segmentKeys: readonly string[]) => {
      const identityKey = JSON.stringify(segmentKeys);
      return deriveBfcacheSegmentIdentity({
        activeRouteGraphId: null,
        boundSegmentKey: ownerStateKey ? JSON.stringify([ownerStateKey, identityKey]) : identityKey,
        interceptionTargetRouteGraphId: null,
        kind: "slot",
        ownerLayoutGraphId: binding.ownerLayoutId,
        slotGraphId: binding.slotId,
        state: binding.state,
      });
    };
    const boundSegmentKeys: string[] = [];
    let level = 0;
    for (const segment of binding.routeSegments ?? []) {
      if (segment.startsWith("@")) continue;
      level += 1;
      boundSegmentKeys.push(
        resolveAppPageSemanticSegmentStateKey(
          { marker: null, paramSource: "slot", segment },
          segmentParams,
        ),
      );
      if (createNestedBfcacheSlotSegmentId(binding.slotId, level) !== options.segmentId) continue;

      return deriveLevelIdentity(boundSegmentKeys);
    }
    // The level below the last segment is keyed by the page or default it
    // renders, as the segment plan keys it.
    if (
      level > 0 &&
      createNestedBfcacheSlotSegmentId(binding.slotId, level + 1) === options.segmentId
    ) {
      return deriveLevelIdentity([
        ...boundSegmentKeys,
        binding.state === "default" ? APP_PAGE_DEFAULT_SEGMENT_KEY : APP_PAGE_SEGMENT_KEY,
      ]);
    }

    if (level === 0 && createNestedBfcacheSlotSegmentId(binding.slotId, 1) === options.segmentId) {
      return deriveBfcacheSegmentIdentity({
        activeRouteGraphId: null,
        boundSegmentKey: ownerStateKey ? JSON.stringify([ownerStateKey, ""]) : "",
        interceptionTargetRouteGraphId: null,
        kind: "slot",
        ownerLayoutGraphId: binding.ownerLayoutId,
        slotGraphId: binding.slotId,
        state: binding.state,
      });
    }
  }
  return undefined;
}

function elementHasSuspenseFallback(value: unknown, depth = 0): boolean {
  if (depth > 100) return false;
  if (Array.isArray(value)) {
    return value.some((entry) => elementHasSuspenseFallback(entry, depth + 1));
  }
  if (!isValidElement(value)) return false;

  const props = Reflect.get(value, "props");
  if (value.type === Suspense && isUnknownRecord(props)) {
    const fallback = Reflect.get(props, "fallback");
    if (fallback !== null && fallback !== undefined) return true;
  }

  if (!isUnknownRecord(props)) return false;
  return elementHasSuspenseFallback(Reflect.get(props, "children"), depth + 1);
}

function getPageElementIds(
  elements: AppElements,
  route: Pick<BrowserRouteManifestRoute, "pageId" | "slotIds">,
): string[] {
  const pageElementIds = new Set<string>();
  if (route.pageId && Object.hasOwn(elements, route.pageId)) {
    pageElementIds.add(route.pageId);
  }
  for (const slotId of route.slotIds) {
    const parsed = AppElementsWire.parseElementKey(slotId);
    if (parsed?.kind === "slot" && parsed.name === "children" && Object.hasOwn(elements, slotId)) {
      pageElementIds.add(slotId);
    }
  }
  for (const key of Object.keys(elements)) {
    if (AppElementsWire.parseElementKey(key)?.kind === "page") {
      pageElementIds.add(key);
    }
  }
  return Array.from(pageElementIds).sort();
}

function OptimisticRouteSegment(): null {
  throw OPTIMISTIC_ROUTE_SEGMENT_SUSPENSE_TRIGGER;
}

export function createOptimisticRouteTemplate(options: {
  allowLoadingShell?: boolean;
  basePath: string;
  elements: AppElements;
  href: string;
  interceptionContext: string | null;
  mountedSlotsHeader: string | null;
  routeManifest: BrowserRouteManifest;
}): OptimisticRouteTemplate | null {
  const match = matchOptimisticRouteManifestRoute({
    basePath: options.basePath,
    href: options.href,
    routeManifest: options.routeManifest,
  });
  if (match === null || (!options.allowLoadingShell && !match.route.isDynamic)) return null;
  if (options.interceptionContext !== null) return null;

  const metadata = AppElementsWire.readMetadata(options.elements);
  if (metadata.interception !== null || metadata.interceptionContext !== null) return null;
  // A payload rendered by another route than the one the URL matches came
  // through a rewrite (middleware, or a config rewrite), so it says nothing
  // about the URL's route. Like Next.js's discoverKnownRoutePart, learn
  // nothing from it. The rendered route is the one the server names, as its
  // match depends on the raw spelling of static segments and on recorded
  // prerenders. The URL's match here reads an encoded static segment as the
  // literal one, so a dynamic sibling's payload for another spelling of a
  // static page (`/%61dmin` beside `/admin`) is learned for neither route.
  if (metadata.routeGraphId !== match.route.id) {
    return null;
  }

  const routeElement = options.elements[metadata.routeId];
  // Full-prefetch learning is intentionally heuristic: legacy full prefetches
  // are accepted only when the serialized route subtree still contains a
  // Suspense fallback. Authoritative loading-shell prefetches use the marker
  // check below instead.
  if (!options.allowLoadingShell && !elementHasSuspenseFallback(routeElement)) return null;
  if (
    options.allowLoadingShell &&
    options.elements[APP_PREFETCH_LOADING_SHELL_MARKER_KEY] !== "LoadingBoundary"
  ) {
    return null;
  }
  // Shell prefetches must include the eagerly-rendered loading component. A
  // null route element means the server had no route loading boundary.
  if (options.allowLoadingShell && (routeElement === undefined || routeElement === null))
    return null;

  const pageElementIds = getPageElementIds(options.elements, match.route);
  if (pageElementIds.length === 0) return null;
  const urlParts = hrefToRouteParts(options.href, options.basePath);
  if (urlParts === null) return null;

  const isLoadingShell =
    options.elements[APP_PREFETCH_LOADING_SHELL_MARKER_KEY] === "LoadingBoundary";
  const loadingTreePosition = options.elements[APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY];
  const routeStateKey = options.elements[APP_PREFETCH_LOADING_SHELL_ROUTE_STATE_KEY];
  const shellSlotIds = options.elements[APP_PREFETCH_LOADING_SHELL_SLOT_IDS_KEY];
  return {
    ...(metadata.closedParamNames.length > 0
      ? { closedParamNames: metadata.closedParamNames }
      : {}),
    elements: options.elements,
    loadingTreePosition:
      isLoadingShell && typeof loadingTreePosition === "number" ? loadingTreePosition : null,
    mountedSlotsHeader: options.mountedSlotsHeader,
    omittedBfcacheSegmentIds: isLoadingShell ? getOmittedBfcacheSegmentIds(options.elements) : [],
    omittedLayoutIds: isLoadingShell
      ? metadata.layoutIds.filter((layoutId) => !Object.hasOwn(options.elements, layoutId))
      : [],
    pageElementIds,
    params: resolveOptimisticNavigationParams({
      match,
      rawUrlParts: urlParts.raw,
      routeManifest: options.routeManifest,
      urlParts: urlParts.normalized,
    }).navigationParams,
    routeId: match.route.id,
    routeStateKey: isLoadingShell && typeof routeStateKey === "string" ? routeStateKey : null,
    shellSlotIds:
      isLoadingShell && Array.isArray(shellSlotIds)
        ? shellSlotIds.filter((id): id is string => typeof id === "string")
        : [],
    urlRouteStateKey: resolveUrlRouteStateKey(match, urlParts.raw),
  };
}

const PENDING_LAZY: unique symbol = Symbol("vinext.pendingLazy");
const ignoreSettled = (): void => {};
const MAX_SHELL_READ_DEPTH = 100;

// Flight decodes a deferred row as a lazy element, and a client component's
// type as a lazy until its module loads. A row can resolve to another lazy:
// Flight wraps an element whose props still wait on another row in one. Once
// resolved, each lazy reads synchronously; otherwise its initializer throws
// and this returns PENDING_LAZY.
function readLazy(value: unknown, onPending?: (thrown: unknown) => void): unknown {
  let current = value;
  for (let depth = 0; depth <= MAX_SHELL_READ_DEPTH; depth++) {
    if (!isUnknownRecord(current) || Reflect.get(current, "$$typeof") !== REACT_LAZY_TYPE) {
      return current;
    }
    const init = Reflect.get(current, "_init");
    if (typeof init !== "function") return current;
    try {
      current = init(Reflect.get(current, "_payload"));
    } catch (thrown) {
      onPending?.(thrown);
      return PENDING_LAZY;
    }
  }
  onPending?.(undefined);
  return PENDING_LAZY;
}

// How much of a row the commit renders above the shell's mirrored boundary:
// the route's whole chain, else the app's output outside its own Suspense
// boundaries, which show their fallback instead.
type ShellRowRead = "chain" | "output";

// Reads what a commit renders above the shell's mirrored boundary, and the
// fallback of any Suspense boundary read, which the commit shows. Calls
// `onPending` with what each unread lazy throws, or undefined past the depth
// limit or for an iterator, which reading would consume.
function visitUnreadLazies(
  value: unknown,
  read: ShellRowRead,
  onPending: (thrown: unknown) => void,
  depth = 0,
  seen = new Set<object>(),
): void {
  if (depth > MAX_SHELL_READ_DEPTH) {
    onPending(undefined);
    return;
  }
  const resolved = readLazy(value, onPending);
  if (typeof resolved !== "object" || resolved === null || seen.has(resolved)) return;
  seen.add(resolved);
  const visit = (entry: unknown, entryRead: ShellRowRead) =>
    visitUnreadLazies(entry, entryRead, onPending, depth + 1, seen);
  if (Array.isArray(resolved)) {
    for (const entry of resolved) visit(entry, read);
    return;
  }
  if (!isValidElement(resolved)) {
    if (typeof Reflect.get(resolved, "then") === "function") {
      // React renders a promise's value once it has fulfilled. Flight decodes
      // one with its status, and parses its row when it is first awaited, as
      // React awaits it. Any other promise is tracked as React tracks it.
      const thenable = resolved as PromiseLike<unknown>;
      if (typeof Reflect.get(thenable, "status") !== "string") {
        Reflect.set(thenable, "status", "pending");
        thenable.then(
          (fulfilled) => {
            if (Reflect.get(thenable, "status") !== "pending") return;
            Reflect.set(thenable, "status", "fulfilled");
            Reflect.set(thenable, "value", fulfilled);
          },
          (reason: unknown) => {
            if (Reflect.get(thenable, "status") !== "pending") return;
            Reflect.set(thenable, "status", "rejected");
            Reflect.set(thenable, "reason", reason);
          },
        );
      } else if (Reflect.get(thenable, "status") !== "fulfilled") {
        thenable.then(ignoreSettled, ignoreSettled);
      }
      const status = Reflect.get(thenable, "status");
      if (status === "fulfilled") visit(Reflect.get(thenable, "value"), read);
      else onPending(status === "rejected" ? Reflect.get(thenable, "reason") : thenable);
      return;
    }
    // A client component renders the elements nested in a prop's plain
    // objects too. Flight's own objects, a promise's chunk say, aren't plain.
    const prototype = Object.getPrototypeOf(resolved);
    if (prototype === Object.prototype || prototype === null) {
      if (read === "output") for (const entry of Object.values(resolved)) visit(entry, read);
    } else if (resolved instanceof Set || resolved instanceof Map) {
      // Flight keeps both, and React renders their entries as children.
      for (const entry of resolved) visit(entry, read);
    } else if (Symbol.iterator in resolved && !ArrayBuffer.isView(resolved)) {
      onPending(undefined);
    }
    return;
  }
  const type = readLazy(resolved.type, onPending);
  const props = Reflect.get(resolved, "props");
  if (!isUnknownRecord(props)) return;
  // A client loading.tsx is a lazy type until its module loads. A fallback is
  // the app's output, in the route's chain too.
  if (type === Suspense) {
    visit(Reflect.get(props, "fallback"), "output");
    if (read === "output") return;
  }
  if (read === "chain") {
    visit(Reflect.get(props, "children"), read);
  } else {
    // A client component renders the elements it is passed in any prop.
    for (const entry of Object.values(props)) visit(entry, read);
  }
}

// The rows a commit renders: the route entry's chain, and the layout,
// template, page and slot entries, each the app's output inside a boundary at
// most. The page is left out of a mirroring shell, so its entry is the
// boundary alone.
function forEachShellRow(
  elements: Readonly<Record<string, unknown>>,
  visit: (value: unknown, read: ShellRowRead) => void,
): void {
  for (const id of Object.keys(elements)) {
    const kind = AppElementsWire.parseElementKey(id)?.kind;
    if (kind === "route") visit(elements[id], "chain");
    else if (kind === "layout" || kind === "template" || kind === "page" || kind === "slot") {
      visit(elements[id], "output");
    }
  }
}

/**
 * Flight parses a row the first time it is read, and a row that renders a
 * client component then waits for its module. Reads the entries a mirroring
 * loading shell commits and rebinds, awaiting each row and module they wait
 * on, so they read synchronously when it is committed.
 *
 * The navigation's request waits for this. It stops when `superseded`
 * settles, the navigation's own response: from then on the response, not the
 * shell, is what the navigation commits, so a module still loading gives up
 * the shell, left pending, rather than holding the navigation. Next.js spawns
 * that request beside its optimistic tree (`spawnDynamicRequests`,
 * client/components/render-tree.ts in v16.4.6).
 *
 * Reading a lazy calls its `_init` with its `_payload`, as React's
 * reconciler resolves one (`resolveLazy`), and a promise's `status`/`value`
 * follow React's thenable convention, which Next.js sets on its own
 * (client/components/render-tree.ts, `createDeferredRsc`).
 */
export async function settleOptimisticRouteRows(
  elements: AppElements,
  superseded: PromiseLike<unknown>,
): Promise<void> {
  if (elements[APP_PREFETCH_LOADING_SHELL_MARKER_KEY] !== "LoadingBoundary") return;
  const stop = Promise.resolve(superseded).then(
    () => "superseded" as const,
    () => "superseded" as const,
  );
  // Each pass reads a level deeper.
  for (let pass = 0; pass <= MAX_SHELL_READ_DEPTH; pass++) {
    const pending: PromiseLike<unknown>[] = [];
    forEachShellRow(elements, (value, read) =>
      visitUnreadLazies(value, read, (thrown) => {
        // A pending lazy throws its thenable; a failed one throws its error.
        if (isUnknownRecord(thrown) && typeof Reflect.get(thrown, "then") === "function") {
          pending.push(thrown as unknown as PromiseLike<unknown>);
        }
      }),
    );
    if (pending.length === 0) return;
    if ((await Promise.race([Promise.allSettled(pending), stop])) === "superseded") return;
  }
}

// Replaces the children of the first Suspense boundary along an entry's
// children chain with the optimistic suspender, keeping every element above
// it. Flight decodes an entry behind a dependency barrier, a keyless server
// component, as a one-element array. Returns PENDING_LAZY when part of the
// chain is unread, and null when the entry has no boundary.
function suspendInsideFirstBoundary(value: unknown, depth = 0): unknown {
  if (depth > MAX_SHELL_READ_DEPTH) return PENDING_LAZY;
  const resolved = readLazy(value);
  if (resolved === PENDING_LAZY) return PENDING_LAZY;
  if (Array.isArray(resolved)) {
    if (resolved.length !== 1) return null;
    const inner = suspendInsideFirstBoundary(resolved[0], depth + 1);
    return inner === null || inner === PENDING_LAZY ? inner : [inner];
  }
  if (!isValidElement(resolved)) return null;
  const type = readLazy(resolved.type);
  if (type === PENDING_LAZY) return PENDING_LAZY;
  if (type === Suspense) {
    return cloneElement(resolved, undefined, createElement(OptimisticRouteSegment));
  }
  // The owner's error boundary wraps a slot's loading boundary, and a
  // SegmentKeyBoundary carries a loading boundary's key.
  if (type !== ErrorBoundary && type !== SegmentKeyBoundary) return null;
  const props = Reflect.get(resolved, "props");
  if (!isUnknownRecord(props)) return null;
  const inner = suspendInsideFirstBoundary(Reflect.get(props, "children"), depth + 1);
  return inner === null || inner === PENDING_LAZY
    ? inner
    : cloneElement(resolved, undefined, inner as ReactNode);
}

// What a segment's key gives `useSelectedLayoutSegment()`, as the server
// resolves a LayoutSegmentProvider's segments: a param's value (a dynamic
// segment's key is `name|value|type`), or null for an empty optional
// catch-all, which is left out. A param's name may contain `|`, but its value
// is URL-encoded, so the key is read from its end.
function readSegmentValue(segmentKey: string): string | null {
  const param = /^.+\|([^|]*)\|(d|c|oc)$/s.exec(segmentKey);
  if (param === null) return segmentKey;
  return param[2] === "oc" && param[1] === "" ? null : param[1];
}

// Pairs each changed segment value of one route state key with the other's,
// for the segment maps of layout segment providers, which list the values
// below their layout, route groups included. Returns null when a changed value
// can't be told apart from another segment's, or an optional catch-all gains
// or loses its segments, which shifts a map's positions.
function createSegmentValueMap(fromKey: string, toKey: string): Map<string, string> | null {
  let from: unknown;
  let to: unknown;
  try {
    from = JSON.parse(fromKey);
    to = JSON.parse(toKey);
  } catch {
    return null;
  }
  if (!Array.isArray(from) || !Array.isArray(to) || from.length !== to.length) return null;
  const segmentValues = new Map<string, string>();
  // Providers also list the page's own segment, a default's, and a slot's
  // virtual segment, which a param can be spelled like.
  const unchanged = new Set<string>([
    APP_PAGE_SEGMENT_KEY,
    APP_PAGE_DEFAULT_SEGMENT_KEY,
    "(__SLOT__)",
  ]);
  for (let index = 0; index < from.length; index++) {
    const segmentKey: unknown = from[index];
    const targetSegmentKey: unknown = to[index];
    if (typeof segmentKey !== "string" || typeof targetSegmentKey !== "string") return null;
    const value = readSegmentValue(segmentKey);
    const targetValue = readSegmentValue(targetSegmentKey);
    if (value === targetValue) {
      if (value !== null) unchanged.add(value);
      continue;
    }
    // A route group is spelled like this, and route state keys leave groups out.
    if (value === null || targetValue === null || /^\(.*\)$/s.test(value)) return null;
    const paired = segmentValues.get(value);
    if (paired !== undefined && paired !== targetValue) return null;
    segmentValues.set(value, targetValue);
  }
  for (const value of unchanged) {
    if (segmentValues.has(value)) return null;
  }
  return segmentValues;
}

// The `children` segments of a layout segment provider's map, for the target.
// Named slots' segments are bound to params of their own.
function rebindSegmentMap(
  segmentMap: unknown,
  segmentValues: ReadonlyMap<string, string>,
): unknown {
  if (!isUnknownRecord(segmentMap)) return segmentMap;
  const children = Reflect.get(segmentMap, "children");
  if (!Array.isArray(children)) return segmentMap;
  let changed = false;
  const reboundChildren = children.map((segment: unknown) => {
    const rebound = typeof segment === "string" ? segmentValues.get(segment) : undefined;
    if (rebound === undefined) return segment;
    changed = true;
    return rebound;
  });
  return changed ? { ...segmentMap, children: reboundChildren } : segmentMap;
}

const RESET_KEY_BOUNDARY_TYPES: ReadonlySet<unknown> = new Set([
  ErrorBoundary,
  ForbiddenBoundary,
  NotFoundBoundary,
  RedirectBoundary,
  UnauthorizedBoundary,
]);

type ShellRebinding = {
  /** Rebinds segment state keys, bare or nested in JSON arrays. */
  keys: (stateKey: string) => string;
  values: ReadonlyMap<string, string>;
};

// Rebinds the keys of vinext's boundaries along the children chain: the
// segment keys SegmentKeyBoundary gives loading boundaries and template slots
// (the server sets no React keys of its own on them, see
// shims/internal/segment-react-key.ts), and the reset keys of error,
// access-fallback and redirect boundaries, which keep a caught fallback until
// their reset key changes. Layout segment providers get the target's segments.
// With `descend` false, only the top element is rebound, so the app's output
// below it keeps its keys and props. Flags `incomplete` when part of the chain
// can't be read.
function rebindElementKeys(
  value: unknown,
  rebinding: ShellRebinding,
  descend: boolean,
  incomplete: { found: boolean },
  depth = 0,
): unknown {
  // Past the depth limit, boundaries keyed for the learned URL could remain.
  if (depth > MAX_SHELL_READ_DEPTH) {
    incomplete.found = true;
    return value;
  }
  const resolved = readLazy(value);
  if (resolved === PENDING_LAZY) {
    incomplete.found = true;
    return value;
  }
  if (Array.isArray(resolved)) {
    let changed = false;
    const entries = resolved.map((entry) => {
      const rebound = rebindElementKeys(entry, rebinding, descend, incomplete, depth + 1);
      if (rebound !== entry) changed = true;
      return rebound;
    });
    return changed ? entries : value;
  }
  const element = resolved;
  if (!isValidElement(element)) return value;

  const elementProps = Reflect.get(element, "props");
  if (!isUnknownRecord(elementProps)) return value;
  const children = Reflect.get(elementProps, "children");
  const reboundChildren = descend
    ? rebindElementKeys(children, rebinding, descend, incomplete, depth + 1)
    : children;
  const resetKey = Reflect.get(elementProps, "resetKey");
  const segmentMap = Reflect.get(elementProps, "segmentMap");
  // The server keys segment boundaries through SegmentKeyBoundary's prop, so
  // SSR and resume can key them structurally (#3341); the browser keys by it.
  const segmentKey = Reflect.get(elementProps, "segmentKey");
  const type = readLazy(element.type);
  if (type === PENDING_LAZY) {
    // A segment key, reset key or segment map that names a changed segment may
    // belong to one of vinext's boundaries, which can't be told until its
    // module loads.
    if (
      (typeof resetKey === "string" && rebinding.keys(resetKey) !== resetKey) ||
      (typeof segmentKey === "string" && rebinding.keys(segmentKey) !== segmentKey) ||
      rebindSegmentMap(segmentMap, rebinding.values) !== segmentMap
    ) {
      incomplete.found = true;
    }
  }
  const reboundResetKey =
    typeof resetKey === "string" && RESET_KEY_BOUNDARY_TYPES.has(type)
      ? rebinding.keys(resetKey)
      : resetKey;
  const reboundSegmentMap =
    type === LayoutSegmentProvider ? rebindSegmentMap(segmentMap, rebinding.values) : segmentMap;
  const reboundSegmentKey =
    typeof segmentKey === "string" && type === SegmentKeyBoundary
      ? rebinding.keys(segmentKey)
      : segmentKey;
  if (
    reboundChildren === children &&
    reboundResetKey === resetKey &&
    reboundSegmentMap === segmentMap &&
    reboundSegmentKey === segmentKey
  ) {
    return value;
  }
  const props: Record<string, unknown> = {};
  if (reboundResetKey !== resetKey) props.resetKey = reboundResetKey;
  if (reboundSegmentMap !== segmentMap) props.segmentMap = reboundSegmentMap;
  if (reboundSegmentKey !== segmentKey) props.segmentKey = reboundSegmentKey;
  return reboundChildren === children
    ? cloneElement(element, props)
    : cloneElement(element, props, reboundChildren as ReactNode);
}

/**
 * The elements an optimistic navigation commits for `params`, or null when a
 * loading shell can't be committed for that target.
 *
 * A loading shell that mirrors the route's own boundaries (the server names
 * its route state key) commits by suspending inside the page entry's and the
 * mirrored slots' boundaries, so the real payload, which renders the same
 * keyed boundaries, keeps the fallback the commit mounted instead of mounting
 * a second one (Next.js renders one LoadingBoundary for both). Committed for
 * another URL of the route, those boundaries are keyed for the target, as its
 * real payload keys them.
 */
export function createOptimisticRouteElements(
  template: OptimisticRouteTemplate,
  params: Readonly<Record<string, string | string[]>> = template.params,
  targetRouteStateKey: string = template.urlRouteStateKey,
): AppElements | null {
  const elements: Record<string, AppElementValue> = { ...template.elements };
  const isLoadingShell =
    template.elements[APP_PREFETCH_LOADING_SHELL_MARKER_KEY] === "LoadingBoundary";
  const mirrorsRouteBoundaries = isLoadingShell && template.routeStateKey !== null;
  for (const pageElementId of template.pageElementIds) {
    if (!mirrorsRouteBoundaries) {
      elements[pageElementId] = createElement(OptimisticRouteSegment);
      continue;
    }
    // The page entry of a page with a render dependency carries the route's
    // loading boundary without the page; the others are empty, and the route
    // entry's boundary catches the suspender.
    const suspended = suspendInsideFirstBoundary(template.elements[pageElementId]);
    // Its boundary can't be mirrored, and a bare suspender in its place would
    // be replaced by the real payload's boundary, remounting the fallback.
    if (suspended === PENDING_LAZY) return null;
    elements[pageElementId] = (suspended ??
      createElement(OptimisticRouteSegment)) as AppElementValue;
  }
  if (mirrorsRouteBoundaries) {
    for (const slotId of template.shellSlotIds) {
      const suspended = suspendInsideFirstBoundary(template.elements[slotId]);
      if (suspended === PENDING_LAZY) return null;
      if (suspended !== null) elements[slotId] = suspended as AppElementValue;
    }
    // A row left unread when settling gave up would suspend, or throw, above
    // the boundary the shell mirrors, without its fallback, and so would an
    // unread fallback.
    let unread = false;
    forEachShellRow(elements, (value, read) =>
      visitUnreadLazies(value, read, () => {
        unread = true;
      }),
    );
    if (unread) return null;
  }

  // Like Next.js's reifyRouteTree for the route tree it learned: segments keyed
  // by a param the two URLs bind differently key by the target's value, so the
  // optimistic segments don't replace the learned URL's retained entry. A
  // level without a layout keeps its key on a retention boundary inside the
  // learned tree, which rebinds it with the same function.
  const reify = createAppPageSegmentStateKeyRebinder(template.params, params);
  if (reify === null) return elements;

  const metadata = AppElementsWire.readMetadata(template.elements);
  const identities = metadata.bfcacheSegmentIdentities;
  const routeStateKey = template.routeStateKey;
  if (mirrorsRouteBoundaries && routeStateKey !== null) {
    // The target is the URL the shell was rendered for, so its real payload
    // renders the same keys, rewritten or not.
    if (targetRouteStateKey !== template.urlRouteStateKey) {
      // A shell learned through a rewrite renders a route state its URL
      // doesn't name. Another target's real payload may be rewritten to that
      // state too, or elsewhere, so which state to key the shell for can't be
      // told from the target's URL.
      if (routeStateKey !== template.urlRouteStateKey) return null;
      // A layout bound to a changed segment was rendered with the learned
      // URL's params. Keyed for the target it would show them; keyed for the
      // learned URL it would sit under boundaries keyed for the target. As
      // Next.js keys a layout's segment data by its params (vary path), the
      // navigation waits for the real payload instead, unless the target's
      // own shell was prefetched.
      for (const [id, identity] of Object.entries(identities)) {
        if (
          AppElementsWire.parseElementKey(id)?.kind === "layout" &&
          reify(identity) !== identity
        ) {
          return null;
        }
      }
      const segmentValues = createSegmentValueMap(routeStateKey, targetRouteStateKey);
      if (segmentValues === null) return null;
      // The shell's boundaries are keyed for the URL it was learned from, which
      // may be the mounted page: suspending inside a boundary that already shows
      // its content would hold that page instead of the fallback. Key them for
      // the target, as its real payload does. Route entries hold vinext's
      // boundary chain, so all of it is rebound; page, layout, template and
      // mirrored slot entries are the app's output inside a boundary at most,
      // so only that boundary is.
      const shellSlotIds = new Set(template.shellSlotIds);
      const pageElementIds = new Set(template.pageElementIds);
      const incomplete = { found: false };
      for (const id of Object.keys(elements)) {
        const kind = AppElementsWire.parseElementKey(id)?.kind;
        if (
          kind === "route" ||
          kind === "layout" ||
          kind === "template" ||
          pageElementIds.has(id) ||
          shellSlotIds.has(id)
        ) {
          elements[id] = rebindElementKeys(
            elements[id],
            { keys: reify, values: segmentValues },
            kind === "route",
            incomplete,
          ) as AppElementValue;
        }
      }
      if (incomplete.found) return null;
    }
  }
  setOptimisticStateKeyRebinder(elements, reify);
  if (Object.keys(identities).length > 0) {
    elements[APP_BFCACHE_SEGMENT_IDENTITIES_KEY] = Object.fromEntries(
      Object.entries(identities).map(([id, identity]) => [id, reify(identity)]),
    );
  }
  return elements;
}

function findStreamingMetadataBody(elements: AppElements): string | null {
  for (const id of Object.keys(elements)) {
    if (id.startsWith(APP_STREAMING_METADATA_BODY_ID_PREFIX)) return id;
  }
  return null;
}

/**
 * The optimistic shell reveals the prefetch's streamed metadata, such as its
 * title. React won't hide revealed content again in a transition, so while the
 * authoritative payload's own metadata streams, its whole commit, page
 * included, would wait for it. Render that metadata in a new boundary whose
 * fallback is the shell's instead, so the page commits as it streams and the
 * prefetched title stays until the payload's arrives. Next.js likewise renders
 * the prefetched head until the dynamic one resolves (`Head` in app-router.tsx).
 *
 * A payload streams at most one route's metadata. The shell's may carry
 * another concrete route id, since a template learned for one set of params
 * is reused for others. `navigationKey` remounts the boundary on every
 * navigation, so one that already revealed an earlier navigation's metadata
 * can't hold back the next, as Next.js keys `Head` by its vary path.
 */
export function keepOptimisticStreamingMetadata(
  elements: AppElements,
  optimisticElements: AppElements,
  navigationKey: string,
): AppElements {
  const id = findStreamingMetadataBody(elements);
  const optimisticId = findStreamingMetadataBody(optimisticElements);
  if (id === null || optimisticId === null) return elements;
  const optimisticMetadata = optimisticElements[optimisticId];
  if (optimisticMetadata == null) return elements;
  // A static shell's metadata may itself still be streaming. It then shows
  // nothing rather than suspend this fallback and hold the commit after all.
  const fallback = createElement(Suspense, { fallback: null }, optimisticMetadata as ReactNode);
  return {
    ...elements,
    [id]: createElement(Suspense, { fallback, key: navigationKey }, elements[id] as ReactNode),
  };
}

/**
 * Keeps the shell a navigation committed, optimistic or static, so its streamed
 * metadata stays up while the page's own streams. A static shell decodes on its
 * own: it's read once the page's payload decodes, and never awaited.
 */
export function createShellMetadataKeeper(navigationKey: string): {
  keep(payload: Promise<AppElements> | AppElements): Promise<AppElements> | AppElements;
  setShell(elements: AppElements): void;
  trackShell(payload: Promise<AppElements>): void;
} {
  let shellElements: AppElements | null = null;
  let isShellDecoding = false;
  const keepShellMetadata = (elements: AppElements): AppElements =>
    shellElements === null
      ? elements
      : keepOptimisticStreamingMetadata(elements, shellElements, navigationKey);
  return {
    keep(payload) {
      if (shellElements === null && !isShellDecoding) return payload;
      return payload instanceof Promise
        ? payload.then(keepShellMetadata)
        : keepShellMetadata(payload);
    },
    setShell(elements) {
      shellElements = elements;
    },
    trackShell(payload) {
      isShellDecoding = true;
      void payload.then(
        (elements) => {
          shellElements = elements;
        },
        () => {},
      );
    },
  };
}

/**
 * Payload route ids carry the concrete matched pathname, so a dynamic route is
 * found by the source page the payload names, which is built from the route's
 * tree segments. Matching the pathname instead would miss a dynamic route that
 * shares a prefix with a static one, since the optimistic matcher does not
 * backtrack.
 */
function resolveCurrentRoute(
  metadata: { routeId: string; sourcePage: string | null },
  routes: ReadonlyMap<string, BrowserRouteManifestRoute>,
): BrowserRouteManifestRoute | undefined {
  const route = routes.get(metadata.routeId);
  if (route !== undefined || metadata.sourcePage === null) return route;
  for (const candidate of routes.values()) {
    if (createAppPageSourcePage(candidate.treeSegments) === metadata.sourcePage) {
      return candidate;
    }
  }
  return undefined;
}

function isChildrenSlotId(slotId: string): boolean {
  const parsed = AppElementsWire.parseElementKey(slotId);
  return parsed?.kind === "slot" && parsed.name === "children";
}

function readChildrenSlotState(
  route: BrowserRouteManifestRoute,
  slotId: string,
  routeManifest: BrowserRouteManifest,
): RouteManifestSlotBinding["state"] | undefined {
  return routeManifest.segmentGraph.slotBindings.get(`${route.id}::${slotId}`)?.state;
}

/**
 * A not-found or error boundary payload renders its fallback in place of the
 * route's tree, so none of the route's loading boundaries is mounted. A page
 * rendered through an active implicit children slot is a page tree too, while
 * a synthetic route's default or unmatched children slot is not, for the same
 * reason as {@link hasInactiveChildrenSlot}.
 */
function hasCurrentPageTree(
  elements: AppElements,
  route: BrowserRouteManifestRoute,
  routeManifest: BrowserRouteManifest,
): boolean {
  if (Object.keys(elements).some((key) => AppElementsWire.parseElementKey(key)?.kind === "page")) {
    return true;
  }
  return route.slotIds.some(
    (slotId) =>
      isChildrenSlotId(slotId) &&
      Object.hasOwn(elements, slotId) &&
      readChildrenSlotState(route, slotId, routeManifest) === "active",
  );
}

/**
 * A synthetic route's default or unmatched children slot takes the place of the
 * children segment Next.js keys the boundary by, while the route's tree
 * segments name the slot's sub-path. So a target with one keeps the shell, even
 * where Next.js would keep a loading above the slot's owner mounted.
 */
function hasInactiveChildrenSlot(
  route: BrowserRouteManifestRoute,
  routeManifest: BrowserRouteManifest,
): boolean {
  return route.slotIds.some((slotId) => {
    if (!isChildrenSlotId(slotId)) return false;
    const state = readChildrenSlotState(route, slotId, routeManifest);
    return state === "default" || state === "unmatched";
  });
}

/**
 * Next.js keys a segment's loading boundary by its immediate child segment
 * (the TemplateContext.Provider key in
 * packages/next/src/client/components/layout-router.tsx), so the boundary stays
 * mounted, and its fallback stays hidden, while the current and target routes
 * share the path through that child, route groups and params included. The
 * shell would commit the fallback instead. A leaf loading is keyed by the page
 * segment without search params, so a search-only navigation keeps it mounted
 * too.
 *
 * Known limitation: the shell always stops at the shallowest nested loading.
 * When that boundary is mounted, a deeper loading the navigation newly mounts
 * waits for the real response, while Next.js prefetches from where the trees
 * diverge and shows it at once.
 */
function isShellLoadingBoundaryMounted(options: {
  currentElements: AppElements;
  currentParams: Readonly<Record<string, string | string[]>>;
  routeManifest: BrowserRouteManifest;
  segmentFallbackShown: boolean;
  targetRouteParams: Readonly<Record<string, string | string[]>>;
  template: OptimisticRouteTemplate;
}): boolean {
  const loadingTreePosition = options.template.loadingTreePosition;
  if (loadingTreePosition === null) return false;
  // vinext renders a page's not-found, forbidden, unauthorized or error fallback
  // inside the ancestor loading boundaries, while Next.js renders it from the
  // segment that owns the fallback file: an error.tsx outside that segment's
  // loading, an HTTP access fallback inside it. When the fallback sits outside
  // the loading, Next.js has unmounted the loading boundary, and it mounts fresh
  // on navigation. A catchError boundary wrapping the loading does the same.
  // The fallback's placement is not tracked, so any fallback on screen, a
  // parallel slot's or any catchError boundary's included, keeps the shell.
  // Known limitation: when the fallback sits inside the loading, or elsewhere
  // in the tree, the loading shows where Next.js would keep the current page.
  if (options.segmentFallbackShown) return false;
  const routes = options.routeManifest.segmentGraph.routes;
  const targetRoute = routes.get(options.template.routeId);
  if (
    targetRoute === undefined ||
    loadingTreePosition > targetRoute.treeSegments.length ||
    hasInactiveChildrenSlot(targetRoute, options.routeManifest)
  ) {
    return false;
  }
  const currentMetadata = AppElementsWire.readMetadata(options.currentElements);
  // An intercepted tree's params may belong to the intercepted route rather
  // than the one its route id names, so it keeps the shell.
  if (currentMetadata.interception !== null || currentMetadata.interceptionContext !== null) {
    return false;
  }
  const currentRoute = resolveCurrentRoute(currentMetadata, routes);
  if (currentRoute === undefined || loadingTreePosition > currentRoute.treeSegments.length) {
    return false;
  }
  if (!hasCurrentPageTree(options.currentElements, currentRoute, options.routeManifest)) {
    return false;
  }
  return (
    resolveAppPageTemplateStateKey(
      currentRoute.treeSegments,
      loadingTreePosition,
      options.currentParams,
    ) ===
    resolveAppPageTemplateStateKey(
      targetRoute.treeSegments,
      loadingTreePosition,
      options.targetRouteParams,
    )
  );
}

/**
 * A loading-shell prefetch stops at the first loading boundary, so layouts
 * below that boundary are present in the route metadata but absent from the
 * rendered shell. Do not commit that ancestor fallback when one of those
 * omitted layouts is already mounted with the same semantic identity. Next.js
 * keeps the shared segment active in this case, which also means the ancestor
 * loading boundary does not re-trigger. The shell is also refused when the
 * boundary it stops at is itself already mounted under the same key.
 */
export function canCommitOptimisticRouteTemplate(options: {
  currentElements: AppElements;
  currentLayoutIds: readonly string[];
  currentParams: Readonly<Record<string, string | string[]>>;
  /** Whether a hidden BFCache entry retains a segment identity. */
  isBfcacheIdentityRetained?: (identity: string) => boolean;
  routeManifest: BrowserRouteManifest;
  /** Whether an error, catchError or HTTP access fallback is on screen. */
  segmentFallbackShown: boolean;
  /**
   * The elements on screen, when a shell earlier in this navigation replaced
   * the current ones. Defaults to `currentElements`.
   */
  shownElements?: AppElements;
  /** The shell's elements for the target. */
  targetElements?: AppElements;
  targetRouteParams: Readonly<Record<string, string | string[]>>;
  targetUrlParts: readonly string[];
  template: OptimisticRouteTemplate;
}): boolean {
  if (isShellLoadingBoundaryMounted(options)) return false;

  const currentIdentities = AppElementsWire.readMetadata(
    options.currentElements,
  ).bfcacheSegmentIdentities;

  // A target segment retained in a hidden BFCache entry is shown again with
  // its state. The shell replaces its page with a placeholder, under
  // boundaries keyed for the URL it was learned from, so committing it would
  // remount the entry. Next.js shows the entry's loading state while keeping
  // it mounted; without the shell, the current page stays until the payload
  // reveals the entry.
  const { isBfcacheIdentityRetained, targetElements } = options;
  if (isBfcacheIdentityRetained && targetElements) {
    const shownIdentities = new Set(
      Object.values(
        options.shownElements
          ? AppElementsWire.readMetadata(options.shownElements).bfcacheSegmentIdentities
          : currentIdentities,
      ),
    );
    for (const identity of Object.values(
      AppElementsWire.readMetadata(targetElements).bfcacheSegmentIdentities,
    )) {
      if (!shownIdentities.has(identity) && isBfcacheIdentityRetained(identity)) return false;
    }
  }

  if (
    options.template.omittedLayoutIds.length === 0 &&
    options.template.omittedBfcacheSegmentIds.length === 0
  ) {
    return true;
  }

  const currentLayoutIds = new Set(options.currentLayoutIds);

  for (const layoutId of options.template.omittedLayoutIds) {
    if (!currentLayoutIds.has(layoutId)) continue;
    if (!Object.hasOwn(options.currentElements, layoutId)) continue;

    const layout = options.routeManifest.segmentGraph.layouts.get(layoutId);
    if (layout === undefined) continue;
    const currentIdentity = currentIdentities[layoutId];
    if (currentIdentity !== undefined) {
      const targetIdentity = deriveBfcacheSegmentIdentity({
        boundSegmentKey: resolveAppPagePatternStateKey(
          layout.patternParts,
          options.targetRouteParams,
        ),
        graphId: layout.id,
        kind: "layout",
        rootBoundaryId: layout.rootBoundaryId,
      });
      if (currentIdentity === targetIdentity) return false;
      continue;
    }
    if (
      resolveAppPagePatternStateKey(layout.patternParts, options.currentParams) ===
      resolveAppPagePatternStateKey(layout.patternParts, options.targetRouteParams)
    ) {
      return false;
    }
  }

  for (const segmentId of options.template.omittedBfcacheSegmentIds) {
    if (!Object.hasOwn(options.currentElements, segmentId)) continue;
    const currentIdentity = currentIdentities[segmentId];
    const targetIdentity = resolveTargetBfcacheSegmentIdentity({
      routeId: options.template.routeId,
      routeManifest: options.routeManifest,
      segmentId,
      targetRouteParams: options.targetRouteParams,
      targetUrlParts: options.targetUrlParts,
    });
    if (
      currentIdentity !== undefined &&
      targetIdentity !== undefined &&
      currentIdentity === targetIdentity
    ) {
      return false;
    }
  }

  return true;
}

export function resolveOptimisticNavigationPayload(options: {
  basePath: string;
  href: string;
  interceptionContext: string | null;
  mountedSlotsHeader: string | null;
  routeManifest: BrowserRouteManifest;
  templates: Pick<ReadonlyMap<string, OptimisticRouteTemplate>, "get">;
}): OptimisticNavigationPayload | null {
  if (options.interceptionContext !== null) return null;

  const urlParts = hrefToRouteParts(options.href, options.basePath);
  if (urlParts === null) return null;

  const match = matchOptimisticRouteManifestRoute({
    basePath: options.basePath,
    href: options.href,
    routeManifest: options.routeManifest,
  });
  if (match === null) return null;

  const targetRouteStateKey = resolveUrlRouteStateKey(match, urlParts.raw);
  const templateKey = {
    interceptionContext: options.interceptionContext,
    mountedSlotsHeader: options.mountedSlotsHeader,
    routeId: match.route.id,
  };
  // A shell learned from the target itself was rendered for its params, as
  // Next.js commits a URL's own prefetched shell. Other URLs of the route
  // reuse its latest one, keyed for them.
  const template =
    options.templates.get(
      getOptimisticRouteTemplateKey({ ...templateKey, urlRouteStateKey: targetRouteStateKey }),
    ) ?? options.templates.get(getOptimisticRouteTemplateKey(templateKey));
  if (template === undefined) return null;
  if (template.mountedSlotsHeader !== options.mountedSlotsHeader) return null;

  const { navigationParams, routeParams, slotsMatch } = resolveOptimisticNavigationParams({
    match,
    rawUrlParts: urlParts.raw,
    routeManifest: options.routeManifest,
    urlParts: urlParts.normalized,
  });
  // Each active slot's params come from the target URL, never from the URL
  // the template was learned from. An active slot whose own pattern can't
  // match the target has no params to render with, so the navigation asks
  // the server, as Next.js does when it can't reify a parallel branch from
  // the URL (vercel/next.js#101477, cloudflare/vinext#4656).
  if (!slotsMatch) return null;
  // Learning a route from one value of a closed param says nothing about
  // another value: the server may reject it with the route-level 404 even
  // though no segment reads the param. Like Next.js, which bails out of route
  // prediction for a tree with PrefetchHint.IsClosedParam, the navigation
  // asks the server instead (vercel/next.js#98889).
  if (!sharesClosedParamValues(template, navigationParams)) return null;
  const elements = createOptimisticRouteElements(template, navigationParams, targetRouteStateKey);
  if (elements === null) return null;
  return {
    elements,
    params: navigationParams,
    routeParams,
    template,
    urlParts: urlParts.normalized,
  };
}

function sharesClosedParamValues(
  template: OptimisticRouteTemplate,
  params: Readonly<Record<string, string | string[]>>,
): boolean {
  for (const name of template.closedParamNames ?? []) {
    const learned = template.params[name];
    const target = params[name];
    if (Array.isArray(learned) && Array.isArray(target)) {
      if (learned.length !== target.length || learned.some((part, i) => part !== target[i])) {
        return false;
      }
    } else if (learned !== target) {
      return false;
    }
  }
  return true;
}

export type LearnedOptimisticRouteTemplate = {
  key: string;
  template: OptimisticRouteTemplate;
  /** The key of the URL's own template (`getOptimisticRouteTemplateKey` with its route state key). */
  urlKey?: string;
};

/** The prefetch cache entry a source is learned from. */
export type OptimisticRouteTemplateSourceEntry = {
  cacheKey: string;
  entry: object;
};

type LearnedOptimisticRouteTemplateSource = {
  cacheKey: string;
  entry: WeakRef<object>;
  urlKey: string | null;
};

/**
 * Optimistic route templates and the prefetch sources they were learned from.
 * `clear()` retires every template, so none can outlive the prefetch payload
 * it was derived from, and drops any result a learning started before the
 * clear resolves to. Sources that are still cached are learned again on the
 * next optimistic navigation.
 *
 * `retire()` stops predicting a route a navigation proved wrong, as when
 * middleware rewrites URLs of its shape to another route. Like a Next.js
 * pattern marked with hasDynamicRewrite, the route stays retired through
 * `clear()` (refreshes, server actions) and is never learned again, until
 * `forgetRetiredRoutes()`, which Next.js's resetKnownRoutes does on an HMR
 * refresh. A retirement carries the epoch read with `getRetirementEpoch()`
 * when the prediction was made, so a navigation that started before an HMR
 * refresh can't retire a route of the new route graph.
 */
export function createOptimisticRouteTemplateStore() {
  const templates = new Map<string, OptimisticRouteTemplate>();
  // A source learned from a prefetch entry is kept while that entry stays in
  // the prefetch cache; one learned without an entry, until `clear()`.
  const learnedSources = new Map<string, LearnedOptimisticRouteTemplateSource | null>();
  const learning = new Map<string, { entry: object | null; promise: Promise<void> }>();
  // Each URL's own template is held by the prefetch entry it was learned from,
  // so it is freed with the entry however the cache drops it (consumption,
  // expiry, invalidation or eviction), and read only while that entry is still
  // the one in the cache. The source that owns each URL key is in `urlOwners`.
  const urlTemplates = new WeakMap<object, OptimisticRouteTemplate>();
  const urlOwners = new Map<string, string>();
  const retiredRouteIds = new Set<string>();
  let generation = 0;
  let retirementEpoch = 0;

  const readLiveEntry = (
    source: LearnedOptimisticRouteTemplateSource,
    prefetchCache: ReadonlyMap<string, object>,
  ): object | undefined => {
    const entry = source.entry.deref();
    return entry !== undefined && prefetchCache.get(source.cacheKey) === entry ? entry : undefined;
  };

  return {
    templates: templates as ReadonlyMap<string, OptimisticRouteTemplate>,
    /**
     * Reads a template by key: a URL's own template while its prefetch is still
     * the one in the cache (the cache may have changed while learning ran),
     * else the route's latest one.
     */
    lookup(
      prefetchCache: ReadonlyMap<string, object>,
    ): Pick<ReadonlyMap<string, OptimisticRouteTemplate>, "get"> {
      return {
        get(key) {
          const sourceKey = urlOwners.get(key);
          if (sourceKey !== undefined) {
            const source = learnedSources.get(sourceKey);
            const entry = source ? readLiveEntry(source, prefetchCache) : undefined;
            const template = entry === undefined ? undefined : urlTemplates.get(entry);
            if (template !== undefined && !retiredRouteIds.has(template.routeId)) return template;
          }
          return templates.get(key);
        },
      };
    },
    /**
     * Forgets each source whose prefetch has left the cache or been replaced,
     * so a new prefetch at its key is learned again. Once the source that owns
     * a URL's template goes, the URL's other sources are forgotten too, so the
     * next learning pass relearns its template from one of them.
     */
    prune(prefetchCache: ReadonlyMap<string, object>): void {
      for (const [sourceKey, source] of learnedSources) {
        if (source === null || readLiveEntry(source, prefetchCache) !== undefined) continue;
        learnedSources.delete(sourceKey);
        if (source.urlKey === null || urlOwners.get(source.urlKey) !== sourceKey) continue;
        urlOwners.delete(source.urlKey);
        for (const [siblingKey, sibling] of learnedSources) {
          if (sibling?.urlKey === source.urlKey) learnedSources.delete(siblingKey);
        }
      }
    },
    /** The learner in flight for a source, and the entry it decodes. */
    inFlight(sourceKey: string): { entry: object | null; promise: Promise<void> } | undefined {
      return learning.get(sourceKey);
    },
    clear(): void {
      generation += 1;
      templates.clear();
      learnedSources.clear();
      learning.clear();
      urlOwners.clear();
    },
    forgetRetiredRoutes(): void {
      retiredRouteIds.clear();
      retirementEpoch++;
    },
    getRetirementEpoch(): number {
      return retirementEpoch;
    },
    /** Whether a navigation proved the route's predictions wrong (`retire`). */
    isRetired(routeId: string): boolean {
      return retiredRouteIds.has(routeId);
    },
    retire(routeId: string, epoch: number): void {
      if (epoch !== retirementEpoch) return;
      retiredRouteIds.add(routeId);
      for (const [key, template] of templates) {
        if (template.routeId === routeId) templates.delete(key);
      }
      // URL templates of the route are skipped on lookup while it is retired.
    },
    hasSource(sourceKey: string): boolean {
      return learnedSources.has(sourceKey) || learning.has(sourceKey);
    },
    learn(
      sourceKey: string,
      learnTemplate: () => Promise<LearnedOptimisticRouteTemplate | null>,
      source?: OptimisticRouteTemplateSourceEntry,
    ): Promise<void> {
      const learnedGeneration = generation;
      const promise: Promise<void> = learnTemplate()
        .then((learned) => {
          if (learned === null || learnedGeneration !== generation) return;
          const urlKey = learned.urlKey ?? null;
          learnedSources.set(
            sourceKey,
            source === undefined
              ? null
              : { cacheKey: source.cacheKey, entry: new WeakRef(source.entry), urlKey },
          );
          // A source of a retired route stays learned, so it isn't read again.
          if (retiredRouteIds.has(learned.template.routeId)) return;
          templates.set(learned.key, learned.template);
          if (source !== undefined && urlKey !== null) {
            urlTemplates.set(source.entry, learned.template);
            urlOwners.set(urlKey, sourceKey);
          }
        })
        .finally(() => {
          if (learning.get(sourceKey)?.promise === promise) learning.delete(sourceKey);
        });
      learning.set(sourceKey, { entry: source?.entry ?? null, promise });
      return promise;
    },
    pendingLearning(): Promise<void>[] {
      return [...learning.values()].map(({ promise }) => promise);
    },
  };
}

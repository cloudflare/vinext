"use client";

/**
 * Layout segment context provider.
 *
 * Must be "use client" so that Vite's RSC bundler renders this component in
 * the SSR/browser environment where React.createContext is available. The RSC
 * entry imports and renders LayoutSegmentProvider directly, but because of the
 * "use client" boundary the actual execution happens on the SSR/client side
 * where the context can be created and consumed by useSelectedLayoutSegment(s).
 *
 * Without "use client", this runs in the RSC environment where
 * React.createContext is undefined, getLayoutSegmentContext() returns null,
 * the provider becomes a no-op, and useSelectedLayoutSegments always returns [].
 *
 * The context is shared with navigation.ts via getLayoutSegmentContext()
 * to avoid creating separate contexts in different modules.
 */
import { createElement, useContext, useEffect, useRef, type ReactNode } from "react";
import { getLayoutSegmentContext, type SegmentMap } from "./navigation-server.js";
import { ElementsContext, isRetainedElement } from "./slot.js";

const committedSegmentMapsByProviderId = new Map<string, SegmentMap>();

export function mergeLayoutSegmentMap(previous: SegmentMap | null, next: SegmentMap): SegmentMap {
  if (!previous) return next;
  return { ...previous, ...next };
}

/**
 * Keeps the previous segments of each key whose slot element the router
 * retained, since that element still renders what they describe.
 */
export function keepRetainedSlotSegments(
  segmentMap: SegmentMap,
  retainedKeys: readonly string[],
  previousSegmentMap: SegmentMap | null,
): SegmentMap {
  if (!previousSegmentMap) return segmentMap;
  let kept = segmentMap;
  for (const key of retainedKeys) {
    if (Object.hasOwn(previousSegmentMap, key)) {
      kept = { ...kept, [key]: previousSegmentMap[key] };
    }
  }
  return kept;
}

/**
 * Wraps children with the layout segment context.
 *
 * Each layout in the App Router tree wraps its children with this provider,
 * passing a map of parallel route key to segment path. The "children" key is
 * always present (the default parallel route). Named parallel slots at this
 * layout level add their own keys.
 *
 * Components inside the provider call useSelectedLayoutSegments(parallelRoutesKey)
 * to read the segments for a specific parallel route.
 */
export function LayoutSegmentProvider({
  providerId,
  segmentMap,
  slotIds,
  children,
}: {
  providerId?: string;
  segmentMap: SegmentMap;
  /**
   * The slot element each key's segments describe. While the router keeps a
   * slot's previous element, as it does for a default on a soft navigation,
   * the key keeps the segments that element rendered with.
   */
  slotIds?: Readonly<Record<string, string>>;
  children: ReactNode;
}) {
  const previousSegmentMap = useRef<SegmentMap | null>(null);
  const ctx = getLayoutSegmentContext();
  const elements = useContext(ElementsContext);
  // oxlint-disable-next-line react/refs -- merge against the last committed segment map
  const committedSegmentMap = previousSegmentMap.current;
  const previousSegmentMapForProvider =
    committedSegmentMap ??
    (providerId ? (committedSegmentMapsByProviderId.get(providerId) ?? null) : null);
  const retainedKeys = Object.entries(slotIds ?? {})
    .filter(([, slotId]) => isRetainedElement(elements, slotId))
    .map(([key]) => key);
  const mergedSegmentMap = mergeLayoutSegmentMap(
    previousSegmentMapForProvider,
    keepRetainedSlotSegments(segmentMap, retainedKeys, previousSegmentMapForProvider),
  );
  useEffect(() => {
    previousSegmentMap.current = mergedSegmentMap;
    if (providerId) {
      committedSegmentMapsByProviderId.set(providerId, mergedSegmentMap);
    }
  }, [mergedSegmentMap, providerId]);
  if (!ctx) {
    // No context available — expected only in RSC environment, not SSR/browser.
    return children;
  }
  return createElement(ctx.Provider, { value: mergedSegmentMap }, children);
}

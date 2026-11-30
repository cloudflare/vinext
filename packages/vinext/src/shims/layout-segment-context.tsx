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
import { ElementsContext } from "./slot.js";

type SlotElements = Readonly<Record<string, unknown>>;

const committedSegmentMapsByProviderId = new Map<string, SegmentMap>();
const committedSlotElementsByProviderId = new Map<string, SlotElements>();

export function mergeLayoutSegmentMap(previous: SegmentMap | null, next: SegmentMap): SegmentMap {
  if (!previous) return next;
  return { ...previous, ...next };
}

function readSlotElements(
  elements: SlotElements,
  slotIds: Readonly<Record<string, string>> | undefined,
): SlotElements {
  const slotElements: Record<string, unknown> = {};
  for (const [key, slotId] of Object.entries(slotIds ?? {})) slotElements[key] = elements[slotId];
  return slotElements;
}

/**
 * Keeps a key's previous segments while its slot element is the one they
 * describe. A missing or null element cannot show that, since every slot that
 * renders nothing has the same one.
 */
export function keepRetainedSlotSegments(
  segmentMap: SegmentMap,
  slotElements: SlotElements,
  previousSegmentMap: SegmentMap | null,
  previousSlotElements: SlotElements | null,
): SegmentMap {
  if (!previousSegmentMap || !previousSlotElements) return segmentMap;
  let kept = segmentMap;
  for (const [key, element] of Object.entries(slotElements)) {
    if (
      element != null &&
      previousSlotElements[key] === element &&
      Object.hasOwn(previousSegmentMap, key)
    ) {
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
  const previousSlotElements = useRef<SlotElements | null>(null);
  const ctx = getLayoutSegmentContext();
  const elements = useContext(ElementsContext);
  // oxlint-disable-next-line react/refs -- merge against the last committed segment map
  const committedSegmentMap = previousSegmentMap.current;
  // oxlint-disable-next-line react/refs -- compare against the last committed slot elements
  const committedSlotElements = previousSlotElements.current;
  const previousSegmentMapForProvider =
    committedSegmentMap ??
    (providerId ? (committedSegmentMapsByProviderId.get(providerId) ?? null) : null);
  const previousSlotElementsForProvider =
    committedSlotElements ??
    (providerId ? (committedSlotElementsByProviderId.get(providerId) ?? null) : null);
  const slotElements = readSlotElements(elements, slotIds);
  const mergedSegmentMap = mergeLayoutSegmentMap(
    previousSegmentMapForProvider,
    keepRetainedSlotSegments(
      segmentMap,
      slotElements,
      previousSegmentMapForProvider,
      previousSlotElementsForProvider,
    ),
  );
  useEffect(() => {
    previousSegmentMap.current = mergedSegmentMap;
    previousSlotElements.current = slotElements;
    if (providerId) {
      committedSegmentMapsByProviderId.set(providerId, mergedSegmentMap);
      committedSlotElementsByProviderId.set(providerId, slotElements);
    }
  });
  if (!ctx) {
    // No context available — expected only in RSC environment, not SSR/browser.
    return children;
  }
  return createElement(ctx.Provider, { value: mergedSegmentMap }, children);
}

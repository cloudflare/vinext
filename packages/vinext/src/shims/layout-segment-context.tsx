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
import { createContext, createElement, useContext, useEffect, useRef, type ReactNode } from "react";
import { getLayoutSegmentContext, type SegmentMap } from "./navigation-server.js";
import { readHistoryStateTraversalIndex } from "../server/app-history-state.js";

const committedSegmentMapsByProviderId = new Map<string, SegmentMap>();

export function mergeLayoutSegmentMap(previous: SegmentMap | null, next: SegmentMap): SegmentMap {
  if (!previous) return next;
  return { ...previous, ...next };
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
  children,
}: {
  providerId?: string;
  segmentMap: SegmentMap;
  children: ReactNode;
}) {
  const previousSegmentMap = useRef<SegmentMap | null>(null);
  const ctx = getLayoutSegmentContext();
  // oxlint-disable-next-line react/refs -- merge against the last committed segment map
  const committedSegmentMap = previousSegmentMap.current;
  const previousSegmentMapForProvider =
    committedSegmentMap ??
    (providerId ? (committedSegmentMapsByProviderId.get(providerId) ?? null) : null);
  const mergedSegmentMap = mergeLayoutSegmentMap(previousSegmentMapForProvider, segmentMap);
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

/**
 * A nested parallel slot as the server rendered it: the `@slot` of a layout
 * inside another slot, which reaches that layout as a prop.
 */
export type NestedSlotRender = {
  content: ReactNode;
  /** True when the slot shows its `default` because no page matched. */
  isDefault: boolean;
  segments: string[];
};

type ShownNestedSlot = { content: ReactNode; segments: string[] };

const NestedSlotContentContext = createContext<Readonly<Record<string, ReactNode>> | null>(null);

function readCurrentHistoryIndex(): number | null {
  return typeof window === "undefined"
    ? null
    : readHistoryStateTraversalIndex(window.history.state);
}

type CommittedNestedSlots = {
  historyIndex: number | null;
  ownerParamsKey: string;
  /** What each slot showed that it keeps on a default: a page, or a page it kept. */
  slots: Readonly<Record<string, ShownNestedSlot>>;
};

function resolveShownNestedSlots(
  slots: Readonly<Record<string, NestedSlotRender>>,
  ownerParamsKey: string,
  committed: CommittedNestedSlots | null,
  shownByHistoryIndex: ReadonlyMap<number, Readonly<Record<string, ShownNestedSlot>>>,
): Record<string, ShownNestedSlot> {
  const historyIndex = readCurrentHistoryIndex();
  const traverses =
    committed !== null &&
    historyIndex !== null &&
    committed.historyIndex !== null &&
    historyIndex !== committed.historyIndex;
  const restored =
    traverses && historyIndex !== null ? shownByHistoryIndex.get(historyIndex) : undefined;
  const keptSlots =
    !traverses && committed?.ownerParamsKey === ownerParamsKey ? committed.slots : null;
  const shown: Record<string, ShownNestedSlot> = {};
  for (const [name, slot] of Object.entries(slots)) {
    const keptSlot = slot.isDefault ? keptSlots?.[name] : undefined;
    shown[name] = restored?.[name] ??
      keptSlot ?? { content: slot.content, segments: slot.segments };
  }
  return shown;
}

/** The prop an owning layout gets for one of its nested slots. */
export function NestedSlotOutlet({ name }: { name: string }) {
  return useContext(NestedSlotContentContext)?.[name] ?? null;
}

/**
 * Wraps the layout that owns nested slots, with its segment map. A slot that
 * now shows its `default` keeps what it showed before, page and segments,
 * while this layout stays mounted with the same params: Next.js's
 * updateRenderTreeOnNavigation reuses a slot's active segment when the new
 * route fills it with `__DEFAULT__` (reuseActiveSegmentInDefaultSlot), at any
 * depth, unless a path param of the owning layout changed or the navigation
 * traverses history.
 *
 * A traversal restores what the history entry showed, remembered by its
 * history index. The router writes a pushed entry while it commits, so a
 * render that reads another index than the last commit is a traversal.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/render-tree.ts
 */
export function NestedSlotsRetention({
  children,
  ownerParamsKey,
  providerId,
  segmentMap,
  slots,
}: {
  children: ReactNode;
  /** The params of the owning layout and the layouts above it. */
  ownerParamsKey: string;
  providerId?: string;
  segmentMap: SegmentMap;
  slots: Readonly<Record<string, NestedSlotRender>>;
}) {
  const kept = useRef<CommittedNestedSlots | null>(null);
  const shownByHistoryIndex = useRef(new Map<number, Readonly<Record<string, ShownNestedSlot>>>());
  const shown = resolveShownNestedSlots(
    slots,
    ownerParamsKey,
    // oxlint-disable-next-line react/refs -- choose from what the last committed render showed
    kept.current,
    // oxlint-disable-next-line react/refs -- choose from what the history entry showed
    shownByHistoryIndex.current,
  );
  useEffect(() => {
    const committedIndex = readCurrentHistoryIndex();
    if (committedIndex !== null) shownByHistoryIndex.current.set(committedIndex, shown);
    // A slot showing a default it just rendered has nothing to keep.
    const next: Record<string, ShownNestedSlot> = {};
    for (const [name, slot] of Object.entries(slots)) {
      if (!slot.isDefault || shown[name].content !== slot.content) next[name] = shown[name];
    }
    kept.current = { historyIndex: committedIndex, ownerParamsKey, slots: next };
  });
  const content: Record<string, ReactNode> = {};
  const nestedSegments: Record<string, string[]> = {};
  for (const [name, slot] of Object.entries(shown)) {
    content[name] = slot.content;
    nestedSegments[name] = slot.segments;
  }
  return (
    <LayoutSegmentProvider
      providerId={providerId}
      segmentMap={{ ...nestedSegments, ...segmentMap }}
    >
      <NestedSlotContentContext.Provider value={content}>
        {children}
      </NestedSlotContentContext.Provider>
    </LayoutSegmentProvider>
  );
}

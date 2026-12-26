"use client";

/**
 * Client state shared by every version-specific part of /compatibility: the
 * selected Next.js version and the router filter.
 *
 * The server renders each version's stats, grid and chart into its own
 * CompatibilityVersionPanel; the toggle only shows one panel and hides the
 * others, so switching versions needs no fetch. The router filter lives here
 * too so it carries over when the version changes.
 */
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import type { RouterFilter } from "./router-buckets";

type CompatibilityVersionState = {
  selected: string;
  setSelected: (nextRef: string) => void;
  filter: RouterFilter;
  setFilter: (filter: RouterFilter) => void;
};

const CompatibilityVersionContext = createContext<CompatibilityVersionState | null>(null);

export function CompatibilityVersionProvider({
  initial,
  children,
}: {
  initial: string;
  children: ReactNode;
}) {
  const [selected, setSelected] = useState(initial);
  const [filter, setFilter] = useState<RouterFilter>("all");
  const value = useMemo(() => ({ selected, setSelected, filter, setFilter }), [selected, filter]);
  return (
    <CompatibilityVersionContext.Provider value={value}>
      {children}
    </CompatibilityVersionContext.Provider>
  );
}

export function useCompatibilityVersion(): CompatibilityVersionState {
  const state = useContext(CompatibilityVersionContext);
  if (!state) {
    throw new Error("useCompatibilityVersion must be used inside CompatibilityVersionProvider");
  }
  return state;
}

/** Segmented control that switches between the Next.js versions shown. */
export function CompatibilityVersionTabs({ nextRefs }: { nextRefs: readonly string[] }) {
  const { selected, setSelected } = useCompatibilityVersion();
  const tabs = useMemo(
    () => nextRefs.map((nextRef) => ({ value: nextRef, label: `Next.js ${nextRef}` })),
    [nextRefs],
  );
  if (nextRefs.length < 2) return null;
  return (
    <Tabs
      tabs={tabs}
      value={selected}
      onValueChange={(value) => setSelected(value)}
      variant="segmented"
      size="sm"
    />
  );
}

/** Server-rendered content for one version, shown while that version is selected. */
export function CompatibilityVersionPanel({
  nextRef,
  children,
}: {
  nextRef: string;
  children: ReactNode;
}) {
  const { selected } = useCompatibilityVersion();
  return <div hidden={selected !== nextRef}>{children}</div>;
}

"use client";

import { use } from "react";

type HydrationHoldWindow = Window & {
  __armHydrationHold?: boolean;
  __releaseHydrationHold?: () => void;
};

let hold: Promise<void> | null = null;

// Holds the hydration render once armed, until the test releases it. The
// browser entry has bootstrapped by then (its history write is done), but the
// root's commit and effects haven't run, so a traversal in between lands after
// bootstrap's missed-traversal check and before the router's listener exists.
export function HydrationHold() {
  if (typeof window === "undefined") return null;
  const holdWindow = window as HydrationHoldWindow;
  if (hold === null && holdWindow.__armHydrationHold) {
    delete holdWindow.__armHydrationHold;
    hold = new Promise<void>((resolve) => {
      holdWindow.__releaseHydrationHold = resolve;
    });
  }
  if (hold !== null) use(hold);
  return null;
}

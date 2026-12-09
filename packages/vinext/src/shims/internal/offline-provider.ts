/**
 * The React side of `experimental.useOffline`: the context `useOffline()`
 * (next/offline) reads, and the provider the App Router root mounts under the
 * flag (Next.js's packages/next/src/client/components/use-offline.tsx). The
 * public `next/offline` facade (shims/next/offline.ts) re-exports what that
 * module exports at runtime.
 */
"use client";

import {
  createContext,
  createElement,
  startTransition,
  useContext,
  useLayoutEffect,
  useOptimistic,
  useState,
} from "react";
import type { ReactNode } from "react";
import { setOfflineChangeListener } from "./offline.js";

const OfflineContext = createContext(false);

// The mounted provider's setter, as Next.js keeps `setOptimistic` and
// `setCanonical` at module level for `dispatchOfflineChange`.
let dispatchToProvider: ((isOffline: boolean) => void) | null = null;

/**
 * Mirrors the offline state into React. Mounted by the App Router root when
 * `experimental.useOffline` is set.
 *
 * The canonical state updates in a transition, and the optimistic copy shows
 * it at once even while a navigation transition is pending and stuck waiting
 * for the network, which is exactly when the reader needs to see it.
 */
export function OfflineProvider({ children }: { children?: ReactNode }) {
  const [canonicalOffline, setCanonicalOffline] = useState(false);
  const [isOffline, setOptimisticOffline] = useOptimistic(canonicalOffline);
  // Next.js assigns its module-level setters during render. vinext does it
  // once the provider commits, so a server render never keeps a request's
  // setters in module state, and an unmounted provider stops receiving.
  useLayoutEffect(() => {
    const dispatch = (offline: boolean) => {
      startTransition(() => {
        setCanonicalOffline(offline);
        setOptimisticOffline(offline);
      });
    };
    dispatchToProvider = dispatch;
    setOfflineChangeListener(dispatch);
    return () => {
      if (dispatchToProvider !== dispatch) return;
      dispatchToProvider = null;
      setOfflineChangeListener(null);
    };
  }, [setCanonicalOffline, setOptimisticOffline]);
  return createElement(OfflineContext.Provider, { value: isOffline }, children);
}

/**
 * Pushes an offline state into the mounted provider, and does nothing before
 * one mounts (use-offline.tsx's `dispatchOfflineChange`, exported by
 * `next/offline`).
 */
export function dispatchOfflineChange(isOffline: boolean): void {
  dispatchToProvider?.(isOffline);
}

export function useOffline(): boolean {
  return useContext(OfflineContext);
}

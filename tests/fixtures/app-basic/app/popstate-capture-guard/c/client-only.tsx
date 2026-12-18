"use client";
import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

export function ClientOnly({ children }: { children: React.ReactNode }) {
  const isClient = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  return isClient ? children : null;
}

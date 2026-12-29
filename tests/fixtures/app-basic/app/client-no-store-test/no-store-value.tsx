"use client";

import { unstable_noStore } from "next/cache";

// Calls noStore() while SSR renders it, so only the SSR scope sees the usage.
export function NoStoreValue() {
  unstable_noStore();
  return <p id="client-no-store">Client noStore value</p>;
}

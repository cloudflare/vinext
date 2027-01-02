"use client";

// The module evaluates asynchronously, then reads the time as it loads.
await new Promise((resolve) => setTimeout(resolve, 50));
const loadedAt = Date.now();

export function LoadedAt() {
  return <div id="loaded-at">{loadedAt > 0 ? "loaded" : "unset"}</div>;
}

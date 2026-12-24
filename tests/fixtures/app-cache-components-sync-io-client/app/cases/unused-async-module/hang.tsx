"use client";

// The module never finishes evaluating.
await new Promise(() => {});

export function Hang() {
  return <div id="hang">never</div>;
}

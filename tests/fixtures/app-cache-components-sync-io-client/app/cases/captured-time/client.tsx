"use client";

// Captured when the module loads, before any render.
const now = Date.now;

export function Time() {
  return (
    <span id="time" suppressHydrationWarning>
      {now()}
    </span>
  );
}

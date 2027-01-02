"use client";
// A Client Component module whose top-level `await` takes longer than the
// static shell validation's quiet window, on work it doesn't track.
await new Promise((resolve) => setTimeout(resolve, 300));

export function SlowModule() {
  return <p>slow module</p>;
}

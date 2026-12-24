"use client";
// Not in the Next.js fixture: a Client Component module whose top-level
// `await` takes longer than the static shell validation's quiet window, on
// work it doesn't track. SSR streams it, and the build waits for it, as
// Next.js's prerender waits for every pending module load.
await new Promise((resolve) => setTimeout(resolve, 300));

export function SlowModule() {
  return <p>slow module</p>;
}

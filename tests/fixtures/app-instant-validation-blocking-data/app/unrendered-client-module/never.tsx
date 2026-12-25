"use client";
// A Client Component module whose top-level `await` never settles. Its route
// imports it but doesn't render it, so SSR starts loading it, and the render's
// abort must not wait for it.
await new Promise(() => {});

export function NeverLoaded() {
  return <p>never loaded</p>;
}

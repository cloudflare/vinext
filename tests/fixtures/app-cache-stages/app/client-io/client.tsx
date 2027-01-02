"use client";
import { io } from "next/cache";
import { use } from "react";

// Next.js canary: io() hangs in a `prerender-client` work unit, so this
// component stays behind its Suspense boundary in the static shell.
export function ClientIO() {
  use(io());
  return <p id="client-io-content">client io content</p>;
}

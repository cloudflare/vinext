"use client";
import { navigation } from "next/cache";
import { use } from "react";

// Next.js canary: navigation() throws its InvariantError in a
// `prerender-client` work unit, which the SSR of a prerender runs under.
export function ClientStages() {
  use(navigation());
  return <p id="client-stages-content">client stages content</p>;
}

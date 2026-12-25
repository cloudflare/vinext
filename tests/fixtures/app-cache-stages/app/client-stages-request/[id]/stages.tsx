"use client";
import { navigation, prefetch } from "next/cache";
import { use } from "react";

// Next.js canary: navigation() and prefetch() resolve in a `request` work
// unit, which the SSR of a request runs under.
export function ClientStages() {
  use(navigation());
  use(prefetch());
  return <p id="client-stages-content">client stages content</p>;
}

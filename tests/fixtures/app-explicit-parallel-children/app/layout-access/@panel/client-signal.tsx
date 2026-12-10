"use client";

import { forbidden, notFound } from "next/navigation";

// Runs during SSR, outside the RSC render, so its signal carries no slot tag.
export function ClientSignal({ signal }: { signal: string }) {
  if (signal === "client-missing") notFound();
  if (signal === "client-denied") forbidden();
  return null;
}

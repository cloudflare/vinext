import type { ReactNode } from "react";
import { notFound } from "next/navigation";

// A layout's component throws the signal, so the not-found.tsx above it
// renders in place of the route, and its head is the convention's.
export default function InnerLayout({ children }: { children: ReactNode }) {
  notFound();
  return <>{children}</>;
}

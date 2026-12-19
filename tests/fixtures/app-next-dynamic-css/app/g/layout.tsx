import type { ReactNode } from "react";

// Renders the slot before the nested layout and page below it, so the nested
// layout's stylesheet comes after the slot's and wins.
export default function GLayout({ children, slot }: { children: ReactNode; slot: ReactNode }) {
  return (
    <>
      {slot}
      {children}
    </>
  );
}

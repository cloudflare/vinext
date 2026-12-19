import type { ReactNode } from "react";

// Renders the slot before the page, so the page's stylesheets come after the
// slot's and win.
export default function FLayout({ children, slot }: { children: ReactNode; slot: ReactNode }) {
  return (
    <>
      {slot}
      {children}
    </>
  );
}

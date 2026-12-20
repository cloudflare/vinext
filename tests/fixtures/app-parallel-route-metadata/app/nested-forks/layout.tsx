import type { ReactNode } from "react";

// The outer fork: `children` reaches the inner fork, and @outer has its own
// page with metadata.
export default function Layout({ children, outer }: { children: ReactNode; outer: ReactNode }) {
  return (
    <>
      {children}
      {outer}
    </>
  );
}

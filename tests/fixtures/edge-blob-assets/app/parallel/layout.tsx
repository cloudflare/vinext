import type { ReactNode } from "react";

// `/parallel` (edge) renders the `@side` default; `/parallel/node` (Node.js)
// renders the `@side` slot's page instead, so it doesn't own the default.
export default function ParallelLayout({
  children,
  side,
}: {
  children: ReactNode;
  side: ReactNode;
}) {
  return (
    <>
      {children}
      {side}
    </>
  );
}

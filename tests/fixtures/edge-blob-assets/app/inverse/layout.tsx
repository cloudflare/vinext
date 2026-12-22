import type { ReactNode } from "react";

// `/inverse/edge` (edge) renders the `@aside` slot's page, under the slot's
// not-found boundary; `/inverse` (Node.js) renders the `@aside` default,
// which carries none of the slot's boundaries, so it doesn't own them.
export default function InverseLayout({
  children,
  aside,
}: {
  children: ReactNode;
  aside: ReactNode;
}) {
  return (
    <>
      {children}
      {aside}
    </>
  );
}

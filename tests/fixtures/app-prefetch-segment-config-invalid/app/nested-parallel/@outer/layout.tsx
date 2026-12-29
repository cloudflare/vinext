import type { ReactNode } from "react";

// @outer's layout owns its own @inner slot.
export default function OuterLayout({
  children,
  inner,
}: {
  children: ReactNode;
  inner: ReactNode;
}) {
  return (
    <section>
      {children}
      {inner}
    </section>
  );
}

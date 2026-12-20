import type { ReactNode } from "react";

// `/slotted/sub` has no children page, and `/slotted` no `default`: only
// the `@panel` slot's page renders it.
export const runtime = "edge";

export default function SlottedLayout({
  children,
  panel,
}: {
  children: ReactNode;
  panel: ReactNode;
}) {
  return (
    <>
      {children}
      {panel}
    </>
  );
}

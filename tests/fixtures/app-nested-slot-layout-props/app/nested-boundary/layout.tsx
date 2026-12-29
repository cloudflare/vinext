import type { ReactNode } from "react";

export default function NestedBoundaryLayout({
  children,
  outer,
}: {
  children: ReactNode;
  outer: ReactNode;
}) {
  return (
    <div id="nested-boundary-layout">
      {children}
      {outer}
    </div>
  );
}

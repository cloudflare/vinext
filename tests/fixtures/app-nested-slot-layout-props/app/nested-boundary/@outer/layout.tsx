import type { ReactNode } from "react";

export default function NestedBoundaryOuterLayout({
  children,
  inner,
}: {
  children: ReactNode;
  inner: ReactNode;
}) {
  return (
    <div id="nested-boundary-outer-layout">
      {children}
      {inner}
    </div>
  );
}

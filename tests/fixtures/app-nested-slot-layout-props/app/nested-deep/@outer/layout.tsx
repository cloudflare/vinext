import type { ReactNode } from "react";

export default function NestedDeepOuterLayout({
  children,
  inner,
}: {
  children: ReactNode;
  inner: ReactNode;
}) {
  return (
    <div id="nested-deep-outer-layout">
      {children}
      {inner}
    </div>
  );
}

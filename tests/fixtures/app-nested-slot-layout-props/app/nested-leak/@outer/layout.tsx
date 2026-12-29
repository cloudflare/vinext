import type { ReactNode } from "react";

export default function NestedLeakOuterLayout({
  children,
  inner,
}: {
  children: ReactNode;
  inner: ReactNode;
}) {
  return (
    <div id="nested-leak-outer-layout">
      {children}
      {inner}
    </div>
  );
}

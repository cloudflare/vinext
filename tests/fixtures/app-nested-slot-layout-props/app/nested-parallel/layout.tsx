import type { ReactNode } from "react";

export default function NestedParallelLayout({
  children,
  outer,
}: {
  children: ReactNode;
  outer: ReactNode;
}) {
  return (
    <div id="nested-parallel-layout">
      {children}
      {outer}
    </div>
  );
}

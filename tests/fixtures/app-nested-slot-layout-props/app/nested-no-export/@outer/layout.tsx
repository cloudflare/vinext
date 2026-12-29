import type { ReactNode } from "react";

export default function NestedNoExportOuterLayout({
  children,
  inner,
}: {
  children: ReactNode;
  inner: ReactNode;
}) {
  return (
    <div id="nested-no-export-outer-layout">
      {children}
      {inner}
    </div>
  );
}

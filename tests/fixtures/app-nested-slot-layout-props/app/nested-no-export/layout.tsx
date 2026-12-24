import type { ReactNode } from "react";

export default function NestedNoExportLayout({
  children,
  outer,
}: {
  children: ReactNode;
  outer: ReactNode;
}) {
  return (
    <div id="nested-no-export-layout">
      {children}
      {outer}
    </div>
  );
}

import type { ReactNode } from "react";

export default function NestedDeepInnerLayout({
  children,
  leaf,
}: {
  children: ReactNode;
  leaf: ReactNode;
}) {
  return (
    <div id="nested-deep-inner-layout">
      {children}
      {leaf}
    </div>
  );
}

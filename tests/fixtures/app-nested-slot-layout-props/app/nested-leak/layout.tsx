import type { ReactNode } from "react";

export default function NestedLeakLayout({
  children,
  outer,
}: {
  children: ReactNode;
  outer: ReactNode;
}) {
  return (
    <div id="nested-leak-layout">
      {children}
      {outer}
    </div>
  );
}

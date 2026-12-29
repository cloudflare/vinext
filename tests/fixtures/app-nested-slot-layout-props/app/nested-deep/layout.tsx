import type { ReactNode } from "react";

export default function NestedDeepLayout({
  children,
  outer,
}: {
  children: ReactNode;
  outer: ReactNode;
}) {
  return (
    <div id="nested-deep-layout">
      {children}
      {outer}
    </div>
  );
}

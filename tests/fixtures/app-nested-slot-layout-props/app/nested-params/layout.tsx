import type { ReactNode } from "react";

export default function NestedParamsLayout({
  children,
  outer,
}: {
  children: ReactNode;
  outer: ReactNode;
}) {
  return (
    <div id="nested-params-layout">
      {children}
      {outer}
    </div>
  );
}

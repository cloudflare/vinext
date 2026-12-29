import type { ReactNode } from "react";

export default function NestedParamsOuterLayout({
  children,
  inner,
}: {
  children: ReactNode;
  inner: ReactNode;
}) {
  return (
    <div id="nested-params-outer-layout">
      {children}
      {inner}
    </div>
  );
}

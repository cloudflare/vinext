import type { ReactNode } from "react";
import { SelectedInnerSegment } from "./selected-inner-segment";

export default function NestedOuterLayout({
  children,
  inner,
}: {
  children: ReactNode;
  inner: ReactNode;
}) {
  return (
    <div id="nested-outer-layout">
      {children}
      {inner}
      <SelectedInnerSegment />
    </div>
  );
}

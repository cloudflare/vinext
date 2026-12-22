import type { ReactNode } from "react";

export default function NestedSlotParamsOuterLayout({
  children,
  inner,
}: {
  children: ReactNode;
  inner: ReactNode;
}) {
  return (
    <div>
      <div id="nested-slot-params-outer-children">{children}</div>
      <div id="nested-slot-params-inner">{inner}</div>
    </div>
  );
}

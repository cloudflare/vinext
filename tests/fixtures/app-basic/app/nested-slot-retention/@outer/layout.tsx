"use client";

import { useSelectedLayoutSegment } from "next/navigation";
import type { ReactNode } from "react";

export default function NestedRetentionOuterLayout({
  children,
  inner,
}: {
  children: ReactNode;
  inner: ReactNode;
}) {
  const innerSegment = useSelectedLayoutSegment("inner");
  return (
    <div>
      <div id="nested-retention-inner-segment">inner segment: {innerSegment ?? "none"}</div>
      <div id="nested-retention-outer-children">{children}</div>
      <div id="nested-retention-inner">{inner}</div>
    </div>
  );
}

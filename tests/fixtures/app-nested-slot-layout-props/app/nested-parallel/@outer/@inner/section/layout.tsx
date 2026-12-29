import type { ReactNode } from "react";
import { SelectedSectionSegment } from "./selected-section-segment";

export default function NestedInnerSectionLayout({ children }: { children: ReactNode }) {
  return (
    <div id="nested-inner-section-layout">
      {children}
      <SelectedSectionSegment />
    </div>
  );
}

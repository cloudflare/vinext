"use client";

import { useSelectedLayoutSegment } from "next/navigation";

export function SelectedSectionSegment() {
  return <p id="selected-section-segment">section segment: {useSelectedLayoutSegment()}</p>;
}

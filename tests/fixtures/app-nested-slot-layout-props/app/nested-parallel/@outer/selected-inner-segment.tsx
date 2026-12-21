"use client";

import { useSelectedLayoutSegment } from "next/navigation";

export function SelectedInnerSegment() {
  return <p id="selected-inner-segment">inner segment: {useSelectedLayoutSegment("inner")}</p>;
}

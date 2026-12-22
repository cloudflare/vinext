"use client";

import { useParams } from "next/navigation";

export function NestedSlotUseParams() {
  return <p id="nested-slot-params-hook">useParams: {JSON.stringify(useParams())}</p>;
}

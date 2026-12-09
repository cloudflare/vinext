"use client";

import { recordClick } from "./actions";

export function RecordButton({ callKey }: { callKey: string }) {
  // Not awaited, like Next.js's app-static update-tag-test buttons.
  return (
    <button type="button" id="record-button" onClick={() => recordClick(callKey)}>
      Record
    </button>
  );
}

"use client";

// Upstream's fixture keeps this boundary in the slot owner's folder, whose
// error.tsx Next.js also renders around each of its slots. vinext doesn't wrap
// slots in their owner's error boundary yet, for any slot error, so this
// fixture keeps it in the slot, which catches the same outlet error in both.
export default function Error() {
  return <div id="outlet-viewport-error">viewport error reached boundary</div>;
}

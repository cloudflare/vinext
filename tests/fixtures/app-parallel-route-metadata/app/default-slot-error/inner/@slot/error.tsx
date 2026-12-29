"use client";

// Not on the slot's `__DEFAULT__` branch, so it doesn't catch the default's
// errors: Next.js's synthetic default tree holds only its defaultPage.
export default function Error() {
  return <div id="default-slot-own-error-boundary">slot error.tsx caught it</div>;
}

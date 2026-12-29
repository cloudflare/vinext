"use client";

// The boundary of the segment above the slot's owner, which catches an error
// from the owner's slots in Next.js and vinext alike.
export default function Error() {
  return <div id="default-slot-error-boundary">default slot error reached boundary</div>;
}

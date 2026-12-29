import type { ReactNode } from "react";

// A layout with no page of its own: its only page is in a nested slot, which
// owns it, as Next.js walks up every layout from the slot page.
export const prefetch = "allow-runtime";

export default function SlotOwnerLayout({
  children,
  parallel,
}: {
  children: ReactNode;
  parallel: ReactNode;
}) {
  return (
    <div>
      {children}
      {parallel}
    </div>
  );
}

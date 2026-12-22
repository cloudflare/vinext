import type { ReactNode } from "react";

/**
 * The (..)outside interception page is in the children branch, so this layout
 * has a children slot. That slot has no page or default for
 * /intercepted-children/anything, so the @slot catch-all's matcher is pruned.
 */
export default function InterceptedChildrenLayout({
  children,
  slot,
}: {
  children: ReactNode;
  slot: ReactNode;
}) {
  return (
    <div id="intercepted-children-layout">
      {children}
      {slot}
    </div>
  );
}

import type { ReactNode } from "react";

/**
 * sub/default is the only file in the children branch, and it still gives
 * this layout a children slot. That slot has no page or default for
 * /deep-default/anything, so the @slot catch-all's matcher is pruned, and
 * the catch-all page is in no complete route: `next build` fails, and dev
 * logs that.
 */
export default function DeepDefaultLayout({
  children,
  slot,
}: {
  children: ReactNode;
  slot: ReactNode;
}) {
  return (
    <div id="deep-default-layout">
      {children}
      {slot}
    </div>
  );
}

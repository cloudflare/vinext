import type { ReactNode } from "react";

/**
 * Next.js groups specific/page and @slot/[id]/page into separate /specific
 * and /[id] matchers. Neither has a page or default for its other slot, so
 * strict matching prunes both, and /literal-dynamic/specific is not found
 * in dev. `next build` fails instead: these slots can't render the same
 * URLs, and both pages are in no complete route.
 */
export default function LiteralDynamicLayout({
  children,
  slot,
}: {
  children: ReactNode;
  slot: ReactNode;
}) {
  return (
    <div id="literal-dynamic-layout">
      {children}
      {slot}
    </div>
  );
}

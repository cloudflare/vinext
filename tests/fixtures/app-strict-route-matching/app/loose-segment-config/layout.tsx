import type { ReactNode } from "react";

/**
 * Shaped like literal-dynamic: strict matching prunes both matchers, and only
 * loose matching keeps specific/page, whose segment config is invalid.
 */
export default function LooseSegmentConfigLayout({
  children,
  slot,
}: {
  children: ReactNode;
  slot: ReactNode;
}) {
  return (
    <div id="loose-segment-config-layout">
      {children}
      {slot}
    </div>
  );
}

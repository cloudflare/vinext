import type { ReactNode } from "react";

export default function SlotSubpageChildrenLayout({
  children,
  drawer,
}: {
  children: ReactNode;
  drawer: ReactNode;
}) {
  return (
    <div data-testid="slot-subpage-layout">
      <section>{children}</section>
      <aside>{drawer}</aside>
    </div>
  );
}

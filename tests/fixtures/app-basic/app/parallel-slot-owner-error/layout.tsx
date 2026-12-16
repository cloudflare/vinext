import type { ReactNode } from "react";

export default function ParallelSlotOwnerErrorLayout({
  children,
  panel,
}: {
  children: ReactNode;
  panel: ReactNode;
}) {
  return (
    <div data-testid="owner-error-layout">
      <section data-testid="owner-error-children">{children}</section>
      <aside data-testid="owner-error-panel">{panel}</aside>
    </div>
  );
}

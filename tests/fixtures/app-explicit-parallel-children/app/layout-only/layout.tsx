import type { ReactNode } from "react";

// No page, default or ordinary folder declares `children`: only @panel
// matches /layout-only.
export default function LayoutOnlyLayout({
  children,
  panel,
}: {
  children: ReactNode;
  panel: ReactNode;
}) {
  return (
    <main>
      {children}
      {panel}
    </main>
  );
}

import type { ReactNode } from "react";

// No page, default or ordinary folder declares `children`, so its not-found
// and forbidden files have no `children` to wrap.
export default function LayoutAccessLayout({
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

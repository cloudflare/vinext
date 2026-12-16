import type { ReactNode } from "react";

// `other/page.tsx` declares `children`, which nothing matches at
// /layout-declared, where only @panel's page does.
export default function LayoutDeclaredLayout({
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

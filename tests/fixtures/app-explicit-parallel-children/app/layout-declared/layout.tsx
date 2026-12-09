import type { ReactNode } from "react";

// `other/page.tsx` declares `children`, which only default.tsx fills at
// /layout-declared, where @panel's page matches.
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

import Link from "next/link";
import type { ReactNode } from "react";

// `other/page.tsx` declares `children`, which only default.tsx fills at
// /layout-declared-children, where @panel's own page matches.
export default function LayoutDeclaredChildrenLayout({
  children,
  panel,
}: {
  children: ReactNode;
  panel: ReactNode;
}) {
  return (
    <section>
      <Link href="/layout-declared-children" data-testid="layout-declared-panel-link">
        Panel
      </Link>
      {children}
      {panel}
    </section>
  );
}

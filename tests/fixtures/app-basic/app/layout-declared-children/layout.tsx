import Link from "next/link";
import type { ReactNode } from "react";

// `other/page.tsx` declares `children`, which nothing matches at
// /layout-declared-children, where only @panel's own page does.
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

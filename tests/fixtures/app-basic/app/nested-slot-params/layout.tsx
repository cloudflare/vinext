import Link from "next/link";
import type { ReactNode } from "react";

export default function NestedSlotParamsLayout({
  children,
  outer,
}: {
  children: ReactNode;
  outer: ReactNode;
}) {
  return (
    <main>
      <nav>
        <Link href="/nested-slot-params/deep">Deep</Link>
      </nav>
      <section id="nested-slot-params-children">{children}</section>
      <section id="nested-slot-params-outer">{outer}</section>
    </main>
  );
}

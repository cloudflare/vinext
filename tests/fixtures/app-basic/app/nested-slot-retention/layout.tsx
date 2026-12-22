import Link from "next/link";
import type { ReactNode } from "react";

export default function NestedSlotRetentionLayout({
  children,
  outer,
}: {
  children: ReactNode;
  outer: ReactNode;
}) {
  return (
    <main>
      <nav>
        <Link href="/nested-slot-retention/one">One</Link>
        <Link href="/nested-slot-retention/two">Two</Link>
        <Link href="/nested-slot-retention/item/a/info">Item a info</Link>
        <Link href="/nested-slot-retention/item/a">Item a</Link>
        <Link href="/nested-slot-retention/item/b">Item b</Link>
      </nav>
      <section id="nested-retention-children">{children}</section>
      <section id="nested-retention-outer">{outer}</section>
    </main>
  );
}

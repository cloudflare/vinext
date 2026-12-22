import type { ReactNode } from "react";

export const metadata = { title: "Layout only" };

/** No page: with the legacy children slot, children is the built-in default. */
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

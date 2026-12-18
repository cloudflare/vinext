import type { ReactNode } from "react";

export default function AsyncSlotLayout({
  children,
  panel,
}: {
  children: ReactNode;
  panel: ReactNode;
}) {
  return (
    <section>
      {children}
      <aside>{panel}</aside>
    </section>
  );
}

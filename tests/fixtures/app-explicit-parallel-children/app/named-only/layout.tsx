import type { ReactNode } from "react";

// Only named slots: no page, default or ordinary folder declares `children`.
export default function NamedOnlyLayout({
  children,
  left,
  right,
}: {
  children: ReactNode;
  left: ReactNode;
  right: ReactNode;
}) {
  return (
    <main>
      {children}
      {left}
      {right}
    </main>
  );
}

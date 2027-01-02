import type { ReactNode } from "react";

// Only named slots below this layout: with explicit children detection (the
// default), there is no children branch, so both slots render.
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

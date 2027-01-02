import type { ReactNode } from "react";

// @right's two catch-alls are equally deep. Next.js tries them in its sorted
// app path order, where (g) comes before @children.
export default function Layout({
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

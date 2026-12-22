import type { ReactNode } from "react";

// The sidebar's only page is below `content`, next to @left's content/foo.
export default function Layout({
  children,
  left,
  sidebar,
}: {
  children: ReactNode;
  left: ReactNode;
  sidebar: ReactNode;
}) {
  return (
    <main>
      {children}
      {left}
      {sidebar}
    </main>
  );
}

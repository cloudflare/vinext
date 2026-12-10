import type { ReactNode } from "react";

// `other/page.tsx` declares `children`, so a URL only @sidebar matches leaves
// it unmatched.
export default function DeclaredLayout({
  children,
  sidebar,
}: {
  children: ReactNode;
  sidebar: ReactNode;
}) {
  return (
    <main>
      {children}
      {sidebar}
    </main>
  );
}

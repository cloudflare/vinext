import type { ReactNode } from "react";

// The sidebar's only page is below `content`, so it covers no URL until a
// child layout's slot pages add one under it.
export default function Layout({ children, sidebar }: { children: ReactNode; sidebar: ReactNode }) {
  return (
    <main>
      {children}
      {sidebar}
    </main>
  );
}

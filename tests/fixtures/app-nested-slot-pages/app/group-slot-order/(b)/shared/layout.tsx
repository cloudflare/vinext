import type { ReactNode } from "react";

export default function Layout({ children, s }: { children: ReactNode; s: ReactNode }) {
  return (
    <div>
      {children}
      {s}
    </div>
  );
}

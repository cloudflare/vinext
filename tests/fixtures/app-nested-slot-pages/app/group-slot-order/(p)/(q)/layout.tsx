import type { ReactNode } from "react";

export default function Layout({ children, n }: { children: ReactNode; n: ReactNode }) {
  return (
    <div>
      {children}
      {n}
    </div>
  );
}

import type { ReactNode } from "react";

export default function Layout({ children, m }: { children: ReactNode; m: ReactNode }) {
  return (
    <div>
      {children}
      {m}
    </div>
  );
}

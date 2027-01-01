import type { ReactNode } from "react";

export default function Layout({ children, y }: { children: ReactNode; y: ReactNode }) {
  return (
    <div>
      {children}
      {y}
    </div>
  );
}

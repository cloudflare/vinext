import type { ReactNode } from "react";

export default function Layout({ children, w }: { children: ReactNode; w: ReactNode }) {
  return (
    <div>
      {children}
      {w}
    </div>
  );
}

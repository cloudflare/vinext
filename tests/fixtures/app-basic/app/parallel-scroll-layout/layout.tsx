import Link from "next/link";
import type { ReactNode } from "react";

export default function Layout({ children, panel }: { children: ReactNode; panel: ReactNode }) {
  return (
    <div>
      {/* Fixed, so clicking a link doesn't scroll the page to it. */}
      <nav style={{ position: "fixed", top: 0, right: 0, zIndex: 1 }}>
        <Link href="/parallel-scroll-layout/a">a</Link>{" "}
        <Link href="/parallel-scroll-layout/b">b</Link>
      </nav>
      {children}
      {panel}
    </div>
  );
}

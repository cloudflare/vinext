"use client";

// Ported from Next.js: test/e2e/app-dir/app/app/report-web-vitals/layout.js,
// plus a link for the soft navigation case.
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import Reporter from "./reporter";

export default function ClientNestedLayout({ children }: { children: ReactNode }) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    setCount(1);
  }, []);

  function handleClick() {
    const start = performance.now();
    while (performance.now() - start < 200) {
      // Ensure this interaction exceeds web-vitals' INP duration threshold.
    }
    setCount(count + 1);
  }

  return (
    <>
      <Reporter />
      <h1>Client Nested. Count: {count}</h1>
      <button id="btn" onClick={handleClick}>
        {count}
      </button>
      <Link id="soft-nav-link" href="/nextjs-compat/report-web-vitals/target">
        Target
      </Link>
      {children}
    </>
  );
}

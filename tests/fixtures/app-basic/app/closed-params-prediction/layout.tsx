import Link from "next/link";
import type { ReactNode } from "react";

// Links that never prefetch, so a navigation commits only what the router
// predicts from a shell it already learned for the route.
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <section>
      <nav>
        <Link href="/closed-params-prediction/closed/rejected" prefetch={false}>
          Closed, rejected
        </Link>
        <Link href="/closed-params-prediction/open/other" prefetch={false}>
          Open, other
        </Link>
      </nav>
      {children}
    </section>
  );
}

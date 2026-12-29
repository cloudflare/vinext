import Link from "next/link";
import type { ReactNode } from "react";

export default function Shell({ children }: { children: ReactNode }) {
  return (
    <>
      <Link
        id="group-layout-go-b"
        href="/nextjs-compat/action-group-layout-keep/b"
        prefetch={false}
      >
        Go to B
      </Link>
      <input id="group-layout-draft" aria-label="Draft" />
      {children}
    </>
  );
}

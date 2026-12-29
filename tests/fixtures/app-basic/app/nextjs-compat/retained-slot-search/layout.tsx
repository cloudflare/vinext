// Ported from Next.js: test/e2e/app-dir/parallel-routes-revalidation/app/prr/retained-search
// https://github.com/vercel/next.js/tree/canary/test/e2e/app-dir/parallel-routes-revalidation/app/prr/retained-search
import Link from "next/link";
import { Suspense } from "react";
import { RefreshButton } from "./refresh-button";

export default function Layout({
  children,
  side,
}: {
  children: React.ReactNode;
  side: React.ReactNode;
}) {
  return (
    <>
      <Link prefetch={false} href="/nextjs-compat/retained-slot-search/two?value=second">
        Two
      </Link>
      <Link prefetch={false} href="/nextjs-compat/retained-slot-search/three?value=third">
        Three
      </Link>
      <RefreshButton />
      {children}
      <Suspense fallback={null}>{side}</Suspense>
    </>
  );
}

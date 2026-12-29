import Link from "next/link";
import { LongLoading } from "./long-loading";

// Ported from Next.js:
// test/e2e/app-dir/router-autoscroll/app/loading-above-segment/loading.tsx
export default function Loading() {
  return (
    <>
      <LongLoading id="loading-above-segment-fallback" />
      <Link
        href="/nextjs-compat/router-autoscroll/loading-above-segment"
        id="cancel-to-loading-above-segment"
      >
        Back to loading-above-segment
      </Link>
      <Link
        href="/nextjs-compat/router-autoscroll/loading-above-segment"
        scroll={false}
        id="cancel-no-scroll"
      >
        Back without scrolling
      </Link>
    </>
  );
}

import Link from "next/link";

// Ported from Next.js:
// test/e2e/app-dir/router-autoscroll/app/loading-above-segment/page.tsx
export default function LoadingAboveSegmentPage() {
  return (
    <>
      {Array.from({ length: 500 }, (_, index) => (
        <div key={index}>{index}</div>
      ))}
      <Link href="/nextjs-compat/router-autoscroll/loading-above-segment/slow" id="to-slow">
        To slow
      </Link>
      <Link
        href="/nextjs-compat/router-autoscroll/loading-above-segment/slow#hash-target"
        id="to-slow-hash"
      >
        To slow with hash
      </Link>
      <Link
        href="/nextjs-compat/router-autoscroll/loading-above-segment/layout-between/slow#hash-target"
        id="to-layout-between-slow-hash"
      >
        To slow with hash, below a layout
      </Link>
      <Link
        href="/nextjs-compat/router-autoscroll/loading-above-segment/template-between/slow#hash-target"
        id="to-template-between-slow-hash"
      >
        To slow with hash, below a template
      </Link>
    </>
  );
}

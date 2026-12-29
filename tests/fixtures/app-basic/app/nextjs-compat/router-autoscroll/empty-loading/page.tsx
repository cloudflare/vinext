import Link from "next/link";

export default function EmptyLoadingPage() {
  return (
    <>
      {Array.from({ length: 500 }, (_, index) => (
        <div key={index}>{index}</div>
      ))}
      <Link
        href="/nextjs-compat/router-autoscroll/empty-loading/slow#hash-target"
        id="to-empty-loading-slow-hash"
      >
        To slow with hash, behind an empty loading fallback
      </Link>
    </>
  );
}

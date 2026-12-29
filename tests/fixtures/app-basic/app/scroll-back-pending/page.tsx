import Link from "next/link";

// A long page whose links lead to slow routes. Going back to it while one of
// them is still loading must keep its restored scroll position.
export default function Page() {
  return (
    <main>
      <h1 id="scroll-back-pending-list">List</h1>
      <div style={{ height: 600 }} />
      <Link href="/scroll-back-pending/fallback" id="to-fallback">
        Slow page behind an empty loading fallback
      </Link>{" "}
      <Link href="/scroll-back-pending/next" id="to-next">
        Next page
      </Link>
      <div style={{ height: 4000 }} />
    </main>
  );
}

import Link from "next/link";

export default function NextPage() {
  return (
    <main>
      <h1 id="scroll-back-pending-next">Next</h1>
      <Link href="/scroll-back-pending/blocking" id="to-blocking" prefetch={false}>
        Slow page without a loading fallback
      </Link>
    </main>
  );
}

import Link from "next/link";

export default function PartialLayoutPrefetchSourcePage() {
  return (
    <main>
      <p data-testid="partial-layout-page">Prefetch Source</p>
      <Link href="/partial-layout/prefetched" prefetch={true}>
        Prefetched Page
      </Link>
    </main>
  );
}

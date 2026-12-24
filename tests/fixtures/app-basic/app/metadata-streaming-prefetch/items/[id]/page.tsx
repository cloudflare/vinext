import Link from "next/link";

// A dynamically rendered page with a slow generateMetadata() and no loading
// boundary, linking to another value of its own dynamic param. Next.js mounts
// the page segment afresh for another param value, so a prefetched head shows
// while the new page's own metadata streams.
export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props) {
  const { id } = await params;
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  return { title: `item ${id}` };
}

export default async function MetadataStreamingPrefetchItem({ params }: Props) {
  const { id } = await params;
  const nextId = String(Number(id) + 1);
  return (
    <main>
      <p id="item">{id}</p>
      <Link href={`/metadata-streaming-prefetch/items/${nextId}`} id="to-next-item">
        to item {nextId}
      </Link>
    </main>
  );
}

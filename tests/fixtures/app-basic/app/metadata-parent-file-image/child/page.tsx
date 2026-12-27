import type { Metadata, ResolvingMetadata } from "next";

// Next.js merges the layout's opengraph-image file into the resolved metadata
// for the layout segment, so `parent` here already contains it.
export async function generateMetadata(
  _props: { params: Promise<Record<string, never>> },
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const parentImages = (await parent).openGraph?.images ?? [];
  return {
    title: `parent-og-images:${parentImages.length}`,
    openGraph: {
      images: [...parentImages, "https://example.com/child-extra.png"],
    },
  };
}

export default function MetadataParentFileImageChildPage() {
  return <main>Parent file image child</main>;
}

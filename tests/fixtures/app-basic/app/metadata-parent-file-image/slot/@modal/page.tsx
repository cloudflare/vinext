import type { Metadata, ResolvingMetadata } from "next";

// Next.js merges the slot directory's opengraph-image file into the resolved
// metadata for the slot's segment, so `parent` here already contains it,
// replacing the one of the layout directory above.
export async function generateMetadata(
  _props: { params: Promise<Record<string, never>> },
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const parentImages = (await parent).openGraph?.images ?? [];
  const paths = parentImages.map((image) => new URL(String(image.url), "http://n").pathname);
  return { title: `slot-parent-og-images:${paths.join(",")}` };
}

export default function MetadataParentFileImageModalPage() {
  return <aside>Parent file image modal</aside>;
}

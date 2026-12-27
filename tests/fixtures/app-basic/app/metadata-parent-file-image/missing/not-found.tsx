import type { Metadata, ResolvingMetadata } from "next";

// The not-found's `parent` holds the layout directory's opengraph-image, as
// Next.js merges each segment's files while resolving the convention's head.
export async function generateMetadata(
  _props: { params: Promise<Record<string, never>> },
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const parentImages = (await parent).openGraph?.images ?? [];
  const paths = parentImages.map((image) => new URL(String(image.url), "http://n").pathname);
  return { title: `not-found-parent-og-images:${paths.join(",")}` };
}

export default function MetadataParentFileImageMissingNotFound() {
  return <main>Parent file image not found</main>;
}

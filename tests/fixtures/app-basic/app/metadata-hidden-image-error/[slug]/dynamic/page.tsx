export const dynamic = "force-dynamic";

// Next.js resolves every segment's metadata image files before it calls any
// generateMetadata (resolveMetadataItems, then accumulateMetadata), so when
// the parent's opengraph-image rejects, this never runs and the head fails
// with the file's error.
export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (slug === "boom") throw new Error("hidden-image-error page generateMetadata boom");
  return { title: "hidden-image-error-dynamic" };
}

export default function Page() {
  return <p>hidden image error dynamic</p>;
}

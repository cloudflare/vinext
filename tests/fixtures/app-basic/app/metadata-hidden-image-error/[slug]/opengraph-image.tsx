import { ImageResponse } from "next/og";

// The child page sets explicit openGraph.images, so this file never reaches
// the head. Next.js still runs its generateImageMetadata while it collects
// metadata (resolveStaticMetadata in collectMetadata), so a rejection here
// fails the child's head metadata.
export async function generateImageMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (slug === "boom") throw new Error("hidden og generateImageMetadata boom");
  return [{ id: "a", size: { width: 10, height: 10 } }];
}

export default function Image() {
  return new ImageResponse(<div>x</div>, { width: 10, height: 10 });
}

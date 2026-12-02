import { ImageResponse } from "next/og";

// This folder has no page: the sibling children-direct/page.tsx fills the
// segment's `children`, so Next.js never resolves this file for that page.
export async function generateImageMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (slug === "slot-boom") throw new Error("children-direct og generateImageMetadata boom");
  return [{ id: "a", size: { width: 10, height: 10 } }];
}

export default function Image() {
  return new ImageResponse(<div>x</div>, { width: 10, height: 10 });
}

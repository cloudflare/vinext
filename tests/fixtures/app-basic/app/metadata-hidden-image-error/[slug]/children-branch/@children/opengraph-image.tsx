import { ImageResponse } from "next/og";

export async function generateImageMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (slug === "slot-boom") throw new Error("children-branch og generateImageMetadata boom");
  return [{ id: "a", size: { width: 10, height: 10 } }];
}

export default function Image() {
  return new ImageResponse(<div>x</div>, { width: 10, height: 10 });
}

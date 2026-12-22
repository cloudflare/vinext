import { ImageResponse } from "next/og";

export const size = { width: 120, height: 63 };

// Under a dynamic segment, Next.js prerenders the image for its own
// generateStaticParams.
export function generateStaticParams() {
  return [{ slug: "first" }];
}

export default async function BlogImage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return new ImageResponse(<div style={{ display: "flex" }}>{slug}</div>, size);
}

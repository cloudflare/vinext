import { ImageResponse } from "next/og";

// The page's only social image route resolves to no images.
export function generateImageMetadata() {
  return [];
}

export default function Image() {
  return new ImageResponse(<div>og</div>, { width: 10, height: 10 });
}

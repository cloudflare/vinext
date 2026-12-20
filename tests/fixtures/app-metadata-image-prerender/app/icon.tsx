import { ImageResponse } from "next/og";

// Next.js prerenders one icon per generateImageMetadata id below a static prefix.
export function generateImageMetadata() {
  return [
    { id: "small", size: { width: 16, height: 16 }, contentType: "image/png" },
    { id: "large", size: { width: 32, height: 32 }, contentType: "image/png" },
  ];
}

export default async function Icon({ id }: { id: Promise<string> }) {
  const size = (await id) === "small" ? 16 : 32;
  return new ImageResponse(<div style={{ display: "flex", background: "black" }} />, {
    width: size,
    height: size,
  });
}

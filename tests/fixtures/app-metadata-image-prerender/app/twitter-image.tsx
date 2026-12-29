import { ImageResponse } from "next/og";

export const size = { width: 120, height: 63 };

// Dynamic config keeps a generated metadata image from being prerendered.
export const dynamic = "force-dynamic";

export default function TwitterImage() {
  return new ImageResponse(<div style={{ display: "flex" }}>dynamic</div>, size);
}

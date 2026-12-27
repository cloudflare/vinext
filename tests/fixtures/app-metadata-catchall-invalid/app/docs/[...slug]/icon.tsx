import { ImageResponse } from "next/og";

// Next.js 16 rejects this file at build time (webpack and Turbopack):
// Catch-all must be the last part of the URL in route "/docs/[...slug]/icon/[__metadata_id__]".
export async function generateImageMetadata() {
  return [{ contentType: "image/png", id: "small", size: { width: 48, height: 48 } }];
}

export default async function Icon() {
  return new ImageResponse(<div style={{ display: "flex" }}>x</div>, { width: 48, height: 48 });
}

import { ImageResponse } from "next/og";

// Next.js 16.2.7 rejects this file at build time (webpack and Turbopack), since
// validateAppPaths decodes "%5B...slug%5D" to "[...slug]" first:
// Catch-all must be the last part of the URL in route "/docs/%5B...slug%5D/icon".
export const size = { width: 32, height: 32 };
export const contentType = "image/png";

export default function Icon() {
  return new ImageResponse(<div style={{ display: "flex" }}>x</div>, size);
}

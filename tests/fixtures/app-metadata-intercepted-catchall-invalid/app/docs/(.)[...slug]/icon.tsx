import { ImageResponse } from "next/og";

// Next.js 16 rejects this file at build time (webpack and Turbopack):
// Catch-all must be the last part of the URL in route "[...slug]/icon".
export default async function Icon() {
  return new ImageResponse(<div style={{ display: "flex" }}>x</div>, { width: 48, height: 48 });
}

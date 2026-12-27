import { ImageResponse } from "next/og";

// Next.js 16.2.7 rejects this file at build time (webpack and Turbopack): the
// segment decodes to "(.)[slug]", but the route as written has no "(.)" to
// split at:
// Invalid interception route: /docs/%28.%29%5Bslug%5D/icon
export const size = { width: 32, height: 32 };
export const contentType = "image/png";

export default function Icon() {
  return new ImageResponse(<div style={{ display: "flex" }}>x</div>, size);
}

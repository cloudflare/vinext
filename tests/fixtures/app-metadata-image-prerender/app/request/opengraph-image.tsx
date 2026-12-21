import { headers } from "next/headers";
import { ImageResponse } from "next/og";

export const size = { width: 120, height: 63 };

// A request-time API makes the route dynamic, so its build render stores nothing.
export default async function RequestImage() {
  const userAgent = (await headers()).get("user-agent") ?? "unknown";
  return new ImageResponse(<div style={{ display: "flex" }}>{userAgent}</div>, size);
}

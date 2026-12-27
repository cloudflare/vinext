import { ImageResponse } from "next/og";

export async function GET() {
  return new ImageResponse(<div style={{ display: "flex" }}>hello</div>, {
    width: 600,
    height: 400,
  });
}

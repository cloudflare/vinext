import { ImageResponse } from "next/og";
import { markImageMetadataStarted } from "./state";

export function generateImageMetadata() {
  markImageMetadataStarted();
  return [{ id: "og", size: { width: 1200, height: 630 }, contentType: "image/png" }];
}

export default function OpenGraphImage() {
  return new ImageResponse(<div>eager files</div>);
}

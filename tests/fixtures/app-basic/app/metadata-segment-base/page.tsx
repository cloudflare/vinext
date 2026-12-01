import type { Metadata } from "next";

export const metadata: Metadata = {
  metadataBase: new URL("https://child.example"),
  title: "Metadata Segment Base",
};

export default function MetadataSegmentBasePage() {
  return <h1>Metadata Segment Base</h1>;
}

import type { Metadata } from "next";

export const metadata: Metadata = {
  openGraph: { videos: [{ url: "https://example.test/explicit.mp4", type: "video/mp4" }] },
};

export default function Page() {
  return <p>Explicit video metadata fixture</p>;
}

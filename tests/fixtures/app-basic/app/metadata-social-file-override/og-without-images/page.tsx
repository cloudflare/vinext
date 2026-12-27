import type { Metadata } from "next";

// Next.js's resolveOpenGraph replaces the whole openGraph object, so the
// parent directory's opengraph-image is dropped.
export const metadata: Metadata = { openGraph: { title: "og-without-images" } };

export default function OpenGraphWithoutImagesPage() {
  return <main>openGraph without images</main>;
}

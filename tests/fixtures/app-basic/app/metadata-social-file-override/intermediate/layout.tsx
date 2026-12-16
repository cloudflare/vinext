import type { Metadata } from "next";

// Merges after the parent directory's opengraph-image, so its images win.
export const metadata: Metadata = {
  openGraph: { images: ["https://example.com/intermediate-layout.png"] },
};

export default function IntermediateLayout({ children }: { children: React.ReactNode }) {
  return <div>{children}</div>;
}

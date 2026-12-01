import type { Metadata } from "next";

// Like Next.js, these resolve against this layout's own metadataBase, even
// under a page that sets another one.
export const metadata: Metadata = {
  metadataBase: new URL("https://parent.example"),
  alternates: {
    canonical: "./",
    languages: { "de-DE": "/de/metadata-segment-base" },
  },
  openGraph: { url: "/og", images: "/og.png" },
  twitter: { images: "/tw.png" },
  pagination: { previous: "/metadata-segment-base?page=1" },
  itunes: { appId: "123456789", appArgument: "/app" },
};

export default function MetadataSegmentBaseLayout({ children }: { children: React.ReactNode }) {
  return children;
}

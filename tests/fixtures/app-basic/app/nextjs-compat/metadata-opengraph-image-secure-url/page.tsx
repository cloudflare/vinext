import type { Metadata } from "next";

export const metadata: Metadata = {
  openGraph: {
    images: [
      {
        url: "http://example.com/og.png",
        secureUrl: "https://example.com/og.png",
        type: "image/png",
        width: 1200,
        height: 630,
        alt: "OG image",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    images: [
      {
        url: "http://example.com/tw.png",
        secureUrl: "https://example.com/tw.png",
        type: "image/png",
        width: 1200,
        height: 630,
        alt: "Twitter image",
      },
    ],
  },
};

export default function Page() {
  return <div id="opengraph-image-secure-url">OpenGraph image secureUrl page</div>;
}

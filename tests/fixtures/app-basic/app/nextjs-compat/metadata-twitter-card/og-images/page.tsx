import type { Metadata } from "next";

// A twitter object without images or a card, beside openGraph images.
export const metadata: Metadata = {
  openGraph: { images: "https://example.com/og.png" },
  twitter: { site: "@vinext" },
};

export default function Page() {
  return <div id="twitter-card-og-images">Twitter card with openGraph images</div>;
}

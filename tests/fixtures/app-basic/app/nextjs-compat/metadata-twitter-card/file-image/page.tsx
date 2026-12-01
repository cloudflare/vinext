import type { Metadata } from "next";

// A twitter object without images or a card, beside a file-based twitter-image.
export const metadata: Metadata = {
  twitter: { site: "@vinext" },
};

export default function Page() {
  return <div id="twitter-card-file-image">Twitter card with a file-based image</div>;
}

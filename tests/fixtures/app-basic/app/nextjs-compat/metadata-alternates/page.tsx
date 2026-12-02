import type { Metadata } from "next";

export const metadata: Metadata = {
  alternates: {
    canonical: "https://example.com/alternates",
    languages: {
      "en-US": "https://example.com/alternates/en-US",
      "de-DE": "https://example.com/alternates/de-DE",
    },
    media: {
      "only screen and (max-width: 600px)": "https://example.com/mobile",
    },
    types: {
      "application/rss+xml": [
        { url: "https://example.com/blog.rss", title: "rss" },
        { url: "https://example.com/blog/js.rss", title: "js title" },
      ],
    },
  },
};

export default function Page() {
  return <div id="alternates">Alternates page</div>;
}

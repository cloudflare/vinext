/**
 * Resolving a relative metadata URL (openGraph/twitter images, alternates)
 * against metadataBase must not cost a thrown exception.
 *
 * parseAbsoluteUrl in shims/metadata.tsx decides whether a value is absolute.
 * Checking that with a caught `new URL(value)` throws a TypeError for every
 * relative value, the common case for metadata. In workerd a caught
 * `new URL("/og.png")` costs ~15-40µs, against under 1µs for
 * `URL.canParse("/og.png")`.
 *
 * This counts the work instead of timing it: how many `new URL()` calls throw
 * while metadata with relative URLs is merged and resolved.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { mergeMetadata, type Metadata } from "../packages/vinext/src/shims/metadata.js";

const OriginalURL = globalThis.URL;

function countThrowingUrlConstructions(run: () => void): number {
  let thrown = 0;
  globalThis.URL = new Proxy(OriginalURL, {
    construct(target, args, newTarget) {
      try {
        return Reflect.construct(target, args, newTarget);
      } catch (error) {
        thrown++;
        throw error;
      }
    },
  });
  try {
    run();
  } finally {
    globalThis.URL = OriginalURL;
  }
  return thrown;
}

afterEach(() => {
  globalThis.URL = OriginalURL;
});

describe("metadata URL resolution of relative URLs", () => {
  it("resolves relative social images and alternates without throwing", () => {
    const layout: Metadata = {
      metadataBase: new URL("https://example.com"),
      openGraph: { images: ["/og.png", "/og-2.png"] },
      twitter: { images: ["/tw.png"] },
    };
    const page: Metadata = {
      openGraph: {
        images: [
          { url: "/page-og.png", width: 1200, height: 630 },
          "https://cdn.example.org/absolute-og.png",
        ],
      },
      twitter: { images: ["/page-tw.png"] },
      alternates: {
        canonical: "/blog/post",
        languages: {
          "en-US": "/en-US/blog/post",
          "de-DE": "/de-DE/blog/post",
          "fr-FR": "https://example.com/fr-FR/blog/post",
        },
      },
    };

    let merged: Metadata | undefined;
    const thrown = countThrowingUrlConstructions(() => {
      merged = mergeMetadata([layout, page], { pathname: "/blog/post" });
    });

    // Relative and absolute values resolve as before.
    const ogImages = merged?.openGraph?.images as Array<{ url: string | URL }>;
    expect(ogImages.map((image) => String(image.url))).toEqual([
      "https://example.com/page-og.png",
      "https://cdn.example.org/absolute-og.png",
    ]);
    const twitterImages = merged?.twitter?.images as Array<{ url: string | URL }>;
    expect(twitterImages.map((image) => String(image.url))).toEqual([
      "https://example.com/page-tw.png",
    ]);
    expect(merged?.alternates?.canonical).toEqual({ url: "https://example.com/blog/post" });
    expect(merged?.alternates?.languages).toEqual({
      "en-US": [{ url: "https://example.com/en-US/blog/post" }],
      "de-DE": [{ url: "https://example.com/de-DE/blog/post" }],
      "fr-FR": [{ url: "https://example.com/fr-FR/blog/post" }],
    });

    // No relative value is detected by throwing and catching a TypeError.
    expect(thrown).toBe(0);
  });
});

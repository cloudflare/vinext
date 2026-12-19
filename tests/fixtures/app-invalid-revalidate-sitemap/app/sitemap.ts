import type { MetadataRoute } from "next";

export const revalidate = "1";

export default function sitemap(): MetadataRoute.Sitemap {
  return [{ url: "https://example.com" }];
}

import type { MetadataRoute } from "next";

export const revalidate = 60;

export default function sitemap(): MetadataRoute.Sitemap {
  return [{ url: "https://example.com" }];
}

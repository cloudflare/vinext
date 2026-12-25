import type { MetadataRoute } from "next";
import { headers } from "next/headers";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  // Throws without the header: the prerender must never get here.
  const sentinel = (await headers()).get("x-sentinel")!.toUpperCase();
  return [{ url: `https://example.com/${sentinel}` }];
}

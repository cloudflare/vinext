import type { MetadataRoute } from "next";

let calls = 0;

// Throws only on its first call, like the fixture's pages and route handlers.
export default function sitemap(): MetadataRoute.Sitemap {
  calls += 1;
  if (calls === 1) throw new Error("BOOM (Error sitemap)");
  return [{ url: `https://example.com/sitemap-call-${calls}` }];
}

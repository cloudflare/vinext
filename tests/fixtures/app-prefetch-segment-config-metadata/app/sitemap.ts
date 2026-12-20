// Next.js analyses dynamic metadata files with an empty config during route
// discovery, so this valid value fails even with cacheComponents on.
export const prefetch = "auto";

export default function sitemap() {
  return [{ url: "https://example.com/" }];
}

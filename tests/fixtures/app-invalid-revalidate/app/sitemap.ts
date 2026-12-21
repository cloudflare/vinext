// Next.js serves a sitemap whose generateSitemaps makes ids as a route below
// /sitemap/[__metadata_id__], which its errors name.
export async function generateSitemaps() {
  return [{ id: 0 }];
}

export default async function sitemap() {
  // @ts-expect-error -- deliberately invalid
  await fetch("data:text/plain,hello", { next: { revalidate: "1" } });
  return [];
}

// A metadata route's `dynamic = "force-dynamic"` applies to its fetches, as an
// App Route's does: a falsy value with no other cache config validates as 0.
export const dynamic = "force-dynamic";

export async function generateSitemaps() {
  return [{ id: 0 }];
}

export default async function sitemap() {
  // @ts-expect-error -- deliberately invalid
  await fetch("data:text/plain,hello", { next: { revalidate: "" } });
  return [{ url: "https://example.com/no-store-sitemap" }];
}

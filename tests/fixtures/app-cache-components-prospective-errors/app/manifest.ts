import type { MetadataRoute } from "next";

let calls = 0;
let saved: string | null = null;

// Makes an uncached fetch on its first call, keeps what it got, and throws.
// Next.js prerenders a metadata route as an App Route: the uncached fetch ends
// its prospective pass, so the route stays dynamic and a later call never
// returns the saved value as static.
export default async function manifest(): Promise<MetadataRoute.Manifest> {
  calls += 1;
  if (calls === 1) {
    saved = await (await fetch("data:text/plain,fetched", { cache: "no-store" })).text();
    throw new Error("BOOM (no-store fetch manifest)");
  }
  return { name: `saved: ${saved}` };
}

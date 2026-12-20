import type { MetadataRoute } from "next";

export const runtime = "edge";

export default async function robots(): Promise<MetadataRoute.Robots> {
  const asset = await fetch(new URL("../src/text-file.txt", import.meta.url));
  return { rules: { userAgent: "*", allow: "/" }, host: (await asset.text()).trim() };
}

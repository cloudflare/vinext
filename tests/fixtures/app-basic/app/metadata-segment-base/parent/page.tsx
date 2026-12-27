import type { Metadata, ResolvingMetadata } from "next";

// Next.js hands `parent` the layout's URLs already resolved to absolute strings.
export async function generateMetadata(
  _props: unknown,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const resolved = await parent;
  return {
    metadataBase: new URL("https://child.example"),
    title: "Metadata Segment Base Parent",
    other: {
      "parent-canonical": String(resolved.alternates?.canonical?.url ?? ""),
      "parent-og-url": String(resolved.openGraph?.url ?? ""),
      "parent-previous": resolved.pagination?.previous ?? "",
      "parent-app-argument": resolved.itunes?.appArgument ?? "",
      "parent-og-image": String(resolved.openGraph?.images?.[0]?.url ?? ""),
      "parent-twitter-image": String(resolved.twitter?.images?.[0]?.url ?? ""),
    },
  };
}

export default function MetadataSegmentBaseParentPage() {
  return <h1>Metadata Segment Base Parent</h1>;
}

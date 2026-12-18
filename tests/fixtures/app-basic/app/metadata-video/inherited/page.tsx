import type { Metadata, ResolvingMetadata } from "next";

export async function generateMetadata(
  _props: unknown,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const video = (await parent).openGraph?.videos?.[0];
  return { description: video?.url.toString() };
}

export default function Page() {
  return <p>Inherited video metadata fixture</p>;
}

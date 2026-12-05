import type { Metadata, ResolvingMetadata } from "next";

export default function Page() {
  return "merge";
}

export async function generateMetadata(
  _props: unknown,
  parentResolvingMetadata: ResolvingMetadata,
): Promise<Metadata> {
  const parentMetadata = await parentResolvingMetadata;

  return {
    ...(parentMetadata as Metadata),
  };
}

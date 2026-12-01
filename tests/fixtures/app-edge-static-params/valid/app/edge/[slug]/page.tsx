// The edge runtime alone builds.
export const runtime = "edge";

export default async function EdgePost({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <p>edge {slug}</p>;
}

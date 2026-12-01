// generateStaticParams alone builds, and so does a comment that names the
// edge runtime: export const runtime = "edge".
export function generateStaticParams() {
  return [{ slug: "hello" }];
}

export default async function StaticPost({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <p>static {slug}</p>;
}
